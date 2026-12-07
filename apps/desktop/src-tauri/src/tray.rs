use crate::bridge_supervisor::BridgeSupervisor;
use serde::Deserialize;
use std::sync::Mutex;
use tauri::menu::{MenuBuilder, MenuItem, MenuItemBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Listener, Manager, Result};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayUpdate {
    pub connection_state: String,
    pub online_agents: u32,
    pub pending_asks: u32,
    pub approval_route: Option<String>,
}

pub struct TrayState {
    connection: MenuItem<tauri::Wry>,
    bridge: MenuItem<tauri::Wry>,
    agents: MenuItem<tauri::Wry>,
    approvals: MenuItem<tauri::Wry>,
    approval_route: Mutex<Option<String>>,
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
    if route == "/agents" || route == "/workshop" {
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
    state
        .connection
        .set_text(if req.connection_state == "connected" {
            "BubAI · 已连接"
        } else {
            "BubAI · 未连接"
        })
        .map_err(|e| e.to_string())?;
    state
        .agents
        .set_text(format!("在线 Agent：{}", req.online_agents))
        .map_err(|e| e.to_string())?;
    state
        .approvals
        .set_text(format!("待审批：{}", req.pending_asks))
        .map_err(|e| e.to_string())?;
    state
        .approvals
        .set_enabled(req.pending_asks > 0)
        .map_err(|e| e.to_string())?;
    *state.approval_route.lock().map_err(|e| e.to_string())? = req.approval_route;
    Ok(())
}

pub fn install_tray(app: &AppHandle) -> Result<()> {
    let connection = MenuItemBuilder::with_id("tray_connection", "BubAI · 未连接")
        .enabled(false)
        .build(app)?;
    let agents = MenuItemBuilder::with_id("tray_agents", "在线 Agent：0")
        .enabled(false)
        .build(app)?;
    let bridge = MenuItemBuilder::with_id("tray_bridge", "本地 Bridge：已停止")
        .enabled(false)
        .build(app)?;
    let approvals = MenuItemBuilder::with_id("tray_approvals", "待审批：0")
        .enabled(false)
        .build(app)?;
    let show_item = MenuItemBuilder::with_id("tray_show", "打开 BubAI").build(app)?;
    let restart_bridge =
        MenuItemBuilder::with_id("tray_restart_bridge", "重启本地 Bridge").build(app)?;
    let quit_item = MenuItemBuilder::with_id("tray_quit", "退出 BubAI").build(app)?;
    let tray_menu = MenuBuilder::new(app)
        .items(&[&connection, &bridge, &agents, &approvals])
        .separator()
        .items(&[&show_item, &restart_bridge])
        .separator()
        .item(&quit_item)
        .build()?;
    app.manage(TrayState {
        connection,
        bridge,
        agents,
        approvals,
        approval_route: Mutex::new(None),
    });
    let handle = app.clone();
    app.listen("bridge:status", move |event| {
        use crate::bridge_supervisor::{BridgeState, BridgeStatus};
        if let Ok(status) = serde_json::from_str::<BridgeStatus>(event.payload()) {
            let label = match status.state {
                BridgeState::Stopped => "已停止",
                BridgeState::Starting => "连接中",
                BridgeState::Running => "运行中",
                BridgeState::Error => "连接失败",
            };
            let _ = handle
                .state::<TrayState>()
                .bridge
                .set_text(format!("本地 Bridge：{label}"));
        }
    });
    let mut builder = TrayIconBuilder::with_id("bubai-tray")
        .menu(&tray_menu)
        .tooltip("BubAI Desktop")
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray_show" => show_main(app),
            "tray_approvals" => {
                let route = app
                    .state::<TrayState>()
                    .approval_route
                    .lock()
                    .ok()
                    .and_then(|route| route.clone())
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
                    let _ = supervisor.restart(&handle, &env).await;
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
