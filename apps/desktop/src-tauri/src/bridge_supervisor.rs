use crate::commands::auth::{BridgeProfile, DesktopAuthState};
use crate::shell_env::ShellEnvCache;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};
use tokio::sync::Mutex;

const MAX_LOG_LINES: usize = 2000;
const MAX_RESTARTS: u32 = 5;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BridgeState {
    Stopped,
    Starting,
    Running,
    ExternalCli,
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

struct Inner {
    state: BridgeState,
    child: Option<CommandChild>,
    pid: Option<u32>,
    profile: Option<BridgeProfile>,
    env: HashMap<String, String>,
    last_error: Option<String>,
    restart_count: u32,
    online_agents: u32,
    logs: VecDeque<String>,
    generation: u64,
}

#[derive(Clone)]
pub struct BridgeSupervisor {
    inner: Arc<Mutex<Inner>>,
    operation: Arc<Mutex<()>>,
}

type Events = tauri::async_runtime::Receiver<CommandEvent>;

/// Tauri bundles `externalBin: ["binaries/bub"]` flat next to the main executable
/// (`Contents/MacOS/bub` on macOS). Rust's `app.shell().sidecar(...)` joins the
/// argument directly onto `exe_dir` without stripping directory prefixes, so pass
/// only the bare binary name here.
pub(crate) const BUB_SIDECAR_NAME: &str = "bub";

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
            "BUBAI_CONFIG_DIR" | "BUBAI_TOKEN" | "BUBAI_BOT_TOKEN" | "BUZZ_BOT_TOKEN"
        ) {
            cmd = cmd.env(key, value);
        }
    }
    Ok(cmd.env("BUBAI_CONFIG_DIR", &profile.config_dir))
}

pub async fn cli_json(
    app: &AppHandle,
    profile: &BridgeProfile,
    env: &HashMap<String, String>,
    args: &[String],
) -> Result<serde_json::Value, String> {
    // Helpers do not own long-lived workers, so timeout cancellation may kill
    // their entire group. The daemon must leave IPC cleanup workers alive.
    let command = sidecar_command(app, profile, env, args)?.set_process_group(true);
    let output = tokio::time::timeout(Duration::from_secs(75), command.output())
        .await
        .map_err(|_| "Local CLI timed out".to_string())?
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    serde_json::from_slice(&output.stdout).map_err(|e| format!("Invalid local CLI response: {e}"))
}

impl BridgeSupervisor {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                state: BridgeState::Stopped,
                child: None,
                pid: None,
                profile: None,
                env: HashMap::new(),
                last_error: None,
                restart_count: 0,
                online_agents: 0,
                logs: VecDeque::new(),
                generation: 0,
            })),
            operation: Arc::new(Mutex::new(())),
        }
    }

    pub async fn status(&self) -> BridgeStatus {
        Self::snapshot(&*self.inner.lock().await)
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
        {
            let mut guard = self.inner.lock().await;
            let same_profile = guard.profile.as_ref().is_some_and(|p| {
                p.config_dir == profile.config_dir && p.server_url == profile.server_url
            });
            if guard.child.is_some() {
                if !same_profile {
                    return Err(
                        "Stop the current desktop bridge before switching servers or accounts"
                            .into(),
                    );
                }
                return Ok(Self::snapshot(&guard));
            }
            if !same_profile {
                guard.logs.clear();
                guard.last_error = None;
                guard.online_agents = 0;
            }
        }
        let env = shell_env.get().await;
        let existing = cli_json(app, &profile, &env, &["_desktop".into(), "status".into()]).await?;
        if existing.is_object() {
            let mut guard = self.inner.lock().await;
            guard.state = BridgeState::ExternalCli;
            guard.pid = existing["pid"].as_u64().map(|pid| pid as u32);
            guard.online_agents = existing["online"].as_u64().unwrap_or(0) as u32;
            guard.profile = Some(profile);
            guard.env = env;
            let state = Self::snapshot(&guard);
            let _ = app.emit("bridge:status", &state);
            return Ok(state);
        }
        let generation = {
            let mut guard = self.inner.lock().await;
            guard.generation += 1;
            guard.restart_count = 0;
            guard.profile = Some(profile.clone());
            guard.env = env.clone();
            guard.generation
        };
        let events = self.spawn_owned(app, &profile, &env, generation).await?;
        let supervisor = self.clone();
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            supervisor
                .monitor(handle, profile, env, generation, events)
                .await;
        });
        Ok(self.status().await)
    }

    async fn spawn_owned(
        &self,
        app: &AppHandle,
        profile: &BridgeProfile,
        env: &HashMap<String, String>,
        generation: u64,
    ) -> Result<Events, String> {
        let mut guard = self.inner.lock().await;
        if guard.generation != generation {
            return Err("Bridge start was cancelled".into());
        }
        let (events, child) =
            sidecar_command(app, profile, env, &["_desktop".into(), "run".into()])?
                .spawn()
                .map_err(|e| e.to_string())?;
        guard.pid = Some(child.pid());
        guard.child = Some(child);
        guard.state = BridgeState::Starting;
        guard.last_error = None;
        Self::push_log(&mut guard, "[supervisor] Starting desktop bridge".into());
        let _ = app.emit("bridge:status", Self::snapshot(&guard));
        Ok(events)
    }

    async fn monitor(
        &self,
        app: AppHandle,
        profile: BridgeProfile,
        env: HashMap<String, String>,
        generation: u64,
        mut events: Events,
    ) {
        let mut interval = tokio::time::interval(Duration::from_secs(3));
        loop {
            tokio::select! {
                _ = interval.tick() => {
                    if self.inner.lock().await.generation != generation { return; }
                    let result = cli_json(&app, &profile, &env, &["_desktop".into(), "status".into()]).await;
                    let mut guard = self.inner.lock().await;
                    if guard.generation != generation { return; }
                    if let Ok(status) = result {
                        if status.is_object() {
                            guard.state = if status["state"] == "online" { BridgeState::Running } else { BridgeState::Starting };
                            guard.online_agents = status["online"].as_u64().unwrap_or(0) as u32;
                            let _ = app.emit("bridge:status", Self::snapshot(&guard));
                        }
                    }
                }
                event = events.recv() => {
                    let mut guard = self.inner.lock().await;
                    if guard.generation != generation { return; }
                    match event {
                        Some(CommandEvent::Stdout(line) | CommandEvent::Stderr(line)) => {
                            let text = String::from_utf8_lossy(&line).trim_end().to_string();
                            if !text.is_empty() { Self::push_log(&mut guard, text.clone()); let _ = app.emit("bridge:log", text); }
                            continue;
                        }
                        Some(CommandEvent::Error(error)) => { guard.last_error = Some(error); continue; }
                        Some(CommandEvent::Terminated(_)) | None => {
                            guard.child = None;
                            guard.pid = None;
                            guard.online_agents = 0;
                            guard.state = BridgeState::Error;
                            guard.restart_count += 1;
                            guard.last_error = Some("Desktop bridge exited unexpectedly".into());
                            let _ = app.emit("bridge:status", Self::snapshot(&guard));
                            if guard.restart_count > MAX_RESTARTS { return; }
                            let retry = guard.restart_count;
                            drop(guard);
                            tokio::time::sleep(Duration::from_secs(1 << (retry - 1))).await;
                            match self.spawn_owned(&app, &profile, &env, generation).await {
                                Ok(next) => events = next,
                                Err(error) => {
                                    let mut guard = self.inner.lock().await;
                                    if guard.generation == generation { guard.last_error = Some(error); let _ = app.emit("bridge:status", Self::snapshot(&guard)); }
                                    return;
                                }
                            }
                        }
                        _ => continue,
                    }
                }
            }
        }
    }

    pub async fn stop(&self, app: &AppHandle) {
        let _operation = self.lock_operation().await;
        self.stop_locked(app).await;
    }

    pub(crate) async fn stop_locked(&self, app: &AppHandle) {
        let owned = {
            let mut guard = self.inner.lock().await;
            guard.generation += 1;
            let owned = guard
                .child
                .take()
                .map(|child| (child, guard.profile.clone(), guard.env.clone()));
            guard.pid = None;
            guard.online_agents = 0;
            guard.state = BridgeState::Stopped;
            owned
        };
        if let Some((child, Some(profile), env)) = owned {
            // Only an owned process may be stopped implicitly; external runtimes require takeover.
            let stop_args = ["_desktop".into(), "stop".into()];
            let stop = cli_json(app, &profile, &env, &stop_args);
            if !matches!(
                tokio::time::timeout(Duration::from_secs(12), stop).await,
                Ok(Ok(_))
            ) {
                let _ = child.kill();
            }
        }
        let _ = app.emit("bridge:status", self.status().await);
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
        self.stop_locked(app).await;
        self.start_locked(app, shell_env).await
    }

    pub async fn takeover(
        &self,
        app: &AppHandle,
        shell_env: &ShellEnvCache,
    ) -> Result<BridgeStatus, String> {
        let _operation = self.lock_operation().await;
        // Explicit takeover stops the external CLI-started daemon on the shared profile and re-spawns it under Desktop ownership.
        let profile = app.state::<DesktopAuthState>().profile()?;
        let env = shell_env.get().await;
        self.stop_locked(app).await;
        cli_json(app, &profile, &env, &["_desktop".into(), "stop".into()]).await?;
        self.start_locked(app, shell_env).await
    }

    fn push_log(guard: &mut Inner, line: String) {
        if guard.logs.len() >= MAX_LOG_LINES {
            guard.logs.pop_front();
        }
        guard.logs.push_back(line);
    }

    fn snapshot(guard: &Inner) -> BridgeStatus {
        BridgeStatus {
            state: guard.state.clone(),
            pid: guard.pid,
            server_url: guard.profile.as_ref().map(|p| p.server_url.clone()),
            last_error: guard.last_error.clone(),
            restart_count: guard.restart_count,
            online_agents: guard.online_agents,
            logs: guard.logs.iter().cloned().collect(),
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
}
