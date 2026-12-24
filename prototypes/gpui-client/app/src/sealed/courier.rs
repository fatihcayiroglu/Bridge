//! Carries encrypted conversations between this device's store (`bridge-e2ee`) and the server.
//! One courier has the device to itself and does one thing after another, so that the ratchets
//! never move twice from the same state.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bridge_core::store::KeyProvider;
use bridge_e2ee::files::{FileKey, open_backup, seal_backup};
use bridge_e2ee::{
    Change, Conversation, Device, DeviceId, Entry, EntryState, Error, Invitation, Outgoing,
    Payload, valid_id,
};
use bridge_net::{
    Api, ApiError, Message, MessagingEvent, Sealed, SealedAppend, SealedChange, SealedConversation,
    SealedInvitation, SealedLog, VoiceInfo, refusal,
};
use serde_json::json;
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use tokio::task::JoinSet;

use super::files::{Attached, Vault, carry};
use super::{Cmd, Event, Input, Line, Off, OwnDevice, Person, RowId, Standing, Trouble, View};
use crate::i18n::{self, Msg};
use crate::messaging::{self, ConvKey};
use crate::state::NetEvent;

/// The server keeps this many key packages at most; below half of it new ones are made.
const PACKAGES: usize = 50;
const PAGE: usize = 50;
/// How often what could not be sent is tried again.
const AGAIN: Duration = Duration::from_secs(30);

/// The server says when a line came, and may say it wrong: keys are not replaced more often than
/// this however old they seem.
const REFRESH_PAUSE: Duration = Duration::from_secs(3600);

/// Where this computer keeps the conversations, and with whose keys.
#[derive(Clone)]
pub struct Home {
    pub dir: PathBuf,
    pub keys: Arc<dyn KeyProvider>,
}

impl Home {
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    pub fn on_this_computer(dir: PathBuf) -> Self {
        let keys = Arc::new(bridge_core::keystore::os::os_key_provider());
        Self { dir, keys }
    }

    fn open(&self, user: &str) -> Result<Device, Off> {
        // The name of the file is made of it.
        if !valid_id(user) {
            return Err(Off::Broken);
        }
        // Without a key that stays, every start would be another device to everybody else.
        if !self.keys.durable() {
            return Err(Off::NoKeys);
        }
        let key = self.keys.get_or_create(user).map_err(|_| Off::NoKeys)?;
        std::fs::create_dir_all(&self.dir).map_err(|_| Off::Broken)?;
        let path = self.dir.join(format!("sealed-{user}.sqlite"));
        Device::open(&path, key, user).map_err(|why| {
            // Its words name a rule or an operation, never what was said.
            eprintln!("{why}");
            Off::Broken
        })
    }
}

type Answer<T> = Result<T, ApiError>;

/// What the courier asks of the server.
pub trait Post: Send + Sync + 'static {
    fn register(
        &self,
        packages: Vec<Sealed>,
        last: Option<Sealed>,
    ) -> impl Future<Output = Answer<usize>> + Send;
    fn invitations(&self) -> impl Future<Output = Answer<Vec<SealedInvitation>>> + Send;
    fn invitation_done(&self, conversation: &str) -> impl Future<Output = Answer<()>> + Send;
    fn conversation(
        &self,
        conversation: &str,
    ) -> impl Future<Output = Answer<SealedConversation>> + Send;
    fn packages(
        &self,
        conversation: &str,
        of: Vec<String>,
    ) -> impl Future<Output = Answer<Vec<(String, Sealed)>>> + Send;
    fn log(&self, conversation: &str, after: i64)
    -> impl Future<Output = Answer<SealedLog>> + Send;
    fn append(
        &self,
        conversation: &str,
        what: SealedAppend,
    ) -> impl Future<Output = Answer<i64>> + Send;
    fn keep_file(
        &self,
        conversation: &str,
        sealed: Vec<u8>,
    ) -> impl Future<Output = Answer<String>> + Send;
    fn drop_file(&self, conversation: &str, file: &str) -> impl Future<Output = Answer<()>> + Send;
}

pub struct ServerPost {
    pub api: Api,
    pub token: String,
    pub device: String,
}

impl Post for ServerPost {
    async fn register(&self, packages: Vec<Sealed>, last: Option<Sealed>) -> Answer<usize> {
        self.api
            .sealed_register(&self.token, &self.device, &packages, last.as_ref())
            .await
    }
    async fn invitations(&self) -> Answer<Vec<SealedInvitation>> {
        self.api.sealed_invitations(&self.token, &self.device).await
    }
    async fn invitation_done(&self, conversation: &str) -> Answer<()> {
        self.api
            .sealed_invitation_done(&self.token, &self.device, conversation)
            .await
    }
    async fn conversation(&self, conversation: &str) -> Answer<SealedConversation> {
        self.api
            .sealed_conversation(&self.token, &self.device, conversation)
            .await
    }
    async fn packages(&self, conversation: &str, of: Vec<String>) -> Answer<Vec<(String, Sealed)>> {
        self.api
            .sealed_packages(&self.token, &self.device, conversation, &of)
            .await
    }
    async fn log(&self, conversation: &str, after: i64) -> Answer<SealedLog> {
        self.api
            .sealed_log(&self.token, &self.device, conversation, after)
            .await
    }
    async fn append(&self, conversation: &str, what: SealedAppend) -> Answer<i64> {
        self.api
            .sealed_append(&self.token, &self.device, conversation, &what)
            .await
    }
    async fn keep_file(&self, conversation: &str, sealed: Vec<u8>) -> Answer<String> {
        self.api
            .sealed_keep_file(&self.token, &self.device, conversation, sealed)
            .await
    }
    async fn drop_file(&self, conversation: &str, file: &str) -> Answer<()> {
        self.api
            .sealed_drop_file(&self.token, &self.device, conversation, file)
            .await
    }
}

/// Why a conversation could not be brought up to date.
#[derive(Debug)]
enum Halt {
    /// The server could not be asked; it is tried again.
    Net(ApiError),
    Device(Error),
}

impl From<ApiError> for Halt {
    fn from(why: ApiError) -> Self {
        Self::Net(why)
    }
}
impl From<Error> for Halt {
    fn from(why: Error) -> Self {
        Self::Device(why)
    }
}

/// Which lines are news to be announced, and which only fill the view.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Tone {
    News,
    Quiet,
}

pub(super) struct Courier<P> {
    device: Device,
    post: Arc<P>,
    out: UnboundedSender<NetEvent>,
    /// Where a backup is put.
    downloads: PathBuf,
    rooms: BTreeMap<String, ConvKey>,
    names: HashMap<String, String>,
    /// Brought up to date since the connection was made.
    fresh: HashSet<String>,
    /// Holds messages the server does not have.
    unsent: BTreeSet<String>,
    /// The row of the view a message stands in until it is delivered.
    nonces: HashMap<String, String>,
    /// Own devices whose code was compared here.
    admitted: HashMap<String, String>,
    /// Conversations the user chose to begin anew.
    anew: HashSet<String>,
    refreshed: HashMap<String, Instant>,
    vault: Vault,
    /// Files take their time; everything else goes on meanwhile.
    carrying: JoinSet<Carried>,
    /// The rows of those files.
    carried: HashSet<String>,
}

/// The conversation, the row, and what opens the file, or why it did not get there.
type Carried = (ConvKey, String, Result<FileKey, String>);

/// The two people a direct conversation is between, as its id says. The server does not choose them.
fn pair(key: &ConvKey) -> Option<Vec<&str>> {
    match key {
        ConvKey::Dm(id) => Some(id.split('_').collect()),
        ConvKey::Group(_) => None,
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

fn digits_of(code: &str) -> String {
    code.chars().filter(char::is_ascii_digit).collect()
}

impl<P: Post> Courier<P> {
    pub(super) fn new(
        device: Device,
        post: P,
        out: UnboundedSender<NetEvent>,
        downloads: PathBuf,
        vault: Vault,
    ) -> Self {
        vault.belongs_to(&device.id().device);
        Self {
            device,
            post: Arc::new(post),
            out,
            downloads,
            rooms: BTreeMap::new(),
            names: HashMap::new(),
            fresh: HashSet::new(),
            unsent: BTreeSet::new(),
            nonces: HashMap::new(),
            admitted: HashMap::new(),
            anew: HashSet::new(),
            refreshed: HashMap::new(),
            vault,
            carrying: JoinSet::new(),
            carried: HashSet::new(),
        }
    }

    fn tell(&self, event: Event) {
        let _ = self.out.send(NetEvent::Sealed(event));
    }

    fn me(&self) -> &str {
        &self.device.id().user
    }

    pub(super) async fn run(mut self, mut inputs: UnboundedReceiver<Input>) {
        self.tell(Event::On {
            code: self.device.device_code(),
        });
        let mut registered = self.register().await;
        let mut again = tokio::time::interval(AGAIN);
        again.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                input = inputs.recv() => match input {
                    Some(input) => {
                        if !registered {
                            registered = self.register().await;
                        }
                        self.take(input).await;
                    }
                    None => return,
                },
                Some(done) = self.carrying.join_next() => self.arrived(done).await,
                _ = again.tick() => {
                    if !registered {
                        registered = self.register().await;
                    }
                    for id in self.unsent.clone() {
                        if let Some(key) = self.rooms.get(&id).cloned() {
                            self.settle(&key, Tone::Quiet).await;
                        }
                    }
                }
            }
        }
    }

    /// Say that this device is here, and hand in key packages when few are left.
    pub(super) async fn register(&mut self) -> bool {
        let count = match self.post.register(vec![], None).await {
            Ok(count) => count,
            Err(why) => {
                eprintln!("encrypted conversations: not registered yet: {why}");
                return false;
            }
        };
        if count >= PACKAGES / 2 {
            return true;
        }
        let made = match self.device.key_packages(PACKAGES + 1) {
            Ok(made) => made,
            Err(why) => {
                eprintln!("{why}");
                return false;
            }
        };
        let mut made: Vec<Sealed> = made.into_iter().map(Sealed).collect();
        let last = made.pop();
        self.post.register(made, last).await.is_ok()
    }

    pub(super) async fn take(&mut self, input: Input) {
        match input {
            Input::Online => {
                self.fresh.clear();
                // Another start of this account may have had the device meanwhile.
                self.register().await;
                for key in self.known_rooms() {
                    self.settle(&key, Tone::News).await;
                }
            }
            Input::Log { conversation } => {
                if let Some(key) = self.rooms.get(&conversation).cloned() {
                    self.settle(&key, Tone::News).await;
                } else {
                    self.tell(Event::Unlisted);
                }
            }
            Input::Cmd(cmd) => self.obey(cmd).await,
        }
    }

    fn known_rooms(&self) -> Vec<ConvKey> {
        let here = |key: &&ConvKey| self.is_here(key.id());
        self.rooms.values().filter(here).cloned().collect()
    }

    /// Whether this device has the conversation, whatever the server says about it.
    fn is_here(&self, id: &str) -> bool {
        !matches!(self.device.conversation(id), Ok(None))
    }

    async fn obey(&mut self, cmd: Cmd) {
        match cmd {
            Cmd::Rooms { rooms, names } => {
                self.names = names;
                self.rooms = rooms
                    .iter()
                    .map(|(key, _)| (key.id().to_string(), key.clone()))
                    .collect();
                for (key, sealed) in rooms {
                    let id = key.id();
                    if (sealed || self.is_here(id)) && !self.fresh.contains(id) {
                        self.settle(&key, Tone::Quiet).await;
                    }
                }
            }
            Cmd::Open(key) => {
                self.rooms.insert(key.id().into(), key.clone());
                self.settle(&key, Tone::Quiet).await;
                self.page(&key, None);
            }
            Cmd::Older { key, before } => self.page(&key, Some(before)),
            Cmd::Begin(key) => self.begin(&key).await,
            Cmd::Restart(key) => self.restart(&key).await,
            Cmd::Rejoin(key) => {
                self.give_up(&key);
                self.settle(&key, Tone::Quiet).await;
            }
            Cmd::Send {
                key,
                to_user_id,
                text,
                nonce,
            } => self.send(key, to_user_id, text, nonce).await,
            Cmd::Attach { key, file, nonce } => self.attach(key, file, nonce).await,
            Cmd::Edit { row, text } => {
                let target = row.message;
                self.alter(row.key, Payload::Edit { target, text }).await;
            }
            Cmd::Delete { row } => {
                let file = self.file_of(&row);
                let target = row.message;
                self.alter(row.key.clone(), Payload::Delete { target })
                    .await;
                // Nobody can ask for it any more; at the latest it goes with time.
                if let Some(file) = file
                    && let Err(why) = self.post.drop_file(row.key.id(), &file.id).await
                {
                    eprintln!("a file of a deleted message stays until it is old: {why}");
                }
            }
            Cmd::Verify { key, user, code } => {
                let done = self.device.verify(key.id(), &user, &code);
                self.decided(&key, done).await;
            }
            Cmd::Accept { key, user, code } => {
                let done = self.device.accept(key.id(), &user, &code);
                self.decided(&key, done).await;
            }
            Cmd::Admit { code } => self.admit(&code).await,
            Cmd::Backup => self.back_up(),
            Cmd::Restore { bytes, key } => self.restore(&bytes, key.expose()).await,
        }
    }

    async fn decided(&mut self, key: &ConvKey, done: bridge_e2ee::Result<()>) {
        if done.is_err() {
            self.tell(Event::Trouble(Trouble::CodeChanged));
        }
        self.settle(key, Tone::Quiet).await;
    }

    // ── up to date ──────────────────────────────────────────────────────────

    /// Take in what the server has, bring the members in line, send what waits, and say how the
    /// conversation stands.
    pub(super) async fn settle(&mut self, key: &ConvKey, tone: Tone) {
        let id = key.id().to_string();
        match self.try_settle(key, tone).await {
            Ok((standing, info)) => {
                self.fresh.insert(id.clone());
                self.show(key, standing, &info);
            }
            Err(Halt::Net(why)) => {
                self.fresh.remove(&id);
                eprintln!("encrypted conversations: the server could not be asked: {why}");
                // What is known here stays known: nothing is sent readable meanwhile.
                if self.is_here(&id) {
                    self.tell(Event::Sealed(key.clone()));
                }
            }
            Err(Halt::Device(why)) => {
                eprintln!("{why}");
                self.tell(Event::Trouble(Trouble::Store));
                self.tell(Event::Sealed(key.clone()));
            }
        }
        let waits = self
            .device
            .waiting(&id)
            .is_ok_and(|waiting| !waiting.is_empty());
        if waits {
            self.unsent.insert(id);
        } else {
            self.unsent.remove(&id);
        }
    }

    async fn try_settle(
        &mut self,
        key: &ConvKey,
        tone: Tone,
    ) -> Result<(Standing, SealedConversation), Halt> {
        let id = key.id();
        for _ in 0..12 {
            let info = self.post.conversation(id).await?;
            if let Some(standing) = self.catch_up(key, &info, tone).await? {
                return Ok((standing, info));
            }
            self.plan_members(key, &info).await?;
            if !self.flush(key, &info).await? {
                return Ok((Standing::Active, info));
            }
        }
        Err(Halt::Net(ApiError::Timeout(
            "the conversation keeps changing".into(),
        )))
    }

    /// `None` once this device has all there is and may go on.
    async fn catch_up(
        &mut self,
        key: &ConvKey,
        info: &SealedConversation,
        tone: Tone,
    ) -> Result<Option<Standing>, Halt> {
        let id = key.id();
        let mut here = self.device.conversation(id)?;
        let Some(state) = &info.state else {
            return Ok(match here {
                None => Some(Standing::Plain),
                Some(room) if room.epoch == 0 => None,
                // It was encrypted, and the server knows nothing of it any more.
                Some(_) => Some(Standing::Stopped),
            });
        };
        // Begun here, but somebody else was first.
        if here
            .as_ref()
            .is_some_and(|r| r.epoch == 0 && r.group != state.group)
            && !self.anew.contains(id)
        {
            self.device.abandon(id)?;
            here = None;
        }
        let gone = here.as_ref().is_none_or(|r| r.left);
        if gone {
            if !self.join(key).await? {
                return Ok(Some(Standing::Outside));
            }
            here = self.device.conversation(id)?;
        }
        let Some(room) = here else {
            return Ok(Some(Standing::Outside));
        };
        if room.stopped.is_some() {
            return Ok(Some(Standing::Stopped));
        }
        if room.group != state.group {
            let begins = room.epoch == 0 && self.anew.contains(id);
            return Ok((!begins).then_some(Standing::Replaced));
        }
        if room.epoch == 0 {
            self.anew.remove(id);
            self.device.begin_after(id, state.since - 1)?;
        }
        self.read_log(key, tone).await
    }

    async fn read_log(&mut self, key: &ConvKey, tone: Tone) -> Result<Option<Standing>, Halt> {
        let id = key.id();
        loop {
            let after = self.device.conversation(id)?.map_or(0, |r| r.position);
            let log = match self.post.log(id, after).await {
                Err(why) if refusal(&why).as_deref() == Some("TOO_FAR_BEHIND") => {
                    return Ok(Some(Standing::Behind));
                }
                log => log?,
            };
            if log.lines.is_empty() {
                return Ok(None);
            }
            let mut new = vec![];
            let mut ended = None;
            for line in log.lines {
                match self
                    .device
                    .receive(id, line.position, line.at, &line.bytes.0)
                {
                    Ok(received) => new.extend(received.entries),
                    Err(Error::Refused(why)) => {
                        eprintln!("encrypted conversations: stopped: {why}");
                        ended = Some(Standing::Stopped);
                    }
                    Err(why) => {
                        self.emit(key, new, tone);
                        return Err(why.into());
                    }
                }
                let left = self.device.conversation(id)?.is_some_and(|r| r.left);
                if left {
                    ended = Some(Standing::Outside);
                }
                if ended.is_some() {
                    break;
                }
            }
            self.emit(key, new, tone);
            if ended.is_some() {
                return Ok(ended);
            }
        }
    }

    /// Take the invitation that waits for this device, if one does.
    async fn join(&mut self, key: &ConvKey) -> Result<bool, Halt> {
        let id = key.id();
        let mut all = self.post.invitations().await?.into_iter();
        let Some(invited) = all.find(|one| one.conversation_id == id) else {
            return Ok(false);
        };
        let people = pair(key);
        let joined = self.device.join(
            id,
            people.as_deref(),
            Invitation {
                position: invited.position,
                at: invited.at,
                bytes: &invited.bytes.0,
            },
        );
        match joined {
            Ok(received) => self.emit(key, received.entries, Tone::Quiet),
            // It is of no use: what it was made for is not here, or it breaks a rule.
            Err(why @ (Error::Refused(_) | Error::Mls(_))) => {
                eprintln!("{why}");
                self.post.invitation_done(id).await?;
                return Ok(false);
            }
            Err(why) => return Err(why.into()),
        }
        self.post.invitation_done(id).await?;
        self.register().await;
        Ok(true)
    }

    // ── members ─────────────────────────────────────────────────────────────

    /// The code of a device of one's own that is let in already: by a comparison here, or by
    /// being in another conversation of this device.
    fn vouched(&self, of: &DeviceId, but: &str) -> Option<String> {
        let others = self.rooms.keys().filter(|id| *id != but);
        self.admitted.get(&of.device).cloned().or_else(|| {
            others
                .filter_map(|id| self.device.code_inside(id, of).ok().flatten())
                .next()
        })
    }

    async fn plan_members(&mut self, key: &ConvKey, info: &SealedConversation) -> Result<(), Halt> {
        let id = key.id();
        let Some(room) = self.device.conversation(id)?.filter(|r| !r.planned) else {
            return Ok(());
        };
        let me = self.me().to_string();
        let present: BTreeSet<DeviceId> = info
            .devices
            .iter()
            .filter(|d| info.participants.contains(&d.user_id))
            .filter_map(|d| DeviceId::new(&d.user_id, d.id.clone()).ok())
            .collect();
        let inside = |user: &str| {
            let mut all = room.members.iter();
            all.any(|m| m.user == user && present.contains(m))
        };
        let mut wanted = vec![];
        for device in present.iter().filter(|d| !room.members.contains(d)) {
            let wants = if device.user == me {
                self.vouched(device, id).is_some()
            } else {
                // Who is in it lets their further devices in themselves.
                !inside(&device.user)
            };
            if wants {
                wanted.push(device.clone());
            }
        }
        let add = if wanted.is_empty() {
            vec![]
        } else {
            self.fetch_packages(id, &wanted).await?
        };
        let remains = |user: &str| inside(user) || add.iter().any(|(d, _)| d.user == user);
        let gone: Vec<DeviceId> = room
            .members
            .iter()
            .filter(|m| *m != self.device.id() && !present.contains(m))
            // Somebody who is signed out everywhere still reads this when they come back.
            .filter(|m| !info.participants.contains(&m.user) || remains(&m.user))
            .cloned()
            .collect();
        let rested = self.refreshed.get(id);
        let rested = rested.is_none_or(|at| at.elapsed() >= REFRESH_PAUSE);
        let refresh =
            rested && room.members.len() > 1 && self.device.wants_refresh(id, now_ms())?;
        if room.epoch == 0 || refresh || !add.is_empty() || !gone.is_empty() {
            self.device.plan(id, &add, &gone)?;
            // Every change replaces the keys of the device that makes it.
            self.refreshed.insert(id.into(), Instant::now());
        }
        Ok(())
    }

    async fn fetch_packages(
        &mut self,
        id: &str,
        wanted: &[DeviceId],
    ) -> Result<Vec<(DeviceId, Vec<u8>)>, Halt> {
        let names = wanted.iter().map(|d| d.device.clone()).collect();
        let packages = match self.post.packages(id, names).await {
            Ok(packages) => packages,
            // Gone since, or nothing may be sent there: it goes on without them.
            Err(why) if refusal(&why).is_some() => return Ok(vec![]),
            Err(why) => return Err(why.into()),
        };
        let mut add = vec![];
        for (name, package) in packages {
            let Some(of) = wanted.iter().find(|d| d.device == name) else {
                continue;
            };
            let Ok(code) = self.device.code_in(of, &package.0) else {
                continue;
            };
            if of.user == self.me() && self.vouched(of, id).is_none_or(|known| known != code) {
                self.admitted.remove(&of.device);
                self.tell(Event::Trouble(Trouble::CodeChanged));
                continue;
            }
            add.push((of.clone(), package.0));
        }
        Ok(add)
    }

    /// The code was read off another device of one's own.
    async fn admit(&mut self, code: &str) {
        let wanted = digits_of(code);
        let Some(room) = self.known_rooms().into_iter().next() else {
            return self.tell(Event::Trouble(Trouble::NothingToShare));
        };
        match self.find_own(room.id(), &wanted).await {
            Ok(Some((device, code))) => {
                self.admitted.insert(device.device, code);
                for key in self.known_rooms() {
                    self.settle(&key, Tone::Quiet).await;
                }
                self.tell(Event::Admitted);
            }
            Ok(None) => self.tell(Event::Trouble(Trouble::NoSuchDevice)),
            Err(_) => self.tell(Event::Trouble(Trouble::NotReached)),
        }
    }

    async fn find_own(
        &mut self,
        room: &str,
        wanted: &str,
    ) -> Result<Option<(DeviceId, String)>, Halt> {
        let info = self.post.conversation(room).await?;
        let own: Vec<DeviceId> = info
            .devices
            .iter()
            .filter(|d| d.user_id == self.me() && d.id != self.device.id().device)
            .filter_map(|d| DeviceId::new(&d.user_id, d.id.clone()).ok())
            .collect();
        if own.is_empty() {
            return Ok(None);
        }
        let names = own.iter().map(|d| d.device.clone()).collect();
        for (name, package) in self.post.packages(room, names).await? {
            if let Some(of) = own.iter().find(|d| d.device == name)
                && let Ok(code) = self.device.code_in(of, &package.0)
                && digits_of(&code) == wanted
            {
                return Ok(Some((of.clone(), code)));
            }
        }
        Ok(None)
    }

    // ── sending ─────────────────────────────────────────────────────────────

    /// Hand the server what waits. True when it has to be looked at again.
    async fn flush(&mut self, key: &ConvKey, info: &SealedConversation) -> Result<bool, Halt> {
        let id = key.id();
        let out = match self.device.outgoing(id) {
            // Somebody's keys changed; it waits for the user.
            Err(Error::Refused(_)) => return Ok(false),
            out => out?,
        };
        let Some(group) = self.device.conversation(id)?.map(|r| r.group) else {
            return Ok(false);
        };
        let mut sent = false;
        for one in out {
            let what = Self::append(one, &group, info);
            let change = what.change.is_some();
            match self.post.append(id, what).await {
                Ok(_) => sent = true,
                Err(why) => match refusal(&why).as_deref() {
                    Some("STALE") => return Ok(true),
                    Some("DEVICE_GONE") => {
                        self.device.unplan(id)?;
                        return Ok(true);
                    }
                    // It is not the connection, so that trying again is of no use.
                    Some(_) if why.status() != Some(429) => {
                        if change {
                            self.device.unplan(id)?;
                        }
                        self.fail_waiting(key, &refused_text(&why));
                        return Ok(false);
                    }
                    _ => return Err(why.into()),
                },
            }
        }
        Ok(sent)
    }

    fn append(one: Outgoing, group: &str, info: &SealedConversation) -> SealedAppend {
        let (id, epoch, bytes, change) = match one {
            Outgoing::Message { id, epoch, bytes } => (id, epoch, bytes, None),
            Outgoing::Change {
                id,
                epoch,
                bytes,
                welcome,
                welcomed,
            } => {
                let given_up = info.state.as_ref().map(|s| &s.group);
                let change = SealedChange {
                    welcome: welcome.map(Sealed),
                    devices: welcomed.into_iter().map(|d| d.device).collect(),
                    replaces: given_up.filter(|g| *g != group).cloned(),
                };
                (id, epoch, bytes, Some(change))
            }
        };
        SealedAppend {
            group: group.into(),
            epoch,
            id,
            bytes: Sealed(bytes),
            change,
        }
    }

    /// Nothing of this conversation that still waits is going to be sent.
    fn fail_waiting(&mut self, key: &ConvKey, why: &str) {
        for (message, _) in self.device.waiting(key.id()).unwrap_or_default() {
            if let Err(why) = self.device.discard(key.id(), &message) {
                eprintln!("{why}");
            }
            let nonce = self.nonces.remove(&message).unwrap_or(message);
            self.failed(key, nonce, why);
        }
    }

    fn failed(&self, key: &ConvKey, nonce: String, error: &str) {
        let event = messaging::Event::ConvSendFailed {
            key: key.clone(),
            nonce,
            error: error.into(),
        };
        let _ = self.out.send(NetEvent::Messaging(event));
    }

    async fn send(
        &mut self,
        key: ConvKey,
        to_user_id: Option<String>,
        text: String,
        nonce: String,
    ) {
        let id = key.id();
        if self.nonces.values().any(|known| *known == nonce) {
            // It waits already.
            return self.settle(&key, Tone::Quiet).await;
        }
        if !self.is_here(id) {
            // Whether it goes sealed or readable is for the server's record of the conversation
            // to say, and the server refuses a readable one into a conversation that is sealed.
            match self.post.conversation(id).await {
                Ok(info) if info.state.is_none() => {
                    return self.tell(Event::Plain(messaging::Cmd::SendConv {
                        key,
                        to_user_id,
                        content: text,
                        nonce,
                    }));
                }
                Ok(_) => self.settle(&key, Tone::Quiet).await,
                Err(why) => return self.failed(&key, nonce, &refused_text(&why)),
            }
        }
        self.say(key, Payload::text(text), nonce).await;
    }

    async fn say(&mut self, key: ConvKey, payload: Payload, nonce: String) {
        match self.device.send(key.id(), payload) {
            Ok(message) => {
                self.nonces.insert(message, nonce);
                self.settle(&key, Tone::Quiet).await;
            }
            Err(why) => {
                let why = match why {
                    Error::Refused(_) => Msg::SealedKeysChanged,
                    _ => Msg::SealedNotOpen,
                };
                self.failed(&key, nonce, i18n::t(why));
            }
        }
    }

    async fn attach(&mut self, key: ConvKey, file: Attached, nonce: String) {
        if !self.carried.insert(nonce.clone()) {
            return;
        }
        if !self.is_here(key.id()) {
            self.settle(&key, Tone::Quiet).await;
        }
        if !self.is_here(key.id()) {
            self.carried.remove(&nonce);
            return self.failed(&key, nonce, i18n::t(Msg::SealedNotOpen));
        }
        let (post, id) = (self.post.clone(), key.id().to_string());
        self.carrying
            .spawn(async move { (key, nonce, carry(post, id, file).await) });
    }

    async fn arrived(&mut self, done: Result<Carried, tokio::task::JoinError>) {
        let Ok((key, nonce, done)) = done else {
            return;
        };
        self.carried.remove(&nonce);
        match done {
            Ok(file) => {
                let payload = Payload::Text {
                    text: String::new(),
                    reply_to: None,
                    files: vec![file],
                };
                self.say(key, payload, nonce).await;
            }
            Err(why) => self.failed(&key, nonce, &why),
        }
    }

    /// Every file that is on its way is there, or was refused.
    #[cfg(test)]
    pub(super) async fn finish_files(&mut self) {
        while let Some(done) = self.carrying.join_next().await {
            self.arrived(done).await;
        }
    }

    fn file_of(&self, row: &RowId) -> Option<FileKey> {
        let before = Some(row.position + 1);
        let entries = self.device.entries(row.key.id(), before, 1).ok()?;
        match &entries.first()?.1.state {
            EntryState::Said { files, .. } => files.first().cloned(),
            _ => None,
        }
    }

    async fn alter(&mut self, key: ConvKey, payload: Payload) {
        match self.device.send(key.id(), payload) {
            Ok(_) => self.settle(&key, Tone::Quiet).await,
            Err(why) => {
                eprintln!("{why}");
                self.tell(Event::Trouble(Trouble::NotDone));
            }
        }
    }

    // ── beginning and giving up ─────────────────────────────────────────────

    async fn begin(&mut self, key: &ConvKey) {
        self.rooms.insert(key.id().into(), key.clone());
        match self.post.conversation(key.id()).await {
            Err(_) => return self.tell(Event::Trouble(Trouble::NotReached)),
            Ok(info) if info.state.is_none() && !self.others_ready(&info) => {
                return self.tell(Event::Trouble(Trouble::NobodyReady));
            }
            Ok(info) if info.state.is_none() && !self.is_here(key.id()) => {
                if let Err(why) = self.device.begin(key.id(), pair(key).as_deref()) {
                    eprintln!("{why}");
                    return self.tell(Event::Trouble(Trouble::Store));
                }
            }
            Ok(_) => {}
        }
        self.settle(key, Tone::Quiet).await;
    }

    fn others_ready(&self, info: &SealedConversation) -> bool {
        let me = self.me();
        let mut others = info.participants.iter().filter(|user| *user != me);
        others.any(|user| info.devices.iter().any(|d| d.user_id == *user))
    }

    fn give_up(&mut self, key: &ConvKey) {
        self.fail_waiting(key, i18n::t(Msg::SealedNotOpen));
        if let Err(why) = self.device.abandon(key.id()) {
            eprintln!("{why}");
        }
    }

    async fn restart(&mut self, key: &ConvKey) {
        let info = match self.post.conversation(key.id()).await {
            Ok(info) => info,
            Err(_) => return self.tell(Event::Trouble(Trouble::NotReached)),
        };
        if !self.others_ready(&info) {
            return self.tell(Event::Trouble(Trouble::NobodyReady));
        }
        self.give_up(key);
        if let Err(why) = self.device.begin(key.id(), pair(key).as_deref()) {
            eprintln!("{why}");
            return self.tell(Event::Trouble(Trouble::Store));
        }
        self.anew.insert(key.id().into());
        self.settle(key, Tone::Quiet).await;
    }

    // ── showing ─────────────────────────────────────────────────────────────

    fn show(&self, key: &ConvKey, standing: Standing, info: &SealedConversation) {
        let id = key.id();
        let me = self.me();
        let room: Option<Conversation> = self.device.conversation(id).ok().flatten();
        let inside: BTreeSet<&DeviceId> = room.iter().flat_map(|r| &r.members).collect();
        let users: BTreeSet<&str> = inside.iter().map(|d| d.user.as_str()).collect();
        let people = users
            .into_iter()
            .filter(|user| *user != me && standing == Standing::Active)
            .filter_map(|user| {
                Some(Person {
                    user: user.into(),
                    trust: self.device.trust(id, user).ok()?,
                    code: self.device.safety_code(id, user).ok()?,
                })
            })
            .collect();
        let devices = info
            .devices
            .iter()
            .filter(|d| d.user_id == me)
            .map(|d| OwnDevice {
                id: d.id.clone(),
                client: d.client.clone(),
                inside: inside.iter().any(|m| m.device == d.id && m.user == me),
                this: d.id == self.device.id().device,
            })
            .collect();
        let view = View {
            standing,
            ready: self.others_ready(info),
            people,
            devices,
        };
        self.tell(Event::State {
            key: key.clone(),
            view,
        });
    }

    fn name(&self, user: &str) -> String {
        self.names.get(user).cloned().unwrap_or_else(|| "?".into())
    }

    fn line(&mut self, key: &ConvKey, position: i64, entry: &Entry) -> Line {
        let user = entry.sender.as_ref().map_or("", |d| d.user.as_str());
        let row = RowId {
            key: key.clone(),
            position,
            user: user.into(),
            message: entry.id.clone(),
        };
        let mut file = None;
        let (text, edited, kind) = match &entry.state {
            EntryState::Deleted => return Line::Gone(row.to_string()),
            EntryState::Said {
                text,
                edited,
                files,
                ..
            } => {
                file = files.first();
                let kind = match file {
                    Some(FileKey { voice: Some(_), .. }) => "voice_message",
                    Some(_) => "file",
                    None => "normal",
                };
                (text.clone(), *edited, kind)
            }
            EntryState::Unreadable => (i18n::t(Msg::SealedUnreadable).into(), false, super::NOTE),
            EntryState::Members { changes } => (self.told(changes), false, super::NOTE),
        };
        let nonce =
            (user == self.me()).then(|| self.nonces.remove(&entry.id).unwrap_or(entry.id.clone()));
        let place = match key {
            ConvKey::Dm(_) => "dmId",
            ConvKey::Group(_) => "groupId",
        };
        let note = kind == super::NOTE;
        let mut json = json!({
            "_id": row.to_string(),
            "userId": (!note).then_some(user),
            "displayName": if note { "Bridge".into() } else { self.name(user) },
            "content": text,
            "createdAt": entry.at,
            "type": kind,
            "edited": edited,
            "clientNonce": nonce,
        });
        json[place] = json!(key.id());
        if let Some(file) = file {
            json["fileUrl"] = json!(self.vault.learn(key.id(), file));
            json["fileName"] = json!(file.name);
            json["fileType"] = json!(file.mime);
        }
        let Ok(mut message) = serde_json::from_value::<Message>(json) else {
            return Line::Gone(row.to_string());
        };
        message.voice = file.and_then(|f| f.voice.as_ref()).map(|v| VoiceInfo {
            seconds: v.seconds,
            bars: v.bars.clone(),
        });
        Line::Put(Box::new(message))
    }

    fn told(&self, changes: &[Change]) -> String {
        let mut said: Vec<String> = vec![];
        for change in changes {
            let (msg, device) = match change {
                Change::Added { device, .. } => (Msg::SealedDeviceAdded, device),
                Change::Removed { device, .. } => (Msg::SealedDeviceRemoved, device),
            };
            let line = i18n::tf(msg, &[("name", &self.name(&device.user))]);
            if !said.contains(&line) {
                said.push(line);
            }
        }
        said.join(" · ")
    }

    fn emit(&mut self, key: &ConvKey, entries: Vec<(i64, Entry)>, tone: Tone) {
        let mut lines = vec![];
        for (position, entry) in entries {
            let news = tone == Tone::News
                && matches!(&entry.state, EntryState::Said { edited: false, .. })
                && entry.sender.as_ref().is_some_and(|d| d.user != self.me());
            match self.line(key, position, &entry) {
                Line::Put(message) if news => {
                    let live = match key {
                        ConvKey::Dm(_) => MessagingEvent::Dm(*message),
                        ConvKey::Group(_) => MessagingEvent::Group(*message),
                    };
                    let live = messaging::Event::Live(live);
                    let _ = self.out.send(NetEvent::Messaging(live));
                }
                line => lines.push(line),
            }
        }
        if !lines.is_empty() {
            self.tell(Event::Lines {
                key: key.clone(),
                lines,
            });
        }
    }

    fn page(&mut self, key: &ConvKey, before: Option<i64>) {
        let entries = match self.device.entries(key.id(), before, PAGE) {
            Ok(entries) => entries,
            Err(why) => {
                eprintln!("{why}");
                self.tell(Event::Trouble(Trouble::Store));
                vec![]
            }
        };
        let end = entries.len() < PAGE;
        let lines = entries
            .iter()
            .map(|(position, entry)| self.line(key, *position, entry))
            .collect();
        self.tell(Event::Page {
            key: key.clone(),
            lines,
            end,
        });
        if before.is_none() {
            self.show_waiting(key);
        }
    }

    /// Messages of an earlier run that the server does not have.
    fn show_waiting(&self, key: &ConvKey) {
        let waiting = self.device.waiting(key.id()).unwrap_or_default();
        let unseen = waiting
            .into_iter()
            .filter(|(id, _)| !self.nonces.contains_key(id));
        let rows: Vec<(String, String)> = unseen
            .filter_map(|(id, payload)| match payload {
                Payload::Text { text, files, .. } => {
                    let file = files.first().map(|f| format!("📎 {}", f.name));
                    Some((id, file.unwrap_or(text)))
                }
                _ => None,
            })
            .collect();
        if !rows.is_empty() {
            self.tell(Event::Waiting {
                key: key.clone(),
                rows,
            });
        }
    }

    // ── backup ──────────────────────────────────────────────────────────────

    fn back_up(&mut self) {
        let mut all = vec![];
        for id in self.rooms.keys() {
            match self.device.entries(id, None, usize::MAX) {
                Ok(entries) if entries.is_empty() => {}
                Ok(entries) => all.push((id.clone(), entries)),
                Err(why) => {
                    eprintln!("{why}");
                    return self.tell(Event::Trouble(Trouble::Store));
                }
            }
        }
        if all.is_empty() {
            return self.tell(Event::Trouble(Trouble::NothingToShare));
        }
        match seal_backup(self.me(), all) {
            Ok((bytes, key)) => {
                let path = crate::backend::save_path(&self.downloads, "bridge-backup.sealed");
                if let Err(why) = bridge_shell::fsutil::write_atomic(&path, &bytes) {
                    eprintln!("the backup could not be written: {why}");
                    return self.tell(Event::Trouble(Trouble::Store));
                }
                self.tell(Event::BackedUp {
                    path: path.display().to_string(),
                    key: crate::state::Secret::new(key),
                });
            }
            Err(why) => {
                eprintln!("{why}");
                self.tell(Event::Trouble(Trouble::Store));
            }
        }
    }

    async fn restore(&mut self, bytes: &[u8], key: &str) {
        let Ok(all) = open_backup(self.me(), bytes, key) else {
            return self.tell(Event::Trouble(Trouble::BadBackup));
        };
        let mut count = 0;
        for (id, entries) in all {
            // Only into conversations this person is in; an id of the file is not to be believed.
            if self.rooms.contains_key(&id) {
                count += self.device.restore(&id, &entries).unwrap_or(0);
            }
        }
        self.tell(Event::Restored(count));
    }
}

/// The courier of one session, for as long as `inputs` is open.
pub async fn run(
    home: Option<Home>,
    api: Api,
    token: String,
    user: String,
    inputs: UnboundedReceiver<Input>,
    out: UnboundedSender<NetEvent>,
    vault: Vault,
) {
    let Some(home) = home else { return };
    // The key store may ask the person for a password, and takes its time.
    let opened = tokio::task::spawn_blocking(move || home.open(&user)).await;
    let device = match opened.unwrap_or(Err(Off::Broken)) {
        Ok(device) => device,
        Err(why) => {
            let _ = out.send(NetEvent::Sealed(Event::Off(why)));
            return;
        }
    };
    let post = ServerPost {
        api,
        token,
        device: device.id().device.clone(),
    };
    let downloads = crate::backend::downloads_dir();
    Courier::new(device, post, out, downloads, vault)
        .run(inputs)
        .await;
}

fn refused_text(why: &ApiError) -> String {
    let msg = match refusal(why).as_deref() {
        Some("BLOCKED") => Msg::SealedBlocked,
        Some(_) => Msg::SealedNotOpen,
        None => Msg::ServerUnreachable,
    };
    i18n::t(msg).into()
}
