//! Encrypted conversations on the phone (D10-30-23): the courier of `sealed/` for the person who is
//! signed in, fed from the list of conversations and the live connection, and what it finds put
//! into the conversations as any other message is.
//!
//! It runs only once the app has said where it may keep them ([`Bridge::keep_encrypted_in`]) and
//! with the key in the phone's vault. Until then an encrypted conversation says that it is not
//! shown here, as before.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use bridge_e2ee::Trust;
use bridge_net::MessagingEvent;
use bridge_play::hud::Locale;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::bridge::Inner;
use crate::sealed::courier::{self, Home};
use crate::sealed::files::Vault as FileVault;
use crate::sealed::{self, Cmd, ConvKey, Event, Input, Line, Standing, Word, say};
use crate::talk::{Letter, Page};
use crate::views::{Changed, Delivery, Place};
use crate::{Bridge, Trouble};

/// What the phone knows of its encrypted conversations.
#[derive(Default)]
pub(crate) struct Sealing {
    dir: Option<PathBuf>,
    /// The files that came with encrypted messages, and what opens them.
    files: FileVault,
    input: Option<mpsc::UnboundedSender<Input>>,
    task: Option<JoinHandle<()>>,
    /// The code of this device, once they work here.
    code: Option<String>,
    off: Option<sealed::Off>,
    views: HashMap<String, sealed::View>,
    /// Conversations known to be encrypted, whatever is said later.
    known: HashSet<String>,
    /// Pages asked for as older ones.
    older: HashSet<String>,
    trouble: Option<sealed::Trouble>,
    locale: Locale,
}

impl Sealing {
    fn send(&self, input: Input) -> bool {
        self.input.as_ref().is_some_and(|tx| tx.send(input).is_ok())
    }

    pub(crate) fn running(&self) -> bool {
        self.input.is_some()
    }

    /// Stops the courier; the place and the language stay for the next sign-in.
    pub(crate) fn stop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
        let (dir, locale) = (self.dir.take(), self.locale);
        *self = Self { dir, locale, ..Self::default() };
        // A new vault: what opened the files of the one before is gone with them.
    }
}

pub(crate) fn key_of(place: &Place) -> Option<ConvKey> {
    match place {
        Place::Direct { dm_id, .. } => Some(ConvKey::Dm(dm_id.clone())),
        Place::Group { group_id } => Some(ConvKey::Group(group_id.clone())),
        Place::Channel { .. } => None,
    }
}

/// How an encrypted conversation stands, for its screen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum SealedStanding {
    Active,
    /// This phone was not let in yet: another device of the person can let it in.
    Outside,
    /// Somebody began anew with other keys.
    Replaced,
    /// Away for so long that what is missing is gone.
    Behind,
    /// Something came that must not be; nothing more is taken in.
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum SealedTrust {
    /// The codes were compared.
    Verified,
    /// Nobody compared codes yet.
    Unverified,
    /// A key that no known device of this person vouched for: nothing is sent until it is decided.
    Changed,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct SealedPerson {
    pub user_id: String,
    pub name: String,
    pub trust: SealedTrust,
    /// What the two compare, aloud or side by side.
    pub code: String,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct SealedView {
    pub standing: SealedStanding,
    /// Somebody else in it has a device that can take part.
    pub ready: bool,
    pub people: Vec<SealedPerson>,
}

/// Whether encrypted conversations work on this phone.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct SealedStatus {
    pub on: bool,
    /// The code of this phone, which another device of the same person is told to let in.
    pub code: Option<String>,
    /// Why they do not work here, in the language of the games and of these words.
    pub off: Option<String>,
    /// The last thing that went wrong, said once.
    pub trouble: Option<String>,
}

impl Inner {
    pub(crate) fn sealing(&self) -> std::sync::MutexGuard<'_, Sealing> {
        self.sealing.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Starts the courier for whoever is signed in, once there is a place for it.
    pub(crate) fn start_sealing(self: &Arc<Self>) {
        let (Ok(session), Some(user)) = (self.session(), self.me_id()) else {
            return;
        };
        let mut sealing = self.sealing();
        let Some(dir) = sealing.dir.clone() else { return };
        if sealing.running() {
            return;
        }
        let (input, inputs) = mpsc::unbounded_channel();
        let (out, mut outs) = mpsc::unbounded_channel();
        let home = Home {
            dir,
            keys: crate::keeper::PhoneKeys::new(self.vault()),
            locale: sealing.locale,
            files: sealing.files.clone(),
        };
        let courier = courier::run(home, self.api.clone(), session, user, inputs, out);
        let weak = Arc::downgrade(self);
        let listen = async move {
            while let Some(event) = outs.recv().await {
                let Some(this) = weak.upgrade() else { return };
                this.sealed_event(event);
            }
        };
        sealing.task = Some(tokio::spawn(async move {
            tokio::join!(courier, listen);
        }));
        sealing.input = Some(input);
        drop(sealing);
        self.sealed_rooms();
    }

    /// The list of conversations is new: the courier looks at those that are encrypted.
    pub(crate) fn sealed_rooms(&self) {
        let (rooms, names) = {
            let state = self.state();
            let mut names = HashMap::new();
            let mut rooms = vec![];
            let label = |u: &bridge_net::User| {
                let name = if u.display_name.is_empty() { &u.username } else { &u.display_name };
                (u.id.clone(), name.clone())
            };
            for d in &state.directs {
                rooms.push((ConvKey::Dm(d.id.clone()), d.encrypted));
                names.extend(d.other.iter().map(label));
            }
            for g in &state.groups {
                rooms.push((ConvKey::Group(g.id.clone()), g.encrypted));
                names.extend(g.members.iter().map(label));
            }
            names.extend(state.me.iter().map(label));
            (rooms, names)
        };
        self.sealing().send(Input::Cmd(Cmd::Rooms { rooms, names }));
    }

    pub(crate) fn sealed_log(&self, conversation: String) {
        self.sealing().send(Input::Log { conversation });
    }

    pub(crate) fn sealed_online(&self) {
        self.sealing().send(Input::Online);
    }

    /// Asks the courier for a page instead of the server. False when it does not run.
    pub(crate) fn sealed_page(&self, place: &Place, older: bool, before: Option<i64>) -> bool {
        let Some(key) = key_of(place) else { return false };
        let mut sealing = self.sealing();
        if !sealing.running() {
            return false;
        }
        let cmd = match (older, before) {
            (true, Some(before)) => {
                sealing.older.insert(key.id().to_string());
                Cmd::Older { key, before }
            }
            _ => Cmd::Open(key),
        };
        sealing.send(Input::Cmd(cmd))
    }

    /// Hands a written message to the courier. False when it does not run.
    pub(crate) fn sealed_send(&self, place: &Place, letter: &Letter) -> bool {
        let Some(key) = key_of(place) else { return false };
        self.sealing().send(Input::Cmd(Cmd::Send {
            key,
            text: letter.words.clone(),
            nonce: letter.nonce.clone(),
        }))
    }

    fn place_of(&self, key: &ConvKey) -> Option<Place> {
        self.state().place(key.id())
    }

    fn sealed_event(self: &Arc<Self>, event: Event) {
        let me = self.me_id().unwrap_or_default();
        match event {
            Event::On { code } => {
                let mut sealing = self.sealing();
                (sealing.code, sealing.off) = (Some(code), None);
                drop(sealing);
                self.tell(Changed::Directs);
            }
            Event::Off(why) => {
                self.sealing().off = Some(why);
                self.tell(Changed::Directs);
            }
            Event::Unlisted => {
                let this = self.clone();
                tokio::spawn(async move { this.directs().await });
            }
            Event::Sealed(key) => self.sealed_known(&key),
            Event::State { key, view } => {
                if view.standing != Standing::Plain {
                    self.sealed_known(&key);
                }
                self.sealing().views.insert(key.id().into(), view);
                if let Some(place) = self.place_of(&key) {
                    self.tell(Changed::Talk { place });
                }
            }
            Event::Lines { key, lines } => {
                let Some(place) = self.place_of(&key) else { return };
                self.talk(&place, |talk| {
                    for line in &lines {
                        match line {
                            Line::Put(message) if talk.has(&message.id) => {
                                talk.edited(message, &me);
                            }
                            Line::Put(message) => talk.arrived(message, &me),
                            Line::Gone(id) => {
                                talk.gone(id);
                            }
                        }
                    }
                    true
                });
            }
            Event::Page { key, lines, end } => {
                let Some(place) = self.place_of(&key) else { return };
                let older = self.sealing().older.remove(key.id());
                let messages = lines
                    .into_iter()
                    .filter_map(|line| match line {
                        Line::Put(message) => Some(*message),
                        Line::Gone(_) => None,
                    })
                    .collect();
                self.talk(&place, |talk| {
                    talk.loading = false;
                    talk.page(Page { messages, more: !end, cursor: None }, older, &me);
                    true
                });
            }
            // What an earlier run of the app wrote and the server does not have: it waits in the
            // courier, and is sent with the next settling.
            Event::Waiting => {}
            Event::Plain { key, nonce } => {
                let Some(place) = self.place_of(&key) else { return };
                let letter = self.state().talks.get(place.id()).and_then(|t| t.letter(&nonce));
                if let Some(letter) = letter {
                    let this = self.clone();
                    tokio::spawn(async move { this.deliver(&place, letter).await });
                }
            }
            Event::Live(event) => self.live_sealed(*event),
            Event::SendFailed { key, nonce, error } => {
                let Some(place) = self.place_of(&key) else { return };
                eprintln!("an encrypted message was not sent: {error}");
                self.talk(&place, |talk| {
                    talk.delivery(&nonce, Delivery::Failed { why: Trouble::Sealed })
                });
            }
            Event::Trouble(trouble) => {
                self.sealing().trouble = Some(trouble);
                self.tell(Changed::Directs);
            }
            Event::Admitted => self.tell(Changed::Directs),
        }
    }

    fn sealed_known(&self, key: &ConvKey) {
        self.sealing().known.insert(key.id().into());
        if let Some(place) = self.place_of(key) {
            self.talk(&place, |talk| {
                let was = talk.sealed;
                talk.sealed = true;
                !was
            });
        }
    }

    fn live_sealed(self: &Arc<Self>, event: MessagingEvent) {
        self.message_event(event);
    }

    fn sealed_view(&self, place: &Place) -> Option<SealedView> {
        let key = key_of(place)?;
        let sealing = self.sealing();
        let view = sealing.views.get(key.id())?;
        let standing = match view.standing {
            Standing::Plain => return None,
            Standing::Active => SealedStanding::Active,
            Standing::Outside => SealedStanding::Outside,
            Standing::Replaced => SealedStanding::Replaced,
            Standing::Behind => SealedStanding::Behind,
            Standing::Stopped => SealedStanding::Stopped,
        };
        let names = self.state().names();
        let people = view
            .people
            .iter()
            .map(|p| SealedPerson {
                user_id: p.user.clone(),
                name: names.get(&p.user).cloned().unwrap_or_else(|| p.user.clone()),
                trust: match p.trust {
                    Trust::Verified => SealedTrust::Verified,
                    Trust::Unverified => SealedTrust::Unverified,
                    Trust::Changed => SealedTrust::Changed,
                },
                code: p.code.clone(),
            })
            .collect();
        Some(SealedView { standing, ready: view.ready, people })
    }

    /// The file of an encrypted message, opened; `None` for any other address.
    pub(crate) async fn sealed_file(&self, session: &str, url: &str) -> Option<Result<Vec<u8>, Trouble>> {
        if !crate::sealed::files::is_sealed_file(url) {
            return None;
        }
        let (files, locale) = {
            let sealing = self.sealing();
            (sealing.files.clone(), sealing.locale)
        };
        let opened = files.fetch(&self.api, session, url, locale).await;
        Some(opened.map(|(_, bytes)| bytes).map_err(|why| {
            eprintln!("an encrypted file was not opened: {why}");
            Trouble::Sealed
        }))
    }

    /// Changes or takes back an own encrypted message, for everybody in the conversation.
    pub(crate) fn sealed_alter(&self, place: &Place, id: &str, words: Option<String>) -> Result<(), Trouble> {
        let key = key_of(place).ok_or(Trouble::NotAllowed)?;
        let row = sealed::RowId::parse(&key, id).ok_or(Trouble::NotAllowed)?;
        if Some(row.user.as_str()) != self.me_id().as_deref() {
            return Err(Trouble::NotAllowed);
        }
        self.sealed_cmd(match words {
            Some(text) => Cmd::Edit { row, text },
            None => Cmd::Delete { row },
        })
    }

    fn sealed_cmd(&self, cmd: Cmd) -> Result<(), Trouble> {
        if self.sealing().send(Input::Cmd(cmd)) {
            Ok(())
        } else {
            Err(Trouble::Sealed)
        }
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// Where encrypted conversations are kept on this phone: a folder of the app that is not backed
    /// up. From then on they work whenever somebody is signed in.
    pub async fn keep_encrypted_in(&self, dir: String) {
        let inner = self.inner_arc();
        inner.sealing().dir = Some(PathBuf::from(dir));
        inner.start_sealing();
    }

    /// The language of the lines that encrypted conversations write themselves.
    pub fn set_encrypted_language(&self, tag: String) {
        self.inner().sealing().locale = Locale::from_tag(&tag);
    }

    pub fn encryption_status(&self) -> SealedStatus {
        let inner = self.inner();
        let mut sealing = inner.sealing();
        let locale = sealing.locale;
        let off = sealing.off.map(|why| {
            let word = match why {
                sealed::Off::NoKeys => Word::NoKeys,
                sealed::Off::Broken => Word::Broken,
            };
            say(locale, word, &[])
        });
        let trouble = sealing.trouble.take().map(|t| say(locale, t.word(), &[]));
        SealedStatus {
            on: sealing.running() && sealing.code.is_some() && off.is_none(),
            code: sealing.code.clone(),
            off,
            trouble,
        }
    }

    /// How an encrypted conversation stands here; `None` for one that is not encrypted.
    pub fn encryption(&self, place: Place) -> Option<SealedView> {
        self.inner().sealed_view(&place)
    }

    /// Encrypt this conversation from now on. There is no way back.
    pub fn begin_encryption(&self, place: Place) -> Result<(), Trouble> {
        let key = key_of(&place).ok_or(Trouble::Sealed)?;
        self.inner().sealed_cmd(Cmd::Begin(key))
    }

    /// The person compared `code` with the other and they are the same.
    pub fn verify_code(&self, place: Place, user_id: String, code: String) -> Result<(), Trouble> {
        let key = key_of(&place).ok_or(Trouble::Sealed)?;
        self.inner().sealed_cmd(Cmd::Verify { key, user: user_id, code })
    }

    /// The person takes the new key of somebody whose key changed, as shown with `code`.
    pub fn accept_code(&self, place: Place, user_id: String, code: String) -> Result<(), Trouble> {
        let key = key_of(&place).ok_or(Trouble::Sealed)?;
        self.inner().sealed_cmd(Cmd::Accept { key, user: user_id, code })
    }

    /// Give up the present keys and begin again.
    pub fn restart_encryption(&self, place: Place) -> Result<(), Trouble> {
        let key = key_of(&place).ok_or(Trouble::Sealed)?;
        self.inner().sealed_cmd(Cmd::Restart(key))
    }

    /// Give up the present keys for those somebody else began with.
    pub fn rejoin_encryption(&self, place: Place) -> Result<(), Trouble> {
        let key = key_of(&place).ok_or(Trouble::Sealed)?;
        self.inner().sealed_cmd(Cmd::Rejoin(key))
    }

    /// Lets another device of this person in: the code it shows was typed here.
    pub fn admit_device(&self, code: String) -> Result<(), Trouble> {
        self.inner().sealed_cmd(Cmd::Admit { code })
    }
}

