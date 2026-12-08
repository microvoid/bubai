use serde::{Deserialize, Serialize};
use std::sync::Mutex;

pub const DEFAULT_LOCALE: &str = "en";
pub const DEFAULT_BOTMUX_CONNECT_HINT: &str =
    "Connect existing agents in the Botmux panel below";

#[allow(dead_code)]
pub const SUPPORTED_LOCALES: &[&str] = &[
    "en", "zh-CN", "zh-TW", "ja", "ko", "es", "fr", "de", "pt-BR", "ru",
];

const LOCALE_EN: &str = include_str!("../../../../packages/i18n/locales/en/desktop.json");
const LOCALE_ZH_CN: &str = include_str!("../../../../packages/i18n/locales/zh-CN/desktop.json");
const LOCALE_ZH_TW: &str = include_str!("../../../../packages/i18n/locales/zh-TW/desktop.json");
const LOCALE_JA: &str = include_str!("../../../../packages/i18n/locales/ja/desktop.json");
const LOCALE_KO: &str = include_str!("../../../../packages/i18n/locales/ko/desktop.json");
const LOCALE_ES: &str = include_str!("../../../../packages/i18n/locales/es/desktop.json");
const LOCALE_FR: &str = include_str!("../../../../packages/i18n/locales/fr/desktop.json");
const LOCALE_DE: &str = include_str!("../../../../packages/i18n/locales/de/desktop.json");
const LOCALE_PT_BR: &str = include_str!("../../../../packages/i18n/locales/pt-BR/desktop.json");
const LOCALE_RU: &str = include_str!("../../../../packages/i18n/locales/ru/desktop.json");

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopTrayLabels {
    pub tooltip: String,
    pub connection_connected: String,
    pub connection_disconnected: String,
    pub online_agents: String,
    pub bridge_stopped: String,
    pub bridge_starting: String,
    pub bridge_running: String,
    pub bridge_error: String,
    pub pending_approvals: String,
    pub show_window: String,
    pub restart_bridge: String,
    pub quit: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopMenuLabels {
    pub app: String,
    pub about: String,
    pub hide: String,
    pub hide_others: String,
    pub show_all: String,
    pub quit: String,
    pub edit: String,
    pub undo: String,
    pub redo: String,
    pub cut: String,
    pub copy: String,
    pub paste: String,
    pub select_all: String,
    pub window: String,
    pub minimize: String,
    pub maximize: String,
    pub close_window: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopLocaleBundle {
    pub tray: DesktopTrayLabels,
    pub menu: DesktopMenuLabels,
    #[serde(default)]
    pub botmux_connect_hint: Option<String>,
}

/// Normalizes a BCP-47 or POSIX locale string to one of the 10 supported locales,
/// matching `@bubai/i18n`'s `normalizeLocale` rules and falling back to `"en"`.
pub fn normalize_locale(raw: &str) -> &'static str {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "*" {
        return DEFAULT_LOCALE;
    }

    // Strip POSIX encoding (e.g. `.UTF-8`) and modifier (e.g. `@euro`) suffixes.
    let base = trimmed
        .split(['.', '@'])
        .next()
        .unwrap_or("")
        .trim();
    if base.is_empty() {
        return DEFAULT_LOCALE;
    }

    let normalized = base.replace('_', "-").to_ascii_lowercase();
    if matches!(normalized.as_str(), "system" | "c" | "posix") {
        return DEFAULT_LOCALE;
    }

    match normalized.as_str() {
        "en" => return "en",
        "zh-cn" => return "zh-CN",
        "zh-tw" => return "zh-TW",
        "ja" => return "ja",
        "ko" => return "ko",
        "es" => return "es",
        "fr" => return "fr",
        "de" => return "de",
        "pt-br" => return "pt-BR",
        "ru" => return "ru",
        _ => {}
    }

    let subtags: Vec<&str> = normalized.split('-').filter(|s| !s.is_empty()).collect();
    let Some(&primary) = subtags.first() else {
        return DEFAULT_LOCALE;
    };

    if primary == "zh" {
        if subtags
            .iter()
            .any(|tag| matches!(*tag, "hant" | "tw" | "hk" | "mo"))
        {
            return "zh-TW";
        }
        return "zh-CN";
    }

    match primary {
        "en" => "en",
        "ja" => "ja",
        "ko" => "ko",
        "es" => "es",
        "fr" => "fr",
        "de" => "de",
        "pt" => "pt-BR",
        "ru" => "ru",
        _ => DEFAULT_LOCALE,
    }
}

fn raw_bundle_json(locale: &str) -> &'static str {
    match normalize_locale(locale) {
        "zh-CN" => LOCALE_ZH_CN,
        "zh-TW" => LOCALE_ZH_TW,
        "ja" => LOCALE_JA,
        "ko" => LOCALE_KO,
        "es" => LOCALE_ES,
        "fr" => LOCALE_FR,
        "de" => LOCALE_DE,
        "pt-BR" => LOCALE_PT_BR,
        "ru" => LOCALE_RU,
        _ => LOCALE_EN,
    }
}

/// Loads the embedded `DesktopLocaleBundle` for the given locale (normalized to a supported locale).
pub fn bundle_for_locale(locale: &str) -> DesktopLocaleBundle {
    serde_json::from_str(raw_bundle_json(locale))
        .expect("embedded desktop.json locale bundle must be valid JSON")
}

/// Replaces `{count}` placeholders in a template string with the given numeric value.
pub fn format_count(template: &str, count: u32) -> String {
    template.replace("{count}", &count.to_string())
}

fn parse_apple_languages(output: &str) -> Option<&str> {
    for line in output.lines() {
        let trimmed = line.trim().trim_end_matches(',').trim();
        if trimmed.is_empty() || trimmed == "(" || trimmed == ")" {
            continue;
        }
        let unquoted = trimmed.trim_matches('"').trim();
        if !unquoted.is_empty() {
            return Some(unquoted);
        }
    }
    None
}

fn is_meaningful_env_locale(val: &str) -> bool {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return false;
    }
    let base = trimmed
        .split(['.', '@'])
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    !matches!(base.as_str(), "" | "c" | "posix")
}

#[cfg(target_os = "macos")]
fn detect_macos_apple_language() -> Option<String> {
    let output = std::process::Command::new("defaults")
        .args(["read", "-g", "AppleLanguages"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_apple_languages(&stdout).map(str::to_string)
}

/// Detects the system default locale from `LC_ALL` / `LANG` or macOS `AppleLanguages`,
/// falling back to `"en"`.
pub fn detect_system_locale() -> &'static str {
    for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(value) = std::env::var(var) {
            if is_meaningful_env_locale(&value) {
                return normalize_locale(&value);
            }
        }
    }

    #[cfg(target_os = "macos")]
    if let Some(apple_lang) = detect_macos_apple_language() {
        return normalize_locale(&apple_lang);
    }

    DEFAULT_LOCALE
}

struct LocaleInner {
    locale: &'static str,
    bundle: DesktopLocaleBundle,
}

pub struct DesktopLocaleState {
    inner: Mutex<LocaleInner>,
}

impl DesktopLocaleState {
    pub fn initial() -> Self {
        let locale = detect_system_locale();
        let bundle = bundle_for_locale(locale);
        Self {
            inner: Mutex::new(LocaleInner { locale, bundle }),
        }
    }

    pub fn bundle(&self) -> DesktopLocaleBundle {
        match self.inner.lock() {
            Ok(guard) => guard.bundle.clone(),
            Err(poisoned) => poisoned.into_inner().bundle.clone(),
        }
    }

    #[allow(dead_code)]
    pub fn locale(&self) -> &'static str {
        match self.inner.lock() {
            Ok(guard) => guard.locale,
            Err(poisoned) => poisoned.into_inner().locale,
        }
    }

    pub fn set(
        &self,
        locale: &str,
        labels: Option<DesktopLocaleBundle>,
    ) -> Result<&'static str, String> {
        let normalized = normalize_locale(locale);
        let bundle = labels.unwrap_or_else(|| bundle_for_locale(normalized));
        let mut guard = self.inner.lock().map_err(|e| e.to_string())?;
        guard.locale = normalized;
        guard.bundle = bundle;
        Ok(normalized)
    }

    pub fn botmux_connect_hint(&self) -> String {
        self.bundle()
            .botmux_connect_hint
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_BOTMUX_CONNECT_HINT.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_10_embedded_locales_deserialize_successfully() {
        assert_eq!(SUPPORTED_LOCALES.len(), 10);
        for &locale in SUPPORTED_LOCALES {
            let bundle = bundle_for_locale(locale);
            assert!(!bundle.tray.tooltip.is_empty(), "{locale} tray.tooltip");
            assert!(
                !bundle.tray.connection_connected.is_empty(),
                "{locale} tray.connectionConnected"
            );
            assert!(
                !bundle.tray.connection_disconnected.is_empty(),
                "{locale} tray.connectionDisconnected"
            );
            assert!(
                bundle.tray.online_agents.contains("{count}"),
                "{locale} tray.onlineAgents must contain {{count}}"
            );
            assert!(
                bundle.tray.pending_approvals.contains("{count}"),
                "{locale} tray.pendingApprovals must contain {{count}}"
            );
            assert!(!bundle.tray.bridge_stopped.is_empty());
            assert!(!bundle.tray.bridge_starting.is_empty());
            assert!(!bundle.tray.bridge_running.is_empty());
            assert!(!bundle.tray.bridge_error.is_empty());
            assert!(!bundle.tray.show_window.is_empty());
            assert!(!bundle.tray.restart_bridge.is_empty());
            assert!(!bundle.tray.quit.is_empty());

            assert!(!bundle.menu.app.is_empty());
            assert!(!bundle.menu.about.is_empty());
            assert!(!bundle.menu.hide.is_empty());
            assert!(!bundle.menu.hide_others.is_empty());
            assert!(!bundle.menu.show_all.is_empty());
            assert!(!bundle.menu.quit.is_empty());
            assert!(!bundle.menu.edit.is_empty());
            assert!(!bundle.menu.undo.is_empty());
            assert!(!bundle.menu.redo.is_empty());
            assert!(!bundle.menu.cut.is_empty());
            assert!(!bundle.menu.copy.is_empty());
            assert!(!bundle.menu.paste.is_empty());
            assert!(!bundle.menu.select_all.is_empty());
            assert!(!bundle.menu.window.is_empty());
            assert!(!bundle.menu.minimize.is_empty());
            assert!(!bundle.menu.maximize.is_empty());
            assert!(!bundle.menu.close_window.is_empty());
        }
    }

    #[test]
    fn normalizes_locales_matching_bubai_i18n() {
        assert_eq!(normalize_locale("en"), "en");
        assert_eq!(normalize_locale("en-US"), "en");
        assert_eq!(normalize_locale("en_GB.UTF-8"), "en");
        assert_eq!(normalize_locale("zh"), "zh-CN");
        assert_eq!(normalize_locale("zh-CN"), "zh-CN");
        assert_eq!(normalize_locale("zh_CN.UTF-8"), "zh-CN");
        assert_eq!(normalize_locale("zh-Hans"), "zh-CN");
        assert_eq!(normalize_locale("zh-Hans-CN"), "zh-CN");
        assert_eq!(normalize_locale("zh-SG"), "zh-CN");
        assert_eq!(normalize_locale("zh-Hant"), "zh-TW");
        assert_eq!(normalize_locale("zh-Hant-TW"), "zh-TW");
        assert_eq!(normalize_locale("zh-TW"), "zh-TW");
        assert_eq!(normalize_locale("zh-HK"), "zh-TW");
        assert_eq!(normalize_locale("zh-MO"), "zh-TW");
        assert_eq!(normalize_locale("ja-JP"), "ja");
        assert_eq!(normalize_locale("ko_KR.UTF-8"), "ko");
        assert_eq!(normalize_locale("es-MX"), "es");
        assert_eq!(normalize_locale("fr-CA"), "fr");
        assert_eq!(normalize_locale("de-AT"), "de");
        assert_eq!(normalize_locale("pt"), "pt-BR");
        assert_eq!(normalize_locale("pt-PT"), "pt-BR");
        assert_eq!(normalize_locale("pt-BR"), "pt-BR");
        assert_eq!(normalize_locale("ru-RU"), "ru");

        // Fallback to en
        assert_eq!(normalize_locale(""), "en");
        assert_eq!(normalize_locale("*"), "en");
        assert_eq!(normalize_locale("system"), "en");
        assert_eq!(normalize_locale("C"), "en");
        assert_eq!(normalize_locale("POSIX"), "en");
        assert_eq!(normalize_locale("ar-SA"), "en");
        assert_eq!(normalize_locale("xx-YY"), "en");
    }

    #[test]
    fn formats_count_template_correctly() {
        assert_eq!(format_count("Online Agents: {count}", 0), "Online Agents: 0");
        assert_eq!(
            format_count("Online Agents: {count}", 42),
            "Online Agents: 42"
        );
        let ja_bundle = bundle_for_locale("ja");
        assert!(!format_count(&ja_bundle.tray.online_agents, 3).contains("{count}"));
        assert!(format_count(&ja_bundle.tray.online_agents, 3).contains('3'));
    }

    #[test]
    fn parses_macos_apple_languages_output() {
        let sample = "(\n    \"zh-Hans-CN\",\n    \"en-US\"\n)\n";
        assert_eq!(parse_apple_languages(sample), Some("zh-Hans-CN"));
        assert_eq!(
            normalize_locale(parse_apple_languages(sample).unwrap()),
            "zh-CN"
        );
        let sample_hant = "(\n    \"zh-Hant-HK\",\n    \"en-US\"\n)\n";
        assert_eq!(
            normalize_locale(parse_apple_languages(sample_hant).unwrap()),
            "zh-TW"
        );
    }

    #[test]
    fn state_updates_locale_and_supports_custom_labels_override() {
        let state = DesktopLocaleState::initial();
        assert_eq!(state.set("ja-JP", None).unwrap(), "ja");
        assert_eq!(state.locale(), "ja");
        assert_eq!(state.bundle(), bundle_for_locale("ja"));

        let mut custom = bundle_for_locale("en");
        custom.tray.tooltip = "Custom Tooltip".into();
        custom.botmux_connect_hint = Some("Custom Botmux Hint".into());
        assert_eq!(state.set("fr-FR", Some(custom.clone())).unwrap(), "fr");
        assert_eq!(state.locale(), "fr");
        assert_eq!(state.bundle().tray.tooltip, "Custom Tooltip");
        assert_eq!(state.botmux_connect_hint(), "Custom Botmux Hint");
    }
}
