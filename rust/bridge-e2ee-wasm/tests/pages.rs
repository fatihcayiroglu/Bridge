//! Whole conversations between pages, each a browser tab with its device in memory and its rows in
//! what stands in for IndexedDB, over a server that only keeps what it is given in order. Everything
//! goes through the same JSON the module answers in a browser.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use bridge_e2ee::{MemoryRows, RowChange};
use bridge_e2ee_wasm::{Session, handle};
use serde_json::{Value, json};

const ROOM: &str = "dm-1";

/// One tab: its open device, and the rows it wrote to its store.
struct Page {
    user: &'static str,
    key: String,
    session: Option<Session>,
    kept: Vec<RowChange>,
}

impl Page {
    fn new(user: &'static str, key_byte: u8) -> Self {
        let mut page = Self {
            user,
            key: B64.encode([key_byte; 32]),
            session: None,
            kept: vec![],
        };
        page.open().expect("a new device opens");
        page
    }

    /// The answer, after its rows were kept, as the page does before it acts on an answer.
    fn ask(&mut self, command: Value) -> Value {
        let answer = handle(&mut self.session, command.to_string().as_bytes());
        let writes: Vec<RowChange> = serde_json::from_value(answer["writes"].clone()).unwrap();
        self.kept.extend(writes);
        answer
    }

    fn ok(&mut self, command: Value) -> Value {
        let answer = self.ask(command.clone());
        assert_eq!(answer["ok"], true, "{command} → {answer}");
        answer
    }

    /// A new tab: the device again, from the rows that were kept.
    fn open(&mut self) -> Result<Value, Value> {
        let rows = std::mem::take(&mut self.kept);
        let command = json!({ "op": "open", "user": self.user, "key": self.key, "rows": rows });
        self.session = None;
        let answer = handle(&mut self.session, command.to_string().as_bytes());
        self.kept = rows;
        let writes: Vec<RowChange> = serde_json::from_value(answer["writes"].clone()).unwrap();
        self.kept.extend(writes);
        if answer["ok"] == true {
            Ok(answer)
        } else {
            Err(answer)
        }
    }

    fn device(&mut self) -> Value {
        self.ok(json!({ "op": "conversation", "conversation": ROOM }))["conversation"].clone()
    }

    fn said(&mut self) -> Vec<String> {
        let answer = self.ok(json!({ "op": "entries", "conversation": ROOM, "limit": 100 }));
        answer["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|e| e["entry"]["text"].as_str().map(String::from))
            .collect()
    }

    fn package(&mut self) -> Value {
        let id = self.ok(json!({ "op": "deviceCode" }));
        assert!(id["code"].is_string());
        let packages = self.ok(json!({ "op": "keyPackages", "count": 1 }));
        let open = self.session.as_ref().map(|_| ()).is_some();
        assert!(open);
        packages["packages"][0].clone()
    }
}

#[derive(Default)]
struct Server {
    log: Vec<String>,
    epoch: u64,
    invitations: Vec<(Value, i64, String)>,
}

impl Server {
    fn take(&mut self, from: &mut Page) {
        let out = from.ok(json!({ "op": "outgoing", "conversation": ROOM }));
        for out in out["outgoing"].as_array().unwrap() {
            assert_eq!(out["epoch"], self.epoch, "sent for an old epoch");
            self.log.push(out["bytes"].as_str().unwrap().into());
            if out["kind"] == "change" {
                self.epoch += 1;
                for who in out["welcomed"].as_array().unwrap() {
                    let at = self.log.len() as i64;
                    let welcome = out["welcome"].as_str().unwrap().to_string();
                    self.invitations.push((who.clone(), at, welcome));
                }
            }
        }
    }

    fn give(&self, to: &mut Page) {
        let mut position = to.device()["position"].as_i64().unwrap();
        while let Some(bytes) = self.log.get(position as usize) {
            position += 1;
            to.ok(json!({
                "op": "receive", "conversation": ROOM, "position": position, "at": position * 1000,
                "bytes": bytes,
            }));
        }
    }

    fn invitation(&self, of: &Value) -> Value {
        let (_, position, bytes) = self
            .invitations
            .iter()
            .find(|(who, ..)| who == of)
            .expect("an invitation");
        json!({ "position": position, "at": 1, "bytes": bytes })
    }
}

fn own_id(page: &mut Page) -> Value {
    let reopened = page.open().unwrap();
    reopened["device"].clone()
}

/// Ada begins, adds Bora, and both can write.
fn pair() -> (Server, Page, Page) {
    let mut server = Server::default();
    let mut ada = Page::new("ada", 1);
    let mut bora = Page::new("bora", 2);
    ada.ok(json!({ "op": "begin", "conversation": ROOM, "people": ["ada", "bora"] }));
    let bora_id = own_id(&mut bora);
    let package = bora.package();
    ada.ok(json!({
        "op": "plan", "conversation": ROOM,
        "add": [{ "device": bora_id, "keyPackage": package }],
    }));
    server.take(&mut ada);
    server.give(&mut ada);
    bora.ok(json!({
        "op": "join", "conversation": ROOM, "people": ["ada", "bora"],
        "invitation": server.invitation(&bora_id),
    }));
    (server, ada, bora)
}

fn send(server: &mut Server, from: &mut Page, text: &str) {
    from.ok(json!({
        "op": "send", "conversation": ROOM, "payload": { "kind": "text", "text": text },
    }));
    server.take(from);
}

#[test]
fn two_pages_talk_and_a_new_tab_goes_on_from_what_was_kept() {
    let (mut server, mut ada, mut bora) = pair();
    send(&mut server, &mut ada, "hello from ada");
    server.give(&mut bora);
    server.give(&mut ada);
    assert_eq!(bora.said(), ["hello from ada"]);

    // Bora's tab is closed and opened again: nothing but the kept rows and the key.
    bora.session = None;
    bora.open().expect("opens from the kept rows");
    assert_eq!(bora.said(), ["hello from ada"]);
    send(&mut server, &mut bora, "and back from bora");
    server.give(&mut ada);
    server.give(&mut bora);
    assert_eq!(ada.said(), ["hello from ada", "and back from bora"]);

    // The kept rows say nothing readable.
    let kept = serde_json::to_string(&bora.kept).unwrap();
    for word in ["hello", "bora", "ada"] {
        assert!(!kept.contains(&format!("{word} from")), "{word}");
    }
    let rows = MemoryRows::from_changes(bora.kept.clone());
    assert!(!rows.all().is_empty());
}

#[test]
fn trust_and_safety_codes_are_the_same_on_both_sides() {
    let (mut server, mut ada, mut bora) = pair();
    send(&mut server, &mut ada, "x");
    server.give(&mut bora);
    let on_ada = ada.ok(json!({ "op": "safetyCode", "conversation": ROOM, "user": "bora" }));
    let on_bora = bora.ok(json!({ "op": "safetyCode", "conversation": ROOM, "user": "ada" }));
    assert_eq!(on_ada["code"], on_bora["code"]);
    let trust = ada.ok(json!({ "op": "trust", "conversation": ROOM, "user": "bora" }));
    assert_eq!(trust["trust"], "unverified");
    let code = on_ada["code"].as_str().unwrap();
    ada.ok(json!({ "op": "verify", "conversation": ROOM, "user": "bora", "code": code }));
    let trust = ada.ok(json!({ "op": "trust", "conversation": ROOM, "user": "bora" }));
    assert_eq!(trust["trust"], "verified");
    let wrong =
        ada.ask(json!({ "op": "verify", "conversation": ROOM, "user": "bora", "code": "0" }));
    assert_eq!(wrong["ok"], false);
}

#[test]
fn a_write_that_was_not_kept_is_lost_whole_and_the_message_is_taken_again() {
    let (mut server, mut ada, mut bora) = pair();
    send(&mut server, &mut ada, "first");
    let before = bora.kept.len();
    server.give(&mut bora);
    assert_eq!(bora.said(), ["first"]);
    // The IndexedDB transaction failed: the page drops those rows and opens the device again.
    bora.kept.truncate(before);
    bora.open().expect("opens from what was kept");
    assert!(
        bora.said().is_empty(),
        "the message was not kept, so it is not there"
    );
    server.give(&mut bora);
    assert_eq!(bora.said(), ["first"], "and it is taken in again");
}

#[test]
fn the_wrong_key_opens_nothing() {
    let (_, _, mut bora) = pair();
    bora.key = B64.encode([9u8; 32]);
    let refused = bora.open().unwrap_err();
    assert_eq!(refused["ok"], false);
    assert_eq!(refused["error"]["kind"], "store");
    assert!(bora.session.is_none());
}

#[test]
fn what_is_not_a_command_is_refused_and_nothing_runs_without_a_device() {
    let mut session = None;
    for input in [
        &b"not json"[..],
        br#"{"op":"fly"}"#,
        br#"{"op":"close","extra":1}"#,
    ] {
        let answer = handle(&mut session, input);
        assert_eq!(answer["ok"], false, "{answer}");
        assert_eq!(answer["error"]["kind"], "input");
    }
    let answer = handle(&mut session, br#"{"op":"deviceCode"}"#);
    assert_eq!(answer["error"]["kind"], "unavailable");
    let short = json!({ "op": "open", "user": "ada", "key": B64.encode([1u8; 16]) });
    let answer = handle(&mut session, short.to_string().as_bytes());
    assert_eq!(answer["error"]["why"], "a key has 32 bytes");
    let mangled = json!({ "op": "open", "user": "ada", "key": "***" });
    let answer = handle(&mut session, mangled.to_string().as_bytes());
    assert_eq!(answer["error"]["why"], "bytes are not base64");
    assert!(session.is_none());
}

#[test]
fn limits_hold_and_bad_bytes_are_refused() {
    let mut ada = Page::new("ada", 1);
    let many = ada.ask(json!({ "op": "keyPackages", "count": 101 }));
    assert_eq!(many["error"]["why"], "too many key packages at once");
    ada.ok(json!({ "op": "begin", "conversation": ROOM, "people": ["ada", "bora"] }));
    let bad = ada.ask(json!({
        "op": "receive", "conversation": ROOM, "position": 1, "at": 1, "bytes": "%%",
    }));
    assert_eq!(bad["error"]["why"], "bytes are not base64");
    let page = ada.ask(json!({ "op": "entries", "conversation": ROOM, "limit": 100000 }));
    assert_eq!(page["ok"], true);
    ada.ok(json!({ "op": "close" }));
    assert!(ada.session.is_none());
}

#[test]
fn a_message_that_cannot_be_read_is_kept_as_such_and_one_out_of_order_is_refused() {
    let (_, _, mut bora) = pair();
    let position = bora.device()["position"].as_i64().unwrap() + 1;
    let skipped = bora.ask(json!({
        "op": "receive", "conversation": ROOM, "position": position + 1, "at": 1,
        "bytes": B64.encode(b"x"),
    }));
    assert_eq!(
        skipped["error"]["why"],
        "a message is missing before this one"
    );
    let broken = bora.ok(json!({
        "op": "receive", "conversation": ROOM, "position": position, "at": 1,
        "bytes": B64.encode(b"not an MLS message"),
    }));
    assert_eq!(broken["entries"][0]["entry"]["state"], "unreadable");
    assert!(!broken["writes"].as_array().unwrap().is_empty());
    bora.open().unwrap();
    assert_eq!(
        bora.device()["position"],
        position,
        "and it is still taken in a new tab"
    );
}
