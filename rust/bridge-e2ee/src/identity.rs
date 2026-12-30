//! Whom a member of a conversation belongs to, and the code that two people compare.

use std::collections::BTreeSet;

use openmls::prelude::{BasicCredential, Credential};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256, Sha512};

use crate::{Error, Result};

const PREFIX: &str = "bridge-device-1";

/// An id that can stand in a credential: it holds no separator.
pub fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// One device of one account.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct DeviceId {
    pub user: String,
    pub device: String,
}

impl DeviceId {
    pub fn new(user: impl Into<String>, device: impl Into<String>) -> Result<Self> {
        let id = Self {
            user: user.into(),
            device: device.into(),
        };
        if !valid_id(&id.user) || !valid_id(&id.device) {
            return Err(Error::Refused("not an id of a device"));
        }
        Ok(id)
    }

    pub(crate) fn credential(&self) -> Credential {
        let name = format!("{PREFIX}/{}/{}", self.user, self.device);
        BasicCredential::new(name.into_bytes()).into()
    }

    pub(crate) fn of(credential: &Credential) -> Result<Self> {
        let basic = BasicCredential::try_from(credential.clone())
            .map_err(|_| Error::Refused("a credential of another kind"))?;
        let name = std::str::from_utf8(basic.identity())
            .map_err(|_| Error::Refused("a credential that is not text"))?;
        let parts: Vec<&str> = name.split('/').collect();
        match parts[..] {
            [PREFIX, user, device] => Self::new(user, device),
            _ => Err(Error::Refused("a credential of another kind")),
        }
    }
}

/// A one-line name of a set of keys: equal sets have equal names, whatever their order.
pub(crate) fn key_set(keys: &BTreeSet<(String, Vec<u8>)>) -> [u8; 32] {
    let mut hash = Sha256::new();
    for (device, key) in keys {
        for part in [device.as_bytes(), key] {
            hash.update((part.len() as u64).to_be_bytes());
            hash.update(part);
        }
    }
    hash.finalize().into()
}

/// How often the digest is repeated, so that searching for a look-alike costs more.
const ROUNDS: u32 = 5_200;

/// Thirty digits for one person's devices, in the manner of the numeric fingerprints of the
/// Signal protocol. Both sides show both halves, the smaller first.
pub(crate) fn digits(user: &str, keys: &BTreeSet<(String, Vec<u8>)>) -> String {
    let names = key_set(keys);
    let mut hash = Sha512::digest([PREFIX.as_bytes(), user.as_bytes(), &names].concat());
    for _ in 1..ROUNDS {
        hash = Sha512::digest([hash.as_slice(), &names].concat());
    }
    let mut out = String::new();
    for part in hash.as_chunks::<5>().0.iter().take(6) {
        let number = part.iter().fold(0u64, |n, b| n << 8 | u64::from(*b));
        out.push_str(&format!("{:05} ", number % 100_000));
    }
    out.trim_end().to_string()
}
