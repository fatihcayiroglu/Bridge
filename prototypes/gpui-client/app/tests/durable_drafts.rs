//! Durable encrypted drafts through the REAL OS keystore binding (`os_key_provider()`), with each
//! step in a fresh process (an app restart). Run inside the isolated Secret Service fixture
//! (`evren-takeover/run-secret-service-frozen-20261202.sh`), which exports
//! BRIDGE_OS_KEYSTORE_FIXTURE_DIR (empty private directory) and BRIDGE_OS_KEYSTORE_FIXTURE_ACCOUNT.
//!
//! Proves: a draft written by one process is read back by the next; a second account on the same
//! database cannot decrypt the first account's envelope even when it is copied into its own row;
//! without the account key the draft is unreadable; and the draft text never appears in the
//! database files or in any process output.
//!
//! Without the fixture the test checks the fail-closed path only and says so (`=no-fixture`).
#![cfg(any(target_os = "linux", target_os = "macos", windows))]

use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use bridge_core::{ErrorKind, keystore::SecretStore, keystore::os::OsSecretStore};
use bridge_gpui_client::drafts::Drafts;

const FIXTURE_DIR: &str = "BRIDGE_OS_KEYSTORE_FIXTURE_DIR";
const FIXTURE_ACCOUNT: &str = "BRIDGE_OS_KEYSTORE_FIXTURE_ACCOUNT";
const STEP: &str = "BRIDGE_GPUI_DRAFT_STEP";
const TOKEN: &str = "BRIDGE_GPUI_DRAFT_TOKEN";
const NOW: f64 = 1_764_700_000_000.0;
const TEST: &str = "drafts_survive_restart_and_stay_account_private";

fn text_for(account: &str, token: &str) -> String {
    // Turkish, emoji and a per-run token that a plaintext scan can find in any encoding.
    format!("yarım taslak ığüşöç İ 👍 {account} {token}")
}

fn other(account: &str) -> String {
    format!("{account}-other")
}

fn db(dir: &Path) -> PathBuf {
    dir.join("drafts.sqlite")
}

fn envelope_rows(dir: &Path) -> Vec<(String, String, String)> {
    let conn = rusqlite::Connection::open(db(dir)).unwrap();
    let mut stmt = conn
        .prepare("SELECT id, user_id, envelope FROM local_first_records WHERE namespace = 'draft' ORDER BY id")
        .unwrap();
    stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

fn step(dir: &Path, account: &str, step: &str, token: &str) {
    let b = other(account);
    let open = |user: &str| Drafts::durable(user, &db(dir)).expect("durable drafts in the fixture");
    match step {
        "write" => {
            for user in [account, b.as_str()] {
                assert!(
                    OsSecretStore.get(user).expect("real keystore").is_none(),
                    "fresh credential"
                );
                let d = open(user);
                assert!(d.is_durable());
                assert_eq!(d.load("s1", "c1", NOW).unwrap(), None);
                d.save("s1", "c1", &text_for(user, token), NOW).unwrap();
                assert!(
                    OsSecretStore
                        .get(user)
                        .unwrap()
                        .is_some_and(|k| k.len() == 32)
                );
            }
        }
        "restart" => {
            // A new process: keys come back from the OS store, envelopes from SQLite.
            for user in [account, b.as_str()] {
                assert_eq!(
                    open(user).load("s1", "c1", NOW).unwrap(),
                    Some(text_for(user, token))
                );
            }
            // Another account cannot decrypt A's draft, even with A's envelope in its own row.
            let rows = envelope_rows(dir);
            assert_eq!(rows.len(), 2, "one draft per account");
            let a_row = rows.iter().find(|r| r.1 == account).unwrap();
            let b_row = rows.iter().find(|r| r.1 == b).unwrap();
            assert_ne!(a_row.0, b_row.0);
            assert_ne!(a_row.2, b_row.2);
            let conn = rusqlite::Connection::open(db(dir)).unwrap();
            conn.execute(
                "UPDATE local_first_records SET envelope = ?1 WHERE id = ?2",
                [&a_row.2, &b_row.0],
            )
            .unwrap();
            drop(conn);
            let stolen = open(&b).load("s1", "c1", NOW);
            assert!(
                matches!(&stolen, Err(e) if e.kind() == ErrorKind::Corruption),
                "B must not decrypt A's envelope: {:?}",
                stolen
                    .as_ref()
                    .map(|t| t.as_ref().map(|_| "<plaintext returned>"))
            );
            // Put B's own envelope back; A is untouched.
            let conn = rusqlite::Connection::open(db(dir)).unwrap();
            conn.execute(
                "UPDATE local_first_records SET envelope = ?1 WHERE id = ?2",
                [&b_row.2, &b_row.0],
            )
            .unwrap();
            drop(conn);
            assert_eq!(
                open(&b).load("s1", "c1", NOW).unwrap(),
                Some(text_for(&b, token))
            );
            assert_eq!(
                open(account).load("s1", "c1", NOW).unwrap(),
                Some(text_for(account, token))
            );
        }
        "erase" => {
            // Without the account key the envelope is unreadable (no plaintext fallback).
            OsSecretStore.delete(&b).unwrap();
            let without_key = open(&b).load("s1", "c1", NOW);
            assert!(
                matches!(&without_key, Err(e) if e.kind() == ErrorKind::Backend),
                "{:?}",
                without_key.is_ok()
            );
            // The orphaned ciphertext is still deletable without the key, and deleting it must not
            // mint a replacement key for the erased account.
            open(&b).clear("s1", "c1").unwrap();
            assert!(
                OsSecretStore.get(&b).unwrap().is_none(),
                "clearing must not re-create the erased key"
            );
            assert!(
                envelope_rows(dir).iter().all(|r| r.1 != b),
                "B's envelope row is gone"
            );
            // Account A is erased through the durable registry (bridge-core LocalDevice): the mark
            // is persisted first, and the next open (a later app start) sweeps records, then key.
            assert_eq!(
                open(account).load("s1", "c1", NOW).unwrap(),
                Some(text_for(account, token))
            );
            bridge_core::device::SqliteErasureRegistry::open(db(dir))
                .unwrap()
                .mark(account)
                .unwrap();
            let refused = Drafts::durable(account, &db(dir));
            assert!(
                matches!(&refused, Err(e) if e.kind() == ErrorKind::Erased),
                "an erased account is refused: {:?}",
                refused.as_ref().err().map(|e| e.kind())
            );
            assert!(
                envelope_rows(dir).iter().all(|r| r.1 != account),
                "startup sweep removed A's records"
            );
            assert!(
                OsSecretStore.get(account).unwrap().is_none(),
                "startup sweep deleted A's key"
            );
            assert!(OsSecretStore.get(&b).unwrap().is_none());
        }
        _ => panic!("invalid draft fixture step"),
    }
    println!("GPUI_DURABLE_DRAFT_STEP={step} pid={}", std::process::id());
}

fn run_step(dir: &Path, step: &str, token: &str) -> Vec<u8> {
    let child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", TEST, "--nocapture", "--test-threads=1"])
        .env(STEP, step)
        .env(TOKEN, token)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    let waiter = std::thread::spawn(move || child.wait_with_output());
    while !waiter.is_finished() {
        assert!(Instant::now() < deadline, "draft step {step} timed out");
        std::thread::sleep(Duration::from_millis(25));
    }
    let out = waiter.join().unwrap().unwrap();
    let mut log = out.stdout.clone();
    log.extend_from_slice(&out.stderr);
    // Echo the step's output (already checked for plaintext below by the caller).
    print!("{}", String::from_utf8_lossy(&log));
    assert!(
        out.status.success(),
        "draft step {step} failed: {}",
        out.status
    );
    assert!(
        String::from_utf8_lossy(&out.stdout).contains(&format!("GPUI_DURABLE_DRAFT_STEP={step}"))
    );
    let _ = dir;
    log
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|w| w == needle)
}

fn assert_no_plaintext(what: &str, bytes: &[u8], token: &str, texts: &[String]) {
    let mut needles: Vec<Vec<u8>> = vec![token.as_bytes().to_vec()];
    for t in texts {
        needles.push(t.as_bytes().to_vec());
        needles.push(t.encode_utf16().flat_map(u16::to_le_bytes).collect());
        needles.push(t.encode_utf16().flat_map(u16::to_be_bytes).collect());
    }
    needles.push(token.encode_utf16().flat_map(u16::to_le_bytes).collect());
    for n in &needles {
        assert!(
            !contains(bytes, n),
            "plaintext draft content found in {what}"
        );
    }
}

#[test]
fn drafts_survive_restart_and_stay_account_private() {
    let (dir, account) = match (
        std::env::var_os(FIXTURE_DIR),
        std::env::var_os(FIXTURE_ACCOUNT),
    ) {
        (Some(d), Some(a)) => (
            PathBuf::from(d),
            a.into_string().expect("UTF-8 fixture account"),
        ),
        (None, None) => {
            // No isolated keystore: the durable store must fail closed or work; it must never
            // fall back to plaintext. Nothing is claimed about durability here.
            let tmp =
                std::env::temp_dir().join(format!("bridge-gpui-nofixture-{}", std::process::id()));
            std::fs::create_dir_all(&tmp).unwrap();
            let user = format!("gpui-nofixture-{}", std::process::id());
            match Drafts::durable(&user, &db(&tmp)) {
                Ok(d) => {
                    // A reachable desktop keystore: do not leave a credential behind.
                    let _ = d.load("s1", "c1", NOW);
                    let _ = OsSecretStore.delete(&user);
                    println!("GPUI_DURABLE_DRAFTS=no-fixture keystore=reachable (not evidence)");
                }
                Err(e) => {
                    assert_eq!(e.kind(), ErrorKind::Backend, "{e:?}");
                    println!("GPUI_DURABLE_DRAFTS=no-fixture keystore=unavailable failed-closed");
                }
            }
            let _ = std::fs::remove_dir_all(&tmp);
            return;
        }
        _ => panic!("both {FIXTURE_DIR} and {FIXTURE_ACCOUNT} are required"),
    };
    assert!(
        account.starts_with("bridge-core-fixture-"),
        "fixture account prefix required"
    );
    assert!(
        dir.is_absolute() && dir.is_dir(),
        "fixture directory required"
    );

    if let Ok(s) = std::env::var(STEP) {
        step(&dir, &account, &s, &std::env::var(TOKEN).unwrap());
        return;
    }

    assert!(
        std::fs::read_dir(&dir).unwrap().next().is_none(),
        "fixture directory must be empty"
    );
    let token: String = {
        let raw = std::fs::read("/proc/sys/kernel/random/uuid")
            .map(|b| String::from_utf8_lossy(&b).trim().replace('-', ""))
            .unwrap_or_else(|_| format!("{:x}", std::process::id() as u64 * 0x9e37_79b9_7f4a_7c15));
        format!("tok{raw}")
    };
    let texts = [
        text_for(&account, &token),
        text_for(&other(&account), &token),
    ];
    let mut output = Vec::new();
    for s in ["write", "restart"] {
        output.extend(run_step(&dir, s, &token));
    }
    // Scan the database (and WAL/journal files) while it still holds both drafts.
    let mut files = 0;
    for entry in std::fs::read_dir(&dir).unwrap() {
        let path = entry.unwrap().path();
        let bytes = std::fs::read(&path).unwrap();
        assert_no_plaintext(&path.display().to_string(), &bytes, &token, &texts);
        files += 1;
    }
    assert!(files >= 1);
    assert_eq!(
        envelope_rows(&dir).len(),
        2,
        "both drafts were on disk during the scan"
    );
    output.extend(run_step(&dir, "erase", &token));
    assert_no_plaintext("process output", &output, &token, &texts);
    assert!(envelope_rows(&dir).is_empty());
    println!(
        "GPUI_DURABLE_DRAFTS=passed kind={} files_scanned={files}",
        OsSecretStore.kind()
    );
}
