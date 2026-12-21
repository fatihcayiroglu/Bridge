//! Durable encrypted chunked-upload session records (G2 completion): one record per
//! in-flight path upload, in bridge-core's `upload` namespace inside the account's
//! encrypted store — the same database and keys as drafts/outbox, so account isolation
//! and erasure are inherited. Records are scoped to one transport (backend base URL)
//! exactly like the channel outbox, so switching backend never resumes another
//! backend's session, and the record carries the channel identity the upload was
//! bound to, for permission re-validation at recovery time.
//!
//! Lifecycle: written at dispatch (before the first chunk can be committed), removed
//! on the server's acknowledgement of the file message. A record that survives to the
//! next login is an interrupted upload: the UI re-surfaces it as a failed row whose
//! retry resumes the same chunk session (server-side state is keyed by user+uploadId

//! and digest-verified; see `bridge-net` `upload_file_with_id`).
//! Only path uploads are recorded: in-memory `Bytes` sources have no stable source
//! identity across a restart (and in production every pick is a path). Paths are
//! stored as lossy UTF-8 strings — picker paths are UTF-8 in practice on both
//! supported platforms.

use std::{path::PathBuf, sync::Arc};

use bridge_core::{crypto::local_digest_hex, record::Namespace, store::EncryptedLocalStore};
use serde_json::json;

/// One interrupted upload's resumable identity (never file content).
#[derive(Debug, Clone, PartialEq)]
pub struct UploadSessionRecord {
    pub ack_id: String,
    pub upload_id: String,
    pub server_id: String,
    pub channel_id: String,
    pub file_name: String,
    pub mime: String,
    pub path: PathBuf,
    pub size: u64,
    /// Source mtime (epoch ms) at dispatch; 0 = unrecorded (legacy). Recovery refuses a
    /// file whose size or mtime no longer matches — it is not the file that was queued.
    pub modified_at_ms: f64,
    /// Immutable whole-file SHA-256 computed (streamed, background) right after dispatch;
    /// "" = not yet recorded (crash in the window, or legacy record). Retry verifies the
    /// file against it before any chunk is sent.
    pub file_sha256: String,
    pub created_at: f64,
}

/// The signed-in account's upload sessions for one backend endpoint.
#[derive(Debug, Clone)]
pub struct UploadSessions {
    store: Arc<EncryptedLocalStore>,
    user_id: String,
    transport: String,
}

impl UploadSessions {
    pub fn new(store: Arc<EncryptedLocalStore>, user_id: &str, base_url: &str) -> Self {
        Self {
            store,
            user_id: user_id.to_string(),
            transport: base_url.trim_end_matches('/').to_string(),
        }
    }

    fn prefix(&self) -> String {
        format!("transport-v1-{}:", local_digest_hex(&self.transport))
    }

    fn record_id(&self, ack_id: &str) -> String {
        format!("{}{ack_id}", self.prefix())
    }

    /// Persist the session BEFORE the upload dispatches. Re-putting the same ack_id
    /// replaces the record (retry keeps one record per row).
    pub fn put(&self, record: &UploadSessionRecord) -> Result<(), String> {
        let value = json!({
            "v": 1,
            "userId": self.user_id,
            "transport": self.transport,
            "ackId": record.ack_id,
            "uploadId": record.upload_id,
            "serverId": record.server_id,
            "channelId": record.channel_id,
            "fileName": record.file_name,
            "mime": record.mime,
            "path": record.path.to_string_lossy(),
            "size": record.size,
            "modifiedAtMs": record.modified_at_ms,
            "fileSha256": record.file_sha256,
            "createdAt": record.created_at,
        });
        self.store
            .put_json(
                Namespace::Upload,
                &self.record_id(&record.ack_id),
                &value,
                record.created_at,
                None,
            )
            .map_err(|e| format!("upload session store: {:?}", e.kind()))
    }

    /// Every session for this account+transport, oldest first (store list order).
    /// Records with a mismatched user/transport stamp are ignored (defence in depth:
    /// the store is already account-scoped and the record id carries the transport).
    pub fn list(&self) -> Result<Vec<UploadSessionRecord>, String> {
        let prefix = self.prefix();
        let listed = self
            .store
            .list(Namespace::Upload)
            .map_err(|e| format!("upload session list: {:?}", e.kind()))?;
        let mut out = Vec::new();
        for row in listed {
            if !row.record_id.starts_with(&prefix) {
                continue;
            }
            if let Some(record) = self.decode(&row.value) {
                out.push(record);
            }
        }
        Ok(out)
    }

    pub fn remove(&self, ack_id: &str) {
        let _ = self
            .store
            .delete(Namespace::Upload, &self.record_id(ack_id), None);
    }

    fn decode(&self, value: &serde_json::Value) -> Option<UploadSessionRecord> {
        if value.get("v").and_then(|v| v.as_u64()) != Some(1)
            || value.get("userId").and_then(|v| v.as_str()) != Some(self.user_id.as_str())
            || value.get("transport").and_then(|v| v.as_str()) != Some(self.transport.as_str())
        {
            return None;
        }
        Some(UploadSessionRecord {
            ack_id: value.get("ackId")?.as_str()?.to_string(),
            upload_id: value.get("uploadId")?.as_str()?.to_string(),
            server_id: value.get("serverId")?.as_str()?.to_string(),
            channel_id: value.get("channelId")?.as_str()?.to_string(),
            file_name: value.get("fileName")?.as_str()?.to_string(),
            mime: value.get("mime")?.as_str()?.to_string(),
            path: PathBuf::from(value.get("path")?.as_str()?),
            size: value.get("size")?.as_u64()?,
            modified_at_ms: value
                .get("modifiedAtMs")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0),
            file_sha256: value
                .get("fileSha256")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            created_at: value.get("createdAt")?.as_f64()?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drafts::Drafts;

    fn record(ack: &str) -> UploadSessionRecord {
        UploadSessionRecord {
            ack_id: ack.into(),
            upload_id: "up-1".into(),
            server_id: "s1".into(),
            channel_id: "c1".into(),
            file_name: "buyuk.txt".into(),
            mime: "text/plain".into(),
            path: PathBuf::from("/tmp/buyuk.txt"),
            size: 20_000_000,
            modified_at_ms: 90.0,
            file_sha256: "b".repeat(64),
            created_at: 100.0,
        }
    }

    #[test]
    fn sessions_are_account_and_transport_scoped() {
        let drafts = Drafts::in_memory("account").unwrap();
        let store = drafts.shared_store();
        let one = UploadSessions::new(store.clone(), "account", "https://one.example/");
        let two = UploadSessions::new(store.clone(), "account", "https://two.example");
        let other_user = UploadSessions::new(
            Drafts::in_memory("other").unwrap().shared_store(),
            "other",
            "https://one.example",
        );
        one.put(&record("ack-1")).unwrap();
        assert_eq!(one.list().unwrap(), vec![record("ack-1")]);
        assert!(two.list().unwrap().is_empty(), "endpoint isolation");
        assert!(other_user.list().unwrap().is_empty(), "account isolation");
        one.remove("ack-1");
        assert!(one.list().unwrap().is_empty());
    }
}
