use crate::bridge_supervisor::BUB_SIDECAR_NAME;
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliInstallStatus {
    pub installed: bool,
    pub up_to_date: bool,
    pub path: Option<String>,
    pub target: Option<String>,
    pub sidecar_path: Option<String>,
    pub conflict_path: Option<String>,
}

pub fn resolve_bundled_sidecar() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let exe_dir = exe.parent()?;
    let filename = if cfg!(windows) {
        format!("{BUB_SIDECAR_NAME}.exe")
    } else {
        BUB_SIDECAR_NAME.to_string()
    };
    let candidate = exe_dir.join(filename);
    if candidate.is_file() {
        Some(candidate)
    } else {
        None
    }
}

fn candidate_bin_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    #[cfg(target_os = "macos")]
    {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        dirs.push(PathBuf::from("/usr/local/bin"));
    }
    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join(".local/bin"));
    }
    dirs
}

fn looks_like_desktop_sidecar(path: &Path) -> bool {
    let s = path.to_string_lossy();
    s.contains("BubAI.app/Contents/MacOS/bub")
        || s.contains("/src-tauri/binaries/bub")
        || s.contains("/target/") && s.ends_with("/bub")
        || !path.exists()
}

fn is_dir_writable(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let probe = dir.join(format!(".bubai-write-probe-{}", std::process::id()));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[cfg(unix)]
fn install_symlink_in_dirs(
    sidecar: &Path,
    dirs: &[PathBuf],
    create_last_dir: bool,
) -> CliInstallStatus {
    let sidecar_str = sidecar.to_string_lossy().to_string();
    let mut conflict_path: Option<String> = None;

    for (idx, dir) in dirs.iter().enumerate() {
        let is_last = idx + 1 == dirs.len();
        if !dir.exists() {
            if is_last && create_last_dir {
                if std::fs::create_dir_all(dir).is_err() {
                    continue;
                }
            } else {
                continue;
            }
        }
        if !is_dir_writable(dir) {
            continue;
        }
        let link = dir.join(BUB_SIDECAR_NAME);
        match std::fs::symlink_metadata(&link) {
            Ok(meta) if meta.file_type().is_symlink() => {
                let current_target = std::fs::read_link(&link).ok();
                if current_target.as_deref() == Some(sidecar) {
                    return CliInstallStatus {
                        installed: true,
                        up_to_date: true,
                        path: Some(link.to_string_lossy().to_string()),
                        target: Some(sidecar_str),
                        sidecar_path: Some(sidecar.to_string_lossy().to_string()),
                        conflict_path: None,
                    };
                }
                if current_target
                    .as_deref()
                    .is_some_and(looks_like_desktop_sidecar)
                {
                    let _ = std::fs::remove_file(&link);
                    if std::os::unix::fs::symlink(sidecar, &link).is_ok() {
                        return CliInstallStatus {
                            installed: true,
                            up_to_date: true,
                            path: Some(link.to_string_lossy().to_string()),
                            target: Some(sidecar_str),
                            sidecar_path: Some(sidecar.to_string_lossy().to_string()),
                            conflict_path: None,
                        };
                    }
                } else if conflict_path.is_none() {
                    conflict_path = Some(link.to_string_lossy().to_string());
                }
            }
            Ok(_) => {
                // Regular file (e.g. manually installed `bub` CLI): never clobber automatically.
                if conflict_path.is_none() {
                    conflict_path = Some(link.to_string_lossy().to_string());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if std::os::unix::fs::symlink(sidecar, &link).is_ok() {
                    return CliInstallStatus {
                        installed: true,
                        up_to_date: true,
                        path: Some(link.to_string_lossy().to_string()),
                        target: Some(sidecar_str),
                        sidecar_path: Some(sidecar.to_string_lossy().to_string()),
                        conflict_path,
                    };
                }
            }
            Err(_) => continue,
        }
    }

    CliInstallStatus {
        installed: false,
        up_to_date: false,
        path: None,
        target: None,
        sidecar_path: Some(sidecar_str),
        conflict_path,
    }
}

#[cfg(unix)]
fn inspect_symlink_in_dirs(sidecar: Option<&Path>, dirs: &[PathBuf]) -> CliInstallStatus {
    let sidecar_str = sidecar.map(|p| p.to_string_lossy().to_string());
    let mut conflict_path: Option<String> = None;

    for dir in dirs {
        let link = dir.join(BUB_SIDECAR_NAME);
        let Ok(meta) = std::fs::symlink_metadata(&link) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            let target = std::fs::read_link(&link).ok();
            let target_str = target.as_ref().map(|p| p.to_string_lossy().to_string());
            let matches_sidecar =
                sidecar.is_some() && target.as_deref() == sidecar;
            if matches_sidecar || target.as_deref().is_some_and(looks_like_desktop_sidecar) {
                return CliInstallStatus {
                    installed: true,
                    up_to_date: matches_sidecar,
                    path: Some(link.to_string_lossy().to_string()),
                    target: target_str,
                    sidecar_path: sidecar_str,
                    conflict_path: None,
                };
            }
            if conflict_path.is_none() {
                conflict_path = Some(link.to_string_lossy().to_string());
            }
        } else if conflict_path.is_none() {
            conflict_path = Some(link.to_string_lossy().to_string());
        }
    }

    CliInstallStatus {
        installed: false,
        up_to_date: false,
        path: None,
        target: None,
        sidecar_path: sidecar_str,
        conflict_path,
    }
}

/// Best-effort sync on Desktop launch: links `bub` in a writable PATH directory
/// to the bundled sidecar without overwriting unrelated user CLI installations.
pub fn auto_sync_cli_symlink() -> CliInstallStatus {
    let sidecar = resolve_bundled_sidecar();
    #[cfg(unix)]
    {
        if let Some(ref sidecar_path) = sidecar {
            return install_symlink_in_dirs(sidecar_path, &candidate_bin_dirs(), true);
        }
        return inspect_symlink_in_dirs(None, &candidate_bin_dirs());
    }
    #[cfg(not(unix))]
    {
        CliInstallStatus {
            installed: false,
            up_to_date: false,
            path: None,
            target: None,
            sidecar_path: sidecar.map(|p| p.to_string_lossy().to_string()),
            conflict_path: None,
        }
    }
}

#[tauri::command]
pub fn cli_install_status() -> CliInstallStatus {
    let sidecar = resolve_bundled_sidecar();
    #[cfg(unix)]
    {
        inspect_symlink_in_dirs(sidecar.as_deref(), &candidate_bin_dirs())
    }
    #[cfg(not(unix))]
    {
        CliInstallStatus {
            installed: false,
            up_to_date: false,
            path: None,
            target: None,
            sidecar_path: sidecar.map(|p| p.to_string_lossy().to_string()),
            conflict_path: None,
        }
    }
}

#[tauri::command]
pub fn cli_install_to_path() -> Result<CliInstallStatus, String> {
    let sidecar = resolve_bundled_sidecar()
        .ok_or_else(|| "Bundled bub CLI binary was not found in this app bundle".to_string())?;
    #[cfg(unix)]
    {
        let status = install_symlink_in_dirs(&sidecar, &candidate_bin_dirs(), true);
        if status.installed {
            Ok(status)
        } else {
            Err(match status.conflict_path {
                Some(conflict) => format!(
                    "Existing bub command found at {conflict}; could not find another writable PATH directory"
                ),
                None => "Could not find a writable directory to install the bub symlink".into(),
            })
        }
    }
    #[cfg(not(unix))]
    {
        let _ = sidecar;
        Err("CLI PATH installation is currently supported on macOS and Linux".into())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "bubai-cli-install-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn installs_and_updates_desktop_managed_symlink() {
        let root = temp_dir("install");
        let app_v1 = root.join("v1/BubAI.app/Contents/MacOS");
        let app_v2 = root.join("v2/BubAI.app/Contents/MacOS");
        let bin_dir = root.join("bin");
        std::fs::create_dir_all(&app_v1).unwrap();
        std::fs::create_dir_all(&app_v2).unwrap();
        std::fs::create_dir_all(&bin_dir).unwrap();
        let sidecar_v1 = app_v1.join("bub");
        let sidecar_v2 = app_v2.join("bub");
        std::fs::write(&sidecar_v1, "#!/bin/sh\n").unwrap();
        std::fs::write(&sidecar_v2, "#!/bin/sh\n").unwrap();

        let dirs = vec![bin_dir.clone()];
        let first = install_symlink_in_dirs(&sidecar_v1, &dirs, true);
        assert!(first.installed && first.up_to_date);
        assert_eq!(
            std::fs::read_link(bin_dir.join("bub")).unwrap(),
            sidecar_v1
        );

        let before_upgrade = inspect_symlink_in_dirs(Some(&sidecar_v2), &dirs);
        assert!(before_upgrade.installed && !before_upgrade.up_to_date);

        let upgraded = install_symlink_in_dirs(&sidecar_v2, &dirs, true);
        assert!(upgraded.installed && upgraded.up_to_date);
        assert_eq!(
            std::fs::read_link(bin_dir.join("bub")).unwrap(),
            sidecar_v2
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn never_clobbers_unrelated_user_cli_and_falls_back_to_next_dir() {
        let root = temp_dir("conflict");
        let app_dir = root.join("BubAI.app/Contents/MacOS");
        let first_bin = root.join("first-bin");
        let fallback_bin = root.join("fallback-bin");
        std::fs::create_dir_all(&app_dir).unwrap();
        std::fs::create_dir_all(&first_bin).unwrap();
        let sidecar = app_dir.join("bub");
        std::fs::write(&sidecar, "#!/bin/sh\n").unwrap();
        // Existing unrelated regular file in first_bin
        std::fs::write(first_bin.join("bub"), "custom-cli").unwrap();

        let status = install_symlink_in_dirs(&sidecar, &[first_bin.clone(), fallback_bin.clone()], true);
        assert!(status.installed && status.up_to_date);
        assert_eq!(status.path.as_deref(), Some(fallback_bin.join("bub").to_string_lossy().as_ref()));
        assert_eq!(status.conflict_path.as_deref(), Some(first_bin.join("bub").to_string_lossy().as_ref()));
        assert_eq!(std::fs::read_to_string(first_bin.join("bub")).unwrap(), "custom-cli");

        let _ = std::fs::remove_dir_all(&root);
    }
}
