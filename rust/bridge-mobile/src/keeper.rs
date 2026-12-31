//! The key that seals this phone's encrypted conversations (D10-30-23), kept in the phone's
//! [`Vault`]: the Android Keystore or the iOS Keychain, as the sign-in is. This crate never writes
//! it anywhere else: it asks the vault for it by name and hands it to `bridge-e2ee`.

use std::sync::Arc;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use bridge_core::crypto::LocalKey;
use bridge_core::error::{Error, ErrorKind, Result};
use bridge_core::keystore::{KeystoreKeyProvider, SecretStore};
use bridge_core::store::KeyProvider;
use zeroize::Zeroizing;

use crate::Vault;

const PREFIX: &str = "sealed-key-";

struct VaultStore(Arc<dyn Vault>);

impl SecretStore for VaultStore {
    fn kind(&self) -> &str {
        "phone-vault"
    }

    fn get(&self, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
        let kept = self.0.read(format!("{PREFIX}{account}"));
        let kept = kept.map_err(|_| Error::new(ErrorKind::Backend, "the vault of the phone is closed"))?;
        let Some(text) = kept.map(Zeroizing::new) else {
            return Ok(None);
        };
        STANDARD
            .decode(text.as_bytes())
            .map(|bytes| Some(Zeroizing::new(bytes)))
            .map_err(|_| Error::new(ErrorKind::Backend, "the kept key is damaged"))
    }

    fn set(&self, account: &str, secret: &[u8]) -> Result<()> {
        let text = Zeroizing::new(STANDARD.encode(secret));
        self.0
            .write(format!("{PREFIX}{account}"), text.to_string())
            .map_err(|_| Error::new(ErrorKind::Backend, "the vault of the phone did not keep the key"))
    }

    fn delete(&self, account: &str) -> Result<()> {
        self.0
            .erase(format!("{PREFIX}{account}"))
            .map_err(|_| Error::new(ErrorKind::Backend, "the vault of the phone is closed"))
    }
}

/// The keys of encrypted conversations, one a person, in the phone's vault.
pub(crate) struct PhoneKeys(KeystoreKeyProvider);

impl PhoneKeys {
    pub(crate) fn new(vault: Arc<dyn Vault>) -> Arc<Self> {
        Arc::new(Self(KeystoreKeyProvider::new(Arc::new(VaultStore(vault)))))
    }
}

impl KeyProvider for PhoneKeys {
    fn kind(&self) -> &str {
        "phone-vault"
    }
    /// The Keystore and the Keychain keep what they are given after the app is closed.
    fn durable(&self) -> bool {
        true
    }
    fn get_existing(&self, user_id: &str) -> Result<Option<Arc<LocalKey>>> {
        self.0.get_existing(user_id)
    }
    fn get_or_create(&self, user_id: &str) -> Result<Arc<LocalKey>> {
        self.0.get_or_create(user_id)
    }
    fn delete(&self, user_id: &str) -> Result<()> {
        self.0.delete(user_id)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::VaultError;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    pub(crate) struct Memory {
        pub kept: Mutex<HashMap<String, String>>,
        pub closed: bool,
    }

    impl Vault for Memory {
        fn read(&self, name: String) -> std::result::Result<Option<String>, VaultError> {
            if self.closed {
                return Err(VaultError::Closed);
            }
            Ok(self.kept.lock().unwrap().get(&name).cloned())
        }
        fn write(&self, name: String, secret: String) -> std::result::Result<(), VaultError> {
            if self.closed {
                return Err(VaultError::Closed);
            }
            self.kept.lock().unwrap().insert(name, secret);
            Ok(())
        }
        fn erase(&self, name: String) -> std::result::Result<(), VaultError> {
            self.kept.lock().unwrap().remove(&name);
            Ok(())
        }
    }

    #[test]
    fn one_key_a_person_kept_by_the_vault_under_its_own_name() {
        let memory = Arc::new(Memory::default());
        let keys = PhoneKeys::new(memory.clone());
        assert!(keys.get_existing("ada").unwrap().is_none());
        let first = keys.get_or_create("ada").unwrap();
        // Read back from the vault, as after a restart: the same key.
        let again = PhoneKeys::new(memory.clone()).get_existing("ada").unwrap().unwrap();
        let sealed = bridge_core::crypto::encrypt_local_bytes(&first, b"a", "test").unwrap();
        assert_eq!(bridge_core::crypto::decrypt_local_bytes(&again, &sealed, "test").unwrap(), b"a");
        let kept = memory.kept.lock().unwrap().get("sealed-key-ada").cloned().unwrap();
        assert_eq!(STANDARD.decode(kept).unwrap().len(), 32);
        keys.delete("ada").unwrap();
        assert!(memory.kept.lock().unwrap().is_empty());
        let closed = PhoneKeys::new(Arc::new(Memory { closed: true, ..Memory::default() }));
        assert!(closed.get_or_create("ada").is_err());
    }
}
