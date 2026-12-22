//! One look at the release feed: manifest → verified → downloaded → hashed → installed as pending.
//! Transport is the app's ([`Feed`]); nothing it delivers is trusted.

use std::fmt;

use super::manifest::{self, Channel, Decision, Floor, Policy, TrustStore, UpdateError};
use super::stage::{Download, StageError};
use super::{InstallRoot, Version};

/// The highest manifest accepted so far, next to `install-state.json`.
pub const FLOOR_FILE: &str = "update-floor.json";
pub const STAGING_DIR: &str = "staging";

pub trait Feed {
    /// The body at `url`, or an error if it is longer than `limit`.
    fn get(&self, url: &str, limit: u64) -> Result<Vec<u8>, String>;
    /// Hands the body at `url` to `sink` piece by piece and stops when that refuses.
    fn download(
        &self,
        url: &str,
        sink: &mut dyn FnMut(&[u8]) -> Result<(), StageError>,
    ) -> Result<(), String>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Checked {
    /// Nothing newer, or only a version that already failed its trial here.
    Current,
    /// This version is installed and starts with the next launch.
    Ready(String),
}

#[derive(Debug)]
pub enum CheckError {
    Feed(String),
    Refused(UpdateError),
    Stage(StageError),
    Install(std::io::Error),
}

impl fmt::Display for CheckError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Feed(e) => write!(f, "release feed: {e}"),
            Self::Refused(e) => write!(f, "update refused: {e}"),
            Self::Stage(e) => write!(f, "download: {e}"),
            Self::Install(e) => write!(f, "install: {e}"),
        }
    }
}

impl std::error::Error for CheckError {}

impl From<std::io::Error> for CheckError {
    fn from(e: std::io::Error) -> Self {
        Self::Install(e)
    }
}

/// What to check, and against what.
#[derive(Debug)]
pub struct Checker<'a> {
    pub root: &'a InstallRoot,
    /// The running version.
    pub installed: Version,
    pub trust: &'a TrustStore,
    /// `https://…/manifest.json`; its signature is at the same address plus `.sig`.
    pub manifest_url: &'a str,
    pub channel: Channel,
}

impl Checker<'_> {
    pub fn check(&self, feed: &dyn Feed, now_unix: u64) -> Result<Checked, CheckError> {
        if self.trust.is_empty() {
            return Err(CheckError::Refused(UpdateError::NoTrustedKeys));
        }
        let get = |url: &str, limit| feed.get(url, limit).map_err(CheckError::Feed);
        let bytes = get(self.manifest_url, manifest::MAX_MANIFEST_BYTES)?;
        let signature = get(
            &format!("{}.sig", self.manifest_url),
            manifest::MAX_SIGNATURE_BYTES,
        )?;
        let floor_path = self.root.root().join(FLOOR_FILE);
        let policy = Policy {
            channel: self.channel,
            installed: self.installed.clone(),
            target: manifest::current_target(),
            now_unix,
            floor: Floor::load(&floor_path)?,
        };
        let decision = manifest::verify(&bytes, &signature, self.trust, &policy)
            .map_err(CheckError::Refused)?;
        let (update, floor) = match decision {
            Decision::UpToDate { floor } => {
                floor.save(&floor_path)?;
                return Ok(Checked::Current);
            }
            Decision::Update { update, floor } => (update, floor),
        };
        floor.save(&floor_path)?;

        let version = update.version.to_string();
        let state = self.root.load()?;
        if state.bad.contains(&version) {
            return Ok(Checked::Current);
        }
        if state.pending.is_some_and(|p| p.version == version) {
            return Ok(Checked::Ready(version));
        }
        // What an interrupted download left behind.
        let staging = self.root.root().join(STAGING_DIR);
        match std::fs::remove_dir_all(&staging) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => {}
        }
        let mut download = Download::begin(&staging, &update).map_err(CheckError::Stage)?;
        // The reason a sink refused is worth more than "the download was stopped".
        let mut refused = None;
        let fetched = feed.download(&update.artifact.url, &mut |chunk| {
            download
                .write(chunk)
                .inspect_err(|e| refused = Some(e.to_string()))
        });
        if let Err(e) = fetched {
            return Err(CheckError::Feed(refused.unwrap_or(e)));
        }
        let staged = download.finish().map_err(CheckError::Stage)?;
        self.root.install_staged(&staged)?;
        let _ = std::fs::remove_dir_all(&staging);
        Ok(Checked::Ready(version))
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::path::Path;

    use sha2::{Digest, Sha256};

    use super::super::manifest::Manifest;
    use super::super::manifest::tests::{NOW, manifest, signed, trust};
    use super::*;

    const URL: &str = "https://releases.example/manifest.json";

    #[derive(Default)]
    struct Fake {
        files: HashMap<String, Vec<u8>>,
        asked: RefCell<Vec<String>>,
    }

    impl Fake {
        fn release(version: &str, body: &[u8]) -> Self {
            Self::with(manifest_for(version, body), body)
        }

        fn with(m: Manifest, body: &[u8]) -> Self {
            let (bytes, sig) = signed(&m);
            let mut files = HashMap::new();
            files.insert(URL.into(), bytes);
            files.insert(format!("{URL}.sig"), sig);
            files.insert(m.artifacts[0].url.clone(), body.to_vec());
            Self {
                files,
                asked: RefCell::default(),
            }
        }

        fn body(&self, url: &str) -> Result<&Vec<u8>, String> {
            self.asked.borrow_mut().push(url.into());
            self.files.get(url).ok_or_else(|| "404".into())
        }
    }

    impl Feed for Fake {
        fn get(&self, url: &str, limit: u64) -> Result<Vec<u8>, String> {
            let body = self.body(url)?;
            (body.len() as u64 <= limit)
                .then(|| body.clone())
                .ok_or_else(|| "too long".into())
        }
        fn download(
            &self,
            url: &str,
            sink: &mut dyn FnMut(&[u8]) -> Result<(), StageError>,
        ) -> Result<(), String> {
            for chunk in self.body(url)?.chunks(3) {
                sink(chunk).map_err(|_| "stopped".to_owned())?;
            }
            Ok(())
        }
    }

    fn manifest_for(version: &str, body: &[u8]) -> Manifest {
        let mut m = manifest(version);
        m.artifacts[0].target = manifest::current_target();
        m.artifacts[0].size = body.len() as u64;
        let digest = Sha256::digest(body);
        m.artifacts[0].sha256 = digest.iter().map(|b| format!("{b:02x}")).collect();
        m
    }

    fn installed(dir: &Path) -> InstallRoot {
        let at = dir.join("versions/1.0.0");
        std::fs::create_dir_all(&at).unwrap();
        std::fs::write(at.join("bridge-gpui"), b"one").unwrap();
        let root = InstallRoot::new(dir);
        root.initialize("1.0.0", "bridge-gpui").unwrap();
        root
    }

    fn check(root: &InstallRoot, feed: &Fake) -> Result<Checked, CheckError> {
        let trust = trust();
        Checker {
            root,
            installed: Version::parse("1.0.0").unwrap(),
            trust: &trust,
            manifest_url: URL,
            channel: Channel::Stable,
        }
        .check(feed, NOW)
    }

    #[test]
    fn a_release_is_installed_once_and_starts_on_trial() {
        let dir = tempfile::tempdir().unwrap();
        let root = installed(dir.path());
        let feed = Fake::release("1.1.0", b"the new one");
        assert_eq!(check(&root, &feed).unwrap(), Checked::Ready("1.1.0".into()));
        assert!(!dir.path().join(STAGING_DIR).exists());
        // Asked again before the restart: known, and not downloaded twice.
        assert_eq!(check(&root, &feed).unwrap(), Checked::Ready("1.1.0".into()));
        assert_eq!(feed.asked.borrow().len(), 5);
        let choice = root.launch_choice().unwrap();
        assert!(choice.trial);
        assert_eq!(std::fs::read(choice.exe).unwrap(), b"the new one");
    }

    #[test]
    fn the_same_version_is_no_update_and_a_failed_one_is_not_tried_again() {
        let dir = tempfile::tempdir().unwrap();
        let root = installed(dir.path());
        assert_eq!(
            check(&root, &Fake::release("1.0.0", b"one")).unwrap(),
            Checked::Current
        );
        let feed = Fake::release("1.1.0", b"broken");
        check(&root, &feed).unwrap();
        while root.launch_choice().unwrap().trial {}
        feed.asked.borrow_mut().clear();
        assert_eq!(check(&root, &feed).unwrap(), Checked::Current);
        assert_eq!(feed.asked.borrow().len(), 2, "only the manifest was read");
    }

    #[test]
    fn nothing_the_feed_does_wrong_changes_the_installation() {
        let dir = tempfile::tempdir().unwrap();
        let root = installed(dir.path());
        let before = root.load().unwrap();
        let good = manifest_for("1.1.0", b"the new one");
        let mut cases: Vec<(&str, Fake)> = [
            ("other bytes", &b"the bad one"[..]),
            ("too few", b"the new"),
            ("too many", b"the new one and more"),
        ]
        .map(|(what, body)| (what, Fake::with(good.clone(), body)))
        .into();
        let mut edited = Fake::release("1.1.0", b"the new one");
        let text = edited.files.get_mut(URL).unwrap();
        let at = text.windows(5).position(|w| w == b"1.1.0").unwrap();
        text[at] = b'9';
        cases.push(("edited manifest", edited));
        for missing in [
            URL.to_owned(),
            format!("{URL}.sig"),
            good.artifacts[0].url.clone(),
        ] {
            let mut feed = Fake::release("1.1.0", b"the new one");
            feed.files.remove(&missing);
            cases.push(("missing file", feed));
        }
        for (what, feed) in cases {
            assert!(check(&root, &feed).is_err(), "{what}");
            assert_eq!(root.load().unwrap(), before, "{what}");
            let left = std::fs::read_dir(dir.path().join("versions")).unwrap();
            assert_eq!(left.count(), 1, "{what}");
        }
        // And none of it stops the real release.
        let feed = Fake::release("1.1.0", b"the new one");
        assert_eq!(check(&root, &feed).unwrap(), Checked::Ready("1.1.0".into()));
        // The accepted manifest is the floor: an older one is refused from now on.
        let older = Fake::release("1.0.5", b"old");
        assert!(matches!(
            check(&root, &older),
            Err(CheckError::Refused(UpdateError::Rollback { .. }))
        ));
    }
}
