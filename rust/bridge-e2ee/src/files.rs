//! Files and backups, encrypted before they leave the device.
//!
//! Each is sealed whole with AES-256-GCM under a random key that is used for nothing else. The
//! key of a file travels inside the encrypted message; the key of a backup is shown to the user
//! and kept nowhere.

use openmls::prelude::{AeadType, OpenMlsCrypto};
use openmls_rust_crypto::RustCrypto;
use openmls_traits::random::OpenMlsRand;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{Entry, Error, Result, valid_id};

const KEY: usize = 32;
const NONCE: usize = 12;
/// The largest file that is sealed.
pub const MAX_FILE: usize = 100 * 1024 * 1024;
const MAGIC: &[u8] = b"bridge-sealed-1\n";

/// What is needed to fetch and open a file.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileKey {
    /// What the server calls the sealed bytes.
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size: u64,
    /// Set for a voice message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<Voice>,
    key: Vec<u8>,
    digest: Vec<u8>,
}

/// What is shown of a voice message before it is heard.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Voice {
    pub seconds: u32,
    /// How loud it is, from 0 to 255.
    pub bars: Vec<u8>,
}

impl std::fmt::Debug for FileKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FileKey")
            .field("size", &self.size)
            .finish_non_exhaustive()
    }
}

/// The length a file is filled up to: within an eighth of its own, so that the length of what is
/// uploaded does not name the file.
fn padded(len: usize) -> usize {
    let len = len.max(1024);
    let step = (len.next_power_of_two() / 16).max(256);
    len.div_ceil(step) * step
}

fn seal(plain: &[u8], purpose: &str) -> Result<(Vec<u8>, Vec<u8>)> {
    if plain.len() > MAX_FILE {
        return Err(Error::Refused("a file that is too large"));
    }
    let crypto = RustCrypto::default();
    let failed = |_| Error::Mls("sealing failed".into());
    let key: [u8; KEY] = crypto
        .random_array()
        .map_err(|_| Error::Mls("no randomness".into()))?;
    let nonce: [u8; NONCE] = crypto
        .random_array()
        .map_err(|_| Error::Mls("no randomness".into()))?;
    let mut filled = (plain.len() as u64).to_be_bytes().to_vec();
    filled.extend_from_slice(plain);
    filled.resize(padded(filled.len()), 0);
    let sealed = crypto
        .aead_encrypt(
            AeadType::Aes256Gcm,
            &key,
            &filled,
            &nonce,
            purpose.as_bytes(),
        )
        .map_err(failed)?;
    Ok(([MAGIC, &nonce, &sealed].concat(), key.to_vec()))
}

fn open(sealed: &[u8], key: &[u8], purpose: &str) -> Result<Vec<u8>> {
    const WRONG: Error = Error::Refused("it was altered, or the key is another");
    let rest = sealed.strip_prefix(MAGIC).ok_or(WRONG)?;
    let (nonce, rest) = rest.split_at_checked(NONCE).ok_or(WRONG)?;
    let filled = RustCrypto::default()
        .aead_decrypt(AeadType::Aes256Gcm, key, rest, nonce, purpose.as_bytes())
        .map_err(|_| WRONG)?;
    let (len, rest) = filled.split_first_chunk::<8>().ok_or(WRONG)?;
    let len = usize::try_from(u64::from_be_bytes(*len)).map_err(|_| WRONG)?;
    rest.get(..len).map(<[u8]>::to_vec).ok_or(WRONG)
}

/// Seal a file. The bytes go to the server under a name that says nothing; the key goes into the
/// message once [`FileKey::id`] is set.
pub fn seal_file(name: &str, mime: &str, plain: &[u8]) -> Result<(Vec<u8>, FileKey)> {
    let (sealed, key) = seal(plain, "file")?;
    let key = FileKey {
        id: String::new(),
        name: name.into(),
        mime: mime.into(),
        size: plain.len() as u64,
        voice: None,
        key,
        digest: Sha256::digest(&sealed).to_vec(),
    };
    Ok((sealed, key))
}

impl FileKey {
    /// Somebody else chose these: nothing in them may be longer or other than it is used for.
    pub(crate) fn has_good_shape(&self) -> bool {
        let id = self.id.len() == 32 && self.id.bytes().all(|b| b.is_ascii_hexdigit());
        let name = !self.name.is_empty() && self.name.len() <= 1024;
        let bars = self.voice.as_ref().map_or(0, |voice| voice.bars.len());
        id && name && self.mime.len() <= 128 && self.key.len() == KEY && bars <= 1024
    }

    /// The file, if these are the bytes that were sealed.
    pub fn open(&self, sealed: &[u8]) -> Result<Vec<u8>> {
        if Sha256::digest(sealed).as_slice() != self.digest {
            return Err(Error::Refused("it was altered, or the key is another"));
        }
        open(sealed, &self.key, "file")
    }
}

#[derive(Serialize, Deserialize)]
struct Backup {
    v: u32,
    user: String,
    conversations: Vec<(String, Vec<(i64, Entry)>)>,
}

/// What was said, as `(conversation, lines)`.
pub type History = Vec<(String, Vec<(i64, Entry)>)>;

/// Seal what was said into a backup. It holds no key of a conversation: who opens it reads the
/// past, and cannot speak for the device or read on. Returns the backup and its recovery key.
pub fn seal_backup(user: &str, conversations: History) -> Result<(Vec<u8>, String)> {
    let backup = Backup {
        v: 1,
        user: user.into(),
        conversations,
    };
    let plain = serde_json::to_vec(&backup).map_err(|e| Error::Store(e.to_string()))?;
    let (sealed, key) = seal(&plain, &format!("backup:{user}"))?;
    let text: Vec<String> = key
        .chunks(4)
        .map(|part| part.iter().map(|b| format!("{b:02X}")).collect())
        .collect();
    Ok((sealed, text.join("-")))
}

pub fn open_backup(user: &str, sealed: &[u8], recovery_key: &str) -> Result<History> {
    const NOT_A_KEY: Error = Error::Refused("not a recovery key");
    let digits: Vec<u8> = recovery_key
        .bytes()
        .filter(|b| !b.is_ascii_whitespace() && *b != b'-')
        .collect();
    if digits.len() != KEY * 2 {
        return Err(NOT_A_KEY);
    }
    let key = digits
        .chunks(2)
        .map(|two| {
            let text = std::str::from_utf8(two).ok()?;
            u8::from_str_radix(text, 16).ok()
        })
        .collect::<Option<Vec<u8>>>()
        .ok_or(NOT_A_KEY)?;
    let plain = open(sealed, &key, &format!("backup:{user}"))?;
    let backup: Backup =
        serde_json::from_slice(&plain).map_err(|_| Error::Refused("not a backup"))?;
    if backup.v != 1 || backup.user != user || backup.conversations.iter().any(|c| !valid_id(&c.0))
    {
        return Err(Error::Refused("not a backup of this account"));
    }
    Ok(backup.conversations)
}
