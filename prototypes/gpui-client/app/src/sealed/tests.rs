//! Two and three people with real devices and real screens, over a server that keeps what it is
//! given in order and knows what `server/routes/e2ee.ts` knows.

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

use super::courier::{Courier, Post};
use super::files::Vault;
use super::*;
use crate::messaging::{ConvSummary, UploadSource};
use crate::notes;
use crate::state::{NetEvent, Panel};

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
    async fn keep_file(&self, _: &str, sealed: Vec<u8>) -> Answer<String> {
        let mut hub = self.hub()?;
        if hub.blocked {
            return refused(413, "QUOTA");
        }
        let id = format!("{:032x}", hub.files.len() + 1);
        hub.files.insert(id.clone(), sealed);
        Ok(id)
    }
    async fn drop_file(&self, _: &str, file: &str) -> Answer<()> {
        self.hub()?.files.remove(file);
        Ok(())
    }
}

/// A person at a computer: the screen and the courier of one device.
struct Peer {
    state: AppState,
    courier: Courier<Wire>,
    events: UnboundedReceiver<NetEvent>,
    /// What went to the server the usual way.
    readable: Vec<messaging::Cmd>,
    device: String,
    vault: Vault,
    dir: TempDir,
}

impl Peer {
    async fn new(hub: &Arc<Mutex<Hub>>, user: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let key = Arc::new(LocalKey::generate());
        let device = Device::open(&dir.path().join("s.sqlite"), key, user).unwrap();
        let id = device.id().device.clone();
        let code = device.device_code();
        let wire = Wire {
            hub: hub.clone(),
            user: user.into(),
            device: id.clone(),
        };
        let (out, events) = unbounded_channel();
        let vault = Vault::default();
        let mut courier = Courier::new(device, wire, out, dir.path().into(), vault.clone());
        assert!(courier.register().await);
        let mut state = AppState::default();
        let me = json!({ "id": user, "username": user, "displayName": user });
        state.me = Some(serde_json::from_value(me).unwrap());
        state.inbox.convs = vec![ConvSummary {
            key: ConvKey::Dm(DM.into()),
            title: "x".into(),
            face: Default::default(),
            peer_id: Some(if user == "ada" { "bora" } else { "ada" }.into()),
            unread: 0,
            last_at: 1.0,
            encrypted: false,
        }];
        for name in ["ada", "bora"] {
            state.inbox.names.insert(name.into(), name.to_uppercase());
        }
        let mut peer = Self {
            state,
            courier,
            events,
            readable: vec![],
            device: id,
            vault,
            dir,
        };
        let commands = peer.state.apply(NetEvent::Sealed(Event::On { code }));
        peer.go(commands).await;
        let commands = peer.state.select_conversation(&dm());
        peer.go(commands).await;
        peer.readable.clear();
        peer
    }

    /// Carry commands and events until nothing is left.
    async fn go(&mut self, commands: Vec<Command>) {
        let mut commands = VecDeque::from(commands);
        loop {
            while let Some(command) = commands.pop_front() {
                match command {
                    Command::Sealed(cmd) => self.courier.take(Input::Cmd(cmd)).await,
                    Command::Messaging(cmd) => self.readable.push(cmd),
                    _ => {}
                }
            }
            let Ok(event) = self.events.try_recv() else {
                return;
            };
            commands.extend(self.state.apply(event));
        }
    }

    async fn hears(&mut self) {
        let conversation = DM.to_string();
        self.courier.take(Input::Log { conversation }).await;
        self.go(vec![]).await;
    }

    async fn online(&mut self) {
        self.courier.take(Input::Online).await;
        self.go(vec![]).await;
    }

    async fn says(&mut self, text: &str) {
        let commands = self.state.submit_messaging(text, 5.0).unwrap();
        self.go(commands).await;
    }

    async fn attaches(&mut self, name: &str, bytes: &[u8]) {
        let commands = self.state.attach_file(name, bytes.to_vec(), 5.0);
        self.carries(commands).await;
    }

    async fn carries(&mut self, commands: Vec<Command>) {
        self.go(commands).await;
        self.courier.finish_files().await;
        self.go(vec![]).await;
    }

    /// The file of the newest message, opened with what came inside it.
    fn opens(&self, hub: &Arc<Mutex<Hub>>) -> Option<Vec<u8>> {
        let log = &self.state.inbox.logs[&dm()];
        let meta = &log.meta[&self.last().id];
        let (.., key) = self.vault.find(&meta.attachment.as_ref()?.url)?;
        key.open(hub.lock().unwrap().files.get(&key.id)?).ok()
    }

    async fn begins(&mut self) {
        let commands = self.state.begin_sealing();
        self.go(commands).await;
    }

    fn view(&self) -> &View {
        self.state.sealed_view().unwrap().1.unwrap()
    }

    fn rows(&self) -> Vec<&str> {
        let log = &self.state.inbox.logs[&dm()];
        let said = |r: &&Row| log.meta.get(&r.id).is_none_or(|m| m.kind == "normal");
        let rows = log.rows.iter().filter(said);
        rows.map(|r| r.content.as_str()).collect()
    }

    /// How many lines somebody said, words and files.
    fn said(&self) -> usize {
        let log = &self.state.inbox.logs[&dm()];
        let note = |r: &&Row| log.meta.get(&r.id).is_none_or(|m| m.kind != NOTE);
        log.rows.iter().filter(note).count()
    }

    fn last(&self) -> &Row {
        self.state.inbox.logs[&dm()].rows.last().unwrap()
    }

    fn sent_readable(&self) -> bool {
        let mut all = self.readable.iter();
        all.any(|c| matches!(c, messaging::Cmd::SendConv { .. }))
    }

    fn notice(&self) -> Option<&str> {
        self.state.inbox.notice.as_deref()
    }
}

fn hub() -> Arc<Mutex<Hub>> {
    let clock = crate::ui::now_ms() as i64;
    Arc::new(Mutex::new(Hub {
        clock,
        ..Hub::default()
    }))
}

fn dm() -> ConvKey {
    ConvKey::Dm(DM.into())
}

async fn two() -> (Arc<Mutex<Hub>>, Peer, Peer) {
    let hub = hub();
    let (a, b) = (Peer::new(&hub, "ada").await, Peer::new(&hub, "bora").await);
    (hub, a, b)
}

async fn encrypted() -> (Arc<Mutex<Hub>>, Peer, Peer) {
    let (hub, mut a, mut b) = two().await;
    a.begins().await;
    b.hears().await;
    assert_eq!(a.view().standing, Standing::Active);
    assert_eq!(b.view().standing, Standing::Active);
    (hub, a, b)
}

#[tokio::test]
async fn an_encrypted_conversation_is_read_by_both_and_by_no_server() {
    let (hub, mut a, mut b) = encrypted().await;
    a.says("the-first-secret").await;
    assert!(matches!(a.last().delivery, Delivery::Sent));
    b.hears().await;
    assert_eq!(b.rows(), ["the-first-secret"]);
    b.says("an-answer").await;
    a.hears().await;
    assert_eq!(a.rows(), ["the-first-secret", "an-answer"]);
    let hub = hub.lock().unwrap();
    assert!(!hub.says("secret") && !hub.says("answer"));
    // The beginning, new keys of the one who joined, and the two messages.
    assert_eq!(hub.room().lines.len(), 4);
    assert!(!a.sent_readable() && !b.sent_readable());
}

#[tokio::test]
async fn one_s_own_message_is_edited_and_deleted_for_both() {
    let (_hub, mut a, mut b) = encrypted().await;
    a.says("draft").await;
    b.hears().await;
    let (own, theirs) = (a.last().id.clone(), b.last().id.clone());
    assert!(!b.state.can_alter_sealed(&theirs));
    assert_eq!(b.state.begin_edit(&theirs), None);
    assert!(b.state.delete_row(&theirs, 9.0).is_empty());
    assert_eq!(a.state.begin_edit(&own).as_deref(), Some("draft"));
    a.says("final").await;
    b.hears().await;
    assert_eq!((a.rows(), b.rows()), (vec!["final"], vec!["final"]));
    let commands = a.state.delete_row(&own, 9.0);
    a.go(commands).await;
    b.hears().await;
    assert!(a.rows().is_empty() && b.rows().is_empty());
    let altered = |c: &messaging::Cmd| {
        use messaging::Cmd::{Delete, Edit, SendConv};
        matches!(c, Delete { .. } | Edit { .. } | SendConv { .. })
    };
    assert!(!a.readable.iter().chain(&b.readable).any(altered));
}

#[tokio::test]
async fn a_file_is_opened_by_the_other_and_not_by_the_server() {
    let (hub, mut a, mut b) = encrypted().await;
    a.attaches("tax-return.pdf", b"%PDF the-secret-sum").await;
    assert!(matches!(a.last().delivery, Delivery::Sent));
    assert_eq!(a.said(), 1);
    b.hears().await;
    for peer in [&a, &b] {
        assert_eq!(peer.opens(&hub).unwrap(), b"%PDF the-secret-sum");
        let log = &peer.state.inbox.logs[&dm()];
        let meta = &log.meta[&peer.last().id];
        let file = meta.attachment.as_ref().unwrap();
        assert_eq!((&*file.file_name, &*meta.kind), ("tax-return.pdf", "file"));
    }
    {
        let hub = hub.lock().unwrap();
        let file = hub.files.values().next().unwrap();
        let has = |words: &[u8]| file.windows(words.len()).any(|w| w == words);
        assert!(!has(b"secret") && !has(b"tax") && !hub.says("tax"));
    }
    // Nothing of it can be reworded; it can be taken back, and then it is nowhere.
    let (own, theirs) = (a.last().id.clone(), b.last().id.clone());
    assert_eq!(a.state.begin_edit(&own), None);
    assert!(a.state.can_delete_sealed(&own) && !b.state.can_delete_sealed(&theirs));
    let commands = a.state.delete_row(&own, 9.0);
    a.go(commands).await;
    b.hears().await;
    assert_eq!((a.said(), b.said()), (0, 0));
    assert!(hub.lock().unwrap().files.is_empty());
}

#[tokio::test]
async fn a_file_that_did_not_get_there_is_sent_again_as_a_file() {
    let (hub, mut a, mut b) = encrypted().await;
    hub.lock().unwrap().offline = true;
    a.attaches("notes.txt", b"words").await;
    let Delivery::Failed { ack_id, .. } = a.last().delivery.clone() else {
        panic!()
    };
    hub.lock().unwrap().offline = false;
    // Other things are said meanwhile.
    a.says("before").await;
    let commands = a.state.retry_messaging(&ack_id);
    a.carries(commands).await;
    b.hears().await;
    assert_eq!(b.opens(&hub).unwrap(), b"words");
    assert_eq!((a.said(), b.said()), (2, 2));
    hub.lock().unwrap().blocked = true;
    a.attaches("more.txt", b"words").await;
    let Delivery::Failed { error, .. } = &a.last().delivery else {
        panic!()
    };
    assert_eq!(error, i18n::t(Msg::SealedFilesFull));
}

#[tokio::test]
async fn a_picture_goes_without_the_place_it_was_taken_at() {
    let (hub, mut a, _b) = encrypted().await;
    let mut png = std::io::Cursor::new(vec![]);
    let picture = image::DynamicImage::new_rgb8(2, 2);
    picture.write_to(&mut png, image::ImageFormat::Png).unwrap();
    let clean = png.into_inner();
    let end = clean.len() - 12;
    let place = [&[0, 0, 0, 9][..], b"tEXtHere\0home", &[0; 4]].concat();
    let told = [&clean[..end], &place, &clean[end..]].concat();
    a.attaches("me.png", &told).await;
    assert_eq!(a.opens(&hub).unwrap(), clean);
    // One that cannot be looked through stays here.
    a.attaches("me.png", &told[..end]).await;
    let Delivery::Failed { error, .. } = &a.last().delivery else {
        panic!()
    };
    assert_eq!(error, i18n::t(Msg::SealedPictureBad));
    assert_eq!(hub.lock().unwrap().files.len(), 1);
}

#[tokio::test]
async fn a_recording_is_sealed_with_its_length_and_shape() {
    let (hub, mut a, mut b) = encrypted().await;
    a.state.conn = Some(crate::state::ConnState::Online);
    let (to, _) = a.state.voice_message_to().unwrap();
    assert_eq!(to, notes::To::Sealed(dm()));
    let voice = bridge_net::VoiceInfo {
        seconds: 7,
        bars: vec![1, 200, 3],
    };
    let file = files::Attached {
        name: "voice.ogg".into(),
        mime: "audio/ogg".into(),
        source: UploadSource::Bytes(b"OggS sound".to_vec()),
        voice: Some(voice.clone()),
    };
    let ready = notes::Event::Ready { to: dm(), file };
    let commands = a.state.apply(NetEvent::Note(ready));
    a.carries(commands).await;
    b.hears().await;
    let log = &b.state.inbox.logs[&dm()];
    let meta = &log.meta[&b.last().id];
    assert_eq!(meta.kind, "voice_message");
    let heard = meta.voice.as_ref().unwrap();
    assert_eq!((heard.seconds, &heard.bars), (7, &voice.bars));
    assert_eq!(b.opens(&hub).unwrap(), b"OggS sound");
}

#[tokio::test]
async fn files_wait_for_encryption_and_have_a_largest_size() {
    let (hub, mut a, _b) = two().await;
    assert!(a.state.attach_file("x.txt", vec![1], 5.0).is_empty());
    assert_eq!(a.notice(), Some(i18n::t(Msg::FilesOnlyInChannels)));
    a.begins().await;
    let large = vec![1; files::LARGEST as usize + 1];
    assert!(a.state.attach_file("x.txt", large, 5.0).is_empty());
    assert_eq!(a.notice(), Some(&*files::too_large()));
    assert!(hub.lock().unwrap().files.is_empty());
}

#[tokio::test]
async fn a_server_with_a_wrong_clock_does_not_make_keys_change_without_end() {
    let hub = Arc::new(Mutex::new(Hub::default()));
    let mut a = Peer::new(&hub, "ada").await;
    let mut b = Peer::new(&hub, "bora").await;
    a.begins().await;
    for text in ["one", "two", "three"] {
        b.hears().await;
        a.says(text).await;
    }
    b.hears().await;
    assert_eq!(b.rows(), ["one", "two", "three"]);
    // The beginning, three messages, and at most one change more of each.
    assert!(hub.lock().unwrap().room().lines.len() <= 6);
}

#[tokio::test]
async fn what_is_written_offline_goes_out_once_and_never_readable() {
    let (hub, mut a, mut b) = encrypted().await;
    hub.lock().unwrap().offline = true;
    a.says("later").await;
    assert!(matches!(a.last().delivery, Delivery::Sending { .. }));
    hub.lock().unwrap().offline = false;
    a.online().await;
    a.online().await;
    assert!(matches!(a.last().delivery, Delivery::Sent));
    b.hears().await;
    assert_eq!((a.rows(), b.rows()), (vec!["later"], vec!["later"]));
    assert!(!a.sent_readable());
}

#[tokio::test]
async fn a_readable_message_goes_the_usual_way_only_when_the_server_said_so() {
    let (hub, mut a, _b) = two().await;
    a.says("open").await;
    assert!(a.sent_readable());
    a.readable.clear();
    hub.lock().unwrap().offline = true;
    a.says("unsure").await;
    assert!(!a.sent_readable());
    assert!(matches!(a.last().delivery, Delivery::Failed { .. }));
}

#[tokio::test]
async fn without_keys_nothing_is_sent_readable_into_what_is_encrypted() {
    let (_hub, mut a, _b) = two().await;
    a.state.sealed.code = None;
    a.state.apply(NetEvent::Sealed(Event::Off(Off::NoKeys)));
    a.state.inbox.convs[0].encrypted = true;
    a.says("no").await;
    assert!(!a.sent_readable());
    assert!(matches!(a.last().delivery, Delivery::Failed { .. }));
    let words = a.state.sealed_words().unwrap().0;
    assert_eq!(words, Msg::SealedNoKeys);
}

#[tokio::test]
async fn of_two_who_begin_at_once_one_joins_the_other() {
    let (hub, mut a, mut b) = two().await;
    a.begins().await;
    hub.lock().unwrap().old_answers = 1;
    b.begins().await;
    assert_eq!(b.view().standing, Standing::Active);
    b.says("same room").await;
    a.hears().await;
    assert_eq!(a.rows(), ["same room"]);
}

#[tokio::test]
async fn nothing_begins_while_nobody_else_could_read_it() {
    let hub = hub();
    let mut a = Peer::new(&hub, "ada").await;
    a.begins().await;
    assert_eq!(a.notice(), Some(i18n::t(Msg::SealedNobodyReady)));
    assert!(hub.lock().unwrap().rooms.is_empty());
    assert!(!a.state.is_sealed(&dm()));
}

#[tokio::test]
async fn an_open_panel_asks_about_the_conversation_that_is_opened() {
    let hub = hub();
    let mut a = Peer::new(&hub, "ada").await;
    a.state.inbox.selected = None;
    a.state.select_conversation(&dm());
    assert!(a.state.sealed_view().unwrap().1.is_none());
    a.state.inbox.selected = None;
    a.state.toggle_panel(Panel::Sealed);
    let commands = a.state.select_conversation(&dm());
    a.go(commands).await;
    assert!(!a.view().ready, "the other has no device");
}

#[tokio::test]
async fn a_new_device_of_one_s_own_waits_for_the_code() {
    let (hub, mut a, mut b) = encrypted().await;
    a.says("before").await;
    let mut second = Peer::new(&hub, "ada").await;
    second.state.inbox.convs[0].encrypted = true;
    let commands = second.state.refresh_sealed();
    second.go(commands).await;
    assert_eq!(second.view().standing, Standing::Outside);
    // It does not come in by itself, and not with a wrong code.
    a.hears().await;
    let commands = a.state.admit_device(&"123456 ".repeat(5));
    a.go(commands).await;
    assert_eq!(a.notice(), Some(i18n::t(Msg::SealedNoSuchDevice)));
    second.hears().await;
    assert_eq!(second.view().standing, Standing::Outside);
    let code = second.state.sealed.code.clone().unwrap();
    let commands = a.state.admit_device(&code);
    a.go(commands).await;
    assert_eq!(a.notice(), Some(i18n::t(Msg::SealedAdmitted)));
    second.hears().await;
    b.hears().await;
    b.says("after").await;
    second.hears().await;
    assert_eq!(second.rows(), ["after"]);
    assert_eq!(second.view().standing, Standing::Active);
}

#[tokio::test]
async fn after_other_keys_came_nothing_is_sent_before_the_person_decides() {
    let (hub, mut a, b) = encrypted().await;
    let verified = a.view().people[0].clone();
    let commands = a.state.trust_person(&verified, true);
    a.go(commands).await;
    assert_eq!(a.view().people[0].trust, Trust::Verified);
    hub.lock().unwrap().sign_out(&b.device);
    let mut b = Peer::new(&hub, "bora").await;
    a.hears().await;
    assert_eq!(a.view().people[0].trust, Trust::Changed);
    a.says("not yet").await;
    assert!(matches!(a.last().delivery, Delivery::Failed { .. }));
    b.hears().await;
    assert!(b.rows().is_empty());
    // The old code does not stand for the new keys.
    let commands = a.state.trust_person(&verified, true);
    a.go(commands).await;
    assert_eq!(a.notice(), Some(i18n::t(Msg::SealedCodeChanged)));
    let now = a.view().people[0].clone();
    assert_eq!(now.code, b.view().people[0].code);
    let commands = a.state.trust_person(&now, true);
    a.go(commands).await;
    a.says("now").await;
    b.hears().await;
    assert_eq!(b.rows(), ["now"]);
}

#[tokio::test]
async fn who_begins_again_is_followed_only_on_purpose() {
    let (_hub, mut a, mut b) = encrypted().await;
    a.says("old").await;
    b.hears().await;
    let commands = a.state.restart_sealing();
    a.go(commands).await;
    assert_eq!(a.view().standing, Standing::Active);
    b.hears().await;
    assert_eq!(b.view().standing, Standing::Replaced);
    b.says("into the old one").await;
    a.hears().await;
    assert_eq!(a.rows(), ["old"]);
    let commands = b.state.rejoin_sealed();
    b.go(commands).await;
    assert_eq!(b.view().standing, Standing::Active);
    a.says("new").await;
    b.hears().await;
    // What was read before is still there.
    assert!(b.rows().contains(&"old") && b.rows().contains(&"new"));
}

#[tokio::test]
async fn a_refusal_of_the_server_fails_the_message() {
    let (hub, mut a, _b) = encrypted().await;
    let before = hub.lock().unwrap().room().lines.len();
    hub.lock().unwrap().blocked = true;
    a.says("blocked").await;
    let Delivery::Failed { error, .. } = &a.last().delivery else {
        panic!("{:?}", a.last());
    };
    assert_eq!(error, i18n::t(Msg::SealedBlocked));
    hub.lock().unwrap().blocked = false;
    a.online().await;
    assert_eq!(hub.lock().unwrap().room().lines.len(), before);
}

#[tokio::test]
async fn a_backup_opens_with_its_key_alone() {
    let (hub, mut a, mut b) = encrypted().await;
    b.says("kept-words").await;
    a.hears().await;
    let commands = a.state.back_up_sealed();
    a.go(commands).await;
    let (path, key) = a.state.sealed.backup.clone().unwrap();
    assert!(path.starts_with(a.dir.path().to_str().unwrap()));
    let bytes = Arc::new(std::fs::read(path).unwrap());
    let words = b"kept-words";
    assert!(!bytes.windows(words.len()).any(|w| w == words));
    let mut new = Peer::new(&hub, "ada").await;
    let commands = new.state.restore_sealed(bytes.clone(), "not the key");
    new.go(commands).await;
    assert_eq!(new.notice(), Some(i18n::t(Msg::SealedBadBackup)));
    let commands = new.state.restore_sealed(bytes, key.expose());
    new.go(commands).await;
    assert_eq!(new.rows(), ["kept-words"]);
}

#[tokio::test]
async fn a_message_said_encrypted_gives_the_server_nothing_to_react_to() {
    let (_hub, mut a, mut b) = encrypted().await;
    a.says("one").await;
    b.hears().await;
    let row = b.last().id.clone();
    assert!(is_sealed_row(&row));
    assert!(b.state.toggle_reaction(&row, "👍", 9.0).is_empty());
    assert_eq!(b.state.inbox.convs[0].unread, 0);
}
