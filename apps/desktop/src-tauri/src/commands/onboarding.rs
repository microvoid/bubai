use crate::bridge_supervisor::BridgeSupervisor;
#[cfg(unix)]
use crate::bridge_supervisor::query_daemon_socket;
use crate::commands::auth::{normalize_server_url, write_private_json, DesktopAuthState};
use crate::shell_env::ShellEnvCache;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::time::Duration;
use tauri::{AppHandle, Manager, State};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredCliBot {
    pub id: String,
    pub name: String,
    pub cli: String,
    pub cwd: String,
    pub server_url: Option<String>,
    pub matches_current_server: bool,
    pub already_in_desktop: bool,
    pub permission: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub service_tier: Option<String>,
    pub workspace_mode: Option<String>,
    pub worktree_base: Option<String>,
    pub response_style: Option<String>,
    pub delegate_visibility: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliBotDiscoveryResult {
    pub config_path: String,
    pub cli_daemon_running: bool,
    pub cli_daemon_pid: Option<u32>,
    pub bots: Vec<DiscoveredCliBot>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportCliBotsRequest {
    pub bot_ids: Vec<String>,
    pub takeover: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportCliBotsResult {
    pub imported_count: usize,
    pub stopped_cli_daemon: bool,
}

fn home_dir() -> Option<PathBuf> {
    dirs::home_dir()
}

fn read_json_file(path: &Path) -> Option<Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn same_config_dir(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

fn read_running_pid(pid_path: &Path) -> Option<u32> {
    let raw = std::fs::read_to_string(pid_path).ok()?;
    let pid: u32 = raw.trim().parse().ok()?;
    if pid == 0 {
        return None;
    }
    #[cfg(unix)]
    {
        let status = std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .ok()?;
        if status.success() {
            return Some(pid);
        }
        None
    }
    #[cfg(not(unix))]
    {
        Some(pid)
    }
}

fn discover_cli_bots_from_dirs(
    global_dir: &Path,
    desktop_dir: Option<&Path>,
    current_server_url: Option<&str>,
    live_daemon_status: Option<&Value>,
) -> CliBotDiscoveryResult {
    let global_config_path = global_dir.join("config.json");
    let socket_pid = live_daemon_status
        .and_then(|s| s.get("pid"))
        .and_then(Value::as_u64)
        .map(|p| p as u32);
    let cli_daemon_pid = socket_pid.or_else(|| read_running_pid(&global_dir.join("daemon.pid")));
    let cli_daemon_running = live_daemon_status.is_some() || cli_daemon_pid.is_some();

    let normalized_current = current_server_url
        .and_then(|s| normalize_server_url(s).ok())
        .map(|s| s.to_lowercase());

    let Some(doc) = read_json_file(&global_config_path) else {
        return CliBotDiscoveryResult {
            config_path: global_config_path.to_string_lossy().into(),
            cli_daemon_running,
            cli_daemon_pid,
            bots: Vec::new(),
        };
    };

    let shares_dir = desktop_dir.is_some_and(|dir| same_config_dir(global_dir, dir));
    let desktop_existing_ids: BTreeSet<String> = if shares_dir {
        doc.get("desktopBindings")
            .and_then(Value::as_object)
            .map(|bindings| bindings.keys().cloned().collect())
            .unwrap_or_default()
    } else {
        desktop_dir
            .and_then(|dir| read_json_file(&dir.join("config.json")))
            .and_then(|desktop_doc| {
                desktop_doc
                    .get("localAgents")
                    .and_then(Value::as_array)
                    .cloned()
            })
            .unwrap_or_default()
            .into_iter()
            .filter_map(|item| {
                item.get("externalId")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .collect()
    };

    let global_server = doc
        .get("serverUrl")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let normalized_global = global_server
        .as_deref()
        .and_then(|s| normalize_server_url(s).ok())
        .map(|s| s.to_lowercase());
    let matches_server = match (&normalized_current, &normalized_global) {
        (Some(a), Some(b)) => a == b,
        (None, _) => true,
        _ => false,
    };

    let agents = doc
        .get("localAgents")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut bots = Vec::new();
    for item in agents {
        let Some(id) = item.get("externalId").and_then(Value::as_str) else {
            continue;
        };
        let Some(name) = item.get("name").and_then(Value::as_str) else {
            continue;
        };
        let Some(cli) = item.get("cliId").and_then(Value::as_str) else {
            continue;
        };
        let cwd = item
            .get("workingDir")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let runtime = item.get("runtime");
        bots.push(DiscoveredCliBot {
            id: id.into(),
            name: name.into(),
            cli: cli.into(),
            cwd,
            server_url: global_server.clone(),
            matches_current_server: matches_server,
            already_in_desktop: desktop_existing_ids.contains(id),
            permission: item
                .get("permissionMode")
                .and_then(Value::as_str)
                .map(str::to_owned),
            model: runtime
                .and_then(|r| r.get("model"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            reasoning_effort: runtime
                .and_then(|r| r.get("reasoningEffort"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            service_tier: runtime
                .and_then(|r| r.get("serviceTier"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            workspace_mode: runtime
                .and_then(|r| r.get("workspaceMode"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            worktree_base: runtime
                .and_then(|r| r.get("worktreeBase"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            response_style: runtime
                .and_then(|r| r.get("responseStyle"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            delegate_visibility: runtime
                .and_then(|r| r.get("delegateVisibility"))
                .and_then(Value::as_str)
                .map(str::to_owned),
        });
    }

    CliBotDiscoveryResult {
        config_path: global_config_path.to_string_lossy().into(),
        cli_daemon_running,
        cli_daemon_pid,
        bots,
    }
}

fn import_cli_bots_into_profile(
    global_dir: &Path,
    desktop_dir: &Path,
    bot_ids: &[String],
) -> Result<usize, String> {
    let selected: BTreeSet<&str> = bot_ids.iter().map(String::as_str).collect();
    if selected.is_empty() {
        return Ok(0);
    }

    if same_config_dir(global_dir, desktop_dir) {
        let config_path = desktop_dir.join("config.json");
        let mut doc = read_json_file(&config_path)
            .ok_or("Global BubCLI configuration (~/.bubai/config.json) not found")?;
        let obj = doc
            .as_object_mut()
            .ok_or("Desktop bridge configuration must be an object")?;
        let local_agent_ids: Vec<String> = obj
            .get("localAgents")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        item.get("externalId")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                    })
                    .collect()
            })
            .unwrap_or_default();

        if !obj.get("desktopBindings").is_some_and(Value::is_object) {
            obj.insert("desktopBindings".into(), json!({}));
        }
        let bindings = obj
            .get_mut("desktopBindings")
            .and_then(Value::as_object_mut)
            .ok_or("Desktop bindings must be an object")?;

        let mut imported = 0usize;
        for id in local_agent_ids {
            if !selected.contains(id.as_str()) || bindings.contains_key(&id) {
                continue;
            }
            bindings.insert(id, json!({ "autoReply": false }));
            imported += 1;
        }

        if imported > 0 {
            write_private_json(&config_path, &doc)?;
        }
        return Ok(imported);
    }

    let global_doc = read_json_file(&global_dir.join("config.json"))
        .ok_or("Global BubCLI configuration (~/.bubai/config.json) not found")?;
    let global_agents = global_doc
        .get("localAgents")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let desktop_config_path = desktop_dir.join("config.json");
    let mut desktop_doc = read_json_file(&desktop_config_path).unwrap_or_else(|| json!({}));
    let obj = desktop_doc
        .as_object_mut()
        .ok_or("Desktop bridge configuration must be an object")?;
    let mut desktop_agents = obj
        .get("localAgents")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let existing_ids: BTreeSet<String> = desktop_agents
        .iter()
        .filter_map(|item| {
            item.get("externalId")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .collect();

    let mut newly_imported_ids = Vec::new();
    for agent in global_agents {
        let Some(id) = agent.get("externalId").and_then(Value::as_str) else {
            continue;
        };
        if !selected.contains(id) || existing_ids.contains(id) {
            continue;
        }
        newly_imported_ids.push(id.to_owned());
        desktop_agents.push(agent);
    }

    let imported = newly_imported_ids.len();
    if imported > 0 {
        obj.insert("localAgents".into(), Value::Array(desktop_agents));
        if !obj.get("desktopBindings").is_some_and(Value::is_object) {
            obj.insert("desktopBindings".into(), json!({}));
        }
        if let Some(bindings) = obj.get_mut("desktopBindings").and_then(Value::as_object_mut) {
            for id in newly_imported_ids {
                bindings
                    .entry(id)
                    .or_insert_with(|| json!({ "autoReply": false }));
            }
        }
        write_private_json(&desktop_config_path, &desktop_doc)?;
    }
    Ok(imported)
}

#[tauri::command]
pub async fn bridge_discover_cli_bots(app: AppHandle) -> Result<CliBotDiscoveryResult, String> {
    let Some(home) = home_dir() else {
        return Ok(CliBotDiscoveryResult {
            config_path: "~/.bubai/config.json".into(),
            cli_daemon_running: false,
            cli_daemon_pid: None,
            bots: Vec::new(),
        });
    };
    let global_dir = home.join(".bubai");
    let profile = app.state::<DesktopAuthState>().profile().ok();
    #[cfg(unix)]
    let live_status = query_daemon_socket(&global_dir, "status", Duration::from_secs(2)).await;
    #[cfg(not(unix))]
    let live_status: Option<Value> = None;

    Ok(discover_cli_bots_from_dirs(
        &global_dir,
        profile.as_ref().map(|p| p.config_dir.as_path()),
        profile.as_ref().map(|p| p.server_url.as_str()),
        live_status.as_ref(),
    ))
}

#[tauri::command]
pub async fn bridge_import_cli_bots(
    app: AppHandle,
    supervisor: State<'_, BridgeSupervisor>,
    shell_env: State<'_, ShellEnvCache>,
    req: ImportCliBotsRequest,
) -> Result<ImportCliBotsResult, String> {
    let _lease = supervisor.lock_operation().await;
    let home = home_dir().ok_or("Could not resolve home directory")?;
    let global_dir = home.join(".bubai");
    let profile = app.state::<DesktopAuthState>().profile()?;
    let imported_count =
        import_cli_bots_into_profile(&global_dir, &profile.config_dir, &req.bot_ids)?;

    let mut stopped_cli_daemon = false;
    let same_config_dir = global_dir == profile.config_dir;
    if req.takeover {
        if !same_config_dir {
            #[cfg(unix)]
            {
                if let Some(status) =
                    query_daemon_socket(&global_dir, "status", Duration::from_secs(2)).await
                {
                    let stop_cmd = if status["supportsSafeStop"].as_bool() == Some(true) {
                        r#"stop {"source":"desktop-takeover","allowDowngrade":true}"#
                    } else {
                        "stop"
                    };
                    let _ = query_daemon_socket(&global_dir, stop_cmd, Duration::from_secs(3)).await;
                    for _ in 0..30 {
                        if query_daemon_socket(&global_dir, "status", Duration::from_millis(500))
                            .await
                            .is_none()
                        {
                            stopped_cli_daemon = true;
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                }
            }
            if let Some(pid) = read_running_pid(&global_dir.join("daemon.pid")) {
                #[cfg(unix)]
                {
                    let _ = std::process::Command::new("kill")
                        .args(["-TERM", &pid.to_string()])
                        .status();
                    for _ in 0..30 {
                        if read_running_pid(&global_dir.join("daemon.pid")).is_none() {
                            stopped_cli_daemon = true;
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                }
            }
        }
        if imported_count > 0 || stopped_cli_daemon || same_config_dir {
            supervisor.restart_locked(&app, &shell_env).await?;
        }
    }

    Ok(ImportCliBotsResult {
        imported_count,
        stopped_cli_daemon,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("bubai-onboarding-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn discovers_and_imports_matching_cli_bots_without_mutating_global_config() {
        let root = temp_dir("cli-bots");
        let global_dir = root.join("global");
        let desktop_dir = root.join("desktop");
        std::fs::create_dir_all(&global_dir).unwrap();
        std::fs::create_dir_all(&desktop_dir).unwrap();

        let global_json = json!({
            "serverUrl": "https://bubai.app",
            "localAgents": [
                {
                    "externalId": "cli-codex-1",
                    "name": "Local Codex Dev",
                    "cliId": "codex",
                    "workingDir": "/Users/me/Projects/bubai",
                    "permissionMode": "workspace-write",
                    "runtime": {
                        "model": "gpt-5",
                        "reasoningEffort": "high",
                        "workspaceMode": "worktree-auto",
                        "worktreeBase": "origin/main"
                    }
                }
            ]
        });
        std::fs::write(
            global_dir.join("config.json"),
            serde_json::to_string_pretty(&global_json).unwrap(),
        )
        .unwrap();

        let matched = discover_cli_bots_from_dirs(
            &global_dir,
            Some(&desktop_dir),
            Some("https://bubai.app/"),
            None,
        );
        assert_eq!(matched.bots.len(), 1);
        assert!(!matched.cli_daemon_running);
        assert!(matched.bots[0].matches_current_server);
        assert!(!matched.bots[0].already_in_desktop);
        assert_eq!(matched.bots[0].model.as_deref(), Some("gpt-5"));
        assert_eq!(matched.bots[0].workspace_mode.as_deref(), Some("worktree-auto"));
        assert_eq!(matched.bots[0].worktree_base.as_deref(), Some("origin/main"));

        let mismatched = discover_cli_bots_from_dirs(
            &global_dir,
            Some(&desktop_dir),
            Some("https://other.bubai.app"),
            None,
        );
        assert!(!mismatched.bots[0].matches_current_server);

        let imported =
            import_cli_bots_into_profile(&global_dir, &desktop_dir, &["cli-codex-1".into()])
                .unwrap();
        assert_eq!(imported, 1);

        let after = discover_cli_bots_from_dirs(
            &global_dir,
            Some(&desktop_dir),
            Some("https://bubai.app"),
            None,
        );
        assert!(after.bots[0].already_in_desktop);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn discovers_and_binds_cli_bots_when_sharing_same_config_dir() {
        let root = temp_dir("shared-bubai");
        let shared_dir = root.join(".bubai");
        std::fs::create_dir_all(&shared_dir).unwrap();

        let shared_json = json!({
            "serverUrl": "https://bubai.app",
            "localAgents": [
                {
                    "externalId": "cli-only-1",
                    "name": "CLI Bot",
                    "cliId": "claude",
                    "workingDir": "/Users/me/Projects/bubai"
                },
                {
                    "externalId": "desktop-bound-1",
                    "name": "Desktop Bot",
                    "cliId": "codex-app",
                    "workingDir": "/Users/me/Projects/bubai"
                }
            ],
            "desktopBindings": {
                "desktop-bound-1": { "autoReply": true }
            }
        });
        std::fs::write(
            shared_dir.join("config.json"),
            serde_json::to_string_pretty(&shared_json).unwrap(),
        )
        .unwrap();

        let live_socket_status = json!({ "state": "online", "pid": 98765, "online": 2 });
        let discovered = discover_cli_bots_from_dirs(
            &shared_dir,
            Some(&shared_dir),
            Some("https://bubai.app"),
            Some(&live_socket_status),
        );
        assert!(discovered.cli_daemon_running);
        assert_eq!(discovered.cli_daemon_pid, Some(98765));
        assert_eq!(discovered.bots.len(), 2);
        assert_eq!(discovered.bots[0].id, "cli-only-1");
        assert!(!discovered.bots[0].already_in_desktop);
        assert_eq!(discovered.bots[0].workspace_mode, None);
        assert_eq!(discovered.bots[0].worktree_base, None);
        assert_eq!(discovered.bots[1].id, "desktop-bound-1");
        assert!(discovered.bots[1].already_in_desktop);

        // Importing binds only the unbound selected bot in desktopBindings
        let imported = import_cli_bots_into_profile(
            &shared_dir,
            &shared_dir,
            &["cli-only-1".into(), "desktop-bound-1".into()],
        )
        .unwrap();
        assert_eq!(imported, 1);

        let updated_doc = read_json_file(&shared_dir.join("config.json")).unwrap();
        assert_eq!(
            updated_doc["desktopBindings"]["cli-only-1"]["autoReply"],
            false
        );
        assert_eq!(
            updated_doc["desktopBindings"]["desktop-bound-1"]["autoReply"],
            true
        );

        let after = discover_cli_bots_from_dirs(
            &shared_dir,
            Some(&shared_dir),
            Some("https://bubai.app"),
            None,
        );
        assert!(after.bots.iter().all(|b| b.already_in_desktop));

        let _ = std::fs::remove_dir_all(&root);
    }
}
