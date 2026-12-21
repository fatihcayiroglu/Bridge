//! Mandatory process-level OS-keyed acceptance under private Linux Secret Service.
//! Run with the isolated fixture and the explicit `--test launch_os` target.

#![cfg(target_os = "linux")]

use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use bridge_core::device::SqliteErasureRegistry;
use bridge_core::keystore::{SecretStore, os::OsSecretStore};
use bridge_core::record::local_user_prefix;
use bridge_core::service::CapabilityToken;
use bridge_core::sqlite::SqliteRecordBackend;
use bridge_core::store::{ErasureRegistry, RecordBackend};
use bridge_core_sidecar::{Client, Limits};
use serde_json::{Value, json};

const DEADLINE: Duration = Duration::from_secs(20);
const ACCOUNT_ENV: &str = "BRIDGE_OS_KEYSTORE_FIXTURE_ACCOUNT";
const DIRECTORY_ENV: &str = "BRIDGE_OS_KEYSTORE_FIXTURE_DIR";

struct Process(Child);

impl Process {
    fn spawn() -> Self {
        Self(
            Command::new(env!("CARGO_BIN_EXE_bridge-core-sidecar"))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        )
    }

    fn close_stdin_and_wait(&mut self) -> ExitStatus {
        drop(self.0.stdin.take());
        let until = Instant::now() + DEADLINE;
        loop {
            if let Some(status) = self.0.try_wait().unwrap() {
                return status;
            }
            assert!(Instant::now() < until, "sidecar did not exit");
            thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

struct FixtureCredential(String);

impl Drop for FixtureCredential {
    fn drop(&mut self) {
        let _ = OsSecretStore.delete(&self.0);
    }
}

fn launch(process: &mut Process, base: &Path, run: &str, account: &str, token: &str) {
    writeln!(
        process.0.stdin.as_mut().unwrap(),
        "{}",
        json!({
            "token": token,
            "userId": account,
            "db": base.join("store.sqlite"),
            "keySource": "os",
            "runDir": base.join(run),
        })
    )
    .unwrap();
}

fn connect(base: &Path, run: &str, account: &str, token: &CapabilityToken) -> (Process, Client) {
    let mut process = Process::spawn();
    let token_hex = token.to_hex();
    launch(&mut process, base, run, account, &token_hex);
    let mut stdout = BufReader::new(process.0.stdout.take().unwrap());
    let (ready, answer) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut line = String::new();
        let read = stdout.read_line(&mut line);
        let _ = ready.send((read, line));
    });
    let (read, line) = answer
        .recv_timeout(DEADLINE)
        .expect("sidecar startup timeout");
    if read.unwrap() == 0 {
        let status = process.close_stdin_and_wait();
        let mut stderr = String::new();
        process
            .0
            .stderr
            .take()
            .unwrap()
            .read_to_string(&mut stderr)
            .unwrap();
        assert!(!stderr.contains(&token_hex));
        panic!("sidecar exited during start ({status}): {stderr}");
    }
    let endpoint: Value = serde_json::from_str(&line).unwrap();
    let path = Path::new(endpoint["socket"].as_str().unwrap());
    assert_eq!(path, base.join(run).join("core.sock"));
    let client = Client::connect(path, token, Limits::default()).unwrap();
    (process, client)
}

fn refuse(base: &Path, run: &str, account: &str, diagnostic: &str) {
    let mut process = Process::spawn();
    let token = CapabilityToken::generate().to_hex();
    launch(&mut process, base, run, account, &token);
    let status = process.close_stdin_and_wait();
    let mut stdout = String::new();
    process
        .0
        .stdout
        .take()
        .unwrap()
        .read_to_string(&mut stdout)
        .unwrap();
    let mut stderr = String::new();
    process
        .0
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut stderr)
        .unwrap();
    assert_eq!(status.code(), Some(2));
    assert!(stdout.is_empty() && !stderr.contains(&token));
    assert!(stderr.contains(diagnostic), "{stderr}");
    assert!(!base.join(run).exists());
}

fn call(client: &mut Client, token: &CapabilityToken, id: u32, cmd: &str, args: Value) -> Value {
    let request = json!({"v": 1, "id": id, "token": token.to_hex(), "cmd": cmd, "args": args});
    let reply = client.call(&serde_json::to_vec(&request).unwrap()).unwrap();
    let reply: Value = serde_json::from_slice(&reply).unwrap();
    assert_eq!(reply["id"], id);
    assert_eq!(reply["v"], 1);
    reply
}

fn write_draft(client: &mut Client, token: &CapabilityToken, text: &str) {
    let reply = call(
        client,
        token,
        1,
        "draft.write",
        json!({"kind": "dm", "conversationId": "d", "text": text}),
    );
    assert_eq!(reply["ok"], true, "{reply}");
}

fn read_draft(client: &mut Client, token: &CapabilityToken) -> Value {
    let reply = call(
        client,
        token,
        2,
        "draft.read",
        json!({"kind": "dm", "conversationId": "d"}),
    );
    assert_eq!(reply["ok"], true, "{reply}");
    reply["result"].clone()
}

fn erase_account(client: &mut Client, token: &CapabilityToken) {
    let reply = call(client, token, 3, "session.erase", json!({}));
    assert_eq!(reply, json!({"v": 1, "id": 3, "ok": true, "result": null}));
    let retired = call(
        client,
        token,
        4,
        "draft.read",
        json!({"kind": "dm", "conversationId": "d"}),
    );
    assert_eq!(
        retired,
        json!({"v": 1, "id": 4, "ok": false,
          "error": {"kind": "erased", "message": "No active session"}}),
    );
}

#[test]
fn os_keyed_sidecar_survives_restart_and_fences_durable_erasure() {
    let account = std::env::var(ACCOUNT_ENV).expect("private credential fixture required");
    let suffix = account.strip_prefix("bridge-core-fixture-").unwrap();
    assert!((12..=40).contains(&suffix.len()));
    assert!(suffix.bytes().all(|byte| byte.is_ascii_alphanumeric()));
    let dir = tempfile::tempdir_in(
        std::env::var(DIRECTORY_ENV).expect("private fixture directory required"),
    )
    .unwrap();
    let base = dir.path().canonicalize().unwrap();
    let database = base.join("store.sqlite");
    let token = CapabilityToken::generate();

    let other = format!("{account}-other");
    let damaged = format!("{account}-damaged");
    for user in [&account, &other, &damaged] {
        assert!(
            OsSecretStore
                .get(user)
                .expect("real Secret Service required")
                .is_none()
        );
    }
    let _credentials = [account.clone(), other.clone(), damaged.clone()].map(FixtureCredential);

    let (mut first, mut client) = connect(&base, "first", &account, &token);
    assert!(
        OsSecretStore.get(&account).unwrap().is_none(),
        "launch must not create a key"
    );
    let alias = base.join("alias");
    std::os::unix::fs::symlink(&base, &alias).unwrap();
    refuse(
        &alias,
        "contender",
        &account,
        "device storage is already owned",
    );
    let canary = "sidecar-private-draft-never-plaintext";
    write_draft(&mut client, &token, canary);
    assert!(OsSecretStore.get(&account).unwrap().is_some());
    assert!(first.close_stdin_and_wait().success());

    for path in [database.clone(), base.join("store.sqlite-wal")] {
        if path.exists() {
            let raw = std::fs::read(path).unwrap();
            assert!(
                !raw.windows(canary.len())
                    .any(|bytes| bytes == canary.as_bytes())
            );
        }
    }

    let other_token = CapabilityToken::generate();
    let (mut second, mut client) = connect(&base, "other-write", &other, &other_token);
    assert!(read_draft(&mut client, &other_token).is_null());
    write_draft(&mut client, &other_token, "other account");
    assert!(second.close_stdin_and_wait().success());

    let restart_token = CapabilityToken::generate();
    let (mut restarted, mut client) = connect(&base, "restart", &account, &restart_token);
    assert_eq!(read_draft(&mut client, &restart_token)["text"], canary);
    erase_account(&mut client, &restart_token);
    assert!(OsSecretStore.get(&account).unwrap().is_none());
    assert!(OsSecretStore.get(&other).unwrap().is_some());
    let backend = SqliteRecordBackend::open(&database).unwrap();
    assert!(
        backend
            .list_by_prefix(&local_user_prefix(&account).unwrap())
            .unwrap()
            .is_empty()
    );
    let erasure = SqliteErasureRegistry::open(&database).unwrap();
    assert!(erasure.is_erased(&account));
    assert!(erasure.pending_accounts().is_empty());
    assert!(restarted.close_stdin_and_wait().success());
    refuse(
        &base,
        "erased-reopen",
        &account,
        "Local account was erased on this device",
    );

    let (mut last_other, mut client) = connect(&base, "other-reopen", &other, &other_token);
    assert_eq!(
        read_draft(&mut client, &other_token)["text"],
        "other account"
    );
    erase_account(&mut client, &other_token);
    assert!(last_other.close_stdin_and_wait().success());

    let broken_token = CapabilityToken::generate();
    let (mut installed, mut client) = connect(&base, "key-test", &damaged, &broken_token);
    write_draft(&mut client, &broken_token, "intact records");
    assert!(installed.close_stdin_and_wait().success());
    let prefix = local_user_prefix(&damaged).unwrap();
    let saved = backend.list_by_prefix(&prefix).unwrap();
    OsSecretStore.delete(&damaged).unwrap();
    refuse(&base, "missing-key", &damaged, "Local-first key is missing");
    assert!(OsSecretStore.get(&damaged).unwrap().is_none());
    OsSecretStore.set(&damaged, b"invalid-key-length").unwrap();
    refuse(&base, "damaged-key", &damaged, "invalid length");
    assert_eq!(
        OsSecretStore.get(&damaged).unwrap().unwrap().as_slice(),
        b"invalid-key-length"
    );
    assert_eq!(backend.list_by_prefix(&prefix).unwrap(), saved);
    OsSecretStore.delete(&damaged).unwrap();
    assert!(OsSecretStore.get(&damaged).unwrap().is_none());
    println!("SIDECAR_OS_DURABLE=passed kind=secret-service");
}
