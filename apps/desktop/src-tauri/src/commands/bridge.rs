use crate::bridge_supervisor::{BridgeStatus, BridgeSupervisor};
use crate::shell_env::ShellEnvCache;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, State};
use tokio::process::Command;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedCli {
    pub id: String,
    pub name: String,
    pub installed: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentConfig {
    pub id: String,
    pub name: String,
    pub cli: String,
    pub cwd: String,
    pub channel: Option<String>,
    pub auto_reply: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddLocalAgentRequest {
    pub name: String,
    pub cli: String,
    pub cwd: String,
    pub channel: Option<String>,
    pub auto_reply: Option<bool>,
}

fn agents_file_path() -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "Cannot resolve home directory".to_string())?;
    Ok(home.join(".bubai").join("desktop-agents.json"))
}

#[tauri::command]
pub async fn bridge_get_status(supervisor: State<'_, BridgeSupervisor>) -> Result<BridgeStatus, String> {
    Ok(supervisor.status().await)
}

#[tauri::command]
pub async fn bridge_start(
    app: AppHandle,
    supervisor: State<'_, BridgeSupervisor>,
    shell_env: State<'_, ShellEnvCache>,
) -> Result<BridgeStatus, String> {
    supervisor.start(&app, &shell_env).await
}

#[tauri::command]
pub async fn bridge_stop(supervisor: State<'_, BridgeSupervisor>) -> Result<BridgeStatus, String> {
    supervisor.stop().await;
    Ok(supervisor.status().await)
}

#[tauri::command]
pub async fn bridge_restart(
    app: AppHandle,
    supervisor: State<'_, BridgeSupervisor>,
    shell_env: State<'_, ShellEnvCache>,
) -> Result<BridgeStatus, String> {
    supervisor.restart(&app, &shell_env).await
}

#[tauri::command]
pub async fn bridge_takeover(
    app: AppHandle,
    supervisor: State<'_, BridgeSupervisor>,
    shell_env: State<'_, ShellEnvCache>,
) -> Result<BridgeStatus, String> {
    supervisor.takeover(&app, &shell_env).await
}

#[tauri::command]
pub async fn bridge_detect_clis(shell_env: State<'_, ShellEnvCache>) -> Result<Vec<DetectedCli>, String> {
    let candidates = [
        ("claude", "Claude Code", "claude"),
        ("codex", "Codex CLI", "codex"),
        ("grok", "Grok CLI", "grok"),
        ("pi", "Pi Agent", "pi"),
        ("botmux", "Botmux", "botmux"),
    ];
    let env_map = shell_env.get().await;
    let mut results = Vec::with_capacity(candidates.len());

    for (id, name, bin) in candidates {
        let found = shell_env.find_binary(bin).await;
        let version = if let Some(ref bin_path) = found {
            Command::new(bin_path)
                .arg("--version")
                .envs(&env_map)
                .output()
                .await
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().lines().next().unwrap_or("").to_string())
                .filter(|s| !s.is_empty())
        } else {
            None
        };
        results.push(DetectedCli {
            id: id.to_string(),
            name: name.to_string(),
            installed: found.is_some(),
            path: found.map(|p| p.to_string_lossy().to_string()),
            version,
        });
    }
    Ok(results)
}

#[tauri::command]
pub fn bridge_list_agents() -> Result<Vec<LocalAgentConfig>, String> {
    let path = agents_file_path()?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&raw).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn bridge_add_agent(req: AddLocalAgentRequest) -> Result<LocalAgentConfig, String> {
    let path = agents_file_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut list = bridge_list_agents().unwrap_or_default();
    let id = format!(
        "local-{}-{}",
        req.cli.to_lowercase(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    );
    let item = LocalAgentConfig {
        id,
        name: req.name,
        cli: req.cli,
        cwd: req.cwd,
        channel: req.channel,
        auto_reply: req.auto_reply,
    };
    list.push(item.clone());
    let serialized = serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?;
    std::fs::write(&path, serialized).map_err(|e| e.to_string())?;
    Ok(item)
}

#[tauri::command]
pub fn bridge_remove_agent(id: String) -> Result<bool, String> {
    let path = agents_file_path()?;
    let mut list = bridge_list_agents().unwrap_or_default();
    let before = list.len();
    list.retain(|item| item.id != id);
    if list.len() != before {
        let serialized = serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?;
        std::fs::write(&path, serialized).map_err(|e| e.to_string())?;
        return Ok(true);
    }
    Ok(false)
}
