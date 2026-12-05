use crate::bridge_supervisor::BridgeSupervisor;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};

#[derive(Clone, Debug)]
pub struct BridgeProfile {
    pub server_url: String,
    pub config_dir: PathBuf,
}

#[derive(Default)]
pub struct DesktopAuthState(pub Mutex<Option<BridgeProfile>>);

impl DesktopAuthState {
    pub fn profile(&self) -> Result<BridgeProfile, String> {
        self.0
            .lock()
            .map_err(|e| e.to_string())?
            .clone()
            .ok_or_else(|| "Sign in before starting the local bridge".to_string())
    }
}

pub fn normalize_server_url(raw: &str) -> Result<String, String> {
    let parsed = url::Url::parse(raw.trim()).map_err(|_| "Invalid server URL")?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(
            "Server URL must be an HTTP(S) URL without credentials, query, or fragment".into(),
        );
    }
    Ok(parsed.as_str().trim_end_matches('/').to_string())
}

fn profile_directory(base: &Path, server_url: &str, user_id: &str) -> PathBuf {
    let digest = Sha256::digest(format!("{server_url}\0{user_id}").as_bytes());
    base.join("bridge").join(format!("{digest:x}"))
}

fn profile_for(app: &AppHandle, server_url: &str, user_id: &str) -> Result<BridgeProfile, String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(BridgeProfile {
        server_url: server_url.into(),
        config_dir: profile_directory(&base, server_url, user_id),
    })
}

fn credentials_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("credentials.json"))
}

fn load_stored_token(path: &Path, server_url: &str) -> Result<Option<String>, String> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let doc: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid desktop credentials store: {e}"))?;
    Ok(doc
        .get("tokens")
        .and_then(Value::as_object)
        .and_then(|tokens| tokens.get(server_url))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .map(ToString::to_string))
}

fn save_stored_token(path: &Path, server_url: &str, token: &str) -> Result<(), String> {
    let mut doc: Value = match std::fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_else(|_| json!({})),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(e) => return Err(e.to_string()),
    };
    if !doc.is_object() {
        doc = json!({});
    }
    let root = doc.as_object_mut().ok_or("Invalid desktop credentials store")?;
    if !root.get("tokens").is_some_and(Value::is_object) {
        root.insert("tokens".into(), json!({}));
    }
    let tokens = root
        .get_mut("tokens")
        .and_then(Value::as_object_mut)
        .ok_or("Invalid desktop credentials store")?;
    if tokens.get(server_url).and_then(Value::as_str) == Some(token) {
        return Ok(());
    }
    tokens.insert(server_url.into(), Value::String(token.into()));
    write_private_json(path, &doc)
}

fn delete_stored_token(path: &Path, server_url: &str) -> Result<(), String> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.to_string()),
    };
    let mut doc: Value = match serde_json::from_str(&raw) {
        Ok(doc) => doc,
        Err(_) => return write_private_json(path, &json!({ "tokens": {} })),
    };
    let removed = doc
        .get_mut("tokens")
        .and_then(Value::as_object_mut)
        .and_then(|tokens| tokens.remove(server_url))
        .is_some();
    if removed {
        write_private_json(path, &doc)?;
    }
    Ok(())
}

/// Credentials never overwrite the user's global bub CLI configuration.
/// Atomic replacement plus private permissions also protects against torn writes.
pub fn write_private_json(path: &Path, doc: &Value) -> Result<(), String> {
    use std::io::Write;
    let parent = path.parent().ok_or("Invalid settings path")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp).map_err(|e| e.to_string())?;
    file.write_all(&serde_json::to_vec_pretty(doc).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    std::fs::rename(tmp, path).map_err(|e| e.to_string())
}

fn sync_cli_config(profile: &BridgeProfile, token: Option<&str>) -> Result<(), String> {
    let path = profile.config_dir.join("config.json");
    let mut doc: Value = match std::fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str(&raw)
            .map_err(|e| format!("Invalid desktop bridge configuration: {e}"))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(e) => return Err(e.to_string()),
    };
    let obj = doc
        .as_object_mut()
        .ok_or("Desktop bridge configuration must be an object")?;
    if obj.get("serverUrl").and_then(Value::as_str) == Some(profile.server_url.as_str())
        && obj.get("token").and_then(Value::as_str) == token
    {
        return Ok(());
    }
    obj.insert(
        "serverUrl".into(),
        Value::String(profile.server_url.clone()),
    );
    match token {
        Some(value) => {
            obj.insert("token".into(), Value::String(value.into()));
        }
        None => {
            obj.remove("token");
        }
    }
    write_private_json(&path, &doc)
}

#[tauri::command]
pub async fn auth_save_token(
    app: AppHandle,
    supervisor: State<'_, BridgeSupervisor>,
    auth: State<'_, DesktopAuthState>,
    server_url: String,
    token: String,
    user_id: Option<String>,
) -> Result<bool, String> {
    let server_url = normalize_server_url(&server_url)?;
    let token = token.trim();
    if token.is_empty() {
        return Err("Session token cannot be empty".into());
    }
    let _operation = supervisor.lock_operation().await;
    let next_profile = user_id
        .filter(|id| !id.trim().is_empty())
        .map(|id| profile_for(&app, &server_url, &id))
        .transpose()?;
    let changing_identity = next_profile.as_ref().is_some_and(|next| {
        auth.0
            .lock()
            .ok()
            .and_then(|active| {
                active
                    .as_ref()
                    .map(|profile| profile.config_dir != next.config_dir)
            })
            .unwrap_or(false)
    });
    if changing_identity {
        supervisor.stop_locked(&app).await;
        *auth.0.lock().map_err(|e| e.to_string())? = None;
    }
    let mut active = auth.0.lock().map_err(|e| e.to_string())?;
    let creds_path = credentials_file(&app)?;
    save_stored_token(&creds_path, &server_url, token)?;
    if let Some(profile) = next_profile {
        sync_cli_config(&profile, Some(token))?;
        *active = Some(profile);
    }
    Ok(true)
}

#[tauri::command]
pub fn auth_load_token(
    app: AppHandle,
    auth: State<'_, DesktopAuthState>,
    server_url: String,
) -> Result<Option<String>, String> {
    let server_url = normalize_server_url(&server_url)?;
    let _guard = auth.0.lock().map_err(|e| e.to_string())?;
    let creds_path = credentials_file(&app)?;
    load_stored_token(&creds_path, &server_url)
}

#[tauri::command]
pub async fn auth_clear_token(
    app: AppHandle,
    supervisor: State<'_, BridgeSupervisor>,
    auth: State<'_, DesktopAuthState>,
    server_url: String,
) -> Result<bool, String> {
    let server_url = normalize_server_url(&server_url)?;
    // One lock covers stop + credential revocation. A tray restart cannot launch
    // another process between these operations or after this profile is disabled.
    let _operation = supervisor.lock_operation().await;
    let clearing_active = auth
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .is_some_and(|profile| profile.server_url == server_url);
    if clearing_active {
        supervisor.stop_locked(&app).await;
    }
    let mut active = auth.0.lock().map_err(|e| e.to_string())?;
    if clearing_active {
        if let Some(profile) = active.take() {
            sync_cli_config(&profile, None)?;
        }
    }
    let creds_path = credentials_file(&app)?;
    delete_stored_token(&creds_path, &server_url)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_and_normalizes_server_identity() {
        assert_eq!(
            normalize_server_url(" https://Example.com/ ").unwrap(),
            "https://example.com"
        );
        for bad in [
            "file:///tmp",
            "https://user:pass@example.com",
            "https://example.com/?token=secret",
            "https://example.com/#x",
        ] {
            assert!(normalize_server_url(bad).is_err());
        }
    }
    #[test]
    fn profiles_are_isolated_by_server_and_account() {
        let base = Path::new("/tmp/bubai-profile-test");
        let first = profile_directory(base, "https://a.example", "alice");
        assert_ne!(first, profile_directory(base, "https://a.example", "bob"));
        assert_ne!(first, profile_directory(base, "https://b.example", "alice"));
        assert_eq!(first, profile_directory(base, "https://a.example", "alice"));
    }
    #[test]
    fn writes_only_requested_profile_and_preserves_agents() {
        let root =
            std::env::temp_dir().join(format!("bubai-desktop-auth-test-{}", std::process::id()));
        let profile = BridgeProfile {
            server_url: "https://example.com".into(),
            config_dir: root.join("one"),
        };
        write_private_json(
            &profile.config_dir.join("config.json"),
            &json!({"localAgents": [{"externalId":"agent1"}]}),
        )
        .unwrap();
        sync_cli_config(&profile, Some("test-token")).unwrap();
        sync_cli_config(&profile, None).unwrap();
        let doc: Value = serde_json::from_str(
            &std::fs::read_to_string(profile.config_dir.join("config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(doc["localAgents"][0]["externalId"], "agent1");
        assert!(doc.get("token").is_none());
        assert!(!root.join("config.json").exists());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn stores_loads_and_clears_tokens_in_private_credentials_file() {
        let root = std::env::temp_dir().join(format!(
            "bubai-desktop-creds-test-{}",
            std::process::id()
        ));
        let path = root.join("credentials.json");
        assert_eq!(load_stored_token(&path, "https://a.example").unwrap(), None);
        save_stored_token(&path, "https://a.example", "tok-a").unwrap();
        save_stored_token(&path, "https://b.example", "tok-b").unwrap();
        assert_eq!(
            load_stored_token(&path, "https://a.example").unwrap().as_deref(),
            Some("tok-a")
        );
        assert_eq!(
            load_stored_token(&path, "https://b.example").unwrap().as_deref(),
            Some("tok-b")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        delete_stored_token(&path, "https://a.example").unwrap();
        assert_eq!(load_stored_token(&path, "https://a.example").unwrap(), None);
        assert_eq!(
            load_stored_token(&path, "https://b.example").unwrap().as_deref(),
            Some("tok-b")
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
