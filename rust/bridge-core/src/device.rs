//! Durable account lifecycle on one device (feature `sqlite`): the Rust form
//! of `local-first/erased-accounts.ts` and `local-first/account-erasure.ts`
//! for native shells such as the GPUI client.
//!
//! - [`LocalDevice::open`] opens one SQLite database for every account on the
//!   device and requires a **durable** key provider (the OS keystore). There
//!   is no plaintext or in-memory fallback: a missing keystore fails the open.
//! - [`LocalDevice::account`] hands out the encrypted store of a signed-in
//!   account and refuses an account erased on this device.
//! - [`LocalDevice::erase_session`] erases the active account in the JS
//!   order: **mark first** (persisted), then fence and drain the session,
//!   then delete every record under the account prefix, then its key.
//! - The startup sweep retries every unfinished wipe. Once the records and
//!   the key are gone, SQLite atomically replaces the pending identifier with
//!   a permanent device-specific fingerprint. Unfinished wipes keep their
//!   original identifiers for retry.
//!
//! The native database has no retention cap. Legacy positive-sequence rows
//! are pending wipes and are compacted through the same startup path.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, TransactionBehavior, params};

use crate::crypto::hmac_sha256;
use crate::error::{Error, ErrorKind, Result};
use crate::jscompat::utf16_len;
use crate::record::local_user_prefix;
use crate::service::{CoreService, Session, random_nonce};
use crate::sqlite::{BUSY_TIMEOUT, SqliteRecordBackend, salvage};
use crate::store::{EncryptedLocalStore, ErasureRegistry, KeyProvider, RecordBackend, lock};

const MAX_ID_UTF16: usize = 256;
type Fingerprint = [u8; 32];

pub mod sql {
    pub const CREATE_TABLE: &str = "CREATE TABLE IF NOT EXISTS local_first_erased_accounts (user_id TEXT PRIMARY KEY NOT NULL, marked_seq INTEGER NOT NULL)";
    // Positive values are legacy or current pending identifiers. BLOB rows
    // use 0 for the one database salt and -1 for completed fingerprints.
    pub const PENDING: &str = "SELECT user_id FROM local_first_erased_accounts WHERE typeof(user_id) = 'text' AND marked_seq > 0";
    pub const MARK: &str = "INSERT INTO local_first_erased_accounts (user_id, marked_seq) VALUES (?1, 1) ON CONFLICT(user_id) DO NOTHING";
    pub const SALT: &str = "SELECT user_id FROM local_first_erased_accounts WHERE marked_seq = 0";
    pub const INSERT_SALT: &str =
        "INSERT INTO local_first_erased_accounts (user_id, marked_seq) VALUES (?1, 0)";
    pub const COMPLETED: &str =
        "SELECT user_id FROM local_first_erased_accounts WHERE marked_seq = -1";
    pub const FINISH: &str = "INSERT INTO local_first_erased_accounts (user_id, marked_seq) VALUES (?1, -1) ON CONFLICT(user_id) DO UPDATE SET marked_seq = excluded.marked_seq WHERE marked_seq = -1";
    pub const REMOVE_PENDING: &str =
        "DELETE FROM local_first_erased_accounts WHERE user_id = ?1 AND marked_seq > 0";
}

fn registry_error(error: rusqlite::Error) -> Error {
    Error::new(
        ErrorKind::Backend,
        format!("Erased-account registry failed: {error}"),
    )
}

fn valid_id(user_id: &str) -> bool {
    !user_id.is_empty() && utf16_len(user_id) <= MAX_ID_UTF16
}

#[derive(Debug, Default)]
struct ErasureMarks {
    pending: HashSet<String>,
    completed: HashSet<Fingerprint>,
}

/// Erasure marks persisted in the device database and mirrored in memory.
#[derive(Debug)]
pub struct SqliteErasureRegistry {
    conn: Mutex<Connection>,
    salt: Fingerprint,
    marked: Mutex<ErasureMarks>,
}

fn read_fingerprints(conn: &Connection, query: &str) -> Result<Vec<Fingerprint>> {
    let mut statement = conn.prepare(query).map_err(registry_error)?;
    let rows = statement
        .query_map([], |row| row.get::<_, Vec<u8>>(0))
        .map_err(registry_error)?;
    rows.map(|row| {
        row.map_err(registry_error)?.try_into().map_err(|_| {
            Error::new(
                ErrorKind::Corruption,
                "Invalid erased-account fingerprint data",
            )
        })
    })
    .collect()
}

impl SqliteErasureRegistry {
    /// Open the unchanged table schema and load pending and completed marks.
    /// If completed fingerprints exist, replacing a lost salt would make them
    /// unrecognizable, so refuse to open instead.
    pub fn open(database: impl AsRef<Path>) -> Result<Self> {
        let mut conn = Connection::open(database).map_err(registry_error)?;
        conn.busy_timeout(BUSY_TIMEOUT).map_err(registry_error)?;
        // Zero the deleted pending ID in SQLite pages when compacting it.
        conn.pragma_update(None, "secure_delete", true)
            .map_err(registry_error)?;
        conn.execute(sql::CREATE_TABLE, [])
            .map_err(registry_error)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(registry_error)?;
        let completed = read_fingerprints(&tx, sql::COMPLETED)?;
        let salts = read_fingerprints(&tx, sql::SALT)?;
        let salt = match salts.as_slice() {
            [salt] => *salt,
            [] if completed.is_empty() => {
                let salt = random_nonce();
                tx.execute(sql::INSERT_SALT, params![salt.as_slice()])
                    .map_err(registry_error)?;
                salt
            }
            _ => {
                return Err(Error::new(
                    ErrorKind::Corruption,
                    "Erased-account fingerprint salt is missing or ambiguous",
                ));
            }
        };
        let pending = {
            let mut statement = tx.prepare(sql::PENDING).map_err(registry_error)?;
            let rows = statement
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(registry_error)?;
            let mut pending = HashSet::new();
            for row in rows {
                let user_id = row.map_err(registry_error)?;
                if valid_id(&user_id) {
                    pending.insert(user_id);
                }
            }
            pending
        };
        tx.commit().map_err(registry_error)?;
        Ok(Self {
            conn: Mutex::new(conn),
            salt,
            marked: Mutex::new(ErasureMarks {
                pending,
                completed: completed.into_iter().collect(),
            }),
        })
    }

    // The database salt is public metadata. It distinguishes fingerprints
    // across databases; it is not an encryption key.
    fn fingerprint(&self, user_id: &str) -> Fingerprint {
        hmac_sha256(
            &self.salt,
            &[b"Bridge local account erasure v1", user_id.as_bytes()],
        )
    }

    /// Persist a pending wipe and fence the account in this process even if
    /// the write fails.
    pub fn mark(&self, user_id: &str) -> Result<()> {
        if !valid_id(user_id) {
            return Err(Error::invalid("A valid account id is required"));
        }
        lock(&self.marked).pending.insert(user_id.to_owned());
        lock(&self.conn)
            .execute(sql::MARK, params![user_id])
            .map_err(registry_error)?;
        Ok(())
    }

    /// List the identifiers still needed for a retry.
    pub fn pending_accounts(&self) -> Vec<String> {
        let mut accounts: Vec<String> = lock(&self.marked).pending.iter().cloned().collect();
        accounts.sort();
        accounts
    }

    /// After records and credentials are deleted, persist only the fingerprint.
    fn complete(&self, user_id: &str) -> Result<()> {
        let tag = self.fingerprint(user_id);
        let mut conn = lock(&self.conn);
        let tx = conn.transaction().map_err(registry_error)?;
        if tx
            .execute(sql::FINISH, params![tag.as_slice()])
            .map_err(registry_error)?
            != 1
        {
            return Err(Error::new(
                ErrorKind::Corruption,
                "Erased-account fingerprint conflicts with registry metadata",
            ));
        }
        tx.execute(sql::REMOVE_PENDING, params![user_id])
            .map_err(registry_error)?;
        tx.commit().map_err(registry_error)?;
        let mut marked = lock(&self.marked);
        marked.completed.insert(tag);
        marked.pending.remove(user_id);
        Ok(())
    }

    /// Test hook: run raw SQL against the registry connection.
    pub fn execute_raw(&self, statement: &str) -> Result<()> {
        lock(&self.conn)
            .execute_batch(statement)
            .map_err(registry_error)
    }
}

impl ErasureRegistry for SqliteErasureRegistry {
    fn is_erased(&self, user_id: &str) -> bool {
        let marked = lock(&self.marked);
        marked.pending.contains(user_id) || marked.completed.contains(&self.fingerprint(user_id))
    }
}

/// Result of [`LocalDevice::erase_session`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ErasureOutcome {
    /// Records, the key and any durable pending identifier were removed.
    pub erased: bool,
    /// The mark survives a restart.
    pub mark_persisted: bool,
}

/// One device's durable local-first storage.
pub struct LocalDevice {
    backend: Arc<SqliteRecordBackend>,
    keys: Arc<dyn KeyProvider>,
    erasure: Arc<SqliteErasureRegistry>,
    pending: Vec<String>,
}

impl std::fmt::Debug for LocalDevice {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalDevice")
            .field("keys", &self.keys.kind())
            .field("pending_erasures", &self.pending.len())
            .finish_non_exhaustive()
    }
}

/// What came of [`repair`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Repaired {
    /// Records that could be saved.
    pub kept: usize,
    /// The broken database, which is never deleted.
    pub aside: PathBuf,
}

/// Whether SQLite itself finds `database` broken. A missing one is not.
pub fn is_damaged(database: &Path) -> bool {
    use rusqlite::ErrorCode::{DatabaseCorrupt, NotADatabase};
    if !std::fs::metadata(database).is_ok_and(|about| about.len() > 0) {
        return false;
    }
    let found = Connection::open(database).and_then(|conn| {
        conn.busy_timeout(BUSY_TIMEOUT)?;
        conn.query_row("PRAGMA quick_check(1)", [], |row| row.get::<_, String>(0))
    });
    match found {
        Ok(found) => found != "ok",
        Err(e) => matches!(e.sqlite_error_code(), Some(DatabaseCorrupt | NotADatabase)),
    }
}

fn beside(database: &Path, suffix: &str) -> PathBuf {
    let mut name = database.file_name().unwrap_or_default().to_os_string();
    name.push(suffix);
    database.with_file_name(name)
}

/// The marks of erased accounts, as they stand in the database.
fn read_marks(conn: &Connection) -> rusqlite::Result<Vec<(SqlValue, i64)>> {
    let query = "SELECT user_id, marked_seq FROM local_first_erased_accounts";
    let mut statement = conn.prepare(query)?;
    let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
    rows.collect()
}

/// A repair that was interrupted between its last two steps: the old database is aside, and the
/// new one, which is complete, not yet in its place.
fn finish_repair(database: &Path) -> Result<()> {
    let fresh = beside(database, ".rebuilt");
    if database.exists() || !fresh.exists() {
        return Ok(());
    }
    std::fs::rename(&fresh, database).map_err(|e| {
        let why = format!("Local database repair could not finish: {}", e.kind());
        Error::new(ErrorKind::Backend, why)
    })
}

/// Put a broken database aside and start one with what can still be read of it. Nobody may have
/// it open. Until the new one is complete, nothing changes.
///
/// When the marks of erased accounts cannot be read, no record is taken over: it could be one of
/// an account that was erased here.
pub fn repair(database: &Path) -> Result<Repaired> {
    let failed = |e: std::io::Error| {
        let why = format!("Local database could not be repaired: {}", e.kind());
        Error::new(ErrorKind::Backend, why)
    };
    let fresh = beside(database, ".rebuilt");
    // Left by a repair that was interrupted; the database was still in its place then.
    match std::fs::remove_file(&fresh) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(failed(e)),
        _ => {}
    }
    let kept = {
        let old = Connection::open(database).map_err(registry_error)?;
        old.busy_timeout(BUSY_TIMEOUT).map_err(registry_error)?;
        let new = SqliteRecordBackend::open(&fresh)?;
        let kept = match read_marks(&old) {
            Ok(marks) => {
                let conn = Connection::open(&fresh).map_err(registry_error)?;
                conn.execute(sql::CREATE_TABLE, [])
                    .map_err(registry_error)?;
                for (user_id, seq) in marks {
                    let insert = "INSERT INTO local_first_erased_accounts VALUES (?1, ?2)";
                    conn.execute(insert, params![user_id, seq])
                        .map_err(registry_error)?;
                }
                salvage(&old, &new)?
            }
            Err(_) => 0,
        };
        // Refuses marks that do not belong together.
        SqliteErasureRegistry::open(&fresh)?;
        kept
    };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    let now = now.map_or(0, |now| now.as_millis());
    let aside = beside(database, &format!(".damaged-{now}"));
    // The database goes last: while it is in its place, the new one does not count.
    let mut moved = Vec::new();
    for part in ["-journal", "-wal", "-shm", ""] {
        let (from, to) = (beside(database, part), beside(&aside, part));
        match std::fs::rename(&from, &to) {
            Ok(()) => moved.push((from, to)),
            Err(e) if part.is_empty() || e.kind() != std::io::ErrorKind::NotFound => {
                for (from, to) in moved {
                    let _ = std::fs::rename(to, from);
                }
                return Err(failed(e));
            }
            Err(_) => {}
        }
    }
    std::fs::rename(&fresh, database).map_err(failed)?;
    Ok(Repaired { kept, aside })
}

impl LocalDevice {
    /// Open `database` with account keys from `keys`, which must be durable,
    /// and finish every interrupted erasure.
    pub fn open(database: &Path, keys: Arc<dyn KeyProvider>) -> Result<Self> {
        if !keys.durable() {
            return Err(Error::new(
                ErrorKind::Backend,
                "A durable key provider is required for device storage",
            ));
        }
        finish_repair(database)?;
        let backend = Arc::new(SqliteRecordBackend::open(database)?);
        let erasure = Arc::new(SqliteErasureRegistry::open(database)?);
        let mut device = Self {
            backend,
            keys,
            erasure,
            pending: Vec::new(),
        };
        device.pending = device.sweep();
        Ok(device)
    }

    /// The production device: account keys in the OS credential store.
    #[cfg(all(
        feature = "os-keystore",
        any(target_os = "linux", target_os = "macos", windows)
    ))]
    pub fn open_with_os_keystore(database: &Path) -> Result<Self> {
        Self::open(database, Arc::new(crate::keystore::os::os_key_provider()))
    }

    /// Accounts whose erasure is still incomplete after the last sweep.
    pub fn pending_erasures(&self) -> &[String] {
        &self.pending
    }

    /// Whether a pending or completed erasure fences this account.
    pub fn is_account_erased(&self, user_id: &str) -> bool {
        self.erasure.is_erased(user_id)
    }

    /// The encrypted store of a signed-in account, for
    /// [`CoreService::open_session`]. An account erased on this device is
    /// refused.
    pub fn account(&self, user_id: &str) -> Result<Arc<EncryptedLocalStore>> {
        // An account whose erasure could not be recorded is never opened.
        if !valid_id(user_id) {
            return Err(Error::invalid("A valid account id is required"));
        }
        if self.erasure.is_erased(user_id) {
            return Err(Error::new(
                ErrorKind::Erased,
                "Local account was erased on this device",
            ));
        }
        let backend: Arc<dyn RecordBackend> = self.backend.clone();
        let erasure: Arc<dyn ErasureRegistry> = self.erasure.clone();
        EncryptedLocalStore::with_key_provider(user_id, backend, self.keys.clone(), erasure)
            .map(Arc::new)
    }

    /// Validate the credential store before exposing an IPC session. An account
    /// without records may provision its first key on an explicit write.
    pub(crate) fn account_with_checked_key(
        &self,
        user_id: &str,
    ) -> Result<Arc<EncryptedLocalStore>> {
        let store = self.account(user_id)?;
        if self.keys.get_existing(user_id)?.is_none()
            && !self
                .backend
                .list_by_prefix(&local_user_prefix(user_id)?)?
                .is_empty()
        {
            return Err(Error::new(ErrorKind::Backend, "Local-first key is missing"));
        }
        Ok(store)
    }

    /// Sign `user_id` in on this device: its encrypted store becomes the
    /// service's active session, and any previous session is drained and
    /// retired. Signing out without erasure is [`CoreService::close_session`];
    /// the records and key stay for the next sign-in.
    pub fn open_session(&self, service: &CoreService, user_id: &str) -> Result<Arc<Session>> {
        service.open_session(self.account(user_id)?)
    }

    /// Erase the session's account: mark, fence and drain, wipe records,
    /// delete the key. Call after the server confirmed the deletion. A failed
    /// wipe leaves the mark for the next startup sweep.
    pub fn erase_session(&self, service: &CoreService) -> Result<ErasureOutcome> {
        let (mark_persisted, wipe) = service.erase_session_using(
            |session| match self.erasure.mark(session.user_id()) {
                Ok(()) => Ok(true),
                Err(error) if error.kind() == ErrorKind::Backend => Ok(false),
                Err(error) => Err(error),
            },
            |session, persisted| {
                self.sweep_account(session.user_id())?;
                if *persisted {
                    self.erasure.complete(session.user_id())?;
                }
                Ok(())
            },
        )?;
        // A failed wipe leaves the persisted mark for the startup sweep.
        Ok(ErasureOutcome {
            erased: wipe.is_ok(),
            mark_persisted,
        })
    }

    /// Records before keys, as in `EncryptedLocalStore::wipe_account`.
    fn sweep_account(&self, user_id: &str) -> Result<()> {
        self.backend.clear_prefix(&local_user_prefix(user_id)?)?;
        self.keys.delete(user_id)
    }

    /// Retry each unfinished wipe and keep its identifier until it finishes.
    fn sweep(&self) -> Vec<String> {
        self.erasure
            .pending_accounts()
            .into_iter()
            .filter(|user_id| {
                self.sweep_account(user_id)
                    .and_then(|()| self.erasure.complete(user_id))
                    .is_err()
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keystore::{KeystoreKeyProvider, SecretStore};
    use crate::record::Namespace;
    use crate::service::CapabilityToken;
    use crate::store::{MemoryErasureRegistry, MemoryKeyProvider};
    use serde_json::{Value, json};
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicIsize, Ordering};
    use zeroize::Zeroizing;

    /// An OS-keystore stand-in whose deletes can start failing (a locked
    /// collection or an access-denied Credential Manager).
    struct Secrets {
        map: Mutex<HashMap<String, Vec<u8>>>,
        /// Deletes left before every delete fails (`< 0`: never).
        deletes_left: AtomicIsize,
    }

    impl Secrets {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                map: Mutex::new(HashMap::new()),
                deletes_left: AtomicIsize::new(-1),
            })
        }
        fn has(&self, account: &str) -> bool {
            lock(&self.map).contains_key(account)
        }
    }

    impl SecretStore for Secrets {
        fn kind(&self) -> &str {
            "test-secrets"
        }
        fn get(&self, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
            Ok(lock(&self.map).get(account).cloned().map(Zeroizing::new))
        }
        fn set(&self, account: &str, secret: &[u8]) -> Result<()> {
            lock(&self.map).insert(account.to_string(), secret.to_vec());
            Ok(())
        }
        fn delete(&self, account: &str) -> Result<()> {
            let left = self.deletes_left.load(Ordering::SeqCst);
            if left == 0 {
                return Err(Error::new(ErrorKind::Backend, "keystore locked"));
            }
            if left > 0 {
                self.deletes_left.fetch_sub(1, Ordering::SeqCst);
            }
            lock(&self.map).remove(account);
            Ok(())
        }
    }

    fn database(dir: &tempfile::TempDir) -> std::path::PathBuf {
        dir.path().join("device.sqlite")
    }

    fn device(dir: &tempfile::TempDir, secrets: &Arc<Secrets>) -> LocalDevice {
        LocalDevice::open(
            &database(dir),
            Arc::new(KeystoreKeyProvider::new(secrets.clone())),
        )
        .unwrap()
    }

    fn write_draft(store: &EncryptedLocalStore, text: &str) -> Result<()> {
        store.put_json(Namespace::Draft, "d", &json!({ "text": text }), 1.0, None)
    }

    fn signed_in(device: &LocalDevice, user: &str) -> CoreService {
        let service = CoreService::new(CapabilityToken::generate());
        let store = device.account(user).unwrap();
        write_draft(&store, user).unwrap();
        service.open_session(store).unwrap();
        service
    }

    fn records(dir: &tempfile::TempDir, user: &str) -> usize {
        SqliteRecordBackend::open(database(dir))
            .unwrap()
            .list_by_prefix(&local_user_prefix(user).unwrap())
            .unwrap()
            .len()
    }

    fn read_draft(device: &LocalDevice, user: &str) -> Value {
        device
            .account(user)
            .unwrap()
            .get_json(Namespace::Draft, "d")
            .unwrap()
            .unwrap_or(Value::Null)
    }

    #[test]
    fn sessions_open_sign_out_and_resume_across_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = Secrets::new();
        let service = CoreService::new(CapabilityToken::generate());
        {
            let device = device(&dir, &secrets);
            let session = device.open_session(&service, "alice").unwrap();
            assert_eq!(session.user_id(), "alice");
            write_draft(&device.account("alice").unwrap(), "kept").unwrap();
            // Signing another account in retires the first.
            device.open_session(&service, "bob").unwrap();
            assert_eq!(service.session().unwrap().user_id(), "bob");
            // Sign-out keeps records and keys.
            service.close_session().unwrap();
            assert_eq!(service.session().unwrap_err().kind(), ErrorKind::Erased);
        }
        assert!(secrets.has("alice"));
        let device = device(&dir, &secrets);
        device.open_session(&service, "alice").unwrap();
        assert_eq!(read_draft(&device, "alice"), json!({ "text": "kept" }));

        assert_eq!(
            device.open_session(&service, "").unwrap_err().kind(),
            ErrorKind::Invalid
        );
        assert_eq!(service.session().unwrap().user_id(), "alice");
        device.erase_session(&service).unwrap();
        assert_eq!(
            device.open_session(&service, "alice").unwrap_err().kind(),
            ErrorKind::Erased
        );
        assert!(
            service.session().is_err(),
            "an erased account never signs in"
        );
    }

    #[test]
    fn device_storage_requires_a_durable_key_provider() {
        let dir = tempfile::tempdir().unwrap();
        let error =
            LocalDevice::open(&database(&dir), Arc::new(MemoryKeyProvider::new())).unwrap_err();
        assert_eq!(error.kind(), ErrorKind::Backend);
        assert!(!database(&dir).exists(), "nothing was created without keys");
        let device = device(&dir, &Secrets::new());
        assert!(format!("{device:?}").contains("test-secrets"));
        assert!(device.pending_erasures().is_empty());
        // Erasing without a session is refused before anything is marked.
        let service = CoreService::new(CapabilityToken::generate());
        assert_eq!(
            device.erase_session(&service).unwrap_err().kind(),
            ErrorKind::Erased
        );
        assert!(device.erasure.pending_accounts().is_empty());
        assert!(!device.is_account_erased("alice"));
    }

    #[test]
    fn erasure_marks_first_wipes_records_and_key_and_survives_restart() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = Secrets::new();
        let device = device(&dir, &secrets);
        let service = signed_in(&device, "alice");
        let bob = device.account("bob").unwrap();
        write_draft(&bob, "bob").unwrap();
        // A handle retained by a background task across the erasure.
        let late = device.account("alice").unwrap();
        assert!(secrets.has("alice"));
        assert!(secrets.has("bob"));

        let outcome = device.erase_session(&service).unwrap();
        assert_eq!(
            outcome,
            ErasureOutcome {
                erased: true,
                mark_persisted: true
            }
        );
        assert_eq!(records(&dir, "alice"), 0);
        assert!(!secrets.has("alice"), "the account key is gone");
        assert_eq!(records(&dir, "bob"), 1, "other accounts are untouched");
        assert!(secrets.has("bob"));
        assert_eq!(service.session().unwrap_err().kind(), ErrorKind::Erased);
        assert_eq!(
            device.account("alice").unwrap_err().kind(),
            ErrorKind::Erased
        );
        assert_eq!(
            write_draft(&late, "resurrected").unwrap_err().kind(),
            ErrorKind::Erased
        );
        assert_eq!(records(&dir, "alice"), 0);
        assert!(!secrets.has("alice"), "no key was re-created");

        drop(device);
        let reopened = self::device(&dir, &secrets);
        assert!(reopened.is_account_erased("alice"));
        assert!(reopened.pending_erasures().is_empty());
        assert_eq!(
            reopened.account("alice").unwrap_err().kind(),
            ErrorKind::Erased
        );
        assert_eq!(
            reopened
                .account("bob")
                .unwrap()
                .get_json(Namespace::Draft, "d")
                .unwrap(),
            Some(json!({"text": "bob"}))
        );
    }

    #[test]
    fn an_account_handle_preselected_before_erasure_cannot_reopen_the_session() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = Secrets::new();
        let device = device(&dir, &secrets);
        let service = signed_in(&device, "alice");
        let stale_open = device.account("alice").unwrap();
        assert!(device.erase_session(&service).unwrap().erased);
        let current = device.open_session(&service, "bob").unwrap();
        assert_eq!(
            service.open_session(stale_open).unwrap_err().kind(),
            ErrorKind::Erased
        );
        assert!(Arc::ptr_eq(&service.session().unwrap(), &current));
        assert!(!secrets.has("alice"));
    }

    #[test]
    fn durable_ipc_erase_reports_the_actual_persistence_and_cleanup_state() {
        for (mark_fails, cleanup_fails, diagnostic) in [
            (false, false, None),
            (false, true, Some("Local account cleanup is pending")),
            (
                true,
                false,
                Some("Local account erasure mark was not persisted"),
            ),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let secrets = Secrets::new();
            let device = device(&dir, &secrets);
            write_draft(&device.account("alice").unwrap(), "alice").unwrap();
            if mark_fails {
                device
                    .erasure
                    .execute_raw("DROP TABLE local_first_erased_accounts")
                    .unwrap();
            }
            if cleanup_fails {
                secrets.deletes_left.store(0, Ordering::SeqCst);
            }
            let token = CapabilityToken::generate();
            let service = CoreService::with_local_device(token.clone(), device, "alice").unwrap();
            let request = json!({"v": 1, "id": "erase", "token": token.to_hex(),
                "cmd": "session.erase", "args": {}});
            let response: Value = serde_json::from_slice(
                &service.handle_request(&serde_json::to_vec(&request).unwrap(), 2.0),
            )
            .unwrap();
            let expected = match diagnostic {
                None => json!({"v": 1, "id": "erase", "ok": true, "result": null}),
                Some(message) => json!({"v": 1, "id": "erase", "ok": false,
                    "error": {"kind": "backend", "message": message}}),
            };
            assert_eq!(response, expected);
            assert!(service.session().is_err());
            assert_eq!(records(&dir, "alice"), 0);
            assert_eq!(secrets.has("alice"), cleanup_fails);
            let marks = SqliteErasureRegistry::open(database(&dir)).unwrap();
            assert_eq!(marks.is_erased("alice"), !mark_fails);
        }
    }

    #[test]
    fn an_interrupted_erasure_is_finished_by_the_startup_sweep() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = Secrets::new();
        let device = device(&dir, &secrets);
        let service = signed_in(&device, "alice");
        // The keystore refuses the delete: records go, the key stays.
        secrets.deletes_left.store(0, Ordering::SeqCst);
        assert_eq!(
            device.erase_session(&service).unwrap(),
            ErasureOutcome {
                erased: false,
                mark_persisted: true
            }
        );
        assert_eq!(records(&dir, "alice"), 0);
        assert!(secrets.has("alice"));
        // Another process, unaware of the mark, lands a write afterwards.
        let stale = EncryptedLocalStore::with_key_provider(
            "alice",
            Arc::new(SqliteRecordBackend::open(database(&dir)).unwrap()),
            Arc::new(KeystoreKeyProvider::new(secrets.clone())),
            Arc::new(MemoryErasureRegistry::new()),
        )
        .unwrap();
        write_draft(&stale, "landed after the mark").unwrap();
        assert_eq!(records(&dir, "alice"), 1);
        drop(device);

        // Restart while the keystore is still locked: still pending.
        let reopened = self::device(&dir, &secrets);
        assert_eq!(reopened.pending_erasures(), ["alice"]);
        assert_eq!(records(&dir, "alice"), 0, "records are swept first");
        assert_eq!(
            reopened.account("alice").unwrap_err().kind(),
            ErrorKind::Erased
        );
        drop(reopened);

        // Next restart with the keystore available completes the erasure.
        secrets.deletes_left.store(-1, Ordering::SeqCst);
        write_draft(&stale, "landed again").unwrap();
        let reopened = self::device(&dir, &secrets);
        assert!(reopened.pending_erasures().is_empty());
        assert_eq!(records(&dir, "alice"), 0);
        assert!(!secrets.has("alice"));
    }

    #[test]
    fn a_completed_erasure_does_not_redundantly_delete_the_key() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = Secrets::new();
        let device = device(&dir, &secrets);
        let service = signed_in(&device, "alice");
        // The one allowed delete succeeds. A redundant delete would fail
        // and report an incomplete wipe even though the key was removed.
        secrets.deletes_left.store(1, Ordering::SeqCst);
        assert_eq!(
            device.erase_session(&service).unwrap(),
            ErasureOutcome {
                erased: true,
                mark_persisted: true
            }
        );
        assert_eq!(secrets.deletes_left.load(Ordering::SeqCst), 0);
        assert_eq!(records(&dir, "alice"), 0);
        assert!(!secrets.has("alice"));
        assert!(device.is_account_erased("alice"));
        assert!(device.erasure.pending_accounts().is_empty());
        secrets.deletes_left.store(-1, Ordering::SeqCst);
        drop(device);
        assert!(self::device(&dir, &secrets).pending_erasures().is_empty());
    }

    #[test]
    fn an_unpersisted_mark_still_fences_this_process() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = Secrets::new();
        let device = device(&dir, &secrets);
        let service = signed_in(&device, "alice");
        device
            .erasure
            .execute_raw("DROP TABLE local_first_erased_accounts")
            .unwrap();
        assert_eq!(
            device.erase_session(&service).unwrap(),
            ErasureOutcome {
                erased: true,
                mark_persisted: false
            }
        );
        assert_eq!(
            device.account("alice").unwrap_err().kind(),
            ErrorKind::Erased
        );
        assert_eq!(records(&dir, "alice"), 0);
        assert!(!secrets.has("alice"));
        // As in JS, a lost mark is reported; the data itself is gone.
        drop(device);
        let reopened = self::device(&dir, &secrets);
        assert!(!reopened.is_account_erased("alice"));
        assert_eq!(records(&dir, "alice"), 0);
    }

    #[test]
    fn ids_the_registry_cannot_hold_are_never_opened_or_half_erased() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = Secrets::new();
        let device = device(&dir, &secrets);
        for bad in [String::new(), "x".repeat(257)] {
            assert_eq!(device.account(&bad).unwrap_err().kind(), ErrorKind::Invalid);
            assert_eq!(
                device.erasure.mark(&bad).unwrap_err().kind(),
                ErrorKind::Invalid
            );
        }
        assert!(device.account(&"x".repeat(256)).is_ok());
        // A session opened around the device (ids up to 512 are valid
        // record ids) cannot be erased half-way: nothing is fenced or wiped.
        let long = "y".repeat(300);
        let store = Arc::new(
            EncryptedLocalStore::with_key_provider(
                &long,
                Arc::new(SqliteRecordBackend::open(database(&dir)).unwrap()),
                Arc::new(KeystoreKeyProvider::new(secrets.clone())),
                Arc::new(MemoryErasureRegistry::new()),
            )
            .unwrap(),
        );
        write_draft(&store, "kept").unwrap();
        let service = CoreService::new(CapabilityToken::generate());
        service.open_session(store).unwrap();
        assert_eq!(
            device.erase_session(&service).unwrap_err().kind(),
            ErrorKind::Invalid
        );
        assert!(service.session().is_ok());
        assert_eq!(records(&dir, &long), 1);
    }

    #[test]
    fn completed_erasure_survives_sixty_six_later_erases_and_restart() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = Secrets::new();
        let device = device(&dir, &secrets);
        // Existing databases can contain positive sequence numbers from the
        // old schema. Keep the identifier until startup can finish that wipe.
        let legacy_id = "legacy-erased";
        write_draft(&device.account(legacy_id).unwrap(), legacy_id).unwrap();
        device
            .erasure
            .execute_raw(
                "DELETE FROM local_first_erased_accounts WHERE marked_seq = 0;
                 INSERT INTO local_first_erased_accounts VALUES ('legacy-erased', 53);",
            )
            .unwrap();
        drop(device);
        let device = self::device(&dir, &secrets);
        assert!(device.is_account_erased(legacy_id));
        assert!(!secrets.has(legacy_id));
        assert_eq!(records(&dir, legacy_id), 0);
        let first = "first-erased";
        let service = signed_in(&device, first);
        assert!(device.erase_session(&service).unwrap().erased);
        let pending = "old-incomplete";
        let pending_service = signed_in(&device, pending);
        secrets.deletes_left.store(0, Ordering::SeqCst);
        let outcome = device.erase_session(&pending_service).unwrap();
        assert!(outcome.mark_persisted && !outcome.erased);
        assert!(secrets.has(pending));
        secrets.deletes_left.store(-1, Ordering::SeqCst);
        for index in 0..66 {
            let user_id = format!("later-erased-{index}");
            let service = signed_in(&device, &user_id);
            assert!(device.erase_session(&service).unwrap().erased);
        }
        drop(device);

        let registry = SqliteErasureRegistry::open(database(&dir)).unwrap();
        assert_eq!(registry.pending_accounts(), [pending]);
        let conn = lock(&registry.conn);
        let count = conn
            .query_row(
                "SELECT COUNT(*) FROM local_first_erased_accounts WHERE typeof(user_id) = 'text'",
                [],
                |row| row.get::<_, u32>(0),
            )
            .unwrap();
        assert_eq!(
            count, 1,
            "the unfinished wipe needs the only raw identifier"
        );
        assert_eq!(read_fingerprints(&conn, sql::COMPLETED).unwrap().len(), 68);
        drop(conn);
        assert!(registry.is_erased(first));
        drop(registry);

        secrets.deletes_left.store(-1, Ordering::SeqCst);
        let reopened = self::device(&dir, &secrets);
        assert!(reopened.pending_erasures().is_empty());
        for erased in [legacy_id, first, "later-erased-65", pending] {
            assert_eq!(
                reopened.account(erased).unwrap_err().kind(),
                ErrorKind::Erased
            );
            assert!(!secrets.has(erased));
            assert_eq!(records(&dir, erased), 0);
        }
        assert!(reopened.account("different").is_ok());
        assert!(reopened.erasure.pending_accounts().is_empty());
    }

    #[test]
    fn malformed_legacy_rows_are_ignored_but_missing_fingerprint_salt_fails_closed() {
        let dir = tempfile::tempdir().unwrap();
        let registry = SqliteErasureRegistry::open(database(&dir)).unwrap();
        registry
            .execute_raw(
                "INSERT INTO local_first_erased_accounts VALUES (x'00', 1000);
             INSERT INTO local_first_erased_accounts VALUES ('', 1001);",
            )
            .unwrap();
        registry.mark("valid").unwrap();
        registry.complete("valid").unwrap();
        drop(registry);
        let registry = SqliteErasureRegistry::open(database(&dir)).unwrap();
        assert!(registry.is_erased("valid"));
        assert!(registry.pending_accounts().is_empty());
        assert!(!registry.is_erased(""));
        registry
            .execute_raw("DELETE FROM local_first_erased_accounts WHERE marked_seq = 0")
            .unwrap();
        drop(registry);
        assert_eq!(
            SqliteErasureRegistry::open(database(&dir))
                .unwrap_err()
                .kind(),
            ErrorKind::Corruption
        );
        assert!(SqliteErasureRegistry::open(dir.path()).is_err());
        assert!(
            SqliteErasureRegistry::open(dir.path().join("missing/x.sqlite"))
                .unwrap_err()
                .message()
                .starts_with("Erased-account registry failed")
        );
    }

    fn files(dir: &tempfile::TempDir) -> Vec<String> {
        let entries = std::fs::read_dir(dir.path()).unwrap();
        let mut names: Vec<_> = entries
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort_unstable();
        names
    }

    /// Overwrite one page in the middle of the records.
    fn break_a_page(dir: &tempfile::TempDir) {
        use std::io::{Seek, SeekFrom, Write};
        let path = database(dir);
        let conn = Connection::open(&path).unwrap();
        let ask = |query: &str| conn.query_row(query, [], |r| r.get::<_, u64>(0)).unwrap();
        let (size, count) = (ask("PRAGMA page_size"), ask("PRAGMA page_count"));
        drop(conn);
        assert!(count > 12, "{count}");
        let mut file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.seek(SeekFrom::Start(size * (count / 2))).unwrap();
        file.write_all(&vec![0xA5; size as usize]).unwrap();
    }

    #[test]
    fn what_can_be_read_of_a_broken_database_is_saved() {
        let (dir, secrets) = (tempfile::tempdir().unwrap(), Secrets::new());
        {
            let device = device(&dir, &secrets);
            let store = device.account("ayse").unwrap();
            for n in 0..60 {
                let value = json!({ "text": "x".repeat(900), "n": n });
                store
                    .put_json(Namespace::Draft, &format!("d{n:02}"), &value, 1.0, None)
                    .unwrap();
            }
            let service = signed_in(&device, "gone");
            device.erase_session(&service).unwrap();
        }
        assert!(!is_damaged(&database(&dir)));
        break_a_page(&dir);
        assert!(is_damaged(&database(&dir)));
        let broken = std::fs::read(database(&dir)).unwrap();

        let repaired = repair(&database(&dir)).unwrap();
        assert!((30..60).contains(&repaired.kept), "{repaired:?}");
        assert!(!is_damaged(&database(&dir)));
        assert_eq!(std::fs::read(&repaired.aside).unwrap(), broken);
        let device = device(&dir, &secrets);
        let kept = device.account("ayse").unwrap().list(Namespace::Draft);
        assert_eq!(kept.unwrap().len(), repaired.kept);
        let gone = device.account("gone").unwrap_err();
        assert_eq!(gone.kind(), ErrorKind::Erased, "still erased");
    }

    #[test]
    fn a_repair_that_was_interrupted_is_finished() {
        let (dir, secrets) = (tempfile::tempdir().unwrap(), Secrets::new());
        write_draft(&device(&dir, &secrets).account("ayse").unwrap(), "x").unwrap();
        std::fs::rename(database(&dir), beside(&database(&dir), ".rebuilt")).unwrap();
        assert_eq!(read_draft(&device(&dir, &secrets), "ayse")["text"], "x");
        assert_eq!(files(&dir), ["device.sqlite"]);
    }

    #[test]
    fn a_file_that_is_no_database_makes_room_for_one() {
        let (dir, secrets) = (tempfile::tempdir().unwrap(), Secrets::new());
        assert!(!is_damaged(&database(&dir)), "there is none yet");
        std::fs::write(database(&dir), vec![7; 9000]).unwrap();
        assert!(is_damaged(&database(&dir)));
        let repaired = repair(&database(&dir)).unwrap();
        assert_eq!(repaired.kept, 0);
        assert_eq!(std::fs::read(&repaired.aside).unwrap(), vec![7; 9000]);
        assert_eq!(files(&dir).len(), 2, "nothing else is left behind");
        write_draft(&device(&dir, &secrets).account("ayse").unwrap(), "yeni").unwrap();
    }

    #[test]
    fn without_the_marks_of_erased_accounts_no_record_is_taken_over() {
        let (dir, secrets) = (tempfile::tempdir().unwrap(), Secrets::new());
        write_draft(&device(&dir, &secrets).account("ayse").unwrap(), "x").unwrap();
        let conn = Connection::open(database(&dir)).unwrap();
        conn.execute("DROP TABLE local_first_erased_accounts", [])
            .unwrap();
        drop(conn);
        assert_eq!(repair(&database(&dir)).unwrap().kept, 0);
        assert_eq!(records(&dir, "ayse"), 0);
    }

    #[test]
    fn marks_that_do_not_belong_together_stop_the_repair() {
        let (dir, secrets) = (tempfile::tempdir().unwrap(), Secrets::new());
        {
            let device = device(&dir, &secrets);
            let service = signed_in(&device, "gone");
            device.erase_session(&service).unwrap();
        }
        let conn = Connection::open(database(&dir)).unwrap();
        conn.execute(
            "DELETE FROM local_first_erased_accounts WHERE marked_seq = 0",
            [],
        )
        .unwrap();
        drop(conn);
        let before = std::fs::read(database(&dir)).unwrap();
        assert!(repair(&database(&dir)).is_err());
        assert_eq!(std::fs::read(database(&dir)).unwrap(), before);
    }

    #[test]
    fn records_of_a_lost_key_do_not_block_the_others() {
        let (dir, secrets) = (tempfile::tempdir().unwrap(), Secrets::new());
        let write = |secrets: &Arc<Secrets>, id: &str| {
            let store = device(&dir, secrets).account("ayse").unwrap();
            store
                .put_json(Namespace::Draft, id, &json!({ "text": id }), 1.0, None)
                .unwrap();
            store
        };
        write(&secrets, "old");
        let lost = device(&dir, &Secrets::new()).account("ayse").unwrap();
        assert_eq!(
            lost.unreadable().unwrap().len(),
            1,
            "there is no key at all"
        );
        let store = write(&Secrets::new(), "new");
        assert!(store.list(Namespace::Draft).is_err());
        assert_eq!(store.drop_unreadable().unwrap(), 1);
        assert_eq!(store.list(Namespace::Draft).unwrap().len(), 1);
    }
}
