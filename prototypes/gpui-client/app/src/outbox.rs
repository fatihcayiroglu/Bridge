//! Durable encrypted send queue for channel messages (G8 offline messaging).
//!
//! Port of the web client's `MessageInputPanel` outbox wiring onto bridge-core's
//! [`EncryptedOutboxRepository`] (the Rust port of `local-first/outbox.ts`; the
//! queue snapshot, ordering, capacity and restart semantics are shared with the
//! web/Electron client and covered by bridge-core's interop vectors):
//!
//! - submit → the entry is persisted FIRST (`queued`), then the send is
//!   dispatched and the entry is patched to `sending` with `attempts + 1`;
//! - a storage failure refuses the send (fail closed: no send without
//!   durability), exactly like `queueOutboxEntry` on the web;
//! - ACK → the entry is removed; a final failure patches `failed` + `lastError`;
//! - retry re-sends with the SAME ackId (server-side idempotency);
//! - on reconnect, `queued` entries replay in `createdAt` order, one immediately
//!   and then one per second (P7 B1: never a burst), in-flight entries that lost
//!   their connection are re-queued, and after a restart `sending` entries are
//!   restored to `queued` by the repository and replayed with the same ackIds.
//!
//! Message content is user data: nothing here logs it, and errors carry no
//! content. The repository encrypts every record with the account key
//! (AES-GCM; see bridge-core `store.rs`); this module never sees plaintext
//! keys or writes plaintext.

use std::sync::Arc;

use bridge_core::{
    drafts::LocalDraftSnapshot,
    outbox::{EncryptedOutboxRepository, OutboxEntry, OutboxPatch, OutboxState},
    store::EncryptedLocalStore,
};
use serde_json::json;

/// Pacing between replayed sends (web: `HOLD_RELEASE_SPACING_MS`, P7 B1).
pub const REPLAY_SPACING_MS: u64 = 1_000;

/// The signed-in account's encrypted channel outbox, bound to one backend
/// (`base_url`). The store is the same account-scoped encrypted store the
/// durable drafts use (one SQLite database per device, records account-scoped),
/// so account isolation, erasure and key handling are bridge-core's.
#[derive(Debug, Clone)]
pub struct ChannelOutbox {
    store: Arc<EncryptedLocalStore>,
    user_id: String,
    base_url: String,
}

/// What goes with a message that is queued.
#[derive(Default, Clone, Copy)]
pub struct More<'a> {
    /// The draft it was written as.
    pub draft: Option<&'a LocalDraftSnapshot>,
    /// The message it answers.
    pub reply_to: Option<&'a str>,
}

impl ChannelOutbox {
    /// Bind the outbox of `user_id` (as opened by the draft opener: same
    /// database, same key provider) to the backend at `base_url`.
    pub fn new(store: Arc<EncryptedLocalStore>, user_id: &str, base_url: &str) -> Self {
        Self {
            store,
            user_id: user_id.to_string(),
            base_url: base_url.to_string(),
        }
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn user_id(&self) -> &str {
        &self.user_id
    }

    /// Whether entries survive a process restart (SQLite backend + durable key
    /// provider). In-memory stores keep the same semantics within one session.
    pub fn durable(&self) -> bool {
        self.store.durable()
    }

    fn repo(&self) -> bridge_core::Result<EncryptedOutboxRepository<'_>> {
        EncryptedOutboxRepository::for_transport(&self.user_id, &self.store, &self.base_url)
    }

    /// Persist a new channel send as `queued` BEFORE it is dispatched
    /// (`queueOutboxEntry`). Fails (without side effects) when the queue is
    /// full or the store refuses the write — the caller must then not send.
    pub fn queue_send(
        &self,
        server_id: &str,
        channel_id: &str,
        content: &str,
        ack_id: &str,
        now_ms: f64,
    ) -> Result<(), String> {
        self.queue_with_draft(server_id, channel_id, content, ack_id, now_ms, None)
    }

    pub fn queue_with_draft(
        &self,
        server_id: &str,
        channel_id: &str,
        content: &str,
        ack_id: &str,
        now_ms: f64,
        draft: Option<&LocalDraftSnapshot>,
    ) -> Result<(), String> {
        let more = More {
            draft,
            reply_to: None,
        };
        self.queue_with(server_id, channel_id, content, ack_id, now_ms, more)
    }

    pub fn queue_with(
        &self,
        server_id: &str,
        channel_id: &str,
        content: &str,
        ack_id: &str,
        now_ms: f64,
        more: More<'_>,
    ) -> Result<(), String> {
        let mut entry = json!({
            "ackId": ack_id,
            "userId": self.user_id,
            "channelId": channel_id,
            "serverId": server_id,
            "draftKind": "channel",
            "messageType": "normal",
            "content": content,
            "createdAt": now_ms,
            "state": OutboxState::Queued.as_str(),
            "attempts": 0.0,
        });
        if let Some(id) = more.reply_to {
            entry["replyToId"] = json!(id);
        }
        if let Some(draft) = more.draft {
            entry["gpuiDraftSavedAt"] = json!(draft.saved_at);
            entry["gpuiDraftDigest"] = json!(bridge_core::crypto::local_digest_hex(&draft.text));
        }
        self.repo()
            .and_then(|repo| repo.put(entry))
            .map(|_| ())
            .map_err(|e| outbox_error("queue", e))
    }

    /// The send is being dispatched now: `sending`, `attempts + 1`
    /// (`dispatchSend`). Only the caller that claims the queued entry can dispatch it.
    pub fn mark_sending(&self, ack_id: &str, now_ms: f64) -> bool {
        self.repo()
            .and_then(|repo| {
                repo.patch_if(ack_id, |entry| {
                    (entry.state() == OutboxState::Queued).then(|| OutboxPatch {
                        state: Some(OutboxState::Sending),
                        attempts: Some(entry.attempts() + 1.0),
                        last_attempt_at: Some(now_ms),
                        last_error: Some(String::new()),
                    })
                })
            })
            .unwrap_or(false)
    }

    /// A final send failure: `failed` + `lastError` (content-free message).
    pub fn mark_failed(&self, ack_id: &str, error: &str) {
        let _ = self.repo().and_then(|repo| {
            repo.patch_if(ack_id, |entry| {
                (entry.state() == OutboxState::Sending).then(|| OutboxPatch {
                    state: Some(OutboxState::Failed),
                    last_error: Some(error.to_string()),
                    ..OutboxPatch::default()
                })
            })
        });
    }

    /// A held send returns to `queued` (offline retry, in-flight requeue):
    /// the reconnect replay owns its dispatch, with the SAME ackId.
    pub fn mark_queued(&self, ack_id: &str) {
        let _ = self.repo().and_then(|repo| {
            repo.patch_if(ack_id, |entry| {
                (entry.state() != OutboxState::Queued).then(|| OutboxPatch {
                    state: Some(OutboxState::Queued),
                    last_error: Some(String::new()),
                    ..OutboxPatch::default()
                })
            })
        });
    }

    /// The server acknowledged the send: remove the entry (`resolvePendingSend`).
    pub fn remove(&self, ack_id: &str) {
        let _ = self.repo().map(|repo| repo.remove(ack_id));
    }

    /// In-flight sends whose connection dropped: back to `queued` so the next
    /// reconnect replays them with the same ackId (`onSocketDisconnected`).
    pub fn requeue_in_flight(&self) {
        let _ = self.restore_after_restart();
    }

    /// After a restart it is unknown whether a `sending` entry reached the
    /// server: the repository restores it to `queued`, keeping the SAME ackId.
    pub fn restore_after_restart(&self) -> Result<Vec<OutboxEntry>, String> {
        self.repo()
            .and_then(|repo| repo.restore_after_restart())
            .map_err(|e| outbox_error("restore", e))
    }

    /// Entries to replay on a reconnect: `queued`, in the repository's
    /// `createdAt` order (`failed` rows wait for an explicit user retry).
    pub fn replayable(&self) -> Result<Vec<OutboxEntry>, String> {
        self.repo()
            .and_then(|repo| repo.read())
            .map(|entries| {
                entries
                    .into_iter()
                    .filter(|e| e.state() == OutboxState::Queued)
                    .collect()
            })
            .map_err(|e| outbox_error("read", e))
    }

    /// Every entry, whatever its state (diagnostics and tests).
    pub fn read(&self) -> Result<Vec<OutboxEntry>, String> {
        self.repo()
            .and_then(|repo| repo.read())
            .map_err(|e| outbox_error("read", e))
    }

    pub fn accepted_draft(
        &self,
        server: &str,
        channel: &str,
        draft: &LocalDraftSnapshot,
    ) -> Option<OutboxEntry> {
        let digest = bridge_core::crypto::local_digest_hex(&draft.text);
        self.read().ok()?.into_iter().find(|entry| {
            entry.server_id() == server
                && entry.channel_id() == channel
                && entry
                    .as_map()
                    .get("gpuiDraftSavedAt")
                    .and_then(|v| v.as_f64())
                    == Some(draft.saved_at)
                && entry
                    .as_map()
                    .get("gpuiDraftDigest")
                    .and_then(|v| v.as_str())
                    == Some(digest.as_str())
        })
    }
}

/// The message that an entry answers, if it answers one.
pub fn reply_to(entry: &OutboxEntry) -> Option<&str> {
    let id = entry.as_map().get("replyToId")?.as_str()?;
    (!id.is_empty()).then_some(id)
}

/// Error text without entry content (queue size and kind only).
fn outbox_error(operation: &str, error: bridge_core::Error) -> String {
    format!(
        "şifreli giden kutusu {operation} hatası: {:?}",
        error.kind()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drafts::Drafts;

    #[test]
    fn transport_scopes_and_draft_revisions_remain_isolated() {
        let drafts = Drafts::in_memory("account").unwrap();
        let now = 10.0;
        let first = ChannelOutbox::new(drafts.shared_store(), "account", "https://one.example/");
        let second = ChannelOutbox::new(drafts.shared_store(), "account", "https://two.example");
        drafts.save("server", "channel", "  text  ", now).unwrap();
        let accepted = drafts.snapshot("server", "channel", now).unwrap().unwrap();
        first
            .queue_with_draft("server", "channel", "text", "ack-one", now, Some(&accepted))
            .unwrap();

        assert!(second.replayable().unwrap().is_empty());
        assert!(!second.mark_sending("ack-one", now));
        second.remove("ack-one");
        let same = ChannelOutbox::new(drafts.shared_store(), "account", "https://one.example");
        assert!(same.mark_sending("ack-one", now));
        assert!(!same.mark_sending("ack-one", now));
        assert_eq!(same.read().unwrap()[0].attempts(), 1.0);

        let entry = same.accepted_draft("server", "channel", &accepted).unwrap();
        drafts
            .save("server", "channel", "newer draft", now + 1.0)
            .unwrap();
        drafts.clear_accepted_revision(&entry, now + 1.0).unwrap();
        assert_eq!(
            drafts
                .load("server", "channel", now + 1.0)
                .unwrap()
                .as_deref(),
            Some("newer draft")
        );

        drafts.save("server", "channel", "  text  ", now).unwrap();
        drafts.clear_accepted_revision(&entry, now + 1.0).unwrap();
        assert!(
            drafts
                .load("server", "channel", now + 1.0)
                .unwrap()
                .is_none()
        );
        assert_eq!(same.read().unwrap()[0].ack_id(), "ack-one");
    }
}
