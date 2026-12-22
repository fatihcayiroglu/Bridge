//! Encrypted, bounded cache of server-confirmed message snapshots.

use std::cmp::Ordering;
use std::collections::HashSet;

use indexmap::IndexMap;
use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::error::{Error, ErrorKind, Result};
use crate::jscompat::{
    encode_uri_component, finite_number, js_string, js_to_number, js_trim, locale_compare, truthy,
    utf16_len,
};
use crate::record::{Namespace, serialize_js_number};
use crate::store::{EncryptedLocalStore, Update};

pub const LOCAL_HISTORY_VERSION: u32 = 1;
pub const LOCAL_HISTORY_MAX_MESSAGES: usize = 200;
pub const LOCAL_HISTORY_MAX_TOMBSTONES: usize = 500;
pub const LOCAL_HISTORY_MAX_AGE_MS: f64 = 30.0 * 24.0 * 60.0 * 60.0 * 1000.0;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryTombstone {
    pub id: String,
    #[serde(serialize_with = "serialize_js_number")]
    pub deleted_at: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistorySnapshot {
    pub v: u32,
    pub channel_id: String,
    #[serde(serialize_with = "serialize_js_number")]
    pub saved_at: f64,
    /// Ordered JSON messages retain additional server fields and field order.
    pub messages: Vec<Value>,
    pub tombstones: Vec<HistoryTombstone>,
}

fn require_id<'a>(input: &'a str, label: &str) -> Result<&'a str> {
    let id = js_trim(input);
    if id.is_empty() {
        return Err(Error::invalid(format!("{label} is required")));
    }
    if utf16_len(id) > 512 {
        return Err(Error::invalid(format!("{label} is too large")));
    }
    Ok(id)
}

pub fn history_record_id(channel_id: &str) -> Result<String> {
    Ok(format!(
        "channel:{}",
        encode_uri_component(require_id(channel_id, "channelId")?)
    ))
}

fn cacheable_message<'a>(
    value: &'a Value,
    channel_id: &str,
) -> Option<(&'a str, &'a Map<String, Value>)> {
    let message = value.as_object()?;
    let id = message.get("_id")?.as_str()?;
    if id.is_empty()
        || utf16_len(id) > 512
        || id.starts_with("pending:")
        || message.get("pending") == Some(&Value::Bool(true))
        || message.get("failed") == Some(&Value::Bool(true))
        || truthy(message.get("deletedAt"))
        || message
            .get("channelId")
            .is_some_and(|channel| js_string(Some(channel)) != channel_id)
    {
        return None;
    }
    Some((id, message))
}

fn number_order(a: f64, b: f64) -> Ordering {
    a.partial_cmp(&b).unwrap_or(Ordering::Equal)
}

fn message_time(message: &Value) -> f64 {
    let time = js_to_number(message.get("createdAt"));
    if time.is_finite() { time } else { 0.0 }
}

fn normalize_messages<'a>(
    channel_id: &str,
    messages: impl IntoIterator<Item = &'a Value>,
    tombstones: &[HistoryTombstone],
) -> Vec<Value> {
    let deleted: HashSet<_> = tombstones.iter().map(|item| item.id.as_str()).collect();
    let mut by_id = IndexMap::new();
    for message in messages {
        if let Some((id, _)) =
            cacheable_message(message, channel_id).filter(|(id, _)| !deleted.contains(id))
        {
            by_id.insert(id, (message_time(message), message));
        }
    }
    let mut rows: Vec<_> = by_id.into_iter().collect();
    rows.sort_by(|(id_a, (time_a, _)), (id_b, (time_b, _))| {
        number_order(*time_a, *time_b).then_with(|| locale_compare(id_a, id_b))
    });
    let omitted = rows.len().saturating_sub(LOCAL_HISTORY_MAX_MESSAGES);
    rows.into_iter()
        .skip(omitted)
        .map(|(_, (_, message))| message.clone())
        .collect()
}

fn tombstone_row(value: &Value) -> Option<(&str, f64)> {
    let id = value.get("id")?.as_str()?;
    let deleted_at = js_to_number(value.get("deletedAt"));
    Some((id, deleted_at))
}

fn normalize_tombstones<'a>(
    values: impl IntoIterator<Item = (&'a str, f64)>,
    now: f64,
) -> Vec<HistoryTombstone> {
    let mut newest: IndexMap<&str, f64> = IndexMap::new();
    for (id, deleted_at) in values {
        if id.is_empty()
            || !deleted_at.is_finite()
            || deleted_at < 0.0
            || now - deleted_at > LOCAL_HISTORY_MAX_AGE_MS
        {
            continue;
        }
        let previous = newest.entry(id).or_insert(0.0);
        *previous = previous.max(deleted_at);
    }
    let mut tombstones: Vec<_> = newest.into_iter().collect();
    tombstones.sort_by(|(id_a, time_a), (id_b, time_b)| {
        number_order(*time_b, *time_a).then_with(|| locale_compare(id_a, id_b))
    });
    tombstones
        .into_iter()
        .take(LOCAL_HISTORY_MAX_TOMBSTONES)
        .map(|(id, deleted_at)| HistoryTombstone {
            id: id.to_string(),
            deleted_at,
        })
        .collect()
}

fn new_snapshot(
    channel_id: &str,
    messages: Vec<Value>,
    tombstones: Vec<HistoryTombstone>,
    saved_at: f64,
) -> LocalHistorySnapshot {
    LocalHistorySnapshot {
        v: LOCAL_HISTORY_VERSION,
        channel_id: channel_id.to_string(),
        saved_at,
        messages,
        tombstones,
    }
}

fn invalid_snapshot() -> Error {
    Error::new(
        ErrorKind::Corruption,
        "Invalid local-first history snapshot",
    )
}

fn validate_snapshot(
    value: &Value,
    channel_id: &str,
    now: f64,
) -> Result<Option<LocalHistorySnapshot>> {
    if finite_number(value.get("v")) != Some(f64::from(LOCAL_HISTORY_VERSION))
        || value.get("channelId").and_then(Value::as_str) != Some(channel_id)
    {
        return Err(invalid_snapshot());
    }
    let saved_at = finite_number(value.get("savedAt")).ok_or_else(invalid_snapshot)?;
    let messages = value
        .get("messages")
        .and_then(Value::as_array)
        .ok_or_else(invalid_snapshot)?;
    let tombstones = value
        .get("tombstones")
        .and_then(Value::as_array)
        .ok_or_else(invalid_snapshot)?;
    if saved_at < 0.0 || now - saved_at > LOCAL_HISTORY_MAX_AGE_MS {
        return Ok(None);
    }
    let tombstones = normalize_tombstones(tombstones.iter().filter_map(tombstone_row), now);
    let messages = normalize_messages(channel_id, messages, &tombstones);
    Ok(Some(new_snapshot(
        channel_id, messages, tombstones, saved_at,
    )))
}

/// Largest server page the cache accepts in one write.
pub const HISTORY_PAGE_MAX_MESSAGES: usize = LOCAL_HISTORY_MAX_MESSAGES;

/// One `GET /channels/:cid/messages` page as the server sends it
/// (`{messages, hasMore, prevCursor, ...}`, oldest to newest), validated
/// before it reaches the cache. Shells pass the raw JSON (bridge-api keeps
/// every message's raw map), so no shell type leaks into this crate.
#[derive(Debug, Clone, PartialEq)]
pub struct ServerHistoryPage {
    pub messages: Vec<Value>,
    pub has_more: bool,
    /// Opaque cursor for the next older page, if the server sent one.
    pub prev_cursor: Option<String>,
}

fn invalid_page() -> Error {
    Error::invalid("Invalid server history page")
}

/// Some routes send only `id`; the cache keys messages by `_id`.
fn with_server_id(message: &Value) -> Value {
    let mut message = message.clone();
    let id = message
        .get("id")
        .filter(|_| message.get("_id").is_none())
        .cloned();
    if let (Some(id @ Value::String(_)), Some(map)) = (id, message.as_object_mut()) {
        map.insert("_id".to_string(), id);
    }
    message
}

impl ServerHistoryPage {
    pub fn from_value(page: &Value) -> Result<Self> {
        let page = page.as_object().ok_or_else(invalid_page)?;
        let messages = page
            .get("messages")
            .and_then(Value::as_array)
            .ok_or_else(invalid_page)?;
        if messages.len() > HISTORY_PAGE_MAX_MESSAGES {
            return Err(Error::new(
                ErrorKind::Full,
                "Server history page is too large",
            ));
        }
        let has_more = match page.get("hasMore") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(flag)) => *flag,
            Some(_) => return Err(invalid_page()),
        };
        let prev_cursor = match page.get("prevCursor") {
            None | Some(Value::Null) => None,
            Some(Value::String(cursor)) => Some(require_id(cursor, "prevCursor")?.to_string()),
            Some(_) => return Err(invalid_page()),
        };
        Ok(Self {
            messages: messages.iter().map(with_server_id).collect(),
            has_more,
            prev_cursor,
        })
    }
}

/// Where a server page belongs in the cached timeline.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PagePosition {
    /// The newest page (channel open, reconnect): replaces cached messages
    /// and keeps tombstones.
    Latest,
    /// An older page fetched with `prevCursor`: merged into the cache.
    Older,
}

/// Cached messages served while offline, oldest to newest.
#[derive(Debug, Clone, PartialEq)]
pub struct HistoryWindow {
    pub messages: Vec<Value>,
    /// The cache holds messages older than `messages[0]`.
    pub has_older: bool,
}

#[derive(Debug)]
pub struct EncryptedHistoryRepository<'a> {
    store: &'a EncryptedLocalStore,
}

impl<'a> EncryptedHistoryRepository<'a> {
    pub fn new(store: &'a EncryptedLocalStore) -> Self {
        Self { store }
    }

    pub fn read(&self, channel_id: &str, now: f64) -> Result<Option<LocalHistorySnapshot>> {
        let channel_id = require_id(channel_id, "channelId")?;
        let record_id = history_record_id(channel_id)?;
        let raw = self.store.get_json(Namespace::History, &record_id)?;
        let Some(raw) = raw.filter(|value| !value.is_null()) else {
            return Ok(None);
        };
        let current = validate_snapshot(&raw, channel_id, now)?;
        if current.is_some() {
            return Ok(current);
        }
        self.mutate(channel_id, &record_id, now, |_| None)
    }

    /// Apply the operation against the latest record to keep a concurrent
    /// reload, edit or append from overwriting another writer's tombstone.
    fn mutate(
        &self,
        channel_id: &str,
        record_id: &str,
        now: f64,
        mut next: impl FnMut(Option<&LocalHistorySnapshot>) -> Option<LocalHistorySnapshot>,
    ) -> Result<Option<LocalHistorySnapshot>> {
        let mut result = None;
        self.store
            .update_json_at(Namespace::History, record_id, now, |raw| {
                let raw = raw.filter(|value| !value.is_null());
                let current = match &raw {
                    Some(value) => validate_snapshot(value, channel_id, now)?,
                    None => None,
                };
                if let Some(snapshot) = next(current.as_ref()) {
                    let value = json!(&snapshot);
                    result = Some(snapshot);
                    return Ok(Update::Put(value));
                }
                let expired = current.is_none() && raw.is_some();
                result = current;
                Ok(if expired {
                    Update::Delete
                } else {
                    Update::Keep
                })
            })?;
        Ok(result)
    }

    fn write_messages(
        &self,
        channel_id: &str,
        incoming: &[Value],
        include_current: bool,
        now: f64,
    ) -> Result<LocalHistorySnapshot> {
        let channel_id = require_id(channel_id, "channelId")?;
        self.mutate(
            channel_id,
            &history_record_id(channel_id)?,
            now,
            |current| {
                let tombstones = current
                    .map(|snapshot| snapshot.tombstones.clone())
                    .unwrap_or_default();
                let existing = current
                    .filter(|_| include_current)
                    .map_or(&[][..], |snapshot| &snapshot.messages);
                let messages =
                    normalize_messages(channel_id, existing.iter().chain(incoming), &tombstones);
                Some(new_snapshot(channel_id, messages, tombstones, now))
            },
        )
        .map(|snapshot| snapshot.expect("a server history write always creates a snapshot"))
    }

    pub fn replace_from_server(
        &self,
        channel_id: &str,
        messages: &[Value],
        now: f64,
    ) -> Result<LocalHistorySnapshot> {
        self.write_messages(channel_id, messages, false, now)
    }

    pub fn merge_older(
        &self,
        channel_id: &str,
        messages: &[Value],
        now: f64,
    ) -> Result<LocalHistorySnapshot> {
        self.write_messages(channel_id, messages, true, now)
    }

    pub fn append(
        &self,
        channel_id: &str,
        message: &Value,
        now: f64,
    ) -> Result<Option<LocalHistorySnapshot>> {
        let channel_id = require_id(channel_id, "channelId")?;
        let Some((id, _)) = cacheable_message(message, channel_id) else {
            return self.read(channel_id, now);
        };
        self.mutate(
            channel_id,
            &history_record_id(channel_id)?,
            now,
            |current| {
                let tombstones = current
                    .map(|snapshot| snapshot.tombstones.clone())
                    .unwrap_or_default();
                if tombstones.iter().any(|item| item.id == id) {
                    return None;
                }
                let existing = current.map_or(&[][..], |snapshot| &snapshot.messages);
                let messages =
                    normalize_messages(channel_id, existing.iter().chain([message]), &tombstones);
                Some(new_snapshot(channel_id, messages, tombstones, now))
            },
        )
    }

    pub fn update(
        &self,
        channel_id: &str,
        message: &Value,
        now: f64,
    ) -> Result<Option<LocalHistorySnapshot>> {
        let channel_id = require_id(channel_id, "channelId")?;
        let Some((id, patch)) = cacheable_message(message, channel_id) else {
            return self.read(channel_id, now);
        };
        self.mutate(
            channel_id,
            &history_record_id(channel_id)?,
            now,
            |current| {
                let current = current?;
                let mut messages = current.messages.clone();
                let original = messages
                    .iter_mut()
                    .find(|row| row["_id"].as_str() == Some(id))?;
                let original = original
                    .as_object_mut()
                    .expect("normalized history messages are JSON objects");
                original.extend(patch.clone());
                let messages = normalize_messages(channel_id, &messages, &current.tombstones);
                Some(new_snapshot(
                    channel_id,
                    messages,
                    current.tombstones.clone(),
                    now,
                ))
            },
        )
    }

    pub fn tombstone(
        &self,
        channel_id: &str,
        message_id: &str,
        deleted_at: f64,
    ) -> Result<LocalHistorySnapshot> {
        let channel_id = require_id(channel_id, "channelId")?;
        let message_id = require_id(message_id, "messageId")?;
        self.mutate(
            channel_id,
            &history_record_id(channel_id)?,
            deleted_at,
            |current| {
                let previous = current.map_or(&[][..], |snapshot| &snapshot.tombstones);
                let tombstones = normalize_tombstones(
                    previous
                        .iter()
                        .map(|row| (row.id.as_str(), row.deleted_at))
                        .chain([(message_id, deleted_at)]),
                    deleted_at,
                );
                let existing = current.map_or(&[][..], |snapshot| &snapshot.messages);
                let messages = normalize_messages(
                    channel_id,
                    existing
                        .iter()
                        .filter(|row| row["_id"].as_str() != Some(message_id)),
                    &tombstones,
                );
                Some(new_snapshot(channel_id, messages, tombstones, deleted_at))
            },
        )
        .map(|snapshot| snapshot.expect("a tombstone write always creates a snapshot"))
    }

    pub fn list_all(&self, now: f64) -> Result<Vec<LocalHistorySnapshot>> {
        let mut snapshots = Vec::new();
        for row in self.store.list(Namespace::History)? {
            if !row.value.is_object() {
                return Err(invalid_snapshot());
            }
            let channel_id = row.value["channelId"]
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or_else(|| {
                    Error::new(ErrorKind::Corruption, "Invalid local-first history channel")
                })?;
            if row.record_id != history_record_id(channel_id)? {
                return Err(Error::new(
                    ErrorKind::Corruption,
                    "Local-first history record id mismatch",
                ));
            }
            let mut snapshot = validate_snapshot(&row.value, channel_id, now)?;
            if snapshot.is_none() {
                snapshot = self.mutate(channel_id, &row.record_id, now, |_| None)?;
            }
            snapshots.extend(snapshot);
        }
        snapshots.sort_by(|a, b| {
            number_order(b.saved_at, a.saved_at)
                .then_with(|| locale_compare(&a.channel_id, &b.channel_id))
        });
        Ok(snapshots)
    }

    /// Cache a validated server page.
    pub fn apply_page(
        &self,
        channel_id: &str,
        page: &ServerHistoryPage,
        position: PagePosition,
        now: f64,
    ) -> Result<LocalHistorySnapshot> {
        let older = position == PagePosition::Older;
        self.write_messages(channel_id, &page.messages, older, now)
    }

    /// Offline pagination: up to `limit` cached messages older than the
    /// message `before` (the newest ones when `None`). An unknown `before`
    /// is `NotFound`, so the shell asks the server instead of concluding
    /// there is nothing older.
    pub fn read_before(
        &self,
        channel_id: &str,
        before: Option<&str>,
        limit: usize,
        now: f64,
    ) -> Result<HistoryWindow> {
        if limit == 0 || limit > LOCAL_HISTORY_MAX_MESSAGES {
            return Err(Error::invalid("History window limit is out of range"));
        }
        let messages = self
            .read(channel_id, now)?
            .map(|snapshot| snapshot.messages)
            .unwrap_or_default();
        let end = match before {
            None => messages.len(),
            Some(id) => messages
                .iter()
                .position(|message| message["_id"].as_str() == Some(id))
                .ok_or_else(|| {
                    Error::new(ErrorKind::NotFound, "Message is not in the local history")
                })?,
        };
        let start = end.saturating_sub(limit);
        Ok(HistoryWindow {
            messages: messages[start..end].to_vec(),
            has_older: start > 0,
        })
    }

    pub fn clear_channel(&self, channel_id: &str) -> Result<()> {
        self.store
            .delete(Namespace::History, &history_record_id(channel_id)?, None)
    }
}
