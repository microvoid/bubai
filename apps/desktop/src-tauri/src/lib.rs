mod bridge_supervisor;
mod commands;
mod menu;
mod shell_env;
mod tray;

use bridge_supervisor::BridgeSupervisor;
use commands::http::HttpClientState;
use shell_env::ShellEnvCache;
use tauri::{Emitter, Manager, WindowEvent};
use tauri_plugin_deep_link::DeepLinkExt;

fn map_deeplink_to_hash(raw_url: &str) -> Option<String> {
    let parsed = url::Url::parse(raw_url).ok()?;
    if parsed.scheme() != "bubai" {
        return None;
    }
    let host = parsed.host_str().unwrap_or_default();
    let segments: Vec<&str> = parsed
        .path_segments()
        .map(|s| s.filter(|p| !p.is_empty()).collect())
        .unwrap_or_default();

    match host {
        "channel" if !segments.is_empty() => Some(format!("#channel={}", segments[0])),
        "thread" if segments.len() >= 2 => {
            Some(format!("#channel={}&message={}", segments[0], segments[1]))
        }
        _ => None,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            for arg in argv {
                if let Some(route) = map_deeplink_to_hash(&arg) {
                    let _ = app.emit("deeplink:navigate", route);
                }
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_window_state::Builder::default().build());

    #[cfg(bubai_updater_enabled)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

    builder
        .manage(ShellEnvCache::new())
        .manage(BridgeSupervisor::new())
        .manage(HttpClientState::new())
        .setup(|app| {
            menu::install_app_menu(app.handle())?;
            tray::install_tray(app.handle())?;

            // Resolve macOS login shell PATH asynchronously on startup
            let shell_cache = app.state::<ShellEnvCache>().inner().clone();
            tauri::async_runtime::spawn(async move {
                shell_cache.warm().await;
            });

            // Forward bubai:// deep-links to frontend
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    if let Some(route) = map_deeplink_to_hash(url.as_str()) {
                        if let Some(win) = handle.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                        let _ = handle.emit("deeplink:navigate", route);
                    }
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            // Keep local Agent Bridge alive in tray when closing the main window
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::auth::auth_save_token,
            commands::auth::auth_load_token,
            commands::auth::auth_clear_token,
            commands::http::http_fetch,
            commands::bridge::bridge_get_status,
            commands::bridge::bridge_start,
            commands::bridge::bridge_stop,
            commands::bridge::bridge_restart,
            commands::bridge::bridge_takeover,
            commands::bridge::bridge_detect_clis,
            commands::bridge::bridge_list_agents,
            commands::bridge::bridge_add_agent,
            commands::bridge::bridge_remove_agent,
            commands::app::app_set_badge,
            commands::app::app_notify,
            commands::app::app_pick_directory,
            commands::app::updater_check,
            commands::app::updater_install,
        ])
        .build(tauri::generate_context!())
        .expect("error while building BubAI Desktop")
        .run(|app_handle, event| {
            if let tauri::RunEvent::ExitRequested { .. } = event {
                let supervisor = app_handle.state::<BridgeSupervisor>().inner().clone();
                tauri::async_runtime::block_on(async move {
                    supervisor.stop().await;
                });
            }
        });
}
