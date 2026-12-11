use crate::bridge_supervisor::{BridgeState, BridgeSupervisor};
use crate::commands::http::HttpClientState;
use crate::telemetry;
use chrono::{SecondsFormat, Utc};
use flate2::write::GzEncoder;
use flate2::Compression;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use tauri::{AppHandle, Manager};

pub const MAX_RAW_DIAGNOSTICS_BYTES: usize = 2 * 1024 * 1024; // 2 MiB
pub const MAX_COMPRESSED_DIAGNOSTICS_BYTES: usize = 5 * 1024 * 1024; // 5 MiB
const DEFAULT_TELEMETRY_ENDPOINT: &str = "https://telemetry.bubai.app";
pub(crate) const DIAGNOSTICS_APP_HEADER: &str = "X-Telemetry-App";
pub(crate) const DIAGNOSTICS_RELEASE_HEADER: &str = "X-Telemetry-Release";
pub(crate) const DIAGNOSTICS_PLATFORM_HEADER: &str = "X-Telemetry-Platform";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UploadDiagnosticsResult {
    pub ticket_id: String,
    pub uploaded_bytes: usize,
    pub uploaded_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadDiagnosticsOptions {
    pub endpoint: Option<String>,
    pub token: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiagnosticsUploadResponse {
    ok: bool,
    ticket_id: Option<String>,
    uploaded_at: Option<String>,
}

fn non_empty_trimmed(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(ToString::to_string)
}

pub(crate) fn resolve_endpoint(
    option_endpoint: Option<&str>,
    env_endpoint: Option<&str>,
    compile_endpoint: Option<&str>,
) -> String {
    let raw = non_empty_trimmed(option_endpoint)
        .or_else(|| non_empty_trimmed(env_endpoint))
        .or_else(|| non_empty_trimmed(compile_endpoint))
        .unwrap_or_else(|| DEFAULT_TELEMETRY_ENDPOINT.to_string());
    raw.trim_end_matches('/').to_string()
}

pub(crate) fn resolve_token(
    option_token: Option<&str>,
    env_token: Option<&str>,
    compile_token: Option<&str>,
) -> Option<String> {
    non_empty_trimmed(option_token)
        .or_else(|| non_empty_trimmed(env_token))
        .or_else(|| non_empty_trimmed(compile_token))
}

fn bridge_state_label(state: &BridgeState) -> &'static str {
    match state {
        BridgeState::Stopped => "stopped",
        BridgeState::Starting => "starting",
        BridgeState::Running => "running",
        BridgeState::Error => "error",
    }
}

fn read_tail_utf8(path: &Path, max_bytes: usize) -> String {
    let Ok(mut file) = File::open(path) else {
        return String::new();
    };
    let Ok(meta) = file.metadata() else {
        return String::new();
    };
    let file_len = meta.len();
    let max_u64 = max_bytes as u64;
    if file_len > max_u64 {
        let _ = file.seek(SeekFrom::Start(file_len - max_u64));
    }
    let mut buf = Vec::with_capacity(file_len.min(max_u64) as usize);
    if file.read_to_end(&mut buf).is_err() {
        return String::new();
    }
    String::from_utf8_lossy(&buf).into_owned()
}

fn take_tail_utf8(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    if max_bytes == 0 {
        return String::new();
    }
    let mut start = text.len() - max_bytes;
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_string()
}

fn append_tar_entry<W: Write>(
    builder: &mut tar::Builder<W>,
    name: &str,
    data: &[u8],
) -> Result<(), String> {
    let mut header = tar::Header::new_gnu();
    header.set_size(data.len() as u64);
    header.set_mode(0o644);
    header.set_cksum();
    builder
        .append_data(&mut header, name, data)
        .map_err(|e| format!("Failed to append {name} to diagnostics archive: {e}"))
}

pub(crate) fn build_diagnostics_archive(
    desktop_log_path: &Path,
    bridge_log_path: &Path,
    bridge_state: &str,
    max_raw_bytes: usize,
) -> Result<Vec<u8>, String> {
    let summary_value = json!({
        "app": "desktop",
        "version": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "bridge_state": bridge_state,
        "collected_at": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
    });
    let summary_raw =
        serde_json::to_string_pretty(&summary_value).map_err(|e| e.to_string())?;
    let summary = take_tail_utf8(&telemetry::sanitize_text(&summary_raw), max_raw_bytes);

    let remaining = max_raw_bytes.saturating_sub(summary.len());

    // Read up to `max_raw_bytes` from each log file, then sanitize and enforce the combined raw cap.
    let desktop_sanitized = telemetry::sanitize_text(&read_tail_utf8(desktop_log_path, max_raw_bytes));
    let bridge_sanitized = telemetry::sanitize_text(&read_tail_utf8(bridge_log_path, max_raw_bytes));

    let (desktop_final, bridge_final) =
        if desktop_sanitized.len().saturating_add(bridge_sanitized.len()) <= remaining {
            (desktop_sanitized, bridge_sanitized)
        } else {
            let half = remaining / 2;
            let (desktop_budget, bridge_budget) = if desktop_sanitized.len() <= half {
                (desktop_sanitized.len(), remaining - desktop_sanitized.len())
            } else if bridge_sanitized.len() <= half {
                (remaining - bridge_sanitized.len(), bridge_sanitized.len())
            } else {
                (remaining - half, half)
            };
            (
                take_tail_utf8(&desktop_sanitized, desktop_budget),
                take_tail_utf8(&bridge_sanitized, bridge_budget),
            )
        };

    debug_assert!(
        summary.len() + desktop_final.len() + bridge_final.len() <= max_raw_bytes
    );

    let gz_buf = Vec::new();
    let encoder = GzEncoder::new(gz_buf, Compression::default());
    let mut tar_builder = tar::Builder::new(encoder);

    append_tar_entry(&mut tar_builder, "runtime-summary.json", summary.as_bytes())?;
    if !desktop_final.is_empty() {
        append_tar_entry(&mut tar_builder, "desktop.log", desktop_final.as_bytes())?;
    }
    if !bridge_final.is_empty() {
        append_tar_entry(&mut tar_builder, "bridge.log", bridge_final.as_bytes())?;
    }

    let encoder = tar_builder
        .into_inner()
        .map_err(|e| format!("Failed to finalize diagnostics tar archive: {e}"))?;
    let compressed = encoder
        .finish()
        .map_err(|e| format!("Failed to finish gzip compression: {e}"))?;

    if compressed.len() > MAX_COMPRESSED_DIAGNOSTICS_BYTES {
        return Err(format!(
            "Diagnostics archive ({} bytes) exceeds 5 MiB limit",
            compressed.len()
        ));
    }

    Ok(compressed)
}

pub(crate) fn parse_upload_response(
    status: u16,
    body: &str,
    uploaded_bytes: usize,
) -> Result<UploadDiagnosticsResult, String> {
    if status != 201 {
        let preview = telemetry::sanitize_text(body.trim());
        let snippet: String = preview.chars().take(240).collect();
        return Err(format!(
            "Diagnostics upload failed with HTTP {status}: {snippet}"
        ));
    }
    let parsed: DiagnosticsUploadResponse = serde_json::from_str(body)
        .map_err(|e| format!("Invalid diagnostics upload response JSON: {e}"))?;
    if !parsed.ok {
        return Err("Diagnostics upload rejected by server (ok=false)".to_string());
    }
    let ticket_id = parsed
        .ticket_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Diagnostics upload response missing ticketId".to_string())?;
    let uploaded_at = parsed
        .uploaded_at
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true));

    Ok(UploadDiagnosticsResult {
        ticket_id,
        uploaded_bytes,
        uploaded_at,
    })
}

#[tauri::command]
pub async fn upload_diagnostics(
    app: AppHandle,
    options: Option<UploadDiagnosticsOptions>,
) -> Result<UploadDiagnosticsResult, String> {
    let opts = options.unwrap_or_default();

    let bridge_status = app.state::<BridgeSupervisor>().status().await;
    let bridge_state = bridge_state_label(&bridge_status.state);

    let log_dir = telemetry::default_log_dir();
    let desktop_log_path = log_dir.join("desktop.log");
    let primary_bridge_log = log_dir.join("bridge.log");
    let bridge_log_path = if primary_bridge_log.is_file() {
        primary_bridge_log
    } else if let Some(home) = dirs::home_dir() {
        let legacy_bridge_log = home.join(".bubai").join("bridge.log");
        if legacy_bridge_log.is_file() {
            legacy_bridge_log
        } else {
            primary_bridge_log
        }
    } else {
        primary_bridge_log
    };

    let archive = build_diagnostics_archive(
        &desktop_log_path,
        &bridge_log_path,
        bridge_state,
        MAX_RAW_DIAGNOSTICS_BYTES,
    )?;
    let uploaded_bytes = archive.len();

    let env_endpoint = std::env::var("BUBAI_TELEMETRY_ENDPOINT").ok();
    let endpoint = resolve_endpoint(
        opts.endpoint.as_deref(),
        env_endpoint.as_deref(),
        option_env!("BUBAI_TELEMETRY_ENDPOINT"),
    );
    let url = format!("{endpoint}/v1/diagnostics");

    let env_token = std::env::var("BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN").ok();
    let token = resolve_token(
        opts.token.as_deref(),
        env_token.as_deref(),
        option_env!("BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN"),
    );

    let runtime_release = std::env::var("BUBAI_TELEMETRY_RELEASE").ok();
    let release = telemetry::resolve_release(
        runtime_release.as_deref(),
        option_env!("BUBAI_TELEMETRY_RELEASE"),
    );
    let client = &app.state::<HttpClientState>().client;
    let mut req = client
        .post(&url)
        .header(CONTENT_TYPE, "application/gzip")
        .header(DIAGNOSTICS_APP_HEADER, "desktop")
        .header(DIAGNOSTICS_RELEASE_HEADER, &release)
        .header(DIAGNOSTICS_PLATFORM_HEADER, std::env::consts::OS)
        .body(archive);

    if let Some(tok) = token {
        req = req.header(AUTHORIZATION, format!("Bearer {tok}"));
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("Diagnostics upload request failed: {}", telemetry::sanitize_text(&e.to_string())))?;
    let status = resp.status().as_u16();
    let body = resp
        .text()
        .await
        .map_err(|e| format!("Failed to read diagnostics response: {e}"))?;

    let result = parse_upload_response(status, &body, uploaded_bytes)?;
    telemetry::write_log(
        "info",
        "diagnostics.uploaded",
        json!({
            "ticket_id": result.ticket_id,
            "uploaded_bytes": result.uploaded_bytes,
        }),
    );
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::GzDecoder;
    use std::collections::HashMap;
    use std::fs;
    use tar::Archive;

    fn unpack_tar_gz(bytes: &[u8]) -> HashMap<String, String> {
        let decoder = GzDecoder::new(bytes);
        let mut archive = Archive::new(decoder);
        let mut files = HashMap::new();
        for entry in archive.entries().unwrap() {
            let mut entry = entry.unwrap();
            let path = entry.path().unwrap().to_string_lossy().into_owned();
            let mut content = String::new();
            entry.read_to_string(&mut content).unwrap();
            files.insert(path, content);
        }
        files
    }

    #[test]
    fn builds_sanitized_tar_gz_without_home_paths_or_bearer_tokens() {
        let dir = std::env::temp_dir().join(format!(
            "bubai-diagnostics-sanitize-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let desktop_log = dir.join("desktop.log");
        let bridge_log = dir.join("bridge.log");
        fs::write(
            &desktop_log,
            "info path=/Users/alice/.bubai/config.json Authorization: Bearer secret_desktop_tok\n",
        )
        .unwrap();
        fs::write(
            &bridge_log,
            "warn home=/home/bob/work Bearer secret_bridge_tok token=raw_tok_123\n",
        )
        .unwrap();

        let gz = build_diagnostics_archive(
            &desktop_log,
            &bridge_log,
            "running",
            MAX_RAW_DIAGNOSTICS_BYTES,
        )
        .unwrap();

        let files = unpack_tar_gz(&gz);
        assert!(files.contains_key("runtime-summary.json"));
        assert!(files.contains_key("desktop.log"));
        assert!(files.contains_key("bridge.log"));

        for (name, content) in &files {
            assert!(
                !content.contains("/Users/alice"),
                "leaked /Users/alice in {name}: {content}"
            );
            assert!(
                !content.contains("/home/bob"),
                "leaked /home/bob in {name}: {content}"
            );
            assert!(
                !content.contains("Bearer "),
                "leaked Bearer prefix in {name}: {content}"
            );
            assert!(
                !content.contains("secret_desktop_tok"),
                "leaked desktop token in {name}"
            );
            assert!(
                !content.contains("secret_bridge_tok"),
                "leaked bridge token in {name}"
            );
            assert!(
                !content.contains("raw_tok_123"),
                "leaked raw token in {name}"
            );
        }

        let summary: serde_json::Value =
            serde_json::from_str(files.get("runtime-summary.json").unwrap()).unwrap();
        assert_eq!(summary["app"], "desktop");
        assert_eq!(summary["bridge_state"], "running");
        assert_eq!(summary["version"], env!("CARGO_PKG_VERSION"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn enforces_2_mib_raw_limit_keeping_latest_tail() {
        let dir = std::env::temp_dir().join(format!(
            "bubai-diagnostics-limit-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let desktop_log = dir.join("desktop.log");
        let bridge_log = dir.join("bridge.log");

        // Each file is ~1.5 MiB (total ~3 MiB > 2 MiB hard cap).
        let mut desktop_content = "OLD_DESKTOP_HEAD\n".to_string();
        desktop_content.push_str(&"d".repeat(1_500_000));
        desktop_content.push_str("\nLATEST_DESKTOP_TAIL\n");
        fs::write(&desktop_log, &desktop_content).unwrap();

        let mut bridge_content = "OLD_BRIDGE_HEAD\n".to_string();
        bridge_content.push_str(&"b".repeat(1_500_000));
        bridge_content.push_str("\nLATEST_BRIDGE_TAIL\n");
        fs::write(&bridge_log, &bridge_content).unwrap();

        let gz = build_diagnostics_archive(
            &desktop_log,
            &bridge_log,
            "stopped",
            MAX_RAW_DIAGNOSTICS_BYTES,
        )
        .unwrap();
        assert!(gz.len() <= MAX_COMPRESSED_DIAGNOSTICS_BYTES);

        let files = unpack_tar_gz(&gz);
        let total_raw: usize = files.values().map(String::len).sum();
        assert!(
            total_raw <= MAX_RAW_DIAGNOSTICS_BYTES,
            "raw size {total_raw} exceeded 2 MiB cap"
        );

        let desktop_out = files.get("desktop.log").unwrap();
        let bridge_out = files.get("bridge.log").unwrap();
        assert!(desktop_out.contains("LATEST_DESKTOP_TAIL"));
        assert!(!desktop_out.contains("OLD_DESKTOP_HEAD"));
        assert!(bridge_out.contains("LATEST_BRIDGE_TAIL"));
        assert!(!bridge_out.contains("OLD_BRIDGE_HEAD"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_upload_response_and_resolves_endpoint_token_precedence() {
        let ok = parse_upload_response(
            201,
            r#"{"ok":true,"ticketId":"diag_2026_abc","uploadedAt":"2026-12-08T00:00:00Z"}"#,
            1234,
        )
        .unwrap();
        assert_eq!(ok.ticket_id, "diag_2026_abc");
        assert_eq!(ok.uploaded_bytes, 1234);
        assert_eq!(ok.uploaded_at, "2026-12-08T00:00:00Z");

        // Rejects non-201, ok=false, or missing ticketId.
        assert!(parse_upload_response(500, "internal error", 100).is_err());
        assert!(parse_upload_response(201, r#"{"ok":false,"ticketId":"x"}"#, 100).is_err());
        assert!(parse_upload_response(201, r#"{"ok":true}"#, 100).is_err());

        // Endpoint priority: option > env > compile > default.
        assert_eq!(
            resolve_endpoint(
                Some("https://opt.example/"),
                Some("https://env.example"),
                Some("https://compile.example")
            ),
            "https://opt.example"
        );
        assert_eq!(
            resolve_endpoint(None, Some("https://env.example/"), Some("https://compile.example")),
            "https://env.example"
        );
        assert_eq!(
            resolve_endpoint(None, None, Some("https://compile.example/")),
            "https://compile.example"
        );
        assert_eq!(
            resolve_endpoint(None, None, None),
            "https://telemetry.bubai.app"
        );

        // Token priority: option > env > compile.
        assert_eq!(
            resolve_token(Some("opt-tok"), Some("env-tok"), Some("cmp-tok")).as_deref(),
            Some("opt-tok")
        );
        assert_eq!(
            resolve_token(None, Some("env-tok"), Some("cmp-tok")).as_deref(),
            Some("env-tok")
        );
        assert_eq!(
            resolve_token(None, None, Some("cmp-tok")).as_deref(),
            Some("cmp-tok")
        );
        assert_eq!(resolve_token(None, None, None), None);

        assert_eq!(DIAGNOSTICS_APP_HEADER, "X-Telemetry-App");
        assert_eq!(DIAGNOSTICS_RELEASE_HEADER, "X-Telemetry-Release");
        assert_eq!(DIAGNOSTICS_PLATFORM_HEADER, "X-Telemetry-Platform");
    }
}
