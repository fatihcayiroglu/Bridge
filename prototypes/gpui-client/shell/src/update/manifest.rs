//! Signed update manifests: verification fails closed.
//!
//! A release publishes two files next to each other:
//!
//! * `manifest.json`: the exact bytes that were signed (schema below);
//! * `manifest.json.sig`: `{"algorithm":"ed25519","key_id":"…","signature":"<base64>"}`.
//!
//! The signature is Ed25519 (RFC 8032, strict verification) over
//! `CONTEXT || manifest bytes`. Nothing in the manifest is parsed before the signature has been
//! verified against a key in the [`TrustStore`]. Every check below returns an error; there is no
//! "unsigned" or "allow anyway" path, and an empty trust store rejects everything.
//!
//! Replay, freeze and downgrade protection:
//! * `version` must not be lower than the installed version ([`UpdateError::Downgrade`]);
//! * `version` and `published_at` must not be lower than the highest previously accepted
//!   manifest ([`Floor`], persisted by the caller), so an attacker cannot replay an older
//!   signed manifest;
//! * `expires_at` bounds how long a captured manifest can be replayed (at most
//!   [`MAX_VALIDITY_SECS`] after `published_at`).

use std::fmt;
use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::version::Version;

/// Domain separation: a signature over a manifest is never valid for any other message type.
pub const CONTEXT: &[u8] = b"bridge-desktop-update-manifest/v1\n";
pub const PRODUCT: &str = "bridge-desktop";
pub const SCHEMA: u32 = 1;
pub const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
pub const MAX_SIGNATURE_BYTES: u64 = 1024;
pub const MAX_ARTIFACT_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// A manifest is valid for at most 30 days after publication.
pub const MAX_VALIDITY_SECS: u64 = 30 * 24 * 60 * 60;
/// Tolerated clock skew for `published_at` in the future.
pub const MAX_CLOCK_SKEW_SECS: u64 = 10 * 60;

/// Production verifying keys, base64 of the 32-byte Ed25519 public key.
///
/// EMPTY ON PURPOSE: no production signing key exists yet. Generating it is an owner action
/// (docs/p7-p10-offline/GPUI-UPDATE-SIGNING.md). Until a key is added here, every update is
/// rejected with [`UpdateError::NoTrustedKeys`].
pub const PRODUCTION_PUBLIC_KEYS: &[&str] = &[];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpdateError {
    NoTrustedKeys,
    TooLarge(&'static str),
    MalformedSignatureFile(String),
    UnsupportedAlgorithm(String),
    UnknownKey(String),
    BadSignature,
    Malformed(String),
    UnsupportedSchema(u32),
    WrongProduct(String),
    WrongChannel {
        expected: String,
        found: String,
    },
    PrereleaseOnStable(String),
    NotYetValid,
    Expired,
    ValidityTooLong,
    /// Older than the installed version.
    Downgrade {
        installed: String,
        offered: String,
    },
    /// Older than a manifest this client already accepted (replay).
    Rollback {
        floor: String,
        offered: String,
    },
    StaleManifest,
    NoArtifactForTarget(String),
    InvalidArtifact(String),
}

impl fmt::Display for UpdateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for UpdateError {}

/// Short stable identifier of a verifying key: `ed25519:` + the first 8 bytes of SHA-256(key), hex.
pub fn key_id(key: &VerifyingKey) -> String {
    let digest = Sha256::digest(key.as_bytes());
    let hex: String = digest[..8].iter().map(|b| format!("{b:02x}")).collect();
    format!("ed25519:{hex}")
}

#[derive(Debug, Clone)]
pub struct TrustedKey {
    pub id: String,
    pub key: VerifyingKey,
}

#[derive(Debug, Clone, Default)]
pub struct TrustStore {
    keys: Vec<TrustedKey>,
}

impl TrustStore {
    /// The keys compiled into this build ([`PRODUCTION_PUBLIC_KEYS`]).
    pub fn production() -> Result<TrustStore, UpdateError> {
        TrustStore::from_base64(PRODUCTION_PUBLIC_KEYS)
    }

    pub fn from_base64(keys: &[&str]) -> Result<TrustStore, UpdateError> {
        let mut store = TrustStore::default();
        for text in keys {
            let bytes = B64
                .decode(text)
                .map_err(|_| UpdateError::Malformed("trusted key is not base64".into()))?;
            let bytes: [u8; 32] = bytes
                .try_into()
                .map_err(|_| UpdateError::Malformed("trusted key is not 32 bytes".into()))?;
            let key = VerifyingKey::from_bytes(&bytes)
                .map_err(|_| UpdateError::Malformed("trusted key is not a valid point".into()))?;
            if key.is_weak() {
                return Err(UpdateError::Malformed("trusted key is weak".into()));
            }
            store.add(key);
        }
        Ok(store)
    }

    pub fn add(&mut self, key: VerifyingKey) {
        let id = key_id(&key);
        if !self.keys.iter().any(|k| k.id == id) {
            self.keys.push(TrustedKey { id, key });
        }
    }

    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }

    fn find(&self, id: &str) -> Option<&VerifyingKey> {
        self.keys.iter().find(|k| k.id == id).map(|k| &k.key)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SignatureFile {
    pub algorithm: String,
    pub key_id: String,
    pub signature: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub schema: u32,
    pub product: String,
    pub channel: String,
    pub version: String,
    /// Unix seconds.
    pub published_at: u64,
    /// Unix seconds.
    pub expires_at: u64,
    pub artifacts: Vec<Artifact>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Artifact {
    /// `<os>-<arch>`, see [`current_target`].
    pub target: String,
    /// The single executable this release runs (`binary`), installed under `versions/<version>/`.
    pub kind: String,
    pub file_name: String,
    pub url: String,
    pub size: u64,
    /// Lowercase hex SHA-256 of the artifact.
    pub sha256: String,
}

/// The `target` this build looks for: `windows-x86_64`, `linux-aarch64`, `macos-aarch64`, …
pub fn current_target() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Channel {
    Stable,
    Beta,
}

impl Channel {
    pub fn as_str(self) -> &'static str {
        match self {
            Channel::Stable => "stable",
            Channel::Beta => "beta",
        }
    }
}

/// The highest manifest this client has accepted; persisted between runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Floor {
    pub version: String,
    pub published_at: u64,
}

impl Floor {
    /// Load the persisted floor. A missing file is `None`; a corrupt one is an error (the caller
    /// must not silently drop replay protection).
    pub fn load(path: &Path) -> std::io::Result<Option<Floor>> {
        match crate::fsutil::read_limited(path, 4096) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        let bytes = serde_json::to_vec(self).map_err(std::io::Error::other)?;
        crate::fsutil::write_atomic(path, &bytes)
    }
}

#[derive(Debug, Clone)]
pub struct Policy {
    pub channel: Channel,
    pub installed: Version,
    pub target: String,
    pub now_unix: u64,
    pub floor: Option<Floor>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedUpdate {
    pub version: Version,
    pub published_at: u64,
    pub artifact: Artifact,
    pub sha256: [u8; 32],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// The manifest is valid and offers the installed version.
    UpToDate { floor: Floor },
    /// A newer version, verified. Persist `floor` once it is accepted.
    Update {
        update: Box<VerifiedUpdate>,
        floor: Floor,
    },
}

fn malformed(what: impl Into<String>) -> UpdateError {
    UpdateError::Malformed(what.into())
}

fn invalid_artifact(what: impl Into<String>) -> UpdateError {
    UpdateError::InvalidArtifact(what.into())
}

/// Verify the signature, then the manifest against `policy`.
pub fn verify(
    manifest_bytes: &[u8],
    signature_bytes: &[u8],
    trust: &TrustStore,
    policy: &Policy,
) -> Result<Decision, UpdateError> {
    if trust.is_empty() {
        return Err(UpdateError::NoTrustedKeys);
    }
    if manifest_bytes.len() as u64 > MAX_MANIFEST_BYTES {
        return Err(UpdateError::TooLarge("manifest"));
    }
    if signature_bytes.len() as u64 > MAX_SIGNATURE_BYTES {
        return Err(UpdateError::TooLarge("signature"));
    }
    let sig: SignatureFile = serde_json::from_slice(signature_bytes)
        .map_err(|e| UpdateError::MalformedSignatureFile(e.to_string()))?;
    if sig.algorithm != "ed25519" {
        return Err(UpdateError::UnsupportedAlgorithm(sig.algorithm));
    }
    let key = trust
        .find(&sig.key_id)
        .ok_or_else(|| UpdateError::UnknownKey(sig.key_id.clone()))?;
    let raw = B64
        .decode(&sig.signature)
        .map_err(|_| UpdateError::MalformedSignatureFile("signature is not base64".into()))?;
    let raw: [u8; 64] = raw
        .try_into()
        .map_err(|_| UpdateError::MalformedSignatureFile("signature is not 64 bytes".into()))?;
    let signature = Signature::from_bytes(&raw);
    let mut message = Vec::with_capacity(CONTEXT.len() + manifest_bytes.len());
    message.extend_from_slice(CONTEXT);
    message.extend_from_slice(manifest_bytes);
    key.verify_strict(&message, &signature)
        .map_err(|_| UpdateError::BadSignature)?;

    // Authentic from here on; still validate everything.
    let manifest: Manifest =
        serde_json::from_slice(manifest_bytes).map_err(|e| malformed(e.to_string()))?;
    check_manifest(&manifest, policy)
}

fn check_manifest(manifest: &Manifest, policy: &Policy) -> Result<Decision, UpdateError> {
    if manifest.schema != SCHEMA {
        return Err(UpdateError::UnsupportedSchema(manifest.schema));
    }
    if manifest.product != PRODUCT {
        return Err(UpdateError::WrongProduct(manifest.product.clone()));
    }
    if manifest.channel != policy.channel.as_str() {
        return Err(UpdateError::WrongChannel {
            expected: policy.channel.as_str().into(),
            found: manifest.channel.clone(),
        });
    }
    let version = Version::parse(&manifest.version).map_err(|e| malformed(e.to_string()))?;
    if version.is_prerelease() && policy.channel == Channel::Stable {
        return Err(UpdateError::PrereleaseOnStable(manifest.version.clone()));
    }
    if manifest.published_at > policy.now_unix.saturating_add(MAX_CLOCK_SKEW_SECS) {
        return Err(UpdateError::NotYetValid);
    }
    if manifest.expires_at <= manifest.published_at
        || manifest.expires_at - manifest.published_at > MAX_VALIDITY_SECS
    {
        return Err(UpdateError::ValidityTooLong);
    }
    if policy.now_unix >= manifest.expires_at {
        return Err(UpdateError::Expired);
    }
    if let Some(floor) = &policy.floor {
        let floor_version =
            Version::parse(&floor.version).map_err(|e| malformed(format!("floor: {e}")))?;
        if version < floor_version {
            return Err(UpdateError::Rollback {
                floor: floor.version.clone(),
                offered: manifest.version.clone(),
            });
        }
        if manifest.published_at < floor.published_at {
            return Err(UpdateError::StaleManifest);
        }
    }
    if version < policy.installed {
        return Err(UpdateError::Downgrade {
            installed: policy.installed.to_string(),
            offered: manifest.version.clone(),
        });
    }

    let mut matching = manifest
        .artifacts
        .iter()
        .filter(|a| a.target == policy.target);
    let artifact = matching
        .next()
        .ok_or_else(|| UpdateError::NoArtifactForTarget(policy.target.clone()))?;
    if matching.next().is_some() {
        return Err(malformed(format!("two artifacts for {}", policy.target)));
    }
    let sha256 = check_artifact(artifact)?;

    let floor = Floor {
        version: manifest.version.clone(),
        published_at: manifest.published_at,
    };
    if version == policy.installed {
        return Ok(Decision::UpToDate { floor });
    }
    Ok(Decision::Update {
        update: Box::new(VerifiedUpdate {
            version,
            published_at: manifest.published_at,
            artifact: artifact.clone(),
            sha256,
        }),
        floor,
    })
}

/// A file name that is safe as one path component on every OS.
pub fn is_safe_file_name(name: &str) -> bool {
    (1..=128).contains(&name.len())
        && !name.starts_with('.')
        && !name.ends_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn check_artifact(artifact: &Artifact) -> Result<[u8; 32], UpdateError> {
    if artifact.kind != "binary" {
        return Err(invalid_artifact(format!(
            "unsupported kind {:?}",
            artifact.kind
        )));
    }
    if !is_safe_file_name(&artifact.file_name) {
        return Err(invalid_artifact("unsafe file name"));
    }
    check_https_url(&artifact.url)?;
    if artifact.size == 0 || artifact.size > MAX_ARTIFACT_BYTES {
        return Err(invalid_artifact("size out of range"));
    }
    parse_sha256(&artifact.sha256).ok_or_else(|| invalid_artifact("sha256 is not 64 lowercase hex"))
}

pub fn parse_sha256(hex: &str) -> Option<[u8; 32]> {
    if hex.len() != 64
        || !hex
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).ok()?;
    }
    Some(out)
}

fn check_https_url(url: &str) -> Result<(), UpdateError> {
    let rest = url
        .strip_prefix("https://")
        .ok_or_else(|| invalid_artifact("url is not https"))?;
    if url.len() > 2048 || url.bytes().any(|b| b <= b' ' || b == 0x7f || b == b'\\') {
        return Err(invalid_artifact("url contains forbidden characters"));
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err(invalid_artifact("url has no host or carries credentials"));
    }
    Ok(())
}

/// Sign `manifest_bytes` (release tooling and tests). Refuses a manifest that does not parse.
pub fn sign(manifest_bytes: &[u8], key: &SigningKey) -> Result<SignatureFile, UpdateError> {
    let _: Manifest =
        serde_json::from_slice(manifest_bytes).map_err(|e| malformed(e.to_string()))?;
    let mut message = Vec::with_capacity(CONTEXT.len() + manifest_bytes.len());
    message.extend_from_slice(CONTEXT);
    message.extend_from_slice(manifest_bytes);
    let signature = key.sign(&message);
    Ok(SignatureFile {
        algorithm: "ed25519".into(),
        key_id: key_id(&key.verifying_key()),
        signature: B64.encode(signature.to_bytes()),
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// TEST KEY ONLY. Derived from a public constant; never trusted by production builds
    /// ([`PRODUCTION_PUBLIC_KEYS`] is separate and does not contain it).
    pub(crate) fn test_key(n: u8) -> SigningKey {
        let seed =
            Sha256::digest([b"bridge-shell TEST ONLY update key ".as_slice(), &[n]].concat());
        SigningKey::from_bytes(&seed.into())
    }

    pub(crate) const NOW: u64 = 1_765_000_000;

    pub(crate) fn manifest(version: &str) -> Manifest {
        Manifest {
            schema: 1,
            product: PRODUCT.into(),
            channel: "stable".into(),
            version: version.into(),
            published_at: NOW - 60,
            expires_at: NOW + 7 * 86_400,
            artifacts: vec![Artifact {
                target: "linux-x86_64".into(),
                kind: "binary".into(),
                file_name: "bridge-gpui".into(),
                url: "https://updates.bridge.example/stable/1/bridge-gpui".into(),
                size: 3,
                sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad".into(),
            }],
        }
    }

    pub(crate) fn policy(installed: &str) -> Policy {
        Policy {
            channel: Channel::Stable,
            installed: Version::parse(installed).unwrap(),
            target: "linux-x86_64".into(),
            now_unix: NOW,
            floor: None,
        }
    }

    pub(crate) fn trust() -> TrustStore {
        let mut t = TrustStore::default();
        t.add(test_key(1).verifying_key());
        t
    }

    pub(crate) fn signed(m: &Manifest) -> (Vec<u8>, Vec<u8>) {
        let bytes = serde_json::to_vec(m).unwrap();
        let sig = serde_json::to_vec(&sign(&bytes, &test_key(1)).unwrap()).unwrap();
        (bytes, sig)
    }

    fn check(m: &Manifest, p: &Policy) -> Result<Decision, UpdateError> {
        let (bytes, sig) = signed(m);
        verify(&bytes, &sig, &trust(), p)
    }

    #[test]
    fn accepts_a_newer_signed_release() {
        let d = check(&manifest("1.1.0"), &policy("1.0.0")).unwrap();
        let Decision::Update { update, floor } = d else {
            panic!("{d:?}")
        };
        assert_eq!(update.version.to_string(), "1.1.0");
        assert_eq!(update.artifact.file_name, "bridge-gpui");
        assert_eq!(update.sha256[0], 0xba);
        assert_eq!(
            floor,
            Floor {
                version: "1.1.0".into(),
                published_at: NOW - 60
            }
        );
    }

    #[test]
    fn same_version_is_up_to_date() {
        assert!(matches!(
            check(&manifest("1.0.0"), &policy("1.0.0")),
            Ok(Decision::UpToDate { .. })
        ));
    }

    #[test]
    fn production_trust_store_is_empty_and_rejects_everything() {
        let store = TrustStore::production().unwrap();
        assert!(store.is_empty());
        let (bytes, sig) = signed(&manifest("9.9.9"));
        assert_eq!(
            verify(&bytes, &sig, &store, &policy("1.0.0")),
            Err(UpdateError::NoTrustedKeys)
        );
    }

    #[test]
    fn rejects_unknown_keys_and_bad_signatures() {
        let m = manifest("1.1.0");
        let bytes = serde_json::to_vec(&m).unwrap();
        // Signed by a key that is not trusted.
        let other = serde_json::to_vec(&sign(&bytes, &test_key(2)).unwrap()).unwrap();
        assert!(matches!(
            verify(&bytes, &other, &trust(), &policy("1.0.0")),
            Err(UpdateError::UnknownKey(_))
        ));
        // Trusted key id, signature from another key.
        let mut forged = sign(&bytes, &test_key(2)).unwrap();
        forged.key_id = key_id(&test_key(1).verifying_key());
        let forged = serde_json::to_vec(&forged).unwrap();
        assert_eq!(
            verify(&bytes, &forged, &trust(), &policy("1.0.0")),
            Err(UpdateError::BadSignature)
        );
        // One flipped byte in the signed manifest.
        let (mut tampered, sig) = signed(&m);
        let pos = tampered.iter().position(|&b| b == b'1').unwrap();
        tampered[pos] = b'9';
        assert_eq!(
            verify(&tampered, &sig, &trust(), &policy("1.0.0")),
            Err(UpdateError::BadSignature)
        );
        // A signature without the domain-separation context.
        let bare = test_key(1).sign(&bytes);
        let bare = SignatureFile {
            algorithm: "ed25519".into(),
            key_id: key_id(&test_key(1).verifying_key()),
            signature: B64.encode(bare.to_bytes()),
        };
        let bare = serde_json::to_vec(&bare).unwrap();
        assert_eq!(
            verify(&bytes, &bare, &trust(), &policy("1.0.0")),
            Err(UpdateError::BadSignature)
        );
    }

    #[test]
    fn rejects_malformed_signature_files() {
        let (bytes, _) = signed(&manifest("1.1.0"));
        let id = key_id(&test_key(1).verifying_key());
        for sig in [
            String::new(),
            "{}".to_string(),
            format!(r#"{{"algorithm":"rsa","key_id":"{id}","signature":""}}"#),
            format!(r#"{{"algorithm":"ed25519","key_id":"{id}","signature":"!!"}}"#),
            format!(r#"{{"algorithm":"ed25519","key_id":"{id}","signature":"AAAA"}}"#),
            format!(r#"{{"algorithm":"ed25519","key_id":"{id}","signature":"","extra":1}}"#),
        ] {
            let r = verify(&bytes, sig.as_bytes(), &trust(), &policy("1.0.0"));
            assert!(
                matches!(
                    r,
                    Err(UpdateError::MalformedSignatureFile(_)
                        | UpdateError::UnsupportedAlgorithm(_))
                ),
                "{sig}: {r:?}"
            );
        }
        let huge = vec![b' '; MAX_SIGNATURE_BYTES as usize + 1];
        assert_eq!(
            verify(&bytes, &huge, &trust(), &policy("1.0.0")),
            Err(UpdateError::TooLarge("signature"))
        );
        let huge = vec![b' '; MAX_MANIFEST_BYTES as usize + 1];
        assert_eq!(
            verify(&huge, b"{}", &trust(), &policy("1.0.0")),
            Err(UpdateError::TooLarge("manifest"))
        );
    }

    #[test]
    fn downgrade_and_replay_protection() {
        assert!(matches!(
            check(&manifest("0.9.0"), &policy("1.0.0")),
            Err(UpdateError::Downgrade { .. })
        ));
        let mut p = policy("1.0.0");
        p.floor = Some(Floor {
            version: "1.2.0".into(),
            published_at: NOW - 30,
        });
        assert!(matches!(
            check(&manifest("1.1.0"), &p),
            Err(UpdateError::Rollback { .. })
        ));
        // Same version as the floor but an older publication: a replayed manifest.
        assert_eq!(
            check(&manifest("1.2.0"), &p),
            Err(UpdateError::StaleManifest)
        );
        let mut m = manifest("1.2.0");
        m.published_at = NOW - 30;
        assert!(matches!(check(&m, &p), Ok(Decision::Update { .. })));
    }

    #[test]
    fn time_window() {
        let mut m = manifest("1.1.0");
        m.expires_at = NOW;
        assert_eq!(check(&m, &policy("1.0.0")), Err(UpdateError::Expired));
        let mut m = manifest("1.1.0");
        m.published_at = NOW + MAX_CLOCK_SKEW_SECS + 1;
        m.expires_at = m.published_at + 10;
        assert_eq!(check(&m, &policy("1.0.0")), Err(UpdateError::NotYetValid));
        let mut m = manifest("1.1.0");
        m.expires_at = m.published_at + MAX_VALIDITY_SECS + 1;
        assert_eq!(
            check(&m, &policy("1.0.0")),
            Err(UpdateError::ValidityTooLong)
        );
        let mut m = manifest("1.1.0");
        m.expires_at = m.published_at;
        assert_eq!(
            check(&m, &policy("1.0.0")),
            Err(UpdateError::ValidityTooLong)
        );
    }

    #[test]
    fn product_channel_schema() {
        let mut m = manifest("1.1.0");
        m.product = "other".into();
        assert!(matches!(
            check(&m, &policy("1.0.0")),
            Err(UpdateError::WrongProduct(_))
        ));
        let mut m = manifest("1.1.0");
        m.channel = "beta".into();
        assert!(matches!(
            check(&m, &policy("1.0.0")),
            Err(UpdateError::WrongChannel { .. })
        ));
        let mut m = manifest("1.1.0");
        m.schema = 2;
        assert_eq!(
            check(&m, &policy("1.0.0")),
            Err(UpdateError::UnsupportedSchema(2))
        );
        assert!(matches!(
            check(&manifest("1.1.0-rc.1"), &policy("1.0.0")),
            Err(UpdateError::PrereleaseOnStable(_))
        ));
        let mut m = manifest("1.1.0-rc.1");
        m.channel = "beta".into();
        let mut p = policy("1.0.0");
        p.channel = Channel::Beta;
        assert!(matches!(check(&m, &p), Ok(Decision::Update { .. })));
        // Unknown fields are refused even when signed.
        let (mut bytes, _) = signed(&manifest("1.1.0"));
        bytes.pop();
        bytes.extend_from_slice(br#","allow_unsigned":true}"#);
        let sig = serde_json::to_vec(&sign_unchecked(&bytes)).unwrap();
        assert!(matches!(
            verify(&bytes, &sig, &trust(), &policy("1.0.0")),
            Err(UpdateError::Malformed(_))
        ));
    }

    fn sign_unchecked(bytes: &[u8]) -> SignatureFile {
        let mut message = CONTEXT.to_vec();
        message.extend_from_slice(bytes);
        SignatureFile {
            algorithm: "ed25519".into(),
            key_id: key_id(&test_key(1).verifying_key()),
            signature: B64.encode(test_key(1).sign(&message).to_bytes()),
        }
    }

    #[test]
    fn artifact_checks() {
        type Mutation = Box<dyn Fn(&mut Artifact)>;
        let cases: Vec<(&str, Mutation)> = vec![
            ("http", Box::new(|a| a.url = "http://x/y".into())),
            ("creds", Box::new(|a| a.url = "https://user:pw@x/y".into())),
            ("space", Box::new(|a| a.url = "https://x/a b".into())),
            ("nohost", Box::new(|a| a.url = "https:///y".into())),
            ("size0", Box::new(|a| a.size = 0)),
            ("huge", Box::new(|a| a.size = MAX_ARTIFACT_BYTES + 1)),
            ("upper", Box::new(|a| a.sha256 = a.sha256.to_uppercase())),
            ("short", Box::new(|a| a.sha256.truncate(63))),
            ("dots", Box::new(|a| a.file_name = "..".into())),
            ("slash", Box::new(|a| a.file_name = "a/b".into())),
            ("backslash", Box::new(|a| a.file_name = r"a\b".into())),
            ("kind", Box::new(|a| a.kind = "script".into())),
        ];
        for (name, mutate) in cases {
            let mut m = manifest("1.1.0");
            mutate(&mut m.artifacts[0]);
            assert!(
                matches!(
                    check(&m, &policy("1.0.0")),
                    Err(UpdateError::InvalidArtifact(_))
                ),
                "{name}"
            );
        }
        let mut m = manifest("1.1.0");
        m.artifacts[0].target = "windows-x86_64".into();
        assert!(matches!(
            check(&m, &policy("1.0.0")),
            Err(UpdateError::NoArtifactForTarget(_))
        ));
        let mut m = manifest("1.1.0");
        m.artifacts.push(m.artifacts[0].clone());
        assert!(matches!(
            check(&m, &policy("1.0.0")),
            Err(UpdateError::Malformed(_))
        ));
    }

    #[test]
    fn trust_store_parsing() {
        use base64::Engine as _;
        let good = B64.encode(test_key(1).verifying_key().as_bytes());
        assert!(!TrustStore::from_base64(&[&good]).unwrap().is_empty());
        assert!(TrustStore::from_base64(&["not base64!"]).is_err());
        assert!(TrustStore::from_base64(&[&B64.encode([1u8; 31])]).is_err());
        // The identity point is a weak key.
        let mut identity = [0u8; 32];
        identity[0] = 1;
        assert!(TrustStore::from_base64(&[&B64.encode(identity)]).is_err());
    }

    #[test]
    fn floor_persistence_fails_closed_on_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("update-floor.json");
        assert_eq!(Floor::load(&path).unwrap(), None);
        let floor = Floor {
            version: "1.2.3".into(),
            published_at: 5,
        };
        floor.save(&path).unwrap();
        assert_eq!(Floor::load(&path).unwrap(), Some(floor));
        std::fs::write(&path, b"{not json").unwrap();
        assert!(Floor::load(&path).is_err());
    }

    #[test]
    fn current_target_names_os_and_arch() {
        let t = current_target();
        assert!(t.starts_with(std::env::consts::OS));
        assert!(t.ends_with(std::env::consts::ARCH));
    }
}
