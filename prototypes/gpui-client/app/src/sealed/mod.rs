//! End-to-end encrypted conversations in the client: what the person asks for, what comes back,
//! and how each conversation stands. The device and its keys live with the [`courier`].

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use bridge_e2ee::Trust;
use bridge_net::Message;

use crate::i18n::{self, Msg};
use crate::messaging::{self, ConvKey};
use crate::state::{AppState, Command, Delivery, Row, Secret};
use files::Attached;

pub mod courier;
pub mod files;
#[cfg(test)]
mod tests;
mod view;

/// A line of an encrypted conversation, as the id of its row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RowId {
    pub key: ConvKey,
    pub position: i64,
    pub user: String,
    pub message: String,
}

const MARK: &str = "sealed";
/// The kind of a line that nobody said.
const NOTE: &str = "sealed-note";

impl std::fmt::Display for RowId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{MARK}:{}:{}:{}", self.position, self.user, self.message)
    }
}

impl RowId {
    pub fn parse(key: &ConvKey, row_id: &str) -> Option<Self> {
        let mut parts = row_id.splitn(4, ':');
        if parts.next()? != MARK {
            return None;
        }
        Some(Self {
            key: key.clone(),
            position: parts.next()?.parse().ok()?,
            user: parts.next()?.into(),
            message: parts.next()?.into(),
        })
    }
}

/// Whether this row was said encrypted.
pub fn is_sealed_row(row_id: &str) -> bool {
    row_id.starts_with("sealed:")
}

#[derive(Debug, Clone, PartialEq)]
pub enum Cmd {
    /// The conversations of the list, whether the server says each is encrypted, and names.
    Rooms {
        rooms: Vec<(ConvKey, bool)>,
        names: HashMap<String, String>,
    },
    /// Bring one up to date and show its newest page.
    Open(ConvKey),
    Older {
        key: ConvKey,
        before: i64,
    },
    /// Encrypt from now on. There is no way back.
    Begin(ConvKey),
    /// Give up the present keys and begin again.
    Restart(ConvKey),
    /// Give up the present keys for those somebody else began with.
    Rejoin(ConvKey),
    /// Goes readable only if the conversation is known not to be encrypted.
    Send {
        key: ConvKey,
        to_user_id: Option<String>,
        text: String,
        nonce: String,
    },
    Attach {
        key: ConvKey,
        file: Attached,
        nonce: String,
    },
    Edit {
        row: RowId,
        text: String,
    },
    Delete {
        row: RowId,
    },
    Verify {
        key: ConvKey,
        user: String,
        code: String,
    },
    Accept {
        key: ConvKey,
        user: String,
        code: String,
    },
    /// Let another device of one's own in: the code it shows was typed here.
    Admit {
        code: String,
    },
    Backup,
    Restore {
        bytes: Arc<Vec<u8>>,
        key: Secret,
    },
}

#[derive(Debug)]
pub enum Input {
    Cmd(Cmd),
    /// Something was added to a conversation.
    Log {
        conversation: String,
    },
    /// The connection is back.
    Online,
}

#[derive(Debug, Clone)]
pub enum Line {
    Put(Box<Message>),
    Gone(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Standing {
    /// The server can read it.
    Plain,
    Active,
    /// Encrypted, and this device was not let in yet.
    Outside,
    /// Somebody began anew with other keys.
    Replaced,
    /// Away for so long that the server no longer has what is missing.
    Behind,
    /// Something came that must not be; nothing more is taken in.
    Stopped,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Person {
    pub user: String,
    pub trust: Trust,
    pub code: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnDevice {
    pub id: String,
    pub client: Option<String>,
    pub inside: bool,
    pub this: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct View {
    pub standing: Standing,
    /// Somebody else in it has a device that can take part.
    pub ready: bool,
    pub people: Vec<Person>,
    pub devices: Vec<OwnDevice>,
}

/// Why there are no encrypted conversations on this computer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Off {
    /// There is no place that keeps a key.
    NoKeys,
    /// Its file cannot be opened: damaged, or in use by another window of Bridge.
    Broken,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trouble {
    CodeChanged,
    NobodyReady,
    NoSuchDevice,
    NothingToShare,
    NotReached,
    NotDone,
    BadBackup,
    Store,
}

impl Trouble {
    pub fn msg(self) -> Msg {
        match self {
            Self::CodeChanged => Msg::SealedCodeChanged,
            Self::NobodyReady => Msg::SealedNobodyReady,
            Self::NoSuchDevice => Msg::SealedNoSuchDevice,
            Self::NothingToShare => Msg::SealedNothingToShare,
            Self::NotReached => Msg::ServerUnreachable,
            Self::NotDone => Msg::SealedNotOpen,
            Self::BadBackup => Msg::SealedBadBackup,
            Self::Store => Msg::SealedStoreFailed,
        }
    }
}

#[derive(Debug, Clone)]
pub enum Event {
    On {
        /// The code of this device.
        code: String,
    },
    Off(Off),
    /// Something was said in a conversation that is not in the list yet.
    Unlisted,
    /// This one is encrypted, though how it stands could not be found out now.
    Sealed(ConvKey),
    State {
        key: ConvKey,
        view: View,
    },
    Lines {
        key: ConvKey,
        lines: Vec<Line>,
    },
    /// A page of history; at its `end`, what was said before encryption follows.
    Page {
        key: ConvKey,
        lines: Vec<Line>,
        end: bool,
    },
    Waiting {
        key: ConvKey,
        rows: Vec<(String, String)>,
    },
    /// The conversation is not encrypted: send this the usual way.
    Plain(messaging::Cmd),
    Trouble(Trouble),
    Admitted,
    BackedUp {
        path: String,
        key: Secret,
    },
    Restored(usize),
}

/// What the client knows of them.
#[derive(Debug, Default)]
pub struct Sealed {
    /// The code of this device, once encrypted conversations work here.
    pub code: Option<String>,
    pub off: Option<Off>,
    pub views: HashMap<ConvKey, View>,
    /// Encrypted, whatever anybody says later.
    known: HashSet<ConvKey>,
    /// Where the last backup was put, and what opens it. Shown until it is dismissed.
    pub backup: Option<(String, Secret)>,
    pub asking: Option<Asking>,
    /// Files that are on their way, or did not get through, by the nonce of their row.
    attached: HashMap<String, Attached>,
}

/// What the panel waits for the person to say.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Asking {
    Begin(ConvKey),
    /// The code another device of theirs shows.
    Admit,
    /// The key of this backup.
    Restore(Arc<Vec<u8>>),
}

fn sealed(cmd: Cmd) -> Command {
    Command::Sealed(cmd)
}

impl AppState {
    /// Whether what is said here is encrypted before it leaves this computer.
    pub fn is_sealed(&self, key: &ConvKey) -> bool {
        self.sealed.known.contains(key)
            || self
                .inbox
                .convs
                .iter()
                .any(|c| c.key == *key && c.encrypted)
    }

    pub fn sealed_view(&self) -> Option<(&ConvKey, Option<&View>)> {
        let key = self.inbox.selected.as_ref()?;
        Some((key, self.sealed.views.get(key)))
    }

    /// The list of conversations is new.
    pub(crate) fn sealed_rooms(&mut self) -> Vec<Command> {
        if self.sealed.code.is_none() {
            return vec![];
        }
        let convs = &self.inbox.convs;
        let mut names = self.inbox.names.clone();
        if let Some(me) = &self.me {
            names.insert(me.id.clone(), me.display_name.clone());
        }
        vec![sealed(Cmd::Rooms {
            rooms: convs
                .iter()
                .map(|c| (c.key.clone(), self.is_sealed(&c.key)))
                .collect(),
            names,
        })]
    }

    /// How a message to a conversation goes out. The courier decides, because only it knows what
    /// this device keeps. Without one, nothing is sent readable into what is encrypted.
    pub(crate) fn send_to_conversation(
        &mut self,
        key: ConvKey,
        to_user_id: Option<String>,
        content: String,
        nonce: String,
    ) -> Vec<Command> {
        if self.sealed.code.is_some() {
            if let Some(file) = self.sealed.attached.get(&nonce).cloned() {
                return vec![sealed(Cmd::Attach { key, file, nonce })];
            }
            return vec![sealed(Cmd::Send {
                key,
                to_user_id,
                text: content,
                nonce,
            })];
        }
        if self.is_sealed(&key) {
            if let Some(log) = self.inbox.logs.get_mut(&key) {
                log.fail_pending(&nonce, i18n::t(Msg::SealedNotOpen));
            }
            return vec![];
        }
        vec![Command::Messaging(messaging::Cmd::SendConv {
            key,
            to_user_id,
            content,
            nonce,
        })]
    }

    /// A file for an encrypted conversation.
    pub(crate) fn attach_sealed(
        &mut self,
        key: ConvKey,
        file: Attached,
        now_ms: f64,
    ) -> Vec<Command> {
        if !self.is_sealed(&key) || self.sealed.code.is_none() {
            self.inbox.notice = Some(i18n::t(Msg::SealedNotOpen).into());
            return vec![];
        }
        self.inbox.notice = None;
        let nonce = self.next_nonce(now_ms);
        let mut row = self.local_row(&nonce, &file.label(), now_ms);
        row.id = format!("local:{nonce}");
        let log = self.inbox.logs.entry(key.clone()).or_default();
        log.rows.push(row);
        self.sealed.attached.insert(nonce.clone(), file.clone());
        vec![sealed(Cmd::Attach { key, file, nonce })]
    }

    /// The commands that show the newest messages of a conversation.
    pub(crate) fn load_conversation(&mut self, key: &ConvKey) -> Vec<Command> {
        if self.is_sealed(key) && self.sealed.code.is_some() {
            return vec![sealed(Cmd::Open(key.clone()))];
        }
        vec![Command::Messaging(messaging::Cmd::LoadConv {
            key: key.clone(),
            before: None,
        })]
    }

    /// Older lines, when the oldest one shown was encrypted.
    pub(crate) fn older_sealed(&self, key: &ConvKey, oldest: &str) -> Option<Vec<Command>> {
        let before = RowId::parse(key, oldest)?.position;
        Some(vec![sealed(Cmd::Older {
            key: key.clone(),
            before,
        })])
    }

    pub fn begin_sealing(&mut self) -> Vec<Command> {
        self.for_selected(Cmd::Begin)
    }
    pub fn restart_sealing(&mut self) -> Vec<Command> {
        self.for_selected(Cmd::Restart)
    }
    pub fn rejoin_sealed(&mut self) -> Vec<Command> {
        self.for_selected(Cmd::Rejoin)
    }
    pub fn refresh_sealed(&mut self) -> Vec<Command> {
        self.for_selected(Cmd::Open)
    }

    fn for_selected(&mut self, what: fn(ConvKey) -> Cmd) -> Vec<Command> {
        self.inbox.notice = None;
        let key = self.inbox.selected.clone();
        key.map(|key| sealed(what(key))).into_iter().collect()
    }

    /// The person compared the code that is shown, or goes on without.
    pub fn trust_person(&mut self, person: &Person, compared: bool) -> Vec<Command> {
        let Some(key) = self.inbox.selected.clone() else {
            return vec![];
        };
        let (user, code) = (person.user.clone(), person.code.clone());
        vec![sealed(if compared {
            Cmd::Verify { key, user, code }
        } else {
            Cmd::Accept { key, user, code }
        })]
    }

    pub fn admit_device(&mut self, code: &str) -> Vec<Command> {
        self.inbox.notice = None;
        if code.chars().filter(char::is_ascii_digit).count() != 30 {
            self.inbox.notice = Some(i18n::t(Msg::SealedNoSuchDevice).into());
            return vec![];
        }
        vec![sealed(Cmd::Admit { code: code.into() })]
    }

    pub fn back_up_sealed(&mut self) -> Vec<Command> {
        self.inbox.notice = None;
        vec![sealed(Cmd::Backup)]
    }

    pub fn restore_sealed(&mut self, bytes: Arc<Vec<u8>>, key: &str) -> Vec<Command> {
        self.inbox.notice = None;
        let key = Secret::new(key);
        vec![sealed(Cmd::Restore { bytes, key })]
    }

    /// One's own encrypted line, with its text, when it can be taken back.
    fn own_sealed(&self, row_id: &str) -> Option<(RowId, String)> {
        let row = RowId::parse(self.inbox.selected.as_ref()?, row_id)?;
        let log = self.current_log()?;
        let line = log.rows.iter().find(|r| r.id == row_id)?;
        let kind = log.meta.get(row_id)?.kind.as_str();
        let said = kind != NOTE && line.delivery == Delivery::Sent;
        (said && self.is_own(row_id)).then(|| (row, line.content.clone()))
    }

    pub fn can_delete_sealed(&self, row_id: &str) -> bool {
        self.own_sealed(row_id).is_some()
    }

    /// Words can be altered, a file only taken back.
    pub fn can_alter_sealed(&self, row_id: &str) -> bool {
        let meta = self.current_log().and_then(|log| log.meta.get(row_id));
        self.can_delete_sealed(row_id) && meta.is_some_and(|m| m.attachment.is_none())
    }

    /// Put an own encrypted message into the composer.
    pub(crate) fn begin_sealed_edit(&mut self, row_id: &str) -> Option<String> {
        let (row, text) = self
            .own_sealed(row_id)
            .filter(|_| self.can_alter_sealed(row_id))?;
        self.inbox.target = messaging::ComposerTarget::Main;
        self.inbox.editing = Some(messaging::EditDraft {
            channel_id: row.key.id().into(),
            message_id: row_id.into(),
            base_version: 0.0,
            original: text.clone(),
        });
        Some(text)
    }

    pub(crate) fn delete_sealed(&mut self, row_id: &str) -> Vec<Command> {
        let own = self.own_sealed(row_id);
        own.map(|(row, _)| sealed(Cmd::Delete { row }))
            .into_iter()
            .collect()
    }

    /// The edited text of an encrypted message goes out.
    pub(crate) fn submit_sealed_edit(&mut self, row_id: &str, text: &str) -> Option<Vec<Command>> {
        let row = RowId::parse(self.inbox.selected.as_ref()?, row_id)?;
        let text = text.to_string();
        Some(vec![sealed(Cmd::Edit { row, text })])
    }

    fn put_lines(&mut self, key: &ConvKey, lines: Vec<Line>) {
        let log = self.inbox.logs.entry(key.clone()).or_default();
        for line in lines {
            match line {
                Line::Put(message) => {
                    if let Some(nonce) = &message.client_nonce {
                        self.sealed.attached.remove(nonce);
                    }
                    log.upsert_message(&message);
                }
                Line::Gone(id) => {
                    log.remove_message(&id);
                }
            }
        }
    }

    pub(crate) fn apply_sealed(&mut self, event: Event) -> Vec<Command> {
        match event {
            Event::On { code } => {
                self.sealed.code = Some(code);
                self.sealed.off = None;
                let mut commands = self.sealed_rooms();
                // It was opened before there was anybody to ask for it.
                let open = self.inbox.selected.clone().filter(|k| self.is_sealed(k));
                commands.extend(open.map(|key| sealed(Cmd::Open(key))));
                return commands;
            }
            Event::Unlisted => return vec![Command::Messaging(messaging::Cmd::LoadInbox)],
            Event::Off(why) => self.sealed.off = Some(why),
            Event::Sealed(key) => {
                self.sealed.known.insert(key);
            }
            Event::State { key, view } => {
                if view.standing != Standing::Plain {
                    self.sealed.known.insert(key.clone());
                }
                self.sealed.views.insert(key, view);
            }
            Event::Lines { key, lines } => self.put_lines(&key, lines),
            Event::Page { key, lines, end } => {
                self.put_lines(&key, lines);
                let log = self.inbox.logs.entry(key.clone()).or_default();
                log.loading_older = end;
                log.has_more = true;
                // The first page of what is older says whether there is more of it.
                log.loaded = !end;
                if end {
                    return vec![Command::Messaging(messaging::Cmd::LoadConv {
                        key,
                        before: None,
                    })];
                }
            }
            Event::Waiting { key, rows } => {
                let author = self.me.as_ref().map(|u| u.display_name.clone());
                let log = self.inbox.logs.entry(key).or_default();
                for (id, content) in rows {
                    let row = Row {
                        id: format!("local:{id}"),
                        author: author.clone().unwrap_or_default(),
                        content,
                        created_at: 0.0,
                        delivery: Delivery::Sending { ack_id: id },
                    };
                    if log.index_of(&row.id).is_none() {
                        log.rows.push(row);
                    }
                }
            }
            Event::Plain(cmd) => return vec![Command::Messaging(cmd)],
            Event::Trouble(trouble) => {
                self.inbox.notice = Some(i18n::t(trouble.msg()).into());
            }
            Event::Admitted => {
                self.inbox.notice = Some(i18n::t(Msg::SealedAdmitted).into());
            }
            Event::BackedUp { path, key } => self.sealed.backup = Some((path, key)),
            Event::Restored(count) => {
                let count = count.to_string();
                let said = i18n::tf(Msg::SealedRestored, &[("count", &count)]);
                self.inbox.notice = Some(said);
                return self.refresh_sealed();
            }
        }
        vec![]
    }
}
