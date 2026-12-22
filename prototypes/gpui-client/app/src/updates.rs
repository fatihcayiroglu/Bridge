//! Keeps an installed Bridge current: looks for a signed release in the background, installs it
//! next to the running version, and says when a restart is all that is missing. What a release must
//! be to get that far is decided in [`bridge_shell::update`].

use std::{
    path::PathBuf,
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use bridge_net::release::ReleaseFeed;
use bridge_shell::update::{
    self, Channel, Checked, Checker, Disabled, Feed, InstallRoot, StageError, TrustStore, Version,
    layout::{AFTER_EXIT, ENV_LAUNCHER},
};

/// `https://…/manifest.json` of this build's release feed, set when a release is built. Without
/// it, as without a trusted key, there are no updates.
pub const MANIFEST_URL: Option<&str> = option_env!("BRIDGE_UPDATE_MANIFEST_URL");
/// Signing in and the first messages come first.
const FIRST_CHECK: Duration = Duration::from_secs(60);
/// Bridge runs properly when its window has been up this long, or was closed in the normal way.
pub const HEALTHY_AFTER: Duration = Duration::from_secs(5);

/// The network side, on the update thread's own small runtime.
struct Https {
    feed: ReleaseFeed,
    runtime: tokio::runtime::Runtime,
}

impl Feed for Https {
    fn get(&self, url: &str, limit: u64) -> Result<Vec<u8>, String> {
        self.runtime.block_on(self.feed.get(url, limit))
    }
    fn download(
        &self,
        url: &str,
        sink: &mut dyn FnMut(&[u8]) -> Result<(), StageError>,
    ) -> Result<(), String> {
        let pass = |chunk: &[u8]| sink(chunk).map_err(|e| e.to_string());
        self.runtime.block_on(self.feed.stream(url, pass))
    }
}

/// The installed version this process is, if it is one.
#[derive(Debug)]
pub struct Installed {
    root: InstallRoot,
    version: String,
}

impl Installed {
    pub fn this() -> Option<Self> {
        let exe = std::env::current_exe().ok()?;
        let (root, version) = InstallRoot::of_running_exe(&exe)?;
        Some(Self { root, version })
    }

    /// Keeps the launcher from going back to the version before this one.
    pub fn works(&self) {
        if let Err(e) = self.root.mark_healthy(&self.version) {
            eprintln!("could not record that version {} works: {e}", self.version);
        }
    }
}

/// Checks from now on, on a thread of its own, until the receiver is dropped. Sends the version
/// that waits for a restart.
pub fn watch() -> Result<mpsc::Receiver<String>, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let trust = TrustStore::production().map_err(|e| e.to_string())?;
    let (root, version) = update::update_mode(&exe, &trust).map_err(|off| match off {
        Disabled::Development => "not an installed version".to_owned(),
        Disabled::NoTrustedKeys => "no trusted release key in this build".to_owned(),
    })?;
    let manifest_url = MANIFEST_URL.ok_or("no release feed in this build")?;
    let installed = Version::parse(&version).map_err(|e| e.to_string())?;
    let https = Https {
        feed: ReleaseFeed::new()?,
        runtime: tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| e.to_string())?,
    };
    let (ready, receiver) = mpsc::channel();
    let check = move || {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
        let checker = Checker {
            root: &root,
            // Somebody on a prerelease gets the next one; everybody else only finished releases.
            channel: if installed.is_prerelease() {
                Channel::Beta
            } else {
                Channel::Stable
            },
            installed: installed.clone(),
            trust: &trust,
            manifest_url,
        };
        match checker.check(&https, now.as_secs()) {
            Ok(Checked::Ready(version)) => Some(version),
            Ok(Checked::Current) => None,
            Err(e) => {
                eprintln!("{e}");
                None
            }
        }
    };
    thread::Builder::new()
        .name("bridge-updates".into())
        .spawn(move || repeat(&ready, check, FIRST_CHECK, update::check_interval(None)))
        .map_err(|e| e.to_string())?;
    Ok(receiver)
}

/// Runs `check` again and again; says each version once and ends when nobody listens any more.
fn repeat(
    ready: &mpsc::Sender<String>,
    check: impl Fn() -> Option<String>,
    first: Duration,
    interval: Duration,
) {
    let mut said = None;
    thread::sleep(first);
    loop {
        let found = check();
        if found.is_some() && found != said {
            if ready.send(found.clone().unwrap_or_default()).is_err() {
                return;
            }
            said = found;
        }
        thread::sleep(interval);
    }
}

/// Starts the launcher so that it waits for this process to end and then opens Bridge again, with
/// the arguments of this run except a link that was already followed.
pub fn restart_after_exit() -> Result<(), String> {
    let launcher =
        std::env::var_os(ENV_LAUNCHER).ok_or("Bridge was not started by its launcher")?;
    let args = std::env::args_os().skip(1);
    let args = args.filter(|a| !a.to_string_lossy().starts_with("bridge:"));
    let child = Command::new(PathBuf::from(launcher))
        .arg(AFTER_EXIT)
        .args(args)
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    // The other end of its input closes when this process ends, and not before.
    std::mem::forget(child);
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    #[test]
    fn a_waiting_version_is_said_once_until_there_is_a_newer_one() {
        let (ready, versions) = mpsc::channel();
        let answers = RefCell::new(vec![
            Some("1.3.0"),
            None,
            Some("1.2.0"),
            None,
            Some("1.2.0"),
            None,
        ]);
        let worker = thread::spawn(move || {
            let check = || answers.borrow_mut().pop().flatten().map(str::to_owned);
            repeat(&ready, check, Duration::ZERO, Duration::from_millis(1));
        });
        assert_eq!(versions.recv().unwrap(), "1.2.0");
        assert_eq!(versions.recv().unwrap(), "1.3.0");
        drop(versions);
        drop(worker); // It ends at the next version it finds.
    }

    #[test]
    fn a_development_build_neither_updates_nor_counts_as_installed() {
        assert!(Installed::this().is_none());
        assert_eq!(watch().unwrap_err(), "not an installed version");
        assert!(restart_after_exit().is_err());
    }
}
