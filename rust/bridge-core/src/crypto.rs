//! Port of `local-first/crypto.ts`: the v1 AES-256-GCM envelope.
//!
//! Security boundary (unchanged from JS):
//! - AES-256-GCM, a fresh random 96-bit IV per write, 128-bit tag;
//! - AAD is `bridge-local-first:v1:<scope>`, so a ciphertext moved to another
//!   account or record fails authentication;
//! - key bytes never leave [`LocalKey`] through this API (no getter, no
//!   `Debug` output, zeroized on drop).
//!
//! Wire format (identical bytes to Web Crypto output):
//! `{"v":1,"alg":"AES-GCM","iv":<base64 12 bytes>,"ct":<base64 ciphertext||tag>}`.

use aes_gcm::aead::{Aead, KeyInit, OsRng, Payload};
use aes_gcm::{AeadCore, Aes256Gcm, Key, Nonce};
use base64::Engine;
use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fmt;

use crate::error::{Error, ErrorKind, Result};

pub const LOCAL_FIRST_CRYPTO_VERSION: u8 = 1;
pub const LOCAL_FIRST_ALGORITHM: &str = "AES-GCM";
pub const LOCAL_FIRST_MAX_CIPHERTEXT_BYTES: usize = 4 * 1024 * 1024;
pub const IV_BYTES: usize = 12;
pub const KEY_BYTES: usize = 32;
const MAX_AAD_BYTES: usize = 1024;

/// `atob` is "forgiving": it accepts non-zero trailing bits.
const BASE64: GeneralPurpose = GeneralPurpose::new(
    &base64::alphabet::STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_allow_trailing_bits(true)
        .with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

/// The persisted envelope. Field order matches the JS object literal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalFirstEnvelope {
    pub v: u8,
    pub alg: String,
    pub iv: String,
    pub ct: String,
}

impl LocalFirstEnvelope {
    /// `validateEnvelope` on an untrusted JSON value.
    pub fn from_value(value: &Value) -> Result<Self> {
        let invalid = || Error::invalid("Invalid local-first envelope");
        let object = value.as_object().ok_or_else(invalid)?;
        let version_ok = object.get("v").and_then(Value::as_f64) == Some(1.0);
        let alg_ok = object.get("alg").and_then(Value::as_str) == Some(LOCAL_FIRST_ALGORITHM);
        match (version_ok, alg_ok, object.get("iv"), object.get("ct")) {
            (true, true, Some(Value::String(iv)), Some(Value::String(ct))) => Ok(Self {
                v: LOCAL_FIRST_CRYPTO_VERSION,
                alg: LOCAL_FIRST_ALGORITHM.into(),
                iv: iv.clone(),
                ct: ct.clone(),
            }),
            _ => Err(invalid()),
        }
    }

    fn validate(&self) -> Result<()> {
        if self.v != LOCAL_FIRST_CRYPTO_VERSION || self.alg != LOCAL_FIRST_ALGORITHM {
            return Err(Error::invalid("Invalid local-first envelope"));
        }
        Ok(())
    }
}

/// An account key. Equivalent of a non-extractable `CryptoKey`: there is no
/// API that returns the key bytes.
pub struct LocalKey {
    cipher: Aes256Gcm,
}

impl fmt::Debug for LocalKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LocalKey(<redacted>)")
    }
}

impl LocalKey {
    /// `generateLocalFirstKey`: a random AES-256 key from the OS RNG.
    pub fn generate() -> Self {
        let key = Aes256Gcm::generate_key(OsRng);
        Self {
            cipher: Aes256Gcm::new(&key),
        }
    }

    /// Wrap key material held by a platform keystore (DPAPI, Keychain,
    /// libsecret). The caller's buffer is not retained; zeroize it after use.
    pub fn from_bytes(bytes: &[u8; KEY_BYTES]) -> Self {
        // Borrowed, not copied: the only copy is the expanded cipher state.
        Self {
            cipher: Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(bytes)),
        }
    }
}

#[cfg(test)]
pub(crate) mod test_iv {
    //! Deterministic IVs for interop vectors. Compiled only in tests.
    use std::cell::Cell;

    thread_local! {
        static COUNTER: Cell<Option<u64>> = const { Cell::new(None) };
    }

    pub fn start(first: u64) {
        COUNTER.with(|c| c.set(Some(first)));
    }

    pub fn stop() {
        COUNTER.with(|c| c.set(None));
    }

    pub fn next() -> Option<[u8; super::IV_BYTES]> {
        COUNTER.with(|c| {
            let value = c.get()?;
            c.set(Some(value + 1));
            let mut iv = [0u8; super::IV_BYTES];
            iv[4..].copy_from_slice(&value.to_be_bytes());
            Some(iv)
        })
    }
}

fn fresh_iv() -> [u8; IV_BYTES] {
    #[cfg(test)]
    if let Some(iv) = test_iv::next() {
        return iv;
    }
    Aes256Gcm::generate_nonce(&mut OsRng).into()
}

fn encode_aad(scope: &str) -> Result<Vec<u8>> {
    if scope.is_empty() {
        return Err(Error::invalid("Local-first scope is required"));
    }
    let aad = format!("bridge-local-first:v{LOCAL_FIRST_CRYPTO_VERSION}:{scope}").into_bytes();
    if aad.len() > MAX_AAD_BYTES {
        return Err(Error::invalid("Local-first scope is too large"));
    }
    Ok(aad)
}

/// `decodeBase64`: strict shape check, then forgiving decode, then size cap.
pub fn decode_base64(value: &str, max_bytes: usize) -> Result<Vec<u8>> {
    let invalid = || Error::invalid("Invalid local-first base64");
    if value.is_empty() || !value.len().is_multiple_of(4) {
        return Err(invalid());
    }
    let body = value.trim_end_matches('=');
    let padding = value.len() - body.len();
    let alphabet_ok = body
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/');
    if body.is_empty() || padding > 2 || !alphabet_ok {
        return Err(invalid());
    }
    let bytes = BASE64.decode(value).map_err(|_| invalid())?;
    if bytes.len() > max_bytes {
        return Err(Error::invalid("Local-first ciphertext is too large"));
    }
    Ok(bytes)
}

pub fn encode_base64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn encrypt_with_iv(
    key: &LocalKey,
    plaintext: &[u8],
    scope: &str,
    iv: [u8; IV_BYTES],
) -> Result<LocalFirstEnvelope> {
    let aad = encode_aad(scope)?;
    let ciphertext = key
        .cipher
        .encrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| Error::new(ErrorKind::Invalid, "Local-first encryption failed"))?;
    Ok(LocalFirstEnvelope {
        v: LOCAL_FIRST_CRYPTO_VERSION,
        alg: LOCAL_FIRST_ALGORITHM.into(),
        iv: encode_base64(&iv),
        ct: encode_base64(&ciphertext),
    })
}

/// `encryptLocalBytes`.
pub fn encrypt_local_bytes(
    key: &LocalKey,
    plaintext: &[u8],
    scope: &str,
) -> Result<LocalFirstEnvelope> {
    if plaintext.len() > LOCAL_FIRST_MAX_CIPHERTEXT_BYTES {
        return Err(Error::invalid("Local-first plaintext is too large"));
    }
    encrypt_with_iv(key, plaintext, scope, fresh_iv())
}

/// `decryptLocalBytes`: wrong key, wrong scope or tampering is an error, never garbage.
pub fn decrypt_local_bytes(
    key: &LocalKey,
    envelope: &LocalFirstEnvelope,
    scope: &str,
) -> Result<Vec<u8>> {
    envelope.validate()?;
    let iv = decode_base64(&envelope.iv, IV_BYTES)?;
    if iv.len() != IV_BYTES {
        return Err(Error::invalid("Invalid local-first IV"));
    }
    let ciphertext = decode_base64(&envelope.ct, LOCAL_FIRST_MAX_CIPHERTEXT_BYTES)?;
    let aad = encode_aad(scope)?;
    key.cipher
        .decrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: &ciphertext,
                aad: &aad,
            },
        )
        .map_err(|_| Error::new(ErrorKind::Decrypt, "Local-first decryption failed"))
}

/// `encryptLocalJson`: `JSON.stringify` then encrypt.
pub fn encrypt_local_json(
    key: &LocalKey,
    value: &Value,
    scope: &str,
) -> Result<LocalFirstEnvelope> {
    encrypt_local_bytes(key, &to_json_bytes(value), scope)
}

/// `decryptLocalJson`.
pub fn decrypt_local_json(
    key: &LocalKey,
    envelope: &LocalFirstEnvelope,
    scope: &str,
) -> Result<Value> {
    from_json_bytes(&decrypt_local_bytes(key, envelope, scope)?)
}

/// serde_json formatter that writes non-integral numbers like `JSON.stringify`
/// (`1e+21`, `1e-7`), so re-encrypting a value decrypted from JS produces the
/// same plaintext bytes.
struct JsFormatter;

impl serde_json::ser::Formatter for JsFormatter {
    fn write_f64<W: ?Sized + std::io::Write>(
        &mut self,
        writer: &mut W,
        value: f64,
    ) -> std::io::Result<()> {
        writer.write_all(crate::jscompat::js_number_to_string(value).as_bytes())
    }
}

/// `JSON.stringify` of a JSON value (same bytes for values produced by `JSON.parse`).
pub fn to_json_bytes(value: &Value) -> Vec<u8> {
    let mut out = Vec::new();
    let mut serializer = serde_json::Serializer::with_formatter(&mut out, JsFormatter);
    // Serialising a `Value` into a Vec cannot fail.
    let _ = value.serialize(&mut serializer);
    out
}

/// `JSON.parse` of decrypted bytes. Lone surrogate escapes (which
/// `JSON.stringify` can emit) are read as U+FFFD instead of failing.
pub fn from_json_bytes(bytes: &[u8]) -> Result<Value> {
    let fixed = crate::jscompat::replace_lone_surrogate_escapes(bytes);
    serde_json::from_slice(fixed.as_deref().unwrap_or(bytes))
        .map_err(|_| Error::invalid("Local-first plaintext is not JSON"))
}

/// HMAC-SHA256 (RFC 2104) of the concatenation of `parts`, built on the
/// crate's existing SHA-256 so shells that vendor this crate need no new
/// dependency. Verified against the RFC 4231 test vectors.
pub fn hmac_sha256(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut block = zeroize::Zeroizing::new([0u8; BLOCK]);
    if key.len() > BLOCK {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut pad = zeroize::Zeroizing::new([0u8; BLOCK]);
    for (p, k) in pad.iter_mut().zip(block.iter()) {
        *p = k ^ 0x36;
    }
    let mut inner = Sha256::new();
    inner.update(&pad[..]);
    for part in parts {
        inner.update(part);
    }
    let inner = inner.finalize();
    for (p, k) in pad.iter_mut().zip(block.iter()) {
        *p = k ^ 0x5c;
    }
    let mut outer = Sha256::new();
    outer.update(&pad[..]);
    outer.update(inner);
    outer.finalize().into()
}

/// Equality whose running time does not depend on where `a` and `b`
/// differ (only on their lengths), for MAC tags and tokens.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |diff, (x, y)| diff | (x ^ y)) == 0
}

/// `localDigestHex`: SHA-256 hex of a UTF-8 string.
pub fn local_digest_hex(value: &str) -> String {
    Sha256::digest(value.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn round_trip_and_scope_binding() {
        let key = LocalKey::generate();
        let envelope = encrypt_local_json(&key, &json!({"a": [1, "ü"]}), "user:u:draft:x").unwrap();
        assert_eq!(
            decrypt_local_json(&key, &envelope, "user:u:draft:x").unwrap(),
            json!({"a": [1, "ü"]})
        );
        let moved = decrypt_local_json(&key, &envelope, "user:v:draft:x").unwrap_err();
        assert_eq!(moved.kind(), ErrorKind::Decrypt);
        let other = LocalKey::generate();
        assert_eq!(
            decrypt_local_bytes(&other, &envelope, "user:u:draft:x")
                .unwrap_err()
                .kind(),
            ErrorKind::Decrypt
        );
        let second = encrypt_local_json(&key, &json!(1), "s").unwrap();
        let third = encrypt_local_json(&key, &json!(1), "s").unwrap();
        assert_ne!(second.iv, third.iv, "every write uses a fresh IV");
        assert_eq!(format!("{key:?}"), "LocalKey(<redacted>)");
    }

    #[test]
    fn size_and_scope_limits() {
        let key = LocalKey::from_bytes(&[1; 32]);
        let big = vec![0u8; LOCAL_FIRST_MAX_CIPHERTEXT_BYTES + 1];
        assert_eq!(
            encrypt_local_bytes(&key, &big, "s").unwrap_err().message(),
            "Local-first plaintext is too large"
        );
        assert_eq!(
            encrypt_local_bytes(&key, b"x", "").unwrap_err().message(),
            "Local-first scope is required"
        );
        let long_scope = "x".repeat(1100);
        assert_eq!(
            encrypt_local_bytes(&key, b"x", &long_scope)
                .unwrap_err()
                .message(),
            "Local-first scope is too large"
        );
    }

    #[test]
    fn envelope_shape_validation() {
        assert!(LocalFirstEnvelope::from_value(&json!([])).is_err());
        assert!(
            LocalFirstEnvelope::from_value(&json!({"v": 2, "alg": "AES-GCM", "iv": "", "ct": ""}))
                .is_err()
        );
        assert!(
            LocalFirstEnvelope::from_value(&json!({"v": 1, "alg": "AES-GCM", "iv": 1, "ct": ""}))
                .is_err()
        );
        let ok = LocalFirstEnvelope::from_value(
            &json!({"v": 1.0, "alg": "AES-GCM", "iv": "a", "ct": "b"}),
        )
        .unwrap();
        assert_eq!(ok.iv, "a");
        let key = LocalKey::from_bytes(&[1; 32]);
        let bad = LocalFirstEnvelope {
            v: 2,
            alg: "AES-GCM".into(),
            iv: String::new(),
            ct: String::new(),
        };
        assert_eq!(
            decrypt_local_bytes(&key, &bad, "s").unwrap_err().message(),
            "Invalid local-first envelope"
        );
    }

    #[test]
    fn base64_rules() {
        assert!(decode_base64("", 10).is_err());
        assert!(decode_base64("abc", 10).is_err());
        assert!(decode_base64("a===", 10).is_err());
        assert!(decode_base64("====", 10).is_err());
        assert!(decode_base64("ab-_", 10).is_err());
        assert_eq!(decode_base64("AB==", 10).unwrap(), vec![0]);
        assert_eq!(
            decode_base64("AAAAAAAA", 3).unwrap_err().message(),
            "Local-first ciphertext is too large"
        );
        assert!(from_json_bytes(b"{").is_err());
    }

    #[test]
    fn digest() {
        assert_eq!(
            local_digest_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    /// RFC 4231 test cases 1, 2, 3, 6 and 7 (short, ASCII, 20-byte, and
    /// over-block-size keys); split parts must equal one concatenated part.
    #[test]
    fn hmac_sha256_matches_rfc_4231() {
        let cases: [(&[u8], &[u8], &str); 5] = [
            (&[0x0b; 20], b"Hi There", "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"),
            (b"Jefe", b"what do ya want for nothing?", "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"),
            (&[0xaa; 20], &[0xdd; 50], "773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe"),
            (&[0xaa; 131], b"Test Using Larger Than Block-Size Key - Hash Key First", "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"),
            (&[0xaa; 131], b"This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm.", "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2"),
        ];
        for (key, data, expected) in cases {
            assert_eq!(hex(&hmac_sha256(key, &[data])), expected);
            let (a, b) = data.split_at(data.len() / 3);
            assert_eq!(hex(&hmac_sha256(key, &[a, b, &[]])), expected);
        }
        // A 64-byte key is used as is (no hashing).
        assert_ne!(
            hmac_sha256(&[1u8; 64], &[b"x"]),
            hmac_sha256(&Sha256::digest([1u8; 64]), &[b"x"])
        );
    }

    /// An envelope relabelled to another algorithm (same version) is
    /// refused before any decryption is attempted.
    #[test]
    fn a_relabelled_algorithm_is_refused() {
        let key = LocalKey::from_bytes(&[3; 32]);
        let mut envelope = encrypt_local_json(&key, &json!({"a": 1}), "scope").unwrap();
        envelope.alg = "AES-CBC".into();
        assert_eq!(
            decrypt_local_bytes(&key, &envelope, "scope")
                .unwrap_err()
                .message(),
            "Invalid local-first envelope"
        );
    }

    #[test]
    fn constant_time_eq_compares_length_and_every_byte() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(constant_time_eq(b"", b""));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"bbc"));
        assert!(!constant_time_eq(b"abc", b"ab"));
    }
}
