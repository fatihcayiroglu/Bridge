//! Port of `local-first/outbox.ts`: the encrypted canonical send outbox.
//!
//! `ackId` stays the idempotency key of the existing message protocol; this
//! module owns only the durable queue snapshot and the decisions about it
//! (validation, ordering, which change wins, what a restart replays).
//!
//! Entries are kept as JSON objects in their original key order: the JS code
//! round-trips unknown fields and compares snapshots with `JSON.stringify`,
//! so a typed struct would change both behaviours. Typed accessors are
//! provided for validated entries.

use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use crate::error::{Error, ErrorKind, Result};
use crate::jscompat::{finite_number, js_number, js_string, utf16_cmp, utf16_len};
use crate::record::Namespace;
use crate::store::{EncryptedLocalStore, Update};

pub const LOCAL_OUTBOX_VERSION: u32 = 1;
pub const LOCAL_OUTBOX_RECORD_ID: &str = "queue";
pub const LOCAL_OUTBOX_MAX_ENTRIES: usize = 100;

/// `OutboxState`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutboxState {
    Queued,
    Sending,
    Failed,
}

impl OutboxState {
    pub fn as_str(self) -> &'static str {
        match self {
            OutboxState::Queued => "queued",
            OutboxState::Sending => "sending",
            OutboxState::Failed => "failed",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "queued" => Some(OutboxState::Queued),
            "sending" => Some(OutboxState::Sending),
            "failed" => Some(OutboxState::Failed),
            _ => None,
        }
    }
}

/// A validated outbox entry (`OutboxEntry`), stored as its JSON object.
#[derive(Debug, Clone, PartialEq)]
pub struct OutboxEntry(Map<String, Value>);

impl OutboxEntry {
    /// Validate an untrusted value for `user_id` (`validLocalOutboxEntry`).
    pub fn from_value(value: Value, user_id: &str) -> Result<Self> {
        if !valid_local_outbox_entry(&value, user_id) {
            return Err(Error::invalid("Invalid local-first outbox entry"));
        }
        match value {
            Value::Object(map) => Ok(Self(map)),
            _ => Err(Error::invalid("Invalid local-first outbox entry")),
        }
    }

    fn str_field(&self, key: &str) -> &str {
        self.0.get(key).and_then(Value::as_str).unwrap_or_default()
    }

    pub fn ack_id(&self) -> &str {
        self.str_field("ackId")
    }

    pub fn user_id(&self) -> &str {
        self.str_field("userId")
    }

    pub fn channel_id(&self) -> &str {
        self.str_field("channelId")
    }

    pub fn server_id(&self) -> &str {
        self.str_field("serverId")
    }

    /// `String(draftKind)` as validated.
    pub fn draft_kind(&self) -> String {
        js_string(self.0.get("draftKind"))
    }

    /// `String(messageType)` as validated.
    pub fn message_type(&self) -> String {
        js_string(self.0.get("messageType"))
    }

    pub fn content(&self) -> &str {
        self.str_field("content")
    }

    pub fn state(&self) -> OutboxState {
        OutboxState::parse(self.str_field("state")).unwrap_or(OutboxState::Queued)
    }

    pub fn created_at(&self) -> f64 {
        finite_number(self.0.get("createdAt")).unwrap_or_default()
    }

    pub fn attempts(&self) -> f64 {
        finite_number(self.0.get("attempts")).unwrap_or_default()
    }

    pub fn last_error(&self) -> Option<&str> {
        self.0.get("lastError").and_then(Value::as_str)
    }

    pub fn as_map(&self) -> &Map<String, Value> {
        &self.0
    }

    pub fn to_value(&self) -> Value {
        Value::Object(self.0.clone())
    }

    /// `{ ...entry, ...patch }`.
    fn patched(&self, patch: &OutboxPatch) -> Map<String, Value> {
        let mut map = self.0.clone();
        if let Some(state) = patch.state {
            map.insert("state".into(), Value::String(state.as_str().into()));
        }
        if let Some(attempts) = patch.attempts {
            map.insert("attempts".into(), Value::Number(js_number(attempts)));
        }
        if let Some(at) = patch.last_attempt_at {
            map.insert("lastAttemptAt".into(), Value::Number(js_number(at)));
        }
        if let Some(error) = &patch.last_error {
            map.insert("lastError".into(), Value::String(error.clone()));
        }
        map
    }
}

/// `Partial<Pick<OutboxEntry, 'state' | 'attempts' | 'lastAttemptAt' | 'lastError'>>`.
/// New keys are appended in this field order.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct OutboxPatch {
    pub state: Option<OutboxState>,
    pub attempts: Option<f64>,
    pub last_attempt_at: Option<f64>,
    pub last_error: Option<String>,
}

impl OutboxPatch {
    /// Parse a JS patch object (vectors, IPC). Unknown keys are refused.
    pub fn from_value(value: &Value) -> Result<Self> {
        let invalid = || Error::invalid("Invalid local-first outbox patch");
        let object = value.as_object().ok_or_else(invalid)?;
        let mut patch = Self::default();
        for (key, item) in object {
            match key.as_str() {
                "state" => {
                    patch.state = Some(
                        item.as_str()
                            .and_then(OutboxState::parse)
                            .ok_or_else(invalid)?,
                    )
                }
                "attempts" => patch.attempts = Some(item.as_f64().ok_or_else(invalid)?),
                "lastAttemptAt" => patch.last_attempt_at = Some(item.as_f64().ok_or_else(invalid)?),
                "lastError" => {
                    patch.last_error = Some(item.as_str().ok_or_else(invalid)?.to_string())
                }
                _ => return Err(invalid()),
            }
        }
        Ok(patch)
    }
}

/// `OutboxChange`.
#[derive(Debug, Clone, PartialEq)]
pub enum OutboxChange {
    Put(OutboxEntry),
    Patch(OutboxPatch),
    Remove,
}

/// Change set keyed by ackId; iteration is insertion order like a JS `Map`.
pub type OutboxChanges = IndexMap<String, OutboxChange>;

fn sort_entries(entries: &mut [OutboxEntry]) {
    entries.sort_by(|a, b| {
        a.created_at()
            .partial_cmp(&b.created_at())
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| utf16_cmp(a.ack_id(), b.ack_id()))
    });
}

/// `applyOutboxChanges`: pure merge of a change set into a queue.
///
/// Returns raw maps: a patch may make an entry invalid, which the caller's
/// normalisation then rejects (as in JS).
fn apply_changes_raw(entries: &[OutboxEntry], changes: &OutboxChanges) -> Vec<RawEntry> {
    let mut result: IndexMap<String, RawEntry> = IndexMap::new();
    for entry in entries {
        result.insert(entry.ack_id().to_string(), RawEntry(entry.0.clone()));
    }
    for (ack_id, change) in changes {
        match change {
            OutboxChange::Put(entry) => {
                result.insert(ack_id.clone(), RawEntry(entry.0.clone()));
            }
            OutboxChange::Patch(patch) => {
                // Another window may already have received the ACK and deleted it.
                if let Some(existing) = result.get_mut(ack_id) {
                    existing.0 = OutboxEntry(existing.0.clone()).patched(patch);
                }
            }
            OutboxChange::Remove => {
                result.shift_remove(ack_id);
            }
        }
    }
    let mut values: Vec<RawEntry> = result.into_values().collect();
    values.sort_by(|a, b| {
        let created = |e: &RawEntry| finite_number(e.0.get("createdAt")).unwrap_or(f64::NAN);
        created(a)
            .partial_cmp(&created(b))
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| utf16_cmp(&js_string(a.0.get("ackId")), &js_string(b.0.get("ackId"))))
    });
    values
}

#[derive(Debug, Clone)]
struct RawEntry(Map<String, Value>);

/// Public form of `applyOutboxChanges` (entries that a patch invalidates are kept as values).
pub fn apply_outbox_changes(entries: &[OutboxEntry], changes: &OutboxChanges) -> Vec<Value> {
    apply_changes_raw(entries, changes)
        .into_iter()
        .map(|raw| Value::Object(raw.0))
        .collect()
}

fn non_empty_string(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::String(s)) if !s.is_empty())
}

fn optional_string(value: Option<&Value>) -> bool {
    matches!(value, None | Some(Value::String(_)))
}

/// `validLocalOutboxEntry`, including its JavaScript coercions.
pub fn valid_local_outbox_entry(value: &Value, expected_user_id: &str) -> bool {
    let Some(entry) = value.as_object() else {
        return false;
    };
    let get = |key: &str| entry.get(key);
    if get("userId").and_then(Value::as_str) != Some(expected_user_id) {
        return false;
    }
    match get("ackId") {
        Some(Value::String(ack)) if !ack.is_empty() && utf16_len(ack) <= 64 => {}
        _ => return false,
    }
    if !non_empty_string(get("channelId")) || !non_empty_string(get("serverId")) {
        return false;
    }
    if get("state")
        .and_then(Value::as_str)
        .and_then(OutboxState::parse)
        .is_none()
    {
        return false;
    }
    // `includes(String(x))`: coercion is deliberate fidelity (["file"] passes).
    if !["normal", "file", "sticker"].contains(&js_string(get("messageType")).as_str()) {
        return false;
    }
    if !["channel", "dm", "gdm"].contains(&js_string(get("draftKind")).as_str()) {
        return false;
    }
    match get("content") {
        Some(Value::String(content)) if utf16_len(content) <= 2000 => {}
        _ => return false,
    }
    match finite_number(get("createdAt")) {
        Some(n) if n >= 0.0 => {}
        _ => return false,
    }
    match finite_number(get("attempts")) {
        Some(n) if n >= 0.0 => {}
        _ => return false,
    }
    if get("lastAttemptAt").is_some() && finite_number(get("lastAttemptAt")).is_none() {
        return false;
    }
    if !optional_string(get("lastError")) || !optional_string(get("replyToId")) {
        return false;
    }
    if let Some(preview) = get("replyPreview") {
        let Some(preview) = preview.as_object() else {
            return false;
        };
        if !non_empty_string(preview.get("_id"))
            || !optional_string(preview.get("displayName"))
            || !optional_string(preview.get("content"))
        {
            return false;
        }
    }
    let message_type = get("messageType").and_then(Value::as_str);
    if message_type == Some("file")
        && (!non_empty_string(get("fileUrl"))
            || !non_empty_string(get("fileName"))
            || !optional_string(get("fileType")))
    {
        return false;
    }
    if message_type == Some("sticker") {
        if !non_empty_string(get("stickerPackId")) || !non_empty_string(get("stickerId")) {
            return false;
        }
        let Some(sticker) = get("stickerSnapshot").and_then(Value::as_object) else {
            return false;
        };
        let is_string = |key: &str| matches!(sticker.get(key), Some(Value::String(_)));
        if !is_string("id")
            || !is_string("packId")
            || !is_string("name")
            || !is_string("url")
            || finite_number(sticker.get("width")).is_none()
            || finite_number(sticker.get("height")).is_none()
        {
            return false;
        }
    }
    true
}

/// `normalize`: bound, validate, de-duplicate and order a queue.
fn normalize(user_id: &str, entries: Vec<Value>) -> Result<Vec<OutboxEntry>> {
    if entries.len() > LOCAL_OUTBOX_MAX_ENTRIES {
        return Err(Error::new(ErrorKind::Full, "Local-first outbox is full"));
    }
    let mut seen = std::collections::HashSet::new();
    let mut result = Vec::with_capacity(entries.len());
    for value in entries {
        let entry = OutboxEntry::from_value(value, user_id)?;
        if !seen.insert(entry.ack_id().to_string()) {
            return Err(Error::invalid("Duplicate local-first outbox ackId"));
        }
        result.push(entry);
    }
    sort_entries(&mut result);
    Ok(result)
}

/// `sameEntries`: `JSON.stringify` equality (key order matters).
fn same_entries(a: &[OutboxEntry], b: &[OutboxEntry]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b)
            .all(|(x, y)| serde_json::to_string(&x.0).ok() == serde_json::to_string(&y.0).ok())
}

fn snapshot_value(entries: &[OutboxEntry]) -> Value {
    json!({
        "v": LOCAL_OUTBOX_VERSION,
        "entries": entries.iter().map(OutboxEntry::to_value).collect::<Vec<_>>(),
    })
}

/// `LegacyOutboxSource`: the old plaintext localStorage queue.
pub trait LegacyOutboxSource {
    fn read(&self, user_id: &str) -> Vec<Value>;
    fn clear(&self, user_id: &str);
}

/// `OutboxMigrationResult['status']`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MigrationStatus {
    AlreadyEncrypted,
    NothingToMigrate,
    Migrated,
    Conflict,
}

impl MigrationStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            MigrationStatus::AlreadyEncrypted => "already-encrypted",
            MigrationStatus::NothingToMigrate => "nothing-to-migrate",
            MigrationStatus::Migrated => "migrated",
            MigrationStatus::Conflict => "conflict",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct MigrationResult {
    pub status: MigrationStatus,
    pub entries: Vec<OutboxEntry>,
}

/// `EncryptedOutboxRepository`.
#[derive(Debug)]
pub struct EncryptedOutboxRepository<'a> {
    user_id: String,
    store: &'a EncryptedLocalStore,
    record_id: String,
}

impl<'a> EncryptedOutboxRepository<'a> {
    pub fn new(user_id: &str, store: &'a EncryptedLocalStore) -> Result<Self> {
        if user_id.is_empty() {
            return Err(Error::invalid("Outbox userId is required"));
        }
        Ok(Self {
            user_id: user_id.to_string(),
            store,
            record_id: LOCAL_OUTBOX_RECORD_ID.to_owned(),
        })
    }

    /// Use a separate encrypted queue for a transport scope, leaving the shared
    /// legacy record and its web-compatible format intact.
    pub fn for_transport(
        user_id: &str,
        store: &'a EncryptedLocalStore,
        transport: &str,
    ) -> Result<Self> {
        let mut repository = Self::new(user_id, store)?;
        let transport = transport.trim_end_matches('/');
        if transport.is_empty() {
            return Err(Error::invalid("Outbox transport is required"));
        }
        repository.record_id = format!(
            "transport-v1-{}",
            crate::crypto::local_digest_hex(transport)
        );
        Ok(repository)
    }

    fn entries_from_snapshot(&self, raw: Option<Value>) -> Result<Vec<OutboxEntry>> {
        let Some(raw) = raw else {
            return Ok(Vec::new());
        };
        let invalid = || Error::invalid("Invalid local-first outbox snapshot");
        let Value::Object(mut snapshot) = raw else {
            return Err(invalid());
        };
        if snapshot.get("v").and_then(Value::as_f64) != Some(f64::from(LOCAL_OUTBOX_VERSION)) {
            return Err(invalid());
        }
        match snapshot.remove("entries") {
            Some(Value::Array(entries)) => normalize(&self.user_id, entries),
            _ => Err(invalid()),
        }
    }

    pub fn read(&self) -> Result<Vec<OutboxEntry>> {
        let raw = self.store.get_json(Namespace::Outbox, &self.record_id)?;
        self.entries_from_snapshot(raw)
    }

    fn update<F>(&self, mut change: F) -> Result<Vec<OutboxEntry>>
    where
        F: FnMut(Vec<OutboxEntry>) -> Result<Vec<Value>>,
    {
        let result = self
            .store
            .update_json(Namespace::Outbox, &self.record_id, |raw| {
                let current = self.entries_from_snapshot(raw)?;
                let next = normalize(&self.user_id, change(current.clone())?)?;
                // A no-op restore or ACK must not replace an already-current snapshot.
                if same_entries(&current, &next) {
                    return Ok(Update::Keep);
                }
                Ok(if next.is_empty() {
                    Update::Delete
                } else {
                    Update::Put(snapshot_value(&next))
                })
            })?;
        self.entries_from_snapshot(result)
    }

    pub fn apply_changes(&self, changes: &OutboxChanges) -> Result<Vec<OutboxEntry>> {
        self.update(|entries| Ok(apply_outbox_changes(&entries, changes)))
    }

    /// Replace the whole queue.
    pub fn write(&self, entries: Vec<Value>) -> Result<Vec<OutboxEntry>> {
        let normalized = normalize(&self.user_id, entries)?;
        if normalized.is_empty() {
            self.store
                .delete(Namespace::Outbox, &self.record_id, None)?;
            return Ok(normalized);
        }
        self.store.put_json(
            Namespace::Outbox,
            &self.record_id,
            &snapshot_value(&normalized),
            self.store.now(),
            None,
        )?;
        Ok(normalized)
    }

    pub fn put(&self, entry: Value) -> Result<Vec<OutboxEntry>> {
        let entry = OutboxEntry::from_value(entry, &self.user_id)?;
        let mut changes = OutboxChanges::new();
        changes.insert(entry.ack_id().to_string(), OutboxChange::Put(entry));
        self.apply_changes(&changes)
    }

    pub fn patch(&self, ack_id: &str, patch: &OutboxPatch) -> Result<Option<OutboxEntry>> {
        let mut changes = OutboxChanges::new();
        changes.insert(ack_id.to_string(), OutboxChange::Patch(patch.clone()));
        let entries = self.update(|current| {
            let next = apply_outbox_changes(&current, &changes);
            let updated = next
                .iter()
                .find(|value| value.get("ackId").and_then(Value::as_str) == Some(ack_id));
            if updated.is_some_and(|value| !valid_local_outbox_entry(value, &self.user_id)) {
                return Err(Error::invalid("Invalid local-first outbox patch"));
            }
            Ok(next)
        })?;
        Ok(entries.into_iter().find(|entry| entry.ack_id() == ack_id))
    }

    /// Patch an existing entry against the current snapshot, including on a CAS retry.
    pub fn patch_if(
        &self,
        ack_id: &str,
        patch: impl Fn(&OutboxEntry) -> Option<OutboxPatch>,
    ) -> Result<bool> {
        let mut patched = false;
        self.update(|entries| {
            patched = false;
            entries
                .into_iter()
                .map(|entry| {
                    if entry.ack_id() == ack_id
                        && let Some(patch) = patch(&entry)
                    {
                        let updated = Value::Object(entry.patched(&patch));
                        if !valid_local_outbox_entry(&updated, &self.user_id) {
                            return Err(Error::invalid("Invalid local-first outbox patch"));
                        }
                        patched = true;
                        return Ok(updated);
                    }
                    Ok(entry.to_value())
                })
                .collect()
        })?;
        Ok(patched)
    }

    pub fn remove(&self, ack_id: &str) -> Result<()> {
        let mut changes = OutboxChanges::new();
        changes.insert(ack_id.to_string(), OutboxChange::Remove);
        self.apply_changes(&changes).map(|_| ())
    }

    /// After a restart it is unknown whether a `sending` entry reached the
    /// server: it becomes `queued` again and is replayed with the SAME ackId.
    pub fn restore_after_restart(&self) -> Result<Vec<OutboxEntry>> {
        self.update(|entries| {
            Ok(entries
                .into_iter()
                .map(|entry| {
                    if entry.state() == OutboxState::Sending {
                        Value::Object(entry.patched(&OutboxPatch {
                            state: Some(OutboxState::Queued),
                            ..OutboxPatch::default()
                        }))
                    } else {
                        entry.to_value()
                    }
                })
                .collect())
        })
    }

    /// `migrateLegacy`: move the plaintext queue into the encrypted store,
    /// refusing to guess when both exist and differ.
    pub fn migrate_legacy(&self, legacy: &dyn LegacyOutboxSource) -> Result<MigrationResult> {
        let encrypted = self.read()?;
        let legacy_entries = normalize(&self.user_id, legacy.read(&self.user_id))?;
        let verify_cleared = || {
            legacy.clear(&self.user_id);
            if legacy.read(&self.user_id).is_empty() {
                Ok(())
            } else {
                Err(Error::new(
                    ErrorKind::Backend,
                    "Legacy outbox cleanup verification failed",
                ))
            }
        };

        if legacy_entries.is_empty() {
            let status = if encrypted.is_empty() {
                MigrationStatus::NothingToMigrate
            } else {
                MigrationStatus::AlreadyEncrypted
            };
            return Ok(MigrationResult {
                status,
                entries: encrypted,
            });
        }

        if !encrypted.is_empty() {
            if same_entries(&encrypted, &legacy_entries) {
                verify_cleared()?;
                return Ok(MigrationResult {
                    status: MigrationStatus::AlreadyEncrypted,
                    entries: encrypted,
                });
            }
            return Ok(MigrationResult {
                status: MigrationStatus::Conflict,
                entries: encrypted,
            });
        }

        // Another window may populate encrypted storage after the first read.
        let written = self.update(|entries| {
            Ok(if entries.is_empty() {
                &legacy_entries
            } else {
                &entries
            }
            .iter()
            .map(OutboxEntry::to_value)
            .collect())
        })?;
        if !same_entries(&written, &legacy_entries) {
            return Ok(MigrationResult {
                status: MigrationStatus::Conflict,
                entries: written,
            });
        }
        let verified = self.read()?;
        if !same_entries(&written, &verified) {
            return Err(Error::new(
                ErrorKind::Backend,
                "Encrypted outbox migration verification failed",
            ));
        }
        verify_cleared()?;
        Ok(MigrationResult {
            status: MigrationStatus::Migrated,
            entries: verified,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::memory_store;
    use std::cell::RefCell;

    fn entry(ack: &str, created: u64) -> Value {
        json!({
            "ackId": ack, "userId": "u1", "channelId": "c1", "serverId": "s1",
            "draftKind": "channel", "messageType": "normal", "content": "hi",
            "createdAt": created, "state": "queued", "attempts": 0
        })
    }

    #[test]
    fn state_and_accessors() {
        for state in [
            OutboxState::Queued,
            OutboxState::Sending,
            OutboxState::Failed,
        ] {
            assert_eq!(OutboxState::parse(state.as_str()), Some(state));
        }
        assert_eq!(OutboxState::parse("x"), None);
        let e = OutboxEntry::from_value(entry("a", 5), "u1").unwrap();
        assert_eq!(e.user_id(), "u1");
        assert_eq!(e.channel_id(), "c1");
        assert_eq!(e.server_id(), "s1");
        assert_eq!(e.draft_kind(), "channel");
        assert_eq!(e.message_type(), "normal");
        assert_eq!(e.content(), "hi");
        assert_eq!(e.attempts(), 0.0);
        assert_eq!(e.last_error(), None);
        assert_eq!(e.as_map().len(), 10);
        assert!(OutboxEntry::from_value(json!([]), "u1").is_err());
        for s in [
            MigrationStatus::AlreadyEncrypted,
            MigrationStatus::NothingToMigrate,
            MigrationStatus::Migrated,
            MigrationStatus::Conflict,
        ] {
            assert!(!s.as_str().is_empty());
        }
    }

    #[test]
    fn patch_parsing() {
        let patch = OutboxPatch::from_value(
            &json!({"state": "failed", "attempts": 2, "lastAttemptAt": 3, "lastError": "x"}),
        )
        .unwrap();
        assert_eq!(patch.state, Some(OutboxState::Failed));
        assert_eq!(patch.last_error.as_deref(), Some("x"));
        for bad in [
            json!([]),
            json!({"state": "nope"}),
            json!({"attempts": "1"}),
            json!({"lastAttemptAt": null}),
            json!({"lastError": 1}),
            json!({"other": 1}),
        ] {
            assert!(OutboxPatch::from_value(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn repository_flow() {
        let (store, _, _) = memory_store("u1");
        assert!(EncryptedOutboxRepository::new("", &store).is_err());
        let repo = EncryptedOutboxRepository::new("u1", &store).unwrap();
        assert!(repo.read().unwrap().is_empty());
        repo.put(entry("b", 2)).unwrap();
        let entries = repo.put(entry("a", 2)).unwrap();
        assert_eq!(
            entries.iter().map(OutboxEntry::ack_id).collect::<Vec<_>>(),
            ["a", "b"]
        );
        let patched = repo
            .patch(
                "a",
                &OutboxPatch {
                    state: Some(OutboxState::Sending),
                    attempts: Some(1.0),
                    ..Default::default()
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(patched.state(), OutboxState::Sending);
        assert_eq!(
            repo.patch("missing", &OutboxPatch::default()).unwrap(),
            None
        );
        let bad = repo.patch(
            "a",
            &OutboxPatch {
                attempts: Some(-1.0),
                ..Default::default()
            },
        );
        assert_eq!(
            bad.unwrap_err().message(),
            "Invalid local-first outbox patch"
        );
        let restored = repo.restore_after_restart().unwrap();
        assert!(restored.iter().all(|e| e.state() == OutboxState::Queued));
        repo.remove("a").unwrap();
        assert_eq!(repo.read().unwrap().len(), 1);
        assert!(repo.put(json!({"ackId": "x"})).is_err());
        assert!(repo.write(vec![]).unwrap().is_empty());
        assert!(repo.read().unwrap().is_empty());
        let many: Vec<Value> = (0..101).map(|i| entry(&format!("k{i}"), i)).collect();
        assert_eq!(repo.write(many).unwrap_err().kind(), ErrorKind::Full);
        assert_eq!(
            repo.write(vec![entry("d", 1), entry("d", 2)])
                .unwrap_err()
                .message(),
            "Duplicate local-first outbox ackId"
        );
        assert_eq!(repo.write(vec![entry("d", 1)]).unwrap().len(), 1);
        store
            .put_json(Namespace::Outbox, "queue", &json!([1]), 1.0, None)
            .unwrap();
        assert_eq!(
            repo.read().unwrap_err().message(),
            "Invalid local-first outbox snapshot"
        );
        store
            .put_json(
                Namespace::Outbox,
                "queue",
                &json!({"v": 2, "entries": []}),
                1.0,
                None,
            )
            .unwrap();
        assert!(repo.read().is_err());
        store
            .put_json(
                Namespace::Outbox,
                "queue",
                &json!({"v": 1, "entries": {}}),
                1.0,
                None,
            )
            .unwrap();
        assert!(repo.read().is_err());
    }

    struct Legacy {
        entries: RefCell<Vec<Value>>,
        sticky: bool,
    }
    impl LegacyOutboxSource for Legacy {
        fn read(&self, _user_id: &str) -> Vec<Value> {
            self.entries.borrow().clone()
        }
        fn clear(&self, _user_id: &str) {
            if !self.sticky {
                self.entries.borrow_mut().clear();
            }
        }
    }

    #[test]
    fn migration_paths() {
        let (store, _, _) = memory_store("u1");
        let repo = EncryptedOutboxRepository::new("u1", &store).unwrap();
        let empty = Legacy {
            entries: RefCell::new(vec![]),
            sticky: false,
        };
        assert_eq!(
            repo.migrate_legacy(&empty).unwrap().status,
            MigrationStatus::NothingToMigrate
        );
        let legacy = Legacy {
            entries: RefCell::new(vec![entry("a", 1)]),
            sticky: false,
        };
        let migrated = repo.migrate_legacy(&legacy).unwrap();
        assert_eq!(migrated.status, MigrationStatus::Migrated);
        assert!(legacy.entries.borrow().is_empty());
        assert_eq!(
            repo.migrate_legacy(&empty).unwrap().status,
            MigrationStatus::AlreadyEncrypted
        );
        let same = Legacy {
            entries: RefCell::new(vec![entry("a", 1)]),
            sticky: false,
        };
        assert_eq!(
            repo.migrate_legacy(&same).unwrap().status,
            MigrationStatus::AlreadyEncrypted
        );
        let sticky = Legacy {
            entries: RefCell::new(vec![entry("a", 1)]),
            sticky: true,
        };
        assert_eq!(
            repo.migrate_legacy(&sticky).unwrap_err().message(),
            "Legacy outbox cleanup verification failed"
        );
        let different = Legacy {
            entries: RefCell::new(vec![entry("b", 1)]),
            sticky: false,
        };
        assert_eq!(
            repo.migrate_legacy(&different).unwrap().status,
            MigrationStatus::Conflict
        );
        repo.write(vec![]).unwrap();
        let sticky_fresh = Legacy {
            entries: RefCell::new(vec![entry("c", 1)]),
            sticky: true,
        };
        assert!(repo.migrate_legacy(&sticky_fresh).is_err());
    }
}
