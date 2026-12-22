//! Installation layout with atomic switch-over and automatic rollback.
//!
//! ```text
//! <root>/bridge-launcher[.exe]        stable entry point (shortcuts, bridge:// handler, login item)
//! <root>/install-state.json           which version runs; replaced atomically
//! <root>/versions/<version>/<exe>     immutable once installed
//! ```
//!
//! A new version is installed next to the running one and recorded as **pending**. The launcher
//! runs a pending version as a *trial* at most [`MAX_TRIAL_BOOTS`] times; the app calls
//! [`InstallRoot::mark_healthy`] once it has started properly, which makes it current. A version
//! that never reports healthy is marked bad and the launcher goes back to the previous current
//! version (rollback). Only the state file changes at switch-over, through write-to-temp +
//! rename, so a crash at any point leaves either the old or the new state.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::manifest::is_safe_file_name;
use super::stage::{StagedArtifact, verify_file};
use super::version::Version;
use crate::fsutil;

pub const STATE_FILE: &str = "install-state.json";
pub const VERSIONS_DIR: &str = "versions";
pub const MAX_TRIAL_BOOTS: u32 = 2;
/// Environment variables the launcher sets for the app it starts.
pub const ENV_VERSION: &str = "BRIDGE_SHELL_VERSION";
pub const ENV_TRIAL: &str = "BRIDGE_SHELL_TRIAL";
/// Where the launcher itself is: on macOS that is not in the install root.
pub const ENV_LAUNCHER: &str = "BRIDGE_SHELL_LAUNCHER";
/// First argument of the launcher: wait until standard input closes, which happens when the
/// process that holds the other end has ended, and start the app then.
pub const AFTER_EXIT: &str = "--bridge-shell-after-exit";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pending {
    pub version: String,
    pub attempts: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InstallState {
    pub schema: u32,
    pub exe: String,
    pub current: Option<String>,
    pub previous: Option<String>,
    pub pending: Option<Pending>,
    /// Versions that failed their trial; never run or installed again.
    pub bad: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchChoice {
    pub version: String,
    pub exe: PathBuf,
    pub trial: bool,
    /// A pending version was abandoned on this launch.
    pub rolled_back_from: Option<String>,
}

#[derive(Debug)]
pub struct InstallRoot {
    root: PathBuf,
}

fn invalid(msg: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg.into())
}

impl InstallRoot {
    pub fn new(root: impl Into<PathBuf>) -> InstallRoot {
        InstallRoot { root: root.into() }
    }

    /// The install root of a running app executable at `<root>/versions/<version>/<exe>`, or
    /// `None` for a development build (updates are then disabled, as in Electron).
    pub fn of_running_exe(exe: &Path) -> Option<(InstallRoot, String)> {
        let version_dir = exe.parent()?;
        let version = version_dir.file_name()?.to_str()?;
        Version::parse(version).ok()?;
        let versions = version_dir.parent()?;
        if versions.file_name()? != VERSIONS_DIR {
            return None;
        }
        let root = versions.parent()?;
        root.join(STATE_FILE)
            .is_file()
            .then(|| (InstallRoot::new(root), version.to_owned()))
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn state_path(&self) -> PathBuf {
        self.root.join(STATE_FILE)
    }

    fn version_dir(&self, version: &str) -> io::Result<PathBuf> {
        Version::parse(version).map_err(|e| invalid(e.to_string()))?;
        Ok(self.root.join(VERSIONS_DIR).join(version))
    }

    pub fn load(&self) -> io::Result<InstallState> {
        let bytes = fsutil::read_limited(&self.state_path(), 64 * 1024)?;
        let state: InstallState =
            serde_json::from_slice(&bytes).map_err(|e| invalid(e.to_string()))?;
        if state.schema != 1 || !is_safe_file_name(&state.exe) {
            return Err(invalid("unsupported install state"));
        }
        Ok(state)
    }

    fn save(&self, state: &InstallState) -> io::Result<()> {
        let bytes = serde_json::to_vec_pretty(state).map_err(io::Error::other)?;
        fsutil::write_atomic(&self.state_path(), &bytes)
    }

    /// First install (run by the installer): record `version` as current. The installer has
    /// already placed the executable at `versions/<version>/<exe>`.
    pub fn initialize(&self, version: &str, exe: &str) -> io::Result<()> {
        if !is_safe_file_name(exe) {
            return Err(invalid("unsafe executable name"));
        }
        let path = self.version_dir(version)?.join(exe);
        if !path.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                path.display().to_string(),
            ));
        }
        if self.state_path().exists() {
            // A reinstall over an existing install must not reset the bad list or history.
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "install state exists",
            ));
        }
        self.save(&InstallState {
            schema: 1,
            exe: exe.into(),
            current: Some(version.into()),
            ..InstallState::default()
        })
    }

    /// What an installer records after it has put `versions/<version>/<exe>` in place: the first
    /// version, the same one again (a repair), or a newer one than the app has updated itself to.
    /// An older one is refused; so the history and the versions that failed here are kept.
    pub fn set_installed(&self, version: &str, exe: &str) -> io::Result<()> {
        let mut state = match self.load() {
            Ok(state) => state,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return self.initialize(version, exe);
            }
            Err(e) => return Err(e),
        };
        if !is_safe_file_name(exe) || !self.version_dir(version)?.join(exe).is_file() {
            return Err(invalid("the version to record is not installed"));
        }
        let new = Version::parse(version).map_err(|e| invalid(e.to_string()))?;
        let older = |other: &str| Version::parse(other).is_ok_and(|other| other < new);
        let current = state.current.take();
        if current
            .as_deref()
            .is_some_and(|c| c != version && !older(c))
        {
            return Err(invalid("a newer version is already installed"));
        }
        state.exe = exe.into();
        // An installer may have taken the version before this one away.
        let there = |v: &String| {
            v != version
                && self
                    .version_dir(v)
                    .is_ok_and(|dir| dir.join(&state.exe).is_file())
        };
        state.previous = current.or(state.previous.take()).filter(there);
        state.pending = state
            .pending
            .filter(|p| p.version != version && !older(&p.version));
        // Installed by hand: it gets another chance.
        state.bad.retain(|bad| bad != version);
        state.current = Some(version.into());
        self.save(&state)
    }

    /// Takes over the version an application bundle carries (`<versions>/<version>/<exe>`), if it
    /// is newer than what is installed here. The bundle itself is never changed.
    pub fn adopt(&self, versions: &Path, exe: &str) -> io::Result<()> {
        let state = match self.load() {
            Ok(state) => Some(state),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e),
        };
        for entry in fs::read_dir(versions)? {
            let name = entry?.file_name();
            let Some((name, new)) = name
                .to_str()
                .and_then(|name| Some((name, Version::parse(name).ok()?)))
            else {
                continue;
            };
            let known = state.as_ref().is_some_and(|state| {
                let current = state.current.as_deref().map(Version::parse);
                state.bad.iter().any(|bad| bad == name)
                    || current.is_some_and(|c| c.is_ok_and(|c| c >= new))
            });
            if known {
                continue;
            }
            let dir = self.version_dir(name)?;
            fs::create_dir_all(&dir)?;
            let part = fsutil::temp_sibling(&dir.join(exe), "installing")?;
            let copied = fs::copy(versions.join(name).join(exe), &part)
                .and_then(|_| fs::File::open(&part)?.sync_all())
                .and_then(|()| fs::rename(&part, dir.join(exe)));
            if copied.is_err() {
                let _ = fs::remove_file(&part);
                return copied;
            }
            return self.set_installed(name, exe);
        }
        Ok(())
    }

    /// What an uninstaller cannot know about: the versions and records the app itself added. The
    /// accounts and messages of the people using it are elsewhere and stay.
    pub fn remove(&self) -> io::Result<()> {
        let versions = self.root.join(VERSIONS_DIR);
        if versions.exists() {
            // Refused as a whole while a version is running (Windows), instead of half done.
            let gone = fsutil::temp_sibling(&versions, "removing")?;
            fs::rename(&versions, &gone)?;
            fs::remove_dir_all(&gone)?;
        }
        let staging = self.root.join(super::check::STAGING_DIR);
        if staging.exists() {
            fs::remove_dir_all(staging)?;
        }
        for file in [super::check::FLOOR_FILE, STATE_FILE] {
            match fs::remove_file(self.root.join(file)) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        }
        Ok(())
    }

    /// Install a staged artifact as the pending version.
    pub fn install_staged(&self, staged: &StagedArtifact) -> io::Result<()> {
        let mut state = self.load()?;
        let new = Version::parse(&staged.version).map_err(|e| invalid(e.to_string()))?;
        if state.bad.contains(&staged.version) {
            return Err(invalid("version previously failed its trial"));
        }
        if let Some(current) = &state.current {
            let current = Version::parse(current).map_err(|e| invalid(e.to_string()))?;
            if new <= current {
                return Err(invalid("not newer than the current version"));
            }
        }
        // Re-hash right before moving it into place.
        verify_file(&staged.path, staged.size, &staged.sha256)
            .map_err(|e| invalid(e.to_string()))?;

        let final_dir = self.version_dir(&staged.version)?;
        let tmp_dir = fsutil::temp_sibling(&final_dir, "installing")?;
        fs::create_dir_all(
            final_dir
                .parent()
                .ok_or_else(|| invalid("no versions dir"))?,
        )?;
        fs::create_dir(&tmp_dir)?;
        let result = (|| {
            let exe = tmp_dir.join(&state.exe);
            if fs::rename(&staged.path, &exe).is_err() {
                // Different file systems: copy, then sync.
                fs::copy(&staged.path, &exe)?;
                fs::File::open(&exe)?.sync_all()?;
                fs::remove_file(&staged.path)?;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&exe, fs::Permissions::from_mode(0o755))?;
            }
            verify_file(&exe, staged.size, &staged.sha256).map_err(|e| invalid(e.to_string()))?;
            if final_dir.exists() {
                // Left over from an interrupted earlier attempt of this same version; it was
                // never recorded as current, previous or pending (checked above).
                fs::remove_dir_all(&final_dir)?;
            }
            fs::rename(&tmp_dir, &final_dir)?;
            fsutil::sync_parent(&final_dir)
        })();
        if result.is_err() {
            let _ = fs::remove_dir_all(&tmp_dir);
            return result;
        }
        state.pending = Some(Pending {
            version: staged.version.clone(),
            attempts: 0,
        });
        self.save(&state)
    }

    /// Called by the launcher on every start.
    pub fn launch_choice(&self) -> io::Result<LaunchChoice> {
        let mut state = self.load()?;
        let mut rolled_back_from = None;
        if let Some(pending) = state.pending.clone() {
            if pending.attempts >= MAX_TRIAL_BOOTS {
                state.bad.push(pending.version.clone());
                state.pending = None;
                rolled_back_from = Some(pending.version);
                self.save(&state)?;
            } else {
                state.pending = Some(Pending {
                    attempts: pending.attempts + 1,
                    ..pending.clone()
                });
                self.save(&state)?;
                return Ok(LaunchChoice {
                    exe: self.version_dir(&pending.version)?.join(&state.exe),
                    version: pending.version,
                    trial: true,
                    rolled_back_from: None,
                });
            }
        }
        let current = state
            .current
            .clone()
            .ok_or_else(|| invalid("no current version"))?;
        Ok(LaunchChoice {
            exe: self.version_dir(&current)?.join(&state.exe),
            version: current,
            trial: false,
            rolled_back_from,
        })
    }

    /// The running trial version started properly: make it current and prune old versions.
    pub fn mark_healthy(&self, version: &str) -> io::Result<()> {
        let mut state = self.load()?;
        match &state.pending {
            Some(p) if p.version == version => {}
            _ => return Ok(()), // already current, or not the pending one
        }
        state.previous = state.current.take();
        state.current = Some(version.into());
        state.pending = None;
        self.save(&state)?;
        self.prune(&state)
    }

    /// Manual rollback to the previous version (e.g. from a support command).
    pub fn rollback(&self) -> io::Result<String> {
        let mut state = self.load()?;
        let previous = state
            .previous
            .take()
            .ok_or_else(|| invalid("no previous version"))?;
        if let Some(current) = state.current.take() {
            state.bad.push(current);
        }
        state.current = Some(previous.clone());
        state.pending = None;
        self.save(&state)?;
        Ok(previous)
    }

    /// Delete version directories that are neither current, previous nor pending.
    fn prune(&self, state: &InstallState) -> io::Result<()> {
        let keep: Vec<&str> = [state.current.as_deref(), state.previous.as_deref()]
            .into_iter()
            .flatten()
            .chain(state.pending.as_ref().map(|p| p.version.as_str()))
            .collect();
        let dir = self.root.join(VERSIONS_DIR);
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if Version::parse(name).is_ok() && !keep.contains(&name) && entry.file_type()?.is_dir()
            {
                fs::remove_dir_all(entry.path())?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::update::stage::stage_from_reader;
    use sha2::{Digest, Sha256};

    fn staged(staging: &Path, version: &str, body: &[u8]) -> StagedArtifact {
        let mut m = crate::update::manifest::tests::manifest(version);
        m.artifacts[0].size = body.len() as u64;
        m.artifacts[0].sha256 = Sha256::digest(body)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let (bytes, sig) = crate::update::manifest::tests::signed(&m);
        let decision = crate::update::manifest::verify(
            &bytes,
            &sig,
            &crate::update::manifest::tests::trust(),
            &crate::update::manifest::tests::policy("0.0.1"),
        )
        .unwrap();
        let crate::update::manifest::Decision::Update { update, .. } = decision else {
            panic!()
        };
        stage_from_reader(staging, &update, body).unwrap()
    }

    fn setup() -> (tempfile::TempDir, InstallRoot) {
        let dir = tempfile::tempdir().unwrap();
        let root = InstallRoot::new(dir.path().join("Bridge"));
        let v1 = root.root().join("versions/1.0.0");
        fs::create_dir_all(&v1).unwrap();
        fs::write(v1.join("bridge-gpui"), b"v1").unwrap();
        root.initialize("1.0.0", "bridge-gpui").unwrap();
        (dir, root)
    }

    #[test]
    fn healthy_update_becomes_current_and_old_versions_are_pruned() {
        let (dir, root) = setup();
        let staging = dir.path().join("staging");
        root.install_staged(&staged(&staging, "1.1.0", b"v1.1"))
            .unwrap();
        let choice = root.launch_choice().unwrap();
        assert_eq!((choice.version.as_str(), choice.trial), ("1.1.0", true));
        assert_eq!(fs::read(&choice.exe).unwrap(), b"v1.1");
        root.mark_healthy("1.1.0").unwrap();
        let state = root.load().unwrap();
        assert_eq!(state.current.as_deref(), Some("1.1.0"));
        assert_eq!(state.previous.as_deref(), Some("1.0.0"));
        assert!(!root.launch_choice().unwrap().trial);

        root.install_staged(&staged(&staging, "1.2.0", b"v1.2"))
            .unwrap();
        root.launch_choice().unwrap();
        root.mark_healthy("1.2.0").unwrap();
        assert!(!root.root().join("versions/1.0.0").exists(), "1.0.0 pruned");
        assert!(root.root().join("versions/1.1.0").exists(), "previous kept");
    }

    #[test]
    fn a_version_that_never_reports_healthy_is_rolled_back_and_never_retried() {
        let (dir, root) = setup();
        root.install_staged(&staged(&dir.path().join("s"), "1.1.0", b"bad"))
            .unwrap();
        for _ in 0..MAX_TRIAL_BOOTS {
            assert!(root.launch_choice().unwrap().trial);
        }
        let choice = root.launch_choice().unwrap();
        assert_eq!(choice.version, "1.0.0");
        assert_eq!(choice.rolled_back_from.as_deref(), Some("1.1.0"));
        assert_eq!(root.load().unwrap().bad, vec!["1.1.0".to_string()]);
        // Re-offering the bad version is refused.
        let err = root
            .install_staged(&staged(&dir.path().join("s2"), "1.1.0", b"bad"))
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn refuses_downgrades_and_tampered_staging() {
        let (dir, root) = setup();
        let old = staged(&dir.path().join("s"), "0.9.0", b"old");
        assert!(root.install_staged(&old).is_err());
        let s = staged(&dir.path().join("s3"), "1.1.0", b"good");
        fs::write(&s.path, b"evil").unwrap();
        assert!(root.install_staged(&s).is_err());
        assert!(!root.root().join("versions/1.1.0").exists());
        assert_eq!(root.load().unwrap().pending, None);
    }

    #[test]
    fn manual_rollback_and_corrupt_state() {
        let (dir, root) = setup();
        root.install_staged(&staged(&dir.path().join("s"), "1.1.0", b"x"))
            .unwrap();
        root.launch_choice().unwrap();
        root.mark_healthy("1.1.0").unwrap();
        assert_eq!(root.rollback().unwrap(), "1.0.0");
        assert_eq!(root.launch_choice().unwrap().version, "1.0.0");
        assert!(root.rollback().is_err());
        fs::write(root.root().join(STATE_FILE), b"{").unwrap();
        assert!(root.launch_choice().is_err());
    }

    #[test]
    fn detects_installed_and_development_executables() {
        let (_dir, root) = setup();
        let exe = root.root().join("versions/1.0.0/bridge-gpui");
        let (found, version) = InstallRoot::of_running_exe(&exe).unwrap();
        assert_eq!(found.root(), root.root());
        assert_eq!(version, "1.0.0");
        assert!(InstallRoot::of_running_exe(Path::new("/tmp/target/debug/bridge-gpui")).is_none());
    }

    fn place(root: &InstallRoot, version: &str) {
        let dir = root.root().join(VERSIONS_DIR).join(version);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("bridge-gpui"), version).unwrap();
    }

    #[test]
    fn an_installer_repairs_and_upgrades_but_never_goes_back() {
        let (dir, root) = setup();
        root.set_installed("1.0.0", "bridge-gpui").unwrap();
        assert_eq!(root.load().unwrap().current.as_deref(), Some("1.0.0"));
        // An update waits and another one failed when the installer of a third one comes.
        root.install_staged(&staged(&dir.path().join("s"), "1.1.0", b"x"))
            .unwrap();
        while root.launch_choice().unwrap().trial {}
        root.install_staged(&staged(&dir.path().join("s"), "1.2.0", b"y"))
            .unwrap();
        assert!(root.set_installed("1.3.0", "bridge-gpui").is_err());
        place(&root, "1.3.0");
        root.set_installed("1.3.0", "bridge-gpui").unwrap();
        let state = root.load().unwrap();
        assert_eq!(state.current.as_deref(), Some("1.3.0"));
        assert_eq!(state.previous.as_deref(), Some("1.0.0"));
        assert_eq!((state.pending.clone(), state.bad.len()), (None, 1));
        place(&root, "1.0.5");
        assert!(root.set_installed("1.0.5", "bridge-gpui").is_err());
        assert_eq!(root.load().unwrap(), state);
        // The version before is gone with its installer: nothing to go back to.
        place(&root, "1.4.0");
        fs::remove_dir_all(root.root().join("versions/1.3.0")).unwrap();
        root.set_installed("1.4.0", "bridge-gpui").unwrap();
        assert_eq!(root.load().unwrap().previous, None);
    }

    #[test]
    fn a_bundle_brings_its_version_unless_a_newer_one_is_there_or_it_failed() {
        let dir = tempfile::tempdir().unwrap();
        let bundle = InstallRoot::new(dir.path().join("Bridge.app"));
        place(&bundle, "1.0.0");
        let versions = bundle.root().join(VERSIONS_DIR);
        let root = InstallRoot::new(dir.path().join("Application Support/Bridge"));
        root.adopt(&versions, "bridge-gpui").unwrap();
        let choice = root.launch_choice().unwrap();
        assert_eq!((choice.version.as_str(), choice.trial), ("1.0.0", false));
        assert_eq!(fs::read(choice.exe).unwrap(), b"1.0.0");

        root.install_staged(&staged(&dir.path().join("s"), "1.2.0", b"x"))
            .unwrap();
        root.launch_choice().unwrap();
        root.mark_healthy("1.2.0").unwrap();
        root.adopt(&versions, "bridge-gpui").unwrap();
        assert_eq!(root.launch_choice().unwrap().version, "1.2.0");
        root.rollback().unwrap();
        fs::remove_dir_all(&versions).unwrap();
        place(&bundle, "1.2.0");
        root.adopt(&versions, "bridge-gpui").unwrap();
        assert_eq!(root.launch_choice().unwrap().version, "1.0.0");
    }

    #[test]
    fn removing_leaves_only_what_the_installer_knows() {
        let (dir, root) = setup();
        fs::write(root.root().join("bridge-launcher"), b"l").unwrap();
        root.install_staged(&staged(&dir.path().join("s"), "1.1.0", b"x"))
            .unwrap();
        root.remove().unwrap();
        let left = fs::read_dir(root.root()).unwrap();
        let left: Vec<_> = left.map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, ["bridge-launcher"]);
        root.remove().unwrap();
    }

    #[test]
    fn initialize_never_overwrites_an_existing_install() {
        let (_dir, root) = setup();
        let err = root.initialize("1.0.0", "bridge-gpui").unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
        assert!(root.initialize("1.0.0", "../evil").is_err());
    }
}
