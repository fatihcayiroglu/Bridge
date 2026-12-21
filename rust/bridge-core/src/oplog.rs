//! Port of `local-first/operation-log.ts`: the encrypted log of non-send
//! message mutations (edit, delete, reaction desired-state).
//!
//! Message SEND is deliberately not an operation here: the outbox is its only
//! replay owner. Normalisation reproduces the JS `String(x)`/`Number(x)`
//! coercions so a record written by either implementation is accepted or
//! rejected identically.

use serde_json::{Map, Value};

use crate::error::{Error, ErrorKind, Result};
use crate::jscompat::{
    is_safe_integer, js_number, js_string, js_string_or_empty, js_to_number, js_trim, truthy,
    utf16_cmp, utf16_len, utf16_truncate,
};
use crate::record::Namespace;
use crate::store::EncryptedLocalStore;

pub const LOCAL_OPLOG_VERSION: u32 = 1;
pub const LOCAL_OPLOG_MAX_ACTIVE: usize = 200;
pub const LOCAL_OPLOG_MAX_TOTAL: usize = 500;
pub const LOCAL_OPLOG_TERMINAL_RETENTION_MS: f64 = 7.0 * 24.0 * 60.0 * 60.0 * 1000.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OperationKind {
    EditMessage,
    DeleteMessage,
    ReactionState,
}

impl OperationKind {
    pub fn as_str(self) -> &'static str {
        match self {
            OperationKind::EditMessage => "edit-message",
            OperationKind::DeleteMessage => "delete-message",
            OperationKind::ReactionState => "reaction-state",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "edit-message" => Some(OperationKind::EditMessage),
            "delete-message" => Some(OperationKind::DeleteMessage),
            "reaction-state" => Some(OperationKind::ReactionState),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OperationState {
    Queued,
    Sending,
    Applied,
    Rejected,
    Superseded,
}

impl OperationState {
    pub fn as_str(self) -> &'static str {
        match self {
            OperationState::Queued => "queued",
            OperationState::Sending => "sending",
            OperationState::Applied => "applied",
            OperationState::Rejected => "rejected",
            OperationState::Superseded => "superseded",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "queued" => Some(OperationState::Queued),
            "sending" => Some(OperationState::Sending),
            "applied" => Some(OperationState::Applied),
            "rejected" => Some(OperationState::Rejected),
            "superseded" => Some(OperationState::Superseded),
            _ => None,
        }
    }

    pub fn is_active(self) -> bool {
        matches!(self, OperationState::Queued | OperationState::Sending)
    }

    pub fn is_terminal(self) -> bool {
        !self.is_active()
    }
}

/// Normalised payload.
#[derive(Debug, Clone, PartialEq)]
pub enum OperationPayload {
    Edit { content: String, base_version: f64 },
    Delete { reason: Option<String> },
    Reaction { emoji: String, desired: bool },
}

impl OperationPayload {
    pub fn to_value(&self) -> Value {
        let mut map = Map::new();
        match self {
            OperationPayload::Edit {
                content,
                base_version,
            } => {
                map.insert("content".into(), Value::String(content.clone()));
                map.insert(
                    "baseVersion".into(),
                    Value::Number(js_number(*base_version)),
                );
            }
            OperationPayload::Delete { reason } => {
                if let Some(reason) = reason {
                    map.insert("reason".into(), Value::String(reason.clone()));
                }
            }
            OperationPayload::Reaction { emoji, desired } => {
                map.insert("emoji".into(), Value::String(emoji.clone()));
                map.insert("desired".into(), Value::Bool(*desired));
            }
        }
        Value::Object(map)
    }
}

/// `LocalOperation` after `normalizeOperation`.
#[derive(Debug, Clone, PartialEq)]
pub struct LocalOperation {
    pub op_id: String,
    pub user_id: String,
    pub channel_id: String,
    pub target_id: String,
    pub kind: OperationKind,
    pub state: OperationState,
    pub payload: OperationPayload,
    pub created_at: f64,
    pub updated_at: f64,
    pub attempts: f64,
    pub last_error: Option<String>,
    pub superseded_by: Option<String>,
}

impl LocalOperation {
    /// The persisted JSON, key order identical to the JS object literal.
    pub fn to_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("v".into(), Value::from(LOCAL_OPLOG_VERSION));
        map.insert("opId".into(), Value::String(self.op_id.clone()));
        map.insert("userId".into(), Value::String(self.user_id.clone()));
        map.insert("channelId".into(), Value::String(self.channel_id.clone()));
        map.insert("targetId".into(), Value::String(self.target_id.clone()));
        map.insert("kind".into(), Value::String(self.kind.as_str().into()));
        map.insert("state".into(), Value::String(self.state.as_str().into()));
        map.insert("payload".into(), self.payload.to_value());
        map.insert(
            "createdAt".into(),
            Value::Number(js_number(self.created_at)),
        );
        map.insert(
            "updatedAt".into(),
            Value::Number(js_number(self.updated_at)),
        );
        map.insert("attempts".into(), Value::Number(js_number(self.attempts)));
        if let Some(error) = &self.last_error {
            map.insert("lastError".into(), Value::String(error.clone()));
        }
        if let Some(by) = &self.superseded_by {
            map.insert("supersededBy".into(), Value::String(by.clone()));
        }
        Value::Object(map)
    }

    /// `normalizeOperation` on an untrusted value.
    pub fn from_value(value: &Value) -> Result<Self> {
        let get = |key: &str| value.get(key);
        let kind = get("kind")
            .and_then(Value::as_str)
            .and_then(OperationKind::parse)
            .ok_or_else(|| Error::invalid("Operation kind is invalid"))?;
        let state = get("state")
            .and_then(Value::as_str)
            .and_then(OperationState::parse)
            .ok_or_else(|| Error::invalid("Operation state is invalid"))?;
        let created_at = js_to_number(get("createdAt"));
        let updated_at = js_to_number(get("updatedAt"));
        let attempts = js_to_number(get("attempts"));
        if !created_at.is_finite()
            || created_at < 0.0
            || !updated_at.is_finite()
            || updated_at < created_at
            || !is_safe_integer(attempts)
            || attempts < 0.0
        {
            return Err(Error::invalid("Operation timestamps/attempts are invalid"));
        }
        let op_id = required(get("opId"), "opId", 128)?;
        let user_id = required(get("userId"), "userId", 512)?;
        let channel_id = required(get("channelId"), "channelId", 512)?;
        let target_id = required(get("targetId"), "targetId", 512)?;
        let payload = normalize_payload(kind, get("payload"))?;
        let last_error =
            truthy(get("lastError")).then(|| utf16_truncate(&js_string(get("lastError")), 500));
        let superseded_by = if truthy(get("supersededBy")) {
            Some(required(get("supersededBy"), "supersededBy", 128)?)
        } else {
            None
        };
        Ok(Self {
            op_id,
            user_id,
            channel_id,
            target_id,
            kind,
            state,
            payload,
            created_at,
            updated_at,
            attempts: attempts + 0.0,
            last_error,
            superseded_by,
        })
    }

    fn desired_key(&self) -> String {
        match &self.payload {
            OperationPayload::Reaction { emoji, .. } => format!(
                "{}|{}|{}|{}",
                self.kind.as_str(),
                self.channel_id,
                self.target_id,
                emoji
            ),
            _ => format!(
                "{}|{}|{}",
                self.kind.as_str(),
                self.channel_id,
                self.target_id
            ),
        }
    }

    fn same_identity_and_payload(&self, other: &Self) -> bool {
        self.op_id == other.op_id
            && self.user_id == other.user_id
            && self.channel_id == other.channel_id
            && self.target_id == other.target_id
            && self.kind == other.kind
            && serde_json::to_string(&self.payload.to_value()).ok()
                == serde_json::to_string(&other.payload.to_value()).ok()
    }
}

/// `required(String(value ?? ''), label, max)`.
fn required(value: Option<&Value>, label: &str, max: usize) -> Result<String> {
    let text = js_string_or_empty(value);
    let normalized = js_trim(&text);
    if normalized.is_empty() {
        return Err(Error::invalid(format!("{label} is required")));
    }
    if utf16_len(normalized) > max {
        return Err(Error::invalid(format!("{label} is too large")));
    }
    Ok(normalized.to_string())
}

fn normalize_payload(kind: OperationKind, payload: Option<&Value>) -> Result<OperationPayload> {
    let Some(Value::Object(payload)) = payload else {
        return Err(Error::invalid("Operation payload is invalid"));
    };
    match kind {
        OperationKind::EditMessage => {
            let content = js_string_or_empty(payload.get("content"));
            let base_version = js_to_number(payload.get("baseVersion"));
            if js_trim(&content).is_empty()
                || utf16_len(&content) > 2000
                || !is_safe_integer(base_version)
                || base_version < 0.0
            {
                return Err(Error::invalid("Edit payload is invalid"));
            }
            Ok(OperationPayload::Edit {
                content,
                base_version: base_version + 0.0,
            })
        }
        OperationKind::DeleteMessage => {
            let Some(raw) = payload.get("reason") else {
                return Ok(OperationPayload::Delete { reason: None });
            };
            let text = js_string(Some(raw));
            let reason = js_trim(&text);
            if utf16_len(reason) > 200 {
                return Err(Error::invalid("Delete reason is too large"));
            }
            Ok(OperationPayload::Delete {
                reason: (!reason.is_empty()).then(|| reason.to_string()),
            })
        }
        OperationKind::ReactionState => {
            let text = js_string_or_empty(payload.get("emoji"));
            let emoji = js_trim(&text);
            match payload.get("desired") {
                Some(Value::Bool(desired)) if !emoji.is_empty() && utf16_len(emoji) <= 10 => {
                    Ok(OperationPayload::Reaction {
                        emoji: emoji.to_string(),
                        desired: *desired,
                    })
                }
                _ => Err(Error::invalid("Reaction payload is invalid")),
            }
        }
    }
}

/// `transitionAllowed`.
pub fn transition_allowed(from: OperationState, to: OperationState) -> bool {
    use OperationState::*;
    if from == to {
        return true;
    }
    match from {
        // queued -> applied: a late authoritative confirmation racing a local re-queue.
        Queued => matches!(to, Sending | Applied | Rejected | Superseded),
        Sending => matches!(to, Queued | Applied | Rejected | Superseded),
        _ => false,
    }
}

/// `NewLocalOperation`. `payload` is the untrusted UI payload.
#[derive(Debug, Clone, PartialEq)]
pub struct NewLocalOperation {
    pub op_id: String,
    pub user_id: String,
    pub channel_id: String,
    pub target_id: String,
    pub kind: OperationKind,
    pub payload: Value,
    pub created_at: Option<f64>,
}

/// Optional fields of a transition.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TransitionPatch {
    pub last_error: Option<String>,
    pub superseded_by: Option<String>,
    pub increment_attempts: bool,
}

/// `EncryptedOperationLog`.
#[derive(Debug)]
pub struct EncryptedOperationLog<'a> {
    user_id: String,
    store: &'a EncryptedLocalStore,
}

impl<'a> EncryptedOperationLog<'a> {
    pub fn new(user_id: &str, store: &'a EncryptedLocalStore) -> Result<Self> {
        required(Some(&Value::String(user_id.into())), "userId", 512)?;
        Ok(Self {
            user_id: user_id.to_string(),
            store,
        })
    }

    fn all(&self) -> Result<Vec<LocalOperation>> {
        let mut rows = Vec::new();
        for row in self.store.list(Namespace::Oplog)? {
            let operation = LocalOperation::from_value(&row.value)?;
            if operation.user_id == self.user_id {
                rows.push(operation);
            }
        }
        rows.sort_by(|a, b| {
            a.created_at
                .partial_cmp(&b.created_at)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| utf16_cmp(&a.op_id, &b.op_id))
        });
        Ok(rows)
    }

    pub fn get(&self, op_id: &str) -> Result<Option<LocalOperation>> {
        let id = required(Some(&Value::String(op_id.into())), "opId", 128)?;
        let Some(raw) = self.store.get_json(Namespace::Oplog, &id)? else {
            return Ok(None);
        };
        let operation = LocalOperation::from_value(&raw)?;
        if operation.user_id != self.user_id {
            return Err(Error::invalid("Operation account mismatch"));
        }
        Ok(Some(operation))
    }

    pub fn list_active(&self) -> Result<Vec<LocalOperation>> {
        Ok(self
            .all()?
            .into_iter()
            .filter(|op| op.state.is_active())
            .collect())
    }

    pub fn list_all(&self) -> Result<Vec<LocalOperation>> {
        self.all()
    }

    /// Drop expired/overflowing terminal rows; returns the rows that remain.
    pub fn compact(&self, now: f64) -> Result<Vec<LocalOperation>> {
        let rows = self.all()?;
        let active_count = rows.iter().filter(|op| op.state.is_active()).count();
        let mut terminal: Vec<&LocalOperation> =
            rows.iter().filter(|op| op.state.is_terminal()).collect();
        terminal.sort_by(|a, b| {
            b.updated_at
                .partial_cmp(&a.updated_at)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        let keep: Vec<String> = terminal
            .iter()
            .filter(|op| now - op.updated_at <= LOCAL_OPLOG_TERMINAL_RETENTION_MS)
            .take(LOCAL_OPLOG_MAX_TOTAL.saturating_sub(active_count))
            .map(|op| op.op_id.clone())
            .collect();
        for op in &terminal {
            if !keep.contains(&op.op_id) {
                self.store.delete(Namespace::Oplog, &op.op_id, None)?;
            }
        }
        Ok(rows
            .into_iter()
            .filter(|op| op.state.is_active() || keep.contains(&op.op_id))
            .collect())
    }

    pub fn enqueue(&self, input: &NewLocalOperation, now: f64) -> Result<LocalOperation> {
        if input.user_id != self.user_id {
            return Err(Error::invalid("Operation account mismatch"));
        }
        let active: Vec<LocalOperation> = self
            .compact(now)?
            .into_iter()
            .filter(|op| op.state.is_active())
            .collect();
        let existing = self.get(&input.op_id)?;
        let mut raw = Map::new();
        raw.insert("v".into(), Value::from(LOCAL_OPLOG_VERSION));
        raw.insert("opId".into(), Value::String(input.op_id.clone()));
        raw.insert("userId".into(), Value::String(input.user_id.clone()));
        raw.insert("channelId".into(), Value::String(input.channel_id.clone()));
        raw.insert("targetId".into(), Value::String(input.target_id.clone()));
        raw.insert("kind".into(), Value::String(input.kind.as_str().into()));
        raw.insert("state".into(), Value::String("queued".into()));
        raw.insert("payload".into(), input.payload.clone());
        raw.insert(
            "createdAt".into(),
            Value::Number(js_number(input.created_at.unwrap_or(now))),
        );
        raw.insert("updatedAt".into(), Value::Number(js_number(now)));
        raw.insert("attempts".into(), Value::from(0));
        let candidate = LocalOperation::from_value(&Value::Object(raw))?;

        if let Some(existing) = existing {
            if !existing.same_identity_and_payload(&candidate) {
                return Err(Error::new(ErrorKind::Conflict, "Operation id collision"));
            }
            return Ok(existing);
        }
        if active.len() >= LOCAL_OPLOG_MAX_ACTIVE {
            return Err(Error::new(
                ErrorKind::Full,
                "Local-first operation log is full",
            ));
        }
        // Desired-state operations collapse only QUEUED predecessors.
        let key = candidate.desired_key();
        for previous in &active {
            if previous.op_id != candidate.op_id
                && previous.desired_key() == key
                && previous.state == OperationState::Queued
            {
                self.transition(
                    &previous.op_id,
                    OperationState::Superseded,
                    &TransitionPatch {
                        superseded_by: Some(candidate.op_id.clone()),
                        ..TransitionPatch::default()
                    },
                    now,
                )?;
            }
        }
        self.store.put_json(
            Namespace::Oplog,
            &candidate.op_id,
            &candidate.to_value(),
            now,
            None,
        )?;
        Ok(candidate)
    }

    pub fn transition(
        &self,
        op_id: &str,
        state: OperationState,
        patch: &TransitionPatch,
        now: f64,
    ) -> Result<LocalOperation> {
        let current = self
            .get(op_id)?
            .ok_or_else(|| Error::new(ErrorKind::NotFound, "Operation not found"))?;
        if !transition_allowed(current.state, state) {
            return Err(Error::new(
                ErrorKind::Conflict,
                format!(
                    "Invalid operation transition: {} -> {}",
                    current.state.as_str(),
                    state.as_str()
                ),
            ));
        }
        let Value::Object(mut raw) = current.to_value() else {
            unreachable!("operations serialise to objects")
        };
        raw.insert("state".into(), Value::String(state.as_str().into()));
        raw.insert(
            "updatedAt".into(),
            Value::Number(js_number(now.max(current.updated_at))),
        );
        let increment = if patch.increment_attempts { 1.0 } else { 0.0 };
        raw.insert(
            "attempts".into(),
            Value::Number(js_number(current.attempts + increment)),
        );
        if let Some(error) = &patch.last_error {
            raw.insert(
                "lastError".into(),
                Value::String(utf16_truncate(error, 500)),
            );
        } else if state == OperationState::Applied {
            raw.shift_remove("lastError");
        }
        if let Some(by) = patch.superseded_by.as_ref().filter(|by| !by.is_empty()) {
            raw.insert("supersededBy".into(), Value::String(by.clone()));
        }
        let next = LocalOperation::from_value(&Value::Object(raw))?;
        self.store.put_json(
            Namespace::Oplog,
            &next.op_id,
            &next.to_value(),
            next.updated_at,
            None,
        )?;
        Ok(next)
    }

    pub fn remove_terminal(&self, op_id: &str) -> Result<()> {
        let Some(current) = self.get(op_id)? else {
            return Ok(());
        };
        if current.state.is_active() {
            return Err(Error::new(
                ErrorKind::Conflict,
                "Active operation cannot be discarded",
            ));
        }
        self.store.delete(Namespace::Oplog, op_id, None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::memory_store;
    use serde_json::json;

    fn new_op(id: &str, kind: OperationKind, payload: Value) -> NewLocalOperation {
        NewLocalOperation {
            op_id: id.into(),
            user_id: "u1".into(),
            channel_id: "c1".into(),
            target_id: "m1".into(),
            kind,
            payload,
            created_at: None,
        }
    }

    #[test]
    fn enums() {
        for k in [
            OperationKind::EditMessage,
            OperationKind::DeleteMessage,
            OperationKind::ReactionState,
        ] {
            assert_eq!(OperationKind::parse(k.as_str()), Some(k));
        }
        assert_eq!(OperationKind::parse("x"), None);
        for s in [
            OperationState::Queued,
            OperationState::Sending,
            OperationState::Applied,
            OperationState::Rejected,
            OperationState::Superseded,
        ] {
            assert_eq!(OperationState::parse(s.as_str()), Some(s));
        }
        assert_eq!(OperationState::parse("x"), None);
        assert!(transition_allowed(
            OperationState::Applied,
            OperationState::Applied
        ));
        assert!(!transition_allowed(
            OperationState::Rejected,
            OperationState::Queued
        ));
        assert!(transition_allowed(
            OperationState::Sending,
            OperationState::Queued
        ));
        assert!(!OperationState::Sending.is_terminal());
    }

    #[test]
    fn lifecycle() {
        let (store, _, _) = memory_store("u1");
        assert!(EncryptedOperationLog::new("  ", &store).is_err());
        let log = EncryptedOperationLog::new("u1", &store).unwrap();
        let mut other = new_op("x", OperationKind::DeleteMessage, json!({}));
        other.user_id = "u2".into();
        assert_eq!(
            log.enqueue(&other, 1.0).unwrap_err().message(),
            "Operation account mismatch"
        );

        let a = log
            .enqueue(
                &new_op(
                    "a",
                    OperationKind::ReactionState,
                    json!({"emoji": "👍", "desired": true}),
                ),
                10.0,
            )
            .unwrap();
        let b = log
            .enqueue(
                &new_op(
                    "b",
                    OperationKind::ReactionState,
                    json!({"emoji": "👍", "desired": false}),
                ),
                20.0,
            )
            .unwrap();
        assert_eq!(
            log.get("a").unwrap().unwrap().state,
            OperationState::Superseded
        );
        assert_eq!(
            log.get("a").unwrap().unwrap().superseded_by.as_deref(),
            Some("b")
        );
        assert_eq!(
            log.enqueue(
                &new_op(
                    "b",
                    OperationKind::ReactionState,
                    json!({"emoji": "👍", "desired": false})
                ),
                30.0
            )
            .unwrap(),
            b
        );
        assert_eq!(
            log.enqueue(
                &new_op(
                    "b",
                    OperationKind::ReactionState,
                    json!({"emoji": "👍", "desired": true})
                ),
                30.0
            )
            .unwrap_err()
            .message(),
            "Operation id collision"
        );
        let sending = log
            .transition(
                "b",
                OperationState::Sending,
                &TransitionPatch {
                    increment_attempts: true,
                    last_error: Some("x".into()),
                    ..Default::default()
                },
                25.0,
            )
            .unwrap();
        assert_eq!(sending.attempts, 1.0);
        let applied = log
            .transition(
                "b",
                OperationState::Applied,
                &TransitionPatch::default(),
                5.0,
            )
            .unwrap();
        assert_eq!(applied.last_error, None);
        assert_eq!(applied.updated_at, 25.0);
        assert_eq!(
            log.transition(
                "b",
                OperationState::Queued,
                &TransitionPatch::default(),
                30.0
            )
            .unwrap_err()
            .message(),
            "Invalid operation transition: applied -> queued"
        );
        assert_eq!(
            log.transition(
                "zz",
                OperationState::Queued,
                &TransitionPatch::default(),
                1.0
            )
            .unwrap_err()
            .kind(),
            ErrorKind::NotFound
        );
        assert_eq!(log.list_active().unwrap().len(), 0);
        let c = log
            .enqueue(
                &new_op(
                    "c",
                    OperationKind::EditMessage,
                    json!({"content": "hi", "baseVersion": 3}),
                ),
                40.0,
            )
            .unwrap();
        assert_eq!(
            log.remove_terminal("c").unwrap_err().message(),
            "Active operation cannot be discarded"
        );
        log.remove_terminal("a").unwrap();
        log.remove_terminal("nope").unwrap();
        assert_eq!(
            log.list_all()
                .unwrap()
                .iter()
                .map(|o| o.op_id.as_str())
                .collect::<Vec<_>>(),
            ["b", "c"]
        );
        // Retention drops terminal rows older than 7 days.
        let remaining = log
            .compact(25.0 + LOCAL_OPLOG_TERMINAL_RETENTION_MS + 1.0)
            .unwrap();
        assert_eq!(remaining, vec![c]);
        let _ = a;
    }

    #[test]
    fn payload_and_record_validation() {
        let base = json!({"v": 1, "opId": "o", "userId": "u", "channelId": "c", "targetId": "t",
            "kind": "delete-message", "state": "queued", "payload": {}, "createdAt": 1, "updatedAt": 2, "attempts": 0});
        let with = |key: &str, value: Value| {
            let mut v = base.clone();
            v[key] = value;
            LocalOperation::from_value(&v)
        };
        assert!(with("kind", json!("x")).is_err());
        assert!(with("state", json!(1)).is_err());
        assert!(with("updatedAt", json!(0)).is_err());
        assert!(with("attempts", json!(1.5)).is_err());
        assert!(with("payload", json!([])).is_err());
        assert_eq!(
            with("supersededBy", json!("   ")).unwrap_err().message(),
            "supersededBy is required"
        );
        assert_eq!(
            with("lastError", json!(5)).unwrap().last_error.as_deref(),
            Some("5")
        );
        assert_eq!(
            with("payload", json!({"reason": null})).unwrap().payload,
            OperationPayload::Delete {
                reason: Some("null".into())
            }
        );
        assert_eq!(
            with("payload", json!({"reason": "  "})).unwrap().payload,
            OperationPayload::Delete { reason: None }
        );
        assert!(with("payload", json!({"reason": "x".repeat(201)})).is_err());
        assert_eq!(
            with("opId", json!("x".repeat(129))).unwrap_err().message(),
            "opId is too large"
        );
    }

    #[test]
    fn full_log() {
        let (store, _, _) = memory_store("u1");
        let log = EncryptedOperationLog::new("u1", &store).unwrap();
        for i in 0..LOCAL_OPLOG_MAX_ACTIVE {
            let op = NewLocalOperation {
                target_id: format!("m{i}"),
                ..new_op(&format!("o{i}"), OperationKind::DeleteMessage, json!({}))
            };
            log.enqueue(&op, 1.0).unwrap();
        }
        let overflow = log
            .enqueue(
                &new_op("extra", OperationKind::DeleteMessage, json!({})),
                1.0,
            )
            .unwrap_err();
        assert_eq!(overflow.kind(), ErrorKind::Full);
    }
}
