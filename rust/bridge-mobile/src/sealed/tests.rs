//! Two people with real devices, over a server that keeps what it is given in order and knows what
//! `server/routes/e2ee.ts` knows. The server here is the desktop client's test server, copied.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

use bridge_core::crypto::LocalKey;
use bridge_e2ee::Device;
use bridge_net::{
    ApiError, Sealed as Bytes, SealedAppend, SealedConversation, SealedDevice, SealedInvitation,
    SealedLine, SealedLog, SealedState,
};
use serde_json::json;
use tempfile::TempDir;
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};

use std::sync::Arc;

use bridge_net::MessagingEvent;
use bridge_play::hud::Locale;

use super::courier::{Courier, Post};
use super::files::Vault;
use super::*;

type Answer<T> = Result<T, ApiError>;

const DM: &str = "ada_bora";

struct Seat {
    user: String,
    id: String,
    packages: Vec<Bytes>,
    last: Option<Bytes>,
}

#[derive(Default)]
struct Room {
    state: Option<SealedState>,
    lines: Vec<(String, SealedLine)>,
    invitations: HashMap<String, SealedInvitation>,
}

#[derive(Default)]
struct Hub {
    seats: Vec<Seat>,
    rooms: HashMap<String, Room>,
    /// Sealed files, by what this server calls them.
    files: HashMap<String, Vec<u8>>,
    offline: bool,
    blocked: bool,
    /// This many answers about a conversation are from before it was encrypted.
    old_answers: usize,
    /// What its clock says, in milliseconds.
    clock: i64,
}

impl Hub {
    fn room(&self) -> &Room {
        &self.rooms[DM]
    }
    fn says(&self, words: &str) -> bool {
        let mut lines = self.rooms.values().flat_map(|r| &r.lines);
        lines.any(|(_, l)| {
            l.bytes
                .0
                .windows(words.len())
                .any(|w| w == words.as_bytes())
        })
    }
    fn sign_out(&mut self, device: &str) {
        self.seats.retain(|s| s.id != device);
    }
}

fn refused<T>(status: u16, code: &str) -> Answer<T> {
    let body = json!({ "error": "", "code": code }).to_string();
    Err(ApiError::Http { status, body })
}

struct Wire {
    hub: Arc<Mutex<Hub>>,
    user: String,
    device: String,
}

impl Wire {
    fn hub(&self) -> Answer<std::sync::MutexGuard<'_, Hub>> {
        let hub = self.hub.lock().unwrap();
        if hub.offline {
            return Err(ApiError::Transport("no way there".into()));
        }
        Ok(hub)
    }
}

impl Post for Wire {
    async fn register(&self, packages: Vec<Bytes>, last: Option<Bytes>) -> Answer<usize> {
        let mut hub = self.hub()?;
        if !hub.seats.iter().any(|s| s.id == self.device) {
            hub.seats.push(Seat {
                user: self.user.clone(),
                id: self.device.clone(),
                packages: vec![],
                last: None,
            });
        }
        let seat = hub.seats.iter_mut().find(|s| s.id == self.device).unwrap();
        seat.packages.extend(packages);
        seat.last = last.or(seat.last.take());
        Ok(seat.packages.len())
    }
    async fn invitations(&self) -> Answer<Vec<SealedInvitation>> {
        let hub = self.hub()?;
        let all = hub.rooms.values();
        Ok(all
            .filter_map(|r| r.invitations.get(&self.device).cloned())
            .collect())
    }
    async fn invitation_done(&self, conversation: &str) -> Answer<()> {
        let mut hub = self.hub()?;
        if let Some(room) = hub.rooms.get_mut(conversation) {
            room.invitations.remove(&self.device);
        }
        Ok(())
    }
    async fn conversation(&self, conversation: &str) -> Answer<SealedConversation> {
        let mut hub = self.hub()?;
        let old = hub.old_answers > 0;
        hub.old_answers = hub.old_answers.saturating_sub(1);
        let state = hub
            .rooms
            .get(conversation)
            .and_then(|r| r.state.clone())
            .filter(|_| !old);
        let participants: Vec<String> = conversation.split('_').map(str::to_string).collect();
        let seats = hub.seats.iter();
        let devices = seats
            .filter(|s| participants.contains(&s.user))
            .map(|s| SealedDevice {
                id: s.id.clone(),
                user_id: s.user.clone(),
                client: None,
                created_at: None,
            })
            .collect();
        Ok(SealedConversation {
            state,
            participants,
            devices,
        })
    }
    async fn packages(&self, _: &str, of: Vec<String>) -> Answer<Vec<(String, Bytes)>> {
        let mut hub = self.hub()?;
        let mut all = vec![];
        for id in of {
            let Some(seat) = hub.seats.iter_mut().find(|s| s.id == id) else {
                return refused(409, "DEVICE_GONE");
            };
            let one = seat.packages.pop().or(seat.last.clone());
            all.extend(one.map(|one| (id, one)));
        }
        Ok(all)
    }
    async fn log(&self, conversation: &str, after: i64) -> Answer<SealedLog> {
        let hub = self.hub()?;
        let room = &hub.rooms[conversation];
        let lines = room.lines.iter().map(|(_, l)| l);
        Ok(SealedLog {
            lines: lines.filter(|l| l.position > after).cloned().collect(),
            state: room.state.clone(),
        })
    }
    async fn append(&self, conversation: &str, what: SealedAppend) -> Answer<i64> {
        let mut hub = self.hub()?;
        if hub.blocked {
            return refused(403, "BLOCKED");
        }
        let hub_clock = hub.clock;
        let room = hub.rooms.entry(conversation.into()).or_default();
        let name = format!("{}/{}", self.device, what.id);
        if let Some((_, line)) = room.lines.iter().find(|(n, _)| *n == name) {
            return Ok(line.position);
        }
        let position = room.lines.len() as i64 + 1;
        let at = hub_clock + position;
        let begins = what.change.is_some() && what.epoch == 0;
        let anew = match (&room.state, &what.change) {
            (None, _) => begins,
            (Some(state), Some(change)) => {
                begins
                    && state.group != what.group
                    && change.replaces.as_ref() == Some(&state.group)
            }
            _ => false,
        };
        let fits = |s: &SealedState| s.group == what.group && s.epoch == what.epoch;
        if !anew && !room.state.as_ref().is_some_and(fits) {
            return refused(409, "STALE");
        }
        if anew {
            room.invitations.clear();
        }
        room.state = Some(SealedState {
            group: what.group,
            epoch: what.epoch + u64::from(what.change.is_some()),
            head: position,
            since: match &room.state {
                Some(state) if !anew => state.since,
                _ => position,
            },
        });
        for device in what.change.iter().flat_map(|c| &c.devices) {
            let invitation = SealedInvitation {
                conversation_id: conversation.into(),
                position,
                at,
                bytes: what.change.as_ref().unwrap().welcome.clone().unwrap(),
            };
            room.invitations.insert(device.clone(), invitation);
        }
        let line = SealedLine {
            position,
            at,
            bytes: what.bytes,
        };
        room.lines.push((name, line));
        Ok(position)
    }
    async fn drop_file(&self, _: &str, file: &str) -> Answer<()> {
        self.hub()?.files.remove(file);
        Ok(())
    }
}


fn dm() -> ConvKey {
    ConvKey::Dm(DM.into())
}

/// One phone: its courier and what it says.
struct Phone {
    courier: Courier<Wire>,
    events: UnboundedReceiver<Event>,
    _dir: TempDir,
}

impl Phone {
    async fn new(hub: &Arc<Mutex<Hub>>, user: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let key = Arc::new(LocalKey::generate());
        let device = Device::open(&dir.path().join("s.sqlite"), key, user).unwrap();
        let wire = Wire { hub: hub.clone(), user: user.into(), device: device.id().device.clone() };
        let (out, events) = unbounded_channel();
        let mut courier = Courier::new(device, wire, out, Locale::En, Vault::default());
        assert!(courier.register().await);
        let names = [("ada", "Ada"), ("bora", "Bora")].map(|(id, name)| (id.to_string(), name.to_string()));
        let rooms = vec![(dm(), false)];
        courier.take(Input::Cmd(Cmd::Rooms { rooms, names: names.into_iter().collect() })).await;
        Self { courier, events, _dir: dir }
    }

    async fn cmd(&mut self, cmd: Cmd) {
        self.courier.take(Input::Cmd(cmd)).await;
    }

    async fn heard(&mut self) {
        self.courier.take(Input::Log { conversation: DM.into() }).await;
    }

    fn said(&mut self) -> Vec<Event> {
        std::iter::from_fn(|| self.events.try_recv().ok()).collect()
    }
}

fn view_of(events: &[Event]) -> Option<View> {
    events.iter().rev().find_map(|e| match e {
        Event::State { view, .. } => Some(view.clone()),
        _ => None,
    })
}

fn live_texts(events: &[Event]) -> Vec<String> {
    events
        .iter()
        .filter_map(|e| match e {
            Event::Live(live) => match live.as_ref() {
                MessagingEvent::Dm(m) => Some(m.content.clone()),
                _ => None,
            },
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn two_phones_talk_encrypted_and_the_server_never_reads_a_word() {
    let hub = Arc::new(Mutex::new(Hub::default()));
    let mut ada = Phone::new(&hub, "ada").await;
    let mut bora = Phone::new(&hub, "bora").await;

    // Not encrypted yet: what is written goes the usual way.
    ada.cmd(Cmd::Send { key: dm(), text: "plain hello".into(), nonce: "n0".into() }).await;
    assert!(ada.said().iter().any(|e| matches!(e, Event::Plain { nonce, .. } if nonce == "n0")));

    ada.cmd(Cmd::Begin(dm())).await;
    let view = view_of(&ada.said()).expect("a view");
    assert_eq!(view.standing, Standing::Active);
    ada.cmd(Cmd::Send { key: dm(), text: "the secret is pistachio".into(), nonce: "n1".into() }).await;
    assert!(!hub.lock().unwrap().says("pistachio"));

    bora.heard().await;
    let heard = bora.said();
    assert_eq!(live_texts(&heard), ["the secret is pistachio"]);
    let view = view_of(&heard).expect("a view");
    assert_eq!(view.standing, Standing::Active);
    let ada_seen = &view.people[0];
    assert_eq!((ada_seen.user.as_str(), ada_seen.trust), ("ada", Trust::Unverified));

    // Both see the same code; the one compared becomes verified.
    ada.heard().await;
    let code = view_of(&ada.said()).unwrap().people[0].code.clone();
    assert_eq!(code, ada_seen.code);
    bora.cmd(Cmd::Verify { key: dm(), user: "ada".into(), code: code.clone() }).await;
    assert_eq!(view_of(&bora.said()).unwrap().people[0].trust, Trust::Verified);

    // An answer, an edit and a deletion arrive as such.
    bora.cmd(Cmd::Send { key: dm(), text: "got it".into(), nonce: "b1".into() }).await;
    ada.heard().await;
    assert_eq!(live_texts(&ada.said()), ["got it"]);
    bora.cmd(Cmd::Open(dm())).await;
    let page = bora.said();
    let rows: Vec<_> = page
        .iter()
        .filter_map(|e| match e {
            Event::Page { lines, .. } => Some(lines.clone()),
            _ => None,
        })
        .flatten()
        .filter_map(|l| match l {
            Line::Put(m) => Some(*m),
            Line::Gone(_) => None,
        })
        .collect();
    let mine = rows.iter().find(|m| m.content == "got it").expect("own row");
    let row = RowId::parse(&dm(), &mine.id).expect("a sealed row");
    assert!(is_sealed_row(&mine.id));
    bora.cmd(Cmd::Edit { row: row.clone(), text: "got it, thanks".into() }).await;
    ada.heard().await;
    let edited = ada.said();
    assert!(edited.iter().any(|e| matches!(e, Event::Lines { lines, .. }
        if lines.iter().any(|l| matches!(l, Line::Put(m) if m.content == "got it, thanks")))));
    bora.cmd(Cmd::Delete { row }).await;
    ada.heard().await;
    assert!(ada.said().iter().any(|e| matches!(e, Event::Lines { lines, .. }
        if lines.iter().any(|l| matches!(l, Line::Gone(_))))));
    assert!(!hub.lock().unwrap().says("thanks"));
}

#[tokio::test]
async fn nothing_is_begun_alone_and_a_refusal_fails_what_waits() {
    let hub = Arc::new(Mutex::new(Hub::default()));
    let mut ada = Phone::new(&hub, "ada").await;
    // Bora has no device that could take part.
    ada.cmd(Cmd::Begin(dm())).await;
    assert!(ada.said().iter().any(|e| matches!(e, Event::Trouble(Trouble::NobodyReady))));
    let mut bora = Phone::new(&hub, "bora").await;
    ada.cmd(Cmd::Begin(dm())).await;
    ada.said();
    hub.lock().unwrap().blocked = true;
    ada.cmd(Cmd::Send { key: dm(), text: "blocked words".into(), nonce: "n2".into() }).await;
    let failed = ada.said();
    assert!(failed.iter().any(|e| matches!(e, Event::SendFailed { nonce, error, .. }
        if nonce == "n2" && error == &say(Locale::En, Word::Blocked, &[]))));
    hub.lock().unwrap().blocked = false;
    bora.heard().await;
    assert!(live_texts(&bora.said()).is_empty());
}

#[test]
fn words_come_in_every_language_with_names_filled_in() {
    let tr = say(Locale::Tr, Word::DeviceAdded, &[("name", "Ada")]);
    assert!(tr.contains("Ada") && !tr.contains("{name}"));
    assert_ne!(say(Locale::De, Word::Unreadable, &[]), say(Locale::En, Word::Unreadable, &[]));
}
