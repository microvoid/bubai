use crate::shell_env::ShellEnvCache;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tauri_plugin_shell::process::CommandChild;
use tauri_plugin_shell::ShellExt;
use tokio::sync::Mutex;

const MAX_LOG_LINES: usize = 2000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BridgeState {
    Stopped,
    Starting,
    Running,
    ExternalCli,
    Error,
}

#[derive(Debug, Clone, Serialize)]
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
    server_url: Option<String>,
    last_error: Option<String>,
    restart_count: u32,
    online_agents: u32,
    logs: VecDeque<String>,
}

#[derive(Clone)]
pub struct BridgeSupervisor {
    inner: Arc<Mutex<Inner>>,
}

impl BridgeSupervisor {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                state: BridgeState::Stopped,
                child: None,
                pid: None,
                server_url: None,
                last_error: None,
                restart_count: 0,
                online_agents: 0,
                logs: VecDeque::with_capacity(MAX_LOG_LINES),
            })),
        }
    }

    pub async fn status(&self) -> BridgeStatus {
        let guard = self.inner.lock().await;
        BridgeStatus {
            state: guard.state.clone(),
            pid: guard.pid,
            server_url: guard.server_url.clone(),
            last_error: guard.last_error.clone(),
            restart_count: guard.restart_count,
            online_agents: guard.online_agents,
            logs: guard.logs.iter().cloned().collect(),
        }
    }

    pub async fn start(&self, app: &AppHandle, shell_env: &ShellEnvCache) -> Result<BridgeStatus, String> {
        if let Some(ext_pid) = detect_external_daemon_pid() {
            let mut guard = self.inner.lock().await;
            if guard.child.is_none() {
                guard.state = BridgeState::ExternalCli;
                guard.pid = Some(ext_pid);
                guard.last_error = None;
                let st = Self::snapshot(&guard);
                let _ = app.emit("bridge:status", &st);
                return Ok(st);
            }
        }

        let env_map = shell_env.get().await;
        let mut cmd = app
            .shell()
            .sidecar("binaries/bub")
            .map_err(|e| format!("Failed to resolve sidecar binaries/bub: {e}"))?
            .args(["daemon", "--foreground"]);
        for (k, v) in env_map {
            cmd = cmd.env(k, v);
        }

        let (mut rx, child) = cmd.spawn().map_err(|e| format!("Failed to spawn sidecar: {e}"))?;
        let pid = child.pid();

        {
            let mut guard = self.inner.lock().await;
            guard.child = Some(child);
            guard.pid = Some(pid);
            guard.state = BridgeState::Running;
            guard.last_error = None;
            Self::push_log(&mut guard, format!("[supervisor] Started bub sidecar (pid={pid})"));
        }

        let app_handle = app.clone();
        let supervisor = self.clone();
        tauri::async_runtime::spawn(async move {
            use tauri_plugin_shell::process::CommandEvent;
            while let Some(event) = rx.recv().await {
                match event {
                    CommandEvent::Stdout(line) | CommandEvent::Stderr(line) => {
                        let text = String::from_utf8_lossy(&line).trim_end().to_string();
                        if !text.is_empty() {
                            let mut guard = supervisor.inner.lock().await;
                            Self::push_log(&mut guard, text.clone());
                            let _ = app_handle.emit("bridge:log", text);
                        }
                    }
                    CommandEvent::Terminated(payload) => {
                        let mut guard = supervisor.inner.lock().await;
                        guard.child = None;
                        guard.pid = None;
                        if matches!(guard.state, BridgeState::Running | BridgeState::Starting) {
                            guard.state = if payload.code == Some(0) {
                                BridgeState::Stopped
                            } else {
                                guard.last_error = Some(format!(
                                    "Sidecar exited unexpectedly (code={:?})",
                                    payload.code
                                ));
                                BridgeState::Error
                            };
                        }
                        let st = Self::snapshot(&guard);
                        let _ = app_handle.emit("bridge:status", &st);
                        break;
                    }
                    _ => {}
                }
            }
        });

        let st = self.status().await;
        let _ = app.emit("bridge:status", &st);
        Ok(st)
    }

    pub async fn stop(&self) {
        let mut guard = self.inner.lock().await;
        if let Some(child) = guard.child.take() {
            let _ = child.kill();
        }
        guard.pid = None;
        guard.state = BridgeState::Stopped;
    }

    pub async fn restart(&self, app: &AppHandle, shell_env: &ShellEnvCache) -> Result<BridgeStatus, String> {
        self.stop().await;
        {
            let mut guard = self.inner.lock().await;
            guard.restart_count += 1;
        }
        self.start(app, shell_env).await
    }

    pub async fn takeover(&self, app: &AppHandle, shell_env: &ShellEnvCache) -> Result<BridgeStatus, String> {
        if let Some(ext_pid) = detect_external_daemon_pid() {
            let _ = tokio::process::Command::new("kill")
                .args(["-TERM", &ext_pid.to_string()])
                .status()
                .await;
            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        }
        self.start(app, shell_env).await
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
            server_url: guard.server_url.clone(),
            last_error: guard.last_error.clone(),
            restart_count: guard.restart_count,
            online_agents: guard.online_agents,
            logs: guard.logs.iter().cloned().collect(),
        }
    }
}

fn daemon_pid_file() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".bubai").join("daemon.pid"))
}

fn detect_external_daemon_pid() -> Option<u32> {
    let path = daemon_pid_file()?;
    let raw = std::fs::read_to_string(path).ok()?;
    let pid: u32 = raw.trim().parse().ok()?;
    // Check process liveness via `kill -0 <pid>`
    let alive = std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if alive { Some(pid) } else { None }
}
