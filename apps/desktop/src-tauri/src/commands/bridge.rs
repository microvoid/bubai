use crate::bridge_supervisor::{cli_json, BridgeState, BridgeStatus, BridgeSupervisor};
use crate::commands::auth::DesktopAuthState;
use crate::shell_env::ShellEnvCache;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
use tokio::process::Command;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedCli {
    pub id: String,
    pub name: String,
    pub installed: bool,
    pub supported: bool,
    pub reason: Option<String>,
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
    pub permission: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub service_tier: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddLocalAgentRequest {
    pub name: String,
    pub cli: String,
    pub cwd: String,
    pub channel: Option<String>,
    pub auto_reply: Option<bool>,
    pub permission: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub service_tier: Option<String>,
}

#[tauri::command]
pub async fn bridge_get_status(
    supervisor: State<'_, BridgeSupervisor>,
) -> Result<BridgeStatus, String> {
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
pub async fn bridge_stop(
    app: AppHandle,
    supervisor: State<'_, BridgeSupervisor>,
) -> Result<BridgeStatus, String> {
    supervisor.stop(&app).await;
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
pub async fn bridge_detect_clis(
    shell_env: State<'_, ShellEnvCache>,
) -> Result<Vec<DetectedCli>, String> {
    // Botmux is an HTTP bridge, not a Direct CLI. Do not offer a nonfunctional add action.
    // Expose both `codex-app` (JSON-RPC app-server) and `codex` (codex exec) when `codex` is installed.
    let candidates: &[(&str, &str, &str)] = &[
        ("claude", "Claude Code", "claude"),
        ("codex-app", "Codex App", "codex"),
        ("codex", "Codex CLI", "codex"),
        ("antigravity", "Antigravity (AGY)", "agy"),
        ("grok", "Grok CLI", "grok"),
        ("cursor", "Cursor Agent", "cursor-agent"),
        ("pi", "Pi Agent", "pi"),
        ("opencode", "OpenCode", "opencode"),
        ("kimi", "Kimi CLI", "kimi"),
        ("copilot", "GitHub Copilot", "copilot"),
        ("botmux", "Botmux", "botmux"),
    ];
    let env_map = shell_env.get().await;
    let mut results = Vec::with_capacity(candidates.len());
    for &(id, name, bin_name) in candidates {
        let found = shell_env.find_binary(bin_name).await;
        let version = if let Some(ref bin_path) = found {
            let mut command = Command::new(bin_path);
            command.arg("--version").envs(&env_map).kill_on_drop(true);
            tokio::time::timeout(std::time::Duration::from_secs(3), command.output())
                .await
                .ok()
                .and_then(Result::ok)
                .filter(|o| o.status.success())
                .map(|o| {
                    String::from_utf8_lossy(&o.stdout)
                        .trim()
                        .lines()
                        .next()
                        .unwrap_or("")
                        .to_string()
                })
                .filter(|s| !s.is_empty())
        } else {
            None
        };
        results.push(DetectedCli {
            id: id.into(),
            name: name.into(),
            installed: found.is_some(),
            supported: id != "botmux",
            reason: if id == "botmux" {
                Some("请在下方 Botmux 面板连接已有 Agent".into())
            } else {
                None
            },
            path: found.map(|p| p.to_string_lossy().into()),
            version,
        });
    }
    Ok(results)
}

#[tauri::command]
pub async fn bridge_list_agents(
    app: AppHandle,
    shell_env: State<'_, ShellEnvCache>,
) -> Result<Vec<LocalAgentConfig>, String> {
    let profile = app.state::<DesktopAuthState>().profile()?;
    let env = shell_env.get().await;
    serde_json::from_value(
        cli_json(&app, &profile, &env, &["_desktop".into(), "list".into()]).await?,
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn bridge_add_agent(
    app: AppHandle,
    supervisor: State<'_, BridgeSupervisor>,
    shell_env: State<'_, ShellEnvCache>,
    req: AddLocalAgentRequest,
) -> Result<LocalAgentConfig, String> {
    let _operation = supervisor.lock_operation().await;
    let supported_clis = [
        "claude",
        "codex-app",
        "codex",
        "antigravity",
        "grok",
        "cursor",
        "pi",
        "opencode",
        "kimi",
        "copilot",
    ];
    if req.name.trim().is_empty() || !supported_clis.contains(&req.cli.as_str()) {
        return Err("Choose a supported CLI and enter an agent name".into());
    }
    if !std::path::Path::new(&req.cwd).is_absolute() || !std::path::Path::new(&req.cwd).is_dir() {
        return Err("Choose an existing working directory".into());
    }
    let _state = supervisor.start_locked(&app, &shell_env).await?;
    let profile = app.state::<DesktopAuthState>().profile()?;
    let env = shell_env.get().await;
    // Wait for the local socket; remote registration is handled by the add command.
    for attempt in 0..30 {
        if cli_json(&app, &profile, &env, &["_desktop".into(), "status".into()])
            .await?
            .is_object()
        {
            break;
        }
        if attempt == 29 {
            return Err("Desktop bridge did not become ready".into());
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let mut args = vec![
        "_desktop".into(),
        "add".into(),
        "--cli".into(),
        req.cli,
        "--name".into(),
        req.name.trim().into(),
        "--cwd".into(),
        req.cwd,
    ];
    if let Some(channel) = req.channel.filter(|s| !s.trim().is_empty()) {
        args.extend(["--channel".into(), channel]);
    }
    if req.auto_reply == Some(true) {
        args.push("--auto-reply".into());
    }
    if let Some(permission) = req.permission.filter(|s| !s.trim().is_empty()) {
        args.extend(["--permission".into(), permission.trim().into()]);
    }
    if let Some(model) = req.model.filter(|s| !s.trim().is_empty()) {
        args.extend(["--model".into(), model.trim().into()]);
    }
    if let Some(effort) = req.reasoning_effort.filter(|s| !s.trim().is_empty()) {
        args.extend(["--reasoning-effort".into(), effort.trim().into()]);
    }
    if let Some(tier) = req.service_tier.filter(|s| !s.trim().is_empty()) {
        args.extend(["--service-tier".into(), tier.trim().into()]);
    }
    serde_json::from_value(cli_json(&app, &profile, &env, &args).await?).map_err(|e| e.to_string())
}

async fn restart_bridge_after_change(
    app: &AppHandle,
    supervisor: &BridgeSupervisor,
    shell_env: &ShellEnvCache,
    profile: &crate::commands::auth::BridgeProfile,
    env: &std::collections::HashMap<String, String>,
    state: &BridgeState,
    require_running: bool,
) -> Result<(), String> {
    if matches!(state, BridgeState::ExternalCli) {
        let _ = cli_json(app, profile, env, &["_desktop".into(), "stop".into()]).await;
        supervisor.start_locked(app, shell_env).await?;
    } else if require_running || matches!(state, BridgeState::Running | BridgeState::Starting) {
        supervisor.restart_locked(app, shell_env).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn bridge_remove_agent(
    app: AppHandle,
    supervisor: State<'_, BridgeSupervisor>,
    shell_env: State<'_, ShellEnvCache>,
    id: String,
) -> Result<bool, String> {
    let _operation = supervisor.lock_operation().await;
    let status = supervisor.status().await;
    let profile = app.state::<DesktopAuthState>().profile()?;
    let env = shell_env.get().await;
    let removed = cli_json(
        &app,
        &profile,
        &env,
        &["_desktop".into(), "remove".into(), id],
    )
    .await?
    .as_bool()
    .unwrap_or(false);
    if removed {
        let _ = restart_bridge_after_change(
            &app,
            &supervisor,
            &shell_env,
            &profile,
            &env,
            &status.state,
            false,
        )
        .await;
    }
    Ok(removed)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectBotmuxRequest {
    pub endpoint: String,
    pub bot_id: String,
    pub channel: Option<String>,
    pub auto_reply: Option<bool>,
}

#[tauri::command]
pub async fn bridge_list_botmux_agents(
    app: AppHandle,
    shell_env: State<'_, ShellEnvCache>,
    endpoint: String,
    configured_only: Option<bool>,
) -> Result<serde_json::Value, String> {
    let profile = app.state::<DesktopAuthState>().profile()?;
    let env = shell_env.get().await;
    let mut args = vec![
        "_desktop".into(),
        "botmux-list".into(),
        "--endpoint".into(),
        endpoint,
    ];
    if configured_only == Some(true) {
        args.push("--configured-only".into());
    }
    cli_json(&app, &profile, &env, &args).await
}

#[tauri::command]
pub async fn bridge_connect_botmux(
    app: AppHandle,
    supervisor: State<'_, BridgeSupervisor>,
    shell_env: State<'_, ShellEnvCache>,
    req: ConnectBotmuxRequest,
) -> Result<serde_json::Value, String> {
    let _lease = supervisor.lock_operation().await;
    let state = supervisor.start_locked(&app, &shell_env).await?;
    let profile = app.state::<DesktopAuthState>().profile()?;
    let env = shell_env.get().await;
    let mut args = vec![
        "_desktop".into(),
        "botmux-add".into(),
        "--endpoint".into(),
        req.endpoint,
        "--bot-id".into(),
        req.bot_id,
    ];
    if let Some(channel) = req.channel.filter(|value| !value.trim().is_empty()) {
        args.extend(["--channel".into(), channel]);
    }
    if req.auto_reply == Some(true) {
        args.push("--auto-reply".into());
    }
    let agent = cli_json(&app, &profile, &env, &args).await?;
    restart_bridge_after_change(
        &app,
        &supervisor,
        &shell_env,
        &profile,
        &env,
        &state.state,
        true,
    )
    .await?;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(60);
    while tokio::time::Instant::now() < deadline {
        let status = cli_json(&app, &profile, &env, &["_desktop".into(), "status".into()]).await?;
        if status["state"] == "online" && status["online"].as_u64().unwrap_or(0) > 0 {
            return Ok(agent);
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    Err("Botmux configuration saved, but the gateway did not confirm it online. Check Bridge logs and restart to retry.".into())
}

#[tauri::command]
pub async fn bridge_remove_botmux(
    app: AppHandle,
    supervisor: State<'_, BridgeSupervisor>,
    shell_env: State<'_, ShellEnvCache>,
    id: String,
) -> Result<bool, String> {
    let _lease = supervisor.lock_operation().await;
    let status = supervisor.status().await;
    let profile = app.state::<DesktopAuthState>().profile()?;
    let env = shell_env.get().await;
    let removed = cli_json(
        &app,
        &profile,
        &env,
        &["_desktop".into(), "botmux-remove".into(), id],
    )
    .await?
    .as_bool()
    .unwrap_or(false);
    if removed {
        let _ = restart_bridge_after_change(
            &app,
            &supervisor,
            &shell_env,
            &profile,
            &env,
            &status.state,
            false,
        )
        .await;
    }
    Ok(removed)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliModelOption {
    pub id: String,
    pub label: String,
}

fn parse_tab_separated_models(raw: &str) -> Vec<CliModelOption> {
    let mut seen = std::collections::HashSet::new();
    let mut models = Vec::new();
    for line in raw.lines() {
        let Some((raw_id, raw_label)) = line.split_once('\t') else {
            continue;
        };
        let id = raw_id.trim();
        let label = raw_label.trim();
        if id.is_empty() || id.starts_with('-') || !seen.insert(id.to_string()) {
            continue;
        }
        models.push(CliModelOption {
            id: id.to_string(),
            label: if label.is_empty() {
                id.to_string()
            } else {
                label.to_string()
            },
        });
    }
    models
}

fn parse_codex_models_cache(raw: &str) -> Vec<CliModelOption> {
    let Ok(doc) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    let Some(items) = doc.get("models").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut seen = std::collections::HashSet::new();
    let mut models = Vec::new();
    for item in items {
        if item.get("visibility").and_then(|v| v.as_str()) == Some("hide") {
            continue;
        }
        let Some(id) = item
            .get("slug")
            .or_else(|| item.get("id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.starts_with('-'))
        else {
            continue;
        };
        if !seen.insert(id.to_string()) {
            continue;
        }
        let label = item
            .get("display_name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id);
        models.push(CliModelOption {
            id: id.to_string(),
            label: label.to_string(),
        });
    }
    models
}

#[tauri::command]
pub async fn bridge_list_cli_models(
    shell_env: State<'_, ShellEnvCache>,
    cli: String,
) -> Result<Vec<CliModelOption>, String> {
    if cli == "codex-app" || cli == "codex" {
        let Some(home) = dirs::home_dir() else {
            return Ok(Vec::new());
        };
        let cache_path = home.join(".codex").join("models_cache.json");
        let Ok(raw) = std::fs::read_to_string(cache_path) else {
            return Ok(Vec::new());
        };
        return Ok(parse_codex_models_cache(&raw));
    }
    if cli != "antigravity" {
        return Ok(Vec::new());
    }
    let Some(bin_path) = shell_env.find_binary("agy").await else {
        return Ok(Vec::new());
    };
    let env_map = shell_env.get().await;
    let mut command = Command::new(bin_path);
    command.arg("models").envs(&env_map).kill_on_drop(true);
    let output = tokio::time::timeout(std::time::Duration::from_secs(6), command.output())
        .await
        .ok()
        .and_then(Result::ok);
    let Some(output) = output.filter(|o| o.status.success()) else {
        return Ok(Vec::new());
    };
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(parse_tab_separated_models(&stdout))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_agy_models_output_and_skips_status_lines() {
        let raw = "Fetching available models...\n\
                   gemini-4-neon-high\tGemini 4 Neon (High)\n\
                   gemini-4-neon-high\tDuplicate Should Skip\n\
                   claude-opus-5-5-high\tClaude Opus 5.5 (High)\n\
                   bare-id-only\t\n";
        assert_eq!(
            parse_tab_separated_models(raw),
            vec![
                CliModelOption {
                    id: "gemini-4-neon-high".into(),
                    label: "Gemini 4 Neon (High)".into(),
                },
                CliModelOption {
                    id: "claude-opus-5-5-high".into(),
                    label: "Claude Opus 5.5 (High)".into(),
                },
                CliModelOption {
                    id: "bare-id-only".into(),
                    label: "bare-id-only".into(),
                },
            ]
        );
    }

    #[test]
    fn parses_codex_models_cache_and_filters_hidden_entries() {
        let raw = r#"{
            "models": [
                {"slug": "gpt-6.2-astra", "display_name": "GPT-6.2-Astra", "visibility": "list"},
                {"slug": "gpt-reserve", "display_name": "GPT-Reserve", "visibility": "hide"},
                {"slug": "gpt-6.2-sol", "display_name": "GPT-6.2-Sol", "visibility": "list"},
                {"slug": "gpt-6.2-astra", "display_name": "Duplicate", "visibility": "list"}
            ]
        }"#;
        assert_eq!(
            parse_codex_models_cache(raw),
            vec![
                CliModelOption {
                    id: "gpt-6.2-astra".into(),
                    label: "GPT-6.2-Astra".into(),
                },
                CliModelOption {
                    id: "gpt-6.2-sol".into(),
                    label: "GPT-6.2-Sol".into(),
                },
            ]
        );
    }
}
