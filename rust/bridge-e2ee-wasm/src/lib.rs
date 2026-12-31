//! `bridge-e2ee` for the web client, without a binding generator.
//!
//! JavaScript asks for room with [`input`], writes one command there as UTF-8 JSON, calls [`call`]
//! and reads [`output_len`] bytes at [`output`]: the answer, as JSON. `web/e2ee.mjs` does this.
//!
//! The module is built for `wasm32-wasip1`. What it takes from its host is the time and secure
//! randomness, through WASI; the page gives both (`web/wasi.mjs`). It has no network and no storage:
//!
//! - **Rows.** Every answer carries `writes`, the sealed rows that changed. The page writes all of
//!   them in one IndexedDB transaction *before* it acts on the answer, and gives every kept row back
//!   with `open`. If that write fails the page closes the device and opens it again from what was
//!   kept, so that what it sends never runs ahead of what it keeps.
//! - **The key.** `open` takes the key that seals those rows. The page derives it from the person's
//!   passkey (WebAuthn PRF) every time; it is never kept. Without it there is no device.
//!
//! Errors say which rule or operation failed, never what was said.

use std::cell::RefCell;
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use bridge_core::crypto::LocalKey;
use bridge_e2ee::{
    Conversation, Device, DeviceId, Entry, Error, Invitation, MemoryRows, Outgoing, Payload,
    Received, RowChange, Trust,
};
use serde::Deserialize;
use serde_json::{Value, json};
use zeroize::Zeroize;

/// A command is a few kilobytes; a backup restored in one go is the largest.
pub const MAX_INPUT: usize = 8 << 20;

thread_local! {
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
}

/// Room for `len` bytes of input, or null when that is too much.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn input(len: usize) -> *mut u8 {
    if len > MAX_INPUT {
        return std::ptr::null_mut();
    }
    INPUT.with_borrow_mut(|input| {
        // What was there before may have been a key.
        input.zeroize();
        input.resize(len, 0);
        input.as_mut_ptr()
    })
}

/// Runs the command in the input. 1 when it was done, 0 when it was refused; the output says what
/// came of it either way.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn call() -> u32 {
    let answer = INPUT.with_borrow_mut(|input| {
        let answer = SESSION.with_borrow_mut(|session| handle(session, input));
        input.zeroize();
        answer
    });
    let ok = answer["ok"] == true;
    OUTPUT.set(serde_json::to_vec(&answer).unwrap_or_default());
    u32::from(ok)
}

/// Where the last answer is. Valid until the next call of [`input`] or [`call`].
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn output() -> *const u8 {
    OUTPUT.with_borrow(|output| output.as_ptr())
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn output_len() -> usize {
    OUTPUT.with_borrow(Vec::len)
}

/// One open device and the rows it keeps in memory for the page.
pub struct Session {
    device: Device,
    rows: Arc<Mutex<MemoryRows>>,
}

impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Session")
            .field("device", &self.device)
            .finish_non_exhaustive()
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Command {
    #[serde(rename_all = "camelCase")]
    Open {
        user: String,
        key: String,
        #[serde(default)]
        rows: Vec<RowChange>,
    },
    Close {},
    DeviceCode {},
    KeyPackages {
        count: usize,
    },
    #[serde(rename_all = "camelCase")]
    CodeIn {
        of: DeviceId,
        key_package: String,
    },
    Begin {
        conversation: String,
        people: Option<Vec<String>>,
    },
    BeginAfter {
        conversation: String,
        position: i64,
    },
    Abandon {
        conversation: String,
    },
    Plan {
        conversation: String,
        #[serde(default)]
        add: Vec<Added>,
        #[serde(default)]
        remove: Vec<DeviceId>,
    },
    Unplan {
        conversation: String,
    },
    WantsRefresh {
        conversation: String,
        now: i64,
    },
    Send {
        conversation: String,
        payload: Payload,
    },
    Outgoing {
        conversation: String,
    },
    Waiting {
        conversation: String,
    },
    Discard {
        conversation: String,
        id: String,
    },
    Join {
        conversation: String,
        people: Option<Vec<String>>,
        invitation: Placed,
    },
    Receive {
        conversation: String,
        #[serde(flatten)]
        message: Placed,
    },
    CodeInside {
        conversation: String,
        of: DeviceId,
    },
    Trust {
        conversation: String,
        user: String,
    },
    SafetyCode {
        conversation: String,
        user: String,
    },
    Verify {
        conversation: String,
        user: String,
        code: String,
    },
    Accept {
        conversation: String,
        user: String,
        code: String,
    },
    Conversation {
        conversation: String,
    },
    Entries {
        conversation: String,
        before: Option<i64>,
        limit: usize,
    },
    Restore {
        conversation: String,
        entries: Vec<Positioned>,
    },
    MembersMark {
        conversation: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Added {
    device: DeviceId,
    key_package: String,
}

/// A message, or an invitation, at its place in the server's order.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Placed {
    position: i64,
    at: i64,
    bytes: String,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct Positioned {
    position: i64,
    entry: Entry,
}

/// The most entries one answer carries; the page asks again for more.
const MAX_PAGE: usize = 500;
/// The most key packages made at once (the server keeps 50).
const MAX_PACKAGES: usize = 100;

/// The answer to one command. A session stays as it was when the command is refused, but rows it
/// wrote on the way (a conversation stopped after a broken message) are in `writes` all the same.
pub fn handle(session: &mut Option<Session>, input: &[u8]) -> Value {
    let command = match serde_json::from_slice::<Command>(input) {
        Ok(command) => command,
        Err(_) => return refused("input", "not a command"),
    };
    let result = run(session, command);
    let writes = session
        .as_ref()
        .and_then(|s| s.rows.lock().ok().map(|mut rows| rows.take()))
        .unwrap_or_default();
    match result {
        Ok(mut answer) => {
            answer["ok"] = json!(true);
            answer["writes"] = json!(writes);
            answer
        }
        Err(error) => {
            let mut answer = failure(&error);
            answer["writes"] = json!(writes);
            answer
        }
    }
}

fn refused(kind: &str, why: &str) -> Value {
    json!({ "ok": false, "error": { "kind": kind, "why": why }, "writes": [] })
}

fn failure(error: &Error) -> Value {
    let (kind, why) = match error {
        Error::Store(why) => ("store", why.clone()),
        Error::Mls(why) => ("protocol", why.clone()),
        Error::Refused(why) => ("refused", (*why).to_string()),
        Error::Unavailable(why) => ("unavailable", (*why).to_string()),
    };
    json!({ "ok": false, "error": { "kind": kind, "why": why } })
}

fn bytes(text: &str) -> Result<Vec<u8>, Error> {
    B64.decode(text)
        .map_err(|_| Error::Refused("bytes are not base64"))
}

fn people(list: &Option<Vec<String>>) -> Option<Vec<&str>> {
    list.as_ref()
        .map(|list| list.iter().map(String::as_str).collect())
}

fn open_session(user: &str, key: &str, rows: Vec<RowChange>) -> Result<Session, Error> {
    let mut raw = bytes(key)?;
    let key: Result<[u8; 32], _> = raw.as_slice().try_into();
    raw.zeroize();
    let Ok(mut key) = key else {
        return Err(Error::Refused("a key has 32 bytes"));
    };
    let local = Arc::new(LocalKey::from_bytes(&key));
    key.zeroize();
    let rows = Arc::new(Mutex::new(MemoryRows::from_changes(rows)));
    let device = Device::open_with(Box::new(rows.clone()), local, user)?;
    // What it wrote when it was new is for the page to keep too.
    Ok(Session { device, rows })
}

fn run(session: &mut Option<Session>, command: Command) -> Result<Value, Error> {
    match command {
        Command::Open { user, key, rows } => {
            // A second open replaces the first: the page opens again after a write that failed.
            *session = None;
            let opened = open_session(&user, &key, rows)?;
            let answer =
                json!({ "device": opened.device.id(), "code": opened.device.device_code() });
            *session = Some(opened);
            Ok(answer)
        }
        Command::Close {} => {
            *session = None;
            Ok(json!({}))
        }
        command => match session.as_mut() {
            Some(open) => run_on(&mut open.device, command),
            None => Err(Error::Unavailable("no device is open")),
        },
    }
}

fn run_on(device: &mut Device, command: Command) -> Result<Value, Error> {
    Ok(match command {
        Command::Open { .. } | Command::Close {} => unreachable!("handled before"),
        Command::DeviceCode {} => json!({ "code": device.device_code() }),
        Command::KeyPackages { count } => {
            if count > MAX_PACKAGES {
                return Err(Error::Refused("too many key packages at once"));
            }
            let packages: Vec<String> = device
                .key_packages(count)?
                .iter()
                .map(|p| B64.encode(p))
                .collect();
            json!({ "packages": packages })
        }
        Command::CodeIn { of, key_package } => {
            json!({ "code": device.code_in(&of, &bytes(&key_package)?)? })
        }
        Command::Begin {
            conversation,
            people: list,
        } => {
            device.begin(&conversation, people(&list).as_deref())?;
            json!({})
        }
        Command::BeginAfter {
            conversation,
            position,
        } => {
            device.begin_after(&conversation, position)?;
            json!({})
        }
        Command::Abandon { conversation } => {
            device.abandon(&conversation)?;
            json!({})
        }
        Command::Plan {
            conversation,
            add,
            remove,
        } => {
            let add = add
                .into_iter()
                .map(|a| Ok((a.device, bytes(&a.key_package)?)))
                .collect::<Result<Vec<_>, Error>>()?;
            device.plan(&conversation, &add, &remove)?;
            json!({})
        }
        Command::Unplan { conversation } => {
            device.unplan(&conversation)?;
            json!({})
        }
        Command::WantsRefresh { conversation, now } => {
            json!({ "refresh": device.wants_refresh(&conversation, now)? })
        }
        Command::Send {
            conversation,
            payload,
        } => json!({ "id": device.send(&conversation, payload)? }),
        Command::Outgoing { conversation } => {
            let out: Vec<Value> = device
                .outgoing(&conversation)?
                .into_iter()
                .map(outgoing)
                .collect();
            json!({ "outgoing": out })
        }
        Command::Waiting { conversation } => {
            let waiting: Vec<Value> = device
                .waiting(&conversation)?
                .into_iter()
                .map(|(id, payload)| json!({ "id": id, "payload": payload }))
                .collect();
            json!({ "waiting": waiting })
        }
        Command::Discard { conversation, id } => {
            device.discard(&conversation, &id)?;
            json!({})
        }
        Command::Join {
            conversation,
            people: list,
            invitation,
        } => {
            let raw = bytes(&invitation.bytes)?;
            let invitation = Invitation {
                position: invitation.position,
                at: invitation.at,
                bytes: &raw,
            };
            received(device.join(&conversation, people(&list).as_deref(), invitation)?)
        }
        Command::Receive {
            conversation,
            message,
        } => {
            let raw = bytes(&message.bytes)?;
            received(device.receive(&conversation, message.position, message.at, &raw)?)
        }
        Command::CodeInside { conversation, of } => {
            json!({ "code": device.code_inside(&conversation, &of)? })
        }
        Command::Trust { conversation, user } => {
            let trust = match device.trust(&conversation, &user)? {
                Trust::Verified => "verified",
                Trust::Unverified => "unverified",
                Trust::Changed => "changed",
            };
            json!({ "trust": trust })
        }
        Command::SafetyCode { conversation, user } => {
            json!({ "code": device.safety_code(&conversation, &user)? })
        }
        Command::Verify {
            conversation,
            user,
            code,
        } => {
            device.verify(&conversation, &user, &code)?;
            json!({})
        }
        Command::Accept {
            conversation,
            user,
            code,
        } => {
            device.accept(&conversation, &user, &code)?;
            json!({})
        }
        Command::Conversation { conversation } => {
            json!({ "conversation": device.conversation(&conversation)?.map(standing) })
        }
        Command::Entries {
            conversation,
            before,
            limit,
        } => {
            let entries = device.entries(&conversation, before, limit.min(MAX_PAGE))?;
            json!({ "entries": positioned(entries) })
        }
        Command::Restore {
            conversation,
            entries,
        } => {
            let entries: Vec<(i64, Entry)> =
                entries.into_iter().map(|e| (e.position, e.entry)).collect();
            json!({ "restored": device.restore(&conversation, &entries)? })
        }
        Command::MembersMark { conversation } => {
            json!({ "mark": device.members_mark(&conversation)? })
        }
    })
}

fn positioned(entries: Vec<(i64, Entry)>) -> Vec<Positioned> {
    entries
        .into_iter()
        .map(|(position, entry)| Positioned { position, entry })
        .collect()
}

fn received(received: Received) -> Value {
    json!({ "entries": positioned(received.entries), "superseded": received.superseded })
}

fn outgoing(out: Outgoing) -> Value {
    match out {
        Outgoing::Change {
            id,
            epoch,
            bytes,
            welcome,
            welcomed,
        } => json!({
            "kind": "change", "id": id, "epoch": epoch, "bytes": B64.encode(bytes),
            "welcome": welcome.map(|w| B64.encode(w)), "welcomed": welcomed,
        }),
        Outgoing::Message { id, epoch, bytes } => json!({
            "kind": "message", "id": id, "epoch": epoch, "bytes": B64.encode(bytes),
        }),
    }
}

fn standing(c: Conversation) -> Value {
    json!({
        "group": c.group, "epoch": c.epoch, "position": c.position, "members": c.members,
        "planned": c.planned, "stopped": c.stopped, "left": c.left,
    })
}
