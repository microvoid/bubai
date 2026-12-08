#[cfg(target_os = "macos")]
use crate::i18n::DesktopLocaleState;
#[cfg(target_os = "macos")]
use tauri::menu::{MenuBuilder, PredefinedMenuItem, SubmenuBuilder};
#[cfg(target_os = "macos")]
use tauri::Manager;
use tauri::{AppHandle, Result};

/// Installs the native macOS menu bar including Edit shortcuts so Cmd+C/V/X/Z/A
/// work reliably inside WKWebView & ProseMirror. On Windows/Linux, skip installing
/// an in-window menu bar.
#[cfg(target_os = "macos")]
pub fn install_app_menu(app: &AppHandle) -> Result<()> {
    let labels = app.state::<DesktopLocaleState>().bundle().menu;

    let app_submenu = SubmenuBuilder::new(app, &labels.app)
        .item(&PredefinedMenuItem::about(app, Some(&labels.about), None)?)
        .separator()
        .item(&PredefinedMenuItem::hide(app, Some(&labels.hide))?)
        .item(&PredefinedMenuItem::hide_others(
            app,
            Some(&labels.hide_others),
        )?)
        .item(&PredefinedMenuItem::show_all(app, Some(&labels.show_all))?)
        .separator()
        .item(&PredefinedMenuItem::quit(app, Some(&labels.quit))?)
        .build()?;

    let edit_submenu = SubmenuBuilder::new(app, &labels.edit)
        .item(&PredefinedMenuItem::undo(app, Some(&labels.undo))?)
        .item(&PredefinedMenuItem::redo(app, Some(&labels.redo))?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, Some(&labels.cut))?)
        .item(&PredefinedMenuItem::copy(app, Some(&labels.copy))?)
        .item(&PredefinedMenuItem::paste(app, Some(&labels.paste))?)
        .item(&PredefinedMenuItem::select_all(
            app,
            Some(&labels.select_all),
        )?)
        .build()?;

    let window_submenu = SubmenuBuilder::new(app, &labels.window)
        .item(&PredefinedMenuItem::minimize(app, Some(&labels.minimize))?)
        .item(&PredefinedMenuItem::maximize(app, Some(&labels.maximize))?)
        .item(&PredefinedMenuItem::close_window(
            app,
            Some(&labels.close_window),
        )?)
        .build()?;

    let menu = MenuBuilder::new(app)
        .item(&app_submenu)
        .item(&edit_submenu)
        .item(&window_submenu)
        .build()?;

    app.set_menu(menu)?;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub fn install_app_menu(_app: &AppHandle) -> Result<()> {
    Ok(())
}

pub fn refresh_locale(app: &AppHandle) -> std::result::Result<(), String> {
    install_app_menu(app).map_err(|e| e.to_string())
}
