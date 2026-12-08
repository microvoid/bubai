#[cfg(bubai_updater_enabled)]
use crate::bridge_supervisor::BridgeState;
use crate::bridge_supervisor::BridgeSupervisor;
use crate::i18n::{DesktopLocaleBundle, DesktopLocaleState};
use crate::menu;
use crate::tray::{self, TrayUpdate};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicI32, Ordering};
#[cfg(bubai_updater_enabled)]
use tauri::Emitter;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
#[cfg(bubai_updater_enabled)]
use tauri_plugin_updater::UpdaterExt;

#[derive(Default)]
pub struct UpdateInstallState {
    #[cfg(bubai_updater_enabled)]
    installing: tokio::sync::Mutex<()>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopNotificationRequest {
    pub title: String,
    pub body: String,
    pub route: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterCheckResult {
    pub enabled: bool,
    pub available: bool,
    pub version: Option<String>,
    pub notes: Option<String>,
}

pub fn install_notification_handler(app: &AppHandle) -> Result<(), String> {
    let handle = app.clone();
    app.notification()
        .on_action(move |action| {
            if action.action_id() == "dismiss" {
                return;
            }
            if let Some(route) = action
                .notification()
                .and_then(|n| n.extra().get("route"))
                .and_then(serde_json::Value::as_str)
            {
                tray::navigate(&handle, "notification:clicked", route);
            } else {
                tray::show_main(&handle);
            }
        })
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn app_set_badge(app: AppHandle, count: u64) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        window
            .set_badge_count(if count > 0 {
                Some(count.min(i64::MAX as u64) as i64)
            } else {
                None
            })
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn app_notify(app: AppHandle, req: DesktopNotificationRequest) -> Result<(), String> {
    static NEXT_ID: AtomicI32 = AtomicI32::new(1);
    if req
        .route
        .as_deref()
        .is_some_and(|route| !tray::valid_route(route))
    {
        return Err("Invalid notification route".into());
    }
    let mut notification = app
        .notification()
        .builder()
        .id(NEXT_ID.fetch_add(1, Ordering::Relaxed))
        .title(&req.title)
        .body(&req.body);
    if let Some(route) = req.route {
        notification = notification.extra("route", route);
    }
    notification.show().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn app_notification_permission(app: AppHandle, request: bool) -> Result<String, String> {
    // Tauri's desktop plugin reports granted. macOS may still suppress alerts in System Settings.
    let permission = if request {
        app.notification().request_permission()
    } else {
        app.notification().permission_state()
    }
    .map_err(|e| e.to_string())?;
    Ok(match permission {
        tauri::plugin::PermissionState::Granted => "granted",
        tauri::plugin::PermissionState::Denied => "denied",
        _ => "prompt",
    }
    .into())
}

#[tauri::command]
pub fn app_update_tray(app: AppHandle, req: TrayUpdate) -> Result<(), String> {
    tray::update(&app, req)
}

#[tauri::command]
pub fn app_set_locale(
    app: AppHandle,
    locale: String,
    labels: Option<DesktopLocaleBundle>,
) -> Result<(), String> {
    app.state::<DesktopLocaleState>().set(&locale, labels)?;
    tray::refresh_locale(&app)?;
    menu::refresh_locale(&app)?;
    Ok(())
}

#[tauri::command]
pub async fn app_pick_directory(app: AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_folder(move |folder| {
        let path = folder
            .and_then(|f| f.into_path().ok())
            .map(|p| p.to_string_lossy().to_string());
        let _ = tx.send(path);
    });
    rx.await.map_err(|e| e.to_string())
}

#[cfg(bubai_updater_enabled)]
fn configured_updater(app: &AppHandle) -> Result<tauri_plugin_updater::Updater, String> {
    let endpoint = env!("BUBAI_UPDATER_ENDPOINT")
        .trim()
        .parse::<url::Url>()
        .map_err(|e| e.to_string())?;
    app.updater_builder()
        .pubkey(env!("BUBAI_UPDATER_PUBLIC_KEY").trim())
        .endpoints(vec![endpoint])
        .map_err(|e| e.to_string())?
        .build()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn updater_check(_app: AppHandle) -> Result<UpdaterCheckResult, String> {
    #[cfg(bubai_updater_enabled)]
    {
        return match configured_updater(&_app)?
            .check()
            .await
            .map_err(|e| e.to_string())?
        {
            Some(update) => Ok(UpdaterCheckResult {
                enabled: true,
                available: true,
                version: Some(update.version),
                notes: update.body,
            }),
            None => Ok(UpdaterCheckResult {
                enabled: true,
                available: false,
                version: None,
                notes: None,
            }),
        };
    }
    #[cfg(not(bubai_updater_enabled))]
    {
        Ok(UpdaterCheckResult {
            enabled: false,
            available: false,
            version: None,
            notes: None,
        })
    }
}

#[tauri::command]
pub async fn updater_install(
    _app: AppHandle,
    _supervisor: State<'_, BridgeSupervisor>,
    _install_state: State<'_, UpdateInstallState>,
) -> Result<bool, String> {
    #[cfg(bubai_updater_enabled)]
    {
        let _single_install = _install_state
            .installing
            .try_lock()
            .map_err(|_| "An update is already being installed".to_string())?;
        let Some(update) = configured_updater(&_app)?
            .check()
            .await
            .map_err(|e| e.to_string())?
        else {
            return Ok(false);
        };
        let handle = _app.clone();
        // Keep local agents online throughout download and signature verification.
        let bytes = update.download(move |chunk_length, content_length| {
            let _ = handle.emit("updater:progress", serde_json::json!({ "chunkLength": chunk_length, "contentLength": content_length }));
        }, || {}).await.map_err(|e| e.to_string())?;
        let operation = _supervisor.lock_operation().await;
        let shell_env = _app.state::<crate::shell_env::ShellEnvCache>();
        let was_running = matches!(
            _supervisor.refresh_status(&_app, &shell_env).await.state,
            BridgeState::Running | BridgeState::Starting
        );
        _supervisor.stop_locked(&_app).await;
        if let Err(error) = update.install(bytes) {
            if was_running {
                let _ = _supervisor.start_locked(&_app, &shell_env).await;
            }
            return Err(error.to_string());
        }
        drop(operation);
        _app.restart();
    }
    #[cfg(not(bubai_updater_enabled))]
    {
        Err("Updates are not configured for this build".into())
    }
}
