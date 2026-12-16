use crate::bridge_supervisor::{BridgeState, BridgeStatus, BridgeSupervisor};
use crate::i18n::{format_count, DesktopLocaleBundle, DesktopLocaleState};
use serde::Deserialize;
use std::sync::Mutex;
use tauri::menu::{MenuBuilder, MenuItem, MenuItemBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Listener, Manager, Result};
use tauri_plugin_notification::NotificationExt;

const TRAY_ID: &str = "bubai-tray";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayUpdate {
    pub connection_state: String,
    pub online_agents: u32,
    pub pending_asks: u32,
    pub approval_route: Option<String>,
}

#[derive(Debug, Clone)]
struct TraySnapshot {
    connection_state: String,
    online_agents: u32,
    pending_asks: u32,
    bridge_state: BridgeState,
    approval_route: Option<String>,
}

impl Default for TraySnapshot {
    fn default() -> Self {
        Self {
            connection_state: "disconnected".into(),
            online_agents: 0,
            pending_asks: 0,
            bridge_state: BridgeState::Stopped,
            approval_route: None,
        }
    }
}

pub struct TrayState {
    connection: MenuItem<tauri::Wry>,
    agents: MenuItem<tauri::Wry>,
    bridge: MenuItem<tauri::Wry>,
    approvals: MenuItem<tauri::Wry>,
    show_item: MenuItem<tauri::Wry>,
    restart_item: MenuItem<tauri::Wry>,
    quit_item: MenuItem<tauri::Wry>,
    snapshot: Mutex<TraySnapshot>,
}

fn connection_label<'a>(bundle: &'a DesktopLocaleBundle, connection_state: &str) -> &'a str {
    if connection_state == "connected" {
        &bundle.tray.connection_connected
    } else {
        &bundle.tray.connection_disconnected
    }
}

fn bridge_label<'a>(bundle: &'a DesktopLocaleBundle, state: &BridgeState) -> &'a str {
    match state {
        BridgeState::Stopped => &bundle.tray.bridge_stopped,
        BridgeState::Starting => &bundle.tray.bridge_starting,
        BridgeState::Running => &bundle.tray.bridge_running,
        BridgeState::Error => &bundle.tray.bridge_error,
    }
}

pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn valid_route(route: &str) -> bool {
    if route.len() > 2048 || route.chars().any(char::is_control) {
        return false;
    }
    if route == "/agents"
        || route == "/workshop"
        || route == "/settings"
        || route == "/settings/updates"
    {
        return true;
    }
    if let Some(qs) = route.strip_prefix("/workshop?") {
        if qs.contains('#') {
            return false;
        }
        let pairs: Vec<_> = url::form_urlencoded::parse(qs.as_bytes()).collect();
        return !pairs.is_empty()
            && pairs.iter().all(|(key, value)| {
                matches!(key.as_ref(), "installation" | "plugin")
                    && !value.is_empty()
                    && !value.chars().any(char::is_control)
            });
    }
    let Some(rest) = route.strip_prefix("/channel/") else {
        return false;
    };
    let (channel_part, query_part) = match rest.split_once('?') {
        Some((ch, qs)) => (ch, Some(qs)),
        None => (rest, None),
    };
    if channel_part.is_empty() || channel_part.contains('/') || channel_part.contains('#') {
        return false;
    }
    if let Some(qs) = query_part {
        let pairs: Vec<_> = url::form_urlencoded::parse(qs.as_bytes()).collect();
        return !pairs.is_empty()
            && pairs.iter().all(|(key, value)| {
                matches!(key.as_ref(), "message" | "agent")
                    && !value.is_empty()
                    && !value.chars().any(char::is_control)
            });
    }
    true
}

pub fn navigate(app: &AppHandle, event: &str, route: &str) {
    crate::navigation::navigate(app, event, route);
}

pub fn update(app: &AppHandle, req: TrayUpdate) -> std::result::Result<(), String> {
    if !matches!(req.connection_state.as_str(), "connected" | "disconnected") {
        return Err("Invalid connection state".into());
    }
    if req
        .approval_route
        .as_deref()
        .is_some_and(|route| !valid_route(route))
    {
        return Err("Invalid approval route".into());
    }
    let state = app.state::<TrayState>();
    let bundle = app.state::<DesktopLocaleState>().bundle();
    {
        let mut snapshot = state.snapshot.lock().map_err(|e| e.to_string())?;
        snapshot.connection_state = req.connection_state.clone();
        snapshot.online_agents = req.online_agents;
        snapshot.pending_asks = req.pending_asks;
        snapshot.approval_route = req.approval_route;
    }
    state
        .connection
        .set_text(connection_label(&bundle, &req.connection_state))
        .map_err(|e| e.to_string())?;
    state
        .agents
        .set_text(format_count(&bundle.tray.online_agents, req.online_agents))
        .map_err(|e| e.to_string())?;
    state
        .approvals
        .set_text(format_count(
            &bundle.tray.pending_approvals,
            req.pending_asks,
        ))
        .map_err(|e| e.to_string())?;
    state
        .approvals
        .set_enabled(req.pending_asks > 0)
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn refresh_locale(app: &AppHandle) -> std::result::Result<(), String> {
    let Some(state) = app.try_state::<TrayState>() else {
        return Ok(());
    };
    let snapshot = state.snapshot.lock().map_err(|e| e.to_string())?.clone();
    let bundle = app.state::<DesktopLocaleState>().bundle();

    state
        .connection
        .set_text(connection_label(&bundle, &snapshot.connection_state))
        .map_err(|e| e.to_string())?;
    state
        .agents
        .set_text(format_count(
            &bundle.tray.online_agents,
            snapshot.online_agents,
        ))
        .map_err(|e| e.to_string())?;
    state
        .bridge
        .set_text(bridge_label(&bundle, &snapshot.bridge_state))
        .map_err(|e| e.to_string())?;
    state
        .approvals
        .set_text(format_count(
            &bundle.tray.pending_approvals,
            snapshot.pending_asks,
        ))
        .map_err(|e| e.to_string())?;
    state
        .show_item
        .set_text(&bundle.tray.show_window)
        .map_err(|e| e.to_string())?;
    state
        .restart_item
        .set_text(&bundle.tray.restart_bridge)
        .map_err(|e| e.to_string())?;
    state
        .quit_item
        .set_text(&bundle.tray.quit)
        .map_err(|e| e.to_string())?;
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        tray.set_tooltip(Some(&bundle.tray.tooltip))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn install_tray(app: &AppHandle) -> Result<()> {
    let bundle = app.state::<DesktopLocaleState>().bundle();
    let snapshot = TraySnapshot::default();

    let connection = MenuItemBuilder::with_id(
        "tray_connection",
        connection_label(&bundle, &snapshot.connection_state),
    )
    .enabled(false)
    .build(app)?;
    let agents = MenuItemBuilder::with_id(
        "tray_agents",
        format_count(&bundle.tray.online_agents, snapshot.online_agents),
    )
    .build(app)?;
    let bridge = MenuItemBuilder::with_id(
        "tray_bridge",
        bridge_label(&bundle, &snapshot.bridge_state),
    )
    .enabled(false)
    .build(app)?;
    let approvals = MenuItemBuilder::with_id(
        "tray_approvals",
        format_count(&bundle.tray.pending_approvals, snapshot.pending_asks),
    )
    .enabled(false)
    .build(app)?;
    let show_item = MenuItemBuilder::with_id("tray_show", &bundle.tray.show_window).build(app)?;
    let restart_item =
        MenuItemBuilder::with_id("tray_restart_bridge", &bundle.tray.restart_bridge).build(app)?;
    let quit_item = MenuItemBuilder::with_id("tray_quit", &bundle.tray.quit).build(app)?;
    let tray_menu = MenuBuilder::new(app)
        .items(&[&connection, &bridge, &agents, &approvals])
        .separator()
        .items(&[&show_item, &restart_item])
        .separator()
        .item(&quit_item)
        .build()?;
    app.manage(TrayState {
        connection,
        agents,
        bridge,
        approvals,
        show_item,
        restart_item,
        quit_item,
        snapshot: Mutex::new(snapshot),
    });
    let handle = app.clone();
    app.listen("bridge:status", move |event| {
        if let Ok(status) = serde_json::from_str::<BridgeStatus>(event.payload()) {
            let state = handle.state::<TrayState>();
            if let Ok(mut snap) = state.snapshot.lock() {
                snap.bridge_state = status.state.clone();
            }
            let bundle = handle.state::<DesktopLocaleState>().bundle();
            let _ = state.bridge.set_text(bridge_label(&bundle, &status.state));
        }
    });
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&tray_menu)
        .tooltip(&bundle.tray.tooltip)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray_show" => show_main(app),
            "tray_agents" => navigate(app, "deeplink:navigate", "/agents"),
            "tray_approvals" => {
                let route = app
                    .state::<TrayState>()
                    .snapshot
                    .lock()
                    .ok()
                    .and_then(|snap| snap.approval_route.clone())
                    .unwrap_or_else(|| "/agents".into());
                navigate(app, "deeplink:navigate", &route);
            }
            "tray_restart_bridge" => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    let supervisor = handle.state::<BridgeSupervisor>().inner().clone();
                    let env = handle
                        .state::<crate::shell_env::ShellEnvCache>()
                        .inner()
                        .clone();
                    if let Err(err) = supervisor.restart(&handle, &env).await {
                        eprintln!("[bubai-tray] failed to restart local bridge: {err}");
                        let title = handle
                            .state::<DesktopLocaleState>()
                            .bundle()
                            .tray
                            .restart_bridge;
                        let _ = handle.notification().builder().title(&title).body(&err).show();
                    }
                });
            }
            "tray_quit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone()).icon_as_template(true);
    }
    builder.build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_internal_notification_routes_are_accepted() {
        assert!(valid_route("/channel/abc"));
        assert!(valid_route("/channel/abc?message=def"));
        assert!(valid_route("/agents"));
        assert!(valid_route("/workshop"));
        assert!(valid_route("/settings"));
        assert!(valid_route("/settings/updates"));
        assert!(valid_route("/workshop?installation=inst_1"));
        assert!(valid_route(
            "/workshop?installation=inst_1&plugin=bub.dreamina-canvas"
        ));
        for raw in [
            "https://evil.test",
            "javascript:alert(1)",
            "/channel/",
            "/channel/a/b",
            "/channel/x?url=evil",
            "/channel/x?message=%0a",
            "/workshop/",
            "/workshop?",
            "/workshop?url=evil",
            "/workshop?installation=",
            "/workshop?installation=inst_1%0a",
            "/workshop?installation=inst_1#frag",
            "#channel=abc",
            "#page=agents",
        ] {
            assert!(!valid_route(raw));
        }
    }
}
