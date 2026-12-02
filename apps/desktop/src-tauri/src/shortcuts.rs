use crate::commands::auth::write_private_json;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

#[derive(Default)]
pub struct ShortcutSettings(pub Mutex<String>);
const DEFAULT_SHORTCUT: &str = "CommandOrControl+Shift+B";

fn settings_file(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("shortcut.json"))
}

fn register(app: &AppHandle, shortcut: &str) -> Result<(), String> {
    if shortcut.is_empty() {
        return Ok(());
    }
    let parsed: Shortcut = shortcut
        .parse()
        .map_err(|e| format!("Invalid shortcut: {e}"))?;
    app.global_shortcut()
        .on_shortcut(parsed, |handle, _, event| {
            if event.state == ShortcutState::Pressed {
                crate::tray::show_main(handle);
            }
        })
        .map_err(|e| e.to_string())
}

pub fn install(app: &AppHandle) {
    let saved = settings_file(app)
        .ok()
        .and_then(|file| std::fs::read_to_string(file).ok())
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|doc| doc["shortcut"].as_str().map(str::to_owned))
        .unwrap_or_else(|| DEFAULT_SHORTCUT.into());
    if register(app, &saved).is_ok() {
        if let Ok(mut setting) = app.state::<ShortcutSettings>().0.lock() {
            *setting = saved;
        }
    }
}

#[tauri::command]
pub fn app_get_shortcut(settings: State<'_, ShortcutSettings>) -> Result<String, String> {
    Ok(settings.0.lock().map_err(|e| e.to_string())?.clone())
}

#[tauri::command]
pub fn app_set_shortcut(
    app: AppHandle,
    settings: State<'_, ShortcutSettings>,
    shortcut: String,
) -> Result<String, String> {
    let next = shortcut.trim();
    let mut current = settings.0.lock().map_err(|e| e.to_string())?;
    if current.as_str() == next {
        return Ok(current.clone());
    }
    // Register first: a conflict must leave the previous working shortcut intact.
    register(&app, next)?;
    if let Err(error) = write_private_json(
        &settings_file(&app)?,
        &serde_json::json!({ "shortcut": next }),
    ) {
        if !next.is_empty() {
            let _ = app.global_shortcut().unregister(next);
        }
        return Err(error);
    }
    if !current.is_empty() {
        if let Err(error) = app.global_shortcut().unregister(current.as_str()) {
            if !next.is_empty() {
                let _ = app.global_shortcut().unregister(next);
            }
            let _ = write_private_json(
                &settings_file(&app)?,
                &serde_json::json!({ "shortcut": current.as_str() }),
            );
            return Err(error.to_string());
        }
    }
    *current = next.into();
    Ok(current.clone())
}
