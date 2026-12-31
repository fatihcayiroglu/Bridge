//! What a device keeps: the state of its conversations and what was said in them.
//!
//! OpenMLS works on [`MemoryStorage`]; [`Store::commit`] writes what changed there together with
//! the messages it belongs to, in one transaction. Every value, and the name it has in OpenMLS, is
//! sealed with the account's key (`bridge-core`); the file shows only digests, counts and sizes.
//! Rows that go are overwritten (`secure_delete`), so that keys of the past do not stay in it. What
//! a disk or its snapshots keep below the file is outside of that.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use bridge_core::crypto::{LocalFirstEnvelope, LocalKey, decrypt_local_bytes, encrypt_local_bytes};
use openmls_rust_crypto::MemoryStorage;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};

use crate::{Error, Result};

type Digest32 = [u8; 32];

fn failed(error: impl std::fmt::Display) -> Error {
    Error::Store(error.to_string())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn name(key: &[u8]) -> String {
    hex(&Sha256::digest(key))
}

/// One row to be written with the state it belongs to.
#[derive(Debug)]
pub(crate) enum Write {
    Record {
        key: String,
        value: Option<Vec<u8>>,
    },
    Entry {
        conversation: String,
        position: i64,
        value: Vec<u8>,
    },
}

impl Write {
    pub fn record<T: Serialize>(key: String, value: &T) -> Result<Self> {
        let value = Some(serde_json::to_vec(value).map_err(failed)?);
        Ok(Self::Record { key, value })
    }

    pub fn entry<T: Serialize>(conversation: &str, position: i64, value: &T) -> Result<Self> {
        Ok(Self::Entry {
            conversation: conversation.into(),
            position,
            value: serde_json::to_vec(value).map_err(failed)?,
        })
    }
}

/// Where the sealed rows lie. Every value that reaches it is sealed already, and its names are
/// digests: a backend sees no more than the file did.
///
/// [`Rows::apply`] is all or nothing. On the desktop that is a SQLite transaction
/// ([`SqliteRows`]). In a browser it is [`MemoryRows`], whose changes the page writes in one
/// IndexedDB transaction before it acts on what the device returned.
pub trait Rows: Send {
    /// Every row of OpenMLS's state, as `(id, sealed)`.
    fn mls(&self) -> Result<Vec<(String, String)>>;
    /// One record by its id.
    fn record(&self, id: &str) -> Result<Option<String>>;
    /// The `limit` entries of a conversation before `before`, the newest first.
    fn entries(&self, of: &str, before: i64, limit: usize) -> Result<Vec<(i64, String)>>;
    /// Write all of `changes`, or none of them.
    fn apply(&mut self, changes: &[RowChange]) -> Result<()>;
}

/// One change of a row, as a backend writes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RowChange {
    /// A row of OpenMLS's state, or a record: put, or removed when `sealed` is none.
    Put {
        table: RowTable,
        id: String,
        sealed: Option<String>,
    },
    /// A message of a conversation.
    Entry {
        of: String,
        position: i64,
        sealed: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RowTable {
    Mls,
    Records,
}

#[cfg(feature = "sqlite")]
impl RowTable {
    fn name(self) -> &'static str {
        match self {
            Self::Mls => "mls",
            Self::Records => "records",
        }
    }
}

/// The rows of a device, held in memory: for a browser, whose page keeps them in IndexedDB.
///
/// It is given every row that was kept when the page opens, and it remembers what each
/// [`Rows::apply`] changed until the page takes those changes with [`MemoryRows::take`].
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryRows {
    mls: BTreeMap<String, String>,
    records: BTreeMap<String, String>,
    /// By conversation, then position.
    entries: BTreeMap<String, BTreeMap<i64, String>>,
    #[serde(skip)]
    taken: Vec<RowChange>,
}

impl MemoryRows {
    /// The rows as the page kept them, in the order they were written.
    pub fn from_changes(kept: impl IntoIterator<Item = RowChange>) -> Self {
        let mut rows = Self::default();
        for change in kept {
            rows.put(change);
        }
        rows
    }

    /// What changed since the last time, oldest first. The page writes all of it, in one
    /// transaction, before it sends anything the device returned.
    pub fn take(&mut self) -> Vec<RowChange> {
        std::mem::take(&mut self.taken)
    }

    /// The same rows as changes, for a page that writes its store anew.
    pub fn all(&self) -> Vec<RowChange> {
        let mut out = vec![];
        for (table, rows) in [
            (RowTable::Mls, &self.mls),
            (RowTable::Records, &self.records),
        ] {
            out.extend(rows.iter().map(|(id, sealed)| RowChange::Put {
                table,
                id: id.clone(),
                sealed: Some(sealed.clone()),
            }));
        }
        for (of, entries) in &self.entries {
            out.extend(entries.iter().map(|(position, sealed)| RowChange::Entry {
                of: of.clone(),
                position: *position,
                sealed: sealed.clone(),
            }));
        }
        out
    }

    fn put(&mut self, change: RowChange) {
        match change {
            RowChange::Put { table, id, sealed } => {
                let rows = match table {
                    RowTable::Mls => &mut self.mls,
                    RowTable::Records => &mut self.records,
                };
                match sealed {
                    Some(sealed) => rows.insert(id, sealed),
                    None => rows.remove(&id),
                };
            }
            RowChange::Entry {
                of,
                position,
                sealed,
            } => {
                self.entries.entry(of).or_default().insert(position, sealed);
            }
        }
    }
}

impl Rows for MemoryRows {
    fn mls(&self) -> Result<Vec<(String, String)>> {
        Ok(self
            .mls
            .iter()
            .map(|(id, sealed)| (id.clone(), sealed.clone()))
            .collect())
    }

    fn record(&self, id: &str) -> Result<Option<String>> {
        Ok(self.records.get(id).cloned())
    }

    fn entries(&self, of: &str, before: i64, limit: usize) -> Result<Vec<(i64, String)>> {
        let Some(entries) = self.entries.get(of) else {
            return Ok(vec![]);
        };
        Ok(entries
            .range(..before)
            .rev()
            .take(limit)
            .map(|(position, sealed)| (*position, sealed.clone()))
            .collect())
    }

    fn apply(&mut self, changes: &[RowChange]) -> Result<()> {
        // Nothing here can fail half-way: the page's transaction is where it can.
        for change in changes {
            self.put(change.clone());
            self.taken.push(change.clone());
        }
        Ok(())
    }
}

/// The same rows, shared with the page that keeps them, so that it can take their changes.
impl Rows for std::sync::Arc<std::sync::Mutex<MemoryRows>> {
    fn mls(&self) -> Result<Vec<(String, String)>> {
        self.lock().map_err(failed)?.mls()
    }

    fn record(&self, id: &str) -> Result<Option<String>> {
        self.lock().map_err(failed)?.record(id)
    }

    fn entries(&self, of: &str, before: i64, limit: usize) -> Result<Vec<(i64, String)>> {
        self.lock().map_err(failed)?.entries(of, before, limit)
    }

    fn apply(&mut self, changes: &[RowChange]) -> Result<()> {
        self.lock().map_err(failed)?.apply(changes)
    }
}

#[cfg(feature = "sqlite")]
pub use sqlite::SqliteRows;

#[cfg(feature = "sqlite")]
mod sqlite {
    use std::path::Path;

    use rusqlite::{Connection, OptionalExtension, Transaction, params};

    use super::{RowChange, Rows, failed};
    use crate::Result;

    /// The rows in one SQLite file, written in one transaction each time.
    #[derive(Debug)]
    pub struct SqliteRows {
        conn: Connection,
    }

    impl SqliteRows {
        pub fn open(path: &Path) -> Result<Self> {
            let conn = Connection::open(path).map_err(failed)?;
            conn.busy_timeout(std::time::Duration::from_secs(2))
                .map_err(failed)?;
            conn.execute_batch(
                // Exclusive from the first write to the end: a second process finds it taken.
                "PRAGMA locking_mode = EXCLUSIVE; PRAGMA secure_delete = ON;
                 PRAGMA journal_mode = TRUNCATE; PRAGMA synchronous = FULL;
                 CREATE TABLE IF NOT EXISTS mls (id TEXT PRIMARY KEY, sealed TEXT NOT NULL) WITHOUT ROWID;
                 CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, sealed TEXT NOT NULL) WITHOUT ROWID;
                 CREATE TABLE IF NOT EXISTS entries (conversation TEXT NOT NULL, position INTEGER NOT NULL,
                   sealed TEXT NOT NULL, PRIMARY KEY (conversation, position)) WITHOUT ROWID;
                 BEGIN IMMEDIATE; PRAGMA user_version = 1; COMMIT;",
            )
            .map_err(failed)?;
            Ok(Self { conn })
        }
    }

    impl Rows for SqliteRows {
        fn mls(&self) -> Result<Vec<(String, String)>> {
            let mut statement = self
                .conn
                .prepare("SELECT id, sealed FROM mls")
                .map_err(failed)?;
            let rows = statement
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .map_err(failed)?;
            rows.collect::<rusqlite::Result<_>>().map_err(failed)
        }

        fn record(&self, id: &str) -> Result<Option<String>> {
            self.conn
                .query_row("SELECT sealed FROM records WHERE id = ?1", [id], |row| {
                    row.get(0)
                })
                .optional()
                .map_err(failed)
        }

        fn entries(&self, of: &str, before: i64, limit: usize) -> Result<Vec<(i64, String)>> {
            let mut statement = self
                .conn
                .prepare(
                    "SELECT position, sealed FROM entries WHERE conversation = ?1 AND position < ?2
                     ORDER BY position DESC LIMIT ?3",
                )
                .map_err(failed)?;
            let limit = i64::try_from(limit).unwrap_or(i64::MAX);
            let rows = statement
                .query_map(params![of, before, limit], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .map_err(failed)?;
            rows.collect::<rusqlite::Result<_>>().map_err(failed)
        }

        fn apply(&mut self, changes: &[RowChange]) -> Result<()> {
            let tx = self.conn.transaction().map_err(failed)?;
            for change in changes {
                match change {
                    RowChange::Put { table, id, sealed } => {
                        put(&tx, table.name(), id, sealed.as_deref())?
                    }
                    RowChange::Entry {
                        of,
                        position,
                        sealed,
                    } => {
                        tx.execute(
                            "INSERT INTO entries VALUES (?1, ?2, ?3)
                             ON CONFLICT(conversation, position) DO UPDATE SET sealed = ?3",
                            params![of, position, sealed],
                        )
                        .map_err(failed)?;
                    }
                }
            }
            tx.commit().map_err(failed)
        }
    }

    fn put(tx: &Transaction<'_>, table: &str, id: &str, sealed: Option<&str>) -> Result<()> {
        match sealed {
            Some(sealed) => tx.execute(
                &format!(
                    "INSERT INTO {table} VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET sealed = ?2"
                ),
                params![id, sealed],
            ),
            None => tx.execute(&format!("DELETE FROM {table} WHERE id = ?1"), [id]),
        }
        .map(drop)
        .map_err(failed)
    }
}

pub(crate) struct Store {
    rows: Box<dyn Rows>,
    key: Arc<LocalKey>,
    /// Whose state it is; part of what every seal is bound to.
    owner: String,
    /// What of OpenMLS is kept, by the digest of its value.
    saved: HashMap<Vec<u8>, Digest32>,
}

impl Store {
    pub fn open(
        rows: Box<dyn Rows>,
        key: Arc<LocalKey>,
        owner: &str,
    ) -> Result<(Self, MemoryStorage)> {
        let mut store = Self {
            rows,
            key,
            owner: owner.into(),
            saved: HashMap::new(),
        };
        let memory = store.load()?;
        Ok((store, memory))
    }

    /// The state as it was kept. A row that cannot be opened is an error, never a loss that
    /// nobody hears of.
    pub fn load(&mut self) -> Result<MemoryStorage> {
        let rows = self.rows.mls()?;
        let mut values = HashMap::with_capacity(rows.len());
        self.saved.clear();
        for (id, sealed) in rows {
            let bytes = self.open_sealed("mls", &id, &sealed)?;
            let (key, value): (Vec<u8>, Vec<u8>) = split(&bytes)?;
            self.saved
                .insert(key.clone(), Sha256::digest(&value).into());
            values.insert(key, value);
        }
        Ok(MemoryStorage {
            values: values.into(),
        })
    }

    fn seal(&self, table: &str, id: &str, plain: &[u8]) -> Result<String> {
        let scope = format!("bridge-e2ee:{}:{table}:{id}", self.owner);
        let envelope = encrypt_local_bytes(&self.key, plain, &scope).map_err(failed)?;
        serde_json::to_string(&envelope).map_err(failed)
    }

    fn open_sealed(&self, table: &str, id: &str, sealed: &str) -> Result<Vec<u8>> {
        let scope = format!("bridge-e2ee:{}:{table}:{id}", self.owner);
        let value = serde_json::from_str(sealed).map_err(failed)?;
        let envelope = LocalFirstEnvelope::from_value(&value).map_err(failed)?;
        decrypt_local_bytes(&self.key, &envelope, &scope).map_err(failed)
    }

    /// Write what changed in `memory` and `writes`, or nothing at all.
    pub fn commit(&mut self, memory: &MemoryStorage, writes: Vec<Write>) -> Result<()> {
        let mut changed: Vec<Moved> = vec![];
        {
            let values = memory.values.read().map_err(failed)?;
            for (key, value) in values.iter() {
                let digest: Digest32 = Sha256::digest(value).into();
                if self.saved.get(key) != Some(&digest) {
                    let sealed = self.seal("mls", &name(key), &joined(key, value))?;
                    changed.push((key.clone(), Some((digest, sealed))));
                }
            }
            let gone = self.saved.keys().filter(|key| !values.contains_key(*key));
            changed.extend(gone.map(|key| (key.clone(), None)));
        }
        let mut rows: Vec<RowChange> = changed
            .iter()
            .map(|(key, value)| RowChange::Put {
                table: RowTable::Mls,
                id: name(key),
                sealed: value.as_ref().map(|v| v.1.clone()),
            })
            .collect();
        for write in writes {
            rows.push(match write {
                Write::Record { key, value } => {
                    let id = name(key.as_bytes());
                    let sealed = value.map(|v| self.seal("records", &id, &v)).transpose()?;
                    RowChange::Put {
                        table: RowTable::Records,
                        id,
                        sealed,
                    }
                }
                Write::Entry {
                    conversation,
                    position,
                    value,
                } => {
                    let of = name(conversation.as_bytes());
                    let sealed = self.seal("entries", &format!("{of}:{position}"), &value)?;
                    RowChange::Entry {
                        of,
                        position,
                        sealed,
                    }
                }
            });
        }
        self.rows.apply(&rows)?;
        for (key, value) in changed {
            match value {
                Some((digest, _)) => self.saved.insert(key, digest),
                None => self.saved.remove(&key),
            };
        }
        Ok(())
    }

    pub fn record<T: DeserializeOwned>(&self, key: &str) -> Result<Option<T>> {
        let id = name(key.as_bytes());
        let Some(sealed) = self.rows.record(&id)? else {
            return Ok(None);
        };
        let bytes = self.open_sealed("records", &id, &sealed)?;
        serde_json::from_slice(&bytes).map(Some).map_err(failed)
    }

    /// The `limit` entries before `before`, the oldest first.
    pub fn entries<T: DeserializeOwned>(
        &self,
        conversation: &str,
        before: i64,
        limit: usize,
    ) -> Result<Vec<(i64, T)>> {
        let of = name(conversation.as_bytes());
        let mut found = vec![];
        for (position, sealed) in self.rows.entries(&of, before, limit)? {
            let bytes = self.open_sealed("entries", &format!("{of}:{position}"), &sealed)?;
            found.push((position, serde_json::from_slice(&bytes).map_err(failed)?));
        }
        found.reverse();
        Ok(found)
    }
}

/// A value of OpenMLS that changed: its name, and its digest and sealed form unless it went.
type Moved = (Vec<u8>, Option<(Digest32, String)>);

fn joined(key: &[u8], value: &[u8]) -> Vec<u8> {
    [&(key.len() as u64).to_be_bytes(), key, value].concat()
}

fn split(bytes: &[u8]) -> Result<(Vec<u8>, Vec<u8>)> {
    let parts = bytes.split_first_chunk::<8>().and_then(|(len, rest)| {
        let len = usize::try_from(u64::from_be_bytes(*len)).ok()?;
        rest.split_at_checked(len)
    });
    let (key, value) = parts.ok_or_else(|| failed("a row is cut short"))?;
    Ok((key.to_vec(), value.to_vec()))
}
