//! Fault injection, multi-thread stress, property-based and security
//! regression tests for the store, the operation sync engine, the protocol
//! layer and the IPC facade.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Barrier, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use bridge_core::crypto::{
    LOCAL_FIRST_MAX_CIPHERTEXT_BYTES, LocalKey, decode_base64, encode_base64,
};
use bridge_core::history::{EncryptedHistoryRepository, LOCAL_HISTORY_MAX_MESSAGES};
use bridge_core::jscompat::{js_trim, utf16_len, utf16_truncate};
use bridge_core::oplog::{EncryptedOperationLog, LOCAL_OPLOG_MAX_ACTIVE, OperationState};
use bridge_core::opsync::{
    FrameSink, LifecycleKind, OperationRequest, OperationSync, operation_key,
};
use bridge_core::protocol::{
    ClientEvent, ClientFrame, EDIT_MESSAGE, interpret, validate_socket_payload,
};
use bridge_core::record::{EncryptedLocalRecord, Namespace, local_record_id};
use bridge_core::service::{CapabilityToken, CollectingSink, CoreService};
use bridge_core::store::{
    EncryptedLocalStore, Guard, MemoryErasureRegistry, MemoryKeyProvider, MemoryRecordBackend,
    RecordBackend,
};
use bridge_core::{Error, ErrorKind, Result};
use proptest::prelude::*;
use serde_json::{Value, json};

const ACCOUNT: &str = "alice";
const RACE_TIMEOUT: Duration = Duration::from_secs(5);

struct PutPause {
    entered: Sender<()>,
    resume: Receiver<()>,
}

/// A backend that fails, tears or corrupts on demand.
#[derive(Default)]
struct FaultyBackend {
    inner: MemoryRecordBackend,
    /// Writes left before every write fails with an I/O error (`< 0`: never).
    writes_left: AtomicIsize,
    /// Persist only half of the ciphertext (a torn write) and report success.
    torn: AtomicBool,
    /// Flip one ciphertext character on every read.
    corrupt_reads: AtomicBool,
    /// Pause one physical write after admission to make an interleaving exact.
    put_pause: Mutex<Option<PutPause>>,
}

impl FaultyBackend {
    fn new() -> Self {
        let backend = Self::default();
        backend.writes_left.store(-1, Ordering::SeqCst);
        backend
    }

    fn pause_next_put(&self) -> (Receiver<()>, Sender<()>) {
        let (entered, writing) = mpsc::channel();
        let (resume, release) = mpsc::channel();
        *self.put_pause.lock().unwrap() = Some(PutPause {
            entered,
            resume: release,
        });
        (writing, resume)
    }

    fn io_check(&self) -> Result<()> {
        let left = self.writes_left.load(Ordering::SeqCst);
        if left == 0 {
            return Err(Error::new(ErrorKind::Backend, "injected I/O error"));
        }
        if left > 0 {
            self.writes_left.fetch_sub(1, Ordering::SeqCst);
        }
        Ok(())
    }

    fn damage(&self, record: &EncryptedLocalRecord) -> EncryptedLocalRecord {
        let mut record = record.clone();
        if self.torn.load(Ordering::SeqCst) {
            let half = record.envelope.ct.len() / 2;
            record.envelope.ct.truncate(half);
        }
        record
    }
}

fn flip(text: &mut String) {
    let mut bytes = text.clone().into_bytes();
    if let Some(first) = bytes.first_mut() {
        *first = if *first == b'A' { b'B' } else { b'A' };
    }
    *text = String::from_utf8(bytes).unwrap();
}

impl RecordBackend for FaultyBackend {
    fn kind(&self) -> &str {
        "faulty"
    }
    fn durable(&self) -> bool {
        false
    }
    fn supports_compare_and_swap(&self) -> bool {
        true
    }
    fn get(&self, id: &str) -> Result<Option<EncryptedLocalRecord>> {
        let mut record = self.inner.get(id)?;
        if self.corrupt_reads.load(Ordering::SeqCst)
            && let Some(record) = record.as_mut()
        {
            flip(&mut record.envelope.ct);
        }
        Ok(record)
    }
    fn put(&self, record: &EncryptedLocalRecord, guard: Guard<'_>) -> Result<()> {
        self.io_check()?;
        let pause = self.put_pause.lock().unwrap().take();
        if let Some(pause) = pause {
            pause.entered.send(()).unwrap();
            pause.resume.recv_timeout(RACE_TIMEOUT).unwrap();
        }
        self.inner.put(&self.damage(record), guard)
    }
    fn delete(&self, id: &str, guard: Guard<'_>) -> Result<()> {
        self.io_check()?;
        self.inner.delete(id, guard)
    }
    fn compare_and_swap(
        &self,
        id: &str,
        expected: Option<&EncryptedLocalRecord>,
        replacement: Option<&EncryptedLocalRecord>,
        guard: &dyn Fn() -> bool,
    ) -> Result<bool> {
        self.io_check()?;
        let damaged = replacement.map(|record| self.damage(record));
        self.inner
            .compare_and_swap(id, expected, damaged.as_ref(), guard)
    }
    fn list_by_prefix(&self, prefix: &str) -> Result<Vec<EncryptedLocalRecord>> {
        self.inner.list_by_prefix(prefix)
    }
    fn clear_prefix(&self, prefix: &str) -> Result<()> {
        self.io_check()?;
        self.inner.clear_prefix(prefix)
    }
}

fn store_on(backend: Arc<dyn RecordBackend>) -> EncryptedLocalStore {
    let keys = Arc::new(MemoryKeyProvider::new());
    keys.insert(ACCOUNT, LocalKey::from_bytes(&[9; 32]));
    EncryptedLocalStore::with_key_provider(
        ACCOUNT,
        backend,
        keys,
        Arc::new(MemoryErasureRegistry::new()),
    )
    .unwrap()
}

/// A thread-safe sink that records every emitted frame.
#[derive(Default)]
struct SharedSink {
    offline: AtomicBool,
    frames: Mutex<Vec<ClientFrame>>,
}

impl FrameSink for SharedSink {
    fn connected(&self) -> bool {
        !self.offline.load(Ordering::SeqCst)
    }
    fn emit(&self, frame: &ClientFrame) -> std::result::Result<(), String> {
        self.frames.lock().unwrap().push(frame.clone());
        Ok(())
    }
}

fn reaction(emoji: &str, desired: bool) -> OperationRequest {
    OperationRequest::Reaction {
        channel_id: "c1".into(),
        message_id: "m1".into(),
        emoji: emoji.into(),
        desired,
    }
}

// ---------------------------------------------------------------- faults

#[test]
fn an_io_error_leaves_the_previous_value_intact() {
    let backend = Arc::new(FaultyBackend::new());
    let store = store_on(backend.clone());
    store
        .put_json(Namespace::Draft, "d", &json!({"text": "v1"}), 1.0, None)
        .unwrap();
    backend.writes_left.store(0, Ordering::SeqCst);
    let error = store
        .put_json(Namespace::Draft, "d", &json!({"text": "v2"}), 2.0, None)
        .unwrap_err();
    assert_eq!(error.kind(), ErrorKind::Backend);
    assert_eq!(
        store.get_json(Namespace::Draft, "d").unwrap(),
        Some(json!({"text": "v1"}))
    );
    // CAS-based history mutations surface the error instead of looping.
    let history = EncryptedHistoryRepository::new(&store);
    assert_eq!(
        history.tombstone("c1", "m1", 3.0).unwrap_err().kind(),
        ErrorKind::Backend
    );
}

#[test]
fn torn_writes_and_corrupted_ciphertext_are_detected_never_decrypted() {
    let backend = Arc::new(FaultyBackend::new());
    let store = store_on(backend.clone());
    backend.torn.store(true, Ordering::SeqCst);
    store
        .put_json(Namespace::History, "h", &json!({"x": 1}), 1.0, None)
        .unwrap();
    let torn = store.get_json(Namespace::History, "h").unwrap_err();
    assert!(
        matches!(
            torn.kind(),
            ErrorKind::Decrypt | ErrorKind::Corruption | ErrorKind::Invalid
        ),
        "{torn:?}"
    );

    backend.torn.store(false, Ordering::SeqCst);
    store
        .put_json(Namespace::History, "h", &json!({"x": 2}), 2.0, None)
        .unwrap();
    backend.corrupt_reads.store(true, Ordering::SeqCst);
    let corrupt = store.get_json(Namespace::History, "h").unwrap_err();
    assert!(
        matches!(
            corrupt.kind(),
            ErrorKind::Decrypt | ErrorKind::Corruption | ErrorKind::Invalid
        ),
        "{corrupt:?}"
    );
    backend.corrupt_reads.store(false, Ordering::SeqCst);
    assert_eq!(
        store.get_json(Namespace::History, "h").unwrap(),
        Some(json!({"x": 2}))
    );
}

#[test]
fn a_failed_sending_transition_emits_nothing() {
    let backend = Arc::new(FaultyBackend::new());
    let store = Arc::new(store_on(backend.clone()));
    let sync = OperationSync::new(ACCOUNT, store.clone()).unwrap();
    let sink = SharedSink::default();
    // enqueue's write succeeds, the queued->sending write fails.
    backend.writes_left.store(1, Ordering::SeqCst);
    let queued = sync
        .queue(&reaction("x", true), Some("op"), 1.0, &sink)
        .unwrap();
    assert!(!queued.dispatched);
    assert!(
        sink.frames.lock().unwrap().is_empty(),
        "never emit an unrecorded send"
    );
    let log = EncryptedOperationLog::new(ACCOUNT, &store).unwrap();
    assert_eq!(
        log.get("op").unwrap().unwrap().state,
        OperationState::Queued
    );
    // Storage recovers: the next replay dispatches exactly once.
    backend.writes_left.store(-1, Ordering::SeqCst);
    sync.replay(false, 2.0, &sink).unwrap();
    assert_eq!(sink.frames.lock().unwrap().len(), 1);
    // A failing enqueue surfaces as an error and emits nothing.
    backend.writes_left.store(0, Ordering::SeqCst);
    assert!(
        sync.queue(&reaction("y", true), Some("op2"), 3.0, &sink)
            .is_err()
    );
    assert_eq!(sink.frames.lock().unwrap().len(), 1);
}

/// A socket whose emit can fail (optionally taking storage down with it at
/// that exact moment) and which can drop after a number of emits.
struct FlakySink {
    backend: Arc<FaultyBackend>,
    offline: AtomicBool,
    fail_emit: AtomicBool,
    storage_dies_on_emit: AtomicBool,
    /// Emits left before the socket drops (`< 0`: never).
    emits_left: AtomicIsize,
    frames: Mutex<Vec<ClientFrame>>,
}

impl FlakySink {
    fn new(backend: Arc<FaultyBackend>) -> Self {
        Self {
            backend,
            offline: AtomicBool::new(false),
            fail_emit: AtomicBool::new(false),
            storage_dies_on_emit: AtomicBool::new(false),
            emits_left: AtomicIsize::new(-1),
            frames: Mutex::new(Vec::new()),
        }
    }
    fn emitted(&self) -> usize {
        self.frames.lock().unwrap().len()
    }
}

impl FrameSink for FlakySink {
    fn connected(&self) -> bool {
        !self.offline.load(Ordering::SeqCst)
    }
    fn emit(&self, frame: &ClientFrame) -> std::result::Result<(), String> {
        if self.storage_dies_on_emit.load(Ordering::SeqCst) {
            self.backend.writes_left.store(0, Ordering::SeqCst);
        }
        if self.fail_emit.load(Ordering::SeqCst) {
            return Err("socket write failed".into());
        }
        self.frames.lock().unwrap().push(frame.clone());
        if self.emits_left.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.offline.store(true, Ordering::SeqCst);
        }
        Ok(())
    }
}

fn kinds(events: &[bridge_core::opsync::Lifecycle]) -> Vec<LifecycleKind> {
    events.iter().map(|event| event.kind).collect()
}

fn op_state(store: &EncryptedLocalStore, op_id: &str) -> (OperationState, f64) {
    let operation = EncryptedOperationLog::new(ACCOUNT, store)
        .unwrap()
        .get(op_id)
        .unwrap()
        .unwrap();
    (operation.state, operation.attempts)
}

/// Storage failing while a failed emit is re-queued leaves the operation in
/// `sending` (it was recorded as sent, never as delivered). Nothing reports
/// it queued, nothing is emitted twice, and the reconnect recovery path
/// re-dispatches it exactly once after storage returns.
#[test]
fn a_failed_requeue_after_a_failed_emit_recovers_on_reconnect() {
    let backend = Arc::new(FaultyBackend::new());
    let store = Arc::new(store_on(backend.clone()));
    let sync = OperationSync::new(ACCOUNT, store.clone()).unwrap();
    let sink = FlakySink::new(backend.clone());
    sink.fail_emit.store(true, Ordering::SeqCst);
    sink.storage_dies_on_emit.store(true, Ordering::SeqCst);
    let queued = sync
        .queue(&reaction("x", true), Some("op"), 1.0, &sink)
        .unwrap();
    assert!(!queued.dispatched);
    assert!(!kinds(&queued.events).contains(&LifecycleKind::Queued));
    assert_eq!(sink.emitted(), 0);
    assert_eq!(op_state(&store, "op"), (OperationState::Sending, 1.0));
    assert_eq!(sync.pending_acknowledgements(), 0, "no ACK is awaited");

    // A plain replay must not re-send an operation recorded as sending.
    backend.writes_left.store(-1, Ordering::SeqCst);
    sink.fail_emit.store(false, Ordering::SeqCst);
    sink.storage_dies_on_emit.store(false, Ordering::SeqCst);
    assert!(sync.replay(false, 2.0, &sink).unwrap().is_empty());
    assert_eq!(sink.emitted(), 0);

    // Recovery while storage is still down: still nothing emitted.
    backend.writes_left.store(0, Ordering::SeqCst);
    assert!(sync.replay(true, 3.0, &sink).unwrap().is_empty());
    assert_eq!(sink.emitted(), 0);
    assert_eq!(op_state(&store, "op").0, OperationState::Sending);

    backend.writes_left.store(-1, Ordering::SeqCst);
    let recovered = sync.replay(true, 4.0, &sink).unwrap();
    assert_eq!(
        kinds(&recovered),
        [LifecycleKind::Queued, LifecycleKind::Dispatched]
    );
    assert_eq!(sink.emitted(), 1);
    assert_eq!(op_state(&store, "op"), (OperationState::Sending, 2.0));
}

/// An ACK, a timeout or a disconnect that cannot be recorded changes
/// nothing durable and reports nothing; the same signal applies once
/// storage is back.
#[test]
fn settlement_timeout_and_disconnect_writes_that_fail_report_nothing() {
    let backend = Arc::new(FaultyBackend::new());
    let store = Arc::new(store_on(backend.clone()));
    let sync = OperationSync::new(ACCOUNT, store.clone()).unwrap();
    let sink = FlakySink::new(backend.clone());
    assert!(
        sync.queue(&reaction("a", true), Some("a"), 1.0, &sink)
            .unwrap()
            .dispatched
    );

    backend.writes_left.store(0, Ordering::SeqCst);
    assert!(sync.resolve("a", 2.0, &sink).unwrap().is_empty());
    assert_eq!(op_state(&store, "a").0, OperationState::Sending);
    backend.writes_left.store(-1, Ordering::SeqCst);
    assert_eq!(
        kinds(&sync.resolve("a", 3.0, &sink).unwrap()),
        [LifecycleKind::Applied]
    );
    assert_eq!(op_state(&store, "a").0, OperationState::Applied);

    assert!(
        sync.queue(&reaction("b", true), Some("b"), 4.0, &sink)
            .unwrap()
            .dispatched
    );
    backend.writes_left.store(0, Ordering::SeqCst);
    let deadline = sync.next_deadline().unwrap();
    assert!(sync.due_timeouts(deadline).unwrap().is_empty());
    assert_eq!(sync.pending_acknowledgements(), 0, "the timer is consumed");
    assert_eq!(op_state(&store, "b").0, OperationState::Sending);
    assert!(sync.disconnected(deadline + 1.0).unwrap().is_empty());
    assert_eq!(op_state(&store, "b").0, OperationState::Sending);
    backend.writes_left.store(-1, Ordering::SeqCst);
    assert_eq!(
        kinds(&sync.disconnected(deadline + 2.0).unwrap()),
        [LifecycleKind::Queued]
    );
    assert_eq!(op_state(&store, "b").0, OperationState::Queued);
    assert_eq!(sink.emitted(), 2, "no frame was ever repeated");
}

/// The socket dropping in the middle of a replay stops dispatch: the
/// operations after the drop stay queued with no attempt counted, and the
/// next connection sends them.
#[test]
fn a_socket_drop_mid_replay_leaves_the_rest_queued_without_attempts() {
    let backend = Arc::new(FaultyBackend::new());
    let store = Arc::new(store_on(backend.clone()));
    let sync = OperationSync::new(ACCOUNT, store.clone()).unwrap();
    let sink = FlakySink::new(backend.clone());
    sink.offline.store(true, Ordering::SeqCst);
    for emoji in ["a", "b", "c"] {
        assert!(
            !sync
                .queue(&reaction(emoji, true), Some(emoji), 1.0, &sink)
                .unwrap()
                .dispatched
        );
    }
    sink.offline.store(false, Ordering::SeqCst);
    sink.emits_left.store(1, Ordering::SeqCst);
    let events = sync.replay(false, 2.0, &sink).unwrap();
    assert_eq!(kinds(&events), [LifecycleKind::Dispatched]);
    assert_eq!(sink.emitted(), 1);
    let sent = &events[0].op_id;
    for op_id in ["a", "b", "c"] {
        let expected = if op_id == sent {
            (OperationState::Sending, 1.0)
        } else {
            (OperationState::Queued, 0.0)
        };
        assert_eq!(op_state(&store, op_id), expected, "{op_id}");
    }
    sink.offline.store(false, Ordering::SeqCst);
    sink.emits_left.store(-1, Ordering::SeqCst);
    assert_eq!(
        kinds(&sync.replay(false, 3.0, &sink).unwrap()),
        [LifecycleKind::Dispatched, LifecycleKind::Dispatched]
    );
    assert_eq!(sink.emitted(), 3);
}

/// Edits and deletions arriving while no channel is open must not touch
/// any channel's history; sign-out with no session is a no-op.
#[test]
fn history_effects_without_an_open_channel_write_nothing() {
    let service = CoreService::new(CapabilityToken::generate());
    service.close_session().unwrap();
    service.close_session().unwrap();
    let backend = Arc::new(FaultyBackend::new());
    let store = Arc::new(store_on(backend.clone()));
    service.open_session(store.clone()).unwrap();
    let sink = CollectingSink::new(true);
    let message = json!({"_id": "m1", "channelId": "c1", "content": "v1", "createdAt": 1});
    let appended = service
        .inbound("message:new", &message, Some("c1"), 1.0, &sink)
        .unwrap();
    assert!(appended.history_changed);
    let history = EncryptedHistoryRepository::new(&store);
    let before = history.read("c1", 2.0).unwrap();
    // A write would fail loudly, so success also proves nothing was written.
    backend.writes_left.store(0, Ordering::SeqCst);
    let edited = service
        .inbound(
            "message:edited",
            &json!({"_id": "m1", "content": "v2"}),
            None,
            3.0,
            &sink,
        )
        .unwrap();
    assert!(!edited.history_changed);
    let deleted = service
        .inbound("message:deleted", &json!({"id": "m1"}), None, 4.0, &sink)
        .unwrap();
    assert!(!deleted.history_changed);
    assert_eq!(history.read("c1", 5.0).unwrap(), before);
    backend.writes_left.store(-1, Ordering::SeqCst);
    service.close_session().unwrap();
    assert_eq!(service.session().unwrap_err().kind(), ErrorKind::Erased);
}

// ---------------------------------------------------------------- stress

#[test]
fn concurrent_history_appends_and_tombstones_lose_nothing() {
    const THREADS: usize = 8;
    const PER_THREAD: usize = 20;
    let store = Arc::new(store_on(Arc::new(MemoryRecordBackend::new())));
    let barrier = Arc::new(Barrier::new(THREADS));
    let handles: Vec<_> = (0..THREADS)
        .map(|t| {
            let store = store.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                let history = EncryptedHistoryRepository::new(&store);
                barrier.wait();
                for i in 0..PER_THREAD {
                    let id = format!("m-{t}-{i}");
                    let message = json!({"_id": id, "channelId": "c1", "createdAt": t * 1000 + i});
                    history.append("c1", &message, 10.0).unwrap();
                    if i % 5 == 0 {
                        history.tombstone("c1", &id, 11.0).unwrap();
                    }
                }
            })
        })
        .collect();
    for handle in handles {
        handle.join().unwrap();
    }
    let snapshot = EncryptedHistoryRepository::new(&store)
        .read("c1", 12.0)
        .unwrap()
        .unwrap();
    let tombstoned: Vec<&str> = snapshot.tombstones.iter().map(|t| t.id.as_str()).collect();
    assert_eq!(tombstoned.len(), THREADS * PER_THREAD / 5);
    assert_eq!(
        snapshot.messages.len(),
        (THREADS * PER_THREAD - tombstoned.len()).min(LOCAL_HISTORY_MAX_MESSAGES)
    );
    for message in &snapshot.messages {
        assert!(
            !tombstoned.contains(&message["_id"].as_str().unwrap()),
            "resurrected"
        );
    }
}

#[test]
fn concurrent_operation_sync_keeps_one_in_flight_emit_per_key() {
    const THREADS: usize = 8;
    const PER_THREAD: usize = 15;
    let store = Arc::new(store_on(Arc::new(MemoryRecordBackend::new())));
    let sync = Arc::new(OperationSync::new(ACCOUNT, store.clone()).unwrap());
    let sink = Arc::new(SharedSink::default());
    let barrier = Arc::new(Barrier::new(THREADS));
    let handles: Vec<_> = (0..THREADS)
        .map(|t| {
            let (sync, sink, barrier) = (sync.clone(), sink.clone(), barrier.clone());
            thread::spawn(move || {
                barrier.wait();
                for i in 0..PER_THREAD {
                    let now = (t * 100 + i) as f64;
                    let emoji = ["a", "b", "c"][i % 3];
                    let queued = sync
                        .queue(
                            &reaction(emoji, i % 2 == 0),
                            Some(&format!("op-{t}-{i}")),
                            now,
                            &*sink,
                        )
                        .unwrap();
                    match i % 4 {
                        0 => {
                            sync.resolve(&queued.op_id, now, &*sink).unwrap();
                        }
                        1 => {
                            sync.reject(&queued.op_id, Some("E"), now, &*sink).unwrap();
                        }
                        2 => {
                            sync.disconnected(now).unwrap();
                        }
                        _ => {
                            sync.replay(true, now, &*sink).unwrap();
                        }
                    }
                }
            })
        })
        .collect();
    for handle in handles {
        handle.join().unwrap();
    }
    let log = EncryptedOperationLog::new(ACCOUNT, &store).unwrap();
    let active = log.list_active().unwrap();
    assert!(active.len() <= LOCAL_OPLOG_MAX_ACTIVE);
    let mut sending: BTreeMap<String, usize> = BTreeMap::new();
    for op in active
        .iter()
        .filter(|op| op.state == OperationState::Sending)
    {
        *sending.entry(operation_key(op)).or_default() += 1;
    }
    assert!(sending.values().all(|count| *count == 1), "{sending:?}");
    assert_eq!(sync.pending_acknowledgements(), sending.len());
    // Every emitted frame carries a nonce of a recorded operation.
    let all = log.list_all().unwrap();
    for frame in sink.frames.lock().unwrap().iter() {
        let nonce = frame.payload["clientNonce"].as_str().unwrap();
        assert!(frame.server_validation().valid);
        assert!(
            all.iter().any(|op| op.op_id == nonce),
            "unknown nonce {nonce}"
        );
    }
}

#[test]
fn concurrent_ipc_requests_are_serialized_per_session() {
    let service = Arc::new(CoreService::new(CapabilityToken::from_bytes([1; 32])));
    service
        .open_session(Arc::new(store_on(Arc::new(MemoryRecordBackend::new()))))
        .unwrap();
    let token = service.token().to_hex();
    let handles: Vec<_> = (0..6)
        .map(|t| {
            let (service, token) = (service.clone(), token.clone());
            thread::spawn(move || {
                for i in 0..10 {
                    let request = json!({"v": 1, "token": token, "cmd": "draft.write",
                        "args": {"kind": "dm", "conversationId": format!("d{t}"), "text": format!("{i}")}});
                    let reply: Value =
                        serde_json::from_slice(&service.handle_request(&serde_json::to_vec(&request).unwrap(), i as f64))
                            .unwrap();
                    assert_eq!(reply["ok"], true, "{reply}");
                }
            })
        })
        .collect();
    for handle in handles {
        handle.join().unwrap();
    }
    for t in 0..6 {
        let request = json!({"v": 1, "token": token, "cmd": "draft.read",
            "args": {"kind": "dm", "conversationId": format!("d{t}")}});
        let reply: Value = serde_json::from_slice(
            &service.handle_request(&serde_json::to_vec(&request).unwrap(), 20.0),
        )
        .unwrap();
        assert_eq!(reply["result"]["text"], "9");
    }
}

// ---------------------------------------------------------------- security

#[test]
fn a_record_moved_to_another_scope_fails_authentication() {
    let backend = Arc::new(MemoryRecordBackend::new());
    let store = store_on(backend.clone());
    store
        .put_json(Namespace::Draft, "a", &json!({"text": "secret"}), 1.0, None)
        .unwrap();
    let original = backend.snapshot().pop().unwrap();
    // Same ciphertext replayed under another record id and another namespace.
    for (namespace, record_id) in [(Namespace::Draft, "b"), (Namespace::History, "a")] {
        let mut moved = original.clone();
        moved.namespace = namespace;
        moved.record_id = record_id.into();
        moved.id = local_record_id(ACCOUNT, namespace, record_id).unwrap();
        backend.insert_raw(&moved.id.clone(), moved);
        let error = store.get_json(namespace, record_id).unwrap_err();
        assert!(matches!(
            error.kind(),
            ErrorKind::Decrypt | ErrorKind::Corruption
        ));
    }
}

#[test]
fn a_retired_session_cannot_write_after_erase() {
    let service = CoreService::new(CapabilityToken::generate());
    let backend = Arc::new(MemoryRecordBackend::new());
    let session = service
        .open_session(Arc::new(store_on(backend.clone())))
        .unwrap();
    let sink = CollectingSink::new(true);
    session
        .operations()
        .queue(&reaction("x", true), Some("held"), 1.0, &sink)
        .unwrap();
    service.erase_session().unwrap();
    assert!(backend.snapshot().is_empty());
    // A late ACK delivered through a handle captured before the erase.
    let late = session
        .operations()
        .resolve("held", 2.0, &sink)
        .unwrap_err();
    assert_eq!(late.kind(), ErrorKind::Erased);
    assert!(
        backend.snapshot().is_empty(),
        "nothing re-created after erase"
    );
}

fn session_command(service: &CoreService, command: &str, args: Value) -> Value {
    let request = json!({"v": 1, "token": service.token().to_hex(), "cmd": command, "args": args});
    serde_json::from_slice(&service.handle_request(&serde_json::to_vec(&request).unwrap(), 1.0))
        .unwrap()
}

fn write_test_draft(service: &CoreService) -> Value {
    session_command(
        service,
        "draft.write",
        json!({"kind": "dm", "conversationId": "d1", "text": "admitted"}),
    )
}

fn wait_for_session_transition(service: &CoreService) {
    let deadline = Instant::now() + RACE_TIMEOUT;
    while service.session().is_ok() {
        assert!(
            Instant::now() < deadline,
            "retirement must close admission before waiting for the write"
        );
        thread::yield_now();
    }
}

#[test]
fn erase_drains_an_admitted_draft_write_before_wiping_the_account() {
    let service = CoreService::new(CapabilityToken::generate());
    let backend = Arc::new(FaultyBackend::new());
    let store = Arc::new(store_on(backend.clone()));
    service.open_session(store.clone()).unwrap();
    let (writing, resume) = backend.pause_next_put();

    thread::scope(|scope| {
        let writer = scope.spawn(|| write_test_draft(&service));
        writing.recv_timeout(RACE_TIMEOUT).unwrap();
        let eraser = scope.spawn(|| service.erase_session());
        wait_for_session_transition(&service);
        assert_eq!(
            service.open_session(store.clone()).unwrap_err().kind(),
            ErrorKind::Conflict
        );
        assert!(
            !eraser.is_finished(),
            "erasure must wait for the admitted write"
        );

        resume.send(()).unwrap();
        assert_eq!(writer.join().unwrap()["ok"], true);
        eraser.join().unwrap().unwrap();
    });
    assert!(backend.inner.snapshot().is_empty());
    assert_eq!(service.session().unwrap_err().kind(), ErrorKind::Erased);
}

#[test]
fn session_close_reports_conflict_during_replacement_and_can_be_retried() {
    let service = CoreService::new(CapabilityToken::generate());
    let backend = Arc::new(FaultyBackend::new());
    service
        .open_session(Arc::new(store_on(backend.clone())))
        .unwrap();
    let (writing, resume) = backend.pause_next_put();
    let next = EncryptedLocalStore::with_key_provider(
        "bob",
        Arc::new(MemoryRecordBackend::new()),
        Arc::new(MemoryKeyProvider::new()),
        Arc::new(MemoryErasureRegistry::new()),
    )
    .unwrap();

    thread::scope(|scope| {
        let writer = scope.spawn(|| write_test_draft(&service));
        writing.recv_timeout(RACE_TIMEOUT).unwrap();
        let replacing = scope.spawn(|| service.open_session(Arc::new(next)));
        wait_for_session_transition(&service);

        let close = session_command(&service, "session.close", json!({}));
        assert_eq!(close["ok"], false);
        assert_eq!(close["error"]["kind"], "conflict");
        resume.send(()).unwrap();
        assert_eq!(writer.join().unwrap()["ok"], true);
        assert_eq!(replacing.join().unwrap().unwrap().user_id(), "bob");
    });

    assert_eq!(service.session().unwrap().user_id(), "bob");
    assert_eq!(
        session_command(&service, "session.close", json!({}))["ok"],
        true
    );
    assert_eq!(service.session().unwrap_err().kind(), ErrorKind::Erased);
}

#[test]
fn socket_callback_from_retired_session_cannot_write_into_replacement() {
    let service = CoreService::new(CapabilityToken::generate());
    let first_backend = Arc::new(MemoryRecordBackend::new());
    let first = service
        .open_session(Arc::new(store_on(first_backend.clone())))
        .unwrap();
    let second_backend = Arc::new(MemoryRecordBackend::new());
    let second = EncryptedLocalStore::with_key_provider(
        "bob",
        second_backend.clone(),
        Arc::new(MemoryKeyProvider::new()),
        Arc::new(MemoryErasureRegistry::new()),
    )
    .unwrap();
    let active = service.open_session(Arc::new(second)).unwrap();

    let payload =
        json!({"_id": "shared-id", "channelId": "shared-channel", "content": "old socket"});
    let sink = CollectingSink::new(false);
    let late = first.inbound("message:new", &payload, Some("shared-channel"), 1.0, &sink);
    assert_eq!(late.unwrap_err().kind(), ErrorKind::Erased);
    assert!(first_backend.snapshot().is_empty());
    assert!(second_backend.snapshot().is_empty());
    assert!(
        active
            .inbound("message:new", &payload, Some("shared-channel"), 2.0, &sink)
            .unwrap()
            .history_changed
    );
    assert_eq!(second_backend.snapshot()[0].user_id, "bob");
}

#[test]
fn a_token_differing_in_one_character_is_rejected() {
    let service = CoreService::new(CapabilityToken::from_bytes([0xab; 32]));
    let mut token = service.token().to_hex();
    token.replace_range(63..64, "c");
    let request = json!({"v": 1, "token": token, "cmd": "session.status"});
    let reply: Value = serde_json::from_slice(
        &service.handle_request(&serde_json::to_vec(&request).unwrap(), 1.0),
    )
    .unwrap();
    assert_eq!(reply["error"]["message"], "IPC capability token rejected");
}

#[test]
fn an_oversized_edit_is_flagged_before_it_reaches_the_socket() {
    let frame = ClientFrame {
        event: ClientEvent::MessageEdit,
        payload: json!({"messageId": "m", "channelId": "c", "content": "x".repeat(2001), "clientNonce": "n"}),
    };
    assert_eq!(
        frame.server_validation().errors,
        ["content must be at most 2000 characters"]
    );
    assert!(frame.encoded_len() > 2001);
}

// ---------------------------------------------------------------- properties

fn json_value() -> impl Strategy<Value = Value> {
    let leaf = prop_oneof![
        Just(Value::Null),
        any::<bool>().prop_map(Value::Bool),
        any::<i64>().prop_map(|n| json!(n)),
        any::<f64>()
            .prop_filter("finite", |n| n.is_finite())
            .prop_map(|n| json!(n)),
        ".{0,12}".prop_map(Value::String),
    ];
    leaf.prop_recursive(3, 24, 6, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 0..4).prop_map(Value::Array),
            prop::collection::btree_map(
                prop_oneof![
                    Just("_id".to_string()),
                    Just("id".to_string()),
                    Just("ackId".to_string()),
                    Just("tmpId".to_string()),
                    Just("messageId".to_string()),
                    Just("channelId".to_string()),
                    Just("clientNonce".to_string()),
                    Just("event".to_string()),
                    Just("reactions".to_string()),
                    Just("reason".to_string()),
                    "[a-z]{1,6}",
                ],
                inner,
                0..6
            )
            .prop_map(|map| Value::Object(map.into_iter().collect())),
        ]
    })
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(128))]

    #[test]
    fn utf16_truncate_is_a_bounded_prefix(text in "\\PC{0,40}", max in 0usize..48) {
        let truncated = utf16_truncate(&text, max);
        prop_assert!(utf16_len(&truncated) <= max);
        if utf16_len(&text) <= max {
            prop_assert_eq!(&truncated, &text);
        }
    }

    #[test]
    fn store_round_trips_any_json(value in json_value(), record_id in "[a-z0-9:/]{1,20}") {
        let store = store_on(Arc::new(MemoryRecordBackend::new()));
        store.put_json(Namespace::SearchMeta, &record_id, &value, 1.0, None).unwrap();
        let read = store.get_json(Namespace::SearchMeta, &record_id).unwrap().unwrap();
        // JS JSON has one number type: compare numerically.
        prop_assert_eq!(normalize(&read), normalize(&value));
    }

    #[test]
    fn any_single_ciphertext_change_is_rejected(index in any::<usize>(), bit in 0..8, value in ".{0,40}") {
        let backend = Arc::new(MemoryRecordBackend::new());
        let store = store_on(backend.clone());
        store.put_json(Namespace::Draft, "d", &json!({"text": value}), 1.0, None).unwrap();
        let mut record = backend.snapshot().pop().unwrap();
        // Changing a Base64 character can leave the decoded bytes intact
        // when only unused trailing bits changed. Flip one actual bit.
        let mut bytes = decode_base64(&record.envelope.ct, LOCAL_FIRST_MAX_CIPHERTEXT_BYTES).unwrap();
        let at = index % bytes.len();
        bytes[at] ^= 1_u8 << bit;
        record.envelope.ct = encode_base64(&bytes);
        backend.insert_raw(&record.id.clone(), record);
        let error = store.get_json(Namespace::Draft, "d").unwrap_err();
        prop_assert_eq!(error.kind(), ErrorKind::Corruption);
    }

    #[test]
    fn content_length_rule_counts_trimmed_utf16(body in "[ a\u{e9}\u{1F600}]{0,20}", repeat in 90usize..110) {
        let content = body.repeat(repeat);
        let result = validate_socket_payload(
            &json!({"messageId": "m", "channelId": "c", "content": content}),
            EDIT_MESSAGE,
        );
        let length = utf16_len(js_trim(&content));
        let too_long = result.errors.iter().any(|e| e == "content must be at most 2000 characters");
        let too_short = result.errors.iter().any(|e| e == "content is required" || e.starts_with("content must be at least"));
        prop_assert_eq!(too_long, length > 2000);
        prop_assert_eq!(too_short, length == 0);
    }

    #[test]
    fn inbound_interpretation_never_panics(
        event in prop_oneof![
            Just("message:new"), Just("message:ack"), Just("error:message"), Just("error:spam"),
            Just("error:slowmode"), Just("error:timeout"), Just("warn:spam"),
            Just("message:edited"), Just("message:deleted"), Just("message:reaction"), Just("other"),
        ],
        payload in json_value(),
        open in prop::option::of("[a-c]"),
    ) {
        let effects = interpret(event, &payload, open.as_deref());
        prop_assert!(effects.len() <= 2);
    }

    #[test]
    fn ipc_never_panics_and_refuses_unauthenticated_input(bytes in prop::collection::vec(any::<u8>(), 0..256), value in json_value()) {
        let service = CoreService::new(CapabilityToken::from_bytes([3; 32]));
        for input in [bytes, serde_json::to_vec(&value).unwrap()] {
            let reply: Value = serde_json::from_slice(&service.handle_request(&input, 1.0)).unwrap();
            prop_assert_eq!(&reply["ok"], &json!(false));
        }
    }
}

/// Re-serialize numbers as f64 so `1` and `1.0` compare equal (JS semantics).
fn normalize(value: &Value) -> Value {
    match value {
        Value::Number(n) => json!(n.as_f64().unwrap()),
        Value::Array(items) => Value::Array(items.iter().map(normalize).collect()),
        Value::Object(map) => {
            Value::Object(map.iter().map(|(k, v)| (k.clone(), normalize(v))).collect())
        }
        other => other.clone(),
    }
}
