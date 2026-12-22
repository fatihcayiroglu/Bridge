//! Replays the TypeScript Controller Pass traces (`vectors/session.json`,
//! written by `client/staging/bridge-core/controller-pass/tools/gen-rust-vectors.mjs`)
//! and requires the Rust session to match every step: the returned grant,
//! request or input decision, every error message, the status and how many
//! times held input was released.

use bridge_controller_pass::{
    AuthenticatedViewer, GameTarget, Host, HostEnvironment, HostSession, InputDecision,
};
use serde_json::{Value, json};

#[derive(Debug)]
struct TraceHost {
    now: f64,
    released: u64,
    grant_ids: Option<Vec<String>>,
    grants: usize,
    release_fails: bool,
}

impl Host for TraceHost {
    fn now_ms(&self) -> f64 {
        self.now
    }
    fn new_grant_id(&mut self) -> String {
        self.grants += 1;
        match &self.grant_ids {
            Some(ids) => ids[(self.grants - 1) % ids.len()].clone(),
            None => format!("grant_{}", self.grants),
        }
    }
    fn release_all_input(&mut self) -> Result<(), String> {
        self.released += 1;
        if self.release_fails {
            Err("Native release unavailable".to_owned())
        } else {
            Ok(())
        }
    }
}

fn s(v: &Value, key: &str) -> String {
    v[key]
        .as_str()
        .unwrap_or_else(|| panic!("{key}: {v}"))
        .to_owned()
}

fn viewer(v: &Value) -> Option<AuthenticatedViewer> {
    (!v.is_null()).then(|| AuthenticatedViewer {
        peer_id: s(v, "peerId"),
        stream_id: s(v, "streamId"),
    })
}

fn target(v: &Value) -> Option<GameTarget> {
    (!v.is_null()).then(|| GameTarget {
        process_id: v["processId"].as_i64().expect("processId"),
        process_started: s(v, "processStarted"),
        executable_path: s(v, "executablePath"),
    })
}

fn environment(v: &Value) -> Option<HostEnvironment> {
    (!v.is_null()).then(|| HostEnvironment {
        stream_live: v["streamLive"].as_bool().expect("streamLive"),
        foreground_target: target(&v["foregroundTarget"]),
    })
}

/// JSON equality where 10000 and 10000.0 are the same number, as in JavaScript.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(p, q)| same(p, q))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| same(v, w)))
        }
        _ => a == b,
    }
}

fn run(session: &mut HostSession<TraceHost>, op: &Value) -> Result<Value, String> {
    let host = || s(op, "host");
    let to = |v: Result<(), bridge_controller_pass::Error>| {
        v.map(|()| Value::Null).map_err(|e| e.to_string())
    };
    match op["op"].as_str().expect("op") {
        "set" => {
            session.host_mut().now = op["ms"].as_f64().expect("ms");
            Ok(Value::Null)
        }
        "add" => {
            session.host_mut().now += op["ms"].as_f64().expect("ms");
            Ok(Value::Null)
        }
        "request" => session
            .request(&s(op, "id"), &viewer(&op["viewer"]).expect("viewer"))
            .map(|r| serde_json::to_value(r).expect("json"))
            .map_err(|e| e.to_string()),
        "approve" => session
            .approve(
                &host(),
                &s(op, "id"),
                &target(&op["target"]).expect("target"),
                op["ttl"].as_f64().expect("ttl"),
            )
            .map(|g| serde_json::to_value(g).expect("json"))
            .map_err(|e| e.to_string()),
        "reject" => to(session.reject(&host(), &s(op, "id"))),
        "pause" => to(session.pause(&host())),
        "resume" => to(session.resume(&host())),
        "revoke" => to(session.revoke(&host())),
        "disconnect" => to(session.on_controller_disconnected(&s(op, "peer"))),
        "close" => to(session.close()),
        "sweep" => to(session.sweep()),
        "input" => session
            .authorize_input(
                &op["packet"],
                viewer(&op["viewer"]).as_ref(),
                environment(&op["env"]).as_ref(),
            )
            .map(|d| match d {
                InputDecision::Accepted(input) => json!({ "accepted": true, "input": input }),
                InputDecision::Denied(reason) => {
                    json!({ "accepted": false, "reason": reason.as_str() })
                }
            })
            .map_err(|e| e.to_string()),
        other => panic!("unknown op {other}"),
    }
}

#[test]
fn rust_session_replays_every_typescript_trace() {
    let text = include_str!("../vectors/session.json");
    let scenarios: Vec<Value> = serde_json::from_str(text).expect("vectors");
    let contract = scenarios
        .iter()
        .filter(|s| !s["name"].as_str().unwrap_or("").starts_with("fuzz"))
        .count();
    assert!(
        contract >= 18,
        "the 18 contract cases are recorded ({contract})"
    );
    let mut steps = 0;
    let mut accepted = 0;
    for scenario in &scenarios {
        let name = scenario["name"].as_str().expect("name");
        let host = TraceHost {
            now: scenario["start"].as_f64().expect("start"),
            released: 0,
            grant_ids: scenario["grantIds"].as_array().map(|ids| {
                ids.iter()
                    .map(|i| i.as_str().expect("id").to_owned())
                    .collect()
            }),
            grants: 0,
            release_fails: scenario["releaseFails"].as_bool().expect("releaseFails"),
        };
        let mut session = HostSession::new("stream_1", "alice", host).expect("session");
        let ops = scenario["ops"].as_array().expect("ops");
        let want = scenario["steps"].as_array().expect("steps");
        assert_eq!(ops.len(), want.len(), "{name}");
        for (i, (op, want)) in ops.iter().zip(want).enumerate() {
            let at = format!("{name}, step {i} ({op})");
            match (run(&mut session, op), want.get("error")) {
                (Err(got), Some(err)) => assert_eq!(Some(got.as_str()), err.as_str(), "{at}"),
                (Ok(got), None) => {
                    assert!(
                        same(&got, &want["ok"]),
                        "{at}: got {got}, want {}",
                        want["ok"]
                    );
                    if got["accepted"] == json!(true) {
                        accepted += 1;
                    }
                }
                (got, _) => panic!("{at}: got {got:?}, want {want}"),
            }
            assert_eq!(session.status().as_str(), want["status"], "{at}: status");
            assert_eq!(
                Some(session.host().released),
                want["released"].as_u64(),
                "{at}: releases"
            );
            steps += 1;
        }
    }
    assert!(
        steps > 10_000 && accepted > 100,
        "{steps} steps, {accepted} accepted"
    );
}

#[test]
fn host_identity_is_validated() {
    let host = || TraceHost {
        now: 0.0,
        released: 0,
        grant_ids: None,
        grants: 0,
        release_fails: false,
    };
    assert!(HostSession::new("stream 1", "alice", host()).is_err());
    assert!(HostSession::new("stream_1", "", host()).is_err());
    assert!(HostSession::new("stream_1", &"a".repeat(129), host()).is_err());
    assert!(HostSession::new("stream_1", &"a".repeat(128), host()).is_ok());
}
