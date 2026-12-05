use crate::bridge_supervisor::BridgeSupervisor;
use crate::commands::auth::{normalize_server_url, write_private_json, DesktopAuthState};
use crate::shell_env::ShellEnvCache;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredLocalProject {
    pub name: String,
    pub path: String,
    pub sources: Vec<String>,
    pub last_active_ms: u64,
}

fn home_dir() -> Option<PathBuf> {
    dirs::home_dir()
}

fn read_json_file(path: &Path) -> Option<Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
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
) -> CliBotDiscoveryResult {
    let global_config_path = global_dir.join("config.json");
    let cli_daemon_pid = read_running_pid(&global_dir.join("daemon.pid"));
    let normalized_current = current_server_url
        .and_then(|s| normalize_server_url(s).ok())
        .map(|s| s.to_lowercase());

    let desktop_existing_ids: BTreeSet<String> = desktop_dir
        .and_then(|dir| read_json_file(&dir.join("config.json")))
        .and_then(|doc| doc.get("localAgents").and_then(Value::as_array).cloned())
        .unwrap_or_default()
        .into_iter()
        .filter_map(|item| item.get("externalId").and_then(Value::as_str).map(str::to_owned))
        .collect();

    let Some(doc) = read_json_file(&global_config_path) else {
        return CliBotDiscoveryResult {
            config_path: global_config_path.to_string_lossy().into(),
            cli_daemon_running: cli_daemon_pid.is_some(),
            cli_daemon_pid,
            bots: Vec::new(),
        };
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
        });
    }

    CliBotDiscoveryResult {
        config_path: global_config_path.to_string_lossy().into(),
        cli_daemon_running: cli_daemon_pid.is_some(),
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
        .filter_map(|item| item.get("externalId").and_then(Value::as_str).map(str::to_owned))
        .collect();

    let mut imported = 0usize;
    for agent in global_agents {
        let Some(id) = agent.get("externalId").and_then(Value::as_str) else {
            continue;
        };
        if !selected.contains(id) || existing_ids.contains(id) {
            continue;
        }
        desktop_agents.push(agent);
        imported += 1;
    }

    if imported > 0 {
        obj.insert("localAgents".into(), Value::Array(desktop_agents));
        write_private_json(&desktop_config_path, &desktop_doc)?;
    }
    Ok(imported)
}

pub fn is_excluded_project_path(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    #[cfg(windows)]
    let raw = raw.replace('\\', "/");
    let lower = raw.to_lowercase();
    if raw.starts_with("/tmp/")
        || raw == "/tmp"
        || raw.starts_with("/private/tmp/")
        || raw.starts_with("/var/")
        || raw.starts_with("/private/var/")
        || lower.contains("/.cache/")
        || lower.contains("botmux-session-tmp")
        || lower.contains("/downloads/")
        || lower.ends_with("/downloads")
        || lower.contains("/.trash/")
        || lower.contains("/node_modules/")
    {
        return true;
    }
    // Exclude Codex ephemeral dated session folders: ~/Documents/Codex/YYYY-MM-DD/...
    if let Some(idx) = lower.find("/documents/codex/") {
        let rest = &lower[idx + "/documents/codex/".len()..];
        let bytes = rest.as_bytes();
        if bytes.len() >= 10
            && bytes[0..4].iter().all(u8::is_ascii_digit)
            && bytes[4] == b'-'
            && bytes[5..7].iter().all(u8::is_ascii_digit)
            && bytes[7] == b'-'
            && bytes[8..10].iter().all(u8::is_ascii_digit)
        {
            return true;
        }
    }
    false
}

fn dir_mtime_ms(path: &Path) -> u64 {
    let git_meta = std::fs::metadata(path.join(".git")).ok();
    let dir_meta = std::fs::metadata(path).ok();
    let modified = git_meta
        .and_then(|m| m.modified().ok())
        .or_else(|| dir_meta.and_then(|m| m.modified().ok()))
        .unwrap_or(SystemTime::UNIX_EPOCH);
    modified
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn parse_codex_config_projects(config_toml: &Path) -> Vec<(PathBuf, u64)> {
    let Ok(raw) = std::fs::read_to_string(config_toml) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("[projects.\"") {
            if let Some(end) = rest.find("\"]") {
                let candidate = PathBuf::from(&rest[..end]);
                let mtime = dir_mtime_ms(&candidate);
                out.push((candidate, mtime));
            }
        }
    }
    out
}

fn parse_claude_projects(claude_projects_dir: &Path) -> Vec<(PathBuf, u64)> {
    let Ok(entries) = std::fs::read_dir(claude_projects_dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let mtime = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        // Prefer reading actual `cwd` from the newest .jsonl session header when available.
        let mut cwd_found: Option<PathBuf> = None;
        if let Ok(files) = std::fs::read_dir(&path) {
            for f in files.flatten().take(5) {
                let fp = f.path();
                if fp.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                    continue;
                }
                if let Ok(content) = std::fs::read_to_string(&fp) {
                    for line in content.lines().take(5) {
                        if let Ok(val) = serde_json::from_str::<Value>(line) {
                            if let Some(cwd) = val.get("cwd").and_then(Value::as_str) {
                                cwd_found = Some(PathBuf::from(cwd));
                                break;
                            }
                        }
                    }
                }
                if cwd_found.is_some() {
                    break;
                }
            }
        }
        if let Some(cwd) = cwd_found {
            out.push((cwd, mtime));
        }
    }
    out
}

pub fn discover_local_projects_from_home(home: &Path, limit: usize) -> Vec<DiscoveredLocalProject> {
    let mut aggregated: BTreeMap<PathBuf, (BTreeSet<String>, u64)> = BTreeMap::new();

    let mut record = |candidate: PathBuf, source: &str, mtime_ms: u64| {
        if !candidate.is_absolute() || !candidate.is_dir() || is_excluded_project_path(&candidate) {
            return;
        }
        if !candidate.join(".git").exists() {
            return;
        }
        let canonical = std::fs::canonicalize(&candidate).unwrap_or(candidate);
        let entry = aggregated
            .entry(canonical.clone())
            .or_insert_with(|| (BTreeSet::new(), dir_mtime_ms(&canonical)));
        entry.0.insert(source.into());
        if mtime_ms > entry.1 {
            entry.1 = mtime_ms;
        }
    };

    for (path, mtime) in parse_codex_config_projects(&home.join(".codex/config.toml")) {
        record(path, "Codex", mtime);
    }
    for (path, mtime) in parse_claude_projects(&home.join(".claude/projects")) {
        record(path, "Claude", mtime);
    }
    // Also include existing BubCLI local agent working directories if they are Git repos
    if let Some(doc) = read_json_file(&home.join(".bubai/config.json")) {
        if let Some(agents) = doc.get("localAgents").and_then(Value::as_array) {
            for agent in agents {
                if let Some(cwd) = agent.get("workingDir").and_then(Value::as_str) {
                    let p = PathBuf::from(cwd);
                    let mtime = dir_mtime_ms(&p);
                    record(p, "BubCLI", mtime);
                }
            }
        }
    }

    let mut projects: Vec<DiscoveredLocalProject> = aggregated
        .into_iter()
        .filter_map(|(path, (sources, last_active_ms))| {
            let name = path.file_name()?.to_string_lossy().to_string();
            Some(DiscoveredLocalProject {
                name,
                path: path.to_string_lossy().to_string(),
                sources: sources.into_iter().collect(),
                last_active_ms,
            })
        })
        .collect();

    projects.sort_by(|a, b| {
        b.sources
            .len()
            .cmp(&a.sources.len())
            .then_with(|| b.last_active_ms.cmp(&a.last_active_ms))
            .then_with(|| a.name.cmp(&b.name))
    });
    projects.truncate(limit);
    projects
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
    let profile = app.state::<DesktopAuthState>().profile().ok();
    Ok(discover_cli_bots_from_dirs(
        &home.join(".bubai"),
        profile.as_ref().map(|p| p.config_dir.as_path()),
        profile.as_ref().map(|p| p.server_url.as_str()),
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
    let imported_count = import_cli_bots_into_profile(&global_dir, &profile.config_dir, &req.bot_ids)?;

    let mut stopped_cli_daemon = false;
    if req.takeover {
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
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
            }
        }
        if imported_count > 0 || stopped_cli_daemon {
            supervisor.restart_locked(&app, &shell_env).await?;
        }
    }

    Ok(ImportCliBotsResult {
        imported_count,
        stopped_cli_daemon,
    })
}

#[tauri::command]
pub async fn bridge_discover_local_projects() -> Result<Vec<DiscoveredLocalProject>, String> {
    let Some(home) = home_dir() else {
        return Ok(Vec::new());
    };
    Ok(discover_local_projects_from_home(&home, 5))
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
    fn filters_out_ephemeral_and_non_git_directories() {
        assert!(is_excluded_project_path(Path::new("/tmp/foo")));
        assert!(is_excluded_project_path(Path::new(
            "/Users/me/.cache/botmux-session-tmp/123"
        )));
        assert!(is_excluded_project_path(Path::new(
            "/Users/me/Documents/Codex/2026-08-01/dia"
        )));
        #[cfg(windows)]
        assert!(is_excluded_project_path(Path::new(
            r"C:\Users\me\Documents\Codex\2026-08-01\dia"
        )));
        assert!(!is_excluded_project_path(Path::new(
            "/Users/me/Projects/github/bubai"
        )));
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
                    "runtime": { "model": "gpt-5", "reasoningEffort": "high" }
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
        );
        assert_eq!(matched.bots.len(), 1);
        assert!(matched.bots[0].matches_current_server);
        assert!(!matched.bots[0].already_in_desktop);
        assert_eq!(matched.bots[0].model.as_deref(), Some("gpt-5"));

        let mismatched = discover_cli_bots_from_dirs(
            &global_dir,
            Some(&desktop_dir),
            Some("https://other.bubai.app"),
        );
        assert!(!mismatched.bots[0].matches_current_server);

        let imported = import_cli_bots_into_profile(
            &global_dir,
            &desktop_dir,
            &["cli-codex-1".into()],
        )
        .unwrap();
        assert_eq!(imported, 1);

        let after = discover_cli_bots_from_dirs(
            &global_dir,
            Some(&desktop_dir),
            Some("https://bubai.app"),
        );
        assert!(after.bots[0].already_in_desktop);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn discovers_git_projects_across_codex_and_claude_and_skips_noise() {
        let root = temp_dir("projects");
        let fake_home = root.join("home");
        let repo_a = root.join("repos/bubai");
        let repo_non_git = root.join("repos/scratch");
        let ephemeral = fake_home.join("Documents/Codex/2026-08-01/dia");
        std::fs::create_dir_all(repo_a.join(".git")).unwrap();
        std::fs::create_dir_all(&repo_non_git).unwrap();
        std::fs::create_dir_all(ephemeral.join(".git")).unwrap();
        std::fs::create_dir_all(fake_home.join(".codex")).unwrap();
        std::fs::create_dir_all(fake_home.join(".claude/projects/proj-a")).unwrap();

        let toml_path = |path: &Path| {
            path.to_string_lossy()
                .replace(std::path::MAIN_SEPARATOR, "/")
        };
        std::fs::write(
            fake_home.join(".codex/config.toml"),
            format!(
                "[projects.\"{}\"]\ntrust_level = \"trusted\"\n[projects.\"{}\"]\n[projects.\"{}\"]\n",
                toml_path(&repo_a),
                toml_path(&repo_non_git),
                toml_path(&ephemeral)
            ),
        )
        .unwrap();
        std::fs::write(
            fake_home.join(".claude/projects/proj-a/session.jsonl"),
            format!("{}\n", json!({ "cwd": repo_a })),
        )
        .unwrap();

        let projects = discover_local_projects_from_home(&fake_home, 5);
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].name, "bubai");
        assert_eq!(projects[0].sources, vec!["Claude", "Codex"]);

        let _ = std::fs::remove_dir_all(&root);
    }
}
