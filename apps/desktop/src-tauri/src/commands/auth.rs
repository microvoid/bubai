use serde_json::{json, Value};
use std::path::PathBuf;

const KEYCHAIN_SERVICE: &str = "app.bubai.desktop";

fn bubai_config_path() -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "Cannot resolve home directory".to_string())?;
    Ok(home.join(".bubai").join("config.json"))
}

fn sync_cli_config(server_url: &str, token: Option<&str>) -> Result<(), String> {
    let path = bubai_config_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut doc: Value = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));

    if let Some(obj) = doc.as_object_mut() {
        obj.insert("serverUrl".to_string(), Value::String(server_url.to_string()));
        match token {
            Some(t) => {
                obj.insert("token".to_string(), Value::String(t.to_string()));
            }
            None => {
                obj.remove("token");
            }
        }
    }

    let serialized = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
    std::fs::write(&path, serialized).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn auth_save_token(server_url: String, token: String) -> Result<bool, String> {
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, &server_url).map_err(|e| e.to_string())?;
    entry.set_password(&token).map_err(|e| e.to_string())?;
    let _ = sync_cli_config(&server_url, Some(&token));
    Ok(true)
}

#[tauri::command]
pub fn auth_load_token(server_url: String) -> Result<Option<String>, String> {
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, &server_url).map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(pw) => Ok(Some(pw)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn auth_clear_token(server_url: String) -> Result<bool, String> {
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, &server_url).map_err(|e| e.to_string())?;
    let _ = entry.delete_credential();
    let _ = sync_cli_config(&server_url, None);
    Ok(true)
}
