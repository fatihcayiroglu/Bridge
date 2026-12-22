//! Encrypted draft persistence and copy-verify-delete legacy migration.

use serde::Serialize;
use serde_json::{Value, json};

use crate::error::{Error, ErrorKind, Result};
use crate::jscompat::{
    decode_uri_component, encode_uri_component, finite_number, js_trim, utf16_truncate,
};
use crate::record::{Namespace, serialize_js_number};
use crate::store::{EncryptedLocalStore, Update};

pub const LOCAL_DRAFT_VERSION: u32 = 1;
pub const LOCAL_DRAFT_MAX_AGE_MS: f64 = 7.0 * 24.0 * 60.0 * 60.0 * 1000.0;
pub const LOCAL_DRAFT_MAX_LENGTH: usize = 2000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConversationKind<'a> {
    Channel { server_id: &'a str },
    Dm,
    Gdm,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DraftIdentity<'a> {
    pub user_id: &'a str,
    pub kind: ConversationKind<'a>,
    pub conversation_id: &'a str,
}

pub fn local_draft_record_id(identity: &DraftIdentity<'_>) -> Result<String> {
    if identity.user_id.is_empty() || identity.conversation_id.is_empty() {
        return Err(Error::invalid("Draft identity is incomplete"));
    }
    let (kind, scope) = match identity.kind {
        ConversationKind::Channel { server_id: "" } => {
            return Err(Error::invalid("Channel draft requires serverId"));
        }
        ConversationKind::Channel { server_id } => ("channel", server_id),
        ConversationKind::Dm => ("dm", "dm"),
        ConversationKind::Gdm => ("gdm", "gdm"),
    };
    Ok(format!(
        "{kind}:{}:{}",
        encode_uri_component(scope),
        encode_uri_component(identity.conversation_id)
    ))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDraftSnapshot {
    pub v: u32,
    pub text: String,
    #[serde(serialize_with = "serialize_js_number")]
    pub saved_at: f64,
    pub attachment_pending: bool,
}

impl LocalDraftSnapshot {
    fn new(text: String, saved_at: f64, attachment_pending: bool) -> Self {
        Self {
            v: LOCAL_DRAFT_VERSION,
            text,
            saved_at,
            attachment_pending,
        }
    }

    fn from_value(value: &Value, now: f64) -> Option<Self> {
        let row = value.as_object()?;
        if finite_number(row.get("v"))? != f64::from(LOCAL_DRAFT_VERSION) {
            return None;
        }
        let saved_at = finite_number(row.get("savedAt"))?;
        if saved_at < 0.0 || (saved_at > 0.0 && now - saved_at > LOCAL_DRAFT_MAX_AGE_MS) {
            return None;
        }
        Some(Self::new(
            utf16_truncate(row.get("text")?.as_str()?, LOCAL_DRAFT_MAX_LENGTH),
            saved_at,
            row.get("attachmentPending")?.as_bool()?,
        ))
    }

    fn to_value(&self) -> Value {
        json!(self)
    }

    fn has_content(&self) -> bool {
        self.attachment_pending || !js_trim(&self.text).is_empty()
    }
}

/// The shell owns legacy storage. Make the compare-and-clear operation atomic
/// with other legacy changes so migration cannot discard a newer draft.
pub trait LegacyDraftSource {
    fn read(&self, identity: &DraftIdentity<'_>) -> Result<Option<Value>>;
    fn clear_if_unchanged(&self, identity: &DraftIdentity<'_>, expected: &Value) -> Result<bool>;
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum DraftMigrationStatus {
    AlreadyEncrypted,
    NothingToMigrate,
    Migrated,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DraftMigrationResult {
    pub status: DraftMigrationStatus,
    pub snapshot: Option<LocalDraftSnapshot>,
}

impl DraftMigrationResult {
    fn nothing_to_migrate() -> Self {
        Self {
            status: DraftMigrationStatus::NothingToMigrate,
            snapshot: None,
        }
    }

    fn already_encrypted(snapshot: LocalDraftSnapshot) -> Self {
        Self {
            status: DraftMigrationStatus::AlreadyEncrypted,
            snapshot: Some(snapshot),
        }
    }
}

#[derive(Debug)]
pub struct EncryptedDraftRepository<'a> {
    store: &'a EncryptedLocalStore,
}

impl<'a> EncryptedDraftRepository<'a> {
    pub fn new(store: &'a EncryptedLocalStore) -> Self {
        Self { store }
    }

    fn record_id(&self, identity: &DraftIdentity<'_>) -> Result<String> {
        let record_id = local_draft_record_id(identity)?;
        if identity.user_id != self.store.user_id() {
            return Err(Error::invalid("Draft identity belongs to another account"));
        }
        Ok(record_id)
    }

    pub fn read(
        &self,
        identity: &DraftIdentity<'_>,
        now: f64,
    ) -> Result<Option<LocalDraftSnapshot>> {
        self.read_record(&self.record_id(identity)?, now)
    }

    fn read_record(&self, record_id: &str, now: f64) -> Result<Option<LocalDraftSnapshot>> {
        let raw = self.store.get_json(Namespace::Draft, record_id)?;
        let Some(raw) = raw.filter(|value| !value.is_null()) else {
            return Ok(None);
        };
        if let Some(snapshot) = LocalDraftSnapshot::from_value(&raw, now) {
            return Ok(Some(snapshot));
        }

        // Recheck before removing an invalid draft. A shell may save a newer
        // draft while this read is being decrypted.
        let raw = self
            .store
            .update_json(Namespace::Draft, record_id, |current| {
                Ok(match current {
                    Some(value)
                        if !value.is_null()
                            && LocalDraftSnapshot::from_value(&value, now).is_none() =>
                    {
                        Update::Delete
                    }
                    _ => Update::Keep,
                })
            })?;
        Ok(raw
            .as_ref()
            .and_then(|value| LocalDraftSnapshot::from_value(value, now)))
    }

    pub fn write(
        &self,
        identity: &DraftIdentity<'_>,
        text: &str,
        attachment_pending: bool,
        saved_at: f64,
    ) -> Result<Option<LocalDraftSnapshot>> {
        let record_id = self.record_id(identity)?;
        let snapshot = LocalDraftSnapshot::new(
            utf16_truncate(text, LOCAL_DRAFT_MAX_LENGTH),
            saved_at,
            attachment_pending,
        );
        if !snapshot.has_content() {
            self.store.delete(Namespace::Draft, &record_id, None)?;
            return Ok(None);
        }
        self.store.put_json(
            Namespace::Draft,
            &record_id,
            &snapshot.to_value(),
            saved_at,
            None,
        )?;
        Ok(Some(snapshot))
    }

    pub fn clear(&self, identity: &DraftIdentity<'_>) -> Result<()> {
        self.store
            .delete(Namespace::Draft, &self.record_id(identity)?, None)
    }

    /// Clear only the draft revision accepted by a durable send.
    pub fn clear_revision(
        &self,
        identity: &DraftIdentity<'_>,
        saved_at: f64,
        digest: &str,
        now: f64,
    ) -> Result<()> {
        let record_id = self.record_id(identity)?;
        self.store
            .update_json(Namespace::Draft, &record_id, |raw| {
                let matches = raw
                    .as_ref()
                    .and_then(|value| LocalDraftSnapshot::from_value(value, now))
                    .is_some_and(|draft| {
                        draft.saved_at == saved_at
                            && crate::crypto::local_digest_hex(&draft.text) == digest
                    });
                Ok(if matches {
                    Update::Delete
                } else {
                    Update::Keep
                })
            })?;
        Ok(())
    }

    pub fn channel_conversation_ids(&self, server_id: &str) -> Result<Vec<String>> {
        let prefix = format!("channel:{}:", encode_uri_component(server_id));
        self.store
            .list(Namespace::Draft)?
            .iter()
            .filter_map(|row| {
                row.record_id
                    .strip_prefix(&prefix)
                    .filter(|id| !id.is_empty())
                    .map(|id| {
                        decode_uri_component(id)
                            .ok_or_else(|| Error::new(ErrorKind::Corruption, "URI malformed"))
                    })
            })
            .collect()
    }

    pub fn migrate_legacy(
        &self,
        identity: &DraftIdentity<'_>,
        legacy: &impl LegacyDraftSource,
        now: f64,
    ) -> Result<DraftMigrationResult> {
        let record_id = self.record_id(identity)?;
        if let Some(existing) = self.read_record(&record_id, now)? {
            return Ok(DraftMigrationResult::already_encrypted(existing));
        }
        let Some(candidate) = legacy.read(identity)? else {
            return Ok(DraftMigrationResult::nothing_to_migrate());
        };
        let Some(snapshot) =
            LocalDraftSnapshot::from_value(&candidate, now).filter(LocalDraftSnapshot::has_content)
        else {
            return Ok(DraftMigrationResult::nothing_to_migrate());
        };

        let mut existing = None;
        self.store
            .update_json_at(Namespace::Draft, &record_id, snapshot.saved_at, |current| {
                existing = current
                    .as_ref()
                    .and_then(|value| LocalDraftSnapshot::from_value(value, now));
                Ok(if existing.is_some() {
                    Update::Keep
                } else {
                    Update::Put(snapshot.to_value())
                })
            })?;
        if let Some(existing) = existing {
            return Ok(DraftMigrationResult::already_encrypted(existing));
        }

        let verified = self
            .read_record(&record_id, now)?
            .filter(|value| *value == snapshot)
            .ok_or_else(|| {
                Error::new(
                    ErrorKind::Conflict,
                    "Encrypted draft migration verification failed",
                )
            })?;
        if !legacy.clear_if_unchanged(identity, &candidate)? {
            return Err(Error::new(
                ErrorKind::Conflict,
                "Legacy draft changed during encrypted migration",
            ));
        }
        Ok(DraftMigrationResult {
            status: DraftMigrationStatus::Migrated,
            snapshot: Some(verified),
        })
    }
}
