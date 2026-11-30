use crate::bridge_supervisor::BridgeSupervisor;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_updater::UpdaterExt;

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
    pub available: bool,
    pub version: Option<String>,
    pub notes: Option<String>,
}

#[tauri::command]
pub fn app_set_badge(app: AppHandle, count: u64) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        let badge = if count > 0 { Some(count as i64) } else { None };
        let _ = window.set_badge_count(badge);
    }
    Ok(())
}

#[tauri::command]
pub fn app_notify(app: AppHandle, req: DesktopNotificationRequest) -> Result<(), String> {
    app.notification()
        .builder()
        .title(&req.title)
        .body(&req.body)
        .show()
        .map_err(|e| e.to_string())?;
    if let Some(route) = req.route {
        let _ = app.emit("notification:queued", route);
    }
    Ok(())
}

#[tauri::command]
pub async fn app_pick_directory(app: AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_folder(move |folder| {
        let path = folder.and_then(|f| f.into_path().ok()).map(|p| p.to_string_lossy().to_string());
        let _ = tx.send(path);
    });
    rx.await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn updater_check(app: AppHandle) -> Result<UpdaterCheckResult, String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    match updater.check().await.map_err(|e| e.to_string())? {
        Some(update) => Ok(UpdaterCheckResult {
            available: true,
            version: Some(update.version),
            notes: update.body,
        }),
        None => Ok(UpdaterCheckResult {
            available: false,
            version: None,
            notes: None,
        }),
    }
}

#[tauri::command]
pub async fn updater_install(
    app: AppHandle,
    supervisor: State<'_, BridgeSupervisor>,
) -> Result<bool, String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(false);
    };
    // Gracefully stop local sidecar before applying update
    supervisor.stop().await;
    let handle = app.clone();
    update
        .download_and_install(
            move |chunk_length, content_length| {
                let _ = handle.emit(
                    "updater:progress",
                    serde_json::json!({ "chunkLength": chunk_length, "contentLength": content_length }),
                );
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    app.restart();
}
