//! An installed Bridge from its first start to a rollback, with the real launcher and real
//! processes. The app is this test program itself ([`app_process`]), in as many versions as needed.

use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use bridge_shell::update::{
    Channel, Checked, Checker, Feed, InstallRoot, StageError, TrustStore, Version,
    layout::{AFTER_EXIT, ENV_LAUNCHER, ENV_TRIAL, ENV_VERSION},
    manifest::{self, Artifact, Manifest},
};
use ed25519_dalek::SigningKey;
use sha2::{Digest, Sha256};

const LOG: &str = "UPDATE_FLOW_LOG";
const HEALTHY: &str = "UPDATE_FLOW_HEALTHY";
const APP: &str = if cfg!(windows) {
    "bridge-gpui.exe"
} else {
    "bridge-gpui"
};
const LAUNCHER: &str = if cfg!(windows) {
    "bridge-launcher.exe"
} else {
    "bridge-launcher"
};
/// What the launcher passes on; it makes this program run nothing but [`app_process`].
const AS_APP: [&str; 3] = ["--exact", "app_process", "--nocapture"];

/// Not a test of its own: Bridge, which writes down how it was started and, if it works, says so.
#[test]
fn app_process() {
    let Some(log) = std::env::var_os(LOG) else {
        return;
    };
    let exe = std::env::current_exe().unwrap();
    let (root, version) = InstallRoot::of_running_exe(&exe).expect("inside an installation");
    assert_eq!(std::env::var(ENV_VERSION).unwrap(), version);
    assert!(Path::new(&std::env::var_os(ENV_LAUNCHER).unwrap()).is_file());
    let trial = std::env::var_os(ENV_TRIAL).is_some();
    if std::env::var_os(HEALTHY).is_some() {
        root.mark_healthy(&version).unwrap();
    }
    let line = format!("{version}{}\n", if trial { " on trial" } else { "" });
    let mut text = fs::read_to_string(&log).unwrap_or_default();
    text.push_str(&line);
    fs::write(log, text).unwrap();
}

struct Release {
    manifest: Vec<u8>,
    signature: Vec<u8>,
    body: Vec<u8>,
}

impl Feed for Release {
    fn get(&self, url: &str, _: u64) -> Result<Vec<u8>, String> {
        let signature = url.ends_with(".sig");
        Ok(if signature {
            &self.signature
        } else {
            &self.manifest
        }
        .clone())
    }
    fn download(
        &self,
        _: &str,
        sink: &mut dyn FnMut(&[u8]) -> Result<(), StageError>,
    ) -> Result<(), String> {
        let mut chunks = self.body.chunks(100_000);
        chunks.try_for_each(|c| sink(c).map_err(|e| e.to_string()))
    }
}

struct Computer {
    home: tempfile::TempDir,
    launcher: PathBuf,
    root: InstallRoot,
    key: SigningKey,
}

impl Computer {
    fn installed() -> Self {
        let home = tempfile::tempdir().unwrap();
        let (launcher, root) = if cfg!(target_os = "macos") {
            (
                home.path().join("Bridge.app/Contents/MacOS").join(LAUNCHER),
                home.path().join("Library/Application Support/Bridge"),
            )
        } else {
            (
                home.path().join("bridge").join(LAUNCHER),
                home.path().join("bridge"),
            )
        };
        // A key for this test only.
        let mut seed = [0; 32];
        getrandom::getrandom(&mut seed).unwrap();
        let computer = Self {
            home,
            launcher,
            root: InstallRoot::new(root),
            key: SigningKey::from_bytes(&seed),
        };
        assert!(computer.install("1.0.0"));
        computer
    }

    /// What a release archive holds, with this program as Bridge.
    #[cfg(unix)]
    fn archive(&self) -> PathBuf {
        let dir = self.home.path().join("archive");
        fs::create_dir_all(&dir).unwrap();
        fs::copy(std::env::current_exe().unwrap(), dir.join(APP)).unwrap();
        fs::copy(env!("CARGO_BIN_EXE_bridge-launcher"), dir.join(LAUNCHER)).unwrap();
        fs::write(dir.join("bridge.png"), b"icon").unwrap();
        dir
    }

    #[cfg(unix)]
    fn script(&self, name: &str) -> Command {
        let packaging = Path::new(env!("CARGO_MANIFEST_DIR")).join("packaging");
        let mut command = Command::new("bash");
        command.arg(packaging.join(name)).stdout(Stdio::null());
        command.env("XDG_DATA_HOME", self.home.path());
        command
    }

    /// The real installer. It would register the link type for the person running this test.
    #[cfg(all(unix, not(target_os = "macos")))]
    fn install(&self, version: &str) -> bool {
        use std::os::unix::fs::PermissionsExt;
        let tools = self.home.path().join("tools");
        fs::create_dir_all(&tools).unwrap();
        for tool in ["xdg-mime", "update-desktop-database"] {
            fs::write(tools.join(tool), "#!/bin/sh\n").unwrap();
            fs::set_permissions(tools.join(tool), fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path = std::env::var("PATH").unwrap();
        let mut script = self.script("linux/install-user.sh");
        script.env("PATH", format!("{}:{path}", tools.display()));
        script.arg(version).arg(self.archive());
        script.status().unwrap().success()
    }

    /// The real bundle, put where the one before was.
    #[cfg(target_os = "macos")]
    fn install(&self, version: &str) -> bool {
        let app = self.home.path().join("Bridge.app");
        let _ = fs::remove_dir_all(&app);
        let mut script = self.script("macos/bundle.sh");
        script.arg(version).arg(self.archive()).arg(app);
        script.status().unwrap().success()
    }

    /// The steps of the MSI package, which is tested where it may change the computer:
    /// `packaging/windows/test-msi.ps1`.
    #[cfg(windows)]
    fn install(&self, version: &str) -> bool {
        let dir = self.root.root().join("versions").join(version);
        fs::create_dir_all(&dir).unwrap();
        fs::copy(std::env::current_exe().unwrap(), dir.join(APP)).unwrap();
        fs::copy(env!("CARGO_BIN_EXE_bridge-launcher"), &self.launcher).unwrap();
        let mut init = self.launcher();
        init.args(["--bridge-shell-init", version, APP]);
        init.status().unwrap().success()
    }

    fn launcher(&self) -> Command {
        let mut command = Command::new(&self.launcher);
        command.env("HOME", self.home.path()).env(LOG, self.log());
        command.env_remove(HEALTHY).stdout(Stdio::null());
        command
    }

    fn log(&self) -> PathBuf {
        self.home.path().join("started.log")
    }

    /// The next version that starts after `before` others did.
    fn started(&self, before: usize) -> String {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let text = fs::read_to_string(self.log()).unwrap_or_default();
            if let Some(line) = text.lines().nth(before) {
                // On Windows the launcher does not wait for the app.
                thread::sleep(Duration::from_millis(100));
                return line.to_owned();
            }
            assert!(Instant::now() < deadline, "started so far: {text:?}");
            thread::sleep(Duration::from_millis(20));
        }
    }

    fn start(&self, healthy: bool) -> String {
        let before = fs::read_to_string(self.log()).unwrap_or_default();
        let mut launch = self.launcher();
        launch.args(AS_APP);
        if healthy {
            launch.env(HEALTHY, "1");
        }
        assert!(launch.status().unwrap().success());
        self.started(before.lines().count())
    }

    /// Publishes `offered` and lets the running version look for it.
    fn check(&self, running: &str, offered: &str) -> Checked {
        let body = fs::read(std::env::current_exe().unwrap()).unwrap();
        let digest = Sha256::digest(&body);
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        let manifest = serde_json::to_vec(&Manifest {
            schema: manifest::SCHEMA,
            product: manifest::PRODUCT.into(),
            channel: "stable".into(),
            version: offered.into(),
            published_at: now.as_secs(),
            expires_at: now.as_secs() + 86_400,
            artifacts: vec![Artifact {
                target: manifest::current_target(),
                kind: "binary".into(),
                file_name: APP.into(),
                url: "https://releases.example/app".into(),
                size: body.len() as u64,
                sha256: digest.iter().map(|b| format!("{b:02x}")).collect(),
            }],
        })
        .unwrap();
        let signature = manifest::sign(&manifest, &self.key).unwrap();
        let release = Release {
            signature: serde_json::to_vec(&signature).unwrap(),
            manifest,
            body,
        };
        let mut trust = TrustStore::default();
        trust.add(self.key.verifying_key());
        Checker {
            root: &self.root,
            installed: Version::parse(running).unwrap(),
            trust: &trust,
            manifest_url: "https://releases.example/manifest.json",
            channel: Channel::Stable,
        }
        .check(&release, now.as_secs())
        .unwrap()
    }
}

#[test]
fn install_update_and_roll_back() {
    let computer = Computer::installed();
    assert_eq!(computer.start(true), "1.0.0");

    assert_eq!(
        computer.check("1.0.0", "1.1.0"),
        Checked::Ready("1.1.0".into())
    );
    assert_eq!(computer.start(true), "1.1.0 on trial");
    assert_eq!(computer.start(true), "1.1.0");

    // A version that starts but never works is given up after two attempts, for good.
    assert_eq!(
        computer.check("1.1.0", "1.2.0"),
        Checked::Ready("1.2.0".into())
    );
    assert_eq!(computer.start(false), "1.2.0 on trial");
    assert_eq!(computer.start(false), "1.2.0 on trial");
    assert_eq!(computer.start(false), "1.1.0");
    assert_eq!(computer.check("1.1.0", "1.2.0"), Checked::Current);
    assert_eq!(
        computer.check("1.1.0", "1.2.1"),
        Checked::Ready("1.2.1".into())
    );
    assert_eq!(computer.start(true), "1.2.1 on trial");

    // An old installer changes nothing (the bundle of a Mac is only ever opened), a new one does.
    assert_eq!(computer.install("1.1.5"), cfg!(target_os = "macos"));
    assert_eq!(computer.start(true), "1.2.1");
    assert!(computer.install("1.3.0"));
    assert_eq!(computer.start(true), "1.3.0");
}

#[cfg(all(unix, not(target_os = "macos")))]
#[test]
fn uninstalling_leaves_the_data_of_the_person() {
    let computer = Computer::installed();
    let at = |path: &str| computer.home.path().join(path);
    let entry = fs::read_to_string(at("applications/bridge.desktop")).unwrap();
    assert!(entry.contains(&format!("Exec={} %u", computer.launcher.display())));
    assert!(at("icons/hicolor/256x256/apps/bridge.png").is_file());
    computer.check("1.0.0", "1.1.0");
    fs::create_dir_all(at("bridge-gpui")).unwrap();
    fs::write(at("bridge-gpui/drafts.sqlite"), b"mine").unwrap();

    let mut script = computer.script("linux/uninstall-user.sh");
    assert!(script.status().unwrap().success());
    assert!(!at("bridge").exists());
    assert!(!at("applications/bridge.desktop").exists());
    assert_eq!(fs::read(at("bridge-gpui/drafts.sqlite")).unwrap(), b"mine");
    assert!(
        !script.status().unwrap().success(),
        "nothing left to remove"
    );
}

#[test]
fn a_restart_waits_until_the_running_bridge_has_ended() {
    let computer = Computer::installed();
    let mut waiting = computer.launcher();
    waiting.arg(AFTER_EXIT).args(AS_APP).stdin(Stdio::piped());
    let mut waiting = waiting.spawn().unwrap();
    thread::sleep(Duration::from_millis(500));
    assert!(waiting.try_wait().unwrap().is_none());
    assert!(!computer.log().exists());
    drop(waiting.stdin.take());
    assert!(waiting.wait().unwrap().success());
    assert_eq!(computer.started(0), "1.0.0");
}
