fn main() {
    println!("cargo:rustc-check-cfg=cfg(bubai_updater_enabled)");
    println!("cargo:rerun-if-env-changed=BUBAI_UPDATER_PUBLIC_KEY");
    println!("cargo:rerun-if-env-changed=BUBAI_UPDATER_ENDPOINT");
    println!("cargo:rerun-if-env-changed=BUBAI_TELEMETRY_SENTRY_DSN");
    println!("cargo:rerun-if-env-changed=BUBAI_TELEMETRY_ENDPOINT");
    println!("cargo:rerun-if-env-changed=BUBAI_TELEMETRY_DESKTOP_SENTRY_KEY");
    println!("cargo:rerun-if-env-changed=BUBAI_TELEMETRY_SENTRY_KEY");
    println!("cargo:rerun-if-env-changed=BUBAI_TELEMETRY_POSTHOG_KEY");
    println!("cargo:rerun-if-env-changed=BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN");
    println!("cargo:rerun-if-env-changed=BUBAI_TELEMETRY_RELEASE");
    println!("cargo:rerun-if-env-changed=BUBAI_TELEMETRY_ENV");
    println!("cargo:rerun-if-env-changed=BUBAI_TELEMETRY_DISABLED");

    let has_pubkey = std::env::var("BUBAI_UPDATER_PUBLIC_KEY")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    let has_endpoint = std::env::var("BUBAI_UPDATER_ENDPOINT")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    assert_eq!(
        has_pubkey, has_endpoint,
        "BUBAI_UPDATER_PUBLIC_KEY and BUBAI_UPDATER_ENDPOINT must be configured together"
    );
    if has_pubkey && has_endpoint {
        println!("cargo:rustc-cfg=bubai_updater_enabled");
    }

    tauri_build::build()
}
