//! Concurrency regressions for the optimistic record update path
//! (`EncryptedLocalStore::update_json*`), written after the frozen-c failure
//! of the 8-thread history append/tombstone stress.
//!
//! Every test checks, through `CountingBackend`, that each lost CAS
//! corresponds to a real intervening commit (the predicate is exact) and
//! that no update makes more than `MAX_ATTEMPTS` CAS calls.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Barrier, Mutex};
use std::thread;

use bridge_core::crypto::LocalKey;
use bridge_core::history::EncryptedHistoryRepository;
use bridge_core::record::{EncryptedLocalRecord, Namespace, same_encrypted_record};
use bridge_core::store::{
    EncryptedLocalStore, Guard, MemoryErasureRegistry, MemoryKeyProvider, MemoryRecordBackend,
    RecordBackend, Update,
};
use bridge_core::{Error, ErrorKind, Result};
use serde_json::{Value, json};

/// `MAX_ATOMIC_WRITE_ATTEMPTS` in store.rs.
const MAX_ATTEMPTS: usize = 8;
const CHANNEL: &str = "c1";

/// Fault modes for [`CountingBackend::compare_and_swap`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fault {
    None,
    /// Every n-th CAS fails before touching storage.
    ErrorBefore(usize),
    /// Every n-th CAS commits, then reports an error (a lost commit ACK).
    ErrorAfterCommit(usize),
    /// Every CAS loses.
    AlwaysLose,
}

struct CountingBackend {
    inner: Arc<dyn RecordBackend>,
    calls: AtomicUsize,
    losses: AtomicUsize,
    /// Losses where the stored record still equalled `expected`.
    false_losses: AtomicUsize,
    fault: Mutex<Fault>,
    /// CAS calls per thread during the current update (bounded-retry check).
    per_thread: Mutex<HashMap<thread::ThreadId, usize>>,
    max_per_update: AtomicUsize,
}

impl CountingBackend {
    fn new(inner: Arc<dyn RecordBackend>) -> Arc<Self> {
        Arc::new(Self {
            inner,
            calls: AtomicUsize::new(0),
            losses: AtomicUsize::new(0),
            false_losses: AtomicUsize::new(0),
            fault: Mutex::new(Fault::None),
            per_thread: Mutex::new(HashMap::new()),
            max_per_update: AtomicUsize::new(0),
        })
    }

    /// Call between updates on a thread to close its per-update counter.
    fn end_update(&self) {
        self.per_thread
            .lock()
            .unwrap()
            .remove(&thread::current().id());
    }
}

impl RecordBackend for CountingBackend {
    fn kind(&self) -> &str {
        "counting"
    }
    fn durable(&self) -> bool {
        self.inner.durable()
    }
    fn coordination_key(&self) -> Option<String> {
        // The physical storage is the wrapped backend: counters over one
        // backend must share write shards, or the counting layer would
        // silently privatize coordination.
        self.inner.coordination_key()
    }
    fn supports_compare_and_swap(&self) -> bool {
        true
    }
    fn get(&self, id: &str) -> Result<Option<EncryptedLocalRecord>> {
        self.inner.get(id)
    }
    fn put(&self, record: &EncryptedLocalRecord, guard: Guard<'_>) -> Result<()> {
        self.inner.put(record, guard)
    }
    fn delete(&self, id: &str, guard: Guard<'_>) -> Result<()> {
        self.inner.delete(id, guard)
    }
    fn compare_and_swap(
        &self,
        id: &str,
        expected: Option<&EncryptedLocalRecord>,
        replacement: Option<&EncryptedLocalRecord>,
        guard: &dyn Fn() -> bool,
    ) -> Result<bool> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        {
            let mut per_thread = self.per_thread.lock().unwrap();
            let count = per_thread.entry(thread::current().id()).or_default();
            *count += 1;
            self.max_per_update.fetch_max(*count, Ordering::SeqCst);
        }
        let fault = *self.fault.lock().unwrap();
        match fault {
            Fault::ErrorBefore(n) if call.is_multiple_of(n) => {
                return Err(Error::new(ErrorKind::Backend, "injected CAS I/O error"));
            }
            Fault::AlwaysLose => {
                self.losses.fetch_add(1, Ordering::SeqCst);
                return Ok(false);
            }
            _ => {}
        }
        let swapped = self
            .inner
            .compare_and_swap(id, expected, replacement, guard)?;
        if !swapped {
            self.losses.fetch_add(1, Ordering::SeqCst);
            if same_encrypted_record(self.inner.get(id)?.as_ref(), expected) && guard() {
                self.false_losses.fetch_add(1, Ordering::SeqCst);
            }
        }
        if swapped && matches!(fault, Fault::ErrorAfterCommit(n) if call.is_multiple_of(n)) {
            return Err(Error::new(ErrorKind::Backend, "injected lost commit ACK"));
        }
        Ok(swapped)
    }
    fn list_by_prefix(&self, prefix: &str) -> Result<Vec<EncryptedLocalRecord>> {
        self.inner.list_by_prefix(prefix)
    }
    fn clear_prefix(&self, prefix: &str) -> Result<()> {
        self.inner.clear_prefix(prefix)
    }
}

fn store(backend: Arc<dyn RecordBackend>, user: &str, key: u8) -> EncryptedLocalStore {
    let keys = Arc::new(MemoryKeyProvider::new());
    keys.insert(user, LocalKey::from_bytes(&[key; 32]));
    EncryptedLocalStore::with_key_provider(
        user,
        backend,
        keys,
        Arc::new(MemoryErasureRegistry::new()),
    )
    .unwrap()
}

fn message(id: &str, created_at: usize) -> Value {
    json!({"_id": id, "channelId": CHANNEL, "createdAt": created_at, "content": "x"})
}

/// What a writer thread did, for exact final-state comparison.
#[derive(Default)]
struct Outcome {
    appended: BTreeMap<String, usize>,
    tombstoned: BTreeSet<String>,
    /// Operations whose result is unknown (a lost commit ACK).
    indeterminate: BTreeSet<String>,
}

/// `threads` writers spread over `stores`; each appends `per_thread`
/// messages and tombstones every 5th. Returns the merged outcome.
fn run_writers(
    stores: &[Arc<EncryptedLocalStore>],
    counter: &Arc<CountingBackend>,
    threads: usize,
    per_thread: usize,
    tolerate_errors: bool,
) -> Outcome {
    let barrier = Arc::new(Barrier::new(threads));
    let handles: Vec<_> = (0..threads)
        .map(|t| {
            let store = stores[t % stores.len()].clone();
            let (barrier, counter) = (barrier.clone(), counter.clone());
            thread::spawn(move || {
                let history = EncryptedHistoryRepository::new(&store);
                let mut outcome = Outcome::default();
                barrier.wait();
                for i in 0..per_thread {
                    let id = format!("m-{t:02}-{i:03}");
                    let created_at = 1_000 + t * 1_000 + i;
                    let appended = history.append(CHANNEL, &message(&id, created_at), 10.0);
                    counter.end_update();
                    match appended {
                        Ok(_) => {
                            outcome.appended.insert(id.clone(), created_at);
                        }
                        Err(error) if tolerate_errors => {
                            assert_eq!(error.kind(), ErrorKind::Backend, "{error:?}");
                            outcome.indeterminate.insert(id.clone());
                            continue;
                        }
                        Err(error) => panic!("append {id}: {error:?}"),
                    }
                    if i % 5 == 0 {
                        let tombstoned = history.tombstone(CHANNEL, &id, 11.0);
                        counter.end_update();
                        match tombstoned {
                            Ok(_) => {
                                outcome.tombstoned.insert(id);
                            }
                            Err(error) if tolerate_errors => {
                                assert_eq!(error.kind(), ErrorKind::Backend, "{error:?}");
                                outcome.indeterminate.insert(id);
                            }
                            Err(error) => panic!("tombstone {id}: {error:?}"),
                        }
                    }
                }
                outcome
            })
        })
        .collect();
    let mut merged = Outcome::default();
    for handle in handles {
        let outcome = handle.join().unwrap();
        merged.appended.extend(outcome.appended);
        merged.tombstoned.extend(outcome.tombstoned);
        merged.indeterminate.extend(outcome.indeterminate);
    }
    merged
}

fn ids(messages: &[Value]) -> Vec<String> {
    messages
        .iter()
        .map(|m| m["_id"].as_str().unwrap().to_string())
        .collect()
}

/// Final state must equal exactly what the successful operations imply,
/// in the deterministic history order (createdAt ascending).
fn assert_exact(store: &EncryptedLocalStore, outcome: &Outcome, counter: &CountingBackend) {
    let snapshot = EncryptedHistoryRepository::new(store)
        .read(CHANNEL, 12.0)
        .unwrap()
        .unwrap();
    let stored = ids(&snapshot.messages);
    let unique: BTreeSet<&String> = stored.iter().collect();
    assert_eq!(unique.len(), stored.len(), "duplicate messages");
    let tombstones: BTreeSet<String> = snapshot.tombstones.iter().map(|t| t.id.clone()).collect();
    assert_eq!(
        tombstones.len(),
        snapshot.tombstones.len(),
        "duplicate tombstones"
    );
    for id in &outcome.tombstoned {
        assert!(tombstones.contains(id), "lost tombstone {id}");
    }
    let mut expected: Vec<(&usize, &String)> = outcome
        .appended
        .iter()
        .filter(|(id, _)| !tombstones.contains(*id))
        .map(|(id, at)| (at, id))
        .collect();
    expected.sort();
    let expected: Vec<String> = expected.into_iter().map(|(_, id)| id.clone()).collect();
    if outcome.indeterminate.is_empty() {
        assert_eq!(stored, expected, "lost or extra updates");
        assert_eq!(tombstones, outcome.tombstoned);
    } else {
        // Indeterminate writes may or may not have landed; everything else
        // must match exactly and nothing unknown may appear.
        let known: Vec<&String> = stored
            .iter()
            .filter(|id| !outcome.indeterminate.contains(*id))
            .collect();
        let wanted: Vec<&String> = expected
            .iter()
            .filter(|id| !outcome.indeterminate.contains(*id))
            .collect();
        assert_eq!(known, wanted, "lost updates");
        for id in stored.iter().chain(tombstones.iter()) {
            assert!(
                outcome.appended.contains_key(id) || outcome.indeterminate.contains(id),
                "unknown id {id}"
            );
        }
    }
    assert_eq!(
        counter.false_losses.load(Ordering::SeqCst),
        0,
        "CAS lost without a real commit"
    );
    assert!(
        counter.max_per_update.load(Ordering::SeqCst) <= MAX_ATTEMPTS,
        "retry budget exceeded"
    );
}

#[test]
fn retries_are_bounded_and_end_in_conflict() {
    let counter = CountingBackend::new(Arc::new(MemoryRecordBackend::new()));
    *counter.fault.lock().unwrap() = Fault::AlwaysLose;
    let store = store(counter.clone(), "alice", 1);
    let error = store
        .update_json(Namespace::History, "r", |_| Ok(Update::Put(json!(1))))
        .unwrap_err();
    assert_eq!(error.kind(), ErrorKind::Conflict);
    assert_eq!(counter.calls.load(Ordering::SeqCst), MAX_ATTEMPTS);
}

#[test]
fn one_store_many_writers_serialize_without_a_single_lost_cas() {
    let counter = CountingBackend::new(Arc::new(MemoryRecordBackend::new()));
    let shared = Arc::new(store(counter.clone(), "alice", 1));
    let outcome = run_writers(std::slice::from_ref(&shared), &counter, 8, 20, false);
    assert_exact(&shared, &outcome, &counter);
    assert_eq!(outcome.appended.len(), 160);
    // Same-store writers never compete for the retry budget.
    assert_eq!(counter.losses.load(Ordering::SeqCst), 0);
}

#[test]
fn independent_handles_contend_through_cas_without_lost_updates() {
    let counter = CountingBackend::new(Arc::new(MemoryRecordBackend::new()));
    let handles: Vec<_> = (0..4)
        .map(|_| Arc::new(store(counter.clone(), "alice", 1)))
        .collect();
    let outcome = run_writers(&handles, &counter, 8, 15, false);
    assert_exact(&handles[0], &outcome, &counter);
    assert_eq!(outcome.appended.len(), 120);
}

#[cfg(feature = "sqlite")]
#[test]
fn separate_sqlite_connections_contend_without_lost_updates() {
    use bridge_core::sqlite::SqliteRecordBackend;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("cache.sqlite");
    // One counter in front of three real connections to the same file.
    let connections: Vec<Arc<dyn RecordBackend>> = (0..3)
        .map(|_| Arc::new(SqliteRecordBackend::open(&path).unwrap()) as Arc<dyn RecordBackend>)
        .collect();
    let counters: Vec<_> = connections
        .iter()
        .map(|c| CountingBackend::new(c.clone()))
        .collect();
    let stores: Vec<_> = counters
        .iter()
        .map(|c| Arc::new(store(c.clone(), "alice", 1)))
        .collect();
    // Writers are bound to the counter of their store.
    let barrier = Arc::new(Barrier::new(6));
    let handles: Vec<_> = (0..6)
        .map(|t| {
            let (store, counter, barrier) = (
                stores[t % 3].clone(),
                counters[t % 3].clone(),
                barrier.clone(),
            );
            thread::spawn(move || {
                let history = EncryptedHistoryRepository::new(&store);
                barrier.wait();
                let mut appended = BTreeMap::new();
                for i in 0..12 {
                    let id = format!("m-{t:02}-{i:03}");
                    let at = 1_000 + t * 1_000 + i;
                    history.append(CHANNEL, &message(&id, at), 10.0).unwrap();
                    counter.end_update();
                    appended.insert(id, at);
                }
                appended
            })
        })
        .collect();
    let mut outcome = Outcome::default();
    for handle in handles {
        outcome.appended.extend(handle.join().unwrap());
    }
    for counter in &counters {
        assert_exact(&stores[0], &outcome, counter);
    }
    // A fresh connection sees the same committed state.
    let reopened = store(
        Arc::new(SqliteRecordBackend::open(&path).unwrap()),
        "alice",
        1,
    );
    let snapshot = EncryptedHistoryRepository::new(&reopened)
        .read(CHANNEL, 12.0)
        .unwrap()
        .unwrap();
    assert_eq!(snapshot.messages.len(), 72);
}

#[test]
fn injected_cas_errors_never_lose_or_invent_updates() {
    for fault in [Fault::ErrorBefore(7), Fault::ErrorAfterCommit(5)] {
        let counter = CountingBackend::new(Arc::new(MemoryRecordBackend::new()));
        *counter.fault.lock().unwrap() = fault;
        let handles: Vec<_> = (0..2)
            .map(|_| Arc::new(store(counter.clone(), "alice", 1)))
            .collect();
        let outcome = run_writers(&handles, &counter, 6, 15, true);
        assert!(
            !outcome.indeterminate.is_empty(),
            "{fault:?} injected nothing"
        );
        *counter.fault.lock().unwrap() = Fault::None;
        assert_exact(&handles[0], &outcome, &counter);
        // Retrying an indeterminate append is idempotent: no duplicates.
        let history = EncryptedHistoryRepository::new(&handles[1]);
        for id in &outcome.indeterminate {
            history.append(CHANNEL, &message(id, 99_999), 13.0).unwrap();
        }
        let snapshot = history.read(CHANNEL, 14.0).unwrap().unwrap();
        let stored = ids(&snapshot.messages);
        assert_eq!(stored.iter().collect::<BTreeSet<_>>().len(), stored.len());
    }
}

#[test]
fn accounts_sharing_a_backend_stay_isolated_under_contention() {
    let backend: Arc<dyn RecordBackend> = Arc::new(MemoryRecordBackend::new());
    let alice_counter = CountingBackend::new(backend.clone());
    let bob_counter = CountingBackend::new(backend.clone());
    let alice = Arc::new(store(alice_counter.clone(), "alice", 1));
    let bob = Arc::new(store(bob_counter.clone(), "bob", 2));
    let (a, b) = thread::scope(|scope| {
        let a =
            scope.spawn(|| run_writers(std::slice::from_ref(&alice), &alice_counter, 4, 10, false));
        let b = scope.spawn(|| run_writers(std::slice::from_ref(&bob), &bob_counter, 4, 10, false));
        (a.join().unwrap(), b.join().unwrap())
    });
    assert_exact(&alice, &a, &alice_counter);
    assert_exact(&bob, &b, &bob_counter);
    // Same channel id, two records, each readable only with its own key.
    let records = backend.list_by_prefix("u:").unwrap();
    assert_eq!(records.len(), 2);
    assert!(
        records.iter().any(|r| r.user_id == "alice") && records.iter().any(|r| r.user_id == "bob")
    );
    let mut stolen = records.into_iter().find(|r| r.user_id == "bob").unwrap();
    stolen.id = stolen.id.replace("u:bob", "u:alice");
    stolen.user_id = "alice".into();
    let target = Arc::new(MemoryRecordBackend::new());
    target.insert_raw(&stolen.id.clone(), stolen);
    let thief = store(target, "alice", 1);
    // The history record id is `channel:<id>`, not the raw channel id: the
    // original form of this check looked up a record that does not exist,
    // read `Ok(None)` and failed without ever testing the cryptography.
    let history_record = bridge_core::history::history_record_id(CHANNEL).unwrap();
    let stolen_read = thief
        .get_json(Namespace::History, &history_record)
        .unwrap_err();
    assert_eq!(stolen_read.kind(), ErrorKind::Corruption);
}

#[test]
fn a_panicking_transform_leaves_the_record_intact_and_the_store_usable() {
    let counter = CountingBackend::new(Arc::new(MemoryRecordBackend::new()));
    let shared = Arc::new(store(counter.clone(), "alice", 1));
    shared
        .update_json(Namespace::History, "r", |_| Ok(Update::Put(json!([1]))))
        .unwrap();
    let crashed = {
        let shared = shared.clone();
        thread::spawn(move || {
            catch_unwind(AssertUnwindSafe(|| {
                let _ = shared.update_json(Namespace::History, "r", |_| -> Result<Update> {
                    panic!("interrupted mid-update")
                });
            }))
            .is_err()
        })
        .join()
        .unwrap()
    };
    assert!(crashed);
    // The shard mutex was poisoned by the panic; it must not wedge the record.
    let after = shared
        .update_json(Namespace::History, "r", |current| {
            let mut list = current.unwrap();
            list.as_array_mut().unwrap().push(json!(2));
            Ok(Update::Put(list))
        })
        .unwrap();
    assert_eq!(after, Some(json!([1, 2])));
}

#[test]
fn a_transform_that_writes_the_same_record_does_not_deadlock() {
    let counter = CountingBackend::new(Arc::new(MemoryRecordBackend::new()));
    let shared = store(counter.clone(), "alice", 1);
    let mut nested = false;
    let result = shared
        .update_json(Namespace::History, "r", |current| {
            if !nested {
                nested = true;
                // Re-entrant atomic update on the same record from inside the
                // transform: must take the CAS-only path, not the shard lock.
                shared
                    .update_json(Namespace::History, "r", |_| {
                        Ok(Update::Put(json!(["inner"])))
                    })
                    .unwrap();
            }
            let mut list = current.unwrap_or_else(|| json!([]));
            list.as_array_mut().unwrap().push(json!("outer"));
            Ok(Update::Put(list))
        })
        .unwrap();
    // The outer CAS lost once to the inner commit and re-ran on its value.
    assert_eq!(result, Some(json!(["inner", "outer"])));
    assert_eq!(counter.false_losses.load(Ordering::SeqCst), 0);
    assert_eq!(counter.losses.load(Ordering::SeqCst), 1);
}

fn assert_mismatched_cas_is_rejected(backend: Arc<dyn RecordBackend>) {
    let store = store(backend.clone(), "alice", 1);
    for id in ["a", "b"] {
        store
            .put_json(Namespace::History, id, &json!(id), 1.0, None)
            .unwrap();
    }
    let before = backend.list_by_prefix("u:").unwrap();
    let a = &before[0];
    let b = &before[1];
    for (expected, replacement) in [(Some(b), None), (Some(a), Some(b))] {
        let error = backend
            .compare_and_swap(&a.id, expected, replacement, &|| true)
            .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::Invalid);
        assert_eq!(
            error.message(),
            "Record ID does not match the requested exchange"
        );
        assert_eq!(backend.list_by_prefix("u:").unwrap(), before);
    }
}

#[test]
fn memory_cas_rejects_mismatched_record_ids() {
    assert_mismatched_cas_is_rejected(Arc::new(MemoryRecordBackend::new()));
}

#[cfg(feature = "sqlite")]
#[test]
fn sqlite_cas_rejects_mismatched_record_ids() {
    let backend = bridge_core::sqlite::SqliteRecordBackend::open_in_memory().unwrap();
    assert_mismatched_cas_is_rejected(Arc::new(backend));
}

#[cfg(feature = "sqlite")]
mod processes {
    use super::*;
    use bridge_core::sqlite::SqliteRecordBackend;
    use std::fs::File;
    use std::io::{self, Write};
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    const CHILD_DIR: &str = "BRIDGE_CONCURRENCY_TEST_CHILD_DIR";
    const TIMEOUT: Duration = Duration::from_secs(15);

    fn wait_for(description: &str, mut ready: impl FnMut() -> bool) {
        let deadline = Instant::now() + TIMEOUT;
        while !ready() {
            assert!(
                Instant::now() < deadline,
                "timed out waiting for {description}"
            );
            thread::sleep(Duration::from_millis(10));
        }
    }

    struct TestChild {
        process: Child,
        transcript: Option<PathBuf>,
    }

    impl TestChild {
        fn spawn(name: &str, dir: &Path) -> Self {
            let transcript = dir.join("subprocess.log");
            let output = File::create(&transcript).unwrap();
            let process = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", name, "--nocapture"])
                .env(CHILD_DIR, dir)
                .stdin(Stdio::null())
                .stdout(Stdio::from(output.try_clone().unwrap()))
                .stderr(Stdio::from(output))
                .spawn()
                .unwrap();
            Self {
                process,
                transcript: Some(transcript),
            }
        }

        fn wait_for_start(&mut self, marker: &Path) {
            wait_for("the subprocess marker", || {
                assert!(
                    self.process.try_wait().unwrap().is_none(),
                    "subprocess exited before signaling"
                );
                marker.is_file()
            });
        }

        fn finish(mut self) {
            wait_for("subprocess exit", || {
                self.process.try_wait().unwrap().is_some()
            });
            let status = self.process.wait().unwrap();
            self.emit_transcript().unwrap();
            assert!(status.success(), "subprocess failed: {status}");
        }

        fn emit_transcript(&mut self) -> io::Result<()> {
            if let Some(path) = self.transcript.take() {
                // The child has exited. Write its complete output under the
                // parent's stdout lock so libtest progress cannot split it.
                io::stdout().lock().write_all(&std::fs::read(path)?)?;
            }
            Ok(())
        }
    }

    impl Drop for TestChild {
        fn drop(&mut self) {
            if let Ok(None) = self.process.try_wait() {
                let _ = self.process.kill();
                let _ = self.process.wait();
            }
            let _ = self.emit_transcript();
        }
    }

    fn open(dir: &Path) -> EncryptedLocalStore {
        store(
            Arc::new(SqliteRecordBackend::open(dir.join("cache.sqlite")).unwrap()),
            "alice",
            1,
        )
    }

    fn append_value(current: Value, item: &str) -> Update {
        let mut next = current;
        next.as_array_mut().unwrap().push(json!(item));
        Update::Put(next)
    }

    #[test]
    fn a_real_process_retries_a_lost_sqlite_generation() {
        if let Some(dir) = std::env::var_os(CHILD_DIR).map(PathBuf::from) {
            let backend = CountingBackend::new(Arc::new(
                SqliteRecordBackend::open(dir.join("cache.sqlite")).unwrap(),
            ));
            let child = store(backend.clone(), "alice", 1);
            let mut attempts = 0;
            let result = child
                .update_json(Namespace::History, "r", |current| {
                    attempts += 1;
                    let current = current.unwrap();
                    if attempts == 1 {
                        assert_eq!(current, json!(["initial"]));
                        std::fs::write(dir.join("expected-read"), []).unwrap();
                        wait_for("the competing commit", || dir.join("released").is_file());
                    }
                    Ok(append_value(current, "child"))
                })
                .unwrap();
            assert_eq!(attempts, 2);
            assert_eq!(backend.calls.load(Ordering::SeqCst), 2);
            assert_eq!(backend.losses.load(Ordering::SeqCst), 1);
            assert_eq!(backend.false_losses.load(Ordering::SeqCst), 0);
            assert_eq!(result, Some(json!(["initial", "parent", "child"])));
            return;
        }

        let dir = tempfile::tempdir().unwrap();
        let parent = open(dir.path());
        parent
            .put_json(Namespace::History, "r", &json!(["initial"]), 1.0, None)
            .unwrap();
        let mut child = TestChild::spawn(
            "processes::a_real_process_retries_a_lost_sqlite_generation",
            dir.path(),
        );
        child.wait_for_start(&dir.path().join("expected-read"));
        parent
            .update_json(Namespace::History, "r", |current| {
                Ok(append_value(current.unwrap(), "parent"))
            })
            .unwrap();
        std::fs::write(dir.path().join("released"), []).unwrap();
        child.finish();
        assert_eq!(
            parent.get_json(Namespace::History, "r").unwrap(),
            Some(json!(["initial", "parent", "child"]))
        );
    }

    #[test]
    fn a_real_process_exit_rolls_back_an_uncommitted_transaction() {
        if let Some(dir) = std::env::var_os(CHILD_DIR).map(PathBuf::from) {
            let dying = SqliteRecordBackend::open(dir.join("cache.sqlite")).unwrap();
            dying.execute_raw("BEGIN IMMEDIATE; UPDATE local_first_records SET envelope = 'torn' WHERE record_id = 'r';").unwrap();
            std::fs::write(dir.join("transaction-open"), []).unwrap();
            wait_for("permission to exit the subprocess", || {
                dir.join("released").is_file()
            });
            // Exit with the native connection open, bypassing Rust's Drop.
            std::process::exit(0);
        }

        let dir = tempfile::tempdir().unwrap();
        let parent = open(dir.path());
        parent
            .put_json(Namespace::History, "r", &json!(["committed"]), 1.0, None)
            .unwrap();
        let mut child = TestChild::spawn(
            "processes::a_real_process_exit_rolls_back_an_uncommitted_transaction",
            dir.path(),
        );
        child.wait_for_start(&dir.path().join("transaction-open"));
        assert_eq!(
            parent.get_json(Namespace::History, "r").unwrap(),
            Some(json!(["committed"]))
        );
        std::fs::write(dir.path().join("released"), []).unwrap();
        child.finish();
        let next = parent
            .update_json(Namespace::History, "r", |current| {
                Ok(append_value(current.unwrap(), "next"))
            })
            .unwrap();
        assert_eq!(next, Some(json!(["committed", "next"])));
    }
}
