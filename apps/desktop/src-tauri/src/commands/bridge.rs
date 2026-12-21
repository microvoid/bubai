use crate::bridge_supervisor::{
    cli_json, query_daemon_status, BridgeState, BridgeStatus, BridgeSupervisor,
};
use crate::commands::auth::DesktopAuthState;
use crate::i18n::DesktopLocaleState;
use crate::shell_env::ShellEnvCache;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use tauri::{AppHandle, Manager, State};
use tokio::process::Command;

/// Canonical 17 Direct CLI runtimes (`(id, display_name, executable)`), kept in sync
/// with `packages/bot-adapters/src/runtimes/cli/types.ts` & `adapters/registry.ts`.
pub(crate) const SUPPORTED_CLIS: &[(&str, &str, &str)] = &[
    ("claude", "Claude Code", "claude"),
    ("codex", "Codex CLI", "codex"),
    ("codex-app", "Codex App", "codex"),
    ("grok", "Grok CLI", "grok"),
    ("antigravity", "Antigravity", "agy"),
    ("opencode", "OpenCode", "opencode"),
    ("opencode2", "OpenCode 2", "opencode2"),
    ("mimocode", "MiMo Code", "mimo"),
    ("cursor", "Cursor Agent", "cursor-agent"),
    ("kimi", "Kimi CLI", "kimi"),
    ("copilot", "GitHub Copilot", "copilot"),
    ("pi", "Pi Coding Agent", "pi"),
    ("oh-my-pi", "Oh My Pi", "omp"),
    ("kiro-cli", "Kiro CLI", "kiro-cli"),
    ("hermes", "Hermes Agent", "hermes"),
    ("minimax", "MiniMax Code", "mcode"),
    ("dsh", "DSH CLI", "dsh"),
];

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
    pub workspace_mode: Option<String>,
    pub worktree_base: Option<String>,
    pub response_style: Option<String>,
    pub delegate_visibility: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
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
    pub workspace_mode: Option<String>,
    pub worktree_base: Option<String>,
    pub response_style: Option<String>,
    pub delegate_visibility: Option<String>,
}

#[tauri::command]
pub async fn bridge_get_status(
    app: AppHandle,
    supervisor: State<'_, BridgeSupervisor>,
    shell_env: State<'_, ShellEnvCache>,
) -> Result<BridgeStatus, String> {
    Ok(supervisor.refresh_status(&app, &shell_env).await)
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
pub async fn bridge_detect_clis(
    shell_env: State<'_, ShellEnvCache>,
    locale_state: State<'_, DesktopLocaleState>,
) -> Result<Vec<DetectedCli>, String> {
    // Botmux is an HTTP bridge, not a Direct CLI. Do not offer a nonfunctional add action.
    // Expose both `codex-app` (JSON-RPC app-server) and `codex` (codex exec) when `codex` is installed.
    let env_map = shell_env.get().await;
    let mut probed_bins: HashMap<&'static str, (Option<PathBuf>, Option<String>)> = HashMap::new();
    let mut results = Vec::with_capacity(SUPPORTED_CLIS.len() + 1);

    for &(id, name, bin_name) in SUPPORTED_CLIS
        .iter()
        .chain(std::iter::once(&("botmux", "Botmux", "botmux")))
    {
        let (found, version) = if let Some(cached) = probed_bins.get(bin_name) {
            cached.clone()
        } else {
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
            let entry = (found, version);
            probed_bins.insert(bin_name, entry.clone());
            entry
        };

        results.push(DetectedCli {
            id: id.into(),
            name: name.into(),
            installed: found.is_some(),
            supported: id != "botmux",
            reason: if id == "botmux" {
                Some(locale_state.botmux_connect_hint())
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
    let is_supported = SUPPORTED_CLIS.iter().any(|&(id, _, _)| id == req.cli);
    if req.name.trim().is_empty() || !is_supported {
        return Err("Choose a supported CLI and enter an agent name".into());
    }
    if !std::path::Path::new(&req.cwd).is_absolute() || !std::path::Path::new(&req.cwd).is_dir() {
        return Err("Choose an existing working directory".into());
    }
    let _state = supervisor.start_locked(&app, &shell_env).await?;
    let profile = app.state::<DesktopAuthState>().profile()?;
    let env = shell_env.get().await;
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
    if let Some(workspace_mode) = req.workspace_mode.filter(|s| !s.trim().is_empty()) {
        args.extend(["--workspace".into(), workspace_mode.trim().into()]);
    }
    if let Some(worktree_base) = req.worktree_base.filter(|s| !s.trim().is_empty()) {
        args.extend(["--worktree-base".into(), worktree_base.trim().into()]);
    }
    if let Some(response_style) = req.response_style.filter(|s| !s.trim().is_empty()) {
        args.extend(["--response-style".into(), response_style.trim().into()]);
    }
    if let Some(delegate_visibility) = req.delegate_visibility.filter(|s| !s.trim().is_empty()) {
        args.extend(["--delegate-visibility".into(), delegate_visibility.trim().into()]);
    }
    let added =
        serde_json::from_value(cli_json(&app, &profile, &env, &args).await?).map_err(|e| e.to_string())?;
    let _ = supervisor.refresh_status(&app, &shell_env).await;
    Ok(added)
}

async fn restart_bridge_after_change(
    app: &AppHandle,
    supervisor: &BridgeSupervisor,
    shell_env: &ShellEnvCache,
    state: &BridgeState,
    require_running: bool,
) -> Result<(), String> {
    if require_running || matches!(state, BridgeState::Running | BridgeState::Starting) {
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
    let status = supervisor.refresh_status(&app, &shell_env).await;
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
        &state.state,
        true,
    )
    .await?;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(60);
    while tokio::time::Instant::now() < deadline {
        if let Some(status) = query_daemon_status(&app, &profile, &shell_env).await {
            if status["state"] == "online" && status["online"].as_u64().unwrap_or(0) > 0 {
                let _ = supervisor.refresh_status(&app, &shell_env).await;
                return Ok(agent);
            }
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
    let status = supervisor.refresh_status(&app, &shell_env).await;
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
            &status.state,
            false,
        )
        .await;
    }
    Ok(removed)
}

fn validate_workshop_installation_id(raw: &str) -> Result<&str, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("Invalid Workshop installation ID".into());
    }
    Ok(trimmed)
}

fn parse_workshop_apply_error_payload(err: &str) -> Option<serde_json::Value> {
    let parsed = serde_json::from_str::<serde_json::Value>(err).ok()?;
    if parsed.is_object()
        && parsed
            .get("installationId")
            .and_then(|v| v.as_str())
            .is_some()
        && parsed.get("ok").and_then(|v| v.as_bool()).is_some()
    {
        Some(parsed)
    } else {
        None
    }
}

#[tauri::command]
pub async fn bridge_workshop_apply(
    app: AppHandle,
    supervisor: State<'_, BridgeSupervisor>,
    shell_env: State<'_, ShellEnvCache>,
    installation_id: String,
    dry_run: Option<bool>,
) -> Result<serde_json::Value, String> {
    let trimmed_id = validate_workshop_installation_id(&installation_id)?.to_string();
    let is_dry_run = dry_run == Some(true);
    let _operation = supervisor.lock_operation().await;
    if !is_dry_run {
        let _state = supervisor.start_locked(&app, &shell_env).await?;
    }
    let profile = app.state::<DesktopAuthState>().profile()?;
    let env = shell_env.get().await;
    let mut args = vec![
        "workshop".into(),
        "apply".into(),
        trimmed_id,
        "--json".into(),
    ];
    if is_dry_run {
        args.push("--dry-run".into());
    }
    let result = match cli_json(&app, &profile, &env, &args).await {
        Ok(value) => value,
        Err(err) => match parse_workshop_apply_error_payload(&err) {
            Some(structured) => structured,
            None => return Err(err),
        },
    };
    if !is_dry_run {
        let _ = supervisor.refresh_status(&app, &shell_env).await;
    }
    Ok(result)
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

    #[test]
    fn supported_clis_cover_all_17_canonical_runtimes() {
        assert_eq!(SUPPORTED_CLIS.len(), 17);
        let expected = [
            ("claude", "claude"),
            ("codex", "codex"),
            ("codex-app", "codex"),
            ("grok", "grok"),
            ("antigravity", "agy"),
            ("opencode", "opencode"),
            ("opencode2", "opencode2"),
            ("mimocode", "mimo"),
            ("cursor", "cursor-agent"),
            ("kimi", "kimi"),
            ("copilot", "copilot"),
            ("pi", "pi"),
            ("oh-my-pi", "omp"),
            ("kiro-cli", "kiro-cli"),
            ("hermes", "hermes"),
            ("minimax", "mcode"),
            ("dsh", "dsh"),
        ];
        for (i, &(id, bin)) in expected.iter().enumerate() {
            assert_eq!(SUPPORTED_CLIS[i].0, id);
            assert_eq!(SUPPORTED_CLIS[i].2, bin);
            assert!(!SUPPORTED_CLIS[i].1.is_empty());
        }
    }

    #[test]
    fn validates_workshop_installation_ids() {
        assert_eq!(
            validate_workshop_installation_id("  inst_abc-123  ").unwrap(),
            "inst_abc-123"
        );
        for invalid in ["", "   ", "-flag", "inst 1", "inst/1", "inst;rm", "inst\n1"] {
            assert!(validate_workshop_installation_id(invalid).is_err());
        }
    }

    #[test]
    fn recovers_structured_workshop_apply_json_from_nonzero_exit() {
        let payload = r#"{"ok":false,"installationId":"inst_1","preflight":[]}"#;
        let parsed = parse_workshop_apply_error_payload(payload).expect("should parse");
        assert_eq!(parsed["ok"], serde_json::json!(false));
        assert_eq!(parsed["installationId"], serde_json::json!("inst_1"));
        assert!(parse_workshop_apply_error_payload("Installation not found").is_none());
        assert!(parse_workshop_apply_error_payload(r#"{"error":"boom"}"#).is_none());
    }

    #[test]
    fn deserializes_direct_and_official_pi_local_agents() {
        let raw = serde_json::json!([
            {
                "id": "direct-1",
                "name": "Local Codex",
                "cli": "codex-app",
                "cwd": "/tmp/work",
                "channel": null,
                "autoReply": false,
                "permission": "workspace-write",
                "model": null
            },
            {
                "id": "pi-official-deadbeef",
                "name": "BubAI Assistant",
                "cli": "pi",
                "cwd": "/Users/demo",
                "channel": null,
                "autoReply": false,
                "permission": "workspace-write",
                "model": "bubai-default",
                "kind": "pi",
                "origin": "official-default",
                "provider": "bubai"
            }
        ]);
        let agents: Vec<LocalAgentConfig> = serde_json::from_value(raw).expect("valid list");
        assert_eq!(agents.len(), 2);
        assert_eq!(agents[0].kind, None);
        assert_eq!(agents[0].origin, None);
        assert_eq!(agents[0].provider, None);
        assert_eq!(agents[1].kind.as_deref(), Some("pi"));
        assert_eq!(agents[1].origin.as_deref(), Some("official-default"));
        assert_eq!(agents[1].provider.as_deref(), Some("bubai"));
    }
}
