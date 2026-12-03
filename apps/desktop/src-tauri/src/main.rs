#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--smoke-sidecar") {
        if let Err(err) = bubai_desktop_lib::run_sidecar_smoke_check() {
            eprintln!("[smoke-sidecar] FAILED: {err}");
            std::process::exit(1);
        }
        println!("[smoke-sidecar] OK");
        return;
    }
    bubai_desktop_lib::run()
}
