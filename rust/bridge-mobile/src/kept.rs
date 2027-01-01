//! What the phone keeps of its conversations, so that they can be read without the server (D46-01-12, local-first): the
//! newest page of each conversation that was read here, and what came while it was open, in the same encrypted, bounded
//! history the web and the desktop keep (`bridge_core::history`: 200 messages a conversation, 30 days at most).
//!
//! * The file is in the app's own folder, kept out of backups (the same as the encrypted conversations), and its key is in
//!   the vault of the system, which it leaves only to open the file. A phone without a vault keeps nothing.
//! * End-to-end encrypted conversations are not kept here: their own store is the device's (`sealed_phone.rs`).
//! * Signing out here erases the copy and its key.
//! * Shown only while the server cannot be reached and nothing newer is here, and said to be as it was then.

use std::sync::{Arc, PoisonError};

use bridge_core::{
    history::EncryptedHistoryRepository,
    keystore::{KeystoreKeyProvider, SecretStore},
    sqlite::SqliteRecordBackend,
    store::{EncryptedLocalStore, MemoryErasureRegistry},
};
use bridge_net::Message;
use serde_json::Value;
use zeroize::{Zeroize, Zeroizing};

use crate::{Vault, bridge::Inner, views::Place};

/// The account's key, in the vault under a name of its own: one person on one server.
struct VaultSecrets {
    vault: Arc<dyn Vault>,
    server: String,
}

impl VaultSecrets {
    fn name(&self, account: &str) -> String {
        format!("bridge-kept:{}:{account}", self.server)
    }
}

fn closed() -> bridge_core::Error {
    bridge_core::Error::new(
        bridge_core::ErrorKind::Backend,
        "the vault of the system is closed",
    )
}

impl SecretStore for VaultSecrets {
    fn kind(&self) -> &str {
        "phone-vault"
    }

    fn get(&self, account: &str) -> bridge_core::Result<Option<Zeroizing<Vec<u8>>>> {
        let Some(mut text) = self.vault.read(self.name(account)).map_err(|_| closed())? else {
            return Ok(None);
        };
        let bytes = crate::sealed_phone::unb64(&text).map(Zeroizing::new);
        text.zeroize();
        bytes.map(Some).ok_or_else(closed)
    }

    fn set(&self, account: &str, secret: &[u8]) -> bridge_core::Result<()> {
        let mut text = crate::sealed_phone::b64(secret);
        let kept = self.vault.write(self.name(account), text.clone());
        text.zeroize();
        kept.map_err(|_| closed())
    }

    fn delete(&self, account: &str) -> bridge_core::Result<()> {
        self.vault.erase(self.name(account)).map_err(|_| closed())
    }
}

fn now() -> f64 {
    let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    since.map_or(0.0, |d| d.as_millis() as f64)
}

impl Inner {
    fn history(&self) -> Option<Arc<EncryptedLocalStore>> {
        self.history
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// The encrypted copy of this person, where it is open.
    pub(crate) fn kept_store(&self) -> Option<Arc<EncryptedLocalStore>> {
        self.history()
    }

    pub(crate) fn has_history(&self) -> bool {
        self.history().is_some()
    }

    /// Opens this person's copy, where the app gave a folder and the vault keeps the key.
    pub(crate) fn open_kept(&self) {
        let dir = self.home().dir.clone();
        let user = self.state().me.as_ref().map(|me| me.id.clone());
        let (Some(dir), Some(user)) = (dir, user) else {
            return;
        };
        if !bridge_e2ee::valid_id(&user) || std::fs::create_dir_all(&dir).is_err() {
            return;
        }
        let secrets = Arc::new(VaultSecrets {
            vault: self.vault.clone(),
            server: self.api.base().to_string(),
        });
        let opened =
            SqliteRecordBackend::open(dir.join(format!("{user}.kept"))).and_then(|backend| {
                EncryptedLocalStore::with_key_provider(
                    &user,
                    Arc::new(backend),
                    Arc::new(KeystoreKeyProvider::new(secrets)),
                    Arc::new(MemoryErasureRegistry::new()),
                )
            });
        *self.history.lock().unwrap_or_else(PoisonError::into_inner) = opened.ok().map(Arc::new);
    }

    /// Closes the copy; `erase`: and erases it with its key (signing out here).
    pub(crate) fn close_kept(&self, erase: bool) {
        if erase {
            self.forget_place();
        }
        let store = self
            .history
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(store) = store {
            if erase {
                let _ = store.wipe_account();
            }
            store.close();
        }
    }

    fn keeps(&self, place: &Place) -> Option<Arc<EncryptedLocalStore>> {
        let sealed = self.state().talks.get(place.id()).is_some_and(|t| t.sealed);
        (!sealed).then(|| self.history()).flatten()
    }

    /// The newest page, as the server gave it.
    pub(crate) fn keep_page(&self, place: &Place, messages: &[Message]) {
        let Some(store) = self.keeps(place) else {
            return;
        };
        let raw: Vec<Value> = messages
            .iter()
            .map(|m| Value::Object(m.extra.clone()))
            .collect();
        let _ =
            EncryptedHistoryRepository::new(&store).replace_from_server(place.id(), &raw, now());
    }

    /// A message that came while the conversation was kept.
    pub(crate) fn keep_message(&self, place: &Place, message: &Message) {
        let Some(store) = self.keeps(place) else {
            return;
        };
        let raw = Value::Object(message.extra.clone());
        let _ = EncryptedHistoryRepository::new(&store).append(place.id(), &raw, now());
    }

    /// What this phone kept of a conversation, oldest first.
    pub(crate) fn kept_messages(&self, place: &Place) -> Vec<Message> {
        let Some(store) = self.keeps(place) else {
            return vec![];
        };
        let snapshot = EncryptedHistoryRepository::new(&store).read(place.id(), now());
        let Ok(Some(snapshot)) = snapshot else {
            return vec![];
        };
        snapshot
            .messages
            .into_iter()
            .filter_map(|m| serde_json::from_value(m).ok())
            .collect()
    }
}
