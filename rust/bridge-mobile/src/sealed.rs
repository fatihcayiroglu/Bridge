//! End-to-end encrypted conversations on the phones (ADR-0016): the same MLS device as the desktop
//! (`rust/bridge-e2ee`), kept in a SQLite file of the app, sealed with a key that only the vault of the system holds
//! (Android Keystore, the iOS Keychain). The courier carries what the device says to the server and back, by the
//! rules of the desktop's (`prototypes/gpui-client/app/src/sealed/courier.rs`) and the web client's courier.
//!
//! One thing after another: the device never moves twice from the same state. Nothing is ever sent readable into a
//! conversation that is encrypted; when this phone cannot take part, it says why and sends nothing.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::Arc;

use bridge_e2ee::{
    Conversation, Device, DeviceId, Entry, Error, Invitation, Outgoing, Payload, Trust,
};
use bridge_net::{
    ApiError, Sealed, SealedAppend, SealedChange, SealedConversation, SealedInvitation, SealedLog,
    refusal,
};
use tokio::sync::Mutex;

/// The server keeps this many key packages at most; below half of it new ones are made.
pub(crate) const PACKAGES: usize = 50;
/// How often a conversation that keeps changing is looked at again before it is left for later.
const TRIES: usize = 12;
/// Keys are not replaced more often than this, however old the server says a line is.
const REFRESH_PAUSE_MS: i64 = 3_600_000;
pub(crate) const PAGE: usize = 50;

/// How an encrypted conversation stands on this phone.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum SealedStanding {
    /// Not encrypted.
    Plain,
    /// This phone reads and writes it.
    Active,
    /// Encrypted, and this phone is not let in yet: another device of the person lets it in by its code.
    Outside,
    /// Stopped here after something that must not happen; it can be begun anew.
    Stopped,
    /// Begun anew on another device; this phone is let in again.
    Replaced,
    /// What this phone needs is no longer kept by the server; it can be begun anew.
    Behind,
}

/// What went wrong, as the screens have words for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum SealedTrouble {
    /// The file of this phone could not be read or written.
    Store,
    NotReached,
    /// Nobody else has a device that can take part yet.
    NobodyReady,
    /// A code of one's own device is no longer the present one.
    CodeChanged,
    NoSuchDevice,
    /// There is no encrypted conversation on this phone yet to let a device into.
    NothingToShare,
    NotDone,
}

/// What the server is asked, as one device. The phones use [`ApiPost`]; the tests a server with the same rules.
pub(crate) trait Post: Send + Sync {
    fn register(
        &self,
        packages: Vec<Sealed>,
        last: Option<Sealed>,
    ) -> impl Future<Output = Result<usize, ApiError>> + Send;
    fn invitations(&self) -> impl Future<Output = Result<Vec<SealedInvitation>, ApiError>> + Send;
    fn invitation_done(
        &self,
        conversation: &str,
    ) -> impl Future<Output = Result<(), ApiError>> + Send;
    fn conversation(
        &self,
        conversation: &str,
    ) -> impl Future<Output = Result<SealedConversation, ApiError>> + Send;
    fn packages(
        &self,
        conversation: &str,
        of: &[String],
    ) -> impl Future<Output = Result<Vec<(String, Sealed)>, ApiError>> + Send;
    fn log(
        &self,
        conversation: &str,
        after: i64,
    ) -> impl Future<Output = Result<SealedLog, ApiError>> + Send;
    fn append(
        &self,
        conversation: &str,
        what: &SealedAppend,
    ) -> impl Future<Output = Result<i64, ApiError>> + Send;
}

/// What the courier tells the phone.
pub(crate) trait Events: Send + Sync {
    /// New or altered lines; `news` when they came from somebody now, not from reading back.
    fn lines(&self, conversation: &str, lines: Vec<(i64, Entry)>, news: bool);
    fn standing(&self, conversation: &str, standing: SealedStanding);
    fn trouble(&self, trouble: SealedTrouble);
    /// A message that was taken in will not be sent: `nonce` is the one the phone gave it.
    fn failed(&self, conversation: &str, nonce: &str, why: &str);
    /// The conversation is not encrypted after all: the phone sends this as it sends any other.
    fn plain(&self, conversation: &str, text: &str, nonce: &str);
}

/// Why a step stopped: the server could not be reached (try later), or the device refused.
enum Halt {
    Net,
    Store,
}

fn store(_: Error) -> Halt {
    Halt::Store
}

fn status(error: &ApiError) -> Option<u16> {
    match error {
        ApiError::Http { status, .. } => Some(*status),
        _ => None,
    }
}

fn digits(code: &str) -> String {
    code.chars().filter(char::is_ascii_digit).collect()
}

/// The two people a direct conversation is between, as its id says: `a_b`. The server does not choose them.
pub(crate) fn pair_of(conversation: &str, direct: bool) -> Option<Vec<String>> {
    direct.then(|| conversation.split('_').map(str::to_string).collect())
}

fn others_ready(info: &SealedConversation, me: &str) -> bool {
    info.participants
        .iter()
        .any(|user| user != me && info.devices.iter().any(|d| &d.user_id == user))
}

fn append_of(one: &Outgoing, group: &str, info: &SealedConversation) -> SealedAppend {
    match one {
        Outgoing::Message { id, epoch, bytes } => SealedAppend {
            group: group.into(),
            epoch: *epoch,
            id: id.clone(),
            bytes: Sealed(bytes.clone()),
            change: None,
        },
        Outgoing::Change {
            id,
            epoch,
            bytes,
            welcome,
            welcomed,
        } => {
            let given_up = info.state.as_ref().map(|s| s.group.as_str());
            SealedAppend {
                group: group.into(),
                epoch: *epoch,
                id: id.clone(),
                bytes: Sealed(bytes.clone()),
                change: Some(SealedChange {
                    welcome: welcome.clone().map(Sealed),
                    devices: welcomed.iter().map(|d| d.device.clone()).collect(),
                    replaces: given_up.filter(|g| *g != group).map(str::to_string),
                }),
            }
        }
    }
}

struct Core<P> {
    /// Behind a lock of its own, so that the courier's steps can be sent between threads; one step holds the
    /// courier's lock already, so this one is never waited for.
    device: std::sync::Mutex<Device>,
    post: P,
    own: DeviceId,
    events: Arc<dyn Events>,
    now: fn() -> i64,
    /// Direct conversations; a group is not in it.
    direct: HashSet<String>,
    /// Own devices whose code was compared here.
    admitted: HashMap<String, String>,
    /// Conversations the person chose to begin anew.
    anew: HashSet<String>,
    refreshed: HashMap<String, i64>,
    /// The phone's nonce of a message, by the device's id of it.
    nonces: HashMap<String, String>,
    known: HashSet<String>,
    registered: bool,
}

/// The courier of one phone. Every step takes the device for itself until it is done.
pub(crate) struct Courier<P> {
    core: Mutex<Core<P>>,
}

impl<P: Post> Courier<P> {
    pub(crate) fn new(device: Device, post: P, events: Arc<dyn Events>, now: fn() -> i64) -> Self {
        let own = device.id().clone();
        Self {
            core: Mutex::new(Core {
                device: std::sync::Mutex::new(device),
                post,
                own,
                events,
                now,
                direct: HashSet::new(),
                admitted: HashMap::new(),
                anew: HashSet::new(),
                refreshed: HashMap::new(),
                nonces: HashMap::new(),
                known: HashSet::new(),
                registered: false,
            }),
        }
    }

    /// The code this phone shows, to be let in by another device of the person.
    pub(crate) async fn device_code(&self) -> String {
        self.core.lock().await.dev().device_code()
    }

    /// Say that this phone is here, and hand in key packages when few are left.
    pub(crate) async fn register(&self) -> bool {
        self.core.lock().await.register().await
    }

    /// The phone knows this conversation; a direct one is between the two people in its id.
    pub(crate) async fn know(&self, conversation: &str, direct: bool) {
        let mut core = self.core.lock().await;
        core.known.insert(conversation.into());
        if direct {
            core.direct.insert(conversation.into());
        } else {
            core.direct.remove(conversation);
        }
    }

    /// Back online, or the server said there is something new in `conversation`.
    pub(crate) async fn settle(&self, conversation: &str, news: bool) {
        let mut core = self.core.lock().await;
        if !core.registered {
            core.register().await;
        }
        core.settle(conversation, news).await;
    }

    /// The code was read off another device of one's own; it is let into every conversation here.
    pub(crate) async fn admit(&self, code: &str) {
        self.core.lock().await.admit(code).await;
    }

    /// A message of the phone, under `nonce` until it is delivered.
    pub(crate) async fn send(&self, conversation: &str, text: &str, nonce: &str) {
        self.core.lock().await.send(conversation, text, nonce).await;
    }

    pub(crate) async fn edit(&self, conversation: &str, target: &str, text: &str) {
        let payload = Payload::Edit {
            target: target.into(),
            text: text.into(),
        };
        self.core.lock().await.alter(conversation, payload).await;
    }

    pub(crate) async fn remove(&self, conversation: &str, target: &str) {
        let payload = Payload::Delete {
            target: target.into(),
        };
        self.core.lock().await.alter(conversation, payload).await;
    }

    /// The person begins encryption here, after a confirmation. It is not taken back.
    pub(crate) async fn begin(&self, conversation: &str) {
        self.core.lock().await.begin(conversation).await;
    }

    /// Begin again, for a conversation this phone cannot follow any more.
    pub(crate) async fn restart(&self, conversation: &str) {
        self.core.lock().await.restart(conversation).await;
    }

    /// Let go of what this phone had, to be let in again by the others.
    pub(crate) async fn rejoin(&self, conversation: &str) {
        let mut core = self.core.lock().await;
        core.give_up(conversation);
        core.settle(conversation, false).await;
    }

    pub(crate) async fn safety_code(&self, conversation: &str, user: &str) -> Option<String> {
        self.core
            .lock()
            .await
            .dev()
            .safety_code(conversation, user)
            .ok()
    }

    pub(crate) async fn trust(&self, conversation: &str, user: &str) -> Option<Trust> {
        self.core.lock().await.dev().trust(conversation, user).ok()
    }

    /// The codes were compared and found the same (`verify`), or the person goes on without.
    pub(crate) async fn decide(&self, conversation: &str, user: &str, code: &str, verify: bool) {
        let mut core = self.core.lock().await;
        let decided = if verify {
            core.dev().verify(conversation, user, code)
        } else {
            core.dev().accept(conversation, user, code)
        };
        if decided.is_err() {
            core.events.trouble(SealedTrouble::CodeChanged);
        }
        core.settle(conversation, false).await;
    }

    /// The lines before `before`, the oldest first.
    pub(crate) async fn page(&self, conversation: &str, before: Option<i64>) -> Vec<(i64, Entry)> {
        let core = self.core.lock().await;
        let mut lines = core
            .dev()
            .entries(conversation, before, PAGE)
            .unwrap_or_default();
        lines.sort_by_key(|(position, _)| *position);
        lines
    }

    /// Whether this phone takes part in `conversation`.
    #[cfg(test)]
    pub(crate) async fn here(&self, conversation: &str) -> bool {
        self.core.lock().await.room(conversation).is_some()
    }
}

impl<P: Post> Core<P> {
    fn dev(&self) -> std::sync::MutexGuard<'_, Device> {
        self.device
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn room(&self, conversation: &str) -> Option<Conversation> {
        self.dev().conversation(conversation).ok().flatten()
    }

    async fn register(&mut self) -> bool {
        self.registered = self.try_register().await.is_ok();
        self.registered
    }

    async fn try_register(&mut self) -> Result<(), Halt> {
        let count = self
            .post
            .register(vec![], None)
            .await
            .map_err(|_| Halt::Net)?;
        if count >= PACKAGES / 2 {
            return Ok(());
        }
        // One more than the server keeps: the last is used again when all others are taken.
        let mut made: Vec<Sealed> = self
            .dev()
            .key_packages(PACKAGES + 1)
            .map_err(store)?
            .into_iter()
            .map(Sealed)
            .collect();
        let last = made.pop();
        self.post
            .register(made, last)
            .await
            .map_err(|_| Halt::Net)?;
        Ok(())
    }

    async fn settle(&mut self, conversation: &str, news: bool) {
        match self.try_settle(conversation, news).await {
            Ok(standing) => self.events.standing(conversation, standing),
            Err(Halt::Store) => {
                self.events.trouble(SealedTrouble::Store);
                // What is known here stays known: nothing is sent readable meanwhile.
                self.events.standing(conversation, SealedStanding::Stopped);
            }
            Err(Halt::Net) => {
                if self.room(conversation).is_some() {
                    self.events.standing(conversation, SealedStanding::Stopped);
                }
            }
        }
    }

    async fn try_settle(&mut self, conversation: &str, news: bool) -> Result<SealedStanding, Halt> {
        for _ in 0..TRIES {
            let info = self
                .post
                .conversation(conversation)
                .await
                .map_err(|_| Halt::Net)?;
            if let Some(ended) = self.catch_up(conversation, &info, news).await? {
                return Ok(ended);
            }
            self.plan_members(conversation, &info).await?;
            if !self.flush(conversation, &info).await? {
                return Ok(SealedStanding::Active);
            }
        }
        Err(Halt::Net)
    }

    /// `None` once this phone has all there is and may go on.
    async fn catch_up(
        &mut self,
        conversation: &str,
        info: &SealedConversation,
        news: bool,
    ) -> Result<Option<SealedStanding>, Halt> {
        let mut here = self.room(conversation);
        let Some(state) = info.state.as_ref() else {
            return Ok(match here {
                None => Some(SealedStanding::Plain),
                Some(room) if room.epoch == 0 => None,
                Some(_) => Some(SealedStanding::Stopped),
            });
        };
        // Begun here, but somebody else was first.
        if let Some(room) = &here
            && room.epoch == 0
            && room.group != state.group
            && !self.anew.contains(conversation)
        {
            self.dev().abandon(conversation).map_err(store)?;
            here = None;
        }
        let room = match here {
            Some(room) if !room.left => room,
            _ => {
                if !self.join(conversation).await? {
                    return Ok(Some(SealedStanding::Outside));
                }
                self.room(conversation).ok_or(Halt::Store)?
            }
        };
        if room.stopped.is_some() {
            return Ok(Some(SealedStanding::Stopped));
        }
        if room.group != state.group {
            return Ok((room.epoch != 0 || !self.anew.contains(conversation))
                .then_some(SealedStanding::Replaced));
        }
        if room.epoch == 0 {
            self.anew.remove(conversation);
            self.dev()
                .begin_after(conversation, state.since - 1)
                .map_err(store)?;
        }
        self.read_log(conversation, news).await
    }

    async fn read_log(
        &mut self,
        conversation: &str,
        news: bool,
    ) -> Result<Option<SealedStanding>, Halt> {
        loop {
            let after = self.room(conversation).ok_or(Halt::Store)?.position;
            let log = match self.post.log(conversation, after).await {
                Ok(log) => log,
                Err(e) if refusal(&e).as_deref() == Some("TOO_FAR_BEHIND") => {
                    return Ok(Some(SealedStanding::Behind));
                }
                Err(_) => return Err(Halt::Net),
            };
            if log.lines.is_empty() {
                return Ok(None);
            }
            let mut fresh = vec![];
            let mut ended = None;
            for line in &log.lines {
                match self
                    .dev()
                    .receive(conversation, line.position, line.at, &line.bytes.0)
                {
                    Ok(received) => fresh.extend(received.entries),
                    Err(Error::Refused(_)) => ended = Some(SealedStanding::Stopped),
                    Err(_) => {
                        if !fresh.is_empty() {
                            self.events.lines(conversation, fresh, news);
                        }
                        return Err(Halt::Store);
                    }
                }
                if self.room(conversation).is_some_and(|r| r.left) {
                    ended = Some(SealedStanding::Outside);
                }
                if ended.is_some() {
                    break;
                }
            }
            if !fresh.is_empty() {
                self.events.lines(conversation, fresh, news);
            }
            if ended.is_some() {
                return Ok(ended);
            }
        }
    }

    /// Take the invitation that waits for this phone, if one does.
    async fn join(&mut self, conversation: &str) -> Result<bool, Halt> {
        let all = self.post.invitations().await.map_err(|_| Halt::Net)?;
        let Some(invited) = all
            .into_iter()
            .find(|one| one.conversation_id == conversation)
        else {
            return Ok(false);
        };
        let people = pair_of(conversation, self.direct.contains(conversation));
        let names: Option<Vec<&str>> = people
            .as_ref()
            .map(|all| all.iter().map(String::as_str).collect());
        let invitation = Invitation {
            position: invited.position,
            at: invited.at,
            bytes: &invited.bytes.0,
        };
        let joined = self.dev().join(conversation, names.as_deref(), invitation);
        match joined {
            Ok(received) => self.events.lines(conversation, received.entries, false),
            // Of no use: what it was made for is not here, or it breaks a rule.
            Err(Error::Refused(_) | Error::Mls(_)) => {
                self.post
                    .invitation_done(conversation)
                    .await
                    .map_err(|_| Halt::Net)?;
                return Ok(false);
            }
            Err(_) => return Err(Halt::Store),
        }
        self.post
            .invitation_done(conversation)
            .await
            .map_err(|_| Halt::Net)?;
        self.register().await;
        Ok(true)
    }

    /// The code of a device of one's own that is let in already: compared here, or in another conversation.
    fn vouched(&self, of: &DeviceId, but: &str) -> Option<String> {
        if let Some(code) = self.admitted.get(&of.device) {
            return Some(code.clone());
        }
        self.known
            .iter()
            .filter(|other| other.as_str() != but)
            .find_map(|other| self.dev().code_inside(other, of).ok().flatten())
    }

    async fn plan_members(
        &mut self,
        conversation: &str,
        info: &SealedConversation,
    ) -> Result<(), Halt> {
        let Some(room) = self.room(conversation) else {
            return Ok(());
        };
        if room.planned {
            return Ok(());
        }
        let present: Vec<DeviceId> = info
            .devices
            .iter()
            .filter(|d| info.participants.contains(&d.user_id))
            .map(|d| DeviceId {
                user: d.user_id.clone(),
                device: d.id.clone(),
            })
            .collect();
        let inside = |user: &str| {
            room.members
                .iter()
                .any(|m| m.user == user && present.contains(m))
        };
        let mut wanted = vec![];
        for device in present.iter().filter(|d| !room.members.contains(d)) {
            // Whoever is in it lets their further devices in themselves; one's own only after a compared code.
            let wants = if device.user == self.own.user {
                self.vouched(device, conversation).is_some()
            } else {
                !inside(&device.user)
            };
            if wants {
                wanted.push(device.clone());
            }
        }
        let add = if wanted.is_empty() {
            vec![]
        } else {
            self.fetch_packages(conversation, &wanted).await?
        };
        let remains = |user: &str| inside(user) || add.iter().any(|(d, _)| d.user == user);
        let gone: Vec<DeviceId> = room
            .members
            .iter()
            .filter(|m| **m != self.own && !present.contains(m))
            // Somebody signed out everywhere still reads this when they come back.
            .filter(|m| !info.participants.contains(&m.user) || remains(&m.user))
            .cloned()
            .collect();
        let now = (self.now)();
        let rested = self
            .refreshed
            .get(conversation)
            .is_none_or(|at| now - at >= REFRESH_PAUSE_MS);
        let refresh = rested
            && room.members.len() > 1
            && self.dev().wants_refresh(conversation, now).unwrap_or(false);
        if room.epoch == 0 || refresh || !add.is_empty() || !gone.is_empty() {
            self.dev().plan(conversation, &add, &gone).map_err(store)?;
            // Every change replaces the keys of the device that makes it.
            self.refreshed.insert(conversation.into(), now);
        }
        Ok(())
    }

    async fn fetch_packages(
        &mut self,
        conversation: &str,
        wanted: &[DeviceId],
    ) -> Result<Vec<(DeviceId, Vec<u8>)>, Halt> {
        let of: Vec<String> = wanted.iter().map(|d| d.device.clone()).collect();
        let packages = match self.post.packages(conversation, &of).await {
            Ok(packages) => packages,
            // Gone since, or nothing may be sent there: it goes on without them.
            Err(e) if refusal(&e).is_some() => return Ok(vec![]),
            Err(_) => return Err(Halt::Net),
        };
        let mut add = vec![];
        for (device, package) in packages {
            let Some(of) = wanted.iter().find(|d| d.device == device) else {
                continue;
            };
            let Ok(code) = self.dev().code_in(of, &package.0) else {
                continue;
            };
            if of.user == self.own.user
                && self.vouched(of, conversation).as_deref() != Some(code.as_str())
            {
                self.admitted.remove(&of.device);
                self.events.trouble(SealedTrouble::CodeChanged);
                continue;
            }
            add.push((of.clone(), package.0));
        }
        Ok(add)
    }

    async fn admit(&mut self, code: &str) {
        let wanted = digits(code);
        let rooms: Vec<String> = self
            .known
            .iter()
            .filter(|id| self.room(id).is_some())
            .cloned()
            .collect();
        let Some(first) = rooms.first().cloned() else {
            return self.events.trouble(SealedTrouble::NothingToShare);
        };
        let found = match self.find_own(&first, &wanted).await {
            Ok(found) => found,
            Err(_) => return self.events.trouble(SealedTrouble::NotReached),
        };
        let Some((device, code)) = found else {
            return self.events.trouble(SealedTrouble::NoSuchDevice);
        };
        self.admitted.insert(device.device, code);
        for id in rooms {
            self.settle(&id, false).await;
        }
    }

    async fn find_own(
        &self,
        conversation: &str,
        wanted: &str,
    ) -> Result<Option<(DeviceId, String)>, ApiError> {
        let info = self.post.conversation(conversation).await?;
        let own: Vec<DeviceId> = info
            .devices
            .iter()
            .filter(|d| d.user_id == self.own.user && d.id != self.own.device)
            .map(|d| DeviceId {
                user: d.user_id.clone(),
                device: d.id.clone(),
            })
            .collect();
        if own.is_empty() {
            return Ok(None);
        }
        let of: Vec<String> = own.iter().map(|d| d.device.clone()).collect();
        for (device, package) in self.post.packages(conversation, &of).await? {
            let Some(id) = own.iter().find(|d| d.device == device) else {
                continue;
            };
            if let Ok(code) = self.dev().code_in(id, &package.0)
                && digits(&code) == wanted
            {
                return Ok(Some((id.clone(), code)));
            }
        }
        Ok(None)
    }

    /// Hand the server what waits. True when the conversation has to be looked at again.
    async fn flush(&mut self, conversation: &str, info: &SealedConversation) -> Result<bool, Halt> {
        let out = match self.dev().outgoing(conversation) {
            Ok(out) => out,
            // Somebody's keys changed: it waits for the person.
            Err(Error::Refused(_)) => return Ok(false),
            Err(_) => return Err(Halt::Store),
        };
        let Some(group) = self.room(conversation).map(|r| r.group) else {
            return Ok(false);
        };
        let mut sent = false;
        for one in &out {
            let what = append_of(one, &group, info);
            match self.post.append(conversation, &what).await {
                Ok(_) => sent = true,
                Err(e) => {
                    let code = refusal(&e);
                    match code.as_deref() {
                        Some("STALE") => return Ok(true),
                        Some("DEVICE_GONE") => {
                            self.dev().unplan(conversation).map_err(store)?;
                            return Ok(true);
                        }
                        // Not the connection, so trying again is of no use.
                        Some(code) if status(&e) != Some(429) => {
                            if what.change.is_some() {
                                self.dev().unplan(conversation).map_err(store)?;
                            }
                            self.fail_waiting(conversation, code);
                            return Ok(false);
                        }
                        _ => return Err(Halt::Net),
                    }
                }
            }
        }
        Ok(sent)
    }

    /// Nothing of this conversation that still waits is going to be sent.
    fn fail_waiting(&mut self, conversation: &str, why: &str) {
        let waiting = self.dev().waiting(conversation).unwrap_or_default();
        for (id, _) in waiting {
            let _ = self.dev().discard(conversation, &id);
            let nonce = self.nonces.remove(&id).unwrap_or(id);
            self.events.failed(conversation, &nonce, why);
        }
    }

    async fn send(&mut self, conversation: &str, text: &str, nonce: &str) {
        if self.nonces.values().any(|n| n == nonce) {
            return self.settle(conversation, false).await;
        }
        if self.room(conversation).is_none() {
            // Whether it goes sealed or readable is the server's record to say; it refuses readable into a sealed one.
            let info = match self.post.conversation(conversation).await {
                Ok(info) => info,
                Err(e) => {
                    let why = refusal(&e).unwrap_or_else(|| "NOT_REACHED".into());
                    return self.events.failed(conversation, nonce, &why);
                }
            };
            if info.state.is_none() {
                return self.events.plain(conversation, text, nonce);
            }
            self.settle(conversation, false).await;
        }
        let payload = Payload::text(text);
        let sent = self.dev().send(conversation, payload);
        match sent {
            Ok(id) => {
                self.nonces.insert(id, nonce.into());
            }
            Err(Error::Refused(_)) => {
                return self.events.failed(conversation, nonce, "KEYS_CHANGED");
            }
            Err(_) => return self.events.failed(conversation, nonce, "NOT_OPEN"),
        }
        self.settle(conversation, false).await;
    }

    async fn alter(&mut self, conversation: &str, payload: Payload) {
        if self.dev().send(conversation, payload).is_err() {
            return self.events.trouble(SealedTrouble::NotDone);
        }
        self.settle(conversation, false).await;
    }

    async fn begin(&mut self, conversation: &str) {
        let Ok(info) = self.post.conversation(conversation).await else {
            return self.events.trouble(SealedTrouble::NotReached);
        };
        if info.state.is_none() {
            if !others_ready(&info, &self.own.user) {
                return self.events.trouble(SealedTrouble::NobodyReady);
            }
            if self.room(conversation).is_none() && self.begin_here(conversation).is_err() {
                return self.events.trouble(SealedTrouble::Store);
            }
        }
        self.settle(conversation, false).await;
    }

    async fn restart(&mut self, conversation: &str) {
        let Ok(info) = self.post.conversation(conversation).await else {
            return self.events.trouble(SealedTrouble::NotReached);
        };
        if !others_ready(&info, &self.own.user) {
            return self.events.trouble(SealedTrouble::NobodyReady);
        }
        self.give_up(conversation);
        if self.begin_here(conversation).is_err() {
            return self.events.trouble(SealedTrouble::Store);
        }
        self.anew.insert(conversation.into());
        self.settle(conversation, false).await;
    }

    fn begin_here(&mut self, conversation: &str) -> Result<(), Error> {
        let people = pair_of(conversation, self.direct.contains(conversation));
        let names: Option<Vec<&str>> = people
            .as_ref()
            .map(|all| all.iter().map(String::as_str).collect());
        self.dev().begin(conversation, names.as_deref())
    }

    fn give_up(&mut self, conversation: &str) {
        self.fail_waiting(conversation, "NOT_OPEN");
        let _ = self.dev().abandon(conversation);
    }
}

#[cfg(test)]
mod tests {
    //! The courier with real devices (`bridge-e2ee`, rows in memory) against a server with the rules of
    //! `server/routes/e2ee.ts` and `E2eeRepository.append`.
    use super::*;
    use bridge_core::crypto::LocalKey;
    use bridge_e2ee::{EntryState, MemoryRows};
    use bridge_net::{SealedDevice, SealedLine, SealedState};
    use std::sync::Mutex as Plain;

    const DM: &str = "ada_bora";

    fn http(status: u16, code: &str) -> ApiError {
        ApiError::Http {
            status,
            body: format!(r#"{{"code":"{code}"}}"#),
        }
    }

    #[derive(Default)]
    struct Room {
        participants: Vec<String>,
        state: Option<SealedState>,
        /// position, at, bytes, device, id
        log: Vec<(i64, i64, Sealed, String, String)>,
    }

    #[derive(Default)]
    struct World {
        /// device → (user, packages, last resort)
        devices: HashMap<String, (String, Vec<Sealed>, Option<Sealed>)>,
        rooms: HashMap<String, Room>,
        invitations: HashMap<String, Vec<SealedInvitation>>,
        now: i64,
        /// Calls that fail once as a lost connection would, by name.
        down: HashSet<&'static str>,
    }

    #[derive(Clone, Default)]
    struct Server(Arc<Plain<World>>);

    impl Server {
        fn room(&self, id: &str, participants: &[&str]) {
            let room = Room {
                participants: participants.iter().map(|p| p.to_string()).collect(),
                ..Room::default()
            };
            self.0.lock().unwrap().rooms.insert(id.into(), room);
        }
        fn as_device(&self, user: &str, device: &str) -> Door {
            Door {
                world: self.0.clone(),
                user: user.into(),
                device: device.into(),
            }
        }
        fn down(&self, call: &'static str) {
            self.0.lock().unwrap().down.insert(call);
        }
        fn forget_up_to(&self, id: &str, position: i64) {
            let mut world = self.0.lock().unwrap();
            world
                .rooms
                .get_mut(id)
                .unwrap()
                .log
                .retain(|line| line.0 > position);
        }
        fn readable(&self, id: &str, words: &str) -> bool {
            let world = self.0.lock().unwrap();
            world.rooms[id]
                .log
                .iter()
                .any(|line| String::from_utf8_lossy(&line.2.0).contains(words))
        }
    }

    struct Door {
        world: Arc<Plain<World>>,
        user: String,
        device: String,
    }

    impl Door {
        fn gate(&self, world: &mut World, call: &'static str) -> Result<(), ApiError> {
            if world.down.remove(call) {
                return Err(ApiError::Decode("offline".into()));
            }
            if call != "register"
                && world.devices.get(&self.device).map(|d| d.0.as_str()) != Some(self.user.as_str())
            {
                return Err(http(403, "UNKNOWN_DEVICE"));
            }
            Ok(())
        }
        fn present(world: &World, participants: &[String]) -> Vec<(String, String)> {
            let mut all: Vec<_> = world
                .devices
                .iter()
                .filter(|(_, d)| participants.contains(&d.0))
                .map(|(id, d)| (id.clone(), d.0.clone()))
                .collect();
            all.sort();
            all
        }
        fn check_room<'a>(&self, world: &'a mut World, id: &str) -> Result<&'a mut Room, ApiError> {
            match world.rooms.get_mut(id) {
                Some(room) if room.participants.contains(&self.user) => Ok(room),
                _ => Err(http(404, "NOT_FOUND")),
            }
        }
    }

    impl Post for Door {
        async fn register(
            &self,
            packages: Vec<Sealed>,
            last: Option<Sealed>,
        ) -> Result<usize, ApiError> {
            let mut world = self.world.lock().unwrap();
            self.gate(&mut world, "register")?;
            let entry = world
                .devices
                .entry(self.device.clone())
                .or_insert_with(|| (self.user.clone(), vec![], None));
            entry.1.extend(packages);
            if entry.1.len() > 100 {
                let over = entry.1.len() - 100;
                entry.1.drain(..over);
            }
            if last.is_some() {
                entry.2 = last;
            }
            Ok(entry.1.len())
        }
        async fn invitations(&self) -> Result<Vec<SealedInvitation>, ApiError> {
            let mut world = self.world.lock().unwrap();
            self.gate(&mut world, "invitations")?;
            Ok(world
                .invitations
                .get(&self.device)
                .cloned()
                .unwrap_or_default())
        }
        async fn invitation_done(&self, conversation: &str) -> Result<(), ApiError> {
            let mut world = self.world.lock().unwrap();
            self.gate(&mut world, "invitation_done")?;
            if let Some(list) = world.invitations.get_mut(&self.device) {
                list.retain(|one| one.conversation_id != conversation);
            }
            Ok(())
        }
        async fn conversation(&self, conversation: &str) -> Result<SealedConversation, ApiError> {
            let mut world = self.world.lock().unwrap();
            self.gate(&mut world, "conversation")?;
            let (participants, state) = {
                let room = self.check_room(&mut world, conversation)?;
                (room.participants.clone(), room.state.clone())
            };
            let devices = Self::present(&world, &participants)
                .into_iter()
                .map(|(id, user_id)| SealedDevice {
                    id,
                    user_id,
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
        async fn packages(
            &self,
            conversation: &str,
            of: &[String],
        ) -> Result<Vec<(String, Sealed)>, ApiError> {
            let mut world = self.world.lock().unwrap();
            self.gate(&mut world, "packages")?;
            let participants = self
                .check_room(&mut world, conversation)?
                .participants
                .clone();
            let here: HashSet<String> = Self::present(&world, &participants)
                .into_iter()
                .map(|(id, _)| id)
                .collect();
            if !of.iter().all(|one| here.contains(one)) {
                return Err(http(409, "DEVICE_GONE"));
            }
            let mut out = vec![];
            let mut seen = HashSet::new();
            for one in of {
                if !seen.insert(one.clone()) {
                    continue;
                }
                let device = world.devices.get_mut(one).unwrap();
                let taken = if device.1.is_empty() {
                    device.2.clone()
                } else {
                    Some(device.1.remove(0))
                };
                if let Some(package) = taken {
                    out.push((one.clone(), package));
                }
            }
            Ok(out)
        }
        async fn log(&self, conversation: &str, after: i64) -> Result<SealedLog, ApiError> {
            let mut world = self.world.lock().unwrap();
            self.gate(&mut world, "log")?;
            let room = self.check_room(&mut world, conversation)?;
            let lines: Vec<SealedLine> = room
                .log
                .iter()
                .filter(|line| line.0 > after)
                .take(100)
                .map(|line| SealedLine {
                    position: line.0,
                    at: line.1,
                    bytes: line.2.clone(),
                })
                .collect();
            let gone = match lines.first() {
                None => after < room.state.as_ref().map_or(0, |s| s.head),
                Some(first) => first.position > after + 1,
            };
            if gone {
                return Err(http(410, "TOO_FAR_BEHIND"));
            }
            Ok(SealedLog {
                lines,
                state: room.state.clone(),
            })
        }
        async fn append(&self, conversation: &str, what: &SealedAppend) -> Result<i64, ApiError> {
            let mut world = self.world.lock().unwrap();
            self.gate(&mut world, "append")?;
            let participants = self
                .check_room(&mut world, conversation)?
                .participants
                .clone();
            if let Some(change) = &what.change {
                let here: HashSet<String> = Self::present(&world, &participants)
                    .into_iter()
                    .map(|(id, _)| id)
                    .collect();
                if !change.devices.iter().all(|one| here.contains(one)) {
                    return Err(http(409, "DEVICE_GONE"));
                }
            }
            world.now += 1;
            let now = world.now;
            let device = self.device.clone();
            let room = world.rooms.get_mut(conversation).unwrap();
            let begins = what.change.is_some() && what.epoch == 0;
            if begins && room.state.is_none() {
                let head = room.log.last().map_or(0, |line| line.0);
                room.state = Some(SealedState {
                    group: what.group.clone(),
                    epoch: 0,
                    head,
                    since: 1,
                });
            }
            let Some(state) = room.state.clone() else {
                return Err(http(409, "STALE"));
            };
            if let Some(before) = room
                .log
                .iter()
                .find(|line| line.3 == device && line.4 == what.id)
            {
                return Ok(before.0);
            }
            let anew = begins
                && state.group != what.group
                && what.change.as_ref().and_then(|c| c.replaces.as_deref())
                    == Some(state.group.as_str());
            if !anew && (state.group != what.group || state.epoch != what.epoch) {
                return Err(http(409, "STALE"));
            }
            let position = state.head + 1;
            room.log
                .push((position, now, what.bytes.clone(), device, what.id.clone()));
            room.state = Some(SealedState {
                group: what.group.clone(),
                epoch: if what.change.is_some() {
                    what.epoch + 1
                } else {
                    what.epoch
                },
                head: position,
                since: if anew { position } else { state.since },
            });
            if anew {
                for list in world.invitations.values_mut() {
                    list.retain(|one| one.conversation_id != conversation);
                }
            }
            if let Some(change) = &what.change
                && let Some(welcome) = &change.welcome
            {
                for d in &change.devices {
                    let list = world.invitations.entry(d.clone()).or_default();
                    list.retain(|one| one.conversation_id != conversation);
                    list.push(SealedInvitation {
                        conversation_id: conversation.into(),
                        position,
                        at: now,
                        bytes: welcome.clone(),
                    });
                }
            }
            Ok(position)
        }
    }

    #[derive(Default)]
    struct Seen {
        said: Plain<Vec<String>>,
        standing: Plain<Vec<SealedStanding>>,
        troubles: Plain<Vec<SealedTrouble>>,
        failed: Plain<Vec<(String, String)>>,
        plain: Plain<Vec<String>>,
    }

    impl Events for Seen {
        fn lines(&self, _: &str, lines: Vec<(i64, Entry)>, _: bool) {
            for (_, entry) in lines {
                if let EntryState::Said { text, .. } = entry.state {
                    self.said.lock().unwrap().push(text);
                }
            }
        }
        fn standing(&self, _: &str, standing: SealedStanding) {
            self.standing.lock().unwrap().push(standing);
        }
        fn trouble(&self, trouble: SealedTrouble) {
            self.troubles.lock().unwrap().push(trouble);
        }
        fn failed(&self, _: &str, nonce: &str, why: &str) {
            self.failed.lock().unwrap().push((nonce.into(), why.into()));
        }
        fn plain(&self, _: &str, text: &str, _: &str) {
            self.plain.lock().unwrap().push(text.into());
        }
    }

    impl Seen {
        fn last(&self) -> Option<SealedStanding> {
            self.standing.lock().unwrap().last().copied()
        }
        fn said(&self) -> Vec<String> {
            self.said.lock().unwrap().clone()
        }
        fn troubles(&self) -> Vec<SealedTrouble> {
            self.troubles.lock().unwrap().clone()
        }
    }

    struct Phone {
        courier: Courier<Door>,
        seen: Arc<Seen>,
    }

    fn now() -> i64 {
        1_000
    }

    async fn phone(server: &Server, user: &str) -> Phone {
        let rows = Arc::new(Plain::new(MemoryRows::default()));
        let device =
            Device::open_with(Box::new(rows), Arc::new(LocalKey::generate()), user).unwrap();
        let door = server.as_device(user, &device.id().device);
        let seen = Arc::new(Seen::default());
        let courier = Courier::new(device, door, seen.clone(), now);
        assert!(courier.register().await);
        courier.know(DM, true).await;
        Phone { courier, seen }
    }

    async fn texts(phone: &Phone) -> Vec<String> {
        phone
            .courier
            .page(DM, None)
            .await
            .into_iter()
            .filter_map(|(_, e)| match e.state {
                EntryState::Said { text, .. } => Some(text),
                _ => None,
            })
            .collect()
    }

    async fn pair() -> (Server, Phone, Phone) {
        let server = Server::default();
        server.room(DM, &["ada", "bora"]);
        let ada = phone(&server, "ada").await;
        let bora = phone(&server, "bora").await;
        ada.courier.begin(DM).await;
        bora.courier.settle(DM, true).await;
        (server, ada, bora)
    }

    #[tokio::test]
    async fn two_phones_begin_a_conversation_and_carry_messages_both_ways() {
        let (server, ada, bora) = pair().await;
        assert_eq!(ada.seen.last(), Some(SealedStanding::Active));
        assert_eq!(bora.seen.last(), Some(SealedStanding::Active));
        ada.courier.send(DM, "merhaba Bora", "n1").await;
        bora.courier.settle(DM, true).await;
        assert_eq!(bora.seen.said(), ["merhaba Bora"]);
        bora.courier.send(DM, "and back", "n2").await;
        ada.courier.settle(DM, true).await;
        assert_eq!(texts(&ada).await, ["merhaba Bora", "and back"]);
        // The server keeps no word of it.
        assert!(!server.readable(DM, "merhaba"));
        assert!(ada.courier.here(DM).await);
    }

    #[tokio::test]
    async fn edits_and_deletions_go_to_the_other_side() {
        let (_, ada, bora) = pair().await;
        ada.courier.send(DM, "typo", "n1").await;
        let id = ada
            .courier
            .page(DM, None)
            .await
            .into_iter()
            .find(|(_, e)| matches!(e.state, EntryState::Said { .. }))
            .unwrap()
            .1
            .id;
        ada.courier.edit(DM, &id, "fixed").await;
        bora.courier.settle(DM, true).await;
        assert_eq!(texts(&bora).await, ["fixed"]);
        ada.courier.remove(DM, &id).await;
        bora.courier.settle(DM, true).await;
        assert!(texts(&bora).await.is_empty());
        let deleted = bora
            .courier
            .page(DM, None)
            .await
            .into_iter()
            .any(|(_, e)| matches!(e.state, EntryState::Deleted));
        assert!(deleted);
    }

    #[tokio::test]
    async fn nobody_else_ready_means_nothing_is_begun_and_a_plain_conversation_stays_plain() {
        let server = Server::default();
        server.room(DM, &["ada", "bora"]);
        let ada = phone(&server, "ada").await;
        ada.courier.begin(DM).await;
        assert_eq!(ada.seen.troubles(), [SealedTrouble::NobodyReady]);
        assert!(!ada.courier.here(DM).await);
        // Not encrypted: the phone sends it as any other.
        ada.courier.send(DM, "plain words", "n1").await;
        assert_eq!(ada.seen.plain.lock().unwrap().clone(), ["plain words"]);
        ada.courier.settle(DM, false).await;
        assert_eq!(ada.seen.last(), Some(SealedStanding::Plain));
    }

    #[tokio::test]
    async fn a_second_phone_of_ada_is_outside_until_she_lets_it_in_by_its_code() {
        let (server, ada, bora) = pair().await;
        let second = phone(&server, "ada").await;
        second.courier.settle(DM, false).await;
        assert_eq!(second.seen.last(), Some(SealedStanding::Outside));
        // A message sent meanwhile is not sent readable.
        second.courier.send(DM, "too early", "s1").await;
        assert!(!server.readable(DM, "too early"));
        assert_eq!(second.seen.failed.lock().unwrap()[0].0, "s1");

        // Bora's side lets no device of Ada's in on its own.
        bora.courier.settle(DM, false).await;
        second.courier.settle(DM, false).await;
        assert_eq!(second.seen.last(), Some(SealedStanding::Outside));

        // A wrong code, then the right one, read off the second phone.
        ada.courier.admit("00000 0").await;
        assert_eq!(ada.seen.troubles(), [SealedTrouble::NoSuchDevice]);
        let code = second.courier.device_code().await;
        ada.courier.admit(&code).await;
        second.courier.settle(DM, true).await;
        assert_eq!(second.seen.last(), Some(SealedStanding::Active));
        ada.courier.send(DM, "to both", "n2").await;
        second.courier.settle(DM, true).await;
        bora.courier.settle(DM, true).await;
        assert!(second.seen.said().contains(&"to both".to_string()));
        assert!(bora.seen.said().contains(&"to both".to_string()));
    }

    #[tokio::test]
    async fn nothing_to_share_before_a_conversation_is_encrypted_here() {
        let server = Server::default();
        server.room(DM, &["ada", "bora"]);
        let ada = phone(&server, "ada").await;
        ada.courier.admit("12345 6").await;
        assert_eq!(ada.seen.troubles(), [SealedTrouble::NothingToShare]);
    }

    #[tokio::test]
    async fn a_lost_connection_keeps_the_message_and_it_goes_once_later() {
        let (server, ada, bora) = pair().await;
        server.down("append");
        ada.courier.send(DM, "later", "n1").await;
        assert_eq!(ada.seen.last(), Some(SealedStanding::Stopped));
        assert!(!server.readable(DM, "later"));
        ada.courier.settle(DM, false).await;
        assert_eq!(ada.seen.last(), Some(SealedStanding::Active));
        // The same nonce again is not a second message.
        ada.courier.send(DM, "later", "n1").await;
        bora.courier.settle(DM, true).await;
        assert_eq!(bora.seen.said(), ["later"]);
    }

    #[tokio::test]
    async fn a_phone_that_fell_too_far_behind_begins_anew_and_the_other_comes_in_again() {
        let (server, ada, bora) = pair().await;
        for i in 0..3 {
            ada.courier
                .send(DM, &format!("m{i}"), &format!("n{i}"))
                .await;
        }
        server.forget_up_to(DM, 3);
        bora.courier.settle(DM, true).await;
        assert_eq!(bora.seen.last(), Some(SealedStanding::Behind));
        bora.courier.restart(DM).await;
        assert_eq!(bora.seen.last(), Some(SealedStanding::Active));
        ada.courier.settle(DM, true).await;
        assert_eq!(ada.seen.last(), Some(SealedStanding::Replaced));
        ada.courier.rejoin(DM).await;
        assert_eq!(ada.seen.last(), Some(SealedStanding::Active));
        bora.courier.send(DM, "anew", "b1").await;
        ada.courier.settle(DM, true).await;
        assert!(ada.seen.said().contains(&"anew".to_string()));
    }

    #[tokio::test]
    async fn safety_codes_are_compared_and_marked() {
        let (_, ada, bora) = pair().await;
        let code = ada.courier.safety_code(DM, "bora").await.unwrap();
        assert_eq!(bora.courier.safety_code(DM, "ada").await.unwrap(), code);
        assert_eq!(ada.courier.trust(DM, "bora").await, Some(Trust::Unverified));
        ada.courier.decide(DM, "bora", &code, true).await;
        assert_eq!(ada.courier.trust(DM, "bora").await, Some(Trust::Verified));
        // A code that is not the present one is said to be so.
        ada.courier.decide(DM, "bora", "0000", true).await;
        assert_eq!(ada.seen.troubles(), [SealedTrouble::CodeChanged]);
    }

    #[tokio::test]
    async fn the_server_unreachable_when_sending_fails_the_message_with_its_reason() {
        let server = Server::default();
        server.room(DM, &["ada", "bora"]);
        let ada = phone(&server, "ada").await;
        server.down("conversation");
        ada.courier.send(DM, "x", "n1").await;
        assert_eq!(
            ada.seen.failed.lock().unwrap().clone(),
            [("n1".to_string(), "NOT_REACHED".to_string())]
        );
        assert!(pair_of("g1", false).is_none());
        assert_eq!(pair_of(DM, true).unwrap(), ["ada", "bora"]);
    }
}
