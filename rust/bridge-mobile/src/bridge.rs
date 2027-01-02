//! A person at a server: signing in, staying signed in, the live connection, and what is known.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bridge_net::{
    Api, ApiError, ChannelList, DmConversation, GroupDm, LoginOutcome, Message, MessagingEvent,
    Realtime, RealtimeEvent, Server, Session, User, messaging, random_id,
};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;

use crate::talk::{Letter, Page, Talk};
use crate::views::{
    Changed, ChannelRow, ChannelSection, Delivery, DirectRow, Link, Person, Place, ServerRow,
    TalkView,
};
use crate::{Trouble, server_address};

/// How long an answer over the live connection may take.
const T: Duration = Duration::from_secs(10);
const PAGE: u32 = 50;
/// What the server takes, in the units it counts in.
pub(crate) const LONGEST: usize = 2000;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error, uniffi::Error)]
pub enum VaultError {
    #[error("the vault of the system is closed")]
    Closed,
}

impl From<uniffi::UnexpectedUniFFICallbackError> for VaultError {
    fn from(_: uniffi::UnexpectedUniFFICallbackError) -> Self {
        VaultError::Closed
    }
}

/// The Keystore of Android, the Keychain of iOS. Nothing it is given may be written anywhere else.
#[uniffi::export(with_foreign)]
pub trait Vault: Send + Sync {
    fn read(&self, name: String) -> Result<Option<String>, VaultError>;
    fn write(&self, name: String, secret: String) -> Result<(), VaultError>;
    fn erase(&self, name: String) -> Result<(), VaultError>;
}

/// Told, on any thread, that something changed. It should only take note and return.
#[uniffi::export(with_foreign)]
pub trait Watcher: Send + Sync {
    fn changed(&self, what: Changed);
}

/// What came of a name and a password.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum Entered {
    In {
        me: Person,
    },
    /// A code is asked for now ([`Bridge::second_step`]).
    CodeWanted,
}

#[derive(Default)]
pub(crate) struct State {
    pub(crate) me: Option<User>,
    /// How this sign-in is called towards `bridge-net`.
    session: Option<String>,
    /// Of the first step, while a code is waited for.
    challenge: Option<String>,
    link: Option<Link>,
    /// Started with no network, on the grant of the last sign-in (`offline.rs`): read only until the server takes it.
    pub(crate) away: bool,
    pub(crate) servers: Vec<Server>,
    pub(crate) channels: HashMap<String, ChannelList>,
    pub(crate) directs: Vec<DmConversation>,
    pub(crate) groups: Vec<GroupDm>,
    pub(crate) talks: HashMap<String, Talk>,
    /// Which conversation is looked at.
    pub(crate) open: Option<Place>,
    pub(crate) line: Option<JoinHandle<()>>,
    /// The code this device shows to be let in by another (`pairing.rs`).
    pub(crate) pairing: Option<bridge_net::PairingOffer>,
    /// The code this device looked up to let another in, and the request it was bound to.
    pub(crate) looked: Option<(String, String)>,
    /// Friends, requests and blocked people, as last read (`people.rs`).
    pub(crate) people: crate::people::People,
    /// The world of a voice channel and its games (`play.rs`).
    pub(crate) play: crate::play::Play,
    /// Channels with something not read (`unread.rs`).
    pub(crate) unread: crate::unread::Unread,
}

pub(crate) struct Inner {
    pub(crate) api: Api,
    pub(crate) vault: Arc<dyn Vault>,
    pub(crate) watcher: Arc<dyn Watcher>,
    /// The name of the sign-in in the vault.
    kept: String,
    state: Mutex<State>,
    live: watch::Sender<Option<Arc<Realtime>>>,
    /// The app is in front of a person.
    awake: watch::Sender<bool>,
    /// The live connection is wanted: the app is in front, or a call goes on behind it (`call.rs`).
    pub(crate) keep: watch::Sender<bool>,
    /// What was heard lately, and whether a lost connection was said (crate::cues).
    cues: Mutex<(crate::cues::Gate, bool)>,
    /// What draws the world (`play.rs`); apart from the state, so that drawing holds nothing up.
    pub(crate) painter: Mutex<crate::play::Painter>,
    /// Encrypted conversations (`sealed_phone.rs`); apart from the state, which their steps outlast.
    pub(crate) sealed: Mutex<crate::sealed_phone::Home>,
    /// The voice call (`call.rs`); apart from the state, since the microphone and the speaker reach it all the time.
    pub(crate) calls: Mutex<crate::call::Calls>,
    /// A call between two people (`ring.rs`).
    pub(crate) rings: Mutex<crate::ring::Rings>,
    /// What the phone keeps of its conversations (`kept.rs`).
    pub(crate) history: Mutex<Option<Arc<bridge_core::store::EncryptedLocalStore>>>,
    /// The page being written (`page_edit.rs`), held across its sends, and what a screen reads of it.
    pub(crate) pages: tokio::sync::Mutex<Option<crate::page_edit::Editing>>,
    page_view: Mutex<Option<crate::page_edit::PageEditView>>,
}

/// One server, and whoever is signed in there.
#[derive(uniffi::Object)]
pub struct Bridge(Arc<Inner>);

impl std::fmt::Debug for Bridge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Bridge")
            .field("at", &self.0.api.base())
            .finish_non_exhaustive()
    }
}

fn now() -> f64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(0.0, |d| d.as_millis() as f64)
}

pub(crate) fn pause(attempt: u32) -> Duration {
    Duration::from_secs(1 << attempt.min(5))
}

impl State {
    pub(crate) fn directs(&self) -> &[DmConversation] {
        &self.directs
    }

    pub(crate) fn groups(&self) -> &[GroupDm] {
        &self.groups
    }
}

impl Inner {
    pub(crate) fn page_view(&self) -> MutexGuard<'_, Option<crate::page_edit::PageEditView>> {
        self.page_view
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn tell(&self, what: Changed) {
        self.watcher.changed(what);
    }

    /// Longest the words of a notice shown behind other apps are, as a pushed one's.
    const NOTICE_WORDS: usize = 200;

    /// A message for this person while the app is behind others ([`Changed::Notice`]).
    fn notice_behind(&self, place: &Place, message: &bridge_net::Message) {
        let data: std::collections::HashMap<String, String> = match place {
            Place::Direct { user_id, .. } => [("type", "dm"), ("fromUserId", user_id.as_str())]
                .into_iter()
                .map(|(k, v)| (k.to_owned(), v.to_owned()))
                .collect(),
            Place::Group { group_id } => [("type", "gdm"), ("groupId", group_id.as_str())]
                .into_iter()
                .map(|(k, v)| (k.to_owned(), v.to_owned()))
                .collect(),
            Place::Channel { .. } => return,
        };
        let sealed = self.state().talks.get(place.id()).is_some_and(|t| t.sealed);
        let words = if sealed {
            String::new()
        } else {
            message
                .content
                .trim()
                .chars()
                .take(Self::NOTICE_WORDS)
                .collect()
        };
        self.tell(Changed::Notice {
            from: message.author_name.clone(),
            words,
            data,
        });
    }

    /// A sound, when the app is in front and the last ones allow it.
    fn cue(&self, cue: crate::Cue, from: String) {
        if !*self.awake.borrow() {
            return;
        }
        let may = self
            .cues
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .0
            .may(cue, std::time::Instant::now());
        if may {
            self.tell(Changed::Sound { cue, from });
        }
    }

    /// The connection is gone: a sound once it stays away, and another when it is back.
    fn cue_lost(self: &Arc<Self>) {
        let this = self.clone();
        crate::spawn(async move {
            tokio::time::sleep(crate::cues::LOST_AFTER).await;
            if this.state().link != Some(Link::Offline) {
                return;
            }
            let fresh = !std::mem::replace(
                &mut this.cues.lock().unwrap_or_else(PoisonError::into_inner).1,
                true,
            );
            if fresh {
                this.cue(crate::Cue::ConnectLost, String::new());
            }
        });
    }

    fn cue_back(&self) {
        let said = std::mem::take(&mut self.cues.lock().unwrap_or_else(PoisonError::into_inner).1);
        if said {
            self.cue(crate::Cue::ConnectBack, String::new());
        }
    }

    /// Whether the connection is wanted, after the app went in front or behind, or a call began or ended.
    pub(crate) fn kept_up(&self) {
        let keep = *self.awake.borrow() || self.call_channel().is_some() || self.ringing();
        self.keep
            .send_if_modified(|now| std::mem::replace(now, keep) != keep);
    }

    pub(crate) fn session(&self) -> Result<String, Trouble> {
        let state = self.state();
        match (&state.session, state.away) {
            (Some(session), _) => Ok(session.clone()),
            // Started with no network: nothing is done on the server until it takes the sign-in again.
            (None, true) => Err(Trouble::Offline),
            (None, false) => Err(Trouble::SignedOut),
        }
    }

    /// The name of the sign-in in the vault.
    pub(crate) fn kept_name(&self) -> String {
        self.kept.clone()
    }

    pub(crate) fn me(&self) -> String {
        let state = self.state();
        state
            .me
            .as_ref()
            .map(|me| me.id.clone())
            .unwrap_or_default()
    }

    pub(crate) fn live(&self) -> Result<Arc<Realtime>, Trouble> {
        let online = self.state().link == Some(Link::Online);
        self.live
            .borrow()
            .clone()
            .filter(|_| online)
            .ok_or(Trouble::Offline)
    }

    pub(crate) fn link(&self, link: Link) {
        let old = self.state().link.replace(link);
        if old != Some(link) {
            self.tell(Changed::Link { link });
        }
    }

    /// Changes one conversation, and says so when `change` says there is something to see.
    fn talk(&self, place: &Place, change: impl FnOnce(&mut Talk) -> bool) {
        let new = change(self.state().talks.entry(place.id().into()).or_default());
        if new {
            self.tell(Changed::Talk {
                place: place.clone(),
            });
        }
    }

    /// Changes every conversation that is known here: an edit does not say where it belongs.
    fn talks(&self, change: impl Fn(&mut Talk) -> bool) {
        let mut state = self.state();
        let hit = state
            .talks
            .iter_mut()
            .filter_map(|(id, talk)| change(talk).then(|| id.clone()));
        let hit: Vec<String> = hit.collect();
        let places: Vec<Place> = hit.iter().filter_map(|id| state.place(id)).collect();
        drop(state);
        for place in places {
            self.tell(Changed::Talk { place });
        }
    }

    /// An answer that says the sign-in is over ends it here as well.
    pub(crate) fn heard<T>(&self, answer: bridge_net::Result<T>) -> Result<T, Trouble> {
        answer.map_err(|e| {
            if matches!(e, ApiError::SessionEnded) {
                self.over();
            }
            e.into()
        })
    }

    /// The server took the sign-in back.
    pub(crate) fn over(&self) {
        let _ = self.vault.erase(self.kept.clone());
        self.forget_grant();
        self.close_kept(true);
        if self.forget() {
            self.tell(Changed::SignedOut);
        }
    }

    /// Nothing of the person stays in memory. Whether somebody was signed in.
    pub(crate) fn forget(&self) -> bool {
        // The device's file stays sealed on the phone; only the courier of this sign-in goes.
        self.home().courier = None;
        self.call_gone();
        self.ring_gone();
        self.close_kept(false);
        let old = std::mem::take(&mut *self.state());
        let live = self.live.send_replace(None);
        if let Some(line) = old.line {
            line.abort();
        }
        if let Some(live) = live {
            crate::spawn(async move { live.disconnect().await });
        }
        old.session.is_some() || old.away
    }

    pub(crate) fn enter(self: &Arc<Self>, session: Session) -> Person {
        let person = Person::from(&session.user);
        self.forget();
        {
            let mut state = self.state();
            state.me = Some(session.user);
            state.session = Some(session.token.clone());
            state.line = Some(crate::spawn(hold(Arc::downgrade(self), session.token)));
        }
        self.open_sealed();
        self.open_kept();
        self.keep_grant();
        person
    }

    async fn servers(&self) -> Result<(), Trouble> {
        let session = self.session()?;
        let servers = self.heard(self.api.servers(&session).await)?;
        self.keep_servers(&servers);
        self.state().servers = servers;
        self.tell(Changed::Servers);
        Ok(())
    }

    async fn directs(&self) -> Result<(), Trouble> {
        let session = self.session()?;
        let both = tokio::try_join!(self.api.dm_list(&session), self.api.gdm_list(&session));
        let (directs, groups) = self.heard(both)?;
        self.keep_directs(&directs, &groups);
        {
            let mut state = self.state();
            for (id, sealed) in directs.iter().map(|d| (&d.id, d.encrypted)) {
                state.talks.entry(id.clone()).or_default().sealed = sealed;
            }
            for (id, sealed) in groups.iter().map(|g| (&g.id, g.encrypted)) {
                state.talks.entry(id.clone()).or_default().sealed = sealed;
            }
            (state.directs, state.groups) = (directs, groups);
        }
        self.tell(Changed::Directs);
        Ok(())
    }

    async fn channels(&self, server_id: &str) -> Result<(), Trouble> {
        let session = self.session()?;
        let list = self.heard(self.api.channel_list(&session, server_id).await)?;
        self.keep_channels(server_id, &list);
        self.state().channels.insert(server_id.into(), list);
        self.tell(Changed::Channels {
            server_id: server_id.into(),
        });
        // What is new in these channels is heard from now on, and what came before is read from the server.
        if let Ok(rt) = self.live() {
            let _ = rt.watch_server(server_id).await;
        }
        let _ = self.unread_snapshot().await;
        Ok(())
    }

    pub(crate) async fn page(&self, place: &Place, older: bool) -> Result<(), Trouble> {
        let session = match self.session() {
            Ok(session) => session,
            // Started with no network: what this phone kept of it, said to be as it was then.
            Err(Trouble::Offline) => {
                let kept = if older {
                    vec![]
                } else {
                    self.kept_messages(place)
                };
                let me = self.me();
                self.talk(place, |talk| {
                    talk.loading = false;
                    if !older {
                        talk.show_kept(&kept, &me);
                    }
                    talk.trouble = Some(Trouble::Offline);
                    true
                });
                return Err(Trouble::Offline);
            }
            Err(trouble) => return Err(trouble),
        };
        let mut from = None;
        let mut begun = false;
        self.talk(place, |talk| {
            begun = !talk.loading && (!older || talk.older);
            if begun {
                talk.loading = true;
                talk.trouble = None;
                from = Some((talk.cursor().map(str::to_string), talk.before()));
            }
            begun
        });
        let Some((cursor, before)) = from.filter(|_| begun) else {
            return Ok(());
        };
        let (cursor, before) = if older {
            (cursor, before)
        } else {
            (None, None)
        };
        let got = match place {
            Place::Channel { channel_id, .. } => {
                let page = self
                    .api
                    .messages(&session, channel_id, PAGE, cursor.as_deref());
                page.await.map(|page| Page {
                    more: page.has_more,
                    cursor: page.older_cursor().map(str::to_string),
                    messages: page.messages,
                })
            }
            Place::Direct { dm_id, .. } => {
                let all = self.api.dm_messages(&session, dm_id, PAGE, before.as_ref());
                all.await.map(whole)
            }
            Place::Group { group_id } => {
                let all = self
                    .api
                    .gdm_messages(&session, group_id, PAGE, before.as_ref());
                all.await.map(whole)
            }
        };
        let got = self.heard(got);
        let me = self.me();
        let answer = got.as_ref().map(drop).map_err(Clone::clone);
        match &got {
            Ok(page) if !older => self.keep_page(place, &page.messages),
            _ => {}
        }
        // Nothing from the server: what this phone kept of it, said to be as it was then.
        let kept = match &got {
            Err(_) if !older => self.kept_messages(place),
            _ => vec![],
        };
        self.talk(place, |talk| {
            talk.loading = false;
            match got {
                Ok(page) => talk.page(page, older, &me),
                Err(trouble) => {
                    talk.show_kept(&kept, &me);
                    talk.trouble = Some(trouble);
                }
            }
            true
        });
        answer
    }

    /// Goes into the rooms of a conversation, so that what happens in it is heard.
    async fn attend(&self, rt: &Realtime, place: &Place) -> bridge_net::Result<()> {
        match place {
            Place::Channel { channel_id, .. } => rt.join_channel(channel_id).await,
            Place::Direct { dm_id, .. } => {
                rt.dm_join(dm_id).await?;
                rt.dm_read(dm_id).await
            }
            Place::Group { group_id } => {
                rt.gdm_join(group_id).await?;
                rt.gdm_read(group_id).await
            }
        }
    }

    pub(crate) async fn deliver(&self, place: &Place, letter: Letter) -> Result<(), Trouble> {
        let sent = self.carry(place, &letter).await;
        let me = self.me();
        self.talk(place, |talk| match &sent {
            Ok(Sent::As(id)) => {
                talk.acknowledged(&letter.nonce, id);
                true
            }
            Ok(Sent::Echo(message)) => {
                talk.arrived(message, &me);
                true
            }
            // The same nonce again is the same message: the server does not write it twice.
            Err(why) if why.passes() => talk.delivery(&letter.nonce, Delivery::Waiting),
            Err(why) => talk.delivery(&letter.nonce, Delivery::Failed { why: why.clone() }),
        });
        sent.map(drop)
    }

    async fn carry(&self, place: &Place, letter: &Letter) -> Result<Sent, Trouble> {
        let rt = self.live()?;
        let Letter {
            nonce,
            words,
            answers,
        } = letter;
        Ok(match place {
            Place::Channel {
                server_id,
                channel_id,
            } => {
                let ack = Some(nonce.clone());
                let sent =
                    rt.answer_message(server_id, channel_id, words, answers.as_deref(), ack, T);
                Sent::As(self.heard(sent.await)?.message_id)
            }
            Place::Direct { user_id, .. } => Sent::Echo(Box::new(
                self.heard(rt.dm_send(user_id, words, nonce, T).await)?,
            )),
            Place::Group { group_id } => Sent::Echo(Box::new(
                self.heard(rt.gdm_send(group_id, words, nonce, T).await)?,
            )),
        })
    }

    /// The connection is there (again): what was missed, and what waited for it.
    async fn caught_up(self: Arc<Self>) {
        // The sign-in may have been renewed since: the grant follows it.
        self.keep_grant();
        let _ = tokio::join!(self.servers(), self.directs(), self.unread_snapshot());
        let open = self.state().open.clone();
        if let Some(place) = open {
            if let Ok(rt) = self.live() {
                let _ = self.attend(&rt, &place).await;
            }
            let _ = self.page(&place, false).await;
        }
        let waiting: Vec<(Place, Vec<String>)> = {
            let state = self.state();
            let all = state.talks.iter().map(|(id, talk)| (id, talk.waiting()));
            let some = all.filter(|(_, waiting)| !waiting.is_empty());
            some.filter_map(|(id, waiting)| Some((state.place(id)?, waiting)))
                .collect()
        };
        for (place, nonces) in waiting {
            for nonce in nonces {
                if self.again(&place, &nonce).await == Err(Trouble::Offline) {
                    return;
                }
            }
        }
    }

    async fn again(&self, place: &Place, nonce: &str) -> Result<(), Trouble> {
        let mut letter = None;
        self.talk(place, |talk| {
            letter = talk.letter(nonce);
            talk.delivery(nonce, Delivery::Sending)
        });
        match letter {
            Some(letter) => self.deliver(place, letter).await,
            None => Err(Trouble::Gone),
        }
    }

    fn event(self: &Arc<Self>, event: RealtimeEvent) {
        match event {
            RealtimeEvent::Authenticated { generation } => {
                self.link(Link::Online);
                self.cue_back();
                if generation > 1 {
                    // The server forgot the voice room and the world with the old socket.
                    self.call_lost();
                    self.ring_lost();
                    self.play_lost();
                    crate::spawn(self.clone().caught_up());
                }
            }
            RealtimeEvent::Disconnected { .. } => {
                self.link(Link::Offline);
                self.cue_lost();
                self.call_lost();
                self.ring_lost();
                self.play_lost();
            }
            RealtimeEvent::SessionEnded => self.over(),
            RealtimeEvent::MessageNew(message) => {
                let place = message.server_id.clone().map(|server_id| Place::Channel {
                    server_id,
                    channel_id: message.channel_id.clone(),
                });
                let place = place.or_else(|| self.state().place(&message.channel_id));
                if let Some(place) = place {
                    self.arrived(&place, &message);
                }
            }
            RealtimeEvent::Other { event, payload } => {
                self.call_event(&event, &payload);
                self.stage_event(&event, &payload);
                self.sound_event(&event, &payload);
                self.ring_event(&event, &payload);
                // A page being written hears what others typed in it; the lists of pages hear it as well, below.
                if event == "channel:pages" {
                    self.page_event(&payload);
                }
                if event.starts_with("world:") {
                    self.world_event(&event, &payload);
                } else if let Some(event) = messaging::classify(&event, &payload) {
                    self.message_event(event);
                } else if event == "e2ee:log" {
                    // Something new in an encrypted conversation: it is fetched, so a lost note loses nothing.
                    let id = payload
                        .get("conversationId")
                        .and_then(|id| id.as_str())
                        .unwrap_or_default();
                    if let Some(place) = self.place_of(id) {
                        self.state().talks.entry(id.into()).or_default().sealed = true;
                        let this = self.clone();
                        crate::spawn(async move { this.settle_sealed(&place, true).await });
                    }
                } else if event.starts_with("server:") || event == "me:changed" {
                    let this = self.clone();
                    crate::spawn(async move { this.servers().await });
                } else if event == "channel:activity" {
                    self.channel_activity(&payload);
                } else if event == "channel:page-caret" {
                    self.page_caret_event(&payload);
                } else if event.starts_with("channel:") {
                    let server = payload.get("serverId").and_then(|id| id.as_str());
                    let known = |id: &&str| self.state().channels.contains_key(*id);
                    if let Some(server) = server.filter(known).map(str::to_string) {
                        let this = self.clone();
                        crate::spawn(async move { this.channels(&server).await });
                    }
                }
            }
        }
    }

    fn arrived(&self, place: &Place, message: &Message) {
        let me = self.me();
        let mut here = false;
        self.talk(place, |talk| {
            // One that was never opened is loaded whole when it is.
            here = talk.loaded || talk.loading;
            if here {
                talk.arrived(message, &me);
            }
            here
        });
        if here {
            self.keep_message(place, message);
        }
    }

    fn message_event(self: &Arc<Self>, event: MessagingEvent) {
        let me = self.me();
        match event {
            MessagingEvent::Dm(message) | MessagingEvent::Group(message) => {
                let id = message.dm_id.as_ref().or(message.group_id.as_ref());
                let place = id.and_then(|id| self.state().place(id));
                let Some(place) = place else {
                    // A conversation new to this phone: the list is read again, and the message is then taken as
                    // any other (its sound and its notice), once.
                    let this = self.clone();
                    let id = id.cloned();
                    crate::spawn(async move {
                        let _ = this.directs().await;
                        let known = id.is_some_and(|id| this.state().place(&id).is_some());
                        if known {
                            this.message_event(MessagingEvent::Dm(message));
                        }
                    });
                    return;
                };
                self.arrived(&place, &message);
                let looked_at = self.state().open.as_ref() == Some(&place) && *self.awake.borrow();
                let mine = message.author_id.as_deref() == Some(&me);
                self.state()
                    .direct_news(&place, message.created_at, !mine && !looked_at);
                self.tell(Changed::Directs);
                if !mine && !looked_at {
                    let from = message.author_name.clone();
                    self.cue(crate::Cue::Message, from);
                }
                if !mine && !*self.awake.borrow() {
                    self.notice_behind(&place, &message);
                }
                if looked_at
                    && !mine
                    && let Ok(rt) = self.live()
                {
                    crate::spawn(async move {
                        let _ = match &place {
                            Place::Direct { dm_id, .. } => rt.dm_read(dm_id).await,
                            Place::Group { group_id } => rt.gdm_read(group_id).await,
                            Place::Channel { .. } => Ok(()),
                        };
                    });
                }
            }
            MessagingEvent::Edited(message) => self.talks(|talk| talk.edited(&message, &me)),
            MessagingEvent::Deleted { id } => self.talks(|talk| talk.gone(&id)),
            MessagingEvent::Reaction {
                message_id,
                reactions,
            }
            | MessagingEvent::DmReaction {
                message_id,
                reactions,
                ..
            } => {
                self.talks(|talk| talk.reacted(&message_id, &reactions, &me));
            }
            MessagingEvent::GroupCreated(_)
            | MessagingEvent::GroupUpdated(_)
            | MessagingEvent::GroupRemoved { .. } => {
                let this = self.clone();
                crate::spawn(async move { this.directs().await });
            }
            _ => {}
        }
    }
}

enum Sent {
    As(String),
    Echo(Box<Message>),
}

/// A page of a direct conversation does not say whether there is more: a full one means it.
fn whole(messages: Vec<Message>) -> Page {
    Page {
        more: messages.len() >= PAGE as usize,
        cursor: None,
        messages,
    }
}

impl State {
    pub(crate) fn place(&self, id: &str) -> Option<Place> {
        if let Some(open) = self.open.as_ref().filter(|open| open.id() == id) {
            return Some(open.clone());
        }
        if let Some(direct) = self.directs.iter().find(|d| d.id == id) {
            return DirectRow::person(direct).map(|row| row.place);
        }
        if self.groups.iter().any(|g| g.id == id) {
            return Some(Place::Group {
                group_id: id.into(),
            });
        }
        let mut channels = self.channels.iter();
        let has = |list: &ChannelList| list.channels.iter().any(|c| c.id == id);
        channels
            .find(|(_, list)| has(list))
            .map(|(server_id, _)| Place::Channel {
                server_id: server_id.clone(),
                channel_id: id.into(),
            })
    }

    fn direct_news(&mut self, place: &Place, at: f64, unread: bool) {
        let more = u64::from(unread);
        if let Some(d) = self.directs.iter_mut().find(|d| d.id == place.id()) {
            d.last_message_at = at;
            d.unread_count += more;
        }
        if let Some(g) = self.groups.iter_mut().find(|g| g.id == place.id()) {
            g.last_message_at = at;
            g.unread_count += more;
        }
    }

    /// Servers whose channels were listed, to be told when what is unread changes.
    pub(crate) fn listed_servers(&self) -> Vec<String> {
        self.channels.keys().cloned().collect()
    }

    fn direct_read(&mut self, place: &Place) {
        let directs = self.directs.iter_mut().filter(|d| d.id == place.id());
        directs.for_each(|d| d.unread_count = 0);
        let groups = self.groups.iter_mut().filter(|g| g.id == place.id());
        groups.for_each(|g| g.unread_count = 0);
    }
}

/// Holds the live connection for as long as somebody is signed in and the app is looked at.
async fn hold(inner: Weak<Inner>, session: String) {
    let Some(mut awake) = inner.upgrade().map(|inner| inner.keep.subscribe()) else {
        return;
    };
    let mut attempt = 0;
    loop {
        let gone = awake.wait_for(|awake| *awake).await.is_err();
        if gone {
            return;
        }
        let Some(this) = inner.upgrade() else { return };
        if attempt == 0 {
            this.link(Link::Connecting);
        }
        match Realtime::connect_session(&this.api, &session, T).await {
            Ok((rt, events)) => {
                attempt = 0;
                let rt = Arc::new(rt);
                this.live.send_replace(Some(rt.clone()));
                this.link(Link::Online);
                crate::spawn(this.clone().caught_up());
                drop(this);
                follow(&inner, &rt, events, &mut awake, &session).await;
                rt.disconnect().await;
                let Some(this) = inner.upgrade() else { return };
                this.live.send_replace(None);
                this.link(if *awake.borrow() {
                    Link::Offline
                } else {
                    Link::Resting
                });
            }
            Err(ApiError::SessionEnded) => return this.over(),
            Err(_) => {
                this.link(Link::Offline);
                drop(this);
                attempt += 1;
                // Put aside and taken up again, it does not wait for the rest of a long pause.
                let _ = tokio::time::timeout(pause(attempt), awake.changed()).await;
            }
        }
    }
}

/// Until the app is put aside or the connection is gone for good.
async fn follow(
    inner: &Weak<Inner>,
    rt: &Realtime,
    mut events: mpsc::UnboundedReceiver<RealtimeEvent>,
    awake: &mut watch::Receiver<bool>,
    session: &str,
) {
    let Some(api) = inner.upgrade().map(|this| this.api.clone()) else {
        return;
    };
    let mut known = api.fresh(session).await.unwrap_or_default();
    loop {
        // A server whose tokens end at once is not asked without a pause.
        let left = api.good_for(session).unwrap_or(Duration::from_secs(600));
        tokio::select! {
            event = events.recv() => match (event, inner.upgrade()) {
                (Some(event), Some(this)) => this.event(event),
                _ => return,
            },
            () = async { drop(awake.wait_for(|awake| !*awake).await) } => return,
            _ = tokio::time::sleep(left.max(Duration::from_secs(5))) => {
                match api.fresh(session).await {
                    Ok(token) if token != known => {
                        // Refused or lost: the connection ends with its token and comes back with this one.
                        let _ = rt.renew(&token, T).await;
                        known = token;
                    }
                    Err(ApiError::SessionEnded) => {
                        if let Some(this) = inner.upgrade() {
                            this.over();
                        }
                        return;
                    }
                    _ => {}
                }
            }
        }
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    #[uniffi::constructor]
    pub fn new(
        address: String,
        vault: Arc<dyn Vault>,
        watcher: Arc<dyn Watcher>,
    ) -> Result<Arc<Self>, Trouble> {
        let address = server_address(address)?;
        let api = Api::new(&address).map_err(|_| Trouble::BadAddress)?;
        let kept = format!("sign-in {address}");
        let (safe, name) = (vault.clone(), kept.clone());
        api.keep_sign_in(Arc::new(move |cookie| {
            // Not kept, the person signs in again next time; there is no weaker place for it.
            let _ = match cookie {
                Some(cookie) => safe.write(name.clone(), cookie.to_string()),
                None => safe.erase(name.clone()),
            };
        }));
        Ok(Arc::new(Bridge(Arc::new(Inner {
            api,
            vault,
            watcher,
            kept,
            state: Mutex::default(),
            live: watch::Sender::new(None),
            awake: watch::Sender::new(true),
            keep: watch::Sender::new(true),
            cues: Mutex::default(),
            painter: Mutex::default(),
            sealed: Mutex::default(),
            calls: Mutex::default(),
            rings: Mutex::default(),
            history: Mutex::default(),
            pages: tokio::sync::Mutex::default(),
            page_view: Mutex::default(),
        }))))
    }

    pub fn address(&self) -> String {
        self.0.api.base().to_string()
    }

    /// Goes on as whoever was signed in the last time; `None` when nobody was, or the server does
    /// not take it any more. `Offline` leaves the sign-in where it is.
    pub async fn resume(&self) -> Result<Option<Person>, Trouble> {
        let kept = self.0.vault.read(self.0.kept.clone());
        let Some(cookie) = kept.map_err(|_| Trouble::VaultClosed)? else {
            return Ok(None);
        };
        match self.0.api.resume(&cookie).await {
            Ok(session) => Ok(Some(self.0.enter(session))),
            Err(ApiError::SessionEnded) => {
                let _ = self.0.vault.erase(self.0.kept.clone());
                self.0.forget_grant();
                Ok(None)
            }
            Err(e) => {
                let trouble = Trouble::from(e);
                // No network: the lists and conversations kept here, read only, where the grant allows it.
                if trouble == Trouble::Offline
                    && let Ok(person) = self.0.enter_offline(&cookie)
                {
                    return Ok(Some(person));
                }
                Err(trouble)
            }
        }
    }

    pub async fn sign_in(&self, name: String, password: String) -> Result<Entered, Trouble> {
        let answer = self.0.api.login(name.trim(), &password).await;
        match answer.map_err(|e| Trouble::signing_in(&e))? {
            LoginOutcome::Authenticated(session) => Ok(Entered::In {
                me: self.0.enter(session),
            }),
            LoginOutcome::TwoFactorRequired { temp_token } => {
                self.0.state().challenge = Some(temp_token);
                Ok(Entered::CodeWanted)
            }
        }
    }

    /// A code of the authenticator app, or one of the recovery codes.
    pub async fn second_step(&self, code: String) -> Result<Person, Trouble> {
        let challenge = self
            .0
            .state()
            .challenge
            .clone()
            .ok_or(Trouble::CodeExpired)?;
        match self.0.api.two_factor_check(&challenge, &code).await {
            Ok(session) => Ok(self.0.enter(session)),
            Err(e) => {
                let trouble = Trouble::from(e);
                if trouble == Trouble::CodeExpired {
                    self.0.state().challenge = None;
                }
                Err(trouble)
            }
        }
    }

    /// Here at once, and on the server. Without a connection the server learns of it when the
    /// refresh cookie runs out; nothing of it is left on this device.
    pub async fn sign_out(&self) -> Result<(), Trouble> {
        if self.0.state().away {
            // Started with no network: here only; the server ends the sign-in when it runs out.
            self.0.close_kept(true);
            self.0.forget();
            self.0.forget_grant();
            return self
                .0
                .vault
                .erase(self.0.kept.clone())
                .map_err(|_| Trouble::VaultClosed);
        }
        let session = self.0.session()?;
        self.0.forget_grant();
        self.0.close_kept(true);
        self.0.forget();
        let erased = self.0.vault.erase(self.0.kept.clone());
        let told = self.0.api.sign_out(&session).await;
        erased.map_err(|_| Trouble::VaultClosed)?;
        Ok(told?)
    }

    /// Here and on every other device of the account. The server ends every session first; without an
    /// answer from it nothing has ended, and this phone stays signed in so that it can be tried again.
    pub async fn sign_out_everywhere(&self) -> Result<(), Trouble> {
        let session = self.0.session()?;
        self.0
            .heard(self.0.api.sign_out_everywhere(&session).await)?;
        self.0.forget_grant();
        self.0.close_kept(true);
        self.0.forget();
        self.0
            .vault
            .erase(self.0.kept.clone())
            .map_err(|_| Trouble::VaultClosed)
    }

    pub fn me(&self) -> Option<Person> {
        self.0.state().me.as_ref().map(Person::from)
    }

    pub fn link(&self) -> Link {
        self.0.state().link.unwrap_or(Link::Resting)
    }

    /// Whether the app is in front. Behind others it has no live connection and uses no battery;
    /// pushed notices say what happens meanwhile.
    pub fn awake(&self, awake: bool) {
        self.0
            .awake
            .send_if_modified(|now| std::mem::replace(now, awake) != awake);
        self.0.kept_up();
    }

    pub async fn load_servers(&self) -> Result<(), Trouble> {
        self.0.servers().await?;
        // Which of them have something not read; a server that cannot tell leaves none marked.
        let _ = self.0.unread_snapshot().await;
        Ok(())
    }

    /// Joins the server of an invite, typed as its code or pasted as its link, as the desktop does;
    /// gives the server's id, and the list of servers is read again.
    pub async fn join_by_invite(&self, typed: String) -> Result<String, Trouble> {
        // What cannot be a code is no invite there, as the server says of a code it does not know.
        let code = invite_code(&typed).ok_or(Trouble::Gone)?;
        let session = self.0.session()?;
        let server = self.0.heard(self.0.api.use_invite(&session, &code).await)?;
        let id = server
            .get("_id")
            .or_else(|| server.get("id"))
            .and_then(serde_json::Value::as_str)
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .ok_or(Trouble::Unexpected)?;
        self.0.servers().await?;
        Ok(id)
    }

    pub fn servers(&self) -> Vec<ServerRow> {
        let state = self.0.state();
        let me = state.me.as_ref().map(|me| me.id.as_str());
        state
            .servers
            .iter()
            .map(|s| ServerRow::of(s, me, state.unread.server_has(&s.id)))
            .collect()
    }

    pub async fn load_channels(&self, server_id: String) -> Result<(), Trouble> {
        self.0.channels(&server_id).await
    }

    pub fn channels(&self, server_id: String) -> Vec<ChannelSection> {
        let state = self.0.state();
        let mut sections: Vec<ChannelSection> = vec![];
        for channel in state
            .channels
            .get(&server_id)
            .iter()
            .flat_map(|list| &list.channels)
        {
            if sections.last().is_none_or(|s| s.heading != channel.section) {
                sections.push(ChannelSection {
                    heading: channel.section.clone(),
                    channels: vec![],
                });
            }
            let row = ChannelRow {
                id: channel.id.clone(),
                name: channel.name.clone(),
                kind: channel.kind.clone(),
                topic: channel.topic.clone().filter(|topic| !topic.is_empty()),
                writes: channel.is_text() && !channel.is_forum(),
                unread: state.unread.has(&channel.id),
            };
            if let Some(section) = sections.last_mut() {
                section.channels.push(row);
            }
        }
        sections
    }

    pub async fn load_directs(&self) -> Result<(), Trouble> {
        self.0.directs().await
    }

    /// Direct conversations and groups, the one with the newest message first.
    pub fn directs(&self) -> Vec<DirectRow> {
        let state = self.0.state();
        let people = state.directs.iter().filter_map(DirectRow::person);
        let mut rows: Vec<DirectRow> = people
            .chain(state.groups.iter().map(DirectRow::group))
            .collect();
        rows.sort_by(|a, b| b.last_at.total_cmp(&a.last_at));
        rows
    }

    /// Look at a conversation: what is known of it is there at once, the newest page follows.
    pub async fn open(&self, place: Place) -> Result<(), Trouble> {
        let old = {
            let mut state = self.0.state();
            let old = state
                .open
                .replace(place.clone())
                .filter(|old| *old != place);
            if let Some(talk) = old.as_ref().and_then(|old| state.talks.get_mut(old.id())) {
                talk.put_away();
            }
            state.direct_read(&place);
            drop(state);
            self.0.remember_place(&place);
            let mut state = self.0.state();
            let read = match &place {
                Place::Channel {
                    channel_id,
                    server_id,
                } => state.unread.read(channel_id).then(|| server_id.clone()),
                _ => None,
            };
            (old, read)
        };
        let (old, read) = old;
        if let Some(server_id) = read {
            self.0.tell(Changed::Channels { server_id });
        }
        self.0.tell(Changed::Directs);
        if let Ok(rt) = self.0.live() {
            if let Some(Place::Channel { channel_id, .. }) = &old {
                let _ = rt.leave_channel(channel_id).await;
            }
            let _ = self.0.attend(&rt, &place).await;
        }
        self.0.page(&place, false).await?;
        self.seen(&place).await;
        if self
            .0
            .state()
            .talks
            .get(place.id())
            .is_some_and(|t| t.sealed)
        {
            self.0.settle_sealed(&place, false).await;
        }
        Ok(())
    }

    /// No conversation is looked at.
    pub async fn leave(&self) {
        let old = {
            let mut state = self.0.state();
            let old = state.open.take();
            if let Some(talk) = old.as_ref().and_then(|old| state.talks.get_mut(old.id())) {
                talk.put_away();
            }
            old
        };
        if let (Some(Place::Channel { channel_id, .. }), Ok(rt)) = (old, self.0.live()) {
            let _ = rt.leave_channel(&channel_id).await;
        }
    }

    pub fn talk(&self, place: Place) -> TalkView {
        let state = self.0.state();
        state
            .talks
            .get(place.id())
            .map(Talk::view)
            .unwrap_or_default()
    }

    pub async fn load_older(&self, place: Place) -> Result<(), Trouble> {
        self.0.page(&place, true).await
    }

    /// In the conversation at once, and out as soon as there is a connection.
    pub async fn send(
        &self,
        place: Place,
        words: String,
        answers: Option<String>,
    ) -> Result<(), Trouble> {
        let words = words.trim().to_string();
        if words.is_empty() {
            return Ok(());
        }
        if words.encode_utf16().count() > LONGEST {
            return Err(Trouble::TooLong);
        }
        let letter = Letter {
            nonce: random_id("phone"),
            words,
            answers,
        };
        {
            let mut state = self.0.state();
            let me = state
                .me
                .as_ref()
                .map(Person::from)
                .ok_or(Trouble::SignedOut)?;
            let talk = state.talks.entry(place.id().into()).or_default();
            // Encrypted: only the device of this phone writes in it, never the server's plain way.
            if talk.sealed && (self.0.courier().is_none() || letter.answers.is_some()) {
                return Err(Trouble::Sealed);
            }
            talk.write(&letter, &me, now());
        }
        self.0.tell(Changed::Talk {
            place: place.clone(),
        });
        let sealed = self
            .0
            .state()
            .talks
            .get(place.id())
            .is_some_and(|t| t.sealed);
        if sealed && let Some(courier) = self.0.courier() {
            courier.send(place.id(), &letter.words, &letter.nonce).await;
            return Ok(());
        }
        self.0.deliver(&place, letter).await
    }

    /// Send again what did not go out. `id` is the one of its row.
    pub async fn send_again(&self, place: Place, id: String) -> Result<(), Trouble> {
        self.0.again(&place, &id).await
    }

    pub fn discard(&self, place: Place, id: String) {
        self.0.talk(&place, |talk| talk.discard(&id));
    }

    /// Only in channels; the server lets nobody change a direct message.
    pub async fn edit(&self, place: Place, id: String, words: String) -> Result<(), Trouble> {
        let words = words.trim();
        if words.encode_utf16().count() > LONGEST {
            return Err(Trouble::TooLong);
        }
        if let Some(courier) = self.0.sealed_courier(&place) {
            courier.edit(place.id(), &id, words).await;
            return Ok(());
        }
        let Place::Channel { channel_id, .. } = &place else {
            return Err(Trouble::NotAllowed);
        };
        let version = self
            .0
            .state()
            .talks
            .get(place.id())
            .and_then(|talk| talk.version(&id));
        let rt = self.0.live()?;
        let nonce = random_id("phone");
        let edited = rt
            .edit_message(channel_id, &id, words, version, &nonce, T)
            .await;
        let edited = self.0.heard(edited)?;
        let me = self.0.me();
        self.0.talk(&place, |talk| talk.edited(&edited, &me));
        Ok(())
    }

    pub async fn delete(&self, place: Place, id: String) -> Result<(), Trouble> {
        if let Some(courier) = self.0.sealed_courier(&place) {
            courier.remove(place.id(), &id).await;
            return Ok(());
        }
        let Place::Channel { channel_id, .. } = &place else {
            return Err(Trouble::NotAllowed);
        };
        let rt = self.0.live()?;
        let deleted = rt
            .delete_message(channel_id, &id, &random_id("phone"), T)
            .await;
        self.0.heard(deleted)?;
        self.0.talk(&place, |talk| talk.gone(&id));
        Ok(())
    }

    /// Adds this person's reaction, or takes it back.
    pub async fn react(&self, place: Place, id: String, emoji: String) -> Result<(), Trouble> {
        let mine = {
            let state = self.0.state();
            let talk = state.talks.get(place.id());
            talk.is_some_and(|talk| talk.reacted_by_me(&id, &emoji))
        };
        let rt = self.0.live()?;
        let answer = match &place {
            Place::Channel { channel_id, .. } => {
                rt.react(channel_id, &id, &emoji, !mine, &random_id("phone"), T)
                    .await
            }
            Place::Direct { dm_id, .. } => rt.dm_react(dm_id, &id, &emoji, T).await,
            Place::Group { .. } => return Err(Trouble::NotAllowed),
        };
        let all = self.0.heard(answer)?;
        let me = self.0.me();
        self.0.talk(&place, |talk| talk.reacted(&id, &all, &me));
        Ok(())
    }

    /// A picture or a file that a message, a person or a server names.
    pub async fn file(&self, url: String) -> Result<Vec<u8>, Trouble> {
        let session = self.0.session()?;
        let got = self.0.api.download(&session, &url).await;
        self.0.heard(got).map(|(_, bytes)| bytes)
    }
}

impl Bridge {
    pub(crate) fn inner(&self) -> &Inner {
        &self.0
    }

    pub(crate) fn inner_arc(&self) -> &Arc<Inner> {
        &self.0
    }

    /// Tells the server how far a channel was read.
    async fn seen(&self, place: &Place) {
        let newest = {
            let state = self.0.state();
            let talk = state.talks.get(place.id());
            talk.and_then(|talk| talk.newest().map(str::to_string))
        };
        if let (Place::Channel { channel_id, .. }, Some(id), Ok(session)) =
            (place, newest, self.0.session())
        {
            let _ = self
                .0
                .api
                .mark_channel_read(&session, channel_id, &id)
                .await;
        }
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        let old = std::mem::take(&mut *self.0.state());
        if let Some(line) = old.line {
            line.abort();
        }
    }
}

/// The code of an invite from what was typed: the code itself, or a link that ends in `/invite/<code>`,
/// held to the same rule as the desktop's (letters, digits, `_` and `-`, at most 32).
#[uniffi::export]
pub fn invite_code(typed: &str) -> Option<String> {
    let typed = typed.trim();
    let code = match typed.rsplit_once("/invite/") {
        Some((_, code)) => code.split(['?', '#', '/']).next()?,
        None => typed,
    };
    let ok = (1..=32).contains(&code.len())
        && code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    ok.then(|| code.to_owned())
}

#[cfg(test)]
mod invite_tests {
    use super::invite_code;

    #[test]
    fn an_invite_is_read_from_its_code_or_its_link() {
        for typed in [
            " a1b2_- ",
            "https://bridge.example/invite/a1b2_-",
            "bridge://invite/a1b2_-",
            "https://bridge.example/invite/a1b2_-?x=1",
            "https://bridge.example/invite/a1b2_-/",
        ] {
            assert_eq!(invite_code(typed).as_deref(), Some("a1b2_-"), "{typed}");
        }
        for typed in [
            "",
            "a b",
            "https://bridge.example/",
            "/invite/",
            "ç",
            &"a".repeat(33),
        ] {
            assert_eq!(invite_code(typed), None, "{typed}");
        }
    }
}
