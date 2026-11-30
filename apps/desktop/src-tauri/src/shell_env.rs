use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::process::Command;
use tokio::sync::RwLock;

#[derive(Clone, Default)]
pub struct ShellEnvCache {
    env: Arc<RwLock<Option<HashMap<String, String>>>>,
}

impl ShellEnvCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn warm(&self) {
        let resolved = resolve_login_shell_env().await;
        *self.env.write().await = Some(resolved);
    }

    pub async fn get(&self) -> HashMap<String, String> {
        if let Some(cached) = self.env.read().await.clone() {
            return cached;
        }
        let resolved = resolve_login_shell_env().await;
        *self.env.write().await = Some(resolved.clone());
        resolved
    }

    pub async fn find_binary(&self, name: &str) -> Option<PathBuf> {
        let env = self.get().await;
        let path_var = env.get("PATH").cloned().unwrap_or_default();
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        None
    }
}

async fn resolve_login_shell_env() -> HashMap<String, String> {
    let mut base: HashMap<String, String> = std::env::vars().collect();
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());

    let output = tokio::time::timeout(
        Duration::from_secs(3),
        Command::new(&shell)
            .args(["-ilc", "env -0"])
            .output(),
    )
    .await;

    if let Ok(Ok(out)) = output {
        if out.status.success() {
            for entry in out.stdout.split(|&b| b == 0) {
                if let Ok(text) = std::str::from_utf8(entry) {
                    if let Some((k, v)) = text.split_once('=') {
                        if !k.is_empty() {
                            base.insert(k.to_string(), v.to_string());
                        }
                    }
                }
            }
        }
    }

    // Ensure common macOS CLI install paths are always present as fallback
    let home = dirs::home_dir().unwrap_or_default();
    let fallback_dirs = [
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".local/bin"),
        home.join(".bun/bin"),
        home.join(".cargo/bin"),
    ];

    let existing_path = base.get("PATH").cloned().unwrap_or_default();
    let mut parts: Vec<PathBuf> = std::env::split_paths(&existing_path).collect();
    for dir in fallback_dirs {
        if dir.is_dir() && !parts.contains(&dir) {
            parts.push(dir);
        }
    }
    if let Ok(joined) = std::env::join_paths(parts) {
        base.insert("PATH".to_string(), joined.to_string_lossy().to_string());
    }

    base
}
