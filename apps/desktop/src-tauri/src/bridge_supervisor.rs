use crate::commands::auth::{BridgeProfile, DesktopAuthState};
use crate::shell_env::ShellEnvCache;
use crate::telemetry;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_shell::ShellExt;
use tokio::sync::Mutex;

const MAX_LOG_LINES: usize = 2000;
const MAX_LOG_TAIL_BYTES: u64 = 256 * 1024;
const STATUS_POLL_INTERVAL: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BridgeState {
    Stopped,
    Starting,
    Running,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeStatus {
    pub state: BridgeState,
    pub pid: Option<u32>,
    pub server_url: Option<String>,
    pub last_error: Option<String>,
    pub restart_count: u32,
    pub online_agents: u32,
    pub logs: Vec<String>,
}

type CachedBridgeLogs = (PathBuf, u64, Option<SystemTime>, Vec<String>);

struct Inner {
    state: BridgeState,
    pid: Option<u32>,
    profile: Option<BridgeProfile>,
    last_error: Option<String>,
    restart_count: u32,
    online_agents: u32,
    poller_started: bool,
    log_cache: Option<CachedBridgeLogs>,
}

#[derive(Clone)]
pub struct BridgeSupervisor {
    inner: Arc<Mutex<Inner>>,
    operation: Arc<Mutex<()>>,
}

/// Tauri bundles `externalBin: ["binaries/bub"]` flat next to the main executable
/// (`Contents/MacOS/bub` on macOS). Rust's `app.shell().sidecar(...)` joins the
/// argument directly onto `exe_dir` without stripping directory prefixes, so pass
/// only the bare binary name here.
pub(crate) const BUB_SIDECAR_NAME: &str = "bub";

pub(crate) fn resolve_sidecar_telemetry_env(
    user_env: &HashMap<String, String>,
    process_disabled: Option<&str>,
    process_posthog_key: Option<&str>,
    process_endpoint: Option<&str>,
    process_diagnostics_token: Option<&str>,
    compile_posthog_key: Option<&str>,
    compile_endpoint: Option<&str>,
    compile_diagnostics_token: Option<&str>,
) -> Vec<(&'static str, String)> {
    let user_disabled = user_env.get("BUBAI_TELEMETRY_DISABLED").map(String::as_str);
    if telemetry::is_telemetry_disabled_value(user_disabled) {
        return Vec::new();
    }
    if telemetry::is_telemetry_disabled_value(process_disabled) {
        return vec![("BUBAI_TELEMETRY_DISABLED", "1".to_string())];
    }

    let mut injected = Vec::new();
    let candidates = [
        (
            "BUBAI_TELEMETRY_POSTHOG_KEY",
            process_posthog_key,
            compile_posthog_key,
        ),
        (
            "BUBAI_TELEMETRY_ENDPOINT",
            process_endpoint,
            compile_endpoint,
        ),
        (
            "BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN",
            process_diagnostics_token,
            compile_diagnostics_token,
        ),
    ];

    for (key, process_val, compile_val) in candidates {
        let has_user_value = user_env
            .get(key)
            .is_some_and(|v| !v.trim().is_empty());
        if has_user_value {
            continue;
        }
        let fallback = process_val
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .or_else(|| compile_val.map(str::trim).filter(|v| !v.is_empty()));
        if let Some(val) = fallback {
            injected.push((key, val.to_string()));
        }
    }

    injected
}

pub fn sidecar_command(
    app: &AppHandle,
    profile: &BridgeProfile,
    env: &HashMap<String, String>,
    args: &[String],
) -> Result<tauri_plugin_shell::process::Command, String> {
    let mut cmd = app
        .shell()
        .sidecar(BUB_SIDECAR_NAME)
        .map_err(|e| e.to_string())?
        .env_clear()
        .kill_on_drop(true)
        .args(args);
    for (key, value) in env {
        // Server credentials come exclusively from the selected desktop profile.
        if !matches!(
            key.as_str(),
            "BUBAI_CONFIG_DIR" | "BUBAI_TOKEN" | "BUBAI_BOT_TOKEN"
        ) {
            cmd = cmd.env(key, value);
        }
    }
    let process_disabled = std::env::var("BUBAI_TELEMETRY_DISABLED").ok();
    let process_posthog_key = std::env::var("BUBAI_TELEMETRY_POSTHOG_KEY").ok();
    let process_endpoint = std::env::var("BUBAI_TELEMETRY_ENDPOINT").ok();
    let process_diagnostics_token = std::env::var("BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN").ok();
    for (key, value) in resolve_sidecar_telemetry_env(
        env,
        process_disabled.as_deref(),
        process_posthog_key.as_deref(),
        process_endpoint.as_deref(),
        process_diagnostics_token.as_deref(),
        option_env!("BUBAI_TELEMETRY_POSTHOG_KEY"),
        option_env!("BUBAI_TELEMETRY_ENDPOINT"),
        option_env!("BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN"),
    ) {
        cmd = cmd.env(key, value);
    }
    Ok(cmd.env("BUBAI_CONFIG_DIR", &profile.config_dir))
}

pub async fn cli_json(
    app: &AppHandle,
    profile: &BridgeProfile,
    env: &HashMap<String, String>,
    args: &[String],
) -> Result<serde_json::Value, String> {
    // Do not set a dedicated process group for `_desktop start` / `_desktop restart`
    // because those spawn the detached CLI daemon; timeout cancellation should not
    // signal the detached daemon.
    let mut command = sidecar_command(app, profile, env, args)?;
    let is_lifecycle = args.first().map(String::as_str) == Some("_desktop")
        && matches!(
            args.get(1).map(String::as_str),
            Some("start" | "restart" | "stop")
        );
    if !is_lifecycle {
        command = command.set_process_group(true);
    }
    let output = tokio::time::timeout(Duration::from_secs(75), command.output())
        .await
        .map_err(|_| "Local CLI timed out".to_string())?
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return Err(if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("Local CLI exited with status {:?}", output.status.code())
        });
    }
    serde_json::from_slice(&output.stdout).map_err(|e| format!("Invalid local CLI response: {e}"))
}

fn resolve_lexical_path(path: &Path) -> PathBuf {
    let base = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("/"))
            .join(path)
    };
    let mut normalized = PathBuf::new();
    for comp in base.components() {
        match comp {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                let _ = normalized.pop();
            }
            Component::Normal(part) => normalized.push(part),
        }
    }
    normalized
}

pub(crate) fn daemon_config_scope(config_dir: &Path) -> String {
    let resolved_config = resolve_lexical_path(&config_dir.join("config.json"));
    let digest = Sha256::digest(resolved_config.to_string_lossy().as_bytes());
    let hex = format!("{digest:x}");
    hex[..24].to_string()
}

#[cfg(unix)]
fn current_euid() -> u32 {
    extern "C" {
        fn geteuid() -> u32;
    }
    // SAFETY: `geteuid` is a thread-safe POSIX syscall taking no arguments.
    unsafe { geteuid() }
}

#[cfg(unix)]
pub(crate) fn daemon_socket_path(config_dir: &Path) -> PathBuf {
    let scope = daemon_config_scope(config_dir);
    PathBuf::from(format!("/tmp/bub-{}-{scope}/bridge.sock", current_euid()))
}

#[cfg(unix)]
pub async fn query_daemon_socket(
    config_dir: &Path,
    command: &str,
    timeout: Duration,
) -> Option<serde_json::Value> {
    query_daemon_socket_at(&daemon_socket_path(config_dir), command, timeout).await
}

#[cfg(unix)]
async fn query_daemon_socket_at(
    sock_path: &Path,
    command: &str,
    timeout: Duration,
) -> Option<serde_json::Value> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    const MAX_SOCKET_RESPONSE_BYTES: u64 = 512 * 1024;

    let fut = async {
        let mut stream = tokio::net::UnixStream::connect(sock_path).await.ok()?;
        let mut payload = String::with_capacity(command.len() + 1);
        payload.push_str(command);
        payload.push('\n');
        stream.write_all(payload.as_bytes()).await.ok()?;

        let mut buf = Vec::with_capacity(512);
        (&mut stream)
            .take(MAX_SOCKET_RESPONSE_BYTES)
            .read_to_end(&mut buf)
            .await
            .ok()?;
        if buf.is_empty() {
            return None;
        }
        let value: serde_json::Value = serde_json::from_slice(&buf).ok()?;
        if value.get("error").is_some() {
            return None;
        }
        Some(value)
    };
    tokio::time::timeout(timeout, fut).await.ok().flatten()
}

pub async fn query_daemon_status(
    app: &AppHandle,
    profile: &BridgeProfile,
    shell_env: &ShellEnvCache,
) -> Option<serde_json::Value> {
    #[cfg(unix)]
    {
        let _ = (app, shell_env);
        query_daemon_socket(&profile.config_dir, "status", Duration::from_secs(2)).await
    }
    #[cfg(not(unix))]
    {
        let env = shell_env.get().await;
        cli_json(app, profile, &env, &["_desktop".into(), "status".into()])
            .await
            .ok()
            .filter(|v| v.is_object())
    }
}

fn read_recent_logs(config_dir: &Path, max_lines: usize) -> Vec<String> {
    let log_path = config_dir.join("bridge.log");
    let Ok(mut file) = std::fs::File::open(&log_path) else {
        return Vec::new();
    };
    let Ok(meta) = file.metadata() else {
        return Vec::new();
    };
    let file_len = meta.len();
    let skip_first_partial = if file_len > MAX_LOG_TAIL_BYTES {
        let _ = file.seek(SeekFrom::Start(file_len - MAX_LOG_TAIL_BYTES));
        true
    } else {
        false
    };
    let mut buf = Vec::new();
    if file.read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<String> = text
        .lines()
        .skip(usize::from(skip_first_partial))
        .map(ToString::to_string)
        .collect();
    if lines.len() > max_lines {
        let drain_count = lines.len() - max_lines;
        lines.drain(..drain_count);
    }
    lines
}

fn read_recent_logs_cached(
    config_dir: &Path,
    max_lines: usize,
    cache: &mut Option<CachedBridgeLogs>,
) -> Vec<String> {
    let log_path = config_dir.join("bridge.log");
    let Ok(meta) = std::fs::metadata(&log_path) else {
        *cache = None;
        return Vec::new();
    };
    let len = meta.len();
    let modified = meta.modified().ok();
    if let Some((cached_path, cached_len, cached_modified, cached_lines)) = cache.as_ref() {
        if cached_path == &log_path && *cached_len == len && *cached_modified == modified {
            return cached_lines.clone();
        }
    }
    let lines = read_recent_logs(config_dir, max_lines);
    *cache = Some((log_path, len, modified, lines.clone()));
    lines
}

fn apply_daemon_status(guard: &mut Inner, profile: &BridgeProfile, status: &serde_json::Value) {
    guard.profile = Some(profile.clone());
    if status.is_object() {
        guard.state = if status["state"] == "online" {
            BridgeState::Running
        } else {
            BridgeState::Starting
        };
        guard.pid = status["pid"].as_u64().map(|pid| pid as u32);
        guard.online_agents = status["online"].as_u64().unwrap_or(0) as u32;
        guard.last_error = None;
    } else {
        if guard.state != BridgeState::Error {
            guard.state = BridgeState::Stopped;
        }
        guard.pid = None;
        guard.online_agents = 0;
    }
}

impl BridgeSupervisor {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                state: BridgeState::Stopped,
                pid: None,
                profile: None,
                last_error: None,
                restart_count: 0,
                online_agents: 0,
                poller_started: false,
                log_cache: None,
            })),
            operation: Arc::new(Mutex::new(())),
        }
    }

    pub async fn status(&self) -> BridgeStatus {
        let mut guard = self.inner.lock().await;
        Self::snapshot(&mut guard)
    }

    pub async fn refresh_status(
        &self,
        app: &AppHandle,
        shell_env: &ShellEnvCache,
    ) -> BridgeStatus {
        let profile = match app.state::<DesktopAuthState>().profile() {
            Ok(profile) => profile,
            Err(_) => return self.status().await,
        };
        self.ensure_poller(app);
        let raw = query_daemon_status(app, &profile, shell_env)
            .await
            .unwrap_or(serde_json::Value::Null);
        let (changed, prev_state, snapshot) = {
            let mut guard = self.inner.lock().await;
            let prev_state = guard.state.clone();
            let prev = (prev_state.clone(), guard.pid, guard.online_agents);
            apply_daemon_status(&mut guard, &profile, &raw);
            let next = (guard.state.clone(), guard.pid, guard.online_agents);
            (prev != next, prev_state, Self::snapshot(&mut guard))
        };
        if changed {
            if prev_state != snapshot.state {
                let unexpected_exit = matches!(prev_state, BridgeState::Running)
                    && matches!(snapshot.state, BridgeState::Stopped | BridgeState::Error);
                telemetry::write_log(
                    if unexpected_exit { "warn" } else { "info" },
                    if unexpected_exit {
                        "bridge.unexpected_exit"
                    } else {
                        "bridge.state_changed"
                    },
                    json!({
                        "from_state": prev_state,
                        "to_state": snapshot.state,
                        "pid": snapshot.pid,
                        "online_agents": snapshot.online_agents,
                    }),
                );
            }
            let _ = app.emit("bridge:status", &snapshot);
        }
        snapshot
    }

    pub(crate) fn ensure_poller(&self, app: &AppHandle) {
        let supervisor = self.clone();
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            {
                let mut guard = supervisor.inner.lock().await;
                if guard.poller_started {
                    return;
                }
                guard.poller_started = true;
            }
            let mut interval = tokio::time::interval(STATUS_POLL_INTERVAL);
            interval.tick().await;
            loop {
                interval.tick().await;
                if let Ok(_guard) = supervisor.operation.try_lock() {
                    let shell_env = handle.state::<ShellEnvCache>().inner().clone();
                    let _ = supervisor.refresh_status(&handle, &shell_env).await;
                }
            }
        });
    }

    pub async fn start(
        &self,
        app: &AppHandle,
        shell_env: &ShellEnvCache,
    ) -> Result<BridgeStatus, String> {
        let _operation = self.lock_operation().await;
        self.start_locked(app, shell_env).await
    }

    pub(crate) async fn lock_operation(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.operation.lock().await
    }

    /// Caller holds lock_operation across the complete state transition.
    pub(crate) async fn start_locked(
        &self,
        app: &AppHandle,
        shell_env: &ShellEnvCache,
    ) -> Result<BridgeStatus, String> {
        let profile = app.state::<DesktopAuthState>().profile()?;
        let env = shell_env.get().await;
        {
            let mut guard = self.inner.lock().await;
            guard.profile = Some(profile.clone());
            guard.state = BridgeState::Starting;
            guard.last_error = None;
            let _ = app.emit("bridge:status", Self::snapshot(&mut guard));
        }
        telemetry::write_log("info", "bridge.start_requested", json!({}));
        match cli_json(app, &profile, &env, &["_desktop".into(), "start".into()]).await {
            Ok(status) => {
                let snapshot = {
                    let mut guard = self.inner.lock().await;
                    apply_daemon_status(&mut guard, &profile, &status);
                    Self::snapshot(&mut guard)
                };
                telemetry::write_log(
                    "info",
                    "bridge.started",
                    json!({
                        "state": snapshot.state,
                        "pid": snapshot.pid,
                        "online_agents": snapshot.online_agents,
                    }),
                );
                self.ensure_poller(app);
                let _ = app.emit("bridge:status", &snapshot);
                Ok(snapshot)
            }
            Err(error) => {
                let snapshot = {
                    let mut guard = self.inner.lock().await;
                    guard.state = BridgeState::Error;
                    guard.pid = None;
                    guard.online_agents = 0;
                    guard.last_error = Some(error.clone());
                    Self::snapshot(&mut guard)
                };
                telemetry::write_log(
                    "error",
                    "bridge.start_failed",
                    json!({
                        "error": error,
                        "restart_count": snapshot.restart_count,
                    }),
                );
                let _ = app.emit("bridge:status", &snapshot);
                Err(error)
            }
        }
    }

    pub async fn stop(&self, app: &AppHandle) {
        let _operation = self.lock_operation().await;
        self.stop_locked(app).await;
    }

    pub(crate) async fn stop_locked(&self, app: &AppHandle) {
        let profile = app
            .state::<DesktopAuthState>()
            .profile()
            .ok()
            .or_else(|| self.inner.try_lock().ok().and_then(|g| g.profile.clone()));
        if let Some(profile) = profile {
            let env = app.state::<ShellEnvCache>().get().await;
            let stop_args = ["_desktop".into(), "stop".into()];
            let _ = tokio::time::timeout(
                Duration::from_secs(15),
                cli_json(app, &profile, &env, &stop_args),
            )
            .await;
        }
        let snapshot = {
            let mut guard = self.inner.lock().await;
            guard.pid = None;
            guard.online_agents = 0;
            guard.state = BridgeState::Stopped;
            guard.last_error = None;
            Self::snapshot(&mut guard)
        };
        telemetry::write_log("info", "bridge.stopped", json!({ "state": snapshot.state }));
        let _ = app.emit("bridge:status", &snapshot);
    }

    pub async fn restart(
        &self,
        app: &AppHandle,
        shell_env: &ShellEnvCache,
    ) -> Result<BridgeStatus, String> {
        let _operation = self.lock_operation().await;
        self.restart_locked(app, shell_env).await
    }

    pub(crate) async fn restart_locked(
        &self,
        app: &AppHandle,
        shell_env: &ShellEnvCache,
    ) -> Result<BridgeStatus, String> {
        let profile = app.state::<DesktopAuthState>().profile()?;
        let env = shell_env.get().await;
        let restart_count = {
            let mut guard = self.inner.lock().await;
            guard.profile = Some(profile.clone());
            guard.state = BridgeState::Starting;
            guard.restart_count += 1;
            guard.last_error = None;
            let count = guard.restart_count;
            let _ = app.emit("bridge:status", Self::snapshot(&mut guard));
            count
        };
        telemetry::write_log(
            "info",
            "bridge.restart_requested",
            json!({ "restart_count": restart_count }),
        );
        match cli_json(app, &profile, &env, &["_desktop".into(), "restart".into()]).await {
            Ok(status) => {
                let snapshot = {
                    let mut guard = self.inner.lock().await;
                    apply_daemon_status(&mut guard, &profile, &status);
                    Self::snapshot(&mut guard)
                };
                telemetry::write_log(
                    "info",
                    "bridge.restarted",
                    json!({
                        "state": snapshot.state,
                        "pid": snapshot.pid,
                        "restart_count": snapshot.restart_count,
                        "online_agents": snapshot.online_agents,
                    }),
                );
                self.ensure_poller(app);
                let _ = app.emit("bridge:status", &snapshot);
                Ok(snapshot)
            }
            Err(error) => {
                let snapshot = {
                    let mut guard = self.inner.lock().await;
                    guard.state = BridgeState::Error;
                    guard.pid = None;
                    guard.online_agents = 0;
                    guard.last_error = Some(error.clone());
                    Self::snapshot(&mut guard)
                };
                telemetry::write_log(
                    "error",
                    "bridge.restart_failed",
                    json!({
                        "error": error,
                        "restart_count": snapshot.restart_count,
                    }),
                );
                let _ = app.emit("bridge:status", &snapshot);
                Err(error)
            }
        }
    }

    fn snapshot(guard: &mut Inner) -> BridgeStatus {
        let config_dir = guard.profile.as_ref().map(|p| p.config_dir.clone());
        let logs = match config_dir {
            Some(dir) => read_recent_logs_cached(&dir, MAX_LOG_LINES, &mut guard.log_cache),
            None => {
                guard.log_cache = None;
                Vec::new()
            }
        };
        BridgeStatus {
            state: guard.state.clone(),
            pid: guard.pid,
            server_url: guard.profile.as_ref().map(|p| p.server_url.clone()),
            last_error: guard.last_error.clone(),
            restart_count: guard.restart_count,
            online_agents: guard.online_agents,
            logs,
        }
    }
}

/// Headless smoke check executed via `bubai-desktop --smoke-sidecar` in CI after
/// bundling. Resolves `BUB_SIDECAR_NAME` next to the running main executable (the
/// exact same path resolution used by `tauri_plugin_shell::Shell::sidecar`) and
/// exercises `_desktop status` and `_desktop list` against an isolated temp config dir.
pub fn run_sidecar_smoke_check() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("Failed to locate current exe: {e}"))?;
    let exe_dir = exe
        .parent()
        .ok_or_else(|| "Current executable has no parent directory".to_string())?;
    let sidecar_filename = if cfg!(windows) {
        format!("{BUB_SIDECAR_NAME}.exe")
    } else {
        BUB_SIDECAR_NAME.to_string()
    };
    let sidecar = exe_dir.join(&sidecar_filename);
    if !sidecar.is_file() {
        return Err(format!(
            "Bundled sidecar not found at {} (BUB_SIDECAR_NAME={:?})",
            sidecar.display(),
            BUB_SIDECAR_NAME
        ));
    }

    let smoke_dir = std::env::temp_dir().join(format!(
        "bubai-desktop-sidecar-smoke-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&smoke_dir);
    std::fs::create_dir_all(&smoke_dir)
        .map_err(|e| format!("Failed to create smoke config dir: {e}"))?;

    let result = (|| -> Result<(), String> {
        let status_out = std::process::Command::new(&sidecar)
            .args(["_desktop", "status"])
            .env("BUBAI_CONFIG_DIR", &smoke_dir)
            .output()
            .map_err(|e| format!("Failed to spawn sidecar {}: {e}", sidecar.display()))?;
        if !status_out.status.success() {
            return Err(format!(
                "Sidecar `_desktop status` failed: {}",
                String::from_utf8_lossy(&status_out.stderr).trim()
            ));
        }
        let status_json: serde_json::Value = serde_json::from_slice(&status_out.stdout)
            .map_err(|e| format!("Invalid `_desktop status` JSON: {e}"))?;
        if !status_json.is_null() {
            return Err(format!(
                "Expected null `_desktop status` for fresh temp dir, got {status_json}"
            ));
        }

        let list_out = std::process::Command::new(&sidecar)
            .args(["_desktop", "list"])
            .env("BUBAI_CONFIG_DIR", &smoke_dir)
            .output()
            .map_err(|e| format!("Failed to spawn sidecar `_desktop list`: {e}"))?;
        if !list_out.status.success() {
            return Err(format!(
                "Sidecar `_desktop list` failed: {}",
                String::from_utf8_lossy(&list_out.stderr).trim()
            ));
        }
        let list_json: serde_json::Value = serde_json::from_slice(&list_out.stdout)
            .map_err(|e| format!("Invalid `_desktop list` JSON: {e}"))?;
        if list_json.as_array().map(|a| a.len()) != Some(0) {
            return Err(format!(
                "Expected empty `_desktop list` array for fresh temp dir, got {list_json}"
            ));
        }
        Ok(())
    })();

    let _ = std::fs::remove_dir_all(&smoke_dir);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sidecar_name_is_bare_binary_without_directory_prefix() {
        assert_eq!(BUB_SIDECAR_NAME, "bub");
        assert!(!BUB_SIDECAR_NAME.contains('/'));
        assert!(!BUB_SIDECAR_NAME.contains('\\'));
    }

    #[test]
    fn resolves_sidecar_telemetry_env_respecting_user_overrides_and_disabled() {
        // 1. Injects compile-time defaults when user env does not set them.
        let empty = HashMap::new();
        let injected = resolve_sidecar_telemetry_env(
            &empty,
            None,
            None,
            None,
            None,
            Some("phc_compile"),
            Some("https://telemetry.bubai.app"),
            Some("diag_compile"),
        );
        assert_eq!(
            injected,
            vec![
                ("BUBAI_TELEMETRY_POSTHOG_KEY", "phc_compile".to_string()),
                (
                    "BUBAI_TELEMETRY_ENDPOINT",
                    "https://telemetry.bubai.app".to_string()
                ),
                ("BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN", "diag_compile".to_string()),
            ]
        );

        // 2. Preserves explicit user env without overwriting.
        let mut user_env = HashMap::new();
        user_env.insert(
            "BUBAI_TELEMETRY_POSTHOG_KEY".to_string(),
            "phc_user".to_string(),
        );
        user_env.insert(
            "BUBAI_TELEMETRY_ENDPOINT".to_string(),
            "http://127.0.0.1:4100".to_string(),
        );
        let partial = resolve_sidecar_telemetry_env(
            &user_env,
            None,
            Some("phc_proc"),
            Some("https://proc.example"),
            None,
            Some("phc_compile"),
            Some("https://telemetry.bubai.app"),
            Some("diag_compile"),
        );
        assert_eq!(
            partial,
            vec![("BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN", "diag_compile".to_string())]
        );

        // 3. Respects BUBAI_TELEMETRY_DISABLED=1 from user env (injects nothing).
        let mut disabled_user = HashMap::new();
        disabled_user.insert("BUBAI_TELEMETRY_DISABLED".to_string(), "1".to_string());
        assert!(resolve_sidecar_telemetry_env(
            &disabled_user,
            None,
            Some("phc_proc"),
            Some("https://proc.example"),
            Some("diag_proc"),
            Some("phc_compile"),
            Some("https://telemetry.bubai.app"),
            Some("diag_compile"),
        )
        .is_empty());

        // 4. Respects BUBAI_TELEMETRY_DISABLED=1 from process env (propagates disable flag, no keys).
        assert_eq!(
            resolve_sidecar_telemetry_env(
                &empty,
                Some("true"),
                Some("phc_proc"),
                Some("https://proc.example"),
                None,
                Some("phc_compile"),
                Some("https://telemetry.bubai.app"),
                None,
            ),
            vec![("BUBAI_TELEMETRY_DISABLED", "1".to_string())]
        );
    }

    #[test]
    fn read_recent_logs_returns_tail_lines_and_caches_by_metadata() {
        let dir = std::env::temp_dir().join(format!(
            "bubai-bridge-log-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let content = (1..=10)
            .map(|i| format!("line-{i}"))
            .collect::<Vec<_>>()
            .join("\n");
        std::fs::write(dir.join("bridge.log"), content).unwrap();
        let mut cache = None;
        let tail = read_recent_logs_cached(&dir, 3, &mut cache);
        assert_eq!(tail, vec!["line-8", "line-9", "line-10"]);
        assert!(cache.is_some());

        // Second call with unchanged file reuses cache cleanly
        let tail_cached = read_recent_logs_cached(&dir, 3, &mut cache);
        assert_eq!(tail_cached, vec!["line-8", "line-9", "line-10"]);

        // Appending invalidates metadata cache (file length changes)
        std::fs::write(
            dir.join("bridge.log"),
            "line-8\nline-9\nline-10\nline-11\n",
        )
        .unwrap();
        let tail_updated = read_recent_logs_cached(&dir, 3, &mut cache);
        assert_eq!(tail_updated, vec!["line-9", "line-10", "line-11"]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn daemon_socket_path_matches_cli_sha256_scope() {
        let dir = Path::new("/Users/alice/.bubai");
        let expected_hash = Sha256::digest(b"/Users/alice/.bubai/config.json");
        let expected_hex = format!("{expected_hash:x}");
        let expected_scope = &expected_hex[..24];
        assert_eq!(daemon_config_scope(dir), expected_scope);
        let sock = daemon_socket_path(dir);
        assert_eq!(
            sock,
            PathBuf::from(format!(
                "/tmp/bub-{}-{expected_scope}/bridge.sock",
                current_euid()
            ))
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn query_daemon_socket_queries_live_unix_socket_and_handles_missing_socket() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let sock_dir = std::env::temp_dir().join(format!(
            "b-sock-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&sock_dir);
        std::fs::create_dir_all(&sock_dir).unwrap();
        let sock_path = sock_dir.join("bridge.sock");

        // Missing socket returns None immediately without spawning subprocesses
        assert!(
            query_daemon_socket_at(&sock_path, "status", Duration::from_secs(1))
                .await
                .is_none()
        );

        let listener = tokio::net::UnixListener::bind(&sock_path).unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = stream.into_split();
            let mut line = String::new();
            BufReader::new(reader).read_line(&mut line).await.unwrap();
            assert_eq!(line, "status\n");
            writer
                .write_all(br#"{"state":"online","pid":4242,"online":3}"#)
                .await
                .unwrap();
            writer.shutdown().await.unwrap();
        });

        let status = query_daemon_socket_at(&sock_path, "status", Duration::from_secs(2))
            .await
            .expect("expected JSON status over Unix socket");
        assert_eq!(status["state"], "online");
        assert_eq!(status["pid"], 4242);
        assert_eq!(status["online"], 3);
        server.await.unwrap();

        let _ = std::fs::remove_dir_all(&sock_dir);
    }
}
