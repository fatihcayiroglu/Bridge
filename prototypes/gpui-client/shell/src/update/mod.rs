//! Automatic updates: signed manifest → staged, hash-checked download → atomic switch-over with
//! automatic rollback. Every step fails closed. Procedure and key management:
//! `docs/p7-p10-offline/GPUI-UPDATE-SIGNING.md`.
//!
//! Policy carried over from `electron/updatePolicy.ts`: development builds (not running from an
//! install layout) never update, and a build without trusted keys never updates. Unlike Electron
//! there is no "unsigned channel" at all.

pub mod check;
pub mod layout;
pub mod manifest;
pub mod stage;
pub mod version;

use std::path::Path;
use std::time::Duration;

pub use check::{CheckError, Checked, Checker, Feed};
pub use layout::{InstallRoot, LaunchChoice};
pub use manifest::{Channel, Decision, Floor, Policy, TrustStore, UpdateError, VerifiedUpdate};
pub use stage::{StageError, StagedArtifact};
pub use version::Version;

/// Electron's cadence: every 30 minutes, never more often than every 5 minutes.
pub const DEFAULT_CHECK_INTERVAL: Duration = Duration::from_secs(30 * 60);
pub const MIN_CHECK_INTERVAL: Duration = Duration::from_secs(5 * 60);

pub fn check_interval(requested: Option<Duration>) -> Duration {
    requested
        .unwrap_or(DEFAULT_CHECK_INTERVAL)
        .max(MIN_CHECK_INTERVAL)
}

/// Why updates are off for this process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Disabled {
    /// Not running from an install layout (cargo run, a copied binary).
    Development,
    /// No trusted key compiled in (the owner has not provisioned the production key yet).
    NoTrustedKeys,
}

/// Decide whether this process may update; `Ok` carries the install root and running version.
pub fn update_mode(exe: &Path, trust: &TrustStore) -> Result<(InstallRoot, String), Disabled> {
    let (root, version) = InstallRoot::of_running_exe(exe).ok_or(Disabled::Development)?;
    if trust.is_empty() {
        return Err(Disabled::NoTrustedKeys);
    }
    Ok((root, version))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interval_is_clamped_like_electron() {
        assert_eq!(check_interval(None), DEFAULT_CHECK_INTERVAL);
        assert_eq!(
            check_interval(Some(Duration::from_secs(1))),
            MIN_CHECK_INTERVAL
        );
        assert_eq!(
            check_interval(Some(Duration::from_secs(3600))),
            Duration::from_secs(3600)
        );
    }

    #[test]
    fn production_builds_without_a_key_and_dev_builds_do_not_update() {
        let trust = TrustStore::production().unwrap();
        assert_eq!(
            update_mode(Path::new("/x/target/debug/bridge-gpui"), &trust).unwrap_err(),
            Disabled::Development
        );
        let dir = tempfile::tempdir().unwrap();
        let v = dir.path().join("versions/1.0.0");
        std::fs::create_dir_all(&v).unwrap();
        std::fs::write(v.join("bridge-gpui"), b"x").unwrap();
        InstallRoot::new(dir.path())
            .initialize("1.0.0", "bridge-gpui")
            .unwrap();
        assert_eq!(
            update_mode(&v.join("bridge-gpui"), &trust).unwrap_err(),
            Disabled::NoTrustedKeys
        );
        let test_trust = manifest::tests::trust();
        assert_eq!(
            update_mode(&v.join("bridge-gpui"), &test_trust).unwrap().1,
            "1.0.0"
        );
    }
}
