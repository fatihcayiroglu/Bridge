//! Messaging parity (workstream G2): direct and group conversations, reactions, threads,
//! attachments, edits and deletes, mentions, unread state, and incremental list updates.
//!
//! Like `state.rs`, nothing here touches GPUI or the network: user intents and server events go in,
//! state changes and backend [`Cmd`]s come out, so every rule is unit-tested
//! (`tests/messaging_tests.rs`). The backend executes [`Cmd`]s against the real server contracts
//! in `bridge_net::messaging` / `bridge_net::Realtime`.
//!
//! `state::Row` is deliberately unchanged (other workstreams' tests construct it); the extra
//! per-row data lives in [`RowMeta`], kept beside the rows in `ChannelLog::meta`.

pub mod inbox;
pub mod list_plan;
pub mod markup;
pub mod mentions;
pub mod report;

pub use report::ReportDraft;

use std::sync::Arc;

use bridge_net::{
    Attachment, BeforeCursor, DmConversation, GroupDm, Message, MessagingEvent, Reactions, Sticker,
    Thread, VoiceInfo,
};

use crate::state::ChannelLog;

/// A direct or group conversation.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum ConvKey {
    Dm(String),
    Group(String),
}

impl ConvKey {
    pub fn id(&self) -> &str {
        match self {
            ConvKey::Dm(id) | ConvKey::Group(id) => id,
        }
    }

    /// The conversation a message belongs to, from its `dmId` / `groupId`.
    pub fn of(m: &Message) -> Option<ConvKey> {
        m.dm_id
            .clone()
            .map(ConvKey::Dm)
            .or_else(|| m.group_id.clone().map(ConvKey::Group))
    }
}

/// One entry of the conversation list.
#[derive(Debug, Clone, PartialEq)]
pub struct ConvSummary {
    pub key: ConvKey,
    pub title: String,
    pub face: Face,
    /// The other participant of a DM (the `toUserId` of `dm:send`).
    pub peer_id: Option<String>,
    pub unread: u64,
    pub last_at: f64,
    /// The server says that nothing readable is sent into it any more.
    pub encrypted: bool,
}

/// What stands next to the name of somebody.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Face {
    pub picture: Option<String>,
    /// Behind the initials, while there is no picture.
    pub color: Option<u32>,
}

impl Face {
    /// From who caused a notice.
    pub fn of_sender(sender: &bridge_net::InboxSender) -> Self {
        let color = sender.avatar_color.as_deref();
        let color = color.and_then(|c| c.strip_prefix('#'));
        let color = color.filter(|c| c.len() == 6);
        Self {
            picture: sender.avatar_url.clone().filter(|url| !url.is_empty()),
            color: color.and_then(|c| u32::from_str_radix(c, 16).ok()),
        }
    }

    /// From anything the server describes a person in.
    pub fn of(fields: &serde_json::Map<String, serde_json::Value>) -> Self {
        let text = |key| fields.get(key).and_then(|v| v.as_str());
        let color = text("avatarColor").and_then(|c| c.strip_prefix('#'));
        let color = color.filter(|c| c.len() == 6);
        Self {
            picture: text("avatarUrl")
                .filter(|url| !url.is_empty())
                .map(str::to_string),
            color: color.and_then(|c| u32::from_str_radix(c, 16).ok()),
        }
    }
}

/// The first letters of the first two words of `name`.
pub fn initials(name: &str) -> String {
    let words = name.split_whitespace().take(2);
    let letters = words.filter_map(|word| word.chars().find(|c| c.is_alphanumeric()));
    letters.flat_map(char::to_uppercase).collect()
}

/// Whether a bot or a webhook wrote it. They choose their own names, so the name does not tell; the
/// server says it.
fn automatic(m: &Message) -> bool {
    let bot = m.extra.get("botId").and_then(|id| id.as_str());
    bot.is_some_and(|id| !id.is_empty())
        || m.extra.get("isWebhook").and_then(|w| w.as_bool()) == Some(true)
}

/// Row data beyond `state::Row`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RowMeta {
    pub author_id: Option<String>,
    pub face: Face,
    pub automatic: bool,
    pub reactions: Reactions,
    pub attachment: Option<Attachment>,
    pub edited: bool,
    /// `editedAt ?? createdAt`: the base version of an edit.
    pub version: f64,
    pub thread_count: u32,
    pub kind: String,
    pub pinned: bool,
    /// Length and waveform, when the message carries them itself.
    pub voice: Option<VoiceInfo>,
    /// What is said in a voice message.
    pub transcript: Option<String>,
    pub sticker: Option<Sticker>,
    pub quote: Option<Quote>,
}

/// The message this one answers, as the server kept it.
#[derive(Debug, Clone, PartialEq)]
pub struct Quote {
    pub id: String,
    pub name: String,
    /// The beginning of it, on one line. Nothing if it had no words.
    pub words: String,
    pub gone: bool,
}

impl Quote {
    /// On one line, and no more than the server keeps of it.
    pub(crate) fn beginning(words: &str) -> String {
        let words = words.split_whitespace().collect::<Vec<_>>().join(" ");
        words.chars().take(100).collect()
    }

    fn of(extra: &serde_json::Map<String, serde_json::Value>) -> Option<Self> {
        let quote = extra.get("replyTo")?.as_object()?;
        let text = |key: &str| quote.get(key).and_then(|v| v.as_str()).unwrap_or_default();
        let words = text("content");
        Some(Quote {
            id: Some(text("_id")).filter(|id| !id.is_empty())?.to_string(),
            name: text("displayName").to_string(),
            words: Self::beginning(words),
            gone: quote.get("deleted").and_then(|d| d.as_bool()) == Some(true),
        })
    }
}

impl RowMeta {
    pub fn of(m: &Message) -> Self {
        Self {
            author_id: m.author_id.clone(),
            face: Face::of(&m.extra),
            automatic: automatic(m),
            reactions: m.reactions.clone(),
            attachment: m.attachment.clone(),
            edited: m.edited,
            version: m.version(),
            thread_count: m.thread_count,
            kind: m.kind.clone(),
            pinned: m.extra.get("pinned").and_then(|p| p.as_bool()) == Some(true),
            voice: m.voice.clone(),
            transcript: m.transcript.clone(),
            sticker: m.sticker.clone(),
            quote: Quote::of(&m.extra),
        }
    }
}

/// What a reaction is applied to (the two server contracts differ).
#[derive(Debug, Clone, PartialEq)]
pub enum ReactTarget {
    /// `message:react` (desired state, nonce, ADD_REACTIONS).
    Channel {
        channel_id: String,
        message_id: String,
    },
    /// `dm:react` (toggle, confirmed by the room's `dm:reaction`).
    Dm { dm_id: String, message_id: String },
}

/// Where an upload's bytes come from. `Path` streams from disk in bounded chunks (the file
/// picker path — never read whole); `Bytes` is the in-memory source (tests, small embeds).
#[derive(Debug, Clone, PartialEq)]
pub enum UploadSource {
    Bytes(Vec<u8>),
    Path(std::path::PathBuf),
}

/// Backend work for messaging (wrapped in `state::Command::Messaging`).
#[derive(Debug, Clone, PartialEq)]
pub enum Cmd {
    /// `GET /dm` + `GET /gdm`.
    LoadInbox,
    /// `POST /dm/:userId`.
    OpenDm {
        user_id: String,
    },
    /// `POST /gdm`.
    CreateGroup {
        name: String,
        member_ids: Vec<String>,
    },
    /// `dm:join` / `gdm:join`.
    JoinConv(ConvKey),
    /// `GET /dm|gdm/:id/messages` (newest page when `before` is None).
    LoadConv {
        key: ConvKey,
        before: Option<BeforeCursor>,
    },
    /// `dm:read` / `gdm:read` (a live message was seen in the open conversation).
    MarkConvRead(ConvKey),
    /// `dm:send` / `gdm:send` with the row's nonce.
    SendConv {
        key: ConvKey,
        to_user_id: Option<String>,
        content: String,
        nonce: String,
    },
    React {
        target: ReactTarget,
        emoji: String,
        active: bool,
        nonce: String,
    },
    Edit {
        channel_id: String,
        message_id: String,
        content: String,
        base_version: f64,
        nonce: String,
    },
    Delete {
        channel_id: String,
        message_id: String,
        nonce: String,
    },
    /// `POST /messages/:id/report`, or the thread's own route for a reply.
    Report {
        message_id: String,
        thread_id: Option<String>,
        reason: report::Reason,
        detail: String,
    },
    /// `POST /threads` then `thread:join` then the first page.
    OpenThread {
        parent_message_id: String,
    },
    OpenPost {
        thread_id: String,
    },
    LoadThread {
        thread_id: String,
        before: Option<BeforeCursor>,
    },
    LeaveThread {
        thread_id: String,
    },
    ThreadReply {
        thread_id: String,
        content: String,
        nonce: String,
    },
    /// Upload (single or chunked by size), then `message:send` type `file` with `ack_id`
    /// (reported as SendAcked/Failed). `upload_id` names the chunk session; `resume` asks
    /// the backend to continue that session instead of starting a new one (failed-row retry).
    UploadAndSend {
        server_id: String,
        channel_id: String,
        file_name: String,
        mime: String,
        source: UploadSource,
        caption: String,
        ack_id: String,
        upload_id: String,
        resume: bool,
        /// Immutable identity from the durable session record; verified before sending.
        expected_sha256: Option<String>,
    },
    /// Fetch an image attachment for inline display.
    FetchAttachment {
        url: String,
    },
    /// Download an attachment into the user's Downloads folder.
    SaveAttachment {
        url: String,
        file_name: String,
    },
    /// `POST /channels/:cid/read` for a message seen live.
    MarkChannelRead {
        channel_id: String,
        message_id: String,
    },
}

/// Backend → state messaging events (wrapped in `state::NetEvent::Messaging`).
#[derive(Debug, Clone)]
pub enum Event {
    Inbox {
        dms: Vec<DmConversation>,
        groups: Vec<GroupDm>,
    },
    DmOpened(DmConversation),
    GroupCreated(GroupDm),
    History {
        key: ConvKey,
        messages: Vec<Message>,
        older: bool,
    },
    /// A server broadcast (`bridge_net::messaging::classify`).
    Live(MessagingEvent),
    ConvSent {
        key: ConvKey,
        nonce: String,
        message: Message,
    },
    ConvSendFailed {
        key: ConvKey,
        nonce: String,
        error: String,
    },
    /// An edit, delete or reaction the server refused (state is unchanged: nothing was applied).
    MutationFailed {
        what: String,
        error: String,
    },
    /// The moderators have a report; not `created`: they already had one from this user.
    Reported {
        message_id: String,
        created: bool,
    },
    /// `refused`: this message cannot be reported, so that trying again is no use.
    ReportFailed {
        message_id: String,
        refused: bool,
    },
    ThreadOpened(Thread),
    ThreadOpenFailed {
        root_id: String,
        error: String,
    },
    ThreadHistory {
        thread_id: String,
        messages: Vec<Message>,
        older: bool,
    },
    ThreadReplied {
        thread_id: String,
        nonce: String,
        message: Message,
    },
    ThreadReplyFailed {
        thread_id: String,
        nonce: String,
        error: String,
    },
    Attachment {
        url: String,
        mime: String,
        bytes: Arc<Vec<u8>>,
    },
    AttachmentFailed {
        url: String,
        error: String,
    },
    Saved {
        path: String,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum AttachmentState {
    Loading,
    Loaded { mime: String, bytes: Arc<Vec<u8>> },
    Failed(String),
}

/// The thread side panel.
#[derive(Debug, Default)]
pub struct ThreadPane {
    /// The message the thread hangs on, or the thread itself when it is a forum post.
    pub root_id: String,
    pub channel_id: String,
    pub thread: Option<Thread>,
    pub log: ChannelLog,
    pub error: Option<String>,
}

/// An edit in progress in the composer.
#[derive(Debug, Clone, PartialEq)]
pub struct EditDraft {
    pub channel_id: String,
    pub message_id: String,
    pub base_version: f64,
    pub original: String,
}

/// Where the composer sends.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ComposerTarget {
    #[default]
    Main,
    Thread,
}

/// All conversation-side state.
#[derive(Debug, Default)]
pub struct Inbox {
    /// Newest activity first.
    pub convs: Vec<ConvSummary>,
    pub logs: std::collections::HashMap<ConvKey, ChannelLog>,
    /// With their members, by id.
    pub groups: std::collections::HashMap<String, GroupDm>,
    pub selected: Option<ConvKey>,
    pub thread: Option<ThreadPane>,
    pub editing: Option<EditDraft>,
    /// The channel, and the message there that the next one answers.
    pub answering: Option<(String, Quote)>,
    pub report: Option<ReportDraft>,
    pub target: ComposerTarget,
    pub attachments: std::collections::HashMap<String, AttachmentState>,
    /// User id → display name, learned from conversations and authors (for `<@id>` mentions).
    pub names: std::collections::HashMap<String, String>,
    /// Mentions of me received while looking elsewhere.
    pub mentions: u32,
    /// Last user-facing outcome (saved file, refused upload, ...).
    pub notice: Option<String>,
    pub(crate) loaded: bool,
}

/// Page size of conversation and thread history (the server caps at 100).
pub const CONV_PAGE: u32 = 50;
