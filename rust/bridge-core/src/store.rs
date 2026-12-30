//! Port of `EncryptedLocalStore` (`local-first/store.ts`) plus the erasure
//! guard from `erased-accounts.ts`.
//!
//! The physical backend is replaceable ([`RecordBackend`]); values cross it
//! only as AES-GCM envelopes. Encryption is either a [`KeyProvider`] (key
//! handle in process) or a [`LocalCipher`] (key stays inside a native
//! keystore, like the iOS Keychain adapter).

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, Weak};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

use crate::crypto::{LocalFirstEnvelope, LocalKey, decrypt_local_json, encrypt_local_json};
use crate::error::{Error, ErrorKind, Result};
use crate::jscompat::utf16_len;
use crate::record::{
    EncryptedLocalRecord, LOCAL_FIRST_RECORD_VERSION, Namespace, local_namespace_prefix,
    local_record_id, local_record_scope, local_user_prefix, same_encrypted_record,
};

const MAX_ATOMIC_WRITE_ATTEMPTS: usize = 8;
const ATOMIC_WRITE_SHARDS: usize = 16;
const ERASED_MESSAGE: &str = "Local data for this account was erased";
/// Upper bound of one backoff sleep (attempt 7 caps here); total < 60 ms.
const MAX_BACKOFF_MICROS: u64 = 25_600;

thread_local! {
    /// Whether this thread is inside `update_json_inner`.
    static ATOMIC_UPDATE_DEPTH: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Marks this thread as inside an atomic update; restores the previous
/// state on drop, including when the transform panics.
struct DepthGuard(bool);

impl DepthGuard {
    fn enter() -> Self {
        Self(ATOMIC_UPDATE_DEPTH.replace(true))
    }
}

impl Drop for DepthGuard {
    fn drop(&mut self) {
        ATOMIC_UPDATE_DEPTH.set(self.0);
    }
}

/// A record that fails to decrypt is corruption, but a key that cannot be
/// obtained (OS keystore down: `Backend`; account erased: `Erased`) is not:
/// reporting it as corruption could make a shell discard intact data.
fn authentication_error(error: Error, message: &str) -> Error {
    match error.kind() {
        ErrorKind::Backend | ErrorKind::Erased => error,
        _ => Error::new(ErrorKind::Corruption, message),
    }
}

/// Full-jitter exponential backoff: uniform in `[0, 200µs · 2^(attempt-1)]`.
fn cas_backoff(attempt: usize) {
    use std::hash::BuildHasher;
    let ceiling = (200_u64 << attempt.saturating_sub(1).min(7)).min(MAX_BACKOFF_MICROS);
    // RandomState is seeded from the OS per thread and advanced per instance.
    let random = std::collections::hash_map::RandomState::new().hash_one(attempt);
    std::thread::sleep(std::time::Duration::from_micros(random % (ceiling + 1)));
}

/// `RecordMutationGuard`: checked immediately before the physical write.
pub type Guard<'a> = Option<&'a dyn Fn() -> bool>;

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The per-record write shards behind `update_json`.
type AtomicWriteShards = [Mutex<()>; ATOMIC_WRITE_SHARDS];

/// Write shards shared by every store handle over one physical backend
/// (see [`RecordBackend::coordination_key`]). Entries die with their last
/// store; the registry is pruned on every lookup.
static SHARED_WRITE_SHARDS: LazyLock<Mutex<HashMap<String, Weak<AtomicWriteShards>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn fresh_shards() -> Arc<AtomicWriteShards> {
    Arc::new(std::array::from_fn(|_| Mutex::new(())))
}

/// Shards for a new store handle: shared when the backend names a
/// coordination key, private otherwise.
fn write_shards_for(key: Option<&str>) -> Arc<AtomicWriteShards> {
    let Some(key) = key else {
        return fresh_shards();
    };
    let mut registry = lock(&SHARED_WRITE_SHARDS);
    registry.retain(|_, shared| shared.strong_count() > 0);
    registry
        .get(key)
        .and_then(Weak::upgrade)
        .unwrap_or_else(|| {
            let shared = fresh_shards();
            registry.insert(key.to_string(), Arc::downgrade(&shared));
            shared
        })
}

/// `LocalFirstRecordBackend`.
pub trait RecordBackend: Send + Sync {
    fn kind(&self) -> &str;
    fn durable(&self) -> bool;
    /// Identity of the physical storage behind this backend. Store handles
    /// that return the same key serialize their optimistic updates through
    /// one set of write shards, so cross-handle contention in this process
    /// cannot starve the bounded CAS retry budget. `None` (the default)
    /// keeps each handle's shards private. Writers in other processes
    /// always arbitrate purely through [`RecordBackend::compare_and_swap`].
    fn coordination_key(&self) -> Option<String> {
        None
    }
    fn get(&self, id: &str) -> Result<Option<EncryptedLocalRecord>>;
    fn put(&self, record: &EncryptedLocalRecord, guard: Guard<'_>) -> Result<()>;
    fn delete(&self, id: &str, guard: Guard<'_>) -> Result<()>;
    /// Whether [`RecordBackend::compare_and_swap`] is implemented (`backend.compareAndSwap` present in JS).
    fn supports_compare_and_swap(&self) -> bool {
        false
    }
    /// Atomic replace-if-unchanged. Supplied records must have the requested
    /// id. Backends without it cannot serve `update_json`.
    fn compare_and_swap(
        &self,
        _id: &str,
        _expected: Option<&EncryptedLocalRecord>,
        _replacement: Option<&EncryptedLocalRecord>,
        _guard: &dyn Fn() -> bool,
    ) -> Result<bool> {
        Err(Error::new(
            ErrorKind::Backend,
            "Atomic local-first record updates are unavailable",
        ))
    }
    /// Records whose id starts with `prefix`, ordered by id.
    fn list_by_prefix(&self, prefix: &str) -> Result<Vec<EncryptedLocalRecord>>;
    fn clear_prefix(&self, prefix: &str) -> Result<()>;
    fn close(&self) {}
}

pub(crate) fn require_exchange_id(
    id: &str,
    expected: Option<&EncryptedLocalRecord>,
    replacement: Option<&EncryptedLocalRecord>,
) -> Result<()> {
    if expected
        .into_iter()
        .chain(replacement)
        .any(|row| row.id != id)
    {
        return Err(Error::invalid(
            "Record ID does not match the requested exchange",
        ));
    }
    Ok(())
}

/// `LocalFirstKeyProvider`.
pub trait KeyProvider: Send + Sync {
    fn kind(&self) -> &str;
    fn durable(&self) -> bool;
    /// Read an existing key without creating or replacing credentials.
    fn get_existing(&self, user_id: &str) -> Result<Option<Arc<LocalKey>>>;
    /// Get the current key or provision one for an explicit encrypted write.
    fn get_or_create(&self, user_id: &str) -> Result<Arc<LocalKey>>;
    fn delete(&self, user_id: &str) -> Result<()>;
    fn close(&self) {}
}

/// `LocalFirstCipher`: a platform cipher whose key never enters this process.
pub trait LocalCipher: Send + Sync {
    fn user_id(&self) -> &str;
    fn kind(&self) -> &str;
    fn durable(&self) -> bool;
    fn encrypt_json(&self, value: &Value, scope: &str) -> Result<LocalFirstEnvelope>;
    fn decrypt_json(&self, envelope: &LocalFirstEnvelope, scope: &str) -> Result<Value>;
    fn delete_key(&self) -> Result<()>;
    fn close(&self) {}
}

/// Accounts whose local data was erased (`isLocalAccountErased`).
pub trait ErasureRegistry: Send + Sync {
    fn is_erased(&self, user_id: &str) -> bool;
}

/// In-memory registry (`markLocalAccountErased`). A durable shell persists the
/// marks itself and seeds this registry at startup.
#[derive(Debug, Default)]
pub struct MemoryErasureRegistry {
    marked: Mutex<Vec<String>>,
}

impl MemoryErasureRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Mark first, delete second.
    pub fn mark(&self, user_id: &str) -> Result<()> {
        if user_id.is_empty() || utf16_len(user_id) > 256 {
            return Err(Error::invalid("A valid account id is required"));
        }
        let mut marked = lock(&self.marked);
        if !marked.iter().any(|id| id == user_id) {
            marked.push(user_id.to_string());
        }
        Ok(())
    }

    pub fn erased_accounts(&self) -> Vec<String> {
        lock(&self.marked).clone()
    }
}

impl ErasureRegistry for MemoryErasureRegistry {
    fn is_erased(&self, user_id: &str) -> bool {
        lock(&self.marked).iter().any(|id| id == user_id)
    }
}

/// Source of `Date.now()`.
pub trait Clock: Send + Sync {
    fn now_ms(&self) -> f64;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> f64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as f64)
            .unwrap_or(0.0)
    }
}

/// A clock that always returns the same instant (tests, replays).
#[derive(Debug, Clone, Copy)]
pub struct FixedClock(pub f64);

impl Clock for FixedClock {
    fn now_ms(&self) -> f64 {
        self.0
    }
}

enum Encryption {
    Keys(Arc<dyn KeyProvider>),
    Cipher(Arc<dyn LocalCipher>),
}

/// One decrypted row from [`EncryptedLocalStore::list`].
#[derive(Debug, Clone, PartialEq)]
pub struct ListedRecord {
    pub record_id: String,
    pub value: Value,
    pub updated_at: f64,
}

/// What an `update_json` transform decided.
#[derive(Debug, Clone, PartialEq)]
pub enum Update {
    /// JS `undefined`: leave the record as it is.
    Keep,
    /// JS `null`: delete the record.
    Delete,
    /// Replace the record.
    Put(Value),
}

/// `EncryptedLocalStore`.
pub struct EncryptedLocalStore {
    user_id: String,
    backend: Arc<dyn RecordBackend>,
    encryption: Encryption,
    erasure: Arc<dyn ErasureRegistry>,
    clock: Arc<dyn Clock>,
    durable: bool,
    atomic_writes: Arc<AtomicWriteShards>,
}

impl fmt::Debug for EncryptedLocalStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EncryptedLocalStore")
            .field("user_id", &self.user_id)
            .field("backend", &self.backend.kind())
            .field("key_provider", &self.key_provider_kind())
            .field("durable", &self.durable)
            .finish()
    }
}

impl EncryptedLocalStore {
    fn validate_user(user_id: &str) -> Result<()> {
        local_user_prefix(user_id).map(|_| ())
    }

    pub fn with_key_provider(
        user_id: &str,
        backend: Arc<dyn RecordBackend>,
        keys: Arc<dyn KeyProvider>,
        erasure: Arc<dyn ErasureRegistry>,
    ) -> Result<Self> {
        Self::validate_user(user_id)?;
        let durable = backend.durable() && keys.durable();
        let atomic_writes = write_shards_for(backend.coordination_key().as_deref());
        Ok(Self {
            user_id: user_id.to_string(),
            backend,
            encryption: Encryption::Keys(keys),
            erasure,
            clock: Arc::new(SystemClock),
            durable,
            atomic_writes,
        })
    }

    pub fn with_cipher(
        user_id: &str,
        backend: Arc<dyn RecordBackend>,
        cipher: Arc<dyn LocalCipher>,
        erasure: Arc<dyn ErasureRegistry>,
    ) -> Result<Self> {
        Self::validate_user(user_id)?;
        if cipher.user_id() != user_id {
            return Err(Error::invalid(
                "Exactly one account-bound local encryption provider is required",
            ));
        }
        let durable = backend.durable() && cipher.durable();
        let atomic_writes = write_shards_for(backend.coordination_key().as_deref());
        Ok(Self {
            user_id: user_id.to_string(),
            backend,
            encryption: Encryption::Cipher(cipher),
            erasure,
            clock: Arc::new(SystemClock),
            durable,
            atomic_writes,
        })
    }

    pub fn with_clock(mut self, clock: Arc<dyn Clock>) -> Self {
        self.clock = clock;
        self
    }

    pub fn user_id(&self) -> &str {
        &self.user_id
    }

    pub fn durable(&self) -> bool {
        self.durable
    }

    pub fn now(&self) -> f64 {
        self.clock.now_ms()
    }

    pub fn backend_kind(&self) -> &str {
        self.backend.kind()
    }

    pub fn key_provider_kind(&self) -> &str {
        match &self.encryption {
            Encryption::Keys(keys) => keys.kind(),
            Encryption::Cipher(cipher) => cipher.kind(),
        }
    }

    pub(crate) fn is_erased(&self) -> bool {
        self.erasure.is_erased(&self.user_id)
    }

    fn encrypt(&self, value: &Value, scope: &str) -> Result<LocalFirstEnvelope> {
        match &self.encryption {
            Encryption::Cipher(cipher) => cipher.encrypt_json(value, scope),
            Encryption::Keys(keys) => {
                // An erased account never gets a key again: `get_or_create`
                // would provision a fresh one in the OS keystore after the
                // wipe deleted it (erased-accounts.ts; the JS key providers
                // refuse the same way).
                if self.is_erased() {
                    return Err(Error::new(ErrorKind::Erased, ERASED_MESSAGE));
                }
                let key = keys.get_or_create(&self.user_id)?;
                encrypt_local_json(&key, value, scope)
            }
        }
    }

    fn decrypt(&self, envelope: &LocalFirstEnvelope, scope: &str) -> Result<Value> {
        match &self.encryption {
            Encryption::Cipher(cipher) => cipher.decrypt_json(envelope, scope),
            Encryption::Keys(keys) => {
                let key = keys
                    .get_existing(&self.user_id)?
                    .ok_or_else(|| Error::new(ErrorKind::Backend, "Local-first key is missing"))?;
                decrypt_local_json(&key, envelope, scope)
            }
        }
    }

    fn encode_record(
        &self,
        namespace: Namespace,
        record_id: &str,
        value: &Value,
        updated_at: f64,
    ) -> Result<EncryptedLocalRecord> {
        let id = local_record_id(&self.user_id, namespace, record_id)?;
        let scope = local_record_scope(&self.user_id, namespace, record_id)?;
        Ok(EncryptedLocalRecord {
            id,
            user_id: self.user_id.clone(),
            namespace,
            record_id: record_id.to_string(),
            v: LOCAL_FIRST_RECORD_VERSION,
            envelope: self.encrypt(value, &scope)?,
            updated_at,
        })
    }

    fn valid_record(
        &self,
        record: &EncryptedLocalRecord,
        namespace: Namespace,
        record_id: &str,
    ) -> bool {
        record.v == LOCAL_FIRST_RECORD_VERSION
            && record.user_id == self.user_id
            && record.namespace == namespace
            && record.record_id == record_id
            && local_record_id(&self.user_id, namespace, record_id).is_ok_and(|id| id == record.id)
            && record.updated_at.is_finite()
    }

    fn decode_record(
        &self,
        record: Option<&EncryptedLocalRecord>,
        namespace: Namespace,
        record_id: &str,
    ) -> Result<Option<Value>> {
        let Some(record) = record else {
            return Ok(None);
        };
        if !self.valid_record(record, namespace, record_id) {
            return Err(Error::new(
                ErrorKind::Corruption,
                "Local-first record metadata is invalid",
            ));
        }
        local_record_scope(&self.user_id, namespace, record_id)
            .and_then(|scope| self.decrypt(&record.envelope, &scope))
            .map(Some)
            .map_err(|error| {
                authentication_error(error, "Local-first record authentication failed")
            })
    }

    /// `putJson`.
    pub fn put_json(
        &self,
        namespace: Namespace,
        record_id: &str,
        value: &Value,
        updated_at: f64,
        guard: Guard<'_>,
    ) -> Result<()> {
        if !updated_at.is_finite() || updated_at < 0.0 {
            return Err(Error::invalid("updatedAt is invalid"));
        }
        if guard.is_some_and(|g| !g()) {
            return Ok(());
        }
        let record = self.encode_record(namespace, record_id, value, updated_at)?;
        // A write already in flight when the account was erased is dropped.
        if self.is_erased() {
            return Err(Error::new(ErrorKind::Erased, ERASED_MESSAGE));
        }
        if guard.is_some_and(|g| !g()) {
            return Ok(());
        }
        self.backend.put(&record, guard)
    }

    /// `getJson`.
    pub fn get_json(&self, namespace: Namespace, record_id: &str) -> Result<Option<Value>> {
        let id = local_record_id(&self.user_id, namespace, record_id)?;
        let record = self.backend.get(&id)?;
        self.decode_record(record.as_ref(), namespace, record_id)
    }

    /// `updateJson`: optimistic read-transform-CAS loop. The transform may run
    /// again on a newer value and must be free of side effects.
    pub fn update_json<F>(
        &self,
        namespace: Namespace,
        record_id: &str,
        update: F,
    ) -> Result<Option<Value>>
    where
        F: FnMut(Option<Value>) -> Result<Update>,
    {
        self.update_json_inner(namespace, record_id, None, update)
    }

    /// Atomic write with the caller's timestamp, as used by `put_json`.
    pub(crate) fn update_json_at<F>(
        &self,
        namespace: Namespace,
        record_id: &str,
        updated_at: f64,
        update: F,
    ) -> Result<Option<Value>>
    where
        F: FnMut(Option<Value>) -> Result<Update>,
    {
        self.update_json_inner(namespace, record_id, Some(updated_at), update)
    }

    fn update_json_inner<F>(
        &self,
        namespace: Namespace,
        record_id: &str,
        updated_at: Option<f64>,
        mut update: F,
    ) -> Result<Option<Value>>
    where
        F: FnMut(Option<Value>) -> Result<Update>,
    {
        let id = local_record_id(&self.user_id, namespace, record_id)?;
        if !self.backend.supports_compare_and_swap() {
            return Err(Error::new(
                ErrorKind::Backend,
                "Atomic local-first record updates are unavailable",
            ));
        }
        // Root cause of the 8-thread stress failure (frozen c): optimistic
        // CAS has no fairness. With N same-store writers on one hot record,
        // each read-decrypt-transform-encrypt window loses to any of the
        // other N-1 commits, so a fixed budget of 8 attempts starves with
        // probability ~((N-1)/N)^8 per update (≈0.34 at N=8). The predicate
        // itself is exact (a lost CAS always means a real intervening
        // commit; see tests/concurrency.rs).
        //
        // Fix, part 1: callers in this process serialize per record shard,
        // so they never compete for the retry budget. The shards are shared
        // by every store handle over the same backend
        // (`RecordBackend::coordination_key`): slice 2 proved that a fixed
        // 8-attempt budget starves when independent handles coordinate only
        // through CAS (50/50 stress runs failed with Conflict). Physical CAS
        // still arbitrates across processes.
        //
        // The shard lock is skipped when this thread is already inside an
        // atomic update (a transform that itself writes): taking it again
        // would self-deadlock (std mutexes are not re-entrant) and nested
        // locks across shards/stores could deadlock between threads. The
        // nested update falls back to plain CAS, which stays correct.
        let mut hasher = DefaultHasher::new();
        id.hash(&mut hasher);
        let shard = hasher.finish() as usize % ATOMIC_WRITE_SHARDS;
        let _write = (!ATOMIC_UPDATE_DEPTH.get()).then(|| lock(&self.atomic_writes[shard]));
        let _depth = DepthGuard::enter();
        let erasure = Arc::clone(&self.erasure);
        let user_id = self.user_id.clone();
        let is_current = move || !erasure.is_erased(&user_id);
        for attempt in 0..MAX_ATOMIC_WRITE_ATTEMPTS {
            if attempt > 0 {
                // Fix, part 2: a lost CAS means another handle or process
                // committed. Back off with full jitter so independent
                // handles stop colliding in lockstep. The budget stays 8.
                cas_backoff(attempt);
            }
            if !is_current() {
                return Err(Error::new(ErrorKind::Erased, ERASED_MESSAGE));
            }
            let expected = self.backend.get(&id)?;
            let current = self.decode_record(expected.as_ref(), namespace, record_id)?;
            if !is_current() {
                return Err(Error::new(ErrorKind::Erased, ERASED_MESSAGE));
            }
            let (replacement, next) = match update(current.clone())? {
                Update::Keep => return Ok(current),
                Update::Delete => (None, None),
                Update::Put(value) => {
                    if updated_at.is_some_and(|time| !time.is_finite() || time < 0.0) {
                        return Err(Error::invalid("updatedAt is invalid"));
                    }
                    let time = updated_at.unwrap_or_else(|| self.now());
                    let record = self.encode_record(namespace, record_id, &value, time)?;
                    (Some(record), Some(value))
                }
            };
            if self.backend.compare_and_swap(
                &id,
                expected.as_ref(),
                replacement.as_ref(),
                &is_current,
            )? {
                return Ok(next);
            }
        }
        Err(Error::new(
            ErrorKind::Conflict,
            "Concurrent local-first update could not be committed",
        ))
    }

    /// `delete`.
    pub fn delete(&self, namespace: Namespace, record_id: &str, guard: Guard<'_>) -> Result<()> {
        let id = local_record_id(&self.user_id, namespace, record_id)?;
        self.backend.delete(&id, guard)
    }

    /// `list`: every record of a namespace, decrypted, oldest `updatedAt` first.
    pub fn list(&self, namespace: Namespace) -> Result<Vec<ListedRecord>> {
        let rows = self
            .backend
            .list_by_prefix(&local_namespace_prefix(&self.user_id, namespace)?)?;
        let mut result = Vec::with_capacity(rows.len());
        for row in rows {
            let well_formed = row.user_id == self.user_id
                && row.namespace == namespace
                && row.v == LOCAL_FIRST_RECORD_VERSION
                && local_record_id(&self.user_id, namespace, &row.record_id)
                    .is_ok_and(|id| id == row.id);
            if !well_formed {
                return Err(Error::new(
                    ErrorKind::Corruption,
                    "Local-first namespace contains an invalid record",
                ));
            }
            let value = local_record_scope(&self.user_id, namespace, &row.record_id)
                .and_then(|scope| self.decrypt(&row.envelope, &scope))
                .map_err(|error| {
                    authentication_error(error, "Local-first namespace authentication failed")
                })?;
            result.push(ListedRecord {
                record_id: row.record_id,
                value,
                updated_at: row.updated_at,
            });
        }
        result.sort_by(|a, b| {
            a.updated_at
                .partial_cmp(&b.updated_at)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        Ok(result)
    }

    /// The records of this account that cannot be opened: broken ones, and all of them when the
    /// key they were written under is gone. One keeps its whole namespace from being read.
    pub fn unreadable(&self) -> Result<Vec<String>> {
        let rows = self
            .backend
            .list_by_prefix(&local_user_prefix(&self.user_id)?)?;
        let key_is_gone = match &self.encryption {
            Encryption::Keys(keys) => keys.get_existing(&self.user_id)?.is_none(),
            Encryption::Cipher(_) => false,
        };
        let mut found = Vec::new();
        for row in rows {
            if !key_is_gone {
                match self.decode_record(Some(&row), row.namespace, &row.record_id) {
                    Ok(_) => continue,
                    Err(e) if e.kind() == ErrorKind::Corruption => {}
                    Err(e) => return Err(e),
                }
            }
            found.push(row.id);
        }
        Ok(found)
    }

    /// Take the [`Self::unreadable`] records out of a database that was repaired, which leaves a
    /// copy of everything behind. Returns how many.
    pub fn drop_unreadable(&self) -> Result<usize> {
        let found = self.unreadable()?;
        for id in &found {
            self.backend.delete(id, None)?;
        }
        Ok(found.len())
    }

    /// `clearNamespace`.
    pub fn clear_namespace(&self, namespace: Namespace) -> Result<()> {
        self.backend
            .clear_prefix(&local_namespace_prefix(&self.user_id, namespace)?)
    }

    /// `wipeAccount`: records first, key second, so a partial failure leaves
    /// data recoverable instead of orphaned.
    pub fn wipe_account(&self) -> Result<()> {
        self.backend
            .clear_prefix(&local_user_prefix(&self.user_id)?)?;
        match &self.encryption {
            Encryption::Cipher(cipher) => cipher.delete_key(),
            Encryption::Keys(keys) => keys.delete(&self.user_id),
        }
    }

    pub fn close(&self) {
        self.backend.close();
        match &self.encryption {
            Encryption::Cipher(cipher) => cipher.close(),
            Encryption::Keys(keys) => keys.close(),
        }
    }
}

/// `MemoryRecordBackend` (non-durable). Ordered by id like IndexedDB and SQLite.
#[derive(Debug)]
pub struct MemoryRecordBackend {
    /// Coordination identity: Arcs to one instance share it, distinct
    /// instances never do.
    coordination_id: u64,
    records: Mutex<BTreeMap<String, EncryptedLocalRecord>>,
}

static MEMORY_BACKEND_SEQUENCE: AtomicU64 = AtomicU64::new(0);

impl MemoryRecordBackend {
    pub fn new() -> Self {
        Self {
            coordination_id: MEMORY_BACKEND_SEQUENCE.fetch_add(1, Ordering::SeqCst),
            records: Mutex::new(BTreeMap::new()),
        }
    }

    /// Test-only corruption hook: store a record under any id unvalidated.
    pub fn insert_raw(&self, id: &str, record: EncryptedLocalRecord) {
        lock(&self.records).insert(id.to_string(), record);
    }

    /// Every stored record, ordered by id.
    pub fn snapshot(&self) -> Vec<EncryptedLocalRecord> {
        lock(&self.records).values().cloned().collect()
    }
}

impl Default for MemoryRecordBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl RecordBackend for MemoryRecordBackend {
    fn kind(&self) -> &str {
        "memory"
    }

    fn coordination_key(&self) -> Option<String> {
        Some(format!("memory:{}", self.coordination_id))
    }

    fn supports_compare_and_swap(&self) -> bool {
        true
    }

    fn durable(&self) -> bool {
        false
    }

    fn get(&self, id: &str) -> Result<Option<EncryptedLocalRecord>> {
        Ok(lock(&self.records).get(id).cloned())
    }

    fn put(&self, record: &EncryptedLocalRecord, guard: Guard<'_>) -> Result<()> {
        let mut records = lock(&self.records);
        if guard.is_some_and(|g| !g()) {
            return Ok(());
        }
        records.insert(record.id.clone(), record.clone());
        Ok(())
    }

    fn delete(&self, id: &str, guard: Guard<'_>) -> Result<()> {
        let mut records = lock(&self.records);
        if guard.is_some_and(|g| !g()) {
            return Ok(());
        }
        records.remove(id);
        Ok(())
    }

    fn compare_and_swap(
        &self,
        id: &str,
        expected: Option<&EncryptedLocalRecord>,
        replacement: Option<&EncryptedLocalRecord>,
        guard: &dyn Fn() -> bool,
    ) -> Result<bool> {
        require_exchange_id(id, expected, replacement)?;
        let mut records = lock(&self.records);
        if !guard() || !same_encrypted_record(records.get(id), expected) {
            return Ok(false);
        }
        match replacement {
            Some(record) => {
                records.insert(id.to_string(), record.clone());
            }
            None => {
                records.remove(id);
            }
        }
        Ok(true)
    }

    fn list_by_prefix(&self, prefix: &str) -> Result<Vec<EncryptedLocalRecord>> {
        Ok(lock(&self.records)
            .range(prefix.to_string()..)
            .take_while(|(id, _)| id.starts_with(prefix))
            .map(|(_, record)| record.clone())
            .collect())
    }

    fn clear_prefix(&self, prefix: &str) -> Result<()> {
        lock(&self.records).retain(|id, _| !id.starts_with(prefix));
        Ok(())
    }
}

/// `MemoryKeyProvider`: one key per account, created on first write.
#[derive(Debug, Default)]
pub struct MemoryKeyProvider {
    keys: Mutex<HashMap<String, Arc<LocalKey>>>,
}

impl MemoryKeyProvider {
    pub fn new() -> Self {
        Self::default()
    }

    /// Install a known key (keystore adapters, interop vectors).
    pub fn insert(&self, user_id: &str, key: LocalKey) {
        lock(&self.keys).insert(user_id.to_string(), Arc::new(key));
    }
}

impl KeyProvider for MemoryKeyProvider {
    fn kind(&self) -> &str {
        "memory"
    }

    fn durable(&self) -> bool {
        false
    }

    fn get_existing(&self, user_id: &str) -> Result<Option<Arc<LocalKey>>> {
        Ok(lock(&self.keys).get(user_id).cloned())
    }

    fn get_or_create(&self, user_id: &str) -> Result<Arc<LocalKey>> {
        // The lock is held across generation: concurrent first writes share one key.
        let mut keys = lock(&self.keys);
        Ok(Arc::clone(
            keys.entry(user_id.to_string())
                .or_insert_with(|| Arc::new(LocalKey::generate())),
        ))
    }

    fn delete(&self, user_id: &str) -> Result<()> {
        lock(&self.keys).remove(user_id);
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    pub(crate) fn memory_store(
        user: &str,
    ) -> (
        EncryptedLocalStore,
        Arc<MemoryRecordBackend>,
        Arc<MemoryErasureRegistry>,
    ) {
        let backend = Arc::new(MemoryRecordBackend::new());
        let erasure = Arc::new(MemoryErasureRegistry::new());
        let store = EncryptedLocalStore::with_key_provider(
            user,
            backend.clone(),
            Arc::new(MemoryKeyProvider::new()),
            erasure.clone(),
        )
        .unwrap()
        .with_clock(Arc::new(FixedClock(1000.0)));
        (store, backend, erasure)
    }

    #[test]
    fn put_get_list_delete() {
        let (store, backend, _) = memory_store("alice");
        assert!(!store.durable());
        assert_eq!(store.backend_kind(), "memory");
        assert_eq!(store.key_provider_kind(), "memory");
        assert_eq!(store.user_id(), "alice");
        assert!(format!("{store:?}").contains("alice"));
        store
            .put_json(Namespace::Draft, "b", &json!({"t": 2}), 20.0, None)
            .unwrap();
        store
            .put_json(Namespace::Draft, "a", &json!({"t": 1}), 10.0, None)
            .unwrap();
        store
            .put_json(Namespace::History, "a", &json!(3), 5.0, None)
            .unwrap();
        assert_eq!(
            store.get_json(Namespace::Draft, "a").unwrap(),
            Some(json!({"t": 1}))
        );
        assert_eq!(store.get_json(Namespace::Draft, "zz").unwrap(), None);
        let listed = store.list(Namespace::Draft).unwrap();
        assert_eq!(
            listed
                .iter()
                .map(|r| r.record_id.as_str())
                .collect::<Vec<_>>(),
            ["a", "b"]
        );
        assert_eq!(listed[1].updated_at, 20.0);
        store.delete(Namespace::Draft, "a", None).unwrap();
        assert_eq!(store.get_json(Namespace::Draft, "a").unwrap(), None);
        store.clear_namespace(Namespace::Draft).unwrap();
        assert!(store.list(Namespace::Draft).unwrap().is_empty());
        assert_eq!(backend.snapshot().len(), 1);
        store.wipe_account().unwrap();
        assert!(backend.snapshot().is_empty());
        store.close();
    }

    #[test]
    fn put_validation_and_guards() {
        let (store, backend, erasure) = memory_store("alice");
        assert_eq!(
            store
                .put_json(Namespace::Draft, "a", &json!(1), f64::NAN, None)
                .unwrap_err()
                .message(),
            "updatedAt is invalid"
        );
        assert!(
            store
                .put_json(Namespace::Draft, "a", &json!(1), -1.0, None)
                .is_err()
        );
        let never = || false;
        store
            .put_json(Namespace::Draft, "a", &json!(1), 1.0, Some(&never))
            .unwrap();
        assert!(backend.snapshot().is_empty());
        // Guard that flips between the two checks.
        let calls = AtomicUsize::new(0);
        let flips = || calls.fetch_add(1, Ordering::SeqCst) == 0;
        store
            .put_json(Namespace::Draft, "a", &json!(1), 1.0, Some(&flips))
            .unwrap();
        assert!(backend.snapshot().is_empty());
        // Guard that fails only at the backend.
        let calls2 = AtomicUsize::new(0);
        let late = || calls2.fetch_add(1, Ordering::SeqCst) < 2;
        store
            .put_json(Namespace::Draft, "a", &json!(1), 1.0, Some(&late))
            .unwrap();
        assert!(backend.snapshot().is_empty());
        let always = || true;
        store
            .put_json(Namespace::Draft, "a", &json!(1), 1.0, Some(&always))
            .unwrap();
        store.delete(Namespace::Draft, "a", Some(&never)).unwrap();
        assert_eq!(backend.snapshot().len(), 1);
        erasure.mark("alice").unwrap();
        erasure.mark("alice").unwrap();
        assert_eq!(erasure.erased_accounts(), ["alice"]);
        let erased = store
            .put_json(Namespace::Draft, "b", &json!(1), 1.0, None)
            .unwrap_err();
        assert_eq!(erased.kind(), ErrorKind::Erased);
        assert!(erasure.mark("").is_err());
        assert!(
            store
                .update_json(Namespace::Draft, "a", |_| Ok(Update::Keep))
                .is_err()
        );
    }

    #[test]
    fn corruption_is_reported() {
        let (store, backend, _) = memory_store("alice");
        store
            .put_json(Namespace::Draft, "a", &json!(1), 1.0, None)
            .unwrap();
        let mut record = backend.snapshot().remove(0);
        record.updated_at = f64::INFINITY;
        backend.insert_raw(&record.id, record.clone());
        assert_eq!(
            store.get_json(Namespace::Draft, "a").unwrap_err().message(),
            "Local-first record metadata is invalid"
        );
        record.updated_at = 1.0;
        record.envelope.ct = "AAAA".into();
        backend.insert_raw(&record.id, record.clone());
        let error = store.get_json(Namespace::Draft, "a").unwrap_err();
        assert_eq!(error.kind(), ErrorKind::Corruption);
        assert_eq!(error.message(), "Local-first record authentication failed");
        assert_eq!(
            store.list(Namespace::Draft).unwrap_err().message(),
            "Local-first namespace authentication failed"
        );
        record.user_id = "mallory".into();
        backend.insert_raw(&record.id.clone(), record);
        assert_eq!(
            store.list(Namespace::Draft).unwrap_err().message(),
            "Local-first namespace contains an invalid record"
        );
    }

    /// A ciphertext copied under a valid id but carrying relabelled metadata
    /// (another account, namespace, record, id or version) is rejected as
    /// corrupt before any decryption, on single reads, atomic updates and
    /// namespace listing alike.
    #[test]
    fn relabelled_record_metadata_is_rejected_before_decryption() {
        let (store, backend, _) = memory_store("alice");
        store
            .put_json(Namespace::Draft, "a", &json!({"t": 1}), 1.0, None)
            .unwrap();
        let genuine = backend.snapshot().remove(0);
        let tampered: [(&str, EncryptedLocalRecord); 5] = [
            (
                "v",
                EncryptedLocalRecord {
                    v: 2,
                    ..genuine.clone()
                },
            ),
            (
                "userId",
                EncryptedLocalRecord {
                    user_id: "mallory".into(),
                    ..genuine.clone()
                },
            ),
            (
                "namespace",
                EncryptedLocalRecord {
                    namespace: Namespace::History,
                    ..genuine.clone()
                },
            ),
            (
                "recordId",
                EncryptedLocalRecord {
                    record_id: "b".into(),
                    ..genuine.clone()
                },
            ),
            (
                "id",
                EncryptedLocalRecord {
                    id: "u:alice|n:draft|r:b".into(),
                    ..genuine.clone()
                },
            ),
        ];
        for (field, record) in tampered {
            backend.insert_raw(&genuine.id, record);
            let error = store.get_json(Namespace::Draft, "a").unwrap_err();
            assert_eq!(error.kind(), ErrorKind::Corruption, "{field}");
            assert_eq!(
                error.message(),
                "Local-first record metadata is invalid",
                "{field}"
            );
            // An atomic update never transforms or overwrites it.
            let mut called = false;
            let update = store.update_json(Namespace::Draft, "a", |_| {
                called = true;
                Ok(Update::Put(json!("overwritten")))
            });
            assert_eq!(update.unwrap_err().kind(), ErrorKind::Corruption);
            assert!(!called, "{field}: transform ran on a tampered record");
        }
        // The listing path checks namespace and version per row as well.
        for (field, record) in [
            (
                "namespace",
                EncryptedLocalRecord {
                    namespace: Namespace::History,
                    ..genuine.clone()
                },
            ),
            (
                "v",
                EncryptedLocalRecord {
                    v: 2,
                    ..genuine.clone()
                },
            ),
        ] {
            backend.insert_raw(&genuine.id, record);
            assert_eq!(
                store.list(Namespace::Draft).unwrap_err().message(),
                "Local-first namespace contains an invalid record",
                "{field}"
            );
        }
        backend.insert_raw(&genuine.id.clone(), genuine);
        assert_eq!(
            store.get_json(Namespace::Draft, "a").unwrap(),
            Some(json!({"t": 1}))
        );
    }

    /// Reads that mark the account erased while an atomic update is between
    /// its read and its transform (sign-out racing a write).
    struct EraseOnRead {
        inner: MemoryRecordBackend,
        erasure: Arc<MemoryErasureRegistry>,
        user: String,
    }

    impl RecordBackend for EraseOnRead {
        fn kind(&self) -> &str {
            "erase-on-read"
        }
        fn durable(&self) -> bool {
            false
        }
        fn supports_compare_and_swap(&self) -> bool {
            true
        }
        fn get(&self, id: &str) -> Result<Option<EncryptedLocalRecord>> {
            let record = self.inner.get(id);
            self.erasure.mark(&self.user).unwrap();
            record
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
            self.inner
                .compare_and_swap(id, expected, replacement, guard)
        }
        fn list_by_prefix(&self, prefix: &str) -> Result<Vec<EncryptedLocalRecord>> {
            self.inner.list_by_prefix(prefix)
        }
        fn clear_prefix(&self, prefix: &str) -> Result<()> {
            self.inner.clear_prefix(prefix)
        }
    }

    #[test]
    fn erasure_during_an_atomic_read_cancels_before_the_transform() {
        let erasure = Arc::new(MemoryErasureRegistry::new());
        let backend = Arc::new(EraseOnRead {
            inner: MemoryRecordBackend::new(),
            erasure: erasure.clone(),
            user: "alice".into(),
        });
        let store = EncryptedLocalStore::with_key_provider(
            "alice",
            backend.clone(),
            Arc::new(MemoryKeyProvider::new()),
            erasure,
        )
        .unwrap();
        let mut called = false;
        let error = store
            .update_json(Namespace::Outbox, "q", |_| {
                called = true;
                Ok(Update::Put(json!([1])))
            })
            .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::Erased);
        assert!(!called, "the transform must not run for an erased account");
        assert!(backend.inner.snapshot().is_empty(), "nothing was written");
    }

    #[test]
    fn atomic_writes_reject_invalid_timestamps_without_writing() {
        let (store, backend, _) = memory_store("alice");
        for bad in [f64::NAN, f64::INFINITY, -1.0] {
            let error = store
                .update_json_at(Namespace::History, "h", bad, |_| Ok(Update::Put(json!(1))))
                .unwrap_err();
            assert_eq!(error.message(), "updatedAt is invalid", "{bad}");
        }
        assert!(backend.snapshot().is_empty());
        // Keep and Delete carry no timestamp, so they are unaffected.
        assert_eq!(
            store
                .update_json_at(Namespace::History, "h", f64::NAN, |_| Ok(Update::Keep))
                .unwrap(),
            None
        );
        assert_eq!(
            store
                .update_json_at(Namespace::History, "h", 7.0, |_| Ok(Update::Put(json!(1))))
                .unwrap(),
            Some(json!(1))
        );
        assert_eq!(backend.snapshot()[0].updated_at, 7.0);
    }

    #[test]
    fn memory_cas_honours_a_failing_guard_and_registry_bounds_ids() {
        let (store, backend, erasure) = memory_store("alice");
        store
            .put_json(Namespace::Draft, "a", &json!(1), 1.0, None)
            .unwrap();
        let current = backend.snapshot().remove(0);
        // Correct expectation, but the guard (erasure fence) says no.
        assert!(
            !backend
                .compare_and_swap(&current.id, Some(&current), None, &|| false)
                .unwrap()
        );
        assert_eq!(backend.snapshot(), std::slice::from_ref(&current));
        assert!(
            backend
                .compare_and_swap(&current.id, Some(&current), None, &|| true)
                .unwrap()
        );
        assert!(backend.snapshot().is_empty());
        // Account ids over 256 UTF-16 units are refused, not truncated.
        let long = "x".repeat(257);
        assert_eq!(
            erasure.mark(&long).unwrap_err().message(),
            "A valid account id is required"
        );
        erasure.mark(&"x".repeat(256)).unwrap();
        assert_eq!(erasure.erased_accounts(), ["x".repeat(256)]);
    }

    /// Erasure that happens while the key is being fetched (a concurrent
    /// sign-out) still drops the write after encryption.
    #[derive(Debug)]
    struct EraseDuringKeyFetch {
        inner: MemoryKeyProvider,
        erasure: Arc<MemoryErasureRegistry>,
    }

    impl KeyProvider for EraseDuringKeyFetch {
        fn kind(&self) -> &str {
            "erase-during-fetch"
        }
        fn durable(&self) -> bool {
            false
        }
        fn get_existing(&self, user_id: &str) -> Result<Option<Arc<LocalKey>>> {
            self.inner.get_existing(user_id)
        }
        fn get_or_create(&self, user_id: &str) -> Result<Arc<LocalKey>> {
            let key = self.inner.get_or_create(user_id);
            self.erasure.mark(user_id).unwrap();
            key
        }
        fn delete(&self, user_id: &str) -> Result<()> {
            self.inner.delete(user_id)
        }
    }

    #[test]
    fn erased_accounts_get_no_key_and_racing_writes_are_dropped() {
        let (store, backend, erasure) = memory_store("alice");
        erasure.mark("alice").unwrap();
        let keys = Arc::new(MemoryKeyProvider::new());
        let fenced = EncryptedLocalStore::with_key_provider(
            "alice",
            backend.clone(),
            keys.clone(),
            erasure.clone(),
        )
        .unwrap();
        assert_eq!(
            fenced
                .put_json(Namespace::Draft, "a", &json!(1), 1.0, None)
                .unwrap_err()
                .kind(),
            ErrorKind::Erased
        );
        assert!(
            keys.get_existing("alice").unwrap().is_none(),
            "no key provisioned"
        );
        drop(store);

        let erasure = Arc::new(MemoryErasureRegistry::new());
        let racing = EncryptedLocalStore::with_key_provider(
            "bob",
            backend.clone(),
            Arc::new(EraseDuringKeyFetch {
                inner: MemoryKeyProvider::new(),
                erasure: erasure.clone(),
            }),
            erasure,
        )
        .unwrap();
        assert_eq!(
            racing
                .put_json(Namespace::Draft, "a", &json!(1), 1.0, None)
                .unwrap_err()
                .kind(),
            ErrorKind::Erased
        );
        assert!(
            backend.snapshot().is_empty(),
            "the racing write was dropped"
        );
    }

    #[test]
    fn update_json_cas() {
        let (store, backend, _) = memory_store("alice");
        let created = store
            .update_json(Namespace::Outbox, "q", |current| {
                assert_eq!(current, None);
                Ok(Update::Put(json!([1])))
            })
            .unwrap();
        assert_eq!(created, Some(json!([1])));
        assert_eq!(backend.snapshot()[0].updated_at, 1000.0);
        let kept = store
            .update_json(Namespace::Outbox, "q", |_| Ok(Update::Keep))
            .unwrap();
        assert_eq!(kept, Some(json!([1])));
        let failed = store.update_json(Namespace::Outbox, "q", |_| Err(Error::invalid("nope")));
        assert_eq!(failed.unwrap_err().message(), "nope");
        // A concurrent writer changes the record between read and CAS once.
        let mut raced = false;
        let result = store
            .update_json(Namespace::Outbox, "q", |current| {
                if !raced {
                    raced = true;
                    store
                        .put_json(Namespace::Outbox, "q", &json!([9]), 1.0, None)
                        .unwrap();
                }
                let mut list = current.unwrap();
                list.as_array_mut().unwrap().push(json!(2));
                Ok(Update::Put(list))
            })
            .unwrap();
        assert_eq!(result, Some(json!([9, 2])));
        let deleted = store
            .update_json(Namespace::Outbox, "q", |_| Ok(Update::Delete))
            .unwrap();
        assert_eq!(deleted, None);
        assert!(backend.snapshot().is_empty());
        // Every attempt loses the race.
        let error = store
            .update_json(Namespace::Outbox, "q", |_| {
                store
                    .put_json(Namespace::Outbox, "q", &json!(0), 1.0, None)
                    .unwrap();
                Ok(Update::Put(json!(1)))
            })
            .unwrap_err();
        assert_eq!(
            error.message(),
            "Concurrent local-first update could not be committed"
        );
    }

    struct NoCas;
    impl RecordBackend for NoCas {
        fn kind(&self) -> &str {
            "nocas"
        }
        fn durable(&self) -> bool {
            true
        }
        fn get(&self, _id: &str) -> Result<Option<EncryptedLocalRecord>> {
            Ok(None)
        }
        fn put(&self, _record: &EncryptedLocalRecord, _guard: Guard<'_>) -> Result<()> {
            Ok(())
        }
        fn delete(&self, _id: &str, _guard: Guard<'_>) -> Result<()> {
            Ok(())
        }
        fn list_by_prefix(&self, _prefix: &str) -> Result<Vec<EncryptedLocalRecord>> {
            Ok(vec![])
        }
        fn clear_prefix(&self, _prefix: &str) -> Result<()> {
            Ok(())
        }
    }

    struct TestCipher {
        user: String,
        key: LocalKey,
        deleted: AtomicUsize,
    }
    impl LocalCipher for TestCipher {
        fn user_id(&self) -> &str {
            &self.user
        }
        fn kind(&self) -> &str {
            "test-cipher"
        }
        fn durable(&self) -> bool {
            true
        }
        fn encrypt_json(&self, value: &Value, scope: &str) -> Result<LocalFirstEnvelope> {
            encrypt_local_json(&self.key, value, scope)
        }
        fn decrypt_json(&self, envelope: &LocalFirstEnvelope, scope: &str) -> Result<Value> {
            decrypt_local_json(&self.key, envelope, scope)
        }
        fn delete_key(&self) -> Result<()> {
            self.deleted.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    #[test]
    fn cipher_provider_and_missing_cas() {
        let erasure = Arc::new(MemoryErasureRegistry::new());
        let cipher = Arc::new(TestCipher {
            user: "bob".into(),
            key: LocalKey::generate(),
            deleted: AtomicUsize::new(0),
        });
        let mismatch = EncryptedLocalStore::with_cipher(
            "eve",
            Arc::new(MemoryRecordBackend::new()),
            cipher.clone(),
            erasure.clone(),
        );
        assert_eq!(
            mismatch.unwrap_err().message(),
            "Exactly one account-bound local encryption provider is required"
        );
        assert!(
            EncryptedLocalStore::with_cipher("", Arc::new(NoCas), cipher.clone(), erasure.clone())
                .is_err()
        );
        assert!(
            EncryptedLocalStore::with_key_provider(
                "",
                Arc::new(NoCas),
                Arc::new(MemoryKeyProvider::new()),
                erasure.clone()
            )
            .is_err()
        );
        let backend = Arc::new(MemoryRecordBackend::new());
        let store =
            EncryptedLocalStore::with_cipher("bob", backend, cipher.clone(), erasure.clone())
                .unwrap();
        assert_eq!(store.key_provider_kind(), "test-cipher");
        assert!(!store.durable());
        assert!(store.now() > 0.0);
        store
            .put_json(Namespace::Session, "s", &json!("x"), 1.0, None)
            .unwrap();
        assert_eq!(
            store.get_json(Namespace::Session, "s").unwrap(),
            Some(json!("x"))
        );
        store.wipe_account().unwrap();
        assert_eq!(cipher.deleted.load(Ordering::SeqCst), 1);
        store.close();

        let nocas =
            EncryptedLocalStore::with_cipher("bob", Arc::new(NoCas), cipher, erasure).unwrap();
        assert!(nocas.durable());
        assert_eq!(nocas.backend_kind(), "nocas");
        assert_eq!(
            nocas
                .update_json(Namespace::Outbox, "q", |_| Ok(Update::Keep))
                .unwrap_err()
                .message(),
            "Atomic local-first record updates are unavailable"
        );
        nocas.close();
    }

    #[test]
    fn key_provider_shares_and_deletes_keys() {
        let keys = MemoryKeyProvider::new();
        assert_eq!(keys.kind(), "memory");
        assert!(!keys.durable());
        assert!(keys.get_existing("u").unwrap().is_none());
        let a = keys.get_or_create("u").unwrap();
        let b = keys.get_or_create("u").unwrap();
        assert!(Arc::ptr_eq(&a, &b));
        keys.delete("u").unwrap();
        assert!(keys.get_existing("u").unwrap().is_none());
        assert!(!Arc::ptr_eq(&a, &keys.get_or_create("u").unwrap()));
        keys.insert("v", LocalKey::from_bytes(&[3; 32]));
        keys.close();
        assert!(FixedClock(5.0).now_ms() == 5.0);
        assert!(SystemClock.now_ms() > 1.7e12);
    }
}
