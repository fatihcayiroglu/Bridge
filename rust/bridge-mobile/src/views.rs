//! What a screen draws. Plain values: a screen may keep one as long as it likes.

use bridge_net::{DmConversation, GroupDm, Message, Server, User};
use serde_json::{Map, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Link {
    /// Nobody is signed in, or the app rests in the background.
    Resting,
    Connecting,
    Online,
    /// It is tried again by itself.
    Offline,
}

/// What to look at again.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum Changed {
    Link {
        link: Link,
    },
    Servers,
    Channels {
        server_id: String,
    },
    Directs,
    /// Friends, requests or blocked people (`people.rs`).
    People,
    /// The world of a voice channel or its match (`play.rs`): read [`crate::Bridge::play`] again. The picture
    /// itself changes all the time; a screen asks for it as often as it draws.
    Play,
    /// The voice call (`call.rs`): read [`crate::Bridge::call`] again. Who is talking changes all the time; a screen
    /// asks again as often as it shows it.
    Call,
    /// One of the others' pictures came in the call: take them with [`crate::Bridge::call_pictures`].
    CallPicture,
    /// A call between two people (`ring.rs`): read [`crate::Bridge::ring`] again.
    Ring,
    Talk {
        place: Place,
    },
    /// The page being written changed (`page_edit.rs`): read [`crate::Bridge::page_editing`] again.
    PageEdit,
    /// The server ended the sign-in.
    SignedOut,
    /// A sound is due ([`crate::cue_sound`]); `from` names who wrote, for the words a screen reader says.
    Sound {
        cue: crate::Cue,
        from: String,
    },
    /// A direct or group message came while the app is behind others yet still connected (a call keeps it so): the
    /// app shows it as a notice of the system's own, as the Capacitor app did with its local notifications. `words`
    /// is empty for an encrypted conversation and for a message without words; `data` is shaped as a pushed
    /// notice's, so that a tap goes where [`crate::opened_notice`] leads.
    Notice {
        from: String,
        words: String,
        data: std::collections::HashMap<String, String>,
    },
}

/// Where messages are written.
#[derive(Debug, Clone, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum Place {
    Channel {
        server_id: String,
        channel_id: String,
    },
    /// `dm_id` is what the server calls the conversation with `user_id`.
    Direct {
        dm_id: String,
        user_id: String,
    },
    Group {
        group_id: String,
    },
}

impl Place {
    pub(crate) fn id(&self) -> &str {
        match self {
            Place::Channel { channel_id: id, .. }
            | Place::Direct { dm_id: id, .. }
            | Place::Group { group_id: id } => id,
        }
    }
}

/// How somebody looks before their picture is there, and which picture to ask for.
#[derive(Debug, Clone, PartialEq, Eq, Default, uniffi::Record)]
pub struct Face {
    pub initials: String,
    /// `#rrggbb`, when they chose one.
    pub colour: Option<String>,
    pub picture: Option<String>,
}

impl Face {
    pub(crate) fn new(name: &str, colour: Option<&str>, picture: Option<&str>) -> Self {
        let initials = name.split_whitespace().take(2);
        let initials = initials.filter_map(|word| word.chars().next());
        let hex = |c: &&str| {
            c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|c| c.is_ascii_hexdigit())
        };
        Face {
            initials: initials.flat_map(char::to_uppercase).collect(),
            colour: colour.filter(hex).map(str::to_string),
            picture: picture.filter(|p| !p.is_empty()).map(str::to_string),
        }
    }

    fn within(name: &str, extra: &Map<String, Value>) -> Self {
        let text = |key: &str| extra.get(key).and_then(Value::as_str);
        Self::new(name, text("avatarColor"), text("avatarUrl"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct Person {
    pub id: String,
    pub username: String,
    pub name: String,
    pub face: Face,
}

impl From<&User> for Person {
    fn from(u: &User) -> Self {
        Person {
            id: u.id.clone(),
            username: u.username.clone(),
            name: u.display_name.clone(),
            face: Face::new(
                &u.display_name,
                u.avatar_color.as_deref(),
                u.avatar_url.as_deref(),
            ),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ServerRow {
    pub id: String,
    pub name: String,
    pub face: Face,
    pub mine: bool,
    /// One of its channels has messages from others that this account has not read.
    pub unread: bool,
}

impl ServerRow {
    pub(crate) fn of(s: &Server, me: Option<&str>, unread: bool) -> Self {
        ServerRow {
            id: s.id.clone(),
            name: s.name.clone(),
            face: Face::new(&s.name, None, s.icon_url.as_deref()),
            mine: me.is_some() && s.owner_id.as_deref() == me,
            unread,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ChannelRow {
    pub id: String,
    pub name: String,
    /// `text`, `announcement`, `forum`, `voice`, `stage`.
    pub kind: String,
    pub topic: Option<String>,
    /// Messages can be read and written in it here.
    pub writes: bool,
    /// It has messages from others that this account has not read; never for a silenced channel or server.
    pub unread: bool,
}

/// Channels under one heading; the first may have none.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ChannelSection {
    pub heading: String,
    pub channels: Vec<ChannelRow>,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct DirectRow {
    pub place: Place,
    pub name: String,
    pub face: Face,
    pub unread: u64,
    pub last_at: f64,
    /// End-to-end encrypted.
    pub sealed: bool,
}

impl DirectRow {
    pub(crate) fn person(c: &DmConversation) -> Option<Self> {
        let other = Person::from(c.other.as_ref()?);
        Some(DirectRow {
            place: Place::Direct {
                dm_id: c.id.clone(),
                user_id: other.id,
            },
            name: other.name,
            face: other.face,
            unread: c.unread_count,
            last_at: c.last_message_at,
            sealed: c.encrypted,
        })
    }

    pub(crate) fn group(g: &GroupDm) -> Self {
        DirectRow {
            place: Place::Group {
                group_id: g.id.clone(),
            },
            name: g.name.clone(),
            face: Face::new(&g.name, None, None),
            unread: g.unread_count,
            last_at: g.last_message_at,
            sealed: g.encrypted,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum Delivery {
    Sent,
    Sending,
    /// There is no connection; it is sent once there is one.
    Waiting,
    /// The server said no, or the person has to look at it.
    Failed {
        why: crate::Trouble,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct Reaction {
    pub emoji: String,
    pub count: u32,
    pub mine: bool,
}

/// The message another one answers, as it began.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct Quote {
    pub id: String,
    pub name: String,
    pub words: String,
    pub gone: bool,
}

const QUOTE_LEN: usize = 100;

impl Quote {
    /// On one line, and no more than the server keeps of it.
    pub(crate) fn beginning(words: &str) -> String {
        let words = words.split_whitespace().collect::<Vec<_>>().join(" ");
        words.chars().take(QUOTE_LEN).collect()
    }

    fn within(extra: &Map<String, Value>) -> Option<Self> {
        let quote = extra.get("replyTo")?.as_object()?;
        let text = |key: &str| quote.get(key).and_then(Value::as_str).unwrap_or_default();
        Some(Quote {
            id: Some(text("_id")).filter(|id| !id.is_empty())?.to_string(),
            name: text("displayName").to_string(),
            words: Self::beginning(text("content")),
            gone: quote.get("deleted").and_then(Value::as_bool) == Some(true),
        })
    }
}

/// A file, a picture or a sticker of a message. `url` is for [`crate::Bridge::open_attachment`].
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct Attached {
    pub url: String,
    pub name: String,
    pub kind: String,
    pub picture: bool,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct MessageRow {
    /// Of a message on its way, until the server gives it one.
    pub id: String,
    pub author_id: Option<String>,
    pub author: String,
    pub face: Face,
    pub words: String,
    /// Milliseconds since 1970.
    pub at: f64,
    pub edited: bool,
    pub mine: bool,
    /// The first of several in a row by one person: it carries the name and the picture.
    pub first: bool,
    pub delivery: Delivery,
    pub reactions: Vec<Reaction>,
    pub quote: Option<Quote>,
    pub attached: Option<Attached>,
    pub answers: u32,
    /// An encrypted line that is not a message any more, or that this phone's device could not open. It is shown,
    /// never passed over.
    pub line: Line,
}

/// What a row is: a message, or a line of an encrypted conversation that is not one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, uniffi::Enum)]
pub enum Line {
    #[default]
    Message,
    Deleted,
    Unreadable,
}

impl MessageRow {
    pub(crate) fn of(m: &Message, me: &str) -> Self {
        let attached = m.attachment.as_ref().map(|a| Attached {
            url: a.url.clone(),
            name: a.file_name.clone(),
            kind: a.file_type.clone(),
            picture: a.is_image(),
        });
        let sticker = m.sticker.as_ref().map(|s| Attached {
            url: s.url.clone(),
            name: s.name.clone(),
            kind: "sticker".into(),
            picture: true,
        });
        MessageRow {
            id: m.id.clone(),
            author_id: m.author_id.clone(),
            author: m.author_name.clone(),
            face: Face::within(&m.author_name, &m.extra),
            words: m.content.clone(),
            at: m.created_at,
            edited: m.edited,
            mine: m.author_id.as_deref() == Some(me),
            first: true,
            delivery: Delivery::Sent,
            reactions: reactions(&m.reactions, me),
            quote: Quote::within(&m.extra),
            attached: attached.or(sticker),
            answers: m.thread_count,
            line: Line::Message,
        }
    }
}

pub(crate) fn reactions(all: &bridge_net::Reactions, me: &str) -> Vec<Reaction> {
    let one = |(emoji, who): (&String, &Vec<String>)| Reaction {
        emoji: emoji.clone(),
        count: u32::try_from(who.len()).unwrap_or(u32::MAX),
        mine: who.iter().any(|id| id == me),
    };
    all.iter().map(one).collect()
}

/// A conversation as it is known here.
#[derive(Debug, Clone, PartialEq, Default, uniffi::Record)]
pub struct TalkView {
    pub messages: Vec<MessageRow>,
    /// The newest page came at least once.
    pub loaded: bool,
    pub loading: bool,
    /// End-to-end encrypted.
    pub sealed: bool,
    /// How it stands on this phone when it is encrypted: whether this phone reads and writes it, waits to be let in,
    /// or stopped. `None` while it is not known, or where this phone keeps no encrypted conversations.
    pub standing: Option<crate::SealedStanding>,
    /// There are older ones on the server.
    pub older: bool,
    /// The last page could not be loaded.
    pub trouble: Option<crate::Trouble>,
    /// What is shown is as it was when last read on this phone: the server could not be reached (`kept.rs`).
    pub kept: bool,
}
