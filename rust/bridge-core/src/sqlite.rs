//! Durable [`RecordBackend`] on SQLite (feature `sqlite`).
//!
//! Uses the exact schema and statements of
//! `client/staging/bridge-core/offline/sqlite-record-backend.ts`, so a
//! database written by one is readable by the other. Rows hold encrypted
//! envelopes only. Two deliberate additions over the TS adapter:
//! - `compare_and_swap` in an IMMEDIATE transaction, so `update_json`
//!   (outbox) works on SQLite;
//! - the connection is opened by this module, so the statements have run on
//!   a real SQLite engine in this crate's tests (the TS suite uses a fake driver).

use std::path::Path;
use std::sync::Mutex;

use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};

use crate::crypto::{LOCAL_FIRST_ALGORITHM, LOCAL_FIRST_CRYPTO_VERSION, LocalFirstEnvelope};
use crate::error::{Error, ErrorKind, Result};
use crate::record::{
    EncryptedLocalRecord, LOCAL_FIRST_RECORD_VERSION, Namespace, same_encrypted_record,
};
use crate::store::{Guard, RecordBackend, lock, require_exchange_id};

pub const SQLITE_RECORD_TABLE: &str = "local_first_records";

pub mod sql {
    pub const CREATE_TABLE: &str = "CREATE TABLE IF NOT EXISTS local_first_records (id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, namespace TEXT NOT NULL, record_id TEXT NOT NULL, v INTEGER NOT NULL, envelope TEXT NOT NULL, updated_at INTEGER NOT NULL)";
    pub const GET: &str = "SELECT id, user_id, namespace, record_id, v, envelope, updated_at FROM local_first_records WHERE id = ?";
    pub const PUT: &str = "INSERT OR REPLACE INTO local_first_records (id, user_id, namespace, record_id, v, envelope, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)";
    pub const DELETE: &str = "DELETE FROM local_first_records WHERE id = ?";
    pub const LIST_BY_PREFIX: &str = "SELECT id, user_id, namespace, record_id, v, envelope, updated_at FROM local_first_records WHERE id >= ? AND instr(id, ?) = 1 ORDER BY id";
    pub const CLEAR_PREFIX: &str =
        "DELETE FROM local_first_records WHERE id >= ? AND instr(id, ?) = 1";
}

fn backend_error(error: rusqlite::Error) -> Error {
    Error::new(
        ErrorKind::Backend,
        format!("SQLite record backend failed: {error}"),
    )
}

fn assert_record(record: &EncryptedLocalRecord) -> Result<()> {
    let envelope = &record.envelope;
    let ok = !record.id.is_empty()
        && !record.user_id.is_empty()
        && !record.record_id.is_empty()
        && record.v == LOCAL_FIRST_RECORD_VERSION
        && record.updated_at.is_finite()
        && record.updated_at >= 0.0
        && envelope.v == LOCAL_FIRST_CRYPTO_VERSION
        && envelope.alg == LOCAL_FIRST_ALGORITHM
        && !envelope.iv.is_empty()
        && !envelope.ct.is_empty();
    if ok {
        Ok(())
    } else {
        Err(Error::invalid("Local record is invalid"))
    }
}

fn number(value: ValueRef<'_>) -> Option<f64> {
    match value {
        ValueRef::Integer(i) => Some(i as f64),
        ValueRef::Real(f) => Some(f),
        _ => None,
    }
}

fn text(value: ValueRef<'_>) -> Option<String> {
    value.as_str().ok().map(str::to_string)
}

fn record_from_row(row: &Row<'_>) -> rusqlite::Result<Option<EncryptedLocalRecord>> {
    let parse = || -> Option<EncryptedLocalRecord> {
        let envelope: serde_json::Value =
            serde_json::from_str(&text(row.get_ref(5).ok()?)?).ok()?;
        let record = EncryptedLocalRecord {
            id: text(row.get_ref(0).ok()?)?,
            user_id: text(row.get_ref(1).ok()?)?,
            namespace: Namespace::parse(&text(row.get_ref(2).ok()?)?)?,
            record_id: text(row.get_ref(3).ok()?)?,
            v: u32::try_from(row.get_ref(4).ok()?.as_i64().ok()?).ok()?,
            envelope: LocalFirstEnvelope::from_value(&envelope).ok()?,
            updated_at: number(row.get_ref(6).ok()?)?,
        };
        assert_record(&record).ok()?;
        Some(record)
    };
    Ok(parse())
}

fn corrupt() -> Error {
    // Never echo a malformed row's content.
    Error::new(ErrorKind::Corruption, "Stored local record is corrupt")
}

fn put_params(record: &EncryptedLocalRecord) -> Result<[SqlValue; 7]> {
    assert_record(record)?;
    let envelope = serde_json::to_string(&record.envelope)
        .map_err(|_| Error::invalid("Local record is invalid"))?;
    let updated_at = if record.updated_at.fract() == 0.0 && record.updated_at.abs() < 9.0e15 {
        SqlValue::Integer(record.updated_at as i64)
    } else {
        SqlValue::Real(record.updated_at)
    };
    Ok([
        SqlValue::Text(record.id.clone()),
        SqlValue::Text(record.user_id.clone()),
        SqlValue::Text(record.namespace.as_str().into()),
        SqlValue::Text(record.record_id.clone()),
        SqlValue::Integer(i64::from(record.v)),
        SqlValue::Text(envelope),
        updated_at,
    ])
}

fn assert_prefix(prefix: &str) -> Result<()> {
    if prefix.is_empty() {
        return Err(Error::invalid("A record prefix is required"));
    }
    Ok(())
}

fn get_record(conn: &Connection, id: &str) -> Result<Option<EncryptedLocalRecord>> {
    let row = conn
        .query_row(sql::GET, params![id], record_from_row)
        .optional()
        .map_err(backend_error)?;
    match row {
        None => Ok(None),
        Some(Some(record)) => Ok(Some(record)),
        Some(None) => Err(corrupt()),
    }
}

/// How long a statement waits for another connection's write lock.
pub const BUSY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// SQLite-backed record backend.
#[derive(Debug)]
pub struct SqliteRecordBackend {
    /// Canonical database identity for in-process write coordination, or
    /// `None` for a private in-memory database.
    coordination: Option<String>,
    conn: Mutex<Connection>,
}

impl SqliteRecordBackend {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let conn = Connection::open(&path).map_err(backend_error)?;
        // Handles over the same file (multiple connections) must share one
        // set of write shards, so the key follows the storage, not the
        // connection. Canonicalize when the file already resolves; an
        // absolute path is the fallback for a not-yet-created database.
        let coordination = path
            .as_ref()
            .canonicalize()
            .or_else(|_| std::path::absolute(path.as_ref()))
            .ok()
            .map(|canonical| format!("sqlite:{}", canonical.to_string_lossy()));
        Self::from_connection(conn, coordination)
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::from_connection(Connection::open_in_memory().map_err(backend_error)?, None)
    }

    fn from_connection(conn: Connection, coordination: Option<String>) -> Result<Self> {
        // Another connection or process holding the write lock (an IMMEDIATE
        // CAS, or the TS adapter's conditional UPDATE) makes us wait instead
        // of failing with SQLITE_BUSY. Set explicitly rather than relying on
        // the driver default.
        conn.busy_timeout(BUSY_TIMEOUT).map_err(backend_error)?;
        conn.execute(sql::CREATE_TABLE, []).map_err(backend_error)?;
        Ok(Self {
            coordination,
            conn: Mutex::new(conn),
        })
    }

    /// Test hook: run raw SQL (e.g. to plant a corrupt row).
    pub fn execute_raw(&self, statement: &str) -> Result<()> {
        lock(&self.conn)
            .execute_batch(statement)
            .map_err(backend_error)
    }
}

/// Copy what can still be read of `from`. Reading stops where the file is broken, so it is read
/// from both ends. Rows that are no records are left behind.
pub(crate) fn salvage(from: &Connection, to: &SqliteRecordBackend) -> Result<usize> {
    let mut kept = std::collections::HashSet::new();
    for order in ["ASC", "DESC"] {
        let query = format!(
            "SELECT id, user_id, namespace, record_id, v, envelope, updated_at \
             FROM {SQLITE_RECORD_TABLE} ORDER BY rowid {order}"
        );
        let Ok(mut statement) = from.prepare(&query) else {
            break;
        };
        let Ok(rows) = statement.query_map([], record_from_row) else {
            break;
        };
        for record in rows.map_while(std::result::Result::ok).flatten() {
            if !kept.contains(&record.id) {
                to.put(&record, None)?;
                kept.insert(record.id);
            }
        }
    }
    Ok(kept.len())
}

impl RecordBackend for SqliteRecordBackend {
    fn kind(&self) -> &str {
        "sqlite"
    }

    fn coordination_key(&self) -> Option<String> {
        self.coordination.clone()
    }

    fn supports_compare_and_swap(&self) -> bool {
        true
    }

    fn durable(&self) -> bool {
        true
    }

    fn get(&self, id: &str) -> Result<Option<EncryptedLocalRecord>> {
        get_record(&lock(&self.conn), id)
    }

    fn put(&self, record: &EncryptedLocalRecord, guard: Guard<'_>) -> Result<()> {
        let values = put_params(record)?;
        let conn = lock(&self.conn);
        // Guard immediately before the statement is issued.
        if guard.is_some_and(|g| !g()) {
            return Ok(());
        }
        conn.execute(sql::PUT, rusqlite::params_from_iter(values))
            .map(|_| ())
            .map_err(backend_error)
    }

    fn delete(&self, id: &str, guard: Guard<'_>) -> Result<()> {
        let conn = lock(&self.conn);
        if guard.is_some_and(|g| !g()) {
            return Ok(());
        }
        conn.execute(sql::DELETE, params![id])
            .map(|_| ())
            .map_err(backend_error)
    }

    fn compare_and_swap(
        &self,
        id: &str,
        expected: Option<&EncryptedLocalRecord>,
        replacement: Option<&EncryptedLocalRecord>,
        guard: &dyn Fn() -> bool,
    ) -> Result<bool> {
        require_exchange_id(id, expected, replacement)?;
        let values = replacement.map(put_params).transpose()?;
        let mut conn = lock(&self.conn);
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(backend_error)?;
        let current = get_record(&tx, id)?;
        if !guard() || !same_encrypted_record(current.as_ref(), expected) {
            return Ok(false);
        }
        match values {
            Some(values) => tx.execute(sql::PUT, rusqlite::params_from_iter(values)),
            None => tx.execute(sql::DELETE, params![id]),
        }
        .map_err(backend_error)?;
        tx.commit().map_err(backend_error)?;
        Ok(true)
    }

    fn list_by_prefix(&self, prefix: &str) -> Result<Vec<EncryptedLocalRecord>> {
        assert_prefix(prefix)?;
        let conn = lock(&self.conn);
        let mut statement = conn.prepare(sql::LIST_BY_PREFIX).map_err(backend_error)?;
        let rows = statement
            .query_map(params![prefix, prefix], record_from_row)
            .map_err(backend_error)?;
        let mut result = Vec::new();
        for row in rows {
            result.push(row.map_err(backend_error)?.ok_or_else(corrupt)?);
        }
        Ok(result)
    }

    fn clear_prefix(&self, prefix: &str) -> Result<()> {
        assert_prefix(prefix)?;
        lock(&self.conn)
            .execute(sql::CLEAR_PREFIX, params![prefix, prefix])
            .map(|_| ())
            .map_err(backend_error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::LocalKey;
    use crate::outbox::EncryptedOutboxRepository;
    use crate::store::{EncryptedLocalStore, MemoryErasureRegistry, MemoryKeyProvider};
    use serde_json::json;
    use std::sync::Arc;

    fn store_on(
        backend: Arc<SqliteRecordBackend>,
        keys: Arc<MemoryKeyProvider>,
    ) -> EncryptedLocalStore {
        EncryptedLocalStore::with_key_provider(
            "u1",
            backend,
            keys,
            Arc::new(MemoryErasureRegistry::new()),
        )
        .unwrap()
    }

    #[test]
    fn durable_round_trip_on_real_sqlite() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("records.sqlite");
        let keys = Arc::new(MemoryKeyProvider::new());
        keys.insert("u1", LocalKey::from_bytes(&[9; 32]));
        {
            let backend = Arc::new(SqliteRecordBackend::open(&path).unwrap());
            assert_eq!(backend.kind(), "sqlite");
            assert!(backend.durable());
            let store = store_on(backend, keys.clone());
            store
                .put_json(Namespace::Draft, "a b", &json!({"x": 1}), 1.5, None)
                .unwrap();
            store
                .put_json(Namespace::Draft, "c", &json!(2), 2.0, None)
                .unwrap();
            let repo = EncryptedOutboxRepository::new("u1", &store).unwrap();
            repo.put(json!({"ackId": "k", "userId": "u1", "channelId": "c", "serverId": "s", "draftKind": "dm",
                "messageType": "normal", "content": "", "createdAt": 1, "state": "sending", "attempts": 0})).unwrap();
            assert_eq!(
                repo.restore_after_restart().unwrap()[0].state(),
                crate::outbox::OutboxState::Queued
            );
        }
        let backend = Arc::new(SqliteRecordBackend::open(&path).unwrap());
        let store = store_on(backend.clone(), keys);
        assert_eq!(
            store.get_json(Namespace::Draft, "a b").unwrap(),
            Some(json!({"x": 1}))
        );
        let listed = store.list(Namespace::Draft).unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].updated_at, 1.5);
        let repo = EncryptedOutboxRepository::new("u1", &store).unwrap();
        assert_eq!(repo.read().unwrap().len(), 1);
        repo.remove("k").unwrap();
        assert!(repo.read().unwrap().is_empty());
        let never = || false;
        store.delete(Namespace::Draft, "c", Some(&never)).unwrap();
        store
            .put_json(Namespace::Draft, "d", &json!(1), 1.0, Some(&never))
            .unwrap();
        assert_eq!(store.list(Namespace::Draft).unwrap().len(), 2);
        store.delete(Namespace::Draft, "c", None).unwrap();
        store.clear_namespace(Namespace::Draft).unwrap();
        assert!(store.list(Namespace::Draft).unwrap().is_empty());
        assert_eq!(
            backend.list_by_prefix("").unwrap_err().message(),
            "A record prefix is required"
        );
        assert!(backend.clear_prefix("").is_err());
        // A CAS against a stale expectation loses.
        store
            .put_json(Namespace::Draft, "e", &json!(1), 1.0, None)
            .unwrap();
        let stale = backend.get("u:u1|n:draft|r:e").unwrap();
        store
            .put_json(Namespace::Draft, "e", &json!(2), 2.0, None)
            .unwrap();
        assert!(
            !backend
                .compare_and_swap("u:u1|n:draft|r:e", stale.as_ref(), None, &|| true)
                .unwrap()
        );
        let bad = EncryptedLocalRecord {
            v: 2,
            ..stale.unwrap()
        };
        assert_eq!(
            backend.put(&bad, None).unwrap_err().message(),
            "Local record is invalid"
        );
    }

    fn valid_record() -> EncryptedLocalRecord {
        EncryptedLocalRecord {
            id: "u:u1|n:draft|r:x".into(),
            user_id: "u1".into(),
            namespace: Namespace::Draft,
            record_id: "x".into(),
            v: LOCAL_FIRST_RECORD_VERSION,
            envelope: LocalFirstEnvelope {
                v: LOCAL_FIRST_CRYPTO_VERSION,
                alg: LOCAL_FIRST_ALGORITHM.into(),
                iv: "aXY=".into(),
                ct: "Y3Q=".into(),
            },
            updated_at: 1.0,
        }
    }

    fn invalid_variants() -> Vec<(&'static str, EncryptedLocalRecord)> {
        let base = valid_record();
        let with_envelope = |f: fn(&mut LocalFirstEnvelope)| {
            let mut record = base.clone();
            f(&mut record.envelope);
            record
        };
        vec![
            (
                "empty id",
                EncryptedLocalRecord {
                    id: String::new(),
                    ..base.clone()
                },
            ),
            (
                "empty userId",
                EncryptedLocalRecord {
                    user_id: String::new(),
                    ..base.clone()
                },
            ),
            (
                "empty recordId",
                EncryptedLocalRecord {
                    record_id: String::new(),
                    ..base.clone()
                },
            ),
            (
                "record v",
                EncryptedLocalRecord {
                    v: 2,
                    ..base.clone()
                },
            ),
            (
                "NaN updatedAt",
                EncryptedLocalRecord {
                    updated_at: f64::NAN,
                    ..base.clone()
                },
            ),
            (
                "negative updatedAt",
                EncryptedLocalRecord {
                    updated_at: -1.0,
                    ..base.clone()
                },
            ),
            ("envelope v", with_envelope(|e| e.v = 2)),
            ("envelope alg", with_envelope(|e| e.alg = "AES-CBC".into())),
            ("empty iv", with_envelope(|e| e.iv.clear())),
            ("empty ct", with_envelope(|e| e.ct.clear())),
        ]
    }

    /// Every malformed field is refused on write (nothing reaches the file)
    /// and, when planted directly in the database, read back as corruption
    /// without echoing the row.
    #[test]
    fn each_malformed_field_is_refused_on_write_and_corrupt_on_read() {
        let backend = SqliteRecordBackend::open_in_memory().unwrap();
        let good = valid_record();
        for (field, bad) in invalid_variants() {
            assert_eq!(
                backend.put(&bad, None).unwrap_err().message(),
                "Local record is invalid",
                "{field}"
            );
            assert_eq!(
                backend
                    .compare_and_swap(&good.id, None, Some(&bad), &|| true)
                    .unwrap_err()
                    .kind(),
                ErrorKind::Invalid,
                "{field}"
            );
        }
        assert!(backend.list_by_prefix("u:").unwrap().is_empty());

        // Rows written by another (buggy or hostile) writer, stored under the
        // valid key. SQLite cannot hold NaN (it becomes NULL, which the NOT
        // NULL column refuses), so that row carries a non-numeric timestamp.
        // The empty-key row is planted separately below.
        for (field, bad) in invalid_variants().into_iter().skip(1) {
            let envelope = serde_json::to_string(&bad.envelope).unwrap();
            let updated_at = if bad.updated_at.is_nan() {
                "'NaN'".to_owned()
            } else {
                bad.updated_at.to_string()
            };
            backend
                .execute_raw("DELETE FROM local_first_records")
                .unwrap();
            backend
                .execute_raw(&format!(
                    "INSERT INTO local_first_records VALUES ('{}','{}','draft','{}',{},'{}',{})",
                    good.id, bad.user_id, bad.record_id, bad.v, envelope, updated_at
                ))
                .unwrap_or_else(|e| panic!("{field}: {e:?}"));
            let error = backend.get(&good.id).unwrap_err();
            assert_eq!(error.kind(), ErrorKind::Corruption, "{field}");
            assert!(!error.message().contains("AES-CBC"), "{field}");
            assert_eq!(
                backend.list_by_prefix("u:u1|").unwrap_err().kind(),
                ErrorKind::Corruption,
                "{field}"
            );
        }
        // A planted row whose primary key is empty.
        backend
            .execute_raw("DELETE FROM local_first_records")
            .unwrap();
        let envelope = serde_json::to_string(&good.envelope).unwrap();
        backend
            .execute_raw(&format!(
                "INSERT INTO local_first_records VALUES ('','u1','draft','x',1,'{envelope}',1)"
            ))
            .unwrap();
        assert_eq!(backend.get("").unwrap_err().kind(), ErrorKind::Corruption);
        backend
            .execute_raw("DELETE FROM local_first_records")
            .unwrap();
        backend.put(&good, None).unwrap();
        assert_eq!(backend.get(&good.id).unwrap(), Some(good));
    }

    /// Integral timestamps above the exact-integer range are kept as REAL,
    /// and fractional ones never round, so the CAS generation survives.
    #[test]
    fn timestamps_round_trip_exactly_across_storage_classes() {
        let backend = SqliteRecordBackend::open_in_memory().unwrap();
        for (index, time) in [0.0, 1.5, 1.7e12, 9.0e15, 1.0e16, 1.0e300]
            .into_iter()
            .enumerate()
        {
            let record = EncryptedLocalRecord {
                id: format!("u:u1|n:draft|r:{index}"),
                record_id: index.to_string(),
                updated_at: time,
                ..valid_record()
            };
            backend.put(&record, None).unwrap();
            let read = backend.get(&record.id).unwrap().unwrap();
            assert_eq!(read.updated_at.to_bits(), time.to_bits(), "{time}");
            assert!(same_encrypted_record(Some(&read), Some(&record)), "{time}");
        }
    }

    /// The erasure fence is honoured at the statement: a guard that turns
    /// false cancels a put, a delete and a correctly-predicated CAS.
    #[test]
    fn failing_guards_cancel_writes_at_the_statement() {
        let backend = SqliteRecordBackend::open_in_memory().unwrap();
        let record = valid_record();
        let never = || false;
        backend.put(&record, Some(&never)).unwrap();
        assert_eq!(backend.get(&record.id).unwrap(), None);
        backend.put(&record, None).unwrap();
        backend.delete(&record.id, Some(&never)).unwrap();
        assert!(
            !backend
                .compare_and_swap(&record.id, Some(&record), None, &never)
                .unwrap()
        );
        assert_eq!(backend.get(&record.id).unwrap(), Some(record.clone()));
        assert!(
            backend
                .compare_and_swap(&record.id, Some(&record), None, &|| true)
                .unwrap()
        );
        assert_eq!(backend.get(&record.id).unwrap(), None);
    }

    #[test]
    fn corrupt_rows_are_errors() {
        let backend = Arc::new(SqliteRecordBackend::open_in_memory().unwrap());
        backend
            .execute_raw("INSERT INTO local_first_records VALUES ('u:u1|n:draft|r:x','u1','draft','x',1,'not json',1)")
            .unwrap();
        assert_eq!(
            backend.get("u:u1|n:draft|r:x").unwrap_err().message(),
            "Stored local record is corrupt"
        );
        assert_eq!(
            backend.list_by_prefix("u:u1|").unwrap_err().kind(),
            ErrorKind::Corruption
        );
        assert!(backend.execute_raw("NOT SQL").is_err());
        assert!(SqliteRecordBackend::open("/nonexistent-dir/x/y.sqlite").is_err());
    }
}
