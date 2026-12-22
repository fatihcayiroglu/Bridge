//! Rust side of `interop/sqlite-cas-interop.mjs` (run by
//! `scripts/sqlite-interop.sh`). Each step acts on `BRIDGE_SQLITE_INTEROP_DIR`;
//! without it the steps run against a private temporary directory so the
//! Rust half is still exercised by every `cargo test`.
#![cfg(feature = "sqlite")]

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;

use bridge_core::crypto::LocalKey;
use bridge_core::record::{Namespace, local_record_id};
use bridge_core::sqlite::SqliteRecordBackend;
use bridge_core::store::{EncryptedLocalStore, MemoryErasureRegistry, MemoryKeyProvider, Update};
use serde_json::{Value, json};

const RECORD: &str = "interop-channel";

fn store(dir: &Path) -> EncryptedLocalStore {
    let keys = Arc::new(MemoryKeyProvider::new());
    keys.insert("alice", LocalKey::from_bytes(&[5; 32]));
    EncryptedLocalStore::with_key_provider(
        "alice",
        Arc::new(SqliteRecordBackend::open(dir.join("records.sqlite")).unwrap()),
        keys,
        Arc::new(MemoryErasureRegistry::new()),
    )
    .unwrap()
}

fn shared_dir() -> Option<PathBuf> {
    std::env::var_os("BRIDGE_SQLITE_INTEROP_DIR").map(PathBuf::from)
}

fn write_initial(dir: &Path) {
    let store = store(dir);
    store
        .update_json(Namespace::History, RECORD, |_| {
            Ok(Update::Put(json!({"from": "rust", "n": 1})))
        })
        .unwrap();
    let id = local_record_id("alice", Namespace::History, RECORD).unwrap();
    std::fs::write(dir.join("rust-record.json"), json!({"id": id}).to_string()).unwrap();
}

fn run_js_contender(dir: &Path) {
    let node = std::env::var_os("BRIDGE_NODE").expect("run via rust/scripts/sqlite-interop.sh");
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../interop/sqlite-cas-interop.mjs");
    let status = Command::new(node)
        .args(["--no-warnings", "--experimental-transform-types"])
        .arg(script)
        .arg(dir)
        .arg("js-race")
        .stdin(Stdio::null())
        .status()
        .unwrap();
    assert!(status.success(), "TS contender exited with {status}");
}

fn cas_over_js(dir: &Path, overlap: bool) -> Value {
    let store = store(dir);
    // The TS-reformatted (pretty, extra field) envelope still decrypts...
    assert_eq!(
        store.get_json(Namespace::History, RECORD).unwrap(),
        Some(json!({"from": "rust", "n": 1}))
    );
    let mut attempts = 0;
    let result = store
        .update_json(Namespace::History, RECORD, |current| {
            attempts += 1;
            let mut value = current.unwrap();
            if overlap && attempts == 1 {
                // This transform already holds the old generation. The TS
                // process commits a replacement before Rust attempts CAS.
                run_js_contender(dir);
            }
            value["n"] = json!(2);
            Ok(Update::Put(value))
        })
        .unwrap()
        .unwrap();
    assert_eq!(attempts, if overlap { 2 } else { 1 });
    result
}

#[test]
fn sqlite_interop_step1_rust_writes() {
    match shared_dir() {
        Some(dir) if std::env::var("BRIDGE_SQLITE_INTEROP_STEP").as_deref() == Ok("1") => {
            write_initial(&dir)
        }
        Some(_) => {}
        None => {
            let dir = tempfile::tempdir().unwrap();
            write_initial(dir.path());
            assert!(dir.path().join("rust-record.json").exists());
        }
    }
}

#[test]
fn sqlite_interop_step3_rust_cas_over_js() {
    match shared_dir() {
        Some(dir) if std::env::var("BRIDGE_SQLITE_INTEROP_STEP").as_deref() == Ok("3") => {
            assert!(
                dir.join("js-cas.json").exists(),
                "run the js-cas step first"
            );
            assert_eq!(
                cas_over_js(&dir, true),
                json!({"from": "rust", "n": 2, "tsDuringRustCas": true})
            );
        }
        Some(_) => {}
        None => {
            // Local stand-in for the TS step: same reformatting, raw SQL.
            let dir = tempfile::tempdir().unwrap();
            write_initial(dir.path());
            let backend = SqliteRecordBackend::open(dir.path().join("records.sqlite")).unwrap();
            backend
                .execute_raw(
                    "UPDATE local_first_records SET updated_at = updated_at + 1, \
                     envelope = json_set(envelope, '$.legacy', json('true'))",
                )
                .unwrap();
            assert_eq!(
                cas_over_js(dir.path(), false),
                json!({"from": "rust", "n": 2})
            );
        }
    }
}
