//! Stable entry point of an installed Bridge (`<root>/bridge-launcher`): picks the version from
//! `install-state.json` (trial boots and rollback, see `bridge_shell::update::layout`) and starts
//! it with the same arguments, so `bridge://` links and `--background` pass through.

use std::process::{Command, ExitCode};

use bridge_shell::update::layout::{ENV_TRIAL, ENV_VERSION, InstallRoot};

/// Windows and Linux: the launcher's own directory. macOS: the launcher is inside the signed
/// Bridge.app, which updates must never modify, so versions live in Application Support.
fn install_root() -> Option<std::path::PathBuf> {
    if cfg!(target_os = "macos") {
        return std::env::var_os("HOME")
            .map(|home| std::path::PathBuf::from(home).join("Library/Application Support/Bridge"));
    }
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(std::path::Path::to_path_buf))
}

fn main() -> ExitCode {
    let Some(root) = install_root() else {
        eprintln!("bridge-launcher: cannot locate the install root");
        return ExitCode::FAILURE;
    };
    // Installer hook: `bridge-launcher --bridge-shell-init <version> <exe-name>` records the
    // freshly installed version (refuses if an install state already exists).
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("--bridge-shell-init") {
        return match (args.get(1), args.get(2), args.len()) {
            (Some(version), Some(exe), 3) => {
                match InstallRoot::new(root).initialize(version, exe) {
                    Ok(()) => ExitCode::SUCCESS,
                    Err(e) => {
                        eprintln!("bridge-launcher: {e}");
                        ExitCode::FAILURE
                    }
                }
            }
            _ => {
                eprintln!("usage: bridge-launcher --bridge-shell-init <version> <exe-name>");
                ExitCode::from(2)
            }
        };
    }
    let choice = match InstallRoot::new(root).launch_choice() {
        Ok(choice) => choice,
        Err(e) => {
            eprintln!("bridge-launcher: {e}");
            return ExitCode::FAILURE;
        }
    };
    if let Some(bad) = &choice.rolled_back_from {
        eprintln!(
            "bridge-launcher: version {bad} never reported healthy; running {}",
            choice.version
        );
    }
    let mut command = Command::new(&choice.exe);
    command
        .args(std::env::args_os().skip(1))
        .env(ENV_VERSION, &choice.version);
    if choice.trial {
        command.env(ENV_TRIAL, "1");
    } else {
        command.env_remove(ENV_TRIAL);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let err = command.exec();
        eprintln!("bridge-launcher: {}: {err}", choice.exe.display());
        ExitCode::FAILURE
    }
    #[cfg(not(unix))]
    match command.spawn() {
        Ok(_) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("bridge-launcher: {}: {e}", choice.exe.display());
            ExitCode::FAILURE
        }
    }
}
