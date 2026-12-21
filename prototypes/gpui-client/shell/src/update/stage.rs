//! Staged download: bytes go to a private temporary file, the size is enforced while writing,
//! and the file only gets its final name after its length and SHA-256 match the signed manifest.
//! Any failure (or dropping an unfinished download) deletes the partial file.

use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use super::manifest::{VerifiedUpdate, is_safe_file_name};
use crate::fsutil;

#[derive(Debug)]
pub enum StageError {
    Io(io::Error),
    /// More bytes than the manifest declared.
    TooLarge,
    /// Fewer bytes than the manifest declared.
    Truncated {
        expected: u64,
        got: u64,
    },
    HashMismatch,
}

impl std::fmt::Display for StageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for StageError {}

impl From<io::Error> for StageError {
    fn from(e: io::Error) -> Self {
        StageError::Io(e)
    }
}

/// A downloaded artifact whose size and hash matched; lives at `path`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagedArtifact {
    pub version: String,
    pub path: PathBuf,
    pub sha256: [u8; 32],
    pub size: u64,
}

#[derive(Debug)]
pub struct Download {
    file: Option<File>,
    partial: PathBuf,
    target: PathBuf,
    hasher: Sha256,
    written: u64,
    expected_size: u64,
    expected_sha256: [u8; 32],
    version: String,
}

impl Download {
    /// Start staging `update` under `<staging_root>/<version>/<file_name>`.
    pub fn begin(staging_root: &Path, update: &VerifiedUpdate) -> Result<Download, StageError> {
        let version = update.version.to_string();
        // Version and file name were validated by the manifest checks; re-check here because this
        // is where they become path components.
        if !is_safe_file_name(&version) || !is_safe_file_name(&update.artifact.file_name) {
            return Err(StageError::Io(io::Error::new(
                io::ErrorKind::InvalidInput,
                "unsafe path component",
            )));
        }
        let dir = staging_root.join(&version);
        fs::create_dir_all(&dir)?;
        let target = dir.join(&update.artifact.file_name);
        let partial = fsutil::temp_sibling(&target, "partial")?;
        let file = fsutil::create_new_private(&partial)?;
        Ok(Download {
            file: Some(file),
            partial,
            target,
            hasher: Sha256::new(),
            written: 0,
            expected_size: update.artifact.size,
            expected_sha256: update.sha256,
            version,
        })
    }

    pub fn write(&mut self, chunk: &[u8]) -> Result<(), StageError> {
        let Some(file) = self.file.as_mut() else {
            return Err(StageError::Io(io::Error::other(
                "download already finished",
            )));
        };
        let next = self.written.saturating_add(chunk.len() as u64);
        if next > self.expected_size {
            self.abort();
            return Err(StageError::TooLarge);
        }
        if let Err(e) = file.write_all(chunk) {
            self.abort();
            return Err(e.into());
        }
        self.hasher.update(chunk);
        self.written = next;
        Ok(())
    }

    pub fn written(&self) -> u64 {
        self.written
    }

    /// Verify length and hash, then give the file its final name.
    pub fn finish(mut self) -> Result<StagedArtifact, StageError> {
        let result = self.finish_inner();
        if result.is_err() {
            self.abort();
        }
        result
    }

    fn finish_inner(&mut self) -> Result<StagedArtifact, StageError> {
        let file = self
            .file
            .take()
            .ok_or_else(|| StageError::Io(io::Error::other("download already finished")))?;
        if self.written != self.expected_size {
            return Err(StageError::Truncated {
                expected: self.expected_size,
                got: self.written,
            });
        }
        let digest: [u8; 32] = std::mem::take(&mut self.hasher).finalize().into();
        if digest != self.expected_sha256 {
            return Err(StageError::HashMismatch);
        }
        file.sync_all()?;
        drop(file);
        fs::rename(&self.partial, &self.target)?;
        fsutil::sync_parent(&self.target)?;
        Ok(StagedArtifact {
            version: self.version.clone(),
            path: self.target.clone(),
            sha256: digest,
            size: self.written,
        })
    }

    fn abort(&mut self) {
        self.file = None;
        let _ = fs::remove_file(&self.partial);
    }
}

impl Drop for Download {
    fn drop(&mut self) {
        if self.file.is_some() {
            self.abort();
        }
    }
}

/// Stage from any reader (the app passes its HTTP response body).
pub fn stage_from_reader<R: Read>(
    staging_root: &Path,
    update: &VerifiedUpdate,
    mut reader: R,
) -> Result<StagedArtifact, StageError> {
    let mut download = Download::begin(staging_root, update)?;
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        };
        download.write(&buf[..n])?;
    }
    download.finish()
}

/// Re-hash a file right before it is used (guards against changes after staging).
pub fn verify_file(path: &Path, size: u64, sha256: &[u8; 32]) -> Result<(), StageError> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > size {
            return Err(StageError::TooLarge);
        }
        hasher.update(&buf[..n]);
    }
    if total != size {
        return Err(StageError::Truncated {
            expected: size,
            got: total,
        });
    }
    let digest: [u8; 32] = hasher.finalize().into();
    if &digest != sha256 {
        return Err(StageError::HashMismatch);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::update::manifest::tests::{manifest, policy, signed, trust};
    use crate::update::manifest::{Decision, verify};

    pub(crate) fn update_for(body: &[u8]) -> VerifiedUpdate {
        let mut m = manifest("1.1.0");
        m.artifacts[0].size = body.len() as u64;
        m.artifacts[0].sha256 = Sha256::digest(body)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let (bytes, sig) = signed(&m);
        match verify(&bytes, &sig, &trust(), &policy("1.0.0")).unwrap() {
            Decision::Update { update, .. } => *update,
            other => panic!("{other:?}"),
        }
    }

    fn entries(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        v.sort();
        v
    }

    #[test]
    fn stages_a_matching_artifact() {
        let dir = tempfile::tempdir().unwrap();
        let body = b"real artifact bytes".repeat(10_000);
        let update = update_for(&body);
        let staged = stage_from_reader(dir.path(), &update, &body[..]).unwrap();
        assert_eq!(staged.path, dir.path().join("1.1.0").join("bridge-gpui"));
        assert_eq!(fs::read(&staged.path).unwrap(), body);
        assert_eq!(entries(&dir.path().join("1.1.0")), vec!["bridge-gpui"]);
        verify_file(&staged.path, staged.size, &staged.sha256).unwrap();
    }

    #[test]
    fn rejects_wrong_hash_and_leaves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let update = update_for(b"abc");
        let err = stage_from_reader(dir.path(), &update, &b"abd"[..]).unwrap_err();
        assert!(matches!(err, StageError::HashMismatch));
        assert!(entries(&dir.path().join("1.1.0")).is_empty());
    }

    #[test]
    fn rejects_oversized_and_truncated_bodies() {
        let dir = tempfile::tempdir().unwrap();
        let update = update_for(b"abc");
        assert!(matches!(
            stage_from_reader(dir.path(), &update, &b"abcd"[..]).unwrap_err(),
            StageError::TooLarge
        ));
        assert!(matches!(
            stage_from_reader(dir.path(), &update, &b"ab"[..]).unwrap_err(),
            StageError::Truncated {
                expected: 3,
                got: 2
            }
        ));
        assert!(entries(&dir.path().join("1.1.0")).is_empty());
    }

    #[test]
    fn dropping_an_unfinished_download_removes_the_partial_file() {
        let dir = tempfile::tempdir().unwrap();
        let update = update_for(b"abc");
        let mut d = Download::begin(dir.path(), &update).unwrap();
        d.write(b"a").unwrap();
        assert_eq!(entries(&dir.path().join("1.1.0")).len(), 1);
        drop(d);
        assert!(entries(&dir.path().join("1.1.0")).is_empty());
    }

    #[test]
    fn verify_file_detects_later_tampering() {
        let dir = tempfile::tempdir().unwrap();
        let update = update_for(b"abc");
        let staged = stage_from_reader(dir.path(), &update, &b"abc"[..]).unwrap();
        fs::write(&staged.path, b"abX").unwrap();
        assert!(matches!(
            verify_file(&staged.path, 3, &staged.sha256),
            Err(StageError::HashMismatch)
        ));
        fs::write(&staged.path, b"abcd").unwrap();
        assert!(matches!(
            verify_file(&staged.path, 3, &staged.sha256),
            Err(StageError::TooLarge)
        ));
    }
}
