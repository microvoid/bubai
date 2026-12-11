use chrono::{Duration as ChronoDuration, NaiveDateTime, SecondsFormat, Utc};
use serde_json::{Map, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

pub const DEFAULT_LOG_MAX_BYTES: u64 = 10 * 1024 * 1024; // 10 MiB
pub const DEFAULT_LOG_RETENTION_DAYS: i64 = 7;
const LOG_FILE_NAME: &str = "desktop.log";
const ARCHIVE_PREFIX: &str = "desktop.log.";
const SERVICE_NAME: &str = "bubai-desktop";
const DESKTOP_SENTRY_PROJECT_ID: &str = "3";

static LOG_WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn log_lock() -> &'static Mutex<()> {
    LOG_WRITE_LOCK.get_or_init(|| Mutex::new(()))
}

fn non_empty_trimmed(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(ToString::to_string)
}

fn env_or_compile(runtime_key: &str, compile_fallback: Option<&'static str>) -> Option<String> {
    std::env::var(runtime_key)
        .ok()
        .as_deref()
        .and_then(|v| non_empty_trimmed(Some(v)))
        .or_else(|| non_empty_trimmed(compile_fallback))
}

pub(crate) fn is_telemetry_disabled_value(raw: Option<&str>) -> bool {
    raw.map(str::trim)
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
}

pub(crate) fn resolve_sentry_key(
    runtime_desktop: Option<&str>,
    runtime_generic: Option<&str>,
    compile_desktop: Option<&str>,
    compile_generic: Option<&str>,
) -> Option<String> {
    non_empty_trimmed(runtime_desktop)
        .or_else(|| non_empty_trimmed(runtime_generic))
        .or_else(|| non_empty_trimmed(compile_desktop))
        .or_else(|| non_empty_trimmed(compile_generic))
}

pub(crate) fn resolve_release(runtime: Option<&str>, compile: Option<&str>) -> String {
    non_empty_trimmed(runtime)
        .or_else(|| non_empty_trimmed(compile))
        .unwrap_or_else(|| format!("{SERVICE_NAME}@{}", env!("CARGO_PKG_VERSION")))
}

pub(crate) fn resolve_environment(runtime: Option<&str>, compile: Option<&str>) -> String {
    non_empty_trimmed(runtime)
        .or_else(|| non_empty_trimmed(compile))
        .unwrap_or_else(|| "production".to_string())
}

/// Resolves the Sentry DSN from either an explicit DSN or `endpoint` + `key` (projectId = 3).
pub(crate) fn resolve_dsn(
    direct_dsn: Option<&str>,
    endpoint: Option<&str>,
    key: Option<&str>,
) -> Option<String> {
    if let Some(dsn) = direct_dsn.map(str::trim).filter(|v| !v.is_empty()) {
        return Some(dsn.to_string());
    }

    let endpoint = endpoint.map(str::trim).filter(|v| !v.is_empty())?;
    let key = key.map(str::trim).filter(|v| !v.is_empty())?;
    let mut parsed = url::Url::parse(endpoint).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return None;
    }
    parsed.set_username(key).ok()?;
    let _ = parsed.set_password(None);
    parsed.set_query(None);
    parsed.set_fragment(None);

    let base_path = parsed.path().trim_end_matches('/');
    let next_path = if base_path.is_empty() {
        format!("/{DESKTOP_SENTRY_PROJECT_ID}")
    } else {
        format!("{base_path}/{DESKTOP_SENTRY_PROJECT_ID}")
    };
    parsed.set_path(&next_path);
    Some(parsed.to_string())
}

/// Initializes Sentry crash/error reporting for BubAI Desktop.
/// Returns `None` when disabled or when no DSN/endpoint+key is configured.
pub fn init() -> Option<sentry::ClientInitGuard> {
    let disabled = env_or_compile(
        "BUBAI_TELEMETRY_DISABLED",
        option_env!("BUBAI_TELEMETRY_DISABLED"),
    );
    if is_telemetry_disabled_value(disabled.as_deref()) {
        return None;
    }

    let direct_dsn = env_or_compile(
        "BUBAI_TELEMETRY_SENTRY_DSN",
        option_env!("BUBAI_TELEMETRY_SENTRY_DSN"),
    );
    let endpoint = env_or_compile(
        "BUBAI_TELEMETRY_ENDPOINT",
        option_env!("BUBAI_TELEMETRY_ENDPOINT"),
    );
    let runtime_desktop_key = std::env::var("BUBAI_TELEMETRY_DESKTOP_SENTRY_KEY").ok();
    let runtime_generic_key = std::env::var("BUBAI_TELEMETRY_SENTRY_KEY").ok();
    let key = resolve_sentry_key(
        runtime_desktop_key.as_deref(),
        runtime_generic_key.as_deref(),
        option_env!("BUBAI_TELEMETRY_DESKTOP_SENTRY_KEY"),
        option_env!("BUBAI_TELEMETRY_SENTRY_KEY"),
    );

    let dsn = resolve_dsn(direct_dsn.as_deref(), endpoint.as_deref(), key.as_deref())?;

    let runtime_release = std::env::var("BUBAI_TELEMETRY_RELEASE").ok();
    let release = resolve_release(
        runtime_release.as_deref(),
        option_env!("BUBAI_TELEMETRY_RELEASE"),
    );
    let runtime_env = std::env::var("BUBAI_TELEMETRY_ENV").ok();
    let environment = resolve_environment(runtime_env.as_deref(), option_env!("BUBAI_TELEMETRY_ENV"));

    let mut options = sentry::ClientOptions::new()
        .release(release)
        .traces_sample_rate(0.0)
        .before_send(|mut event| {
            sanitize_sentry_event(&mut event);
            Some(event)
        });
    options.environment = Some(environment.into());
    options.auto_session_tracking = false;
    let guard = sentry::init((dsn, options));

    if guard.is_enabled() {
        Some(guard)
    } else {
        None
    }
}

fn sanitize_sentry_event(event: &mut sentry::protocol::Event<'static>) {
    if let Some(msg) = event.message.as_mut() {
        *msg = sanitize_text(msg);
    }
    if let Some(logentry) = event.logentry.as_mut() {
        logentry.message = sanitize_text(&logentry.message);
        for param in &mut logentry.params {
            *param = sanitize_json_value(param.clone());
        }
    }
    for exc in &mut event.exception.values {
        if let Some(val) = exc.value.as_mut() {
            *val = sanitize_text(val);
        }
        if let Some(stack) = exc.stacktrace.as_mut() {
            sanitize_stacktrace(stack);
        }
    }
    for thread in &mut event.threads.values {
        if let Some(stack) = thread.stacktrace.as_mut() {
            sanitize_stacktrace(stack);
        }
    }
    for crumb in &mut event.breadcrumbs.values {
        if let Some(msg) = crumb.message.as_mut() {
            *msg = sanitize_text(msg);
        }
        for val in crumb.data.values_mut() {
            *val = sanitize_json_value(val.clone());
        }
    }
    for val in event.extra.values_mut() {
        *val = sanitize_json_value(val.clone());
    }
    for val in event.tags.values_mut() {
        *val = sanitize_text(val);
    }
}

fn sanitize_stacktrace(stack: &mut sentry::protocol::Stacktrace) {
    for frame in &mut stack.frames {
        if let Some(filename) = frame.filename.as_mut() {
            *filename = sanitize_text(filename);
        }
        if let Some(abs_path) = frame.abs_path.as_mut() {
            *abs_path = sanitize_text(abs_path);
        }
        if let Some(func) = frame.function.as_mut() {
            *func = sanitize_text(func);
        }
        if let Some(line) = frame.context_line.as_mut() {
            *line = sanitize_text(line);
        }
        for line in &mut frame.pre_context {
            *line = sanitize_text(line);
        }
        for line in &mut frame.post_context {
            *line = sanitize_text(line);
        }
    }
}

fn is_path_segment_delim(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            '/' | '\\' | '"' | '\'' | ',' | ';' | ')' | ']' | '}' | ':' | '?' | '#' | '<' | '>'
        )
}

fn is_value_delim(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            '&' | ';' | ',' | '"' | '\'' | ')' | ']' | '}' | '<' | '>'
        )
}

fn is_header_value_delim(ch: char) -> bool {
    matches!(ch, '\r' | '\n' | '"' | '\'' | ',' | ';' | '}')
}

fn starts_with_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
    haystack
        .get(..needle.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(needle))
}

fn strip_home_paths(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut idx = 0;
    let bytes = input.as_bytes();

    while idx < input.len() {
        let rest = &input[idx..];

        // Unix home paths: /Users/<name> or /home/<name>
        let unix_prefix_len = if rest.starts_with("/Users/") {
            Some("/Users/".len())
        } else if rest.starts_with("/home/") {
            Some("/home/".len())
        } else {
            None
        };

        if let Some(plen) = unix_prefix_len {
            let after = &rest[plen..];
            let seg_len = after
                .char_indices()
                .find(|(_, c)| is_path_segment_delim(*c))
                .map(|(i, _)| i)
                .unwrap_or(after.len());
            if seg_len > 0 {
                out.push('~');
                idx += plen + seg_len;
                continue;
            }
        }

        // Windows home paths: C:\Users\<name> or C:/Users/<name> (any ASCII drive letter)
        if rest.len() >= 10 && bytes[idx].is_ascii_alphabetic() && bytes[idx + 1] == b':' {
            let win_prefix_len = if starts_with_ignore_ascii_case(&rest[2..], "\\Users\\")
                || starts_with_ignore_ascii_case(&rest[2..], "/Users/")
            {
                Some(2 + 7)
            } else {
                None
            };
            if let Some(plen) = win_prefix_len {
                let after = &rest[plen..];
                let seg_len = after
                    .char_indices()
                    .find(|(_, c)| is_path_segment_delim(*c))
                    .map(|(i, _)| i)
                    .unwrap_or(after.len());
                if seg_len > 0 {
                    out.push('~');
                    idx += plen + seg_len;
                    continue;
                }
            }
        }

        let ch = rest.chars().next().unwrap();
        out.push(ch);
        idx += ch.len_utf8();
    }

    out
}

fn strip_secrets(input: &str) -> String {
    const KV_KEYS: &[&str] = &[
        "token=",
        "sign=",
        "cookie=",
        "secret=",
        "password=",
    ];

    let mut out = String::with_capacity(input.len());
    let mut idx = 0;

    while idx < input.len() {
        let rest = &input[idx..];

        // Authorization: <value>
        if starts_with_ignore_ascii_case(rest, "authorization:") {
            let key_len = "authorization:".len();
            out.push_str(&rest[..key_len]);
            let after = &rest[key_len..];
            let ws_len = after
                .char_indices()
                .find(|(_, c)| !matches!(*c, ' ' | '\t'))
                .map(|(i, _)| i)
                .unwrap_or(after.len());
            out.push_str(&after[..ws_len]);
            let val_rest = &after[ws_len..];
            let val_len = val_rest
                .char_indices()
                .find(|(_, c)| is_header_value_delim(*c))
                .map(|(i, _)| i)
                .unwrap_or(val_rest.len());
            out.push_str("[REDACTED]");
            idx += key_len + ws_len + val_len;
            continue;
        }

        // Bearer <token> — strip both the "Bearer " prefix and token value so no Bearer header leaks.
        if starts_with_ignore_ascii_case(rest, "bearer") {
            let after_word = &rest["bearer".len()..];
            let ws_len = after_word
                .char_indices()
                .find(|(_, c)| !matches!(*c, ' ' | '\t'))
                .map(|(i, _)| i)
                .unwrap_or(after_word.len());
            let prev_is_word = idx > 0
                && input[..idx]
                    .chars()
                    .next_back()
                    .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
            if !prev_is_word && ws_len > 0 {
                let tok_rest = &after_word[ws_len..];
                let tok_len = tok_rest
                    .char_indices()
                    .find(|(_, c)| is_value_delim(*c))
                    .map(|(i, _)| i)
                    .unwrap_or(tok_rest.len());
                if tok_len > 0 {
                    out.push_str("[REDACTED]");
                    idx += "bearer".len() + ws_len + tok_len;
                    continue;
                }
            }
        }

        // Key-value secrets: token=, sign=, cookie=, secret=, password=
        let mut matched_kv = false;
        for &kv in KV_KEYS {
            if starts_with_ignore_ascii_case(rest, kv) {
                out.push_str(&rest[..kv.len()]);
                let after = &rest[kv.len()..];
                // Preserve optional surrounding quote if present.
                if let Some(quote) = after.chars().next().filter(|c| matches!(*c, '"' | '\'')) {
                    let inner = &after[quote.len_utf8()..];
                    let val_len = inner
                        .char_indices()
                        .find(|(_, c)| *c == quote || matches!(*c, '\r' | '\n'))
                        .map(|(i, _)| i)
                        .unwrap_or(inner.len());
                    out.push(quote);
                    out.push_str("[REDACTED]");
                    let close_len = if inner.get(val_len..).is_some_and(|s| s.starts_with(quote)) {
                        out.push(quote);
                        quote.len_utf8()
                    } else {
                        0
                    };
                    idx += kv.len() + quote.len_utf8() + val_len + close_len;
                } else {
                    let val_len = after
                        .char_indices()
                        .find(|(_, c)| is_value_delim(*c))
                        .map(|(i, _)| i)
                        .unwrap_or(after.len());
                    out.push_str("[REDACTED]");
                    idx += kv.len() + val_len;
                }
                matched_kv = true;
                break;
            }
        }
        if matched_kv {
            continue;
        }

        let ch = rest.chars().next().unwrap();
        out.push(ch);
        idx += ch.len_utf8();
    }

    out
}

/// Sanitizes local home paths and sensitive credentials from arbitrary text.
pub fn sanitize_text(input: &str) -> String {
    let paths_cleaned = strip_home_paths(input);
    strip_secrets(&paths_cleaned)
}

pub(crate) fn sanitize_json_value(value: Value) -> Value {
    match value {
        Value::String(s) => Value::String(sanitize_text(&s)),
        Value::Array(arr) => Value::Array(arr.into_iter().map(sanitize_json_value).collect()),
        Value::Object(map) => {
            let mut next = Map::with_capacity(map.len());
            for (k, v) in map {
                next.insert(k, sanitize_json_value(v));
            }
            Value::Object(next)
        }
        other => other,
    }
}

/// Default log directory: `~/.bubai/logs`.
pub fn default_log_dir() -> PathBuf {
    if let Some(home) = dirs::home_dir() {
        return home.join(".bubai").join("logs");
    }
    std::env::temp_dir().join("bubai").join("logs")
}

/// Writes a structured JSONL entry into `~/.bubai/logs/desktop.log`.
pub fn write_log(level: &str, event: &str, fields: Value) {
    let log_dir = default_log_dir();
    let _ = write_log_to_dir(
        &log_dir,
        DEFAULT_LOG_MAX_BYTES,
        DEFAULT_LOG_RETENTION_DAYS,
        level,
        event,
        fields,
    );
}

fn next_archive_path(log_dir: &Path, stamp: &str) -> PathBuf {
    let base = log_dir.join(format!("{ARCHIVE_PREFIX}{stamp}"));
    if !base.exists() {
        return base;
    }
    for seq in 1..=999u32 {
        let candidate = log_dir.join(format!("{ARCHIVE_PREFIX}{stamp}.{seq}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    base
}

fn is_archive_expired(file_name: &str, meta: &fs::Metadata, retention_days: i64) -> bool {
    let Some(suffix) = file_name.strip_prefix(ARCHIVE_PREFIX) else {
        return false;
    };
    let stamp = suffix.split('.').next().unwrap_or(suffix);
    if let Ok(parsed) = NaiveDateTime::parse_from_str(stamp, "%Y%m%d-%H%M%S") {
        let cutoff = Utc::now().naive_utc() - ChronoDuration::days(retention_days);
        if parsed < cutoff {
            return true;
        }
    }
    if let Ok(modified) = meta.modified() {
        let max_age = Duration::from_secs(retention_days.max(0) as u64 * 86_400);
        if let Ok(elapsed) = SystemTime::now().duration_since(modified) {
            if elapsed > max_age {
                return true;
            }
        }
    }
    false
}

fn cleanup_expired_archives(log_dir: &Path, retention_days: i64) {
    let Ok(entries) = fs::read_dir(log_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.starts_with(ARCHIVE_PREFIX) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_file() && is_archive_expired(name, &meta, retention_days) {
            let _ = fs::remove_file(&path);
        }
    }
}

pub(crate) fn write_log_to_dir(
    log_dir: &Path,
    max_bytes: u64,
    retention_days: i64,
    level: &str,
    event: &str,
    fields: Value,
) -> Result<(), String> {
    let _guard = log_lock().lock().map_err(|e| e.to_string())?;
    fs::create_dir_all(log_dir).map_err(|e| e.to_string())?;

    let log_path = log_dir.join(LOG_FILE_NAME);
    if let Ok(meta) = fs::metadata(&log_path) {
        if meta.len() >= max_bytes {
            let stamp = Utc::now().format("%Y%m%d-%H%M%S").to_string();
            let archive_path = next_archive_path(log_dir, &stamp);
            let _ = fs::rename(&log_path, &archive_path);
            cleanup_expired_archives(log_dir, retention_days);
        }
    }

    let mut entry = Map::new();
    entry.insert(
        "ts".into(),
        Value::String(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)),
    );
    entry.insert("level".into(), Value::String(level.to_string()));
    entry.insert("service".into(), Value::String(SERVICE_NAME.to_string()));
    entry.insert("event".into(), Value::String(sanitize_text(event)));

    match sanitize_json_value(fields) {
        Value::Object(map) => {
            for (k, v) in map {
                if matches!(k.as_str(), "ts" | "level" | "service" | "event") {
                    continue;
                }
                entry.insert(k, v);
            }
        }
        Value::Null => {}
        other => {
            entry.insert("fields".into(), other);
        }
    }

    let mut line = serde_json::to_string(&Value::Object(entry)).map_err(|e| e.to_string())?;
    line.push('\n');

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| e.to_string())?;
    file.write_all(line.as_bytes()).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn resolves_direct_dsn_or_assembles_project_3_dsn() {
        assert_eq!(
            resolve_dsn(
                Some("https://direct@sentry.example.com/9"),
                Some("https://telemetry.bubai.app"),
                Some("key123")
            ),
            Some("https://direct@sentry.example.com/9".to_string())
        );

        assert_eq!(
            resolve_dsn(None, Some("https://telemetry.bubai.app"), Some("pub_key_abc")),
            Some("https://pub_key_abc@telemetry.bubai.app/3".to_string())
        );

        assert_eq!(
            resolve_dsn(
                Some("   "),
                Some("http://127.0.0.1:8080/ingest/"),
                Some("devkey")
            ),
            Some("http://devkey@127.0.0.1:8080/ingest/3".to_string())
        );

        assert_eq!(resolve_dsn(None, Some("https://telemetry.bubai.app"), None), None);
        assert_eq!(resolve_dsn(None, Some("ftp://telemetry.bubai.app"), Some("k")), None);
        assert_eq!(resolve_dsn(None, None, None), None);
    }

    #[test]
    fn resolves_sentry_key_release_and_environment_fallbacks() {
        assert_eq!(
            resolve_sentry_key(Some("rt_desk"), Some("rt_gen"), Some("cp_desk"), Some("cp_gen")),
            Some("rt_desk".to_string())
        );
        assert_eq!(
            resolve_sentry_key(Some("  "), Some("rt_gen"), Some("cp_desk"), Some("cp_gen")),
            Some("rt_gen".to_string())
        );
        assert_eq!(
            resolve_sentry_key(None, None, Some("cp_desk"), Some("cp_gen")),
            Some("cp_desk".to_string())
        );
        assert_eq!(
            resolve_sentry_key(None, None, None, Some("cp_gen")),
            Some("cp_gen".to_string())
        );
        assert_eq!(resolve_sentry_key(None, None, None, None), None);

        assert_eq!(
            resolve_release(Some("bubai-desktop@desktop-v1.2.3"), Some("compile-rel")),
            "bubai-desktop@desktop-v1.2.3"
        );
        assert_eq!(
            resolve_release(None, Some("bubai-desktop@desktop-v1.2.0")),
            "bubai-desktop@desktop-v1.2.0"
        );
        assert_eq!(
            resolve_release(None, None),
            format!("{SERVICE_NAME}@{}", env!("CARGO_PKG_VERSION"))
        );

        assert_eq!(resolve_environment(Some("staging"), Some("production")), "staging");
        assert_eq!(resolve_environment(None, Some("canary")), "canary");
        assert_eq!(resolve_environment(None, None), "production");

        assert!(is_telemetry_disabled_value(Some("1")));
        assert!(is_telemetry_disabled_value(Some("TRUE")));
        assert!(!is_telemetry_disabled_value(Some("0")));
        assert!(!is_telemetry_disabled_value(None));
    }

    #[test]
    fn sanitizes_home_paths_and_sensitive_tokens() {
        let raw = concat!(
            "Failed at /Users/alice/Projects/bubai/app.rs and /home/bob/.bubai/config.json ",
            "and C:\\Users\\charlie\\AppData\\Local\\bubai. ",
            "Authorization: Bearer super_secret_jwt_123\n",
            "Header Bearer another-secret-token ",
            "url=https://bubai.app/api?token=tok_abc&sign=sig_999&cookie=sid_42&secret=sec_1&password=pw_2"
        );
        let cleaned = sanitize_text(raw);

        assert!(!cleaned.contains("/Users/alice"));
        assert!(!cleaned.contains("/home/bob"));
        assert!(!cleaned.contains("C:\\Users\\charlie"));
        assert!(!cleaned.contains("super_secret_jwt_123"));
        assert!(!cleaned.contains("another-secret-token"));
        assert!(!cleaned.contains("Bearer "));
        assert!(!cleaned.contains("tok_abc"));
        assert!(!cleaned.contains("sig_999"));
        assert!(!cleaned.contains("sid_42"));
        assert!(!cleaned.contains("sec_1"));
        assert!(!cleaned.contains("pw_2"));

        assert!(cleaned.contains("~/Projects/bubai/app.rs"));
        assert!(cleaned.contains("~/.bubai/config.json"));
        assert!(cleaned.contains("~\\AppData\\Local\\bubai"));
        assert!(cleaned.contains("Authorization: [REDACTED]"));
        assert!(cleaned.contains("token=[REDACTED]"));
        assert!(cleaned.contains("sign=[REDACTED]"));
        assert!(cleaned.contains("cookie=[REDACTED]"));
        assert!(cleaned.contains("secret=[REDACTED]"));
        assert!(cleaned.contains("password=[REDACTED]"));
    }

    #[test]
    fn writes_sanitized_jsonl_rotates_and_cleans_old_archives() {
        let dir = std::env::temp_dir().join(format!(
            "bubai-telemetry-log-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Seed an expired archive (> 7 days old) and a recent archive (1 day old).
        let old_stamp = (Utc::now() - ChronoDuration::days(10))
            .format("%Y%m%d-%H%M%S")
            .to_string();
        let recent_stamp = (Utc::now() - ChronoDuration::days(1))
            .format("%Y%m%d-%H%M%S")
            .to_string();
        let old_archive = dir.join(format!("desktop.log.{old_stamp}"));
        let recent_archive = dir.join(format!("desktop.log.{recent_stamp}"));
        fs::write(&old_archive, "old\n").unwrap();
        fs::write(&recent_archive, "recent\n").unwrap();

        // Write first entry (below threshold).
        write_log_to_dir(
            &dir,
            256,
            DEFAULT_LOG_RETENTION_DAYS,
            "info",
            "bridge.start",
            json!({
                "bubai.turn_id": "turn_123",
                "path": "/Users/alice/.bubai/config.json",
                "auth": "Bearer tok_secret_1"
            }),
        )
        .unwrap();

        let first_raw = fs::read_to_string(dir.join(LOG_FILE_NAME)).unwrap();
        let first_doc: Value = serde_json::from_str(first_raw.trim()).unwrap();
        assert_eq!(first_doc["level"], "info");
        assert_eq!(first_doc["service"], "bubai-desktop");
        assert_eq!(first_doc["event"], "bridge.start");
        assert_eq!(first_doc["bubai.turn_id"], "turn_123");
        assert_eq!(first_doc["path"], "~/.bubai/config.json");
        assert!(!first_raw.contains("tok_secret_1"));
        assert!(!first_raw.contains("Bearer "));

        // Write a large entry so the file exceeds 256 bytes, then another to trigger rotation.
        write_log_to_dir(
            &dir,
            256,
            DEFAULT_LOG_RETENTION_DAYS,
            "warn",
            "bridge.retry",
            json!({ "detail": "x".repeat(300) }),
        )
        .unwrap();
        write_log_to_dir(
            &dir,
            256,
            DEFAULT_LOG_RETENTION_DAYS,
            "info",
            "bridge.running",
            json!({ "pid": 42 }),
        )
        .unwrap();

        // Expired archive must be cleaned up, recent archive preserved, and new archive created.
        assert!(!old_archive.exists(), "expired archive should be removed");
        assert!(recent_archive.exists(), "recent archive should be kept");

        let archive_count = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| n.starts_with(ARCHIVE_PREFIX))
            })
            .count();
        assert!(archive_count >= 2, "expected rotated archive + recent archive");

        let current_raw = fs::read_to_string(dir.join(LOG_FILE_NAME)).unwrap();
        let current_doc: Value = serde_json::from_str(current_raw.trim()).unwrap();
        assert_eq!(current_doc["event"], "bridge.running");
        assert_eq!(current_doc["pid"], 42);

        let _ = fs::remove_dir_all(&dir);
    }
}
