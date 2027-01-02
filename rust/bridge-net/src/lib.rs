//! Bridge network client for native shells (workstream D, GPUI development client).
//!
//! Moved from `prototypes/gpui-client/bridge-api` into the shared `rust/` workspace (owner: C).
//! The wire behaviour is unchanged; the only code additions are `Debug` impls required by the
//! workspace lints. Hermetic tests: `tests/rest_hermetic.rs`, `tests/realtime_hermetic.rs`.
//!
//! Contracts mirrored from the server (read, not modified):
//! * REST (`server/app/setupRoutes.ts`, canonical `/api/v1` prefix):
//!   `POST /login`, `POST /register`, `POST /refresh` (httpOnly `bridge_refresh` cookie),
//!   `GET /me`, `GET /csrf-token` → `{ token }`, `GET /servers`, `GET /servers/:sid/channels`,
//!   `GET /channels/:cid/messages?limit&before` → `{ messages, hasMore, nextCursor, ... }`,
//!   dev/test helpers `POST /servers`, `POST /servers/:sid/channels`, invites.
//!   Mutations with a bearer token need `X-CSRF-Token` (`server/middleware/csrf.ts`).
//!   Login/register score header shape (`server/lib/captcha.ts::getBotScore`); this client sends an
//!   honest User-Agent plus the ordinary Accept* / Connection / Content-Type headers (score 0).
//! * Socket.IO (`server/socket/**`): handshake `auth.token`, server confirms with
//!   `userAuthenticated`; `channel:join` / `channel:leave` (room `channel:<id>`), `message:send`
//!   `{channelId, serverId, content, ackId, _tmpId}` → private `message:ack` (idempotent per ackId,
//!   `server/lib/deliveryAck.ts`) and room broadcast `message:new`; refusals arrive as
//!   `error:message|error:slowmode|error:spam|error:timeout` echoing `ackId`.
//!
//! Every call is async on tokio. A GPUI shell runs [`Runtime`] on its own thread and awaits the
//! returned `JoinHandle`s / channel receivers from GPUI's executor (both are runtime-agnostic).

mod appeals;
mod assets;
mod bots;
mod calls;
mod e2ee;
pub mod events;
pub mod forum;
pub mod g7;
pub mod games;
mod kept;
pub mod live_page;
pub mod messaging;
pub mod models;
mod packages;
pub mod page_crdt;
pub mod pages;
mod pairing;
pub mod polls;
mod reaction_roles;
pub mod realtime;
pub mod release;
pub mod rest;
mod security;
mod session;
mod settings;
pub mod social;
mod stage;
pub mod timeline;
mod voice_messages;

pub use e2ee::{
    Sealed, SealedAppend, SealedChange, SealedConversation, SealedDevice, SealedInvitation,
    SealedLine, SealedLog, SealedState, refusal,
};
pub use events::{
    Coming, EVENT_ABOUT_MAX, EVENT_PLACE_MAX, EVENT_TIMES, EVENT_TITLE_MAX, EventDraft,
    EventPerson, EventScope, Repeat, ServerEvent,
};
pub use forum::{
    ForumPosts, ForumQuery, ForumSort, NewPost, POST_TAG_LEN, POST_TAGS_MAX, POST_TEXT_MAX,
    POST_TITLE_MAX, PostFlag,
};
pub use g7::{
    ChannelPref, InboxCounts, InboxDestination, InboxItem, InboxPlace, InboxResponse, InboxSender,
    MutedPlaces, NotificationPrefs, SearchChannel, SearchMessage, SearchQuery, SearchResults,
    UnreadChannel, UnreadChannels,
};
pub use kept::Keeper;
pub use messaging::{
    BeforeCursor, ChunkResumeState, MessagingEvent, sha256_hex, stream_file_sha256_hex,
};
pub use models::*;
pub use realtime::{Realtime, RealtimeEvent, SendAck};
pub use rest::{
    ACCESS_REQUEST_CATEGORIES, Api, EXPORT_STEP_UP_SCOPE, LoginOutcome,
    MAX_COMMUNITY_ATTESTED_PAIR_BYTES, MAX_COMMUNITY_STRUCTURE_BYTES, MAX_PERSONAL_EXPORT_BYTES,
    MAX_PORTABLE_IDENTITY_BYTES, STEP_UP_HEADER, STEP_UP_SCOPES, StepUpGrant,
    validate_community_attested_pair, validate_community_structure, validate_personal_export,
    validate_portable_identity,
};

pub use appeals::{
    APPEAL_ANSWER_MAX, APPEAL_TEXT_MAX, Decision, OpenAppeal, OpenAppeals, OwnAppeal, Verdict,
};
pub use assets::{
    PICTURE_BYTES, PictureOf, SOUND_BYTES, STICKER_BYTES, STICKERS_AT_ONCE, Sound, SoundPage,
    SoundQuery, SoundView, StickerItem, StickerPack,
};
pub use bots::{
    BOT_NAME_MAX, BotCommand, CommandGate, FEED_EVENTS, Feed, FeedDraft, ListedBot, ServerBot,
    Webhook,
};
pub use calls::{IceConfig, IceServer};
pub use games::{
    Achievement, GameCourse, GameRecord, GameResults, Match, PairingState, Standing,
    TOURNAMENT_NAME_MAX, TOURNAMENT_PLACES, Tournament, TournamentPlayer, TournamentState,
    Tournaments,
};
pub use packages::{
    InstalledPackage, PACKAGE_REPORT_MAX, Package, PackageConsent, PackageDetail, PackageKind,
    PackagePage, PackageQuery, Publisher,
};
pub use pages::{
    ChannelNotes, ChannelPage, ChannelTask, MayWrite, PAGE_TEXT_MAX, PAGE_TITLE_MAX, PageHead,
    PageVersion, TASK_TITLE_MAX, TaskPart, page_now, page_refusal,
};
pub use pairing::{
    Answered, Pairing, PairingDevice, PairingOffer, PairingRefusal, shown_pair_code, tidy_pair_code,
};
pub use polls::{
    NewPoll, POLL_OPTION_MAX, POLL_OPTIONS, POLL_QUESTION_MAX, Poll, PollOption,
    SCHEDULED_TEXT_MAX, ScheduledMessage,
};
pub use reaction_roles::{NewReactionRule, REACTION_MAX, ReactionRule};
pub use security::{
    AccountActivity, AccountSession, AccountSessions, ActivityPage, Enrolment, PASSWORD_MAX,
    PASSWORD_MIN, Passkey, Proof, TwoFactor,
};
pub use settings::{ChannelPlace, ChannelRule, ChannelRules, ChannelSetting, EVERYONE};
pub use social::{BlockedUser, FriendRequest, MemberPage, SavedDestination, SavedItem, SavedKind};
pub use stage::{StagePerson, StageRoom};
pub use voice_messages::{FormFile, VoiceInfo, VoiceTo};

#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    #[error("http {status}: {body}")]
    Http { status: u16, body: String },
    /// `403 { error: "STEP_UP_REQUIRED", action, scope }` — a fresh step-up proof is needed.
    #[error("step-up required for {action} ({scope})")]
    StepUpRequired { action: String, scope: String },
    /// The export response exceeded the client's size limit and was discarded.
    #[error("export exceeds size limit ({max_bytes} bytes)")]
    ExportTooLarge { max_bytes: usize },
    /// A downloaded export failed client-side format/version/source validation.
    #[error("invalid export: {0}")]
    ExportInvalid(String),
    /// The server takes neither the token nor the refresh cookie any more: sign in again.
    #[error("the session has ended; sign in again")]
    SessionEnded,
    #[error("transport: {0}")]
    Transport(String),
    #[error("decode: {0}")]
    Decode(String),
    #[error("socket: {0}")]
    Socket(String),
    #[error("timed out: {0}")]
    Timeout(String),
    #[error("refused by server: {event} {payload}")]
    Refused {
        event: String,
        payload: serde_json::Value,
    },
    #[error("two-factor authentication required")]
    TwoFactorRequired,
    /// The second-factor code was not accepted (wrong, already used, malformed or rate limited);
    /// the same challenge may be retried with another code.
    #[error("two-factor code not accepted: {0}")]
    TwoFactorCodeRejected(String),
    /// The two-factor challenge is used, expired or unknown: sign in with the password again.
    #[error("two-factor challenge expired; sign in again")]
    TwoFactorChallengeExpired,
}

impl ApiError {
    pub fn status(&self) -> Option<u16> {
        match self {
            ApiError::Http { status, .. } => Some(*status),
            _ => None,
        }
    }
}

pub type Result<T> = std::result::Result<T, ApiError>;

macro_rules! user_agent {
    ($system:literal) => {
        user_agent!("BridgeDesktop-GPUI/", $system)
    };
    ($name:literal, $system:literal) => {
        concat!(
            $name,
            env!("CARGO_PKG_VERSION"),
            " (native; ",
            $system,
            "; +prototype)"
        )
    };
}

/// Identification sent with every request. Honest: no browser impersonation.
/// The system is named so that the owner recognises the session among theirs.
pub const USER_AGENT: &str = if cfg!(target_os = "windows") {
    user_agent!("windows")
} else if cfg!(target_os = "macos") {
    user_agent!("macos")
} else if cfg!(target_os = "linux") {
    user_agent!("linux")
} else if cfg!(target_os = "android") {
    user_agent!("BridgeMobile/", "android")
} else if cfg!(target_os = "ios") {
    user_agent!("BridgeMobile/", "ios")
} else {
    user_agent!("other")
};

/// A dedicated multi-thread tokio runtime for shells that are not tokio-based (GPUI).
pub struct Runtime {
    rt: tokio::runtime::Runtime,
}

impl std::fmt::Debug for Runtime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Runtime").finish_non_exhaustive()
    }
}

impl Runtime {
    pub fn new() -> std::io::Result<Self> {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("bridge-net")
            .enable_all()
            .build()?;
        Ok(Self { rt })
    }

    pub fn handle(&self) -> tokio::runtime::Handle {
        self.rt.handle().clone()
    }

    /// Run `fut` on the network runtime; the returned handle can be awaited from any executor.
    pub fn spawn<F>(&self, fut: F) -> tokio::task::JoinHandle<F::Output>
    where
        F: std::future::Future + Send + 'static,
        F::Output: Send + 'static,
    {
        self.rt.spawn(fut)
    }
}

/// Random opaque id (ackId / _tmpId). The server accepts 1..=64 chars.
pub fn random_id(prefix: &str) -> String {
    use rand::Rng;
    let mut rng = rand::rng();
    let n: u128 = rng.random();
    format!("{prefix}-{n:032x}")
}
