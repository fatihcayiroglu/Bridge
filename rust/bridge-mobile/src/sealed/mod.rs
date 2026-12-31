//! End-to-end encrypted conversations on the phones (D10-30-23): MLS through `bridge-e2ee`, the
//! same device, rules and server as the desktop client (`prototypes/gpui-client/app/src/sealed`),
//! whose courier this is, ported. The desktop keeps its copy until it uses this one.
//!
//! The key that seals this device's state is kept by the phone itself: the Android Keystore or
//! the iOS Keychain, through [`crate::Keeper`]. Without one nothing is encrypted here, and an
//! encrypted conversation says so, as before.

use bridge_e2ee::Trust;
use bridge_net::{Message, MessagingEvent};
use bridge_play::hud::Locale;

pub mod courier;
pub mod files;
pub mod words;
#[cfg(test)]
mod tests;

pub use words::Word;

/// A conversation of people, not of a community.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum ConvKey {
    /// Two people; its id is their ids with `_` between.
    Dm(String),
    Group(String),
}

impl ConvKey {
    pub fn id(&self) -> &str {
        match self {
            Self::Dm(id) | Self::Group(id) => id,
        }
    }
}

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
pub const NOTE: &str = "sealed-note";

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
        names: std::collections::HashMap<String, String>,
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
        text: String,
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

/// Why there are no encrypted conversations on this phone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Off {
    /// The phone keeps no key for it.
    NoKeys,
    /// Its file cannot be opened.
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
    Store,
}

impl Trouble {
    pub fn word(self) -> Word {
        match self {
            Self::CodeChanged => Word::CodeChanged,
            Self::NobodyReady => Word::NobodyReady,
            Self::NoSuchDevice => Word::NoSuchDevice,
            Self::NothingToShare => Word::NothingToShare,
            Self::NotReached => Word::ServerUnreachable,
            Self::NotDone => Word::NotOpen,
            Self::Store => Word::StoreFailed,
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
    /// Messages of an earlier run of the app that the server does not have yet; they go with the next settling.
    Waiting,
    /// The conversation is not encrypted: send what was written with this nonce the usual way.
    Plain {
        key: ConvKey,
        nonce: String,
    },
    /// Something new was said in it, as the server would have said it.
    Live(Box<MessagingEvent>),
    /// What was written with this nonce is not going to be sent.
    SendFailed {
        key: ConvKey,
        nonce: String,
        error: String,
    },
    Trouble(Trouble),
    Admitted,
}

/// The text of `word` in `locale`, with each `{name}` filled in.
pub fn say(locale: Locale, word: Word, named: &[(&str, &str)]) -> String {
    let mut text = words::WORDS[word as usize][locale as usize].to_string();
    for (name, value) in named {
        text = text.replace(&format!("{{{name}}}"), value);
    }
    text
}
