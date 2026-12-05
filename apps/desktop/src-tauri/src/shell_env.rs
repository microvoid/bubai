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
            #[cfg(windows)]
            {
                for suffix in ["", ".exe", ".cmd", ".bat"] {
                    let candidate = dir.join(format!("{name}{suffix}"));
                    if is_executable_file(&candidate) {
                        return Some(candidate);
                    }
                }
            }
            #[cfg(not(windows))]
            {
                let candidate = dir.join(name);
                if is_executable_file(&candidate) {
                    return Some(candidate);
                }
            }
        }
        None
    }
}

fn is_executable_file(path: &std::path::Path) -> bool {
    let Ok(metadata) = path.metadata() else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[cfg(unix)]
async fn capture_shell_env(shell: &str, flag: &str, timeout: Duration) -> Option<Vec<(String, String)>> {
    let output = tokio::time::timeout(
        timeout,
        Command::new(shell)
            .args([flag, "env -0"])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
        return None;
    }
    let mut entries = Vec::new();
    for entry in output.stdout.split(|&b| b == 0) {
        if let Ok(text) = std::str::from_utf8(entry) {
            if let Some((k, v)) = text.split_once('=') {
                if !k.is_empty() {
                    entries.push((k.to_string(), v.to_string()));
                }
            }
        }
    }
    Some(entries)
}

#[cfg(unix)]
fn collect_unix_fallback_dirs(home: &std::path::Path) -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".local/bin"),
        home.join(".gemini/antigravity-cli/bin"),
        home.join(".opencode/bin"),
        home.join(".grok/bin"),
        home.join(".claude/local"),
        home.join(".bun/bin"),
        home.join(".cargo/bin"),
        home.join("bin"),
        home.join("Library/pnpm/bin"),
        home.join("Library/pnpm"),
        home.join(".local/share/pnpm"),
        home.join(".npm-global/bin"),
        home.join(".volta/bin"),
        home.join(".asdf/shims"),
        home.join(".mise/shims"),
    ];

    #[cfg(target_os = "macos")]
    dirs.push(PathBuf::from(
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS",
    ));

    // Scan nvm / fnm installed Node bin directories (newest first)
    for (root, suffix) in [
        (home.join(".nvm/versions/node"), PathBuf::from("bin")),
        (home.join(".fnm/node-versions"), PathBuf::from("installation/bin")),
    ] {
        if let Ok(read_dir) = std::fs::read_dir(&root) {
            let mut version_bins: Vec<PathBuf> = read_dir
                .flatten()
                .map(|entry| entry.path().join(&suffix))
                .filter(|path| path.is_dir())
                .collect();
            version_bins.sort();
            version_bins.reverse();
            dirs.extend(version_bins);
        }
    }

    dirs
}

async fn resolve_login_shell_env() -> HashMap<String, String> {
    let mut base: HashMap<String, String> = std::env::vars().collect();

    #[cfg(unix)]
    {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
        let entries = match capture_shell_env(&shell, "-ilc", Duration::from_secs(3)).await {
            Some(found) => Some(found),
            // Slow interactive .zshrc (e.g. oh-my-zsh/nvm) can exceed 3s; fall back to non-interactive login shell.
            None => capture_shell_env(&shell, "-lc", Duration::from_secs(2)).await,
        };
        if let Some(entries) = entries {
            for (k, v) in entries {
                base.insert(k, v);
            }
        }
    }

    // Ensure common CLI install paths are always present as fallback
    let home = dirs::home_dir().unwrap_or_default();
    #[cfg(unix)]
    let fallback_dirs = collect_unix_fallback_dirs(&home);
    #[cfg(windows)]
    let fallback_dirs = vec![
        home.join(".local").join("bin"),
        home.join(".opencode").join("bin"),
        home.join(".grok").join("bin"),
        home.join(".bun").join("bin"),
        home.join(".cargo").join("bin"),
        std::env::var_os("APPDATA")
            .map(|p| PathBuf::from(p).join("npm"))
            .unwrap_or_default(),
    ];

    let existing_path = base.get("PATH").cloned().unwrap_or_default();
    let mut parts: Vec<PathBuf> = std::env::split_paths(&existing_path).collect();
    for dir in fallback_dirs {
        if !dir.as_os_str().is_empty() && dir.is_dir() && !parts.contains(&dir) {
            parts.push(dir);
        }
    }
    if let Ok(joined) = std::env::join_paths(parts) {
        base.insert("PATH".to_string(), joined.to_string_lossy().to_string());
    }

    base
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn cli_detection_requires_an_executable_file() {
        let path =
            std::env::temp_dir().join(format!("bubai-executable-test-{}", std::process::id()));
        std::fs::write(&path, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(!is_executable_file(&path));
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(is_executable_file(&path));
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn unix_fallback_dirs_include_tool_and_nvm_paths() {
        let home = std::env::temp_dir().join(format!("bubai-home-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let nvm_bin = home.join(".nvm/versions/node/v22.23.1/bin");
        std::fs::create_dir_all(&nvm_bin).unwrap();
        let dirs = collect_unix_fallback_dirs(&home);
        assert!(dirs.contains(&home.join(".opencode/bin")));
        assert!(dirs.contains(&home.join(".grok/bin")));
        assert!(dirs.contains(&home.join(".claude/local")));
        assert!(dirs.contains(&nvm_bin));
        let _ = std::fs::remove_dir_all(&home);
    }
}
