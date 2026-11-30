use crate::bridge_supervisor::BridgeSupervisor;
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, Result};

pub fn install_tray(app: &AppHandle) -> Result<()> {
    let show_item = MenuItemBuilder::with_id("tray_show", "打开 BubAI").build(app)?;
    let restart_bridge = MenuItemBuilder::with_id("tray_restart_bridge", "重启本地 Bridge").build(app)?;
    let quit_item = MenuItemBuilder::with_id("tray_quit", "退出 BubAI").build(app)?;

    let tray_menu = MenuBuilder::new(app)
        .item(&show_item)
        .item(&restart_bridge)
        .separator()
        .item(&quit_item)
        .build()?;

    let mut builder = TrayIconBuilder::with_id("bubai-tray")
        .menu(&tray_menu)
        .tooltip("BubAI Desktop")
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray_show" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
            "tray_restart_bridge" => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    let supervisor = handle.state::<BridgeSupervisor>().inner().clone();
                    let shell_env = handle.state::<crate::shell_env::ShellEnvCache>().inner().clone();
                    let _ = supervisor.restart(&handle, &shell_env).await;
                });
            }
            "tray_quit" => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    let supervisor = handle.state::<BridgeSupervisor>().inner().clone();
                    supervisor.stop().await;
                    handle.exit(0);
                });
            }
            _ => {}
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}
