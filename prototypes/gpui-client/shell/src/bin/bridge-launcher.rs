//! Stable entry point of an installed Bridge (`<root>/bridge-launcher`): picks the version from
//! `install-state.json` (trial boots and rollback, see `bridge_shell::update::layout`) and starts
//! it with the same arguments, so `bridge://` links and `--background` pass through.

// No console window next to Bridge.
#![cfg_attr(windows, windows_subsystem = "windows")]

use std::process::{Command, ExitCode};

use bridge_shell::update::layout::{AFTER_EXIT, ENV_LAUNCHER, ENV_TRIAL, ENV_VERSION, InstallRoot};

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

/// `Bridge.app/Contents/Resources/versions`, next to the launcher's `Contents/MacOS`.
fn bundled_versions() -> Option<std::path::PathBuf> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let exe = std::env::current_exe().ok()?;
    let versions = exe.parent()?.parent()?.join("Resources/versions");
    versions.is_dir().then_some(versions)
}

fn main() -> ExitCode {
    let Some(root) = install_root() else {
        eprintln!("bridge-launcher: cannot locate the install root");
        return ExitCode::FAILURE;
    };
    let root = InstallRoot::new(root);
    // Installer hooks: `--bridge-shell-init <version> <exe-name>` records the version that was just
    // put in place, `--bridge-shell-remove` clears what the app added to it since.
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let hook = match args[..] {
        ["--bridge-shell-init", version, exe] => Some(root.set_installed(version, exe)),
        ["--bridge-shell-remove"] => Some(root.remove()),
        ["--bridge-shell-init", ..] => {
            eprintln!("usage: bridge-launcher --bridge-shell-init <version> <exe-name>");
            return ExitCode::from(2);
        }
        _ => None,
    };
    if let Some(done) = hook {
        return match done {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("bridge-launcher: {e}");
                ExitCode::FAILURE
            }
        };
    }
    // A disk image has no installer to run: the bundle carries the version it was made with.
    if let Some(versions) = bundled_versions()
        && let Err(e) = root.adopt(&versions, "bridge-gpui")
    {
        eprintln!("bridge-launcher: the version in the bundle could not be installed: {e}");
    }
    let mut passed: Vec<_> = std::env::args_os().skip(1).collect();
    // Restart after an update: the running Bridge must be gone before the next one starts, or the
    // new one would only wake the old one up.
    let after_exit = passed.first().is_some_and(|a| a == AFTER_EXIT);
    if after_exit {
        passed.remove(0);
        let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
    }
    let choice = match root.launch_choice() {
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
    command.args(passed).env(ENV_VERSION, &choice.version);
    if let Ok(launcher) = std::env::current_exe() {
        command.env(ENV_LAUNCHER, launcher);
    }
    if after_exit {
        command.stdin(std::process::Stdio::null());
    }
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
