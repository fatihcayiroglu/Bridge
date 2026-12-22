//! Sans-IO port of `local-first/message-operation-sync.ts`: the single replay
//! owner for durable edit/delete/reaction operations.
//!
//! The JS module owns timers, the socket and `document` events. Here those are
//! the caller's: every entry point takes `now` (ms) and a [`FrameSink`], and
//! returns the lifecycle events the JS would have dispatched. ACK timers are
//! deadlines the shell polls with [`OperationSync::due_timeouts`] (or sleeps
//! until [`OperationSync::next_deadline`]).
//!
//! Concurrency: every call takes one per-account mutex for its whole duration,
//! which is what `operation-runtime.ts` achieves with its per-user promise
//! chain. Because a call can no longer interleave with another call, the JS
//! "a replay may have walked a stale snapshot" second pass is unnecessary and
//! the generation fence reduces to "refuse every call after [`close`]".
//!
//! Bounded resources: deadlines exist only for rows in `sending`, which the
//! log caps at `LOCAL_OPLOG_MAX_ACTIVE`; terminal rows are compacted on every
//! resolve/reject exactly like the JS.
//!
//! [`close`]: OperationSync::close

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use aes_gcm::aead::OsRng;
use aes_gcm::aead::rand_core::RngCore;
use serde_json::{Value, json};

use crate::error::{Error, ErrorKind, Result};
use crate::jscompat::{is_safe_integer, js_trim};
use crate::oplog::{
    EncryptedOperationLog, LocalOperation, NewLocalOperation, OperationKind, OperationPayload,
    OperationState, TransitionPatch,
};
use crate::protocol::{ClientFrame, InboundEffect, operation_frame};
use crate::store::{EncryptedLocalStore, lock};

/// `MESSAGE_OPERATION_ACK_TIMEOUT_MS`.
pub const ACK_TIMEOUT_MS: f64 = 10_000.0;

/// The socket as the sync engine sees it.
pub trait FrameSink {
    /// `socketConnected(currentSocket())`.
    fn connected(&self) -> bool;
    /// `socket.emit(frame.event, frame.payload)`; an `Err` is a thrown emit.
    fn emit(&self, frame: &ClientFrame) -> std::result::Result<(), String>;
}

/// `bridge:message-operation-*` event names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LifecycleKind {
    Dispatched,
    Timeout,
    Applied,
    Rejected,
    Queued,
}

impl LifecycleKind {
    pub fn event_name(self) -> &'static str {
        match self {
            LifecycleKind::Dispatched => "bridge:message-operation-dispatched",
            LifecycleKind::Timeout => "bridge:message-operation-timeout",
            LifecycleKind::Applied => "bridge:message-operation-applied",
            LifecycleKind::Rejected => "bridge:message-operation-rejected",
            LifecycleKind::Queued => "bridge:message-operation-queued",
        }
    }
}

/// One lifecycle event with the JS `detail` fields.
#[derive(Debug, Clone, PartialEq)]
pub struct Lifecycle {
    pub kind: LifecycleKind,
    pub op_id: String,
    pub operation_kind: OperationKind,
    pub channel_id: String,
    pub target_id: String,
    pub code: Option<String>,
}

impl Lifecycle {
    fn of(kind: LifecycleKind, operation: &LocalOperation) -> Self {
        Self {
            kind,
            op_id: operation.op_id.clone(),
            operation_kind: operation.kind,
            channel_id: operation.channel_id.clone(),
            target_id: operation.target_id.clone(),
            code: None,
        }
    }

    /// The `CustomEvent` detail object.
    pub fn detail(&self) -> Value {
        let mut detail = json!({
            "opId": self.op_id,
            "kind": self.operation_kind.as_str(),
            "channelId": self.channel_id,
            "targetId": self.target_id,
        });
        if let Some(code) = &self.code {
            detail["code"] = Value::String(code.clone());
        }
        detail
    }
}

/// What a UI asks to change (`QueueEditInput` / `QueueDeleteInput` / `QueueReactionInput`).
#[derive(Debug, Clone, PartialEq)]
pub enum OperationRequest {
    Edit {
        channel_id: String,
        message_id: String,
        content: String,
        base_version: f64,
    },
    Delete {
        channel_id: String,
        message_id: String,
    },
    Reaction {
        channel_id: String,
        message_id: String,
        emoji: String,
        desired: bool,
    },
}

/// `QueuedMessageOperation` plus the events the call produced.
#[derive(Debug, Clone, PartialEq)]
pub struct Queued {
    pub op_id: String,
    pub dispatched: bool,
    pub events: Vec<Lifecycle>,
}

#[derive(Debug, Default)]
struct State {
    /// opId -> ACK deadline (ms). Present only after a successful emit.
    deadlines: BTreeMap<String, f64>,
    closed: bool,
}

/// One account's operation-sync owner.
#[derive(Debug)]
pub struct OperationSync {
    user_id: String,
    store: Arc<EncryptedLocalStore>,
    state: Mutex<State>,
}

/// `crypto.randomUUID()` (version 4).
pub fn new_operation_id() -> String {
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

fn required(value: &str, label: &str) -> Result<String> {
    let normalized = js_trim(value);
    if normalized.is_empty() {
        return Err(Error::invalid(format!("{label} is required")));
    }
    Ok(normalized.to_string())
}

/// `operationKey`: rows sharing a key never have two emits in flight.
pub fn operation_key(operation: &LocalOperation) -> String {
    match &operation.payload {
        OperationPayload::Reaction { emoji, .. } => format!(
            "reaction|{}|{}|{}",
            operation.channel_id, operation.target_id, emoji
        ),
        _ => format!(
            "{}|{}|{}",
            operation.kind.as_str(),
            operation.channel_id,
            operation.target_id
        ),
    }
}

fn queued_patch(reason: &str) -> TransitionPatch {
    TransitionPatch {
        last_error: Some(reason.to_string()),
        ..TransitionPatch::default()
    }
}

impl OperationSync {
    pub fn new(user_id: &str, store: Arc<EncryptedLocalStore>) -> Result<Self> {
        let user_id = required(user_id, "userId")?;
        EncryptedOperationLog::new(&user_id, &store)?;
        Ok(Self {
            user_id,
            store,
            state: Mutex::new(State::default()),
        })
    }

    pub fn user_id(&self) -> &str {
        &self.user_id
    }

    fn open(&self) -> Result<(std::sync::MutexGuard<'_, State>, EncryptedOperationLog<'_>)> {
        let state = lock(&self.state);
        if state.closed {
            return Err(Error::new(ErrorKind::Erased, "Operation sync is closed"));
        }
        let log = EncryptedOperationLog::new(&self.user_id, &self.store)?;
        Ok((state, log))
    }

    /// `closeMessageOperationSync`: drop timers; durable rows stay encrypted.
    /// Every later call fails, so a late ACK or timer of the old session cannot
    /// write into the log (the JS generation fence).
    pub fn close(&self) {
        let mut state = lock(&self.state);
        state.closed = true;
        state.deadlines.clear();
    }

    pub fn is_closed(&self) -> bool {
        lock(&self.state).closed
    }

    /// Earliest pending ACK deadline.
    pub fn next_deadline(&self) -> Option<f64> {
        lock(&self.state)
            .deadlines
            .values()
            .copied()
            .reduce(f64::min)
    }

    /// Number of armed ACK deadlines (bounded by the active-row cap).
    pub fn pending_acknowledgements(&self) -> usize {
        lock(&self.state).deadlines.len()
    }

    fn dispatch(
        state: &mut State,
        log: &EncryptedOperationLog<'_>,
        operation: &LocalOperation,
        now: f64,
        sink: &dyn FrameSink,
        events: &mut Vec<Lifecycle>,
    ) -> bool {
        // `replay_locked` passes queued operations only. The socket can drop
        // between two dispatches of one replay; the rest then stay queued
        // without an attempt being counted.
        if !sink.connected() {
            return false;
        }
        let Ok(sending) = log.transition(
            &operation.op_id,
            OperationState::Sending,
            &TransitionPatch {
                increment_attempts: true,
                last_error: Some(String::new()),
                ..TransitionPatch::default()
            },
            now,
        ) else {
            return false;
        };
        let requeue = |reason: &str, events: &mut Vec<Lifecycle>| {
            if let Ok(queued) = log.transition(
                &operation.op_id,
                OperationState::Queued,
                &queued_patch(reason),
                now,
            ) {
                events.push(Lifecycle::of(LifecycleKind::Queued, &queued));
            }
        };
        if !sink.connected() {
            requeue("disconnected-before-emit", events);
            return false;
        }
        if sink.emit(&operation_frame(&sending)).is_err() {
            requeue("socket-emit-failed", events);
            return false;
        }
        state
            .deadlines
            .insert(sending.op_id.clone(), now + ACK_TIMEOUT_MS);
        events.push(Lifecycle::of(LifecycleKind::Dispatched, &sending));
        true
    }

    fn replay_locked(
        state: &mut State,
        log: &EncryptedOperationLog<'_>,
        recover_sending: bool,
        now: f64,
        sink: &dyn FrameSink,
        events: &mut Vec<Lifecycle>,
    ) -> Result<()> {
        if !sink.connected() {
            return Ok(());
        }
        let mut active = log.list_active()?;
        if recover_sending {
            for operation in active
                .iter()
                .filter(|op| op.state == OperationState::Sending)
            {
                state.deadlines.remove(&operation.op_id);
                if let Ok(queued) = log.transition(
                    &operation.op_id,
                    OperationState::Queued,
                    &queued_patch("connection-recovered"),
                    now,
                ) {
                    events.push(Lifecycle::of(LifecycleKind::Queued, &queued));
                }
            }
            active = log.list_active()?;
        }
        let mut busy: BTreeSet<String> = active
            .iter()
            .filter(|op| op.state == OperationState::Sending)
            .map(operation_key)
            .collect();
        for operation in active
            .iter()
            .filter(|op| op.state == OperationState::Queued)
        {
            let key = operation_key(operation);
            if busy.contains(&key) {
                continue;
            }
            if Self::dispatch(state, log, operation, now, sink, events) {
                busy.insert(key);
            }
        }
        Ok(())
    }

    /// `replayMessageOperations(recoverSending)`.
    pub fn replay(
        &self,
        recover_sending: bool,
        now: f64,
        sink: &dyn FrameSink,
    ) -> Result<Vec<Lifecycle>> {
        let (mut state, log) = self.open()?;
        let mut events = Vec::new();
        Self::replay_locked(&mut state, &log, recover_sending, now, sink, &mut events)?;
        Ok(events)
    }

    /// `queueEditMessageOperation` / `queueDeleteMessageOperation` /
    /// `queueReactionMessageOperation`. `op_id` `None` draws a random UUID.
    pub fn queue(
        &self,
        request: &OperationRequest,
        op_id: Option<&str>,
        now: f64,
        sink: &dyn FrameSink,
    ) -> Result<Queued> {
        let (channel_id, message_id, kind, payload) = match request {
            OperationRequest::Edit {
                channel_id,
                message_id,
                content,
                base_version,
            } => {
                if !is_safe_integer(*base_version) || *base_version < 0.0 {
                    return Err(Error::invalid(
                        "Edit baseVersion is required for durable replay",
                    ));
                }
                (
                    channel_id,
                    message_id,
                    OperationKind::EditMessage,
                    json!({"content": content, "baseVersion": base_version}),
                )
            }
            OperationRequest::Delete {
                channel_id,
                message_id,
            } => (
                channel_id,
                message_id,
                OperationKind::DeleteMessage,
                json!({}),
            ),
            OperationRequest::Reaction {
                channel_id,
                message_id,
                emoji,
                desired,
            } => (
                channel_id,
                message_id,
                OperationKind::ReactionState,
                json!({"emoji": emoji, "desired": desired}),
            ),
        };
        let input = NewLocalOperation {
            channel_id: required(channel_id, "channelId")?,
            target_id: required(message_id, "messageId")?,
            op_id: match op_id {
                Some(id) => required(id, "opId")?,
                None => new_operation_id(),
            },
            user_id: self.user_id.clone(),
            kind,
            payload,
            created_at: None,
        };
        let (mut state, log) = self.open()?;
        log.enqueue(&input, now)?;
        let mut events = Vec::new();
        Self::replay_locked(&mut state, &log, false, now, sink, &mut events)?;
        let current = log.get(&input.op_id)?;
        let dispatched = current.is_some_and(|op| op.state == OperationState::Sending)
            && state.deadlines.contains_key(&input.op_id);
        Ok(Queued {
            op_id: input.op_id,
            dispatched,
            events,
        })
    }

    fn settle(
        &self,
        op_id: &str,
        target: OperationState,
        code: Option<&str>,
        now: f64,
        sink: &dyn FrameSink,
    ) -> Result<Vec<Lifecycle>> {
        let op_id = js_trim(op_id);
        if op_id.is_empty() {
            return Ok(Vec::new());
        }
        let (mut state, log) = self.open()?;
        state.deadlines.remove(op_id);
        let Ok(Some(current)) = log.get(op_id) else {
            return Ok(Vec::new());
        };
        if current.state.is_terminal() {
            return Ok(Vec::new());
        }
        let patch = match target {
            OperationState::Rejected => queued_patch(code.unwrap_or("MUTATION_REJECTED")),
            _ => TransitionPatch::default(),
        };
        let Ok(settled) = log.transition(op_id, target, &patch, now) else {
            return Ok(Vec::new());
        };
        let mut events = vec![match target {
            OperationState::Rejected => Lifecycle {
                code: Some(code.unwrap_or("MUTATION_REJECTED").to_string()),
                ..Lifecycle::of(LifecycleKind::Rejected, &settled)
            },
            _ => Lifecycle::of(LifecycleKind::Applied, &settled),
        }];
        // Both follow-ups are fire-and-forget in JS: their failure does not
        // undo the settled transition.
        let _ = log.compact(now);
        let _ = Self::replay_locked(&mut state, &log, false, now, sink, &mut events);
        Ok(events)
    }

    /// `resolveMessageOperation`: the server echoed this op's nonce.
    pub fn resolve(&self, op_id: &str, now: f64, sink: &dyn FrameSink) -> Result<Vec<Lifecycle>> {
        self.settle(op_id, OperationState::Applied, None, now, sink)
    }

    /// `rejectMessageOperation`.
    pub fn reject(
        &self,
        op_id: &str,
        code: Option<&str>,
        now: f64,
        sink: &dyn FrameSink,
    ) -> Result<Vec<Lifecycle>> {
        self.settle(op_id, OperationState::Rejected, code, now, sink)
    }

    /// Apply the operation effects of [`crate::protocol::interpret`]; other
    /// effects belong to the send outbox and the history cache.
    pub fn apply_inbound(
        &self,
        effects: &[InboundEffect],
        now: f64,
        sink: &dyn FrameSink,
    ) -> Result<Vec<Lifecycle>> {
        let mut events = Vec::new();
        for effect in effects {
            match effect {
                InboundEffect::ResolveOperation { op_id } => {
                    events.extend(self.resolve(op_id, now, sink)?);
                }
                InboundEffect::RejectOperation { op_id, code } => {
                    events.extend(self.reject(op_id, Some(code), now, sink)?);
                }
                _ => {}
            }
        }
        Ok(events)
    }

    /// `handleMessageOperationSocketDisconnected`.
    pub fn disconnected(&self, now: f64) -> Result<Vec<Lifecycle>> {
        let (mut state, log) = self.open()?;
        let mut events = Vec::new();
        let active = log.list_active().unwrap_or_default();
        for operation in active
            .iter()
            .filter(|op| op.state == OperationState::Sending)
        {
            state.deadlines.remove(&operation.op_id);
            if let Ok(queued) = log.transition(
                &operation.op_id,
                OperationState::Queued,
                &queued_patch("socket-disconnected"),
                now,
            ) {
                events.push(Lifecycle::of(LifecycleKind::Queued, &queued));
            }
        }
        Ok(events)
    }

    /// Fire every ACK timer due at `now`: re-queue with `ack-timeout`. No
    /// replay starts here (no retry loop), as in the JS timer callback.
    pub fn due_timeouts(&self, now: f64) -> Result<Vec<Lifecycle>> {
        let (mut state, log) = self.open()?;
        let due: Vec<String> = state
            .deadlines
            .iter()
            .filter(|(_, deadline)| **deadline <= now)
            .map(|(op_id, _)| op_id.clone())
            .collect();
        let mut events = Vec::new();
        for op_id in due {
            state.deadlines.remove(&op_id);
            if let Ok(updated) = log.transition(
                &op_id,
                OperationState::Queued,
                &queued_patch("ack-timeout"),
                now,
            ) {
                events.push(Lifecycle::of(LifecycleKind::Timeout, &updated));
                events.push(Lifecycle::of(LifecycleKind::Queued, &updated));
            }
        }
        Ok(events)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::protocol::{ClientEvent, interpret};
    use crate::store::tests::memory_store;
    use std::cell::{Cell, RefCell};

    #[derive(Default)]
    pub(crate) struct TestSink {
        pub offline: Cell<bool>,
        pub fail: Cell<bool>,
        pub drop_after_transition: Cell<bool>,
        pub frames: RefCell<Vec<ClientFrame>>,
        pub checks: Cell<u32>,
    }

    impl FrameSink for TestSink {
        fn connected(&self) -> bool {
            let checks = self.checks.get() + 1;
            self.checks.set(checks);
            if self.drop_after_transition.get() && checks > 2 {
                return false;
            }
            !self.offline.get()
        }
        fn emit(&self, frame: &ClientFrame) -> std::result::Result<(), String> {
            if self.fail.get() {
                return Err("boom".into());
            }
            self.frames.borrow_mut().push(frame.clone());
            Ok(())
        }
    }

    fn sync() -> OperationSync {
        OperationSync::new("u1", Arc::new(memory_store("u1").0)).unwrap()
    }

    fn react(desired: bool) -> OperationRequest {
        OperationRequest::Reaction {
            channel_id: "c1".into(),
            message_id: "m1".into(),
            emoji: "👍".into(),
            desired,
        }
    }

    fn state_of(sync: &OperationSync, op_id: &str) -> OperationState {
        let log = EncryptedOperationLog::new("u1", &sync.store).unwrap();
        log.get(op_id).unwrap().unwrap().state
    }

    #[test]
    fn queue_dispatch_resolve_cycle() {
        let sync = sync();
        let sink = TestSink::default();
        let queued = sync
            .queue(
                &OperationRequest::Edit {
                    channel_id: " c1 ".into(),
                    message_id: "m1".into(),
                    content: "hi".into(),
                    base_version: 3.0,
                },
                Some("op-1"),
                1000.0,
                &sink,
            )
            .unwrap();
        assert!(queued.dispatched);
        assert_eq!(queued.events[0].kind, LifecycleKind::Dispatched);
        let frame = sink.frames.borrow()[0].clone();
        assert_eq!(frame.event, ClientEvent::MessageEdit);
        assert!(frame.server_validation().valid);
        assert_eq!(
            frame.payload,
            json!({"messageId": "m1", "channelId": "c1", "content": "hi", "clientNonce": "op-1", "baseVersion": 3})
        );
        assert_eq!(sync.next_deadline(), Some(11_000.0));
        let echo = interpret(
            "message:edited",
            &json!({"_id": "m1", "clientNonce": "op-1"}),
            Some("c1"),
        );
        let events = sync.apply_inbound(&echo, 1500.0, &sink).unwrap();
        assert_eq!(events[0].kind, LifecycleKind::Applied);
        assert_eq!(state_of(&sync, "op-1"), OperationState::Applied);
        assert_eq!(sync.pending_acknowledgements(), 0);
        // A duplicate echo is a no-op (idempotent resolve).
        assert!(sync.apply_inbound(&echo, 1600.0, &sink).unwrap().is_empty());
        assert!(sync.resolve("  ", 1600.0, &sink).unwrap().is_empty());
        assert!(sync.resolve("unknown", 1600.0, &sink).unwrap().is_empty());
    }

    #[test]
    fn same_key_waits_and_dispatches_after_resolution() {
        let sync = sync();
        let sink = TestSink::default();
        let first = sync.queue(&react(true), Some("a"), 1.0, &sink).unwrap();
        let second = sync.queue(&react(false), Some("b"), 2.0, &sink).unwrap();
        assert!(first.dispatched);
        assert!(!second.dispatched, "same desired key must wait");
        assert_eq!(sink.frames.borrow().len(), 1);
        let events = sync.resolve("a", 3.0, &sink).unwrap();
        assert_eq!(
            events.iter().map(|e| e.kind).collect::<Vec<_>>(),
            [LifecycleKind::Applied, LifecycleKind::Dispatched]
        );
        assert_eq!(sink.frames.borrow()[1].payload["active"], json!(false));
        let rejected = sync.reject("b", None, 4.0, &sink).unwrap();
        assert_eq!(rejected[0].code.as_deref(), Some("MUTATION_REJECTED"));
        assert_eq!(rejected[0].detail()["code"], json!("MUTATION_REJECTED"));
        assert_eq!(state_of(&sync, "b"), OperationState::Rejected);
    }

    #[test]
    fn offline_timeout_disconnect_and_recovery() {
        let sync = sync();
        let sink = TestSink::default();
        sink.offline.set(true);
        let queued = sync
            .queue(
                &OperationRequest::Delete {
                    channel_id: "c1".into(),
                    message_id: "m1".into(),
                },
                None,
                1.0,
                &sink,
            )
            .unwrap();
        assert!(!queued.dispatched);
        assert_eq!(queued.op_id.len(), 36);
        sink.offline.set(false);
        let events = sync.replay(false, 2.0, &sink).unwrap();
        assert_eq!(events[0].kind, LifecycleKind::Dispatched);
        assert!(sync.due_timeouts(10_001.0).unwrap().is_empty());
        let timeout = sync.due_timeouts(10_002.0).unwrap();
        assert_eq!(
            timeout.iter().map(|e| e.kind).collect::<Vec<_>>(),
            [LifecycleKind::Timeout, LifecycleKind::Queued]
        );
        assert_eq!(state_of(&sync, &queued.op_id), OperationState::Queued);
        // Re-dispatch, then lose the socket while in flight.
        sync.replay(false, 20_000.0, &sink).unwrap();
        let lost = sync.disconnected(20_001.0).unwrap();
        assert_eq!(lost[0].kind, LifecycleKind::Queued);
        assert_eq!(sync.pending_acknowledgements(), 0);
        sync.replay(false, 20_002.0, &sink).unwrap();
        // Crash recovery: sending rows go back to queued and are re-emitted.
        let recovered = sync.replay(true, 20_003.0, &sink).unwrap();
        assert_eq!(
            recovered.iter().map(|e| e.kind).collect::<Vec<_>>(),
            [LifecycleKind::Queued, LifecycleKind::Dispatched]
        );
        let late = sync.resolve(&queued.op_id, 20_004.0, &sink).unwrap();
        assert_eq!(late[0].kind, LifecycleKind::Applied);
    }

    #[test]
    fn emit_failures_requeue_without_retry_loop() {
        let sync = sync();
        let sink = TestSink::default();
        sink.fail.set(true);
        let queued = sync.queue(&react(true), Some("x"), 1.0, &sink).unwrap();
        assert!(!queued.dispatched);
        assert_eq!(queued.events[0].kind, LifecycleKind::Queued);
        let log = EncryptedOperationLog::new("u1", &sync.store).unwrap();
        let row = log.get("x").unwrap().unwrap();
        assert_eq!(row.attempts, 1.0, "exactly one emit attempt");
        assert_eq!(row.last_error.as_deref(), Some("socket-emit-failed"));

        let sink = TestSink::default();
        sink.drop_after_transition.set(true);
        let events = sync.replay(false, 2.0, &sink).unwrap();
        assert_eq!(events[0].kind, LifecycleKind::Queued);
        assert_eq!(
            log.get("x").unwrap().unwrap().last_error.as_deref(),
            Some("disconnected-before-emit")
        );
    }

    #[test]
    fn validation_and_close_fence() {
        let sync = sync();
        let sink = TestSink::default();
        for base_version in [-1.0, 0.5, f64::NAN, 9_007_199_254_740_992.0] {
            let error = sync
                .queue(
                    &OperationRequest::Edit {
                        channel_id: "c".into(),
                        message_id: "m".into(),
                        content: String::new(),
                        base_version,
                    },
                    None,
                    1.0,
                    &sink,
                )
                .unwrap_err();
            assert_eq!(
                error.message(),
                "Edit baseVersion is required for durable replay"
            );
        }
        let error = sync
            .queue(
                &OperationRequest::Delete {
                    channel_id: " ".into(),
                    message_id: "m".into(),
                },
                None,
                1.0,
                &sink,
            )
            .unwrap_err();
        assert_eq!(error.message(), "channelId is required");
        assert!(OperationSync::new(" ", Arc::new(memory_store("u1").0)).is_err());

        sync.queue(&react(true), Some("k"), 1.0, &sink).unwrap();
        assert_eq!(sync.user_id(), "u1");
        sync.close();
        assert!(sync.is_closed());
        assert_eq!(sync.next_deadline(), None);
        for result in [
            sync.resolve("k", 2.0, &sink),
            sync.replay(true, 2.0, &sink),
            sync.disconnected(2.0),
            sync.due_timeouts(1e9),
        ] {
            assert_eq!(result.unwrap_err().kind(), ErrorKind::Erased);
        }
        // The durable row survived the close untouched.
        assert_eq!(state_of(&sync, "k"), OperationState::Sending);
        for kind in [
            LifecycleKind::Dispatched,
            LifecycleKind::Timeout,
            LifecycleKind::Applied,
            LifecycleKind::Rejected,
            LifecycleKind::Queued,
        ] {
            assert!(kind.event_name().starts_with("bridge:message-operation-"));
        }
    }
}
