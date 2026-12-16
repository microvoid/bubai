#[cfg(target_os = "macos")]
use crate::i18n::DesktopLocaleState;
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(target_os = "macos")]
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
#[cfg(target_os = "macos")]
use tauri::Manager;
use tauri::{AppHandle, Result};

#[cfg(target_os = "macos")]
const MENU_SETTINGS_ID: &str = "menu_settings";
#[cfg(target_os = "macos")]
const MENU_CHECK_UPDATES_ID: &str = "menu_check_updates";

#[cfg(target_os = "macos")]
fn localized_app_menu_extras(locale: &str) -> (&'static str, &'static str) {
    match locale {
        "zh-CN" => ("设置…", "检查更新…"),
        "zh-TW" => ("設定…", "檢查更新…"),
        "ja" => ("設定…", "アップデートを確認…"),
        "ko" => ("설정…", "업데이트 확인…"),
        "es" => ("Ajustes…", "Buscar actualizaciones…"),
        "fr" => ("Réglages…", "Vérifier les mises à jour…"),
        "de" => ("Einstellungen…", "Nach Updates suchen…"),
        "pt-BR" => ("Configurações…", "Verificar atualizações…"),
        "ru" => ("Настройки…", "Проверить обновления…"),
        _ => ("Settings…", "Check for Updates…"),
    }
}

/// Installs the native macOS menu bar including Edit shortcuts so Cmd+C/V/X/Z/A
/// work reliably inside WKWebView & ProseMirror. On Windows/Linux, skip installing
/// an in-window menu bar.
#[cfg(target_os = "macos")]
pub fn install_app_menu(app: &AppHandle) -> Result<()> {
    static HANDLER_INSTALLED: AtomicBool = AtomicBool::new(false);

    let locale_state = app.state::<DesktopLocaleState>();
    let labels = locale_state.bundle().menu;
    let (settings_label, check_updates_label) = localized_app_menu_extras(locale_state.locale());

    let settings_item = MenuItemBuilder::with_id(MENU_SETTINGS_ID, settings_label)
        .accelerator("CmdOrCtrl+,")
        .build(app)?;
    let check_updates_item =
        MenuItemBuilder::with_id(MENU_CHECK_UPDATES_ID, check_updates_label).build(app)?;

    let app_submenu = SubmenuBuilder::new(app, &labels.app)
        .item(&PredefinedMenuItem::about(app, Some(&labels.about), None)?)
        .item(&check_updates_item)
        .separator()
        .item(&settings_item)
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

    if !HANDLER_INSTALLED.swap(true, Ordering::SeqCst) {
        app.on_menu_event(|app, event| match event.id().as_ref() {
            MENU_SETTINGS_ID => {
                crate::navigation::navigate(app, "deeplink:navigate", "/settings");
            }
            MENU_CHECK_UPDATES_ID => {
                crate::navigation::navigate(app, "deeplink:navigate", "/settings/updates");
            }
            _ => {}
        });
    }

    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub fn install_app_menu(_app: &AppHandle) -> Result<()> {
    Ok(())
}

pub fn refresh_locale(app: &AppHandle) -> std::result::Result<(), String> {
    install_app_menu(app).map_err(|e| e.to_string())
}
