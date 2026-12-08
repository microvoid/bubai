mod bridge_supervisor;
mod cli_install;
mod commands;
mod i18n;
mod menu;
mod navigation;
mod shell_env;
mod shortcuts;
mod telemetry;
mod tray;

use bridge_supervisor::BridgeSupervisor;
pub use bridge_supervisor::run_sidecar_smoke_check;
use commands::http::HttpClientState;
use shell_env::ShellEnvCache;
use tauri::{Manager, WindowEvent};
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

    let route = match host {
        "channel" if !segments.is_empty() => Some(format!("/channel/{}", segments[0])),
        "thread" if segments.len() >= 2 => {
            Some(format!("/channel/{}?message={}", segments[0], segments[1]))
        }
        "workshop" if segments.is_empty() => {
            let mut installation: Option<String> = None;
            let mut plugin: Option<String> = None;
            for (key, value) in parsed.query_pairs() {
                let val = value.trim();
                if val.is_empty() || val.chars().any(char::is_control) {
                    if matches!(key.as_ref(), "installation" | "plugin") {
                        return None;
                    }
                    continue;
                }
                match key.as_ref() {
                    "installation" if installation.is_none() => {
                        installation = Some(val.to_string());
                    }
                    "plugin" if plugin.is_none() => {
                        plugin = Some(val.to_string());
                    }
                    _ => {}
                }
            }
            let mut serializer = url::form_urlencoded::Serializer::new(String::new());
            if let Some(inst) = installation {
                serializer.append_pair("installation", &inst);
            }
            if let Some(plug) = plugin {
                serializer.append_pair("plugin", &plug);
            }
            let qs = serializer.finish();
            if qs.is_empty() {
                Some("/workshop".to_string())
            } else {
                Some(format!("/workshop?{qs}"))
            }
        }
        _ => None,
    };
    route.filter(|value| tray::valid_route(value))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _telemetry_guard = telemetry::init();
    let context = tauri::generate_context!();
    #[cfg(bubai_updater_enabled)]
    let context = {
        let mut context = context;
        // The updater plugin deserializes this before its builder overrides run.
        // Populate it for env-enabled local builds as well as release --config.
        let updater = context
            .config_mut()
            .plugins
            .0
            .entry("updater".into())
            .or_insert_with(|| serde_json::json!({}));
        updater["pubkey"] = serde_json::json!(env!("BUBAI_UPDATER_PUBLIC_KEY").trim());
        updater["endpoints"] = serde_json::json!([env!("BUBAI_UPDATER_ENDPOINT").trim()]);
        context
    };
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            for arg in argv {
                if let Some(route) = map_deeplink_to_hash(&arg) {
                    navigation::navigate(app, "deeplink:navigate", &route);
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
        .manage(i18n::DesktopLocaleState::initial())
        .manage(ShellEnvCache::new())
        .manage(navigation::PendingNavigation::default())
        .manage(commands::auth::DesktopAuthState::default())
        .manage(commands::app::UpdateInstallState::default())
        .manage(shortcuts::ShortcutSettings::default())
        .manage(BridgeSupervisor::new())
        .manage(HttpClientState::new())
        .setup(|app| {
            menu::install_app_menu(app.handle())?;
            tray::install_tray(app.handle())?;
            shortcuts::install(app.handle());
            commands::app::install_notification_handler(app.handle())?;

            // Resolve macOS login shell PATH asynchronously on startup
            let shell_cache = app.state::<ShellEnvCache>().inner().clone();
            tauri::async_runtime::spawn(async move {
                shell_cache.warm().await;
            });

            // Sync bundled `bub` CLI into a writable PATH directory (e.g. /opt/homebrew/bin or ~/.local/bin)
            tauri::async_runtime::spawn_blocking(|| {
                let _ = cli_install::auto_sync_cli_symlink();
            });

            // The initial open-url event may precede creation of the WebView.
            if let Some(urls) = app.deep_link().get_current()? {
                for url in urls {
                    if let Some(route) = map_deeplink_to_hash(url.as_str()) {
                        app.state::<navigation::PendingNavigation>()
                            .remember(&route)?;
                    }
                }
            }

            // Forward bubai:// deep-links to frontend
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    if let Some(route) = map_deeplink_to_hash(url.as_str()) {
                        if let Some(win) = handle.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                        navigation::navigate(&handle, "deeplink:navigate", &route);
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
            commands::bridge::bridge_detect_clis,
            commands::bridge::bridge_list_cli_models,
            commands::bridge::bridge_list_agents,
            commands::bridge::bridge_add_agent,
            commands::bridge::bridge_remove_agent,
            commands::bridge::bridge_list_botmux_agents,
            commands::bridge::bridge_connect_botmux,
            commands::bridge::bridge_remove_botmux,
            commands::bridge::bridge_workshop_apply,
            commands::diagnostics::upload_diagnostics,
            commands::onboarding::bridge_discover_cli_bots,
            commands::onboarding::bridge_import_cli_bots,
            navigation::app_take_pending_route,
            commands::app::app_set_badge,
            commands::app::app_notify,
            commands::app::app_notification_permission,
            commands::app::app_update_tray,
            commands::app::app_set_locale,
            shortcuts::app_get_shortcut,
            shortcuts::app_set_shortcut,
            commands::app::app_pick_directory,
            commands::app::updater_check,
            commands::app::updater_install,
            cli_install::cli_install_status,
            cli_install::cli_install_to_path,
        ])
        .build(context)
        .expect("error while building BubAI Desktop")
        .run(|_app_handle, _event| {
            // The local bridge runs as a detached CLI daemon (shared with `bub` CLI),
            // so quitting Desktop intentionally leaves active agents online.
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_workshop_deeplinks_and_filters_query_params() {
        assert_eq!(
            map_deeplink_to_hash("bubai://workshop"),
            Some("/workshop".into())
        );
        assert_eq!(
            map_deeplink_to_hash(
                "bubai://workshop?installation=inst_1&plugin=bub.dreamina-canvas&ignored=1"
            ),
            Some("/workshop?installation=inst_1&plugin=bub.dreamina-canvas".into())
        );
        assert_eq!(
            map_deeplink_to_hash("bubai://workshop?plugin=bub.dreamina-canvas"),
            Some("/workshop?plugin=bub.dreamina-canvas".into())
        );
        assert_eq!(
            map_deeplink_to_hash("bubai://workshop?installation=inst%201&plugin=a%2Fb"),
            Some("/workshop?installation=inst+1&plugin=a%2Fb".into())
        );
        assert_eq!(map_deeplink_to_hash("bubai://workshop/extra"), None);
        assert_eq!(map_deeplink_to_hash("bubai://workshop?installation="), None);
        assert_eq!(
            map_deeplink_to_hash("bubai://workshop?installation=bad%0aid"),
            None
        );
        assert_eq!(map_deeplink_to_hash("https://bubai.app/workshop"), None);
    }
}
