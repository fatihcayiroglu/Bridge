//! Process-level tests of the sidecar binary: the stdin launch contract, its
//! fail-closed refusals (which must never echo the launch secrets), the
//! encrypted-at-rest database, and exit when the parent closes stdin.

#![cfg(unix)]

use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use bridge_core::service::CapabilityToken;
use bridge_core_sidecar::{Client, Limits};
use serde_json::{Value, json};

const TOKEN: &str = "5e1f0c3a9b7d2e4f6a8c0b1d3e5f7a9c2b4d6e8f0a1c3e5b7d9f1a3c5e7b9d0f";
const KEY: &str = "c0ffee00deadbeef0123456789abcdef00112233445566778899aabbccddeeff";
const DEADLINE: Duration = Duration::from_secs(20);

fn spawn() -> Child {
    Command::new(env!("CARGO_BIN_EXE_bridge-core-sidecar"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn sidecar")
}

fn wait(child: &mut Child) -> ExitStatus {
    let started = Instant::now();
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            return status;
        }
        if started.elapsed() > DEADLINE {
            let _ = child.kill();
            panic!("sidecar did not exit within {DEADLINE:?}");
        }
        thread::sleep(Duration::from_millis(20));
    }
}

/// Feed `input`, close stdin, and require a refusal: exit 2, nothing on
/// stdout, and no launch secret in the diagnostic.
fn refused(input: &[u8]) -> String {
    let mut child = spawn();
    {
        let mut stdin = child.stdin.take().unwrap();
        // The sidecar may stop reading (and close the pipe) early.
        let _ = stdin.write_all(input);
    }
    let status = wait(&mut child);
    let mut stdout = String::new();
    let mut stderr = String::new();
    child
        .stdout
        .take()
        .unwrap()
        .read_to_string(&mut stdout)
        .unwrap();
    child
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut stderr)
        .unwrap();
    assert_eq!(status.code(), Some(2), "stderr: {stderr}");
    assert!(stdout.is_empty(), "a refused launch printed {stdout:?}");
    assert!(!stderr.contains(TOKEN) && !stderr.contains(KEY), "{stderr}");
    stderr
}

fn launch_line(overrides: Value, dir: &Path) -> Vec<u8> {
    let mut launch = json!({
        "token": TOKEN,
        "userId": "u1",
        "db": dir.join("cache.sqlite"),
        "keyHex": KEY,
        "runDir": dir.join("run"),
    });
    for (key, value) in overrides.as_object().unwrap() {
        launch[key] = value.clone();
    }
    let mut line = serde_json::to_vec(&launch).unwrap();
    line.push(b'\n');
    line
}

#[test]
fn malformed_launch_lines_are_refused_without_echoing_secrets() {
    let dir = tempfile::tempdir().unwrap();
    // No terminator: a truncated launch is never acted on.
    let mut unterminated = launch_line(json!({}), dir.path());
    assert_eq!(unterminated.pop(), Some(b'\n'));
    let stderr = refused(&unterminated);
    assert!(stderr.contains("invalid launch line length or terminator"));
    // Over the 8 KiB bound, even with a terminator further on.
    let mut oversized = vec![b' '; 9 * 1024];
    oversized.push(b'\n');
    assert!(refused(&oversized).contains("invalid launch line length or terminator"));
    assert!(refused(b"not json\n").contains("launch line is not JSON"));
    assert!(
        refused(&launch_line(json!({"token": null}), dir.path()))
            .contains("token must be a string")
    );
    assert!(
        refused(&launch_line(json!({"keyHex": 7}), dir.path())).contains("keyHex must be a string")
    );
    let short_token = format!("{}\n", json!({"token": &TOKEN[..62], "keyHex": KEY}));
    assert!(refused(short_token.as_bytes()).contains("Capability token must be 64 hex digits"));
    for key in [&KEY[..62], &format!("{KEY}00")[..], &"zz".repeat(32)[..]] {
        assert!(
            refused(&launch_line(json!({ "keyHex": key }), dir.path()))
                .contains("keyHex must be 64 hex digits"),
            "{key}"
        );
    }
    assert!(
        refused(&launch_line(json!({"userId": ""}), dir.path())).contains("userId is required"),
        "an empty account is refused by the store"
    );
    assert!(refused(&launch_line(json!({"db": 1}), dir.path())).contains("db must be a string"));
    assert!(
        refused(&launch_line(json!({"runDir": false}), dir.path()))
            .contains("runDir must be a string")
    );
    // A pre-existing (possibly attacker-planted) socket directory is refused.
    std::fs::create_dir(dir.path().join("planted")).unwrap();
    assert!(
        !refused(&launch_line(
            json!({"runDir": dir.path().join("planted")}),
            dir.path()
        ))
        .is_empty()
    );
    assert!(
        !refused(&launch_line(
            json!({"db": "/nonexistent-bridge/x/y.sqlite"}),
            dir.path()
        ))
        .is_empty()
    );
    assert!(!dir.path().join("run").exists(), "no socket was ever bound");
}

#[test]
fn os_key_mode_never_accepts_an_injected_key_or_unknown_mode() {
    let dir = tempfile::tempdir().unwrap();
    for key in [json!(KEY), Value::Null] {
        let line = launch_line(json!({"keySource": "os", "keyHex": key}), dir.path());
        assert!(refused(&line).contains("OS-keyed storage forbids keyHex"));
    }
    for mode in [json!("memory"), Value::Null, json!(true)] {
        let line = launch_line(json!({"keySource": mode}), dir.path());
        assert!(refused(&line).contains("keySource must be os when present"));
    }
    assert!(!dir.path().join("run").exists());
    assert!(!dir.path().join("cache.sqlite").exists());
}

#[test]
fn a_valid_launch_serves_authenticated_requests_and_exits_with_its_parent() {
    let dir = tempfile::tempdir().unwrap();
    let mut child = spawn();
    let mut stdin = child.stdin.take().unwrap();
    stdin
        .write_all(&launch_line(json!({}), dir.path()))
        .unwrap();
    let mut announced = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut announced)
        .unwrap();
    let socket: Value = serde_json::from_str(&announced).expect("socket announcement");
    let path = socket["socket"].as_str().unwrap();
    assert_eq!(Path::new(path), dir.path().join("run/core.sock"));
    assert!(!announced.contains(TOKEN) && !announced.contains(KEY));

    // A host holding a different token cannot even complete the handshake.
    let stranger = CapabilityToken::generate();
    assert_eq!(
        Client::connect(Path::new(path), &stranger, Limits::default())
            .unwrap_err()
            .kind(),
        std::io::ErrorKind::PermissionDenied
    );
    let token = CapabilityToken::from_hex(TOKEN).unwrap();
    let mut client = Client::connect(Path::new(path), &token, Limits::default()).unwrap();
    let mut call = |request: Value| -> Value {
        let reply = client.call(&serde_json::to_vec(&request).unwrap()).unwrap();
        serde_json::from_slice(&reply).unwrap()
    };
    let secret_text = "sidecar-plaintext-canary";
    let reply = call(
        json!({"v": 1, "id": 1, "token": TOKEN, "cmd": "draft.write",
        "args": {"kind": "dm", "conversationId": "d", "text": secret_text}}),
    );
    assert_eq!(reply["ok"], true, "{reply}");
    let reply = call(json!({"v": 1, "id": 2, "token": TOKEN, "cmd": "draft.read",
        "args": {"kind": "dm", "conversationId": "d"}}));
    assert_eq!(reply["result"]["text"], secret_text, "{reply}");
    let mut forged = TOKEN.to_owned();
    forged.replace_range(..1, "6");
    let reply = call(
        json!({"v": 1, "id": 3, "token": forged, "cmd": "draft.read",
        "args": {"kind": "dm", "conversationId": "d"}}),
    );
    assert_eq!(reply["error"]["message"], "IPC capability token rejected");

    // At rest the draft is ciphertext only.
    let database = std::fs::read(dir.path().join("cache.sqlite")).unwrap();
    assert!(
        !database
            .windows(secret_text.len())
            .any(|window| window == secret_text.as_bytes()),
        "plaintext draft found in the database file"
    );

    // Closing the parent's end of stdin ends the sidecar.
    drop(stdin);
    assert!(wait(&mut child).success());
}
