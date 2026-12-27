//! Per-channel composer drafts through the shared Rust services (`rust/bridge-core`, owned by
//! workstream C): AES-GCM encrypted, account-scoped records, same record ids and snapshot format as
//! the web client's `local-first/drafts.ts`.
//!
//! Two stores:
//! - [`Drafts::durable`]: bridge-core's SQLite backend plus the OS keystore key provider
//!   (`os_key_provider()`: Secret Service on Linux, Credential Manager/DPAPI on Windows). Drafts
//!   survive an app restart. The account key never leaves the OS store; the database holds only
//!   AES-GCM envelopes. If the keystore is unavailable the store fails closed: there is no
//!   plaintext or on-disk key fallback (bridge-core keystore.rs).
//! - [`Drafts::in_memory`]: tests and an explicitly non-durable session.
//!
//! Draft text is user content: it is never logged here, and errors carry no content.

use std::{path::Path, sync::Arc};

use bridge_core::{
    device::LocalDevice,
    drafts::{ConversationKind, DraftIdentity, EncryptedDraftRepository, LocalDraftSnapshot},
    outbox::OutboxEntry,
    record::Namespace,
    store::{
        EncryptedLocalStore, KeyProvider, MemoryErasureRegistry, MemoryKeyProvider,
        MemoryRecordBackend,
    },
};
use serde_json::json;

/// The database, in the directory of this computer's data.
pub const FILE: &str = "drafts.sqlite";

pub struct Drafts {
    store: Arc<EncryptedLocalStore>,
    user_id: String,
}

/// `PageDraft` of the web client's `local-first/page-drafts.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeptPage {
    /// The page it changes; none: a new one.
    pub id: Option<String>,
    pub title: String,
    pub body: String,
    /// The version it was made from.
    pub version: u32,
    /// Title and text when the writing began, with a line break between them.
    pub was: String,
    pub server_id: String,
}

/// Opens the draft store for a signed-in account (`None`: no drafts for this session).
pub type DraftOpener = Arc<dyn Fn(&str) -> Option<Drafts> + Send + Sync>;

impl Drafts {
    pub fn in_memory(user_id: &str) -> bridge_core::Result<Self> {
        let store = EncryptedLocalStore::with_key_provider(
            user_id,
            Arc::new(MemoryRecordBackend::new()),
            Arc::new(MemoryKeyProvider::new()),
            Arc::new(MemoryErasureRegistry::new()),
        )?;
        Ok(Self {
            store: Arc::new(store),
            user_id: user_id.to_string(),
        })
    }

    /// Durable store at `database` with account keys from `keys`, which must be durable itself.
    /// Opened through C's [`LocalDevice`]: the erasure registry is persisted in the same database,
    /// opening finishes any interrupted erasure (records first, then the key), and an account
    /// erased on this device is refused (`ErrorKind::Erased`).
    pub fn durable_with(
        user_id: &str,
        database: &Path,
        keys: Arc<dyn KeyProvider>,
    ) -> bridge_core::Result<Self> {
        let store = LocalDevice::open(database, keys)?.account(user_id)?;
        if !store.durable() {
            return Err(bridge_core::Error::new(
                bridge_core::ErrorKind::Backend,
                "durable drafts need a durable record backend and key provider",
            ));
        }
        Ok(Self {
            store,
            user_id: user_id.to_string(),
        })
    }

    /// The production store: SQLite at `database`, keys in the OS credential store.
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    pub fn durable(user_id: &str, database: &Path) -> bridge_core::Result<Self> {
        Self::durable_with(
            user_id,
            database,
            Arc::new(bridge_core::keystore::os::os_key_provider()),
        )
    }

    /// An opener for [`Self::durable`] under `dir` (one database for every account on this
    /// device; records are account-scoped and encrypted under per-account keys). A failure is
    /// reported without content and leaves the session without drafts: never a plaintext fallback.
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    pub fn durable_opener(dir: std::path::PathBuf) -> DraftOpener {
        Arc::new(move |user_id: &str| {
            let opened = std::fs::create_dir_all(&dir)
                .map_err(|e| e.kind().to_string())
                .and_then(|()| {
                    let keys = Arc::new(bridge_core::keystore::os::os_key_provider());
                    // Without the key store nothing could be written: better known now.
                    keys.get_existing(user_id)
                        .and_then(|_| Self::durable_with(user_id, &dir.join(FILE), keys))
                        .map_err(|e| format!("{:?}", e.kind()))
                });
            match opened {
                Ok(drafts) => Some(drafts),
                Err(reason) => {
                    eprintln!(
                        "durable drafts unavailable ({reason}); this session keeps no drafts"
                    );
                    None
                }
            }
        })
    }

    /// Whether the key store of this computer lets Bridge use the key of `user`. It may answer in
    /// general and still refuse this one: a keychain asks for each entry.
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    pub fn keys_answer(user: &str) -> bool {
        let keys = bridge_core::keystore::os::os_key_provider();
        keys.get_existing(user).is_ok()
    }

    pub fn in_memory_opener() -> DraftOpener {
        Arc::new(|user_id: &str| Self::in_memory(user_id).ok())
    }

    fn identity<'a>(&'a self, server_id: &'a str, channel_id: &'a str) -> DraftIdentity<'a> {
        DraftIdentity {
            user_id: &self.user_id,
            kind: ConversationKind::Channel { server_id },
            conversation_id: channel_id,
        }
    }

    pub fn save(
        &self,
        server_id: &str,
        channel_id: &str,
        text: &str,
        now_ms: f64,
    ) -> bridge_core::Result<()> {
        EncryptedDraftRepository::new(&self.store).write(
            &self.identity(server_id, channel_id),
            text,
            false,
            now_ms,
        )?;
        Ok(())
    }

    pub fn load(
        &self,
        server_id: &str,
        channel_id: &str,
        now_ms: f64,
    ) -> bridge_core::Result<Option<String>> {
        Ok(self
            .snapshot(server_id, channel_id, now_ms)?
            .map(|snapshot| snapshot.text))
    }

    pub fn snapshot(
        &self,
        server_id: &str,
        channel_id: &str,
        now_ms: f64,
    ) -> bridge_core::Result<Option<LocalDraftSnapshot>> {
        EncryptedDraftRepository::new(&self.store)
            .read(&self.identity(server_id, channel_id), now_ms)
    }

    pub fn clear_accepted_revision(
        &self,
        entry: &OutboxEntry,
        now_ms: f64,
    ) -> bridge_core::Result<()> {
        let row = entry.as_map();
        let saved_at = row.get("gpuiDraftSavedAt").and_then(|v| v.as_f64());
        let digest = row.get("gpuiDraftDigest").and_then(|v| v.as_str());
        if let (Some(saved_at), Some(digest)) = (saved_at, digest) {
            EncryptedDraftRepository::new(&self.store).clear_revision(
                &self.identity(entry.server_id(), entry.channel_id()),
                saved_at,
                digest,
                now_ms,
            )?;
        }
        Ok(())
    }

    pub fn clear(&self, server_id: &str, channel_id: &str) -> bridge_core::Result<()> {
        EncryptedDraftRepository::new(&self.store).clear(&self.identity(server_id, channel_id))
    }

    /// A page of a channel that is still being written, in the shape of the web client.
    pub fn keep_page(
        &self,
        channel: &str,
        page: &KeptPage,
        now_ms: f64,
    ) -> bridge_core::Result<()> {
        let value = json!({
            "id": page.id, "title": page.title, "body": page.body, "version": page.version,
            "was": page.was, "serverId": page.server_id,
        });
        (self.store).put_json(Namespace::PageDraft, channel, &value, now_ms, None)
    }

    pub fn page(&self, channel: &str) -> bridge_core::Result<Option<KeptPage>> {
        let value = self.store.get_json(Namespace::PageDraft, channel)?;
        Ok(value.and_then(|value| {
            let text = |key: &str| Some(value.get(key)?.as_str()?.to_string());
            Some(KeptPage {
                id: text("id"),
                title: text("title")?,
                body: text("body")?,
                version: u32::try_from(value.get("version")?.as_u64()?).ok()?,
                was: text("was")?,
                server_id: text("serverId")?,
            })
        }))
    }

    pub fn drop_page(&self, channel: &str) -> bridge_core::Result<()> {
        self.store.delete(Namespace::PageDraft, channel, None)
    }

    /// Of the channels of a server that are gone, or no longer to be seen, nothing stays.
    pub fn drop_pages_outside(&self, server: &str, live: &[&str]) -> bridge_core::Result<()> {
        for kept in self.store.list(Namespace::PageDraft)? {
            let of = kept.value.get("serverId").and_then(|of| of.as_str());
            if of == Some(server) && !live.contains(&kept.record_id.as_str()) {
                self.drop_page(&kept.record_id)?;
            }
        }
        Ok(())
    }

    /// Whether something in here is broken, or written under a key that is gone.
    pub fn unreadable(&self) -> bool {
        self.store.unreadable().is_ok_and(|found| !found.is_empty())
    }

    /// After a repair, which leaves a copy of everything behind.
    pub fn drop_unreadable(&self) -> bridge_core::Result<usize> {
        self.store.drop_unreadable()
    }

    pub fn is_durable(&self) -> bool {
        self.store.durable()
    }

    pub fn user_id(&self) -> &str {
        &self.user_id
    }

    /// The account's encrypted store, shared with the durable channel outbox
    /// (same database, same account scoping and key; G8 offline messaging).
    pub fn shared_store(&self) -> Arc<EncryptedLocalStore> {
        Arc::clone(&self.store)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_turkish_and_clear() {
        let d = Drafts::in_memory("user-1").unwrap();
        let now = 1_764_660_000_000.0;
        d.save("s1", "c1", "yarım kalmış mesaj: ığüşöç İ 👍", now)
            .unwrap();
        assert_eq!(
            d.load("s1", "c1", now).unwrap().as_deref(),
            Some("yarım kalmış mesaj: ığüşöç İ 👍")
        );
        assert_eq!(d.load("s1", "c2", now).unwrap(), None);
        d.save("s1", "c1", "", now).unwrap(); // empty text deletes, as in drafts.ts
        assert_eq!(d.load("s1", "c1", now).unwrap(), None);
        assert!(!d.is_durable());
    }

    #[test]
    fn durable_store_refuses_a_non_durable_key_provider() {
        let dir = std::env::temp_dir().join(format!("bridge-gpui-drafts-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("drafts.sqlite");
        let refused = Drafts::durable_with("user-1", &path, Arc::new(MemoryKeyProvider::new()));
        assert_eq!(
            refused.err().map(|e| e.kind()),
            Some(bridge_core::ErrorKind::Backend)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
