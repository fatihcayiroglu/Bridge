//! Shell-independent client state: a reducer from network events and user intents to state
//! changes plus backend commands. No GPUI here, so every rule is unit-testable.

use crate::i18n::Said;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

use bridge_net::{
    ActivitySession, Category, Channel, ChannelList, Message, MessagePage, Server, User, timeline,
};
use bridge_shell::deeplink::{self, DeepLink};
use bridge_shell::global_hotkeys::{Event as HotkeyEvent, HotkeyAction};
use bridge_voice::video::VideoKind;

use crate::calls;
use crate::control::{ControlCommand, ControlUi};
use crate::control_ui::ControlChoice;
use crate::draw_ui::{ActivityStroke, DrawActivityUi, DrawParticipant, DrawUi, StrokePoint};
use crate::i18n::{self, Locale, Msg};
use crate::media::{CaptureAction, CaptureChoices, CaptureStatus, Share};
use crate::messaging::{self, Inbox, RowMeta};
use crate::moderation;
use crate::notes;
use crate::notifications;
use crate::sealed;
use crate::search;
use crate::social;
use crate::stage;
use crate::world::game::Phase;
use crate::world::{Outcome, WorldCommand, WorldEvent, WorldNotice, WorldUi};
use bridge_game_core::avatar::Appearance;

mod access;
pub use access::AccessChange;
use access::AccessState;

/// A password or second-factor code on its way to the backend. `Debug` never shows it, so a
/// logged or failed-assertion `Command` cannot leak it.
#[derive(Clone, PartialEq, Eq)]
pub struct Secret(String);

impl Secret {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Secret(<redacted>)")
    }
}

/// Where sign-in stands. The backend signs in by itself when it was started with credentials
/// (`--user/--password` or the environment); otherwise, or when that fails, the app asks.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum SignIn {
    /// The backend is signing in (startup credentials or the last submit).
    #[default]
    Pending,
    /// Ask for username and password; `error` explains the last failure.
    Credentials {
        error: Option<Said>,
    },
    /// The password was accepted; ask for the TOTP or backup code.
    TwoFactor {
        error: Option<Said>,
    },
    /// A device that is signed in lets this one in.
    Pairing(Pairing),
    SignedIn,
}

/// The code this device shows. With neither, it is being got.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Pairing {
    /// As it is read, and as squares.
    pub shown: Option<(String, Vec<String>)>,
    /// Until when the server says it is valid.
    pub until: Option<SystemTime>,
    /// The server does not answer now; it is asked again.
    pub lost: bool,
    /// Somebody has opened the code on the other device.
    pub read: bool,
    /// Why this try is over.
    pub error: Option<Said>,
}

impl Pairing {
    /// How it stands, while there is a code.
    pub fn stands(&self) -> Msg {
        match (self.lost, self.read) {
            (true, _) => Msg::PairLost,
            (_, true) => Msg::PairSeen,
            _ => Msg::PairWaiting,
        }
    }

    /// Seconds the code is still valid.
    pub fn left(&self, now: SystemTime) -> Option<u64> {
        let left = self.until?.duration_since(now).unwrap_or_default();
        Some(left.as_secs() + u64::from(left.subsec_nanos() > 0))
    }
}

/// What the server lets nobody try again before some time has gone by. It alone decides; this only
/// spares somebody presses that would be refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignInWait {
    pub seconds: u64,
    /// A code, not a password.
    pub code: bool,
    /// Only this name waits, any other may be tried.
    pub name: Option<String>,
    pub since: SystemTime,
}

impl SignInWait {
    /// Seconds left for `name`, if any. A clock that is set back makes it no longer.
    pub fn left(&self, name: &str, now: SystemTime) -> Option<u64> {
        let other = |only: &String| *only != name.trim().to_lowercase();
        if self.name.as_ref().is_some_and(other) {
            return None;
        }
        let gone = now.duration_since(self.since).unwrap_or_default();
        let left = Duration::from_secs(self.seconds).checked_sub(gone)?;
        // The second that has begun counts.
        Some(left.as_secs() + u64::from(left.subsec_nanos() > 0)).filter(|left| *left > 0)
    }
}

/// Work for the backend (network). The UI never talks to the network directly.
#[derive(Debug, Clone, PartialEq)]
pub enum Command {
    /// See how long the server takes to answer.
    Reach,
    /// A decision or an input event for Controller Pass.
    Control(ControlCommand),
    /// Something this person does in the 3D world of `channel_id`.
    World {
        channel_id: String,
        command: WorldCommand,
    },
    /// Ask one member to a game.
    Invite {
        of: SeekOf,
        user_id: String,
    },
    /// Look for others to play with until told otherwise.
    Seek(Option<SeekOf>),
    /// Sign in with credentials typed into the app.
    SignIn {
        username: String,
        password: Secret,
    },
    /// Second sign-in step: a TOTP or backup code for the pending challenge.
    TwoFactorCode {
        code: Secret,
    },
    /// Get a code with which a signed-in device lets this one in, and wait for its answer.
    PairDevice,
    /// Abandon the pending two-factor challenge or pairing and ask for the password again.
    CancelSignIn,
    /// Look now whether the server answers, on the sign-in form.
    LookForServer,
    LoadServers {
        query: u64,
    },
    LoadChannels {
        query: u64,
        server_id: String,
    },
    LoadHistory {
        channel_id: String,
        cursor: Option<String>,
    },
    JoinChannel {
        channel_id: String,
    },
    LeaveChannel {
        channel_id: String,
    },
    Send {
        server_id: String,
        channel_id: String,
        content: String,
        ack_id: String,
        /// The message it answers.
        reply_to: Option<String>,
    },
    JoinVoice {
        attempt: u64,
        server_id: String,
        channel_id: String,
        /// Bits of sound a second the channel gives each speaker.
        bitrate: Option<u32>,
        /// Without a microphone: the audience of a stage.
        listen: bool,
    },
    LeaveVoice,
    LoadVoiceActivity {
        attempt: u64,
        query: u64,
        channel_id: String,
    },
    /// Mute/deafen/push-to-talk apply at once; device choices at the next join.
    VoicePrefs(VoicePrefs),
    /// Push-to-talk key held (true) or released (false).
    TalkKey(bool),
    ListAudioDevices,
    ListCaptureTargets,
    Capture {
        attempt: u64,
        action: CaptureAction,
    },
    /// Conversations, reactions, threads, attachments, edits (workstream G2, `messaging`).
    Messaging(messaging::Cmd),
    /// Search and message discovery (workstream G7, `search`).
    Search(search::Cmd),
    /// Notifications and notification preferences (workstream G7, `notifications`).
    Notifications(notifications::Cmd),
    /// Moderation: reports, audit log, timeout, kick, ban (workstream G7, `moderation`).
    Moderation(moderation::Cmd),
    /// Friends, pinned and saved messages (`social`).
    Social(social::Cmd),
    Call(calls::Cmd),
    Note(notes::Cmd),
    Stage(stage::Cmd),
    /// Encrypted conversations.
    Sealed(sealed::Cmd),
    /// `POST /servers/invites/<code>/use` for a `bridge://invite/<code>` deep link.
    UseInvite {
        generation: u64,
        code: String,
    },
    LoadDeepLinkServers {
        generation: u64,
    },
    LoadDeepLinkChannels {
        generation: u64,
        server_id: String,
    },
    /// Start a Chess activity on the joined voice channel (`activity:start`).
    ChessStart {
        channel_id: String,
    },
    /// Join a running Chess activity (`activity:join` + `chess:join`).
    ChessJoin {
        channel_id: String,
        session_id: String,
    },
    /// Submit one algebraic move (`chess:move`); the server validates legality.
    ChessMove {
        channel_id: String,
        session_id: String,
        from: String,
        to: String,
        promote_to: Option<ChessPromotion>,
    },
    ChessResign {
        channel_id: String,
        session_id: String,
    },
    ChessDrawOffer {
        channel_id: String,
        session_id: String,
    },
    ChessDrawAccept {
        channel_id: String,
        session_id: String,
    },
    /// Canvas (Draw Together) commands, mirroring server/socket/handlers/canvas.ts.
    CanvasJoin {
        channel_id: String,
    },
    CanvasLeave {
        channel_id: String,
    },
    CanvasDraw {
        channel_id: String,
        stroke: serde_json::Value,
    },
    CanvasStrokeDelete {
        channel_id: String,
        stroke_id: String,
    },
    CanvasClear {
        channel_id: String,
    },
    CanvasStateRequest {
        channel_id: String,
    },
    /// Start a non-Chess activity (draw-together / watch-together) on the voice channel.
    ActivityStart {
        activity_id: String,
        channel_id: String,
    },
    /// Join the running activity (`activity:join` only; draw/watch join follows).
    ActivityJoin {
        channel_id: String,
        session_id: String,
    },
    /// Draw Together activity (`draw:*` wire, session-scoped).
    DrawJoin {
        channel_id: String,
        session_id: String,
    },
    DrawLeave {
        channel_id: String,
    },
    DrawStrokeStart {
        channel_id: String,
        stroke_id: String,
        tool: String,
        color: String,
        size: u8,
        opacity: f64,
        points: Vec<StrokePoint>,
        text: Option<String>,
    },
    DrawStrokePoints {
        channel_id: String,
        stroke_id: String,
        point_offset: usize,
        points: Vec<StrokePoint>,
    },
    DrawStrokeEnd {
        channel_id: String,
        stroke_id: String,
        points: Vec<StrokePoint>,
    },
    DrawUndo {
        channel_id: String,
    },
    DrawClear {
        channel_id: String,
    },
    DrawTool {
        channel_id: String,
        tool: String,
        color: String,
        size: u8,
        opacity: f64,
    },
    DrawCursor {
        channel_id: String,
        x: f64,
        y: f64,
    },
    /// Watch Together activity (`wt:*` wire, host-controlled, revision-ordered).
    WatchJoin {
        channel_id: String,
        session_id: String,
    },
    WatchLeave {
        channel_id: String,
    },
    WatchLoad {
        channel_id: String,
        video_id: String,
    },
    WatchPlay {
        channel_id: String,
        position_ms: u64,
    },
    WatchPause {
        channel_id: String,
        position_ms: u64,
    },
    WatchSeek {
        channel_id: String,
        position_ms: u64,
    },
    WatchSyncRequest {
        channel_id: String,
    },
    /// Anyone watching: add a video to the queue.
    WatchQueueAdd {
        channel_id: String,
        video_id: String,
    },
    /// The host any item, others their own.
    WatchQueueRemove {
        channel_id: String,
        item_id: String,
    },
    /// Host only: move an item to `to_index`.
    WatchQueueMove {
        channel_id: String,
        item_id: String,
        to_index: usize,
    },
    /// Host only: load the first item of the queue.
    WatchNext {
        channel_id: String,
    },
    /// Host only: hand control to another person watching.
    WatchHandover {
        channel_id: String,
        to_user_id: String,
    },
    Shutdown,
    /// End this session, here and on the server.
    SignOut,
}

/// Promotion choices from the arbiter's chess move contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChessPromotion {
    Queen,
    Rook,
    Bishop,
    Knight,
}

impl ChessPromotion {
    pub(crate) fn wire(self) -> &'static str {
        match self {
            Self::Queen => "Q",
            Self::Rook => "R",
            Self::Bishop => "B",
            Self::Knight => "N",
        }
    }
}

/// Server-published Chess position (the subset `chess-arbiter.ts::_publicState` sends).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChessState {
    /// 64 squares row-major, row 0 = rank 8, file 0 = a; `None` is empty.
    pub board: Vec<Option<String>>,
    pub turn: String,
    pub white_user_id: Option<String>,
    pub black_user_id: Option<String>,
    pub in_check: bool,
    pub game_over: bool,
    pub result: Option<String>,
    pub draw_offered_by: Option<String>,
}

impl ChessState {
    fn seat_for(&self, user_id: &str) -> Option<&'static str> {
        if self.white_user_id.as_deref() == Some(user_id) {
            Some("w")
        } else if self.black_user_id.as_deref() == Some(user_id) {
            Some("b")
        } else {
            None
        }
    }

    /// Parse the server's `state` object. Any shape the board contract does not describe is
    /// rejected, so a malformed event can never replace a valid position.
    pub fn from_json(value: &serde_json::Value) -> Option<Self> {
        let rows = value.get("board")?.as_array()?;
        if rows.len() != 8 {
            return None;
        }
        let mut board = Vec::with_capacity(64);
        for row in rows {
            let row = row.as_array()?;
            if row.len() != 8 {
                return None;
            }
            for square in row {
                board.push(match square {
                    serde_json::Value::Null => None,
                    serde_json::Value::String(piece) if piece.len() == 2 => Some(piece.clone()),
                    _ => return None,
                });
            }
        }
        let turn = value.get("turn")?.as_str()?;
        if turn != "w" && turn != "b" {
            return None;
        }
        let text = |key: &str| {
            value
                .get(key)
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        };
        Some(Self {
            board,
            turn: turn.to_string(),
            white_user_id: text("whiteUserId"),
            black_user_id: text("blackUserId"),
            in_check: value
                .get("inCheck")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false),
            game_over: value
                .get("gameOver")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false),
            result: text("result"),
            draw_offered_by: text("drawOfferedBy"),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingChessPromotion {
    from: (usize, usize),
    to: (usize, usize),
}

/// Native Chess panel: the session on the current voice channel plus our seat.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChessUi {
    pub channel_id: String,
    pub session_id: String,
    /// `"w"`/`"b"` for a player, `None` for a spectator (and before seats are assigned).
    pub color: Option<String>,
    pub game: Option<ChessState>,
    /// First clicked square while picking a move.
    pub selected: Option<(usize, usize)>,
    pub pending_promotion: Option<PendingChessPromotion>,
    /// Last refusal or outcome text from the server.
    pub notice: Option<String>,
    /// User who offered a draw (the server allows only one pending offer).
    pub draw_offered_by: Option<String>,
}

/// Chess socket events, already attributed to the current voice channel by the backend.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChessEvent {
    ActivityStarted {
        activity_id: String,
        session_id: String,
        host_user_id: String,
    },
    ActivityEnded {
        session_id: String,
    },
    ActivityError {
        message: String,
    },
    Joined {
        color: Option<String>,
        state: ChessState,
    },
    State {
        color: Option<String>,
        state: ChessState,
    },
    Started {
        state: ChessState,
    },
    MoveApplied {
        state: ChessState,
    },
    Invalid {
        reason: String,
    },
    GameOver {
        result: String,
        reason: String,
        state: ChessState,
    },
    DrawOffered {
        by: String,
    },
}

#[derive(Debug, Clone)]
pub enum CanvasEvent {
    StateSync {
        strokes: Vec<serde_json::Value>,
        cleared_at: Option<u64>,
    },
    Draw {
        stroke: serde_json::Value,
    },
    StrokeDelete {
        stroke_id: String,
    },
    Clear {
        cleared_at: Option<u64>,
    },
}

/// Draw Together activity socket events, attributed by the backend to the
/// current voice attempt/channel (the server's stroke packets carry no
/// session id; the state snapshot does and is checked in the reducer).
#[derive(Debug, Clone)]
pub enum DrawActivityEvent {
    State {
        session_id: String,
        strokes: Vec<serde_json::Value>,
        participants: Vec<serde_json::Value>,
    },
    Stroke {
        stroke: serde_json::Value,
        point_offset: Option<usize>,
    },
    StrokeEnd {
        stroke_id: String,
        points: Option<Vec<StrokePoint>>,
    },
    Undo {
        stroke_id: String,
        by_user_id: String,
    },
    Clear,
    Ended,
    HostChanged {
        new_host_user_id: Option<String>,
    },
    ParticipantJoined {
        user_id: String,
        display_name: String,
        color: String,
    },
    ParticipantLeft {
        user_id: String,
        display_name: String,
        still_present: bool,
    },
    Cursor {
        user_id: String,
        x: f64,
        y: f64,
    },
    Tool {
        user_id: String,
        tool: String,
        color: String,
        size: u8,
    },
    Error {
        message: String,
    },
}

/// Watch Together socket events (`wt:*`), revision-ordered by the server.
#[derive(Debug, Clone)]
pub enum WatchEvent {
    State {
        session_id: String,
        video_id: Option<String>,
        playing: bool,
        position_ms: u64,
        updated_at: u64,
        revision: u64,
        participants: Vec<String>,
        /// Who is watching, by name (user id, display name).
        names: Vec<(String, String)>,
        host_user_id: Option<String>,
        queue: Vec<WatchQueued>,
    },
    Load {
        video_id: String,
        revision: u64,
        /// What is left in the queue when this was loaded from it.
        queue: Option<Vec<WatchQueued>>,
    },
    /// What plays next changed (D10-21-09).
    Queue {
        queue: Vec<WatchQueued>,
        revision: u64,
    },
    Play {
        position_ms: u64,
        updated_at: u64,
        revision: u64,
    },
    Pause {
        position_ms: u64,
        updated_at: u64,
        revision: u64,
    },
    Seek {
        position_ms: u64,
        updated_at: u64,
        revision: u64,
    },
    ParticipantJoined {
        user_id: String,
        display_name: Option<String>,
    },
    ParticipantLeft {
        user_id: String,
    },
    HostChanged {
        new_host_user_id: Option<String>,
    },
    Ended,
    Error {
        message: String,
    },
}

/// Native Watch Together panel: server-authoritative playback state.
#[derive(Debug, Clone, PartialEq)]
pub struct WatchUi {
    pub channel_id: String,
    pub session_id: String,
    pub video_id: Option<String>,
    pub playing: bool,
    /// Authoritative position at `updated_at` (server clock, ms).
    pub position_ms: u64,
    pub updated_at: u64,
    pub revision: u64,
    pub participants: Vec<String>,
    /// Display names of who is watching, by user id.
    pub names: std::collections::BTreeMap<String, String>,
    pub host_user_id: Option<String>,
    pub notice: Option<String>,
    /// What plays next, in order (D10-21-09).
    pub queue: Vec<WatchQueued>,
}

/// One video waiting in the Watch Together queue.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatchQueued {
    pub id: String,
    pub video_id: String,
    pub added_by: String,
    pub added_by_name: String,
}

pub const WATCH_MAX_POSITION_MS: u64 = 86_400_000;

impl WatchUi {
    pub fn is_host(&self, me: &str) -> bool {
        self.host_user_id.as_deref() == Some(me)
    }

    /// A name to show for someone watching: their display name, or their id when none was given.
    pub fn name_of(&self, user_id: &str) -> String {
        self.names
            .get(user_id)
            .cloned()
            .unwrap_or_else(|| user_id.to_string())
    }

    /// Extrapolated authoritative position at `now_ms` (server clock):
    /// elapsed time is added only while playing, clamped to the wire max.
    pub fn position_at(&self, now_ms: u64) -> u64 {
        let elapsed = if self.playing {
            now_ms.saturating_sub(self.updated_at)
        } else {
            0
        };
        self.position_ms
            .saturating_add(elapsed)
            .min(WATCH_MAX_POSITION_MS)
    }
}

/// One sound or picture of the voice channel, as counted since it began.
#[derive(Debug, Clone, PartialEq)]
pub struct MediaFlow {
    pub producer: String,
    /// Whose it is; empty for what this client sends.
    pub name: String,
    /// `None`: sound.
    pub picture: Option<bridge_voice::video::VideoKind>,
    pub flow: bridge_voice::Flow,
    pub packets: u64,
    pub lost: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MediaLook {
    pub at: std::time::Instant,
    /// To the server that has the channel and back, as its reports say.
    pub round_trip: Option<std::time::Duration>,
    pub flows: Vec<MediaFlow>,
}

/// The user's voice preferences (sent to the backend whole on every change).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VoicePrefs {
    pub muted: bool,
    pub deafened: bool,
    pub push_to_talk: bool,
    /// Device ids from [`AudioDevices`]; `None` is the system default.
    pub input_device: Option<String>,
    pub output_device: Option<String>,
    /// How loud a person is heard, in percent, by user id. Who is not named is heard as sent.
    pub volumes: BTreeMap<String, u8>,
    /// The microphone's echo canceller, noise suppressor (D15-04-12) and automatic gain (D14-03-03) are on unless the
    /// person turned them off.
    pub echo_off: bool,
    pub noise_off: bool,
    pub gain_off: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceChoice {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AudioDevices {
    pub host: String,
    pub inputs: Vec<DeviceChoice>,
    pub outputs: Vec<DeviceChoice>,
    pub error: Option<String>,
}

const DEVICES_EVERY_MS: i64 = 10_000;

/// What to say of the devices between two readings: one that went away and was chosen comes first, since the call
/// now goes through the system's own; then one that came. Nothing when nothing changed.
fn device_change(before: &AudioDevices, now: &AudioDevices, prefs: &VoicePrefs) -> Option<String> {
    let both = |list: &AudioDevices| {
        list.inputs
            .iter()
            .chain(&list.outputs)
            .map(|d| (d.id.clone(), d.name.clone()))
            .collect::<Vec<_>>()
    };
    let (was, is) = (both(before), both(now));
    let chosen = [&prefs.input_device, &prefs.output_device];
    let went = was.iter().find(|(id, _)| {
        !is.iter().any(|(i, _)| i == id) && chosen.iter().any(|c| c.as_deref() == Some(id))
    });
    if let Some((_, name)) = went {
        return Some(crate::i18n::tf(
            crate::i18n::Msg::DeviceWent,
            &[("name", name)],
        ));
    }
    let came = is
        .iter()
        .find(|(id, _)| !was.iter().any(|(w, _)| w == id))?;
    Some(crate::i18n::tf(
        crate::i18n::Msg::DeviceCame,
        &[("name", &came.1)],
    ))
}

/// Live meters (0–100 peak) and whether the microphone is transmitting now.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct AudioLevels {
    pub mic: u8,
    pub speaker: u8,
    pub transmitting: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum VoicePhase {
    Joining,
    Connected,
    Failed(String),
}

/// Voice status shown in the UI and the accessibility tree (media counters only, no audio).
#[derive(Debug, Clone, PartialEq)]
pub struct VoiceUi {
    pub channel_id: String,
    pub phase: VoicePhase,
    pub sent_frames: u64,
    /// Remote audio producers currently consumed.
    pub peers: usize,
    pub received_rtp: u64,
    /// Sound packets that never came.
    pub lost_rtp: u64,
}

/// Somebody else in the voice channel this person is in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoicePerson {
    pub id: String,
    pub name: String,
    /// Behind their initials.
    pub color: Option<u32>,
    pub muted: bool,
    pub deafened: bool,
    pub speaking: bool,
    /// Their screen, their camera.
    pub shares: bool,
    pub camera: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnState {
    Connecting,
    Online,
    /// Transport dropped; the backend is reconnecting (sends wait and retry with their ackId).
    Reconnecting,
    Offline,
}

/// A game that others are looked for, in one community.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeekOf {
    pub server_id: String,
    pub game: &'static str,
}

/// The world, and the match in it, that a lost connection ended or that this person was asked to.
#[derive(Debug, Clone, PartialEq, Eq)]
struct WorldReturn {
    channel_id: String,
    game: Option<&'static str>,
}

/// Experimental features that are off on a server unless it announces them (`features:experimental`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Features {
    pub controller_pass: bool,
    pub social_world: bool,
}

impl Features {
    pub fn from_json(payload: &serde_json::Value) -> Self {
        let on = |key| payload.get(key).and_then(serde_json::Value::as_bool) == Some(true);
        Self {
            controller_pass: on("controllerPass"),
            social_world: on("socialWorld"),
        }
    }
}

/// Network → UI.
#[derive(Debug, Clone)]
pub enum NetEvent {
    /// How long the server took to answer.
    Reached(std::time::Duration),
    /// What was measured of the sound and the pictures of the voice channel.
    Media(MediaLook),
    /// Sent by the server after each connection.
    Features(Features),
    /// News from the 3D world of `channel_id`.
    World {
        channel_id: String,
        event: WorldEvent,
    },
    /// News for somebody who looks for others to play with.
    Seek(crate::social::SeekEvent),
    /// Controller Pass as it is now in this voice attempt; `None` after the room was left.
    Control {
        attempt: Option<u64>,
        ui: ControlUi,
    },
    /// No usable credentials: show the sign-in form.
    SignInNeeded,
    /// Whether the server answers, on the sign-in form.
    ServerThere(bool),
    /// The password was accepted and the account needs its second factor.
    TwoFactorNeeded,
    /// The code was not accepted; the same challenge takes another code.
    TwoFactorRejected(Said),
    Pairing(Pairing),
    /// The session is over; `error` says why, if this person did not end it.
    SignedOut {
        error: Option<Said>,
    },
    LoggedIn {
        user: User,
    },
    LoginFailed(Said),
    /// How long the server refuses to look at another try. The reason comes on its own.
    SignInHeld(SignInWait),
    Connection(ConnState),
    Servers {
        query: u64,
        result: Result<Vec<Server>, String>,
    },
    Channels {
        query: u64,
        server_id: String,
        result: Result<ChannelList, String>,
    },
    AccessChanged(AccessChange),
    History {
        channel_id: String,
        page: MessagePage,
        older: bool,
    },
    Message(Message),
    SendAcked {
        ack_id: String,
        message_id: String,
    },
    SendFailed {
        ack_id: String,
        error: String,
    },
    ChannelSendDeferred {
        ack_id: String,
        error: String,
    },
    /// Voice status for the join intent that established the session.
    Voice {
        attempt: u64,
        status: VoiceUi,
    },
    VoiceActivityChanged {
        attempt: u64,
        channel_id: String,
    },
    /// A moderator muted somebody in a call for everyone, or lifted it.
    VoiceServerMuted {
        channel_id: String,
        user_id: String,
        muted: bool,
    },
    VoiceActivity {
        attempt: u64,
        query: u64,
        channel_id: String,
        result: Result<Option<ActivitySession>, String>,
    },
    AudioDevices(AudioDevices),
    AudioLevels(AudioLevels),
    /// Sound packets come and lost, by person in the voice room, since their sound was taken.
    Hearing(HashMap<String, (u64, u64)>),
    /// Who else is in the voice channel, and who of them speaks.
    VoicePeople {
        attempt: u64,
        people: Vec<VoicePerson>,
    },
    CaptureTargets(CaptureChoices),
    CaptureStatus {
        attempt: u64,
        status: CaptureStatus,
    },
    CaptureError {
        attempt: u64,
        error: String,
    },
    /// A Chess socket event for the voice channel the backend is currently admitted to.
    Chess {
        attempt: u64,
        channel_id: String,
        session_id: Option<String>,
        event: ChessEvent,
    },
    /// A Canvas (Draw Together) socket event.
    Canvas {
        channel_id: String,
        event: CanvasEvent,
    },
    /// A Draw Together activity socket event on the current voice attempt.
    DrawActivity {
        attempt: u64,
        channel_id: String,
        session_id: Option<String>,
        event: DrawActivityEvent,
    },
    /// A Watch Together socket event on the current voice attempt.
    Watch {
        attempt: u64,
        channel_id: String,
        session_id: Option<String>,
        event: WatchEvent,
    },
    Messaging(messaging::Event),
    /// Search results (workstream G7).
    Search(search::Event),
    /// Notifications and preferences (workstream G7).
    Notifications(notifications::Event),
    /// Moderation events (workstream G7).
    Moderation(moderation::Event),
    /// Friends, pinned and saved messages.
    Social(social::Event),
    Call(calls::Event),
    Note(notes::Event),
    Stage(stage::Event),
    Sealed(sealed::Event),
    /// Somebody mentioned this person or answered them in a channel.
    Attention(crate::alerts::Attention),
    InviteResult {
        generation: u64,
        result: Result<String, String>,
    },
    DeepLinkServers {
        generation: u64,
        result: Result<Vec<Server>, String>,
    },
    DeepLinkChannels {
        generation: u64,
        server_id: String,
        result: Result<ChannelList, String>,
    },
    Error(String),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Delivery {
    Sent,
    Sending { ack_id: String },
    Failed { ack_id: String, error: String },
}

#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    pub id: String,
    pub author: String,
    pub content: String,
    pub created_at: f64,
    pub delivery: Delivery,
}

#[derive(Debug, Default)]
pub struct ChannelLog {
    pub rows: Vec<Row>,
    pub has_more: bool,
    pub older_cursor: Option<String>,
    pub loaded: bool,
    pub loading_older: bool,
    /// Per-row reactions, attachment, edit and thread state, by row id (see `messaging::RowMeta`).
    pub meta: HashMap<String, RowMeta>,
    /// Image attachments seen for the first time (drained into fetch commands).
    pub(crate) new_images: Vec<String>,
    /// Voice messages that do not say how long they are.
    pub(crate) new_voices: Vec<String>,
}

impl ChannelLog {
    /// Insert or replace a server message. Its own echo (`clientNonce` = the pending row's
    /// ack id) replaces the pending row, whatever order the ack and the broadcast arrive in.
    pub fn upsert_message(&mut self, m: &Message) {
        if let Some(n) = m.client_nonce.as_deref()
            && let Some(echo) = timeline::take_echo(&mut self.rows, n)
        {
            self.meta.remove(&echo.id);
        }
        if let Some(a) = m.attachment.as_ref().filter(|a| a.is_image()) {
            self.new_images.push(a.url.clone());
        }
        if let Some(sticker) = &m.sticker {
            self.new_images.push(sticker.url.clone());
        }
        if m.kind == "voice_message" && m.voice.is_none() {
            self.new_voices.push(m.id.clone());
        }
        let meta = RowMeta::of(m);
        self.new_images.extend(meta.face.picture.clone());
        self.meta.insert(m.id.clone(), meta);
        self.upsert(row_from(m));
    }

    /// What answers a message shows how it began: as it reads now, and nothing of it once it is gone.
    pub(crate) fn requote(&mut self, id: &str, words: Option<&str>) {
        let quotes = self.meta.values_mut().filter_map(|m| m.quote.as_mut());
        for quote in quotes.filter(|q| q.id == id && !q.gone) {
            quote.gone = words.is_none();
            quote.words = messaging::Quote::beginning(words.unwrap_or_default());
        }
    }

    /// Drop a message (deleted on the server). Returns whether it was here.
    pub fn remove_message(&mut self, id: &str) -> bool {
        self.meta.remove(id);
        self.requote(id, None);
        let before = self.rows.len();
        self.rows.retain(|r| r.id != id);
        self.rows.len() != before
    }

    /// Mark a pending row (by its ack id / nonce) failed.
    pub fn fail_pending(&mut self, ack: &str, error: &str) {
        for r in self.rows.iter_mut() {
            if matches!(&r.delivery, Delivery::Sending { ack_id } if ack_id == ack) {
                r.delivery = Delivery::Failed {
                    ack_id: ack.to_string(),
                    error: error.to_string(),
                };
            }
        }
    }

    /// The oldest delivered row, as the composite history cursor of DM/group/thread pages.
    pub fn oldest_cursor(&self) -> Option<bridge_net::BeforeCursor> {
        timeline::oldest(&self.rows).map(|r| bridge_net::BeforeCursor {
            created_at: r.created_at,
            id: r.id.clone(),
        })
    }

    pub(crate) fn index_of(&self, id: &str) -> Option<usize> {
        self.rows.iter().position(|r| r.id == id)
    }

    fn upsert(&mut self, row: Row) {
        timeline::put(&mut self.rows, row);
    }
}

impl timeline::Entry for Row {
    fn id(&self) -> &str {
        &self.id
    }

    fn created_at(&self) -> f64 {
        self.created_at
    }

    fn sent(&self) -> bool {
        matches!(self.delivery, Delivery::Sent)
    }

    fn nonce(&self) -> Option<&str> {
        match &self.delivery {
            Delivery::Sent => None,
            Delivery::Sending { ack_id } | Delivery::Failed { ack_id, .. } => Some(ack_id),
        }
    }
}

static NEXT_DEEP_LINK_GENERATION: AtomicU64 = AtomicU64::new(1);

#[derive(Debug)]
struct DeepLinkRequest {
    generation: u64,
    stage: DeepLinkStage,
}

#[derive(Debug)]
enum DeepLinkStage {
    AwaitingInviteConnection {
        code: String,
    },
    RedeemingInvite,
    LoadingServers {
        target: DeepLink,
    },
    LookingUpChannel {
        id: String,
        server_id: String,
        remaining: VecDeque<String>,
        incomplete: bool,
    },
}

/// Native GPUI panel state (workstream G7).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Panel {
    #[default]
    None,
    Search,
    Notifications,
    NotificationPrefs,
    Moderation,
    Roles,
    AutoMod,
    Community,
    Portability,
    Friends,
    Pins,
    Saved,
    /// Who plays along, and how the games ended.
    Games,
    /// Pages and tasks of the open channel.
    Pages,
    Polls,
    Later,
    Events,
    Servers,
    Groups,
    Profile,
    Appearance,
    /// The control center.
    Center,
    Stickers,
    Sounds,
    Bots,
    Marketplace,
    Security,
    /// What moderators decided about this account, and appeals.
    Appeals,
    Members,
    /// How the open conversation is encrypted.
    Sealed,
}

/// A destructive moderation request is bound to its originating identity and scope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingModeration {
    pub action: String,
    pub account_id: String,
    pub server_id: String,
    pub target: String,
    pub details: String,
    panel: Panel,
}

#[derive(Debug, Default)]
pub struct AppState {
    pub(crate) hidden_in_tray: bool,
    /// For the notices of the operating system.
    pub alerts: crate::alerts::Alerts,
    /// Sounds of messages, mentions, calls and the connection, and what a screen reader is told of them.
    pub cues: crate::cues::Cues,
    /// The voice attempt whose people are known, so that those already there make no sound.
    pub(crate) cue_people_of: Option<u64>,
    pub(crate) refresh_history_on_restore: bool,
    pub me: Option<User>,
    pub sign_in: SignIn,
    pub sign_in_wait: Option<SignInWait>,
    /// Whether the server answers, as far as was looked before signing in.
    pub server_here: Option<bool>,
    /// Of the server: `https://…`.
    pub address: String,
    pub conn: Option<ConnState>,
    pub servers: Vec<Server>,
    /// In the order they are shown in.
    pub channels: BTreeMap<String, Vec<Channel>>,
    pub categories: BTreeMap<String, Vec<Category>>,
    pub selected_server: Option<String>,
    pub selected_channel: Option<String>,
    pending_deep_link: Option<DeepLinkRequest>,
    /// The backend delivered a server listing at least once for this session.
    servers_loaded: bool,
    access: AccessState,
    /// Unread live messages per channel. Only channels the server lists for this account (its
    /// permission-filtered channel set) are ever counted; see `track_channel_unread`.
    pub channel_unread: BTreeMap<String, u32>,
    pub logs: HashMap<String, ChannelLog>,
    pub last_error: Option<String>,
    /// An installed version of Bridge that starts with the next launch.
    pub update_ready: Option<String>,
    /// This person asked for that launch now.
    pub restart_wanted: bool,
    pub voice: Option<VoiceUi>,
    pub stage: Option<stage::Stage>,
    pub sealed: sealed::Sealed,
    /// The same of the voice channel; `None` outside of one.
    pub media_look: Option<MediaLook>,
    /// How long the server took to answer the last [`Command::Reach`].
    pub(crate) reach: Option<std::time::Duration>,
    /// The call with another person, ringing or not.
    pub call: Option<calls::Call>,
    pub notes: notes::Notes,
    pub call_seconds: u64,
    voice_attempt: u64,
    /// The others in the voice channel. Empty while it is not connected.
    pub voice_people: Vec<VoicePerson>,
    /// Who a moderator muted for everyone in this call, as far as this client heard.
    pub voice_server_muted: std::collections::BTreeSet<String>,
    /// The attempt that was connected once: joining again in it is coming back.
    voice_heard: Option<u64>,
    local_talk_held: bool,
    global_talk_held: bool,
    activity_query: u64,
    activity_loading: bool,
    activity_refresh_pending: bool,
    pub voice_activity: Option<ActivitySession>,
    /// Native Chess on the joined voice channel (workstream G6).
    pub chess: Option<ChessUi>,
    pub draw: Option<DrawUi>,
    /// Native Draw Together activity panel (workstream G6, `draw:*` wire).
    pub draw_activity: Option<DrawActivityUi>,
    /// Native Watch Together panel (workstream G6, `wt:*` wire).
    pub watch: Option<WatchUi>,
    draw_activity_join_pending: bool,
    draw_activity_start_pending: bool,
    watch_join_pending: bool,
    watch_start_pending: bool,
    /// Once the server supplies scoped Chess packets, legacy packets cannot alter the board.
    chess_requires_scope: bool,
    /// Our own `activity:start` is awaiting the server broadcast; only then take a seat.
    chess_start_pending: bool,
    chess_join_pending: bool,
    /// A refusal that arrived before any Chess panel existed.
    pub chess_notice: Option<String>,
    pub voice_prefs: VoicePrefs,
    pub sound_loudness: social::Loudness,
    pub(crate) sound: crate::sound_prefs::SoundPrefs,
    pub(crate) parts: crate::parts::Parts,
    /// Where the choice of colours is kept.
    pub looks: crate::appearance::Looks,
    pub studio: crate::appearance::Studio,
    /// Pictures that no message brought: stickers, servers, this person.
    pub(crate) pictures: Vec<String>,
    pub audio_devices: AudioDevices,
    /// When the devices were last asked for during a call, so that one plugged in or out is noticed (D15-02-03).
    pub(crate) devices_asked_at: i64,
    /// The call whose readings `devices_asked_at` counts: a new one starts the count, as its devices were just opened.
    devices_call: u64,
    pub audio_levels: AudioLevels,
    /// How well each person in the voice room comes through.
    pub hearing: crate::hearing::Hearings,
    pub capture_targets: CaptureChoices,
    pub capture_status: CaptureStatus,
    /// Controller Pass in this voice room, as the backend last published it.
    pub control: ControlUi,
    /// What this server announced; anything not announced is not offered.
    pub features: Features,
    /// The 3D world of this voice room while this person is in it.
    pub world: Option<WorldUi>,
    /// Asked to enter; the server has not answered yet.
    pub world_joining: bool,
    /// Why this person is not in the world.
    pub world_notice: Option<WorldNotice>,
    /// Where a lost connection took this person from; they go back as soon as they can.
    world_return: Option<WorldReturn>,
    /// This person's own avatar.
    pub world_look: Appearance,
    /// People in the world are heard from where they stand, and less from afar.
    pub world_near: bool,
    /// Which key and which button of a gamepad does what there.
    pub world_controls: crate::world::controls::Controls,
    /// People this person does not want to see in any world.
    pub world_hidden: BTreeSet<String>,
    /// The host's choices for the request on screen.
    pub control_choice: ControlChoice,
    pub capture_error: Option<String>,
    /// What this person ended; anything else that ends is told.
    capture_ending: Vec<VideoKind>,
    /// How this person shares, kept on this computer.
    pub share_how: crate::media::How,
    /// Direct/group conversations, threads, attachments and edits (workstream G2).
    pub inbox: Inbox,
    /// Native message search results (workstream G7).
    pub search: Option<search::Search>,
    /// The message that is looked for, and the one that was found and stands out.
    pub(crate) seeking: Option<search::Seek>,
    pub shown: Option<String>,
    /// The whole server is searched, not only the open channel.
    pub search_widely: bool,
    /// Attention inbox and notification preferences (workstream G7).
    pub notifications: Option<notifications::Notifications>,
    /// Moderation state: reports, audit log, bans (workstream G7).
    pub moderation: Option<moderation::Moderation>,
    /// Friends, pinned and saved messages.
    pub social: social::Social,
    /// In-flight/failed file uploads by ack_id, so a failed row's retry resumes the same
    /// chunk session instead of re-sending the "📎 name" row as text. Cleared on SendAcked.
    pub pending_uploads: HashMap<String, PendingUpload>,
    /// Active GPUI panel (workstream G7).
    pub active_panel: Option<Panel>,
    pub layout: crate::layout::Layout,
    /// Pending destructive action requiring confirmation (workstream G7).
    pub confirm_action: Option<PendingModeration>,
    next_local: u64,
}

/// One file upload's resumable parameters, keyed by its row's ack_id in
/// [`AppState::pending_uploads`]. In-memory: process-restart recovery surfacing is future
/// work (see WORKSTREAM-G2); the session ids themselves are restart-safe server-side.
#[derive(Debug, Clone)]
pub struct PendingUpload {
    pub server_id: String,
    pub channel_id: String,
    pub file_name: String,
    pub mime: String,
    pub source: messaging::UploadSource,
    pub upload_id: String,
    /// Immutable whole-file SHA-256 from the durable record ("" = not recorded); verified
    /// against the file at retry time before any chunk is sent.
    pub expected_sha256: String,
}

pub const PAGE: u32 = 50;

/// Board coordinates (row 0 = rank 8, file 0 = a) to the server's algebraic square ("e2").
pub(crate) fn algebraic((row, col): (usize, usize)) -> String {
    format!("{}{}", (b'a' + col as u8) as char, 8 - row)
}

fn row_from(m: &Message) -> Row {
    Row {
        id: m.id.clone(),
        author: if m.author_name.is_empty() {
            "?".into()
        } else {
            m.author_name.clone()
        },
        content: m.content.clone(),
        created_at: m.created_at,
        delivery: Delivery::Sent,
    }
}

impl AppState {
    /// Everything but what belongs to this computer and not to the person.
    pub(crate) fn forget_account(&mut self) {
        let old = std::mem::take(self);
        self.hidden_in_tray = old.hidden_in_tray;
        self.alerts = old.alerts.of_another_account();
        self.cues = old.cues.of_another_account();
        self.update_ready = old.update_ready;
        self.restart_wanted = old.restart_wanted;
        self.voice_prefs = old.voice_prefs;
        self.sound_loudness = old.sound_loudness;
        self.sound = old.sound;
        self.parts = old.parts;
        self.audio_devices = old.audio_devices;
        self.world_look = old.world_look;
        self.world_near = old.world_near;
        self.world_controls = old.world_controls;
        // Nothing the last session still answers may be taken for an answer to the next.
        self.voice_attempt = old.voice_attempt;
        self.next_local = old.next_local;
        self.social = old.social;
        self.social.reset();
    }

    /// Let go of the messages of channels that are not shown; opening one loads them again. A
    /// message that is not sent yet keeps its channel.
    pub(crate) fn forget_quiet_channels(&mut self) {
        let shown = self.selected_channel.as_deref();
        let sent = |log: &ChannelLog| log.rows.iter().all(|r| r.delivery == Delivery::Sent);
        self.logs
            .retain(|id, log| Some(id.as_str()) == shown || !sent(log) || log.loading_older);
    }

    pub fn channel(&self, id: &str) -> Option<&Channel> {
        self.servers
            .iter()
            .flat_map(|server| self.allowed_channels(&server.id))
            .find(|channel| channel.id == id)
    }

    pub fn text_channels(&self, server_id: &str) -> Vec<&Channel> {
        self.allowed_channels(server_id)
            .iter()
            .filter(|c| c.is_text())
            .collect()
    }

    pub fn voice_channels(&self, server_id: &str) -> Vec<&Channel> {
        self.allowed_channels(server_id)
            .iter()
            .filter(|c| matches!(c.kind.as_str(), "voice" | "stage"))
            .collect()
    }

    /// Join a voice channel of the selected server (leaving any other one first, on the backend).
    pub fn join_voice(&mut self, channel_id: &str) -> Vec<Command> {
        let Some(sid) = self.selected_server.clone() else {
            return vec![];
        };
        if self.voice.as_ref().is_some_and(|v| {
            v.channel_id == channel_id && !matches!(v.phase, VoicePhase::Failed(_))
        }) {
            return vec![];
        }
        if !self.voice_channels(&sid).iter().any(|c| c.id == channel_id) {
            return vec![];
        }
        // One conversation at a time; a slip of the hand should not end a call.
        if self.call.is_some() {
            self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::CallBusy).into());
            return vec![];
        }
        if let Some(commands) = self.enter_stage(channel_id) {
            return commands;
        }
        let mut commands = Vec::from_iter(self.leave_stage());
        commands.extend(self.start_voice(channel_id, false));
        commands
    }

    /// Connect to the room of a channel; who only listens opens no microphone.
    pub(crate) fn start_voice(&mut self, channel_id: &str, listen: bool) -> Vec<Command> {
        let mut servers = self.channels.iter();
        let server = servers.find(|(_, channels)| channels.iter().any(|c| c.id == channel_id));
        let Some(server_id) = server.map(|(id, _)| id.clone()) else {
            return vec![];
        };
        self.voice_attempt += 1;
        self.world_return = None;
        self.voice_people.clear();
        self.voice_server_muted.clear();
        self.clear_talk_keys();
        self.clear_voice_activity();
        self.capture_status = CaptureStatus::default();
        self.capture_error = None;
        self.voice = Some(VoiceUi {
            channel_id: channel_id.to_string(),
            phase: VoicePhase::Joining,
            sent_frames: 0,
            peers: 0,
            received_rtp: 0,
            lost_rtp: 0,
        });
        let bitrate = self.channel(channel_id).and_then(Channel::bitrate);
        vec![Command::JoinVoice {
            attempt: self.voice_attempt,
            server_id,
            channel_id: channel_id.to_string(),
            bitrate,
            listen,
        }]
    }

    /// The others in the voice channel `id`, as far as this person can know: only while they are in it.
    pub fn people_in(&self, id: &str) -> &[VoicePerson] {
        if self.voice_here(id) {
            &self.voice_people
        } else {
            &[]
        }
    }

    pub fn voice_here(&self, id: &str) -> bool {
        self.voice_connected() && (self.voice.as_ref()).is_some_and(|v| v.channel_id == id)
    }

    /// Whether what this person says goes out and can be heard.
    pub fn speaks(&self) -> bool {
        const LEAST: u8 = 4;
        self.voice_connected() && self.audio_levels.transmitting && self.audio_levels.mic >= LEAST
    }

    /// The voice channel was heard, and is being joined again after the connection was lost.
    pub fn voice_returns(&self) -> bool {
        self.voice_heard == Some(self.voice_attempt)
            && (self.voice.as_ref()).is_some_and(|v| v.phase == VoicePhase::Joining)
    }

    pub fn leave_voice(&mut self) -> Vec<Command> {
        let mut commands = self.end_voice();
        commands.extend(self.leave_stage());
        commands
    }

    pub(crate) fn end_voice(&mut self) -> Vec<Command> {
        if self.voice.take().is_some() {
            self.cue_own_voice(false);
            self.world_return = None;
            self.clear_talk_keys();
            self.clear_voice_activity();
            self.audio_levels = AudioLevels::default();
            self.capture_status = CaptureStatus::default();
            self.capture_error = None;
            let mut commands = vec![Command::LeaveVoice];
            commands.extend(self.hush());
            commands
        } else {
            vec![]
        }
    }

    pub(crate) fn prefs_changed(&self) -> Vec<Command> {
        vec![Command::VoicePrefs(self.voice_prefs.clone())]
    }

    fn voice_connected(&self) -> bool {
        self.voice
            .as_ref()
            .is_some_and(|voice| voice.phase == VoicePhase::Connected)
    }

    /// In the room of a voice channel, where activities and the world are. A stage has none.
    pub(crate) fn in_voice_room(&self) -> bool {
        self.voice_connected() && self.stage.is_none()
    }

    fn load_voice_activity(&mut self) -> Vec<Command> {
        if self.stage.is_some() {
            return vec![];
        }
        let Some(voice) = self
            .voice
            .as_ref()
            .filter(|voice| voice.phase == VoicePhase::Connected)
        else {
            return vec![];
        };
        if self.activity_loading {
            self.activity_refresh_pending = true;
            return vec![];
        }
        self.activity_loading = true;
        self.activity_query += 1;
        vec![Command::LoadVoiceActivity {
            attempt: self.voice_attempt,
            query: self.activity_query,
            channel_id: voice.channel_id.clone(),
        }]
    }

    fn clear_voice_activity(&mut self) {
        self.activity_loading = false;
        self.activity_refresh_pending = false;
        self.voice_activity = None;
        // Chess belongs to the voice room: leaving (or losing) it ends the panel, and a seat
        // is never re-used on another channel.
        self.chess_start_pending = false;
        self.clear_chess_panel();
        self.clear_draw_activity_panel();
        self.clear_watch_panel();
        self.control = ControlUi::default();
        self.hearing.clear();
        self.close_world(None);
    }

    fn close_world(&mut self, notice: Option<WorldNotice>) {
        self.world = None;
        self.world_joining = false;
        self.world_notice = notice;
    }

    /// Entering the 3D world makes sense: the server has it, and this person is in a voice room.
    pub fn world_offered(&self) -> bool {
        self.features.social_world
            && self.part_on(crate::ui::modules::Module::World)
            && self.in_voice_room()
    }

    pub fn world_shown(&self) -> bool {
        self.world_offered() || self.world.is_some() || self.world_notice.is_some()
    }

    /// `command` for the world of the voice room this person is in.
    pub fn world_command(&self, command: WorldCommand) -> Vec<Command> {
        let voice = self.voice.as_ref().filter(|_| self.voice_connected());
        let command = voice.map(|voice| Command::World {
            channel_id: voice.channel_id.clone(),
            command,
        });
        command.into_iter().collect()
    }

    pub fn enter_world(&mut self) -> Vec<Command> {
        if !self.world_offered() || self.world.is_some() || self.world_joining {
            return vec![];
        }
        self.world_joining = true;
        self.world_notice = None;
        self.world_command(WorldCommand::Join(self.world_look))
    }

    /// Back into the world, and to the match there, after a lost connection. Voice and the
    /// server's announcement both have to be there again, in whichever order.
    fn return_to_world(&mut self) -> Vec<Command> {
        let voice = self.voice.as_ref().map(|v| v.channel_id.as_str());
        let back = self.world_return.as_ref();
        if back.is_some_and(|back| Some(back.channel_id.as_str()) == voice) {
            self.enter_world()
        } else {
            vec![]
        }
    }

    /// Into the world of the voice room `channel_id`, once this person is in it, and to `game`.
    pub(crate) fn go_to_game(&mut self, channel_id: String, game: &'static str) -> Vec<Command> {
        if self
            .world
            .as_ref()
            .is_some_and(|w| w.channel_id == channel_id)
        {
            return self.world_command(WorldCommand::Portal(game));
        }
        self.world_return = Some(WorldReturn {
            channel_id,
            game: Some(game),
        });
        self.return_to_world()
    }

    pub fn leave_world(&mut self) -> Vec<Command> {
        self.world_return = None;
        self.close_world(None);
        self.world_command(WorldCommand::Leave)
    }

    fn apply_world(&mut self, channel_id: String, event: WorldEvent) -> Vec<Command> {
        let voice = self.voice.as_ref().filter(|_| self.voice_connected());
        if voice.is_none_or(|voice| voice.channel_id != channel_id) {
            return vec![];
        }
        match event {
            WorldEvent::State {
                you,
                revision,
                can_remove,
                avatars,
                room,
            } => {
                // An answer that comes after this person changed their mind.
                if !self.world_joining {
                    return vec![];
                }
                let world = WorldUi::new(channel_id, you, revision, can_remove, avatars, room);
                let notice = world.is_none().then_some(WorldNotice::Failed);
                self.close_world(notice);
                self.world = world;
                if let Some(own) = self.world.as_deref().and_then(bridge_play::WorldUi::own) {
                    self.world_look = own.look;
                }
                // The seat in a match waits a while for its player.
                self.world_return = self.world_return.take().filter(|_| self.world.is_some());
                match self.world_return.as_ref().and_then(|back| back.game) {
                    Some(game) => return self.world_command(WorldCommand::Portal(game)),
                    None => self.world_return = None,
                }
            }
            WorldEvent::Refused { op, code, .. } if op == "join" => {
                if self.world_joining {
                    self.world_return = None;
                    self.close_world(Some(match code.as_str() {
                        "FULL" => WorldNotice::Full,
                        "REMOVED" => WorldNotice::Removed,
                        "FORBIDDEN" => WorldNotice::Forbidden,
                        _ => WorldNotice::Failed,
                    }));
                }
            }
            // The match went on without this person or is over: they are in the world, and that is all.
            WorldEvent::Refused { op, .. } if op == "portal" && self.world_return.is_some() => {
                self.world_return = None;
            }
            event => {
                if matches!(event, WorldEvent::Game(_)) {
                    self.world_return = None;
                }
                let over = |world: &WorldUi| {
                    let game = world.game.as_ref();
                    game.is_some_and(|g| g.state.phase == Phase::Finished)
                };
                let Some(world) = &mut self.world else {
                    return vec![];
                };
                let before = over(world);
                if let Outcome::Out(notice) = world.apply(event) {
                    self.close_world(notice);
                } else if world.results.is_some() && !before && over(world) {
                    // What is being looked at has just changed.
                    return self.ask_game_results();
                }
            }
        }
        vec![]
    }

    fn clear_draw_activity_panel(&mut self) {
        self.draw_activity = None;
        self.draw_activity_join_pending = false;
        self.draw_activity_start_pending = false;
    }

    fn clear_watch_panel(&mut self) {
        self.watch = None;
        self.watch_join_pending = false;
        self.watch_start_pending = false;
    }

    fn clear_chess_panel(&mut self) {
        self.chess = None;
        self.chess_join_pending = false;
        self.chess_notice = None;
    }

    fn apply_canvas(&mut self, channel_id: &str, event: CanvasEvent) {
        // Never switch the active canvas or mark it joined on an unsolicited event.
        // Only a state-sync (which the server sends after a successful canvas:join)
        // establishes/joins a canvas.
        let is_state_sync = matches!(event, CanvasEvent::StateSync { .. });
        if !is_state_sync {
            // Unsolicited events must not create or switch the active canvas.
            let Some(draw) = self.draw.as_mut() else {
                return;
            };
            if draw.channel_id.as_deref() != Some(channel_id) || !draw.joined {
                return;
            }
            match event {
                CanvasEvent::Draw { stroke } => {
                    if let Some(s) = crate::draw_ui::Stroke::from_json(&stroke)
                        && !draw.strokes.iter().any(|x| x.id == s.id)
                    {
                        draw.strokes.push(s);
                    }
                }
                CanvasEvent::StrokeDelete { stroke_id } => {
                    draw.strokes.retain(|s| s.id != stroke_id);
                }
                CanvasEvent::Clear { cleared_at } => {
                    draw.clear();
                    draw.cleared_at = cleared_at;
                }
                CanvasEvent::StateSync { .. } => {}
            }
            return;
        }
        // State-sync establishes/joins the canvas.
        let draw = self.draw.get_or_insert_with(DrawUi::new);
        if draw.channel_id.is_none() {
            draw.channel_id = Some(channel_id.to_string());
            draw.strokes.clear();
            draw.cleared_at = None;
        }
        // Only apply to the joined channel; ignore unsolicited switches.
        if draw.channel_id.as_deref() != Some(channel_id) {
            return;
        }
        match event {
            CanvasEvent::StateSync {
                strokes,
                cleared_at,
            } => {
                draw.strokes.clear();
                draw.cleared_at = cleared_at;
                for raw in strokes {
                    if let Some(stroke) = crate::draw_ui::Stroke::from_json(&raw)
                        && draw.strokes.len() < crate::draw_ui::DrawUi::MAX_STROKES
                    {
                        draw.strokes.push(stroke);
                    }
                }
                draw.joined = true;
            }
            CanvasEvent::Draw { stroke } => {
                if !draw.joined {
                    return;
                }
                if let Some(stroke) = crate::draw_ui::Stroke::from_json(&stroke) {
                    // Avoid duplicates by id.
                    if !draw.strokes.iter().any(|s| s.id == stroke.id) {
                        if draw.strokes.len() >= crate::draw_ui::DrawUi::MAX_STROKES {
                            draw.strokes.remove(0);
                        }
                        draw.strokes.push(stroke);
                    }
                }
            }
            CanvasEvent::StrokeDelete { stroke_id } => {
                if !draw.joined {
                    return;
                }
                draw.strokes.retain(|s| s.id != stroke_id);
            }
            CanvasEvent::Clear { cleared_at } => {
                if !draw.joined {
                    return;
                }
                draw.clear();
                draw.current_stroke = None;
                draw.cleared_at = cleared_at;
            }
        }
    }

    fn activity_matches_voice(&self, attempt: u64, channel_id: &str) -> bool {
        attempt == self.voice_attempt
            && !matches!(
                self.conn,
                Some(ConnState::Reconnecting | ConnState::Offline)
            )
            && self.voice.as_ref().is_some_and(|voice| {
                voice.channel_id == channel_id && voice.phase == VoicePhase::Connected
            })
    }

    pub(crate) fn chess_activity_status(&self, locale: Locale) -> Option<String> {
        self.voice_activity
            .as_ref()
            .filter(|session| session.activity_id == "chess")
            .map(|session| {
                format!(
                    "{} ({})",
                    i18n::text(locale, Msg::ChessActivity),
                    session.participants.len()
                )
            })
    }

    pub(crate) fn watch_activity_status(&self, locale: Locale) -> Option<String> {
        self.voice_activity
            .as_ref()
            .filter(|session| session.activity_id == "watch-together")
            .map(|session| {
                format!(
                    "{} ({})",
                    i18n::text(locale, Msg::WatchTogetherActivity),
                    session.participants.len()
                )
            })
    }

    fn connected_voice_channel(&self) -> Option<String> {
        self.voice
            .as_ref()
            .filter(|voice| voice.phase == VoicePhase::Connected)
            .map(|voice| voice.channel_id.clone())
    }

    /// Start Chess on the joined voice channel. Refused when another activity already runs;
    /// the caller joins that one instead.
    pub fn start_chess(&mut self) -> Vec<Command> {
        let Some(channel_id) = self.connected_voice_channel() else {
            return vec![];
        };
        if self.voice_activity.is_some() {
            return vec![];
        }
        self.chess_start_pending = true;
        self.chess_notice = None;
        vec![Command::ChessStart { channel_id }]
    }

    /// Join the Chess activity the server currently lists on the joined voice channel.
    pub fn join_chess(&mut self) -> Vec<Command> {
        let Some(channel_id) = self.connected_voice_channel() else {
            return vec![];
        };
        let Some(session) = self
            .voice_activity
            .as_ref()
            .filter(|session| session.activity_id == "chess" && session.channel_id == channel_id)
        else {
            return vec![];
        };
        let session_id = session.session_id.clone();
        if self
            .chess
            .as_ref()
            .is_some_and(|chess| chess.session_id == session_id && chess.color.is_some())
        {
            return vec![];
        }
        self.bind_chess_session(&channel_id, &session_id);
        self.chess_join_pending = true;
        vec![Command::ChessJoin {
            channel_id,
            session_id,
        }]
    }

    /// Start Draw Together on the joined voice channel.
    pub fn start_draw_activity(&mut self) -> Vec<Command> {
        let Some(channel_id) = self.connected_voice_channel() else {
            return vec![];
        };
        if self.voice_activity.is_some() {
            return vec![];
        }
        self.draw_activity_start_pending = true;
        vec![Command::ActivityStart {
            activity_id: "draw-together".to_string(),
            channel_id,
        }]
    }

    /// Join the listed Draw Together activity on the joined voice channel.
    pub fn join_draw_activity(&mut self) -> Vec<Command> {
        let Some(channel_id) = self.connected_voice_channel() else {
            return vec![];
        };
        let Some(session) = self.voice_activity.as_ref().filter(|session| {
            session.activity_id == "draw-together" && session.channel_id == channel_id
        }) else {
            return vec![];
        };
        let session_id = session.session_id.clone();
        if self
            .draw_activity
            .as_ref()
            .is_some_and(|panel| panel.session_id == session_id && panel.joined)
        {
            return vec![];
        }
        self.bind_draw_session(&channel_id, &session_id);
        self.draw_activity_join_pending = true;
        vec![
            Command::ActivityJoin {
                channel_id: channel_id.clone(),
                session_id: session_id.clone(),
            },
            Command::DrawJoin {
                channel_id,
                session_id,
            },
        ]
    }

    fn bind_draw_session(&mut self, channel_id: &str, session_id: &str) {
        if self
            .draw_activity
            .as_ref()
            .is_some_and(|panel| panel.channel_id == channel_id && panel.session_id == session_id)
        {
            return;
        }
        self.clear_draw_activity_panel();
        self.draw_activity = Some(DrawActivityUi::new(
            channel_id.to_string(),
            session_id.to_string(),
        ));
    }

    /// Start Watch Together on the joined voice channel.
    pub fn start_watch(&mut self) -> Vec<Command> {
        let Some(channel_id) = self.connected_voice_channel() else {
            return vec![];
        };
        if self.voice_activity.is_some() {
            return vec![];
        }
        self.watch_start_pending = true;
        vec![Command::ActivityStart {
            activity_id: "watch-together".to_string(),
            channel_id,
        }]
    }

    /// Join the listed Watch Together activity on the joined voice channel.
    pub fn join_watch(&mut self) -> Vec<Command> {
        let Some(channel_id) = self.connected_voice_channel() else {
            return vec![];
        };
        let Some((session_id, host_user_id)) = self
            .voice_activity
            .as_ref()
            .filter(|session| {
                session.activity_id == "watch-together" && session.channel_id == channel_id
            })
            .map(|session| (session.session_id.clone(), session.host_user_id.clone()))
        else {
            return vec![];
        };
        if self
            .watch
            .as_ref()
            .is_some_and(|panel| panel.session_id == session_id)
        {
            return vec![];
        }
        self.clear_watch_panel();
        self.watch = Some(WatchUi {
            channel_id: channel_id.clone(),
            session_id: session_id.clone(),
            video_id: None,
            playing: false,
            position_ms: 0,
            updated_at: 0,
            revision: 0,
            participants: Vec::new(),
            host_user_id: Some(host_user_id),
            notice: None,
            names: Default::default(),
            queue: Vec::new(),
        });
        self.watch_join_pending = true;
        vec![
            Command::ActivityJoin {
                channel_id: channel_id.clone(),
                session_id: session_id.clone(),
            },
            Command::WatchJoin {
                channel_id,
                session_id,
            },
        ]
    }

    fn my_id(&self) -> Option<String> {
        self.me.as_ref().map(|me| me.id.clone())
    }

    /// Begin our own stroke; returns the start command for the first point.
    pub fn draw_begin_stroke(&mut self, x: i32, y: i32) -> Vec<Command> {
        let Some(me) = self.my_id() else {
            return vec![];
        };
        let Some(panel) = self.draw_activity.as_mut().filter(|panel| panel.joined) else {
            return vec![];
        };
        if panel.local_stroke.is_some() {
            return vec![];
        }
        panel.stroke_counter += 1;
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let text = (panel.active_tool == "text")
            .then(|| panel.text_draft.clone())
            .filter(|t| !t.is_empty());
        let stroke = ActivityStroke {
            id: format!("s-{}-{}-{}", me, panel.stroke_counter, nanos),
            tool: panel.active_tool.clone(),
            color: panel.active_color.clone(),
            size: panel.active_size,
            opacity: panel.active_opacity,
            points: vec![StrokePoint { x, y }],
            user_id: me,
            display_name: None,
            ts: 0,
            complete: false,
            text: text.clone(),
        };
        let command = Command::DrawStrokeStart {
            channel_id: panel.channel_id.clone(),
            stroke_id: stroke.id.clone(),
            tool: stroke.tool.clone(),
            color: stroke.color.clone(),
            size: stroke.size,
            opacity: stroke.opacity,
            points: stroke.points.clone(),
            text,
        };
        panel.local_sent_points = 1;
        panel.local_stroke = Some(stroke);
        vec![command]
    }

    /// Append points to our stroke and stream the unsent window (5-point
    /// overlap, mirroring the web page so one lost update leaves no gap).
    pub fn draw_append_points(&mut self, points: Vec<StrokePoint>) -> Vec<Command> {
        let Some(panel) = self.draw_activity.as_mut().filter(|panel| panel.joined) else {
            return vec![];
        };
        let Some(stroke) = panel.local_stroke.as_mut() else {
            return vec![];
        };
        for point in points {
            if stroke.points.len() >= crate::draw_ui::ACTIVITY_MAX_POINTS_PER_STROKE {
                break;
            }
            stroke.points.push(point);
        }
        let total = stroke.points.len();
        if panel.local_sent_points >= total {
            return vec![];
        }
        let offset = panel.local_sent_points.saturating_sub(4);
        let window: Vec<StrokePoint> = stroke.points[offset..].to_vec();
        panel.local_sent_points = total;
        vec![Command::DrawStrokePoints {
            channel_id: panel.channel_id.clone(),
            stroke_id: stroke.id.clone(),
            point_offset: offset,
            points: window,
        }]
    }

    /// Finish our stroke: locally completed, then the server end frame.
    pub fn draw_end_stroke(&mut self) -> Vec<Command> {
        let Some(panel) = self.draw_activity.as_mut().filter(|panel| panel.joined) else {
            return vec![];
        };
        let Some(mut stroke) = panel.local_stroke.take() else {
            return vec![];
        };
        stroke.complete = true;
        let command = Command::DrawStrokeEnd {
            channel_id: panel.channel_id.clone(),
            stroke_id: stroke.id.clone(),
            points: stroke.points.clone(),
        };
        panel.local_sent_points = 0;
        panel.push_local_completed(stroke);
        vec![command]
    }

    /// Undo our last completed stroke (server enforcess own-stroke rule too).
    pub fn draw_undo(&mut self) -> Vec<Command> {
        let Some(me) = self.my_id() else {
            return vec![];
        };
        let Some(panel) = self.draw_activity.as_mut().filter(|panel| panel.joined) else {
            return vec![];
        };
        let Some(idx) = panel
            .strokes
            .iter()
            .rposition(|s| s.complete && s.user_id == me)
        else {
            return vec![];
        };
        panel.strokes.remove(idx);
        vec![Command::DrawUndo {
            channel_id: panel.channel_id.clone(),
        }]
    }

    /// Clear the canvas (host only, locally and on the server).
    pub fn draw_clear(&mut self) -> Vec<Command> {
        let Some(me) = self.my_id() else {
            return vec![];
        };
        let Some(panel) = self
            .draw_activity
            .as_mut()
            .filter(|panel| panel.joined && panel.is_host(&me))
        else {
            return vec![];
        };
        panel.strokes.clear();
        panel.local_stroke = None;
        panel.local_sent_points = 0;
        vec![Command::DrawClear {
            channel_id: panel.channel_id.clone(),
        }]
    }

    /// Select tool/color/size and announce it (`draw:tool`).
    pub fn draw_set_tool(&mut self, tool: &str, color: &str, size: u8) -> Vec<Command> {
        if !crate::draw_ui::ACTIVITY_TOOLS.contains(&tool) || !(1..=100).contains(&size) {
            return vec![];
        }
        let hex = color.strip_prefix('#').unwrap_or("");
        if !(3..=8).contains(&hex.len()) || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
            return vec![];
        }
        let Some(panel) = self.draw_activity.as_mut().filter(|panel| panel.joined) else {
            return vec![];
        };
        panel.active_tool = tool.to_string();
        panel.active_color = color.to_string();
        panel.active_size = size;
        vec![Command::DrawTool {
            channel_id: panel.channel_id.clone(),
            tool: tool.to_string(),
            color: color.to_string(),
            size,
            opacity: panel.active_opacity,
        }]
    }

    /// Set stroke opacity (0.05..=1.0) and announce the full tool state.
    pub fn draw_set_opacity(&mut self, opacity: f64) -> Vec<Command> {
        if !opacity.is_finite() || !(0.05..=1.0).contains(&opacity) {
            return vec![];
        }
        let Some(panel) = self.draw_activity.as_mut().filter(|panel| panel.joined) else {
            return vec![];
        };
        panel.active_opacity = opacity;
        vec![Command::DrawTool {
            channel_id: panel.channel_id.clone(),
            tool: panel.active_tool.clone(),
            color: panel.active_color.clone(),
            size: panel.active_size,
            opacity,
        }]
    }

    /// Append to the text-tool draft (capped at the server's 200 chars).
    pub fn draw_type_text(&mut self, text: &str) {
        if let Some(panel) = self.draw_activity.as_mut() {
            for ch in text.chars() {
                if panel.text_draft.chars().count() >= crate::draw_ui::ACTIVITY_MAX_TEXT_LEN {
                    break;
                }
                panel.text_draft.push(ch);
            }
        }
    }

    pub fn draw_backspace_text(&mut self) {
        if let Some(panel) = self.draw_activity.as_mut() {
            panel.text_draft.pop();
        }
    }

    /// Commit the text draft as a one-point text stroke at (x, y).
    pub fn draw_commit_text(&mut self, x: i32, y: i32) -> Vec<Command> {
        let is_text = self.draw_activity.as_ref().is_some_and(|panel| {
            panel.joined && panel.active_tool == "text" && !panel.text_draft.is_empty()
        });
        if !is_text {
            return vec![];
        }
        let mut cmds = self.draw_begin_stroke(x, y);
        cmds.extend(self.draw_end_stroke());
        if let Some(panel) = self.draw_activity.as_mut() {
            panel.text_draft.clear();
        }
        cmds
    }

    /// Announce our cursor (normalized coordinates, as the web page sends).
    pub fn draw_cursor(&mut self, x: f64, y: f64) -> Vec<Command> {
        if !x.is_finite() || !y.is_finite() {
            return vec![];
        }
        let Some(panel) = self.draw_activity.as_ref().filter(|panel| panel.joined) else {
            return vec![];
        };
        vec![Command::DrawCursor {
            channel_id: panel.channel_id.clone(),
            x,
            y,
        }]
    }

    pub fn leave_draw_activity(&mut self) -> Vec<Command> {
        let Some(panel) = self.draw_activity.as_ref() else {
            return vec![];
        };
        let channel_id = panel.channel_id.clone();
        self.clear_draw_activity_panel();
        vec![Command::DrawLeave { channel_id }]
    }

    pub fn leave_watch(&mut self) -> Vec<Command> {
        let Some(panel) = self.watch.as_ref() else {
            return vec![];
        };
        let channel_id = panel.channel_id.clone();
        self.clear_watch_panel();
        vec![Command::WatchLeave { channel_id }]
    }

    fn watch_host_command(&mut self, valid_position: Option<u64>) -> Option<String> {
        let me = self.my_id()?;
        let panel = self
            .watch
            .as_ref()
            .filter(|panel| !panel.session_id.is_empty())?;
        if !panel.is_host(&me) {
            return None;
        }
        if let Some(position) = valid_position
            && position > WATCH_MAX_POSITION_MS
        {
            return None;
        }
        Some(panel.channel_id.clone())
    }

    /// Host-only: load a video (11-char id, the server's wire rule).
    pub fn watch_load(&mut self, video_id: &str) -> Vec<Command> {
        let valid = video_id.len() == 11
            && video_id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
        if !valid {
            return vec![];
        }
        let Some(channel_id) = self.watch_host_command(None) else {
            return vec![];
        };
        vec![Command::WatchLoad {
            channel_id,
            video_id: video_id.to_string(),
        }]
    }

    pub fn watch_play(&mut self, position_ms: u64) -> Vec<Command> {
        let Some(channel_id) = self.watch_host_command(Some(position_ms)) else {
            return vec![];
        };
        vec![Command::WatchPlay {
            channel_id,
            position_ms,
        }]
    }

    pub fn watch_pause(&mut self, position_ms: u64) -> Vec<Command> {
        let Some(channel_id) = self.watch_host_command(Some(position_ms)) else {
            return vec![];
        };
        vec![Command::WatchPause {
            channel_id,
            position_ms,
        }]
    }

    pub fn watch_seek(&mut self, position_ms: u64) -> Vec<Command> {
        let Some(channel_id) = self.watch_host_command(Some(position_ms)) else {
            return vec![];
        };
        vec![Command::WatchSeek {
            channel_id,
            position_ms,
        }]
    }

    /// Any participant may ask for the authoritative snapshot again.
    pub fn watch_sync_request(&mut self) -> Vec<Command> {
        let Some(panel) = self.watch.as_ref() else {
            return vec![];
        };
        vec![Command::WatchSyncRequest {
            channel_id: panel.channel_id.clone(),
        }]
    }

    /// Anyone watching may add a video (11-character id) to the queue; the server keeps the limits.
    pub fn watch_queue_add(&mut self, video_id: &str) -> Vec<Command> {
        let valid = video_id.len() == 11
            && video_id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
        let Some(panel) = self
            .watch
            .as_ref()
            .filter(|p| valid && !p.session_id.is_empty())
        else {
            return vec![];
        };
        vec![Command::WatchQueueAdd {
            channel_id: panel.channel_id.clone(),
            video_id: video_id.to_string(),
        }]
    }

    /// The host removes any item; anyone else only what they added.
    pub fn watch_queue_remove(&mut self, item_id: &str) -> Vec<Command> {
        let Some(me) = self.my_id() else {
            return vec![];
        };
        let Some(panel) = self.watch.as_ref() else {
            return vec![];
        };
        let Some(item) = panel.queue.iter().find(|q| q.id == item_id) else {
            return vec![];
        };
        if !panel.is_host(&me) && item.added_by != me {
            return vec![];
        }
        vec![Command::WatchQueueRemove {
            channel_id: panel.channel_id.clone(),
            item_id: item_id.to_string(),
        }]
    }

    /// Host only: move an item one place earlier.
    pub fn watch_queue_up(&mut self, item_id: &str) -> Vec<Command> {
        let Some(channel_id) = self.watch_host_command(None) else {
            return vec![];
        };
        let at = self
            .watch
            .as_ref()
            .and_then(|p| p.queue.iter().position(|q| q.id == item_id));
        match at {
            Some(at) if at > 0 => vec![Command::WatchQueueMove {
                channel_id,
                item_id: item_id.to_string(),
                to_index: at - 1,
            }],
            _ => vec![],
        }
    }

    /// Host only: load the first video of the queue.
    pub fn watch_next(&mut self) -> Vec<Command> {
        let Some(channel_id) = self.watch_host_command(None) else {
            return vec![];
        };
        if self.watch.as_ref().is_none_or(|p| p.queue.is_empty()) {
            return vec![];
        }
        vec![Command::WatchNext { channel_id }]
    }

    /// Host only: hand control to someone else watching.
    pub fn watch_handover(&mut self, to_user_id: &str) -> Vec<Command> {
        let Some(channel_id) = self.watch_host_command(None) else {
            return vec![];
        };
        let watching = self
            .watch
            .as_ref()
            .is_some_and(|p| p.participants.iter().any(|id| id == to_user_id));
        if !watching || self.my_id().as_deref() == Some(to_user_id) {
            return vec![];
        }
        vec![Command::WatchHandover {
            channel_id,
            to_user_id: to_user_id.to_string(),
        }]
    }

    fn bind_chess_session(&mut self, channel_id: &str, session_id: &str) {
        if self
            .chess
            .as_ref()
            .is_some_and(|chess| chess.channel_id == channel_id && chess.session_id == session_id)
        {
            return;
        }
        self.clear_chess_panel();
        self.chess = Some(ChessUi {
            channel_id: channel_id.into(),
            session_id: session_id.into(),
            color: None,
            game: None,
            selected: None,
            pending_promotion: None,
            notice: None,
            draw_offered_by: None,
        });
    }

    /// Click one board square: the first click picks one of our pieces, the second submits the
    /// move. The server remains the only authority on legality; only shape and turn are checked.
    pub fn chess_click(&mut self, row: usize, col: usize) -> Vec<Command> {
        if row >= 8 || col >= 8 {
            return vec![];
        }
        let Some(chess) = self.chess.as_ref() else {
            return vec![];
        };
        if chess.pending_promotion.is_some() {
            return vec![];
        }
        let Some(game) = chess.game.as_ref() else {
            if let Some(chess) = self.chess.as_mut() {
                chess.selected = None;
            }
            return vec![];
        };
        let our_turn = chess.color.as_deref() == Some(game.turn.as_str()) && !game.game_over;
        if !our_turn {
            if let Some(chess) = self.chess.as_mut() {
                chess.selected = None;
            }
            return vec![];
        }
        let mine = chess.color.as_deref().is_some_and(|color| {
            game.board[row * 8 + col]
                .as_deref()
                .is_some_and(|piece| piece.starts_with(color))
        });
        if mine {
            if let Some(chess) = self.chess.as_mut() {
                chess.selected = Some((row, col));
            }
            return vec![];
        }
        match chess.selected {
            Some(from) if from != (row, col) => self.chess_move(from, (row, col)),
            _ => {
                if let Some(chess) = self.chess.as_mut() {
                    chess.selected = None;
                }
                vec![]
            }
        }
    }

    /// Submit a move (row/col: row 0 = rank 8, file 0 = a) when it is our turn and the source
    /// square holds our piece. Algebraic conversion matches the server's `chess:move` contract.
    pub fn chess_move(&mut self, from: (usize, usize), to: (usize, usize)) -> Vec<Command> {
        if self
            .chess
            .as_ref()
            .is_some_and(|chess| chess.pending_promotion.is_some())
        {
            return vec![];
        }
        self.submit_chess_move(from, to, None)
    }

    pub fn choose_chess_promotion(&mut self, piece: ChessPromotion) -> Vec<Command> {
        let Some(position) = self
            .chess
            .as_mut()
            .and_then(|chess| chess.pending_promotion.take())
        else {
            return vec![];
        };
        self.submit_chess_move(position.from, position.to, Some(piece))
    }

    pub fn cancel_chess_promotion(&mut self) {
        if let Some(chess) = self.chess.as_mut() {
            chess.pending_promotion = None;
        }
    }

    fn submit_chess_move(
        &mut self,
        from: (usize, usize),
        to: (usize, usize),
        promote_to: Option<ChessPromotion>,
    ) -> Vec<Command> {
        let Some(chess) = self.chess.as_mut() else {
            return vec![];
        };
        let Some(game) = chess.game.as_ref() else {
            return vec![];
        };
        if game.game_over || from.0 >= 8 || from.1 >= 8 || to.0 >= 8 || to.1 >= 8 {
            return vec![];
        }
        let Some(color) = chess.color.as_deref() else {
            return vec![];
        };
        if color != game.turn {
            return vec![];
        }
        let Some(piece) = game.board[from.0 * 8 + from.1].as_deref() else {
            return vec![];
        };
        if !piece.starts_with(color) {
            return vec![];
        }
        let promotion = matches!((piece, from.0, to.0), ("wP", 1, 0) | ("bP", 6, 7));
        if promotion && promote_to.is_none() {
            chess.selected = None;
            chess.pending_promotion = Some(PendingChessPromotion { from, to });
            return vec![];
        }
        if !promotion && promote_to.is_some() {
            return vec![];
        }
        chess.selected = None;
        vec![Command::ChessMove {
            channel_id: chess.channel_id.clone(),
            session_id: chess.session_id.clone(),
            from: algebraic(from),
            to: algebraic(to),
            promote_to,
        }]
    }

    pub fn resign_chess(&mut self) -> Vec<Command> {
        let Some(chess) = self.chess.as_mut() else {
            return vec![];
        };
        if chess.color.is_none() || chess.game.as_ref().is_none_or(|game| game.game_over) {
            return vec![];
        }
        vec![Command::ChessResign {
            channel_id: chess.channel_id.clone(),
            session_id: chess.session_id.clone(),
        }]
    }

    pub fn offer_chess_draw(&mut self) -> Vec<Command> {
        let Some(chess) = self.chess.as_mut() else {
            return vec![];
        };
        if chess.color.is_none() || chess.game.as_ref().is_none_or(|game| game.game_over) {
            return vec![];
        }
        // Our own pending offer cannot be re-sent (the server stores one offer).
        if chess
            .draw_offered_by
            .as_ref()
            .is_some_and(|by| Some(by) == self.me.as_ref().map(|me| &me.id))
        {
            return vec![];
        }
        vec![Command::ChessDrawOffer {
            channel_id: chess.channel_id.clone(),
            session_id: chess.session_id.clone(),
        }]
    }

    pub fn accept_chess_draw(&mut self) -> Vec<Command> {
        let Some(chess) = self.chess.as_mut() else {
            return vec![];
        };
        if chess.color.is_none() || chess.game.as_ref().is_none_or(|game| game.game_over) {
            return vec![];
        }
        // Only the opponent's pending offer is acceptable.
        let Some(by) = chess.draw_offered_by.as_deref() else {
            return vec![];
        };
        if Some(by) == self.me.as_ref().map(|me| me.id.as_str()) {
            return vec![];
        }
        vec![Command::ChessDrawAccept {
            channel_id: chess.channel_id.clone(),
            session_id: chess.session_id.clone(),
        }]
    }

    /// Draw Together activity events. Guarded by voice attempt + channel and
    /// session binding, like Chess: unsolicited strokes never create a panel.
    fn apply_draw_activity(
        &mut self,
        attempt: u64,
        channel_id: String,
        scoped_session_id: Option<String>,
        event: DrawActivityEvent,
    ) -> Vec<Command> {
        if !self.activity_matches_voice(attempt, &channel_id) {
            return vec![];
        }
        // The snapshot carries the session id; every other packet is scoped
        // by the backend's voice-attempt stamp plus the bound panel.
        if let Some(id) = scoped_session_id.as_ref()
            && self
                .draw_activity
                .as_ref()
                .is_none_or(|panel| panel.session_id != *id)
        {
            return vec![];
        }
        let my_id = self.my_id().unwrap_or_default();
        match event {
            DrawActivityEvent::State {
                session_id,
                strokes,
                participants,
            } => {
                // Only a snapshot for our bound (or pending-join) session joins.
                let bound = self.draw_activity.as_ref().is_some_and(|panel| {
                    panel.channel_id == channel_id && panel.session_id == session_id
                });
                if !bound && !self.draw_activity_join_pending {
                    return vec![];
                }
                if !bound {
                    self.bind_draw_session(&channel_id, &session_id);
                }
                let Some(panel) = self.draw_activity.as_mut() else {
                    return vec![];
                };
                // Listing host is authoritative until the server says otherwise.
                if panel.host_user_id.is_none() {
                    panel.host_user_id = self
                        .voice_activity
                        .as_ref()
                        .filter(|s| s.session_id == session_id)
                        .map(|s| s.host_user_id.clone());
                }
                panel.strokes = strokes
                    .iter()
                    .filter_map(ActivityStroke::from_json)
                    .take(crate::draw_ui::ACTIVITY_MAX_STROKES)
                    .collect();
                panel.participants = participants
                    .iter()
                    .filter_map(DrawParticipant::from_json)
                    .take(crate::draw_ui::ACTIVITY_MAX_PARTICIPANTS)
                    .collect();
                panel.cursors.clear();
                panel.local_stroke = None;
                panel.local_sent_points = 0;
                panel.joined = true;
                panel.notice = None;
                self.draw_activity_join_pending = false;
                vec![]
            }
            DrawActivityEvent::Stroke {
                stroke,
                point_offset,
            } => {
                let Some(panel) = self
                    .draw_activity
                    .as_mut()
                    .filter(|panel| panel.joined && panel.channel_id == channel_id)
                else {
                    return vec![];
                };
                if let Some(parsed) = ActivityStroke::from_json(&stroke) {
                    panel.merge_remote(parsed, point_offset, &my_id);
                }
                vec![]
            }
            DrawActivityEvent::StrokeEnd { stroke_id, points } => {
                if let Some(panel) = self
                    .draw_activity
                    .as_mut()
                    .filter(|panel| panel.joined && panel.channel_id == channel_id)
                {
                    panel.finalize_remote(&stroke_id, points);
                }
                vec![]
            }
            DrawActivityEvent::Undo {
                stroke_id,
                by_user_id,
            } => {
                if let Some(panel) = self
                    .draw_activity
                    .as_mut()
                    .filter(|panel| panel.joined && panel.channel_id == channel_id)
                {
                    panel.remove_attributed(&stroke_id, &by_user_id);
                }
                vec![]
            }
            DrawActivityEvent::Clear => {
                if let Some(panel) = self
                    .draw_activity
                    .as_mut()
                    .filter(|panel| panel.joined && panel.channel_id == channel_id)
                {
                    panel.strokes.clear();
                    // Our in-progress stroke was wiped server-side; restart is
                    // the caller's choice (web restarts the stroke on clear).
                    panel.local_stroke = None;
                    panel.local_sent_points = 0;
                }
                vec![]
            }
            DrawActivityEvent::Ended => {
                self.clear_draw_activity_panel();
                vec![]
            }
            DrawActivityEvent::HostChanged { new_host_user_id } => {
                if let Some(panel) = self
                    .draw_activity
                    .as_mut()
                    .filter(|panel| panel.joined && panel.channel_id == channel_id)
                {
                    panel.host_user_id = new_host_user_id;
                }
                vec![]
            }
            DrawActivityEvent::ParticipantJoined {
                user_id,
                display_name,
                color,
            } => {
                if let Some(panel) = self
                    .draw_activity
                    .as_mut()
                    .filter(|panel| panel.joined && panel.channel_id == channel_id)
                {
                    panel.upsert_participant(DrawParticipant {
                        user_id,
                        display_name,
                        color,
                    });
                }
                vec![]
            }
            DrawActivityEvent::ParticipantLeft {
                user_id,
                still_present,
                ..
            } => {
                if !still_present
                    && let Some(panel) = self
                        .draw_activity
                        .as_mut()
                        .filter(|panel| panel.joined && panel.channel_id == channel_id)
                {
                    panel.remove_participant(&user_id);
                }
                vec![]
            }
            DrawActivityEvent::Cursor { user_id, x, y } => {
                if user_id == my_id || !x.is_finite() || !y.is_finite() {
                    return vec![];
                }
                // Only listed participants may publish cursors; anything else
                // is dropped instead of growing the cursor map unboundedly.
                if let Some(panel) = self.draw_activity.as_mut().filter(|panel| {
                    panel.joined
                        && panel.channel_id == channel_id
                        && panel.participants.iter().any(|p| p.user_id == user_id)
                }) {
                    panel.cursors.insert(user_id, (x, y));
                }
                vec![]
            }
            DrawActivityEvent::Tool { user_id, .. } if user_id == my_id => vec![],
            DrawActivityEvent::Tool { .. } => vec![],
            DrawActivityEvent::Error { message } => {
                // Rejected-operation reconciliation: surface the refusal and
                // roll back the optimistic in-progress preview (the server
                // never accepted it); completed strokes reconcile on the
                // next authoritative snapshot.
                if let Some(panel) = self
                    .draw_activity
                    .as_mut()
                    .filter(|panel| panel.joined && panel.channel_id == channel_id)
                {
                    panel.notice = Some(message);
                    panel.local_stroke = None;
                    panel.local_sent_points = 0;
                }
                vec![]
            }
        }
    }

    /// Watch Together events: revision-ordered; stale revisions never apply.
    fn apply_watch(
        &mut self,
        attempt: u64,
        channel_id: String,
        scoped_session_id: Option<String>,
        event: WatchEvent,
    ) -> Vec<Command> {
        if !self.activity_matches_voice(attempt, &channel_id) {
            return vec![];
        }
        if let Some(id) = scoped_session_id.as_ref()
            && self
                .watch
                .as_ref()
                .is_none_or(|panel| panel.session_id != *id)
        {
            return vec![];
        }
        match event {
            WatchEvent::State {
                session_id,
                video_id,
                playing,
                position_ms,
                updated_at,
                revision,
                participants,
                names,
                host_user_id,
                queue,
            } => {
                let bound = self.watch.as_ref().is_some_and(|panel| {
                    panel.channel_id == channel_id && panel.session_id == session_id
                });
                if !bound && !self.watch_join_pending {
                    return vec![];
                }
                // A delayed snapshot (e.g. sync-request reply) must never
                // rewind a panel that already applied a newer revision.
                if bound
                    && !self.watch_join_pending
                    && self
                        .watch
                        .as_ref()
                        .is_some_and(|panel| revision < panel.revision)
                {
                    return vec![];
                }
                if !bound {
                    self.watch = Some(WatchUi {
                        channel_id: channel_id.clone(),
                        session_id: session_id.clone(),
                        video_id: None,
                        playing: false,
                        position_ms: 0,
                        updated_at: 0,
                        revision: 0,
                        participants: Vec::new(),
                        names: Default::default(),
                        host_user_id: None,
                        notice: None,
                        queue: Vec::new(),
                    });
                }
                if let Some(panel) = self.watch.as_mut() {
                    panel.video_id = video_id.filter(|id| id.len() == 11);
                    panel.playing = playing;
                    panel.position_ms = position_ms.min(WATCH_MAX_POSITION_MS);
                    panel.updated_at = updated_at;
                    panel.revision = revision;
                    panel.participants = participants;
                    panel.names = names.into_iter().collect();
                    panel.queue = queue;
                    if host_user_id.is_some() {
                        panel.host_user_id = host_user_id;
                    }
                    panel.notice = None;
                }
                self.watch_join_pending = false;
                vec![]
            }
            WatchEvent::Load {
                video_id,
                revision,
                queue,
            } => {
                if let Some(panel) = self
                    .watch
                    .as_mut()
                    .filter(|panel| panel.channel_id == channel_id)
                    && revision > panel.revision
                    && video_id.len() == 11
                {
                    panel.video_id = Some(video_id);
                    panel.playing = false;
                    panel.position_ms = 0;
                    panel.revision = revision;
                    if let Some(queue) = queue {
                        panel.queue = queue;
                    }
                }
                vec![]
            }
            WatchEvent::Queue { queue, revision } => {
                if let Some(panel) = self
                    .watch
                    .as_mut()
                    .filter(|panel| panel.channel_id == channel_id)
                    && revision > panel.revision
                {
                    panel.queue = queue;
                    panel.revision = revision;
                    panel.notice = None;
                }
                vec![]
            }
            WatchEvent::Play {
                position_ms,
                updated_at,
                revision,
            } => {
                self.apply_watch_playback(
                    &channel_id,
                    revision,
                    Some((true, position_ms, updated_at)),
                );
                vec![]
            }
            WatchEvent::Pause {
                position_ms,
                updated_at,
                revision,
            } => {
                self.apply_watch_playback(
                    &channel_id,
                    revision,
                    Some((false, position_ms, updated_at)),
                );
                vec![]
            }
            WatchEvent::Seek {
                position_ms,
                updated_at,
                revision,
            } => {
                if let Some(panel) = self
                    .watch
                    .as_mut()
                    .filter(|panel| panel.channel_id == channel_id)
                    && revision > panel.revision
                {
                    panel.position_ms = position_ms.min(WATCH_MAX_POSITION_MS);
                    panel.updated_at = updated_at;
                    panel.revision = revision;
                }
                vec![]
            }
            WatchEvent::ParticipantJoined {
                user_id,
                display_name,
            } => {
                if let Some(panel) = self
                    .watch
                    .as_mut()
                    .filter(|panel| panel.channel_id == channel_id)
                {
                    if let Some(name) = display_name {
                        panel.names.insert(user_id.clone(), name);
                    }
                    if !panel.participants.contains(&user_id) {
                        panel.participants.push(user_id);
                    }
                }
                vec![]
            }
            WatchEvent::ParticipantLeft { user_id } => {
                if let Some(panel) = self
                    .watch
                    .as_mut()
                    .filter(|panel| panel.channel_id == channel_id)
                {
                    panel.participants.retain(|id| id != &user_id);
                }
                vec![]
            }
            WatchEvent::HostChanged { new_host_user_id } => {
                if let Some(panel) = self
                    .watch
                    .as_mut()
                    .filter(|panel| panel.channel_id == channel_id)
                {
                    panel.host_user_id = new_host_user_id;
                }
                vec![]
            }
            WatchEvent::Ended => {
                self.clear_watch_panel();
                vec![]
            }
            WatchEvent::Error { message } => {
                if let Some(panel) = self
                    .watch
                    .as_mut()
                    .filter(|panel| panel.channel_id == channel_id)
                {
                    panel.notice = Some(message);
                }
                vec![]
            }
        }
    }

    fn apply_watch_playback(
        &mut self,
        channel_id: &str,
        revision: u64,
        update: Option<(bool, u64, u64)>,
    ) {
        let Some(panel) = self
            .watch
            .as_mut()
            .filter(|panel| panel.channel_id == channel_id)
        else {
            return;
        };
        if revision <= panel.revision {
            return;
        }
        if let Some((playing, position_ms, updated_at)) = update {
            panel.playing = playing;
            panel.position_ms = position_ms.min(WATCH_MAX_POSITION_MS);
            panel.updated_at = updated_at;
        }
        panel.revision = revision;
        panel.notice = None;
    }

    fn apply_chess(
        &mut self,
        attempt: u64,
        channel_id: String,
        scoped_session_id: Option<String>,
        event: ChessEvent,
    ) -> Vec<Command> {
        if !self.activity_matches_voice(attempt, &channel_id)
            || scoped_session_id.as_ref().is_some_and(|id| {
                self.chess
                    .as_ref()
                    .is_none_or(|chess| chess.session_id.as_str() != id.as_str())
            })
        {
            return vec![];
        }
        if scoped_session_id.is_some() {
            self.chess_requires_scope = true;
        } else if self.chess_requires_scope
            && !matches!(
                event,
                ChessEvent::ActivityStarted { .. }
                    | ChessEvent::ActivityEnded { .. }
                    | ChessEvent::ActivityError { .. }
            )
        {
            return vec![];
        }
        match event {
            ChessEvent::ActivityStarted {
                activity_id,
                session_id,
                host_user_id,
            } => {
                if self
                    .voice_activity
                    .as_ref()
                    .is_some_and(|listed| listed.session_id != session_id)
                {
                    self.voice_activity = None;
                }
                if activity_id != "chess" {
                    self.clear_chess_panel();
                    // Draw / Watch panels follow the same rule: only our own
                    // start auto-joins; a different activity ends the panel.
                    if activity_id == "draw-together" {
                        if self.me.as_ref().is_some_and(|me| me.id == host_user_id)
                            && std::mem::take(&mut self.draw_activity_start_pending)
                        {
                            self.bind_draw_session(&channel_id, &session_id);
                            if let Some(panel) = self.draw_activity.as_mut() {
                                panel.host_user_id = Some(host_user_id.clone());
                            }
                            self.draw_activity_join_pending = true;
                            return vec![
                                Command::ActivityJoin {
                                    channel_id: channel_id.clone(),
                                    session_id: session_id.clone(),
                                },
                                Command::DrawJoin {
                                    channel_id,
                                    session_id,
                                },
                            ];
                        }
                        if self
                            .draw_activity
                            .as_ref()
                            .is_some_and(|panel| panel.session_id != session_id)
                        {
                            self.clear_draw_activity_panel();
                        }
                    } else if activity_id == "watch-together" {
                        let our_start = self.me.as_ref().is_some_and(|me| me.id == host_user_id)
                            && std::mem::take(&mut self.watch_start_pending);
                        if our_start {
                            self.clear_watch_panel();
                            self.watch = Some(WatchUi {
                                channel_id: channel_id.clone(),
                                session_id: session_id.clone(),
                                video_id: None,
                                playing: false,
                                position_ms: 0,
                                updated_at: 0,
                                revision: 0,
                                participants: Vec::new(),
                                host_user_id: Some(host_user_id.clone()),
                                notice: None,
                                names: Default::default(),
                                queue: Vec::new(),
                            });
                            self.watch_join_pending = true;
                            return vec![
                                Command::ActivityJoin {
                                    channel_id: channel_id.clone(),
                                    session_id: session_id.clone(),
                                },
                                Command::WatchJoin {
                                    channel_id,
                                    session_id,
                                },
                            ];
                        }
                        if self
                            .watch
                            .as_ref()
                            .is_some_and(|panel| panel.session_id != session_id)
                        {
                            self.clear_watch_panel();
                        }
                    } else {
                        self.clear_draw_activity_panel();
                        self.clear_watch_panel();
                    }
                    return vec![];
                }
                self.bind_chess_session(&channel_id, &session_id);
                // Only our own start may auto-take a seat; guests join the listed session.
                if self.me.as_ref().is_some_and(|me| me.id == host_user_id)
                    && std::mem::take(&mut self.chess_start_pending)
                {
                    self.chess_join_pending = true;
                    return vec![Command::ChessJoin {
                        channel_id,
                        session_id,
                    }];
                }
                vec![]
            }
            ChessEvent::Joined { color, state } | ChessEvent::State { color, state } => {
                let seat = self.me.as_ref().and_then(|me| state.seat_for(&me.id));
                let color = color.filter(|claim| Some(claim.as_str()) == seat);
                self.set_chess_game(color, state);
                vec![]
            }
            ChessEvent::Started { state } => {
                // The initial Black assignment is only broadcast, with the player IDs.
                let color = self
                    .me
                    .as_ref()
                    .and_then(|me| state.seat_for(&me.id))
                    .map(str::to_owned);
                self.set_chess_game(color, state);
                vec![]
            }
            ChessEvent::MoveApplied { state } => {
                if let Some(chess) = self.chess.as_mut().filter(|chess| chess.game.is_some()) {
                    chess.game = Some(state);
                    chess.selected = None;
                    chess.pending_promotion = None;
                    chess.draw_offered_by = None;
                    chess.notice = None;
                    self.chess_notice = None;
                }
                vec![]
            }
            ChessEvent::Invalid { reason } => {
                if let Some(chess) = self.chess.as_mut().filter(|chess| chess.game.is_some()) {
                    self.chess_notice = Some(reason.clone());
                    chess.selected = None;
                    chess.pending_promotion = None;
                    chess.notice = Some(reason);
                }
                vec![]
            }
            ChessEvent::GameOver {
                result,
                reason,
                state,
            } => {
                if let Some(chess) = self.chess.as_mut().filter(|chess| chess.game.is_some()) {
                    let mut state = state;
                    state.game_over = true;
                    state.result = Some(result);
                    chess.game = Some(state);
                    chess.selected = None;
                    chess.pending_promotion = None;
                    chess.notice = Some(reason);
                    chess.draw_offered_by = None;
                }
                vec![]
            }
            ChessEvent::DrawOffered { by } => {
                if let Some(chess) = self.chess.as_mut().filter(|chess| {
                    chess
                        .game
                        .as_ref()
                        .is_some_and(|game| !game.game_over && game.seat_for(&by).is_some())
                }) {
                    chess.draw_offered_by = Some(by);
                }
                vec![]
            }
            ChessEvent::ActivityEnded { session_id } => {
                if self
                    .voice_activity
                    .as_ref()
                    .is_some_and(|listed| listed.session_id == session_id)
                {
                    self.voice_activity = None;
                }
                if self
                    .chess
                    .as_ref()
                    .is_some_and(|chess| chess.session_id == session_id)
                {
                    self.clear_chess_panel();
                }
                if self
                    .draw_activity
                    .as_ref()
                    .is_some_and(|panel| panel.session_id == session_id)
                {
                    self.clear_draw_activity_panel();
                }
                if self
                    .watch
                    .as_ref()
                    .is_some_and(|panel| panel.session_id == session_id)
                {
                    self.clear_watch_panel();
                }
                vec![]
            }
            ChessEvent::ActivityError { message } => {
                let was_starting = std::mem::take(&mut self.chess_start_pending);
                let was_joining = std::mem::take(&mut self.chess_join_pending);
                if was_starting || was_joining {
                    self.chess_notice = Some(message.clone());
                    if was_joining && let Some(chess) = self.chess.as_mut() {
                        chess.notice = Some(message.clone());
                    }
                }
                // The refusal names no activity; apply it to whichever of the
                // draw/watch panels is awaiting its start/join confirmation.
                let draw_pending = std::mem::take(&mut self.draw_activity_start_pending)
                    || std::mem::take(&mut self.draw_activity_join_pending);
                if draw_pending && let Some(panel) = self.draw_activity.as_mut() {
                    panel.notice = Some(message.clone());
                }
                let watch_pending = std::mem::take(&mut self.watch_start_pending)
                    || std::mem::take(&mut self.watch_join_pending);
                if watch_pending && let Some(panel) = self.watch.as_mut() {
                    panel.notice = Some(message);
                }
                vec![]
            }
        }
    }

    fn set_chess_game(&mut self, color: Option<String>, state: ChessState) {
        let Some(chess) = self.chess.as_mut() else {
            return;
        };
        // Legacy Chess packets lack session IDs. A board can only open after a local scoped join.
        if !self.chess_join_pending && chess.game.is_none() {
            return;
        }
        self.chess_join_pending = false;
        self.chess_notice = None;
        chess.color = color;
        chess.draw_offered_by = state
            .draw_offered_by
            .clone()
            .filter(|by| !state.game_over && state.seat_for(by).is_some());
        chess.game = Some(state);
        chess.selected = None;
        chess.pending_promotion = None;
        chess.notice = None;
    }

    /// Shares this. What was shared of the same kind before ends when this one is there.
    pub fn start_capture(&mut self, share: impl Into<Share>) -> Vec<Command> {
        let mut share = share.into();
        if self.call.is_some() {
            return self.show_in_call(Some(share));
        }
        let mut choices = self.capture_targets.choices.iter();
        let choice = choices.find(|choice| choice.target == share.target);
        let Some(choice) = choice.filter(|_| self.voice_connected()) else {
            return vec![];
        };
        share.name.clone_from(&choice.name);
        share.most_kbps = self.most_kbps(share.target.kind());
        self.capture_error = None;
        vec![Command::Capture {
            attempt: self.voice_attempt,
            action: CaptureAction::Start(share),
        }]
    }

    pub fn stop_capture(&mut self, kind: VideoKind) -> Vec<Command> {
        if self.call.is_some() {
            return self.show_in_call(None);
        }
        if !self.voice_connected() || !self.capture_status.active(kind) {
            return vec![];
        }
        self.capture_error = None;
        self.capture_ending.push(kind);
        vec![Command::Capture {
            attempt: self.voice_attempt,
            action: CaptureAction::Stop(kind),
        }]
    }

    /// What the server plans for this, in kilobits a second, where it says so.
    pub(crate) fn most_kbps(&self, kind: VideoKind) -> Option<u32> {
        let (camera, screen) = self.capture_status.most_kbps?;
        Some(match kind {
            VideoKind::Camera => camera,
            VideoKind::Screen => screen,
        })
    }

    /// Nothing is captured until it goes on, and the others see that it rests.
    pub fn pause_capture(&mut self, kind: VideoKind) -> Vec<Command> {
        let running = self.capture_status.running(kind);
        if !self.voice_connected() || running.is_none_or(|r| r.paused) {
            return vec![];
        }
        vec![Command::Capture {
            attempt: self.voice_attempt,
            action: CaptureAction::Pause(kind),
        }]
    }

    pub fn resume_capture(&mut self, kind: VideoKind) -> Vec<Command> {
        let running = self.capture_status.running(kind).filter(|r| r.paused);
        let Some(share) = running.map(|r| r.share.clone()) else {
            return vec![];
        };
        self.capture_error = None;
        // Asked anew whether it is still there: the list may be old.
        vec![Command::Capture {
            attempt: self.voice_attempt,
            action: CaptureAction::Start(share),
        }]
    }

    pub fn choose_audio_device(&mut self, input: bool, id: Option<String>) -> Vec<Command> {
        let (listed, selected) = if input {
            (
                &self.audio_devices.inputs,
                &mut self.voice_prefs.input_device,
            )
        } else {
            (
                &self.audio_devices.outputs,
                &mut self.voice_prefs.output_device,
            )
        };
        if *selected == id
            || id
                .as_ref()
                .is_some_and(|key| !listed.iter().any(|d| &d.id == key))
        {
            return vec![];
        }
        *selected = id;
        self.keep_devices();
        self.prefs_changed()
    }

    pub fn toggle_mute(&mut self) -> Vec<Command> {
        self.voice_prefs.muted = !self.voice_prefs.muted;
        self.prefs_changed()
    }

    /// Deafen also stops transmitting (the backend gates the microphone on it).
    pub fn toggle_deafen(&mut self) -> Vec<Command> {
        self.voice_prefs.deafened = !self.voice_prefs.deafened;
        self.prefs_changed()
    }

    /// Hear somebody louder or quieter. The others hear them as before.
    pub fn set_volume_of(&mut self, user: &str, percent: u8) -> Vec<Command> {
        let volumes = &mut self.voice_prefs.volumes;
        match percent.min(200) {
            100 => volumes.remove(user),
            percent => volumes.insert(user.to_string(), percent),
        };
        self.keep_sound();
        self.prefs_changed()
    }

    /// How loud somebody is heard, in percent.
    pub fn volume_of(&self, user: &str) -> u8 {
        self.voice_prefs.volumes.get(user).copied().unwrap_or(100)
    }

    pub fn toggle_push_to_talk(&mut self) -> Vec<Command> {
        self.voice_prefs.push_to_talk = !self.voice_prefs.push_to_talk;
        self.keep_sound();
        let mut cmds = self.prefs_changed();
        cmds.extend(self.release_talk());
        cmds
    }

    pub fn talk_key(&mut self, down: bool) -> Vec<Command> {
        self.update_talk_key(false, down)
    }

    pub fn global_talk_key(&mut self, down: bool) -> Vec<Command> {
        self.update_talk_key(true, down)
    }

    /// Native toggle shortcuts act on press. PTT follows both edges of the hold.
    pub fn apply_global_hotkey(&mut self, event: HotkeyEvent) -> Vec<Command> {
        match (event.action, event.pressed) {
            (HotkeyAction::ToggleMute, true) => self.toggle_mute(),
            (HotkeyAction::ToggleDeafen, true) => self.toggle_deafen(),
            (HotkeyAction::PushToTalk, pressed) => self.global_talk_key(pressed),
            _ => vec![],
        }
    }

    fn update_talk_key(&mut self, global: bool, down: bool) -> Vec<Command> {
        if down && (!self.voice_prefs.push_to_talk || self.talk_attempt().is_none()) {
            return vec![];
        }
        let was_held = self.local_talk_held || self.global_talk_held;
        if global {
            self.global_talk_held = down;
        } else {
            self.local_talk_held = down;
        }
        let held = self.local_talk_held || self.global_talk_held;
        if held == was_held {
            vec![]
        } else {
            vec![Command::TalkKey(held)]
        }
    }

    pub(crate) fn talk_attempt(&self) -> Option<u64> {
        (self.voice_connected()
            && !matches!(
                self.conn,
                Some(ConnState::Connecting | ConnState::Reconnecting | ConnState::Offline)
            ))
        .then_some(self.voice_attempt)
        .or_else(|| self.call_attempt())
    }

    fn clear_talk_keys(&mut self) {
        self.local_talk_held = false;
        self.global_talk_held = false;
    }

    /// Drop both input sources when hiding, restoring, quitting, or changing PTT mode.
    pub fn release_talk(&mut self) -> Vec<Command> {
        self.clear_talk_keys();
        vec![Command::TalkKey(false)]
    }

    fn cycle(current: &Option<String>, list: &[DeviceChoice]) -> Option<String> {
        match current
            .as_ref()
            .and_then(|id| list.iter().position(|d| &d.id == id))
        {
            None => list.first().map(|d| d.id.clone()),
            Some(i) => list.get(i + 1).map(|d| d.id.clone()),
        }
    }

    /// During a call the devices are read again now and then: the system tells no program when one is plugged in or
    /// out. Each reading runs apart from the call.
    pub fn devices_due(&mut self, now: i64) -> Vec<Command> {
        if self.voice.is_none() {
            return vec![];
        }
        if self.devices_call != self.voice_attempt {
            self.devices_call = self.voice_attempt;
            self.devices_asked_at = now;
            return vec![];
        }
        if now - self.devices_asked_at < DEVICES_EVERY_MS {
            return vec![];
        }
        self.devices_asked_at = now;
        vec![Command::ListAudioDevices]
    }

    /// Next input device (default → each device → default). Applies at the next join.
    pub fn cycle_input_device(&mut self) -> Vec<Command> {
        if self.audio_devices.inputs.is_empty() {
            return vec![Command::ListAudioDevices];
        }
        self.voice_prefs.input_device =
            Self::cycle(&self.voice_prefs.input_device, &self.audio_devices.inputs);
        self.keep_devices();
        self.prefs_changed()
    }

    pub fn cycle_output_device(&mut self) -> Vec<Command> {
        if self.audio_devices.outputs.is_empty() {
            return vec![Command::ListAudioDevices];
        }
        self.voice_prefs.output_device =
            Self::cycle(&self.voice_prefs.output_device, &self.audio_devices.outputs);
        self.keep_devices();
        self.prefs_changed()
    }

    pub fn device_name(list: &[DeviceChoice], id: &Option<String>) -> String {
        id.as_ref()
            .and_then(|id| list.iter().find(|d| &d.id == id))
            .map(|d| d.name.clone())
            .unwrap_or_else(|| crate::i18n::t(crate::i18n::Msg::DefaultDevice).into())
    }

    /// The log the message list shows: the open conversation, else the selected channel.
    pub fn current_log(&self) -> Option<&ChannelLog> {
        match &self.inbox.selected {
            Some(key) => self.inbox.logs.get(key),
            None => self
                .selected_channel
                .as_ref()
                .and_then(|id| self.logs.get(id)),
        }
    }

    /// A fresh local id for an ack id or a client nonce (≤ 64 chars, as the server requires).
    pub(crate) fn next_nonce(&mut self, now_ms: f64) -> String {
        self.next_local += 1;
        format!("gpui-{}-{}", now_ms as u64, self.next_local)
    }

    /// Submit the sign-in form. Both fields are required; the username is trimmed, the password
    /// is sent exactly as typed. Nothing is sent unless the form is showing.
    pub fn submit_sign_in(&mut self, username: &str, password: &str) -> Option<Command> {
        if !matches!(self.sign_in, SignIn::Credentials { .. }) {
            return None;
        }
        let username = username.trim();
        if username.is_empty() || password.is_empty() {
            self.sign_in = SignIn::Credentials {
                error: Some(crate::i18n::Msg::SignInMissing.into()),
            };
            return None;
        }
        if self.sign_in_left(username).is_some() {
            return None;
        }
        self.sign_in = SignIn::Pending;
        Some(Command::SignIn {
            username: username.to_owned(),
            password: Secret::new(password),
        })
    }

    /// Submit the second-factor code (trimmed). Only in the code step.
    pub fn submit_two_factor(&mut self, code: &str) -> Option<Command> {
        if !matches!(self.sign_in, SignIn::TwoFactor { .. }) {
            return None;
        }
        let code = code.trim();
        if code.is_empty() {
            self.sign_in = SignIn::TwoFactor {
                error: Some(crate::i18n::Msg::CodeMissing.into()),
            };
            return None;
        }
        if self.sign_in_left("").is_some() {
            return None;
        }
        self.sign_in = SignIn::Pending;
        Some(Command::TwoFactorCode {
            code: Secret::new(code),
        })
    }

    /// Seconds until the form that shows may be sent again with `name`.
    pub fn sign_in_left(&self, name: &str) -> Option<u64> {
        let wait = self.sign_in_wait.as_ref()?;
        let code = matches!(self.sign_in, SignIn::TwoFactor { .. });
        (wait.code == code).then(|| wait.left(name, SystemTime::now()))?
    }

    /// The time is over: what said so goes with it. Whether it was.
    pub fn end_sign_in_wait(&mut self) -> bool {
        let over = |wait: &mut SignInWait| {
            let name = wait.name.clone().unwrap_or_default();
            wait.left(&name, SystemTime::now()).is_none()
        };
        let Some(ended) = self.sign_in_wait.take_if(over) else {
            return false;
        };
        match &mut self.sign_in {
            SignIn::Credentials { error } if !ended.code => *error = None,
            SignIn::TwoFactor { error } if ended.code => *error = None,
            _ => {}
        }
        true
    }

    /// Show a code for another device, or a new one when that is over.
    pub fn pair_device(&mut self) -> Option<Command> {
        let ready = match &self.sign_in {
            SignIn::Credentials { .. } => true,
            SignIn::Pairing(pairing) => pairing.error.is_some(),
            _ => false,
        };
        if !ready {
            return None;
        }
        self.sign_in = SignIn::Pairing(Pairing::default());
        Some(Command::PairDevice)
    }

    /// Leave the code step, or the code for another device, for the password form.
    pub fn cancel_two_factor(&mut self) -> Option<Command> {
        if !matches!(self.sign_in, SignIn::TwoFactor { .. } | SignIn::Pairing(_)) {
            return None;
        }
        self.sign_in = SignIn::Credentials { error: None };
        Some(Command::CancelSignIn)
    }

    /// Apply a network event. Returns follow-up commands.
    pub fn apply(&mut self, ev: NetEvent) -> Vec<Command> {
        let prev_server = self.selected_server.clone();
        if matches!(
            &ev,
            NetEvent::LoggedIn { .. }
                | NetEvent::LoginFailed(_)
                | NetEvent::Connection(
                    ConnState::Connecting | ConnState::Reconnecting | ConnState::Offline
                )
        ) {
            self.invalidate_moderation_scope();
            self.social.interrupted();
        }
        // Answers on their way still count: only the connection can lose them.
        if matches!(&ev, NetEvent::AccessChanged(change) if change.touches_permissions()) {
            self.invalidate_moderation_scope();
            self.social.ask_permissions_again();
        }
        if matches!(ev, NetEvent::LoggedIn { .. } | NetEvent::LoginFailed(_)) {
            self.social.reset();
            // Their sound went with the connection of the last session.
            self.notes = notes::Notes::default();
        }
        let prev_conn = self.conn;
        let is_online = matches!(ev, NetEvent::Connection(ConnState::Online));
        let reconnected = is_online && prev_conn == Some(ConnState::Reconnecting);
        let from_offline = is_online && prev_conn == Some(ConnState::Offline);
        let mut cmds = match ev {
            NetEvent::Messaging(ev) => {
                self.alert_message(&ev);
                let private = matches!(
                    &ev,
                    messaging::Event::Live(
                        bridge_net::MessagingEvent::Dm(_) | bridge_net::MessagingEvent::Group(_)
                    )
                );
                let mut cmds = self.apply_messaging(ev);
                if private {
                    cmds.extend(self.inbox_grew());
                }
                cmds
            }
            NetEvent::Attention(attention) => {
                self.alert_attention(attention);
                self.inbox_grew()
            }
            NetEvent::Search(ev) => self.apply_search(ev),
            NetEvent::Notifications(ev) => self.apply_notifications(ev),
            NetEvent::Moderation(ev) => self.apply_moderation(ev),
            NetEvent::Social(ev) => self.apply_social(ev),
            NetEvent::Call(ev) => {
                let cmds = self.apply_call(ev);
                self.alert_call();
                cmds
            }
            NetEvent::Note(ev) => {
                let ready = match &ev {
                    crate::notes::Event::Ready { to, file } => Some((to.clone(), file.clone())),
                    _ => None,
                };
                self.apply_note(ev);
                ready.map_or_else(Vec::new, |(to, file)| {
                    self.attach_sealed(to, file, crate::ui::now_ms())
                })
            }
            NetEvent::Stage(ev) => self.apply_stage(ev),
            NetEvent::Reached(took) => {
                self.reach = Some(took);
                vec![]
            }
            NetEvent::Media(look) => {
                self.media_look = Some(look);
                vec![]
            }
            NetEvent::Sealed(ev) => self.apply_sealed(ev),
            NetEvent::Connection(now) => {
                if self.me.is_some() {
                    self.cue_connection(now == ConnState::Online, std::time::Instant::now());
                }
                let mut cmds = self.apply_core(NetEvent::Connection(now));
                cmds.extend(self.stage_connection(now));
                cmds
            }
            ev => self.apply_core(ev),
        };
        if self.selected_server != prev_server {
            self.invalidate_moderation_scope();
        }
        if reconnected {
            cmds.push(self.reload_servers());
            if self.inbox.selected.is_some() {
                if self.hidden_in_tray {
                    self.refresh_history_on_restore = true;
                } else {
                    cmds.extend(self.refresh_open_history());
                }
            }
            // Restore canvas membership before accepting state updates: re-join
            // (the server sends canvas:state-sync in response to canvas:join).
            if let Some(channel_id) = self.draw.as_ref().and_then(|d| d.channel_id.clone())
                && self.draw.as_ref().map(|d| d.joined).unwrap_or(false)
            {
                // Mark not-joined until the server confirms via state-sync.
                if let Some(draw) = self.draw.as_mut() {
                    draw.joined = false;
                }
                cmds.push(Command::CanvasJoin { channel_id });
            }
        }
        // Also restore canvas on a fresh Online transition from Offline.
        if from_offline
            && let Some(draw) = self.draw.as_mut()
            && draw.joined
            && let Some(channel_id) = draw.channel_id.clone()
        {
            draw.joined = false;
            cmds.push(Command::CanvasJoin { channel_id });
        }
        cmds.extend(self.drain_image_fetches());
        cmds.extend(self.tell_stage());
        cmds
    }

    pub(crate) fn refresh_open_history(&mut self) -> Vec<Command> {
        let mut cmds = Vec::new();
        if let Some(key) = self.inbox.selected.clone() {
            cmds.extend(self.load_conversation(&key));
        } else if let Some(channel_id) = &self.selected_channel
            && self.channel_is_accessible(channel_id)
        {
            cmds.push(Command::LoadHistory {
                channel_id: channel_id.clone(),
                cursor: None,
            });
        }
        if let Some(thread) = self
            .inbox
            .thread
            .as_ref()
            .filter(|pane| self.channel_is_accessible(&pane.channel_id))
            .and_then(|pane| pane.thread.as_ref())
        {
            cmds.push(Command::Messaging(messaging::Cmd::LoadThread {
                thread_id: thread.id.clone(),
                before: None,
            }));
        }
        cmds
    }

    fn apply_core(&mut self, ev: NetEvent) -> Vec<Command> {
        match ev {
            NetEvent::Messaging(_) => unreachable!("routed by apply"),
            NetEvent::Search(_) => vec![],
            NetEvent::Notifications(_) => vec![],
            NetEvent::Moderation(_) => vec![],
            NetEvent::Social(_)
            | NetEvent::Call(_)
            | NetEvent::Note(_)
            | NetEvent::Reached(_)
            | NetEvent::Media(_)
            | NetEvent::Stage(_)
            | NetEvent::Sealed(_)
            | NetEvent::Attention(_) => vec![],
            NetEvent::SignInHeld(wait) => {
                self.sign_in_wait = Some(wait);
                vec![]
            }
            NetEvent::SignInNeeded => {
                // After a failure the form is there already, and says what went wrong.
                if !matches!(self.sign_in, SignIn::Credentials { .. }) {
                    self.sign_in = SignIn::Credentials { error: None };
                }
                vec![]
            }
            NetEvent::ServerThere(there) => {
                let back = there && self.server_here == Some(false);
                self.server_here = Some(there);
                // It said that nobody answered, which is over.
                if back && let SignIn::Credentials { error } = &mut self.sign_in {
                    let gone = Said::Msg(crate::i18n::Msg::ServerUnreachable);
                    error.take_if(|error| *error == gone);
                }
                vec![]
            }
            NetEvent::TwoFactorNeeded => {
                self.sign_in = SignIn::TwoFactor { error: None };
                vec![]
            }
            NetEvent::Pairing(pairing) => {
                // Whoever went back meanwhile is not brought here again.
                if matches!(self.sign_in, SignIn::Pairing(_)) {
                    self.sign_in = SignIn::Pairing(pairing);
                }
                vec![]
            }
            NetEvent::TwoFactorRejected(e) => {
                self.sign_in = SignIn::TwoFactor { error: Some(e) };
                vec![]
            }
            NetEvent::LoggedIn { user } => {
                self.sign_in = SignIn::SignedIn;
                self.sign_in_wait = None;
                self.server_here = None;
                // Account/endpoint switch: drop any canvas state from the previous account.
                self.draw = None;
                self.clear_draw_activity_panel();
                self.clear_watch_panel();
                self.pictures.extend(user.avatar_url.clone());
                self.me = Some(user);
                vec![self.reload_servers()]
            }
            NetEvent::SignedOut { error } => {
                self.forget_account();
                self.sign_in = SignIn::Credentials { error };
                vec![]
            }
            NetEvent::LoginFailed(e) => {
                self.pending_deep_link = None;
                self.sign_in = SignIn::Credentials {
                    error: Some(e.clone()),
                };
                self.last_error = Some(e.to_string());
                vec![]
            }
            NetEvent::Error(e) => {
                self.last_error = Some(e);
                vec![]
            }
            NetEvent::InviteResult { generation, result } => self.finish_invite(generation, result),
            NetEvent::DeepLinkServers { generation, result } => {
                self.finish_link_servers(generation, result)
            }
            NetEvent::DeepLinkChannels {
                generation,
                server_id,
                result,
            } => self.finish_link_channel(generation, &server_id, result),
            NetEvent::Connection(c) => {
                self.conn = Some(c);
                if matches!(c, ConnState::Reconnecting | ConnState::Offline) {
                    self.features = Features::default();
                    if let (Some(world), Some(voice)) = (&self.world, &self.voice) {
                        self.world_return = Some(WorldReturn {
                            channel_id: voice.channel_id.clone(),
                            // Only a seat waits. Who watched stands in the world again.
                            game: world
                                .game
                                .as_ref()
                                .filter(|game| !game.state.watching)
                                .map(|game| game.state.info.id),
                        });
                    }
                    self.clear_talk_keys();
                    self.clear_voice_activity();
                    self.quarantine_channel_access();
                }
                if matches!(c, ConnState::Reconnecting | ConnState::Offline)
                    && let Some(voice) = self.voice.as_mut()
                    && voice.phase == VoicePhase::Connected
                {
                    voice.phase = VoicePhase::Joining;
                    self.voice_people.clear();
                    voice.sent_frames = 0;
                    voice.peers = 0;
                    voice.received_rtp = 0;
                    voice.lost_rtp = 0;
                }
                if c == ConnState::Online {
                    self.start_waiting_invite()
                } else {
                    vec![]
                }
            }
            NetEvent::Servers { query, result } => self.finish_servers(query, result),
            NetEvent::Channels {
                query,
                server_id,
                result,
            } => self.finish_channels(query, &server_id, result),
            NetEvent::AccessChanged(change) => self.on_access_change(change),
            NetEvent::History {
                channel_id,
                page,
                older,
            } => {
                if !self.channel_is_accessible(&channel_id) {
                    return vec![];
                }
                let log = self.logs.entry(channel_id).or_default();
                let already_loaded = log.loaded;
                for m in &page.messages {
                    log.upsert_message(m);
                }
                log.loaded = true;
                log.loading_older = false;
                // Only the oldest-reaching page decides whether more history exists.
                if older || !already_loaded {
                    log.has_more = page.has_more;
                    log.older_cursor = page.older_cursor().map(str::to_owned);
                }
                vec![]
            }
            NetEvent::Message(m) => {
                if !self.channel_is_accessible(&m.channel_id) {
                    return vec![];
                }
                let log = self.logs.entry(m.channel_id.clone()).or_default();
                let new_message = log.index_of(&m.id).is_none();
                // An acked local row already carries the server id: upsert replaces it.
                log.upsert_message(&m);
                let cmds = self.seen_live(&m);
                if new_message {
                    self.track_channel_unread(&m);
                }
                cmds
            }
            NetEvent::SendAcked { ack_id, message_id } => {
                self.pending_uploads.remove(&ack_id);
                for log in self.logs.values_mut() {
                    if let Some(i) = log.rows.iter().position(|r| matches!(&r.delivery, Delivery::Sending { ack_id: a } if *a == ack_id)
                        || matches!(&r.delivery, Delivery::Failed { ack_id: a, .. } if *a == ack_id)) {
                        let mut row = log.rows.remove(i);
                        let meta = log.meta.remove(&row.id);
                        if log.index_of(&message_id).is_some() {
                            break; // message:new arrived first; drop the local echo
                        }
                        if let Some(meta) = meta {
                            log.meta.entry(message_id.clone()).or_insert(meta);
                        }
                        row.id = message_id;
                        row.delivery = Delivery::Sent;
                        log.upsert(row);
                        break;
                    }
                }
                vec![]
            }
            NetEvent::AudioDevices(devices) => {
                // In a call, a device plugged in or out is said; not on the first reading, nor outside a call.
                if self.voice.is_some()
                    && !self.audio_devices.inputs.is_empty()
                    && let Some(words) =
                        device_change(&self.audio_devices, &devices, &self.voice_prefs)
                {
                    self.inbox.notice = Some(words);
                }
                // A chosen device that disappeared falls back to the default until it is there again.
                let keep = |id: &Option<String>, list: &[DeviceChoice]| {
                    id.clone().filter(|id| list.iter().any(|d| &d.id == id))
                };
                let input = keep(&self.sound.input, &devices.inputs);
                let output = keep(&self.sound.output, &devices.outputs);
                self.audio_devices = devices;
                if (input.clone(), output.clone())
                    != (
                        self.voice_prefs.input_device.clone(),
                        self.voice_prefs.output_device.clone(),
                    )
                {
                    self.voice_prefs.input_device = input;
                    self.voice_prefs.output_device = output;
                    return self.prefs_changed();
                }
                vec![]
            }
            NetEvent::AudioLevels(levels) => {
                if self
                    .voice
                    .as_ref()
                    .is_some_and(|v| v.phase == VoicePhase::Connected)
                {
                    self.audio_levels = levels;
                }
                vec![]
            }
            NetEvent::Hearing(counts) => {
                if self.voice_connected() {
                    self.hearing.counted(counts);
                }
                vec![]
            }
            NetEvent::CaptureTargets(targets) => {
                self.capture_targets = targets;
                vec![]
            }
            NetEvent::Features(features) => {
                self.features = features;
                let mut commands = self.return_to_world();
                if !features.social_world {
                    commands.extend(self.stop_seeking());
                }
                commands
            }
            NetEvent::World { channel_id, event } => self.apply_world(channel_id, event),
            NetEvent::Seek(event) => self.apply_seek(event),
            NetEvent::Control { attempt, mut ui } => {
                if !self.features.controller_pass {
                    ui.can_ask.clear();
                }
                if attempt == Some(self.voice_attempt) && self.voice_connected() {
                    self.control_choice.keep_for(&ui.host);
                    self.control = ui;
                } else {
                    self.control = ControlUi::default();
                }
                vec![]
            }
            NetEvent::CaptureStatus { attempt, status } => {
                if attempt == self.voice_attempt && self.voice_connected() {
                    let ending = &mut self.capture_ending;
                    let before = self.capture_status.running.iter();
                    let mut gone = before.filter(|r| !status.active(r.share.target.kind()));
                    let by_itself = gone.find(|r| !ending.contains(&r.share.target.kind()));
                    if let Some(gone) = by_itself {
                        let name = &gone.share.name;
                        self.capture_error = Some(i18n::tf(Msg::ShareEnded, &[("name", name)]));
                    }
                    ending.retain(|kind| status.active(*kind));
                    self.capture_status = status;
                }
                vec![]
            }
            NetEvent::CaptureError { attempt, error } => {
                if attempt == self.voice_attempt && self.voice_connected() {
                    self.capture_error = Some(error);
                }
                vec![]
            }
            NetEvent::VoicePeople { attempt, people } => {
                if attempt == self.voice_attempt && self.voice_connected() {
                    // cue_voice_people owns the roster update and compares it to the
                    // previous snapshot before emitting join/leave announcements.
                    self.cue_voice_people(attempt, &people);
                }
                vec![]
            }
            NetEvent::Voice { attempt, status } => {
                // Same-channel rejoin still needs a new attempt ID. A queued event
                // cannot revive a cleared call or overwrite another attempt.
                if attempt == self.voice_attempt
                    && self
                        .voice
                        .as_ref()
                        .is_some_and(|v| v.channel_id == status.channel_id)
                    && !(status.phase == VoicePhase::Connected
                        && matches!(
                            self.conn,
                            Some(ConnState::Reconnecting | ConnState::Offline)
                        ))
                {
                    let connected =
                        status.phase == VoicePhase::Connected && !self.voice_connected();
                    if connected {
                        self.cue_own_voice(true);
                    }
                    if status.phase != VoicePhase::Connected {
                        self.voice_people.clear();
                        self.clear_talk_keys();
                        self.clear_voice_activity();
                        self.capture_status = CaptureStatus::default();
                        self.capture_ending.clear();
                        self.capture_error = None;
                    }
                    self.voice = Some(status);
                    if connected {
                        self.voice_heard = Some(attempt);
                        let mut commands = self.load_voice_activity();
                        commands.extend(self.return_to_world());
                        return commands;
                    }
                }
                vec![]
            }
            NetEvent::VoiceServerMuted {
                channel_id,
                user_id,
                muted,
            } => {
                if self.voice.as_ref().map(|v| v.channel_id.as_str()) != Some(channel_id.as_str()) {
                    return vec![];
                }
                let me = self.me.as_ref().is_some_and(|me| me.id == user_id);
                let changed = match muted {
                    true => self.voice_server_muted.insert(user_id),
                    false => self.voice_server_muted.remove(&user_id),
                };
                if me && changed {
                    self.inbox.notice = Some(
                        crate::i18n::t(match muted {
                            true => crate::i18n::Msg::VoiceMutedByModerator,
                            false => crate::i18n::Msg::VoiceUnmutedByModerator,
                        })
                        .to_string(),
                    );
                }
                vec![]
            }
            NetEvent::VoiceActivityChanged {
                attempt,
                channel_id,
            } => {
                if self.activity_matches_voice(attempt, &channel_id) {
                    return self.load_voice_activity();
                }
                vec![]
            }
            NetEvent::VoiceActivity {
                attempt,
                query,
                channel_id,
                result,
            } => {
                if self.activity_loading
                    && query == self.activity_query
                    && self.activity_matches_voice(attempt, &channel_id)
                {
                    self.activity_loading = false;
                    if std::mem::take(&mut self.activity_refresh_pending) {
                        return self.load_voice_activity();
                    }
                    if let Ok(session) = result {
                        self.voice_activity =
                            session.filter(|session| session.channel_id == channel_id);
                        if let Some(chess) = self.chess.as_ref()
                            && self.voice_activity.as_ref().is_none_or(|listed| {
                                listed.activity_id != "chess"
                                    || listed.session_id != chess.session_id
                            })
                        {
                            self.clear_chess_panel();
                        }
                        if let Some(panel) = self.draw_activity.as_ref()
                            && self.voice_activity.as_ref().is_none_or(|listed| {
                                listed.activity_id != "draw-together"
                                    || listed.session_id != panel.session_id
                            })
                        {
                            self.clear_draw_activity_panel();
                        }
                        if let Some(panel) = self.watch.as_ref()
                            && self.voice_activity.as_ref().is_none_or(|listed| {
                                listed.activity_id != "watch-together"
                                    || listed.session_id != panel.session_id
                            })
                        {
                            self.clear_watch_panel();
                        }
                    }
                }
                vec![]
            }
            NetEvent::Chess {
                attempt,
                channel_id,
                session_id,
                event,
            } => self.apply_chess(attempt, channel_id, session_id, event),
            NetEvent::DrawActivity {
                attempt,
                channel_id,
                session_id,
                event,
            } => self.apply_draw_activity(attempt, channel_id, session_id, event),
            NetEvent::Watch {
                attempt,
                channel_id,
                session_id,
                event,
            } => self.apply_watch(attempt, channel_id, session_id, event),
            NetEvent::Canvas { channel_id, event } => {
                self.apply_canvas(&channel_id, event);
                vec![]
            }
            NetEvent::SendFailed { ack_id, error }
            | NetEvent::ChannelSendDeferred { ack_id, error } => {
                self.fail_send(&ack_id, &error);
                vec![]
            }
        }
    }

    /// Mark a pending row failed by ack id (the `SendFailed` arm and the
    /// outbox's fail-closed refusal of a send share this transition).
    pub fn fail_send(&mut self, ack_id: &str, error: &str) {
        for log in self.logs.values_mut() {
            log.fail_pending(ack_id, error);
        }
    }

    pub(crate) fn resume_queued_send(&mut self, ack_id: &str) {
        for log in self.logs.values_mut() {
            if let Some(row) = log.rows.iter_mut().find(|row| {
                matches!(&row.delivery, Delivery::Failed { ack_id: saved, .. } if saved == ack_id)
            }) {
                row.delivery = Delivery::Sending { ack_id: ack_id.to_owned() };
                break;
            }
        }
    }

    pub fn select_server(&mut self, server_id: &str) -> Vec<Command> {
        self.leave_conversation_view();
        if self.selected_server.as_deref() == Some(server_id) {
            return vec![];
        }
        self.invalidate_moderation_scope();
        self.selected_server = Some(server_id.to_string());
        let mut cmds = vec![];
        if let Some(old) = self.selected_channel.take() {
            cmds.push(Command::LeaveChannel { channel_id: old });
        }
        match self.text_channels(server_id).first().map(|c| c.id.clone()) {
            Some(c) => cmds.extend(self.select_channel(&c)),
            None => cmds.push(self.reload_channels(server_id)),
        }
        cmds
    }

    /// A pending server or channel destination, for navigation state and diagnostics.
    pub fn pending_deep_link_destination(&self) -> Option<&str> {
        match &self.pending_deep_link.as_ref()?.stage {
            DeepLinkStage::LoadingServers {
                target: DeepLink::Server { id } | DeepLink::Channel { id },
            }
            | DeepLinkStage::LookingUpChannel { id, .. } => Some(id),
            _ => None,
        }
    }

    /// Every new validated link replaces the previous navigation intent. Completed requests
    /// must match its generation before they may select a destination or display a notice.
    pub fn offer_deep_link(&mut self, link: &DeepLink) -> Vec<Command> {
        let generation = NEXT_DEEP_LINK_GENERATION.fetch_add(1, Ordering::Relaxed);
        self.pending_deep_link = None;
        self.inbox.notice = None;
        if let DeepLink::Invite { code } = link {
            self.pending_deep_link = Some(DeepLinkRequest {
                generation,
                stage: DeepLinkStage::AwaitingInviteConnection { code: code.clone() },
            });
            return self.start_waiting_invite();
        }
        if self.servers_loaded {
            self.resolve_listed_link(generation, link.clone())
        } else {
            self.load_link_servers(generation, link.clone())
        }
    }

    fn start_waiting_invite(&mut self) -> Vec<Command> {
        if self.me.is_none() || self.conn != Some(ConnState::Online) {
            return vec![];
        }
        let Some(request) = &mut self.pending_deep_link else {
            return vec![];
        };
        let DeepLinkStage::AwaitingInviteConnection { code } = &mut request.stage else {
            return vec![];
        };
        let code = std::mem::take(code);
        request.stage = DeepLinkStage::RedeemingInvite;
        self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::InviteUsing).into());
        vec![Command::UseInvite {
            generation: request.generation,
            code,
        }]
    }

    fn load_link_servers(&mut self, generation: u64, target: DeepLink) -> Vec<Command> {
        self.pending_deep_link = Some(DeepLinkRequest {
            generation,
            stage: DeepLinkStage::LoadingServers { target },
        });
        vec![Command::LoadDeepLinkServers { generation }]
    }

    /// Open a server that was just created: it is in no list yet.
    pub(crate) fn open_new_server(&mut self, id: String) -> Vec<Command> {
        let generation = NEXT_DEEP_LINK_GENERATION.fetch_add(1, Ordering::Relaxed);
        self.load_link_servers(generation, DeepLink::Server { id })
    }

    fn select_default_server(&mut self) -> Vec<Command> {
        if self.selected_server.is_some() || self.pending_deep_link.is_some() {
            return vec![];
        }
        self.servers
            .first()
            .map(|s| s.id.clone())
            .map_or_else(Vec::new, |id| self.select_server(&id))
    }

    fn finish_invite(&mut self, generation: u64, result: Result<String, String>) -> Vec<Command> {
        if !matches!(&self.pending_deep_link, Some(DeepLinkRequest {
            generation: active, stage: DeepLinkStage::RedeemingInvite,
        }) if *active == generation)
        {
            return vec![];
        }
        match result {
            Ok(id) => {
                self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::ServerJoined).into());
                self.load_link_servers(generation, DeepLink::Server { id })
            }
            Err(error) => self.fail_deep_link(crate::i18n::tf(
                crate::i18n::Msg::InviteFailed,
                &[("error", &error)],
            )),
        }
    }

    fn finish_link_servers(
        &mut self,
        generation: u64,
        result: Result<Vec<Server>, String>,
    ) -> Vec<Command> {
        let Some(DeepLinkRequest {
            generation: active,
            stage: DeepLinkStage::LoadingServers { target },
        }) = &self.pending_deep_link
        else {
            return vec![];
        };
        if *active != generation {
            return vec![];
        }
        let target = target.clone();
        self.pending_deep_link = None;
        match result {
            Ok(servers) => {
                let mut commands = self.install_servers(servers);
                commands.extend(self.resolve_listed_link(generation, target));
                commands.extend(self.refresh_stale_listings());
                commands
            }
            Err(_) => {
                self.fail_deep_link(crate::i18n::t(crate::i18n::Msg::ServerListFailed).into())
            }
        }
    }

    fn resolve_listed_link(&mut self, generation: u64, target: DeepLink) -> Vec<Command> {
        match target {
            DeepLink::Server { id } => {
                if self.servers.iter().any(|server| server.id == id) {
                    self.select_server(&id)
                } else {
                    self.fail_deep_link(crate::i18n::t(crate::i18n::Msg::ServerGone).into())
                }
            }
            DeepLink::Channel { id } => {
                if let Some(server_id) = self
                    .servers
                    .iter()
                    .find(|server| {
                        self.allowed_channels(&server.id)
                            .iter()
                            .any(|channel| channel.id == id)
                    })
                    .map(|server| server.id.clone())
                {
                    return self.select_link_channel(&server_id, &id);
                }
                // Build a fixed budget for this generation. An unrelated event or a failed
                // request does not refill the budget. Only one listing request is in flight.
                let mut candidates =
                    self.servers
                        .iter()
                        .map(|server| &server.id)
                        .filter(|server_id| {
                            !self.channels.contains_key(*server_id)
                                || !self.access.listing_is_current(server_id)
                        });
                let remaining = candidates
                    .by_ref()
                    .take(deeplink::CHANNEL_LOOKUP_SERVER_LIMIT)
                    .cloned()
                    .collect();
                let incomplete = candidates.next().is_some();
                self.probe_next_link_channel(generation, id, remaining, incomplete)
            }
            DeepLink::Invite { .. } => vec![],
        }
    }

    fn select_link_channel(&mut self, server_id: &str, channel_id: &str) -> Vec<Command> {
        // A channel link must open the target directly. Selecting the server first would
        // load and advance the read cursor of its default text channel.
        self.selected_server = Some(server_id.to_owned());
        self.select_channel(channel_id)
    }

    fn probe_next_link_channel(
        &mut self,
        generation: u64,
        id: String,
        mut remaining: VecDeque<String>,
        incomplete: bool,
    ) -> Vec<Command> {
        let Some(server_id) = remaining.pop_front() else {
            let message = if incomplete {
                crate::i18n::t(crate::i18n::Msg::ChannelUnverified)
            } else {
                crate::i18n::t(crate::i18n::Msg::ChannelGone)
            };
            return self.fail_deep_link(message.into());
        };
        self.pending_deep_link = Some(DeepLinkRequest {
            generation,
            stage: DeepLinkStage::LookingUpChannel {
                id,
                server_id: server_id.clone(),
                remaining,
                incomplete,
            },
        });
        vec![Command::LoadDeepLinkChannels {
            generation,
            server_id,
        }]
    }

    fn finish_link_channel(
        &mut self,
        generation: u64,
        server_id: &str,
        result: Result<ChannelList, String>,
    ) -> Vec<Command> {
        let Some(DeepLinkRequest {
            generation: active,
            stage:
                DeepLinkStage::LookingUpChannel {
                    id,
                    server_id: expected,
                    remaining,
                    incomplete,
                },
        }) = &self.pending_deep_link
        else {
            return vec![];
        };
        if *active != generation || expected != server_id {
            return vec![];
        }
        let (id, remaining, mut incomplete) = (id.clone(), remaining.clone(), *incomplete);
        self.pending_deep_link = None;
        match result {
            Ok(channels) if self.servers.iter().any(|server| server.id == server_id) => {
                let mut commands = self.install_channels(server_id, channels);
                if self
                    .allowed_channels(server_id)
                    .iter()
                    .any(|channel| channel.id == id)
                {
                    commands.extend(self.select_link_channel(server_id, &id));
                } else {
                    commands.extend(
                        self.probe_next_link_channel(generation, id, remaining, incomplete),
                    );
                }
                return commands;
            }
            _ => incomplete = true,
        }
        self.probe_next_link_channel(generation, id, remaining, incomplete)
    }

    fn fail_deep_link(&mut self, message: String) -> Vec<Command> {
        self.pending_deep_link = None;
        self.inbox.notice = Some(message);
        self.select_default_server()
    }

    pub fn select_channel(&mut self, channel_id: &str) -> Vec<Command> {
        if !self.channel_is_accessible(channel_id) {
            return vec![];
        }
        let conversation_was_open = self.inbox.selected.is_some();
        self.leave_conversation_view();
        let channel_changed = self.selected_channel.as_deref() != Some(channel_id);
        if !conversation_was_open && !channel_changed {
            return vec![];
        }
        let mut cmds = vec![];
        if channel_changed {
            self.shown = None;
            if let Some(old) = self.selected_channel.replace(channel_id.to_owned()) {
                cmds.push(Command::LeaveChannel { channel_id: old });
            }
            cmds.push(Command::JoinChannel {
                channel_id: channel_id.to_owned(),
            });
        }
        // Fetching the newest page advances the read cursor when the window is visible.
        if self.hidden_in_tray {
            self.refresh_history_on_restore = true;
        } else {
            self.channel_unread.remove(channel_id);
            cmds.push(Command::LoadHistory {
                channel_id: channel_id.to_owned(),
                cursor: None,
            });
        }
        cmds
    }

    /// Move the channel selection by `delta` within the current server (Alt+Up/Down).
    pub fn step_channel(&mut self, delta: isize) -> Vec<Command> {
        let Some(sid) = self.selected_server.clone() else {
            return vec![];
        };
        let ids: Vec<String> = self
            .text_channels(&sid)
            .iter()
            .map(|c| c.id.clone())
            .collect();
        if ids.is_empty() {
            return vec![];
        }
        let cur = self
            .selected_channel
            .as_ref()
            .and_then(|c| ids.iter().position(|i| i == c))
            .unwrap_or(0) as isize;
        let next = (cur + delta).rem_euclid(ids.len() as isize) as usize;
        self.select_channel(&ids[next].clone())
    }

    pub fn load_older(&mut self) -> Vec<Command> {
        if self.inbox.selected.is_some() {
            return self.load_older_conversation();
        }
        let Some(ch) = self.selected_channel.clone() else {
            return vec![];
        };
        if self.hidden_in_tray || !self.channel_is_accessible(&ch) {
            return vec![];
        }
        let log = self.logs.entry(ch.clone()).or_default();
        if log.loading_older || !log.has_more {
            return vec![];
        }
        let Some(cursor) = log.older_cursor.clone() else {
            return vec![];
        };
        log.loading_older = true;
        vec![Command::LoadHistory {
            channel_id: ch,
            cursor: Some(cursor),
        }]
    }

    /// Composer submit: optimistic local row + Send command with a fresh ackId.
    pub fn submit(&mut self, text: &str, now_ms: f64) -> Vec<Command> {
        if let Some(cmds) = self.submit_messaging(text, now_ms) {
            return cmds;
        }
        // `/ara <query>` — native message search (workstream G7) on the selected server.
        if let Some(rest) = text.strip_prefix("/ara ") {
            let Some(sid) = self.selected_server.clone() else {
                self.inbox.notice =
                    Some(crate::i18n::t(crate::i18n::Msg::ChooseServerFirst).into());
                return vec![];
            };
            return self.start_search(&sid, rest);
        }
        // `/izle <kelime>` — watch words for the selected server (workstream G7).
        // Replaces the watch-word set with the given word(s), space-separated.
        if let Some(rest) = text.strip_prefix("/izle ") {
            let Some(sid) = self.selected_server.clone() else {
                self.inbox.notice =
                    Some(crate::i18n::t(crate::i18n::Msg::ChooseServerFirst).into());
                return vec![];
            };
            let words: Vec<String> = rest.split_whitespace().map(|w| w.to_string()).collect();
            if words.is_empty() {
                self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::WatchUsage).into());
                return vec![];
            }
            return self.put_watch_words(&sid, words).0;
        }
        // `/sessiz` — toggle channel mute on the selected channel (workstream G7).
        if text.trim() == "/sessiz" {
            if self.selected_server.is_none() {
                self.inbox.notice =
                    Some(crate::i18n::t(crate::i18n::Msg::ChooseServerFirst).into());
                return vec![];
            };
            let Some(cid) = self.selected_channel.clone() else {
                self.inbox.notice =
                    Some(crate::i18n::t(crate::i18n::Msg::ChooseChannelFirst).into());
                return vec![];
            };
            let current = self
                .notifications
                .as_ref()
                .and_then(|n| n.prefs.as_ref())
                .and_then(|p| {
                    p.channels
                        .iter()
                        .find(|c| c.channel_id == cid)
                        .map(|c| c.level.as_str())
                })
                .unwrap_or("default");
            let level = if current == "mute" { "default" } else { "mute" };
            return self.put_channel_pref(&cid, level, None);
        }
        let content = text.trim();
        let (Some(sid), Some(cid)) = (self.selected_server.clone(), self.selected_channel.clone())
        else {
            return vec![];
        };
        if content.is_empty() {
            return vec![];
        }
        if self.forum_channel().is_some() {
            self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::ForumChoosePost).into());
            return vec![];
        }
        let ack_id = bridge_net::random_id("gpui");
        let author = self
            .me
            .as_ref()
            .map(|u| u.display_name.clone())
            .unwrap_or_default();
        let quote = self.answering().cloned();
        if quote.is_some() {
            self.inbox.answering = None;
        }
        let reply_to = quote.as_ref().map(|q| q.id.clone());
        let log = self.logs.entry(cid.clone()).or_default();
        if quote.is_some() {
            let meta = RowMeta {
                quote,
                ..RowMeta::default()
            };
            log.meta.insert(format!("local:{ack_id}"), meta);
        }
        log.rows.push(Row {
            id: format!("local:{ack_id}"),
            author,
            content: content.to_string(),
            created_at: now_ms,
            delivery: Delivery::Sending {
                ack_id: ack_id.clone(),
            },
        });
        vec![Command::Send {
            server_id: sid,
            channel_id: cid,
            content: content.to_string(),
            ack_id,
            reply_to,
        }]
    }

    /// Retry a failed row with the SAME ackId (server-side idempotency). A failed FILE row
    /// resumes its chunk session (`UploadAndSend` with `resume: true`) — it must never fall
    /// through to the text path, which would send the "📎 name" placeholder as a message.
    pub fn retry(&mut self, ack_id: &str) -> Vec<Command> {
        if let Some(up) = self.pending_uploads.get(ack_id).cloned() {
            // Channel access is set aside until the server confirms it again: the reason to give
            // is the missing connection, not a missing right.
            if matches!(
                self.conn,
                Some(ConnState::Reconnecting | ConnState::Offline)
            ) {
                self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::ConnOffline).into());
                return vec![];
            }
            // Revalidate at retry time (permissions/account may have changed since the
            // session was queued or recovered): a resume is a new send in effect.
            if self.me.is_none() || !self.channel_is_accessible(&up.channel_id) {
                self.inbox.notice = Some(crate::i18n::tf(
                    crate::i18n::Msg::UploadNoAccess,
                    &[("file", &up.file_name)],
                ));
                return vec![];
            }
            for log in self.logs.values_mut() {
                if let Some(r) = log.rows.iter_mut().find(
                    |r| matches!(&r.delivery, Delivery::Failed { ack_id: a, .. } if a == ack_id),
                ) {
                    r.delivery = Delivery::Sending {
                        ack_id: ack_id.to_string(),
                    };
                    return vec![Command::Messaging(messaging::Cmd::UploadAndSend {
                        server_id: up.server_id,
                        channel_id: up.channel_id,
                        file_name: up.file_name,
                        mime: up.mime,
                        source: up.source,
                        caption: String::new(),
                        ack_id: ack_id.to_string(),
                        upload_id: up.upload_id,
                        resume: true,
                        expected_sha256: (!up.expected_sha256.is_empty())
                            .then(|| up.expected_sha256.clone()),
                    })];
                }
            }
            return vec![];
        }
        let Some(sid) = self.selected_server.clone() else {
            return vec![];
        };
        for (cid, log) in self.logs.iter_mut() {
            if let Some(r) = log
                .rows
                .iter_mut()
                .find(|r| matches!(&r.delivery, Delivery::Failed { ack_id: a, .. } if a == ack_id))
            {
                r.delivery = Delivery::Sending {
                    ack_id: ack_id.to_string(),
                };
                return vec![Command::Send {
                    server_id: sid,
                    channel_id: cid.clone(),
                    content: r.content.clone(),
                    ack_id: ack_id.to_string(),
                    reply_to: (log.meta.get(&r.id))
                        .and_then(|m| m.quote.as_ref())
                        .map(|q| q.id.clone()),
                }];
            }
        }
        vec![]
    }

    pub fn toggle_panel(&mut self, panel: Panel) {
        self.confirm_destructive_cancel();
        self.shown = None;
        if self.active_panel == Some(panel) {
            self.active_panel = None;
        } else if !self.panel_on(panel) {
            self.part_is_off(panel);
        } else {
            self.active_panel = Some(panel);
        }
    }

    /// Open this panel, or none.
    pub fn show_panel(&mut self, panel: Panel) {
        self.active_panel = (panel != Panel::None).then_some(panel);
    }

    /// Messages that have not got through yet, and are still tried.
    /// How many messages wait for the connection to go out, as the control center shows them (D29-06-09).
    pub fn waiting_to_send(&self) -> usize {
        let logs = self.logs.values().chain(self.inbox.logs.values());
        let rows = logs.flat_map(|log| &log.rows);
        rows.filter(|r| matches!(r.delivery, Delivery::Sending { .. }))
            .count()
    }

    pub(crate) fn is_panel_open(&self, panel: Panel) -> bool {
        self.active_panel == Some(panel)
    }

    fn invalidate_moderation_scope(&mut self) {
        self.confirm_destructive_cancel();
        self.moderation = None;
        if matches!(
            self.active_panel,
            Some(Panel::Moderation | Panel::Roles | Panel::AutoMod)
        ) {
            self.active_panel = None;
        }
    }

    /// Request confirmation; this never sends a moderation command.
    pub(crate) fn confirm_destructive(
        &mut self,
        action: &str,
        server_id: &str,
        target: &str,
        details: &str,
    ) {
        self.confirm_destructive_cancel();
        let (Some(me), Some(panel)) = (self.me.as_ref(), self.active_panel) else {
            return;
        };
        if !self.moderation_target_valid(action, server_id, target, details, panel) {
            return;
        }
        self.confirm_action = Some(PendingModeration {
            action: action.to_string(),
            account_id: me.id.clone(),
            server_id: server_id.to_string(),
            target: target.to_string(),
            details: details.to_string(),
            panel,
        });
    }

    fn moderation_target_valid(
        &self,
        action: &str,
        server_id: &str,
        target: &str,
        details: &str,
        panel: Panel,
    ) -> bool {
        if self.conn != Some(ConnState::Online)
            || self.me.is_none()
            || self.active_panel != Some(panel)
            || server_id.is_empty()
            || self.selected_server.as_deref() != Some(server_id)
            || !self.servers.iter().any(|server| server.id == server_id)
            || target.is_empty()
            || target.chars().any(char::is_whitespace)
        {
            return false;
        }
        match action {
            "timeout" => panel == Panel::Moderation && details == "300000",
            "kick" | "ban" => panel == Panel::Moderation && !details.trim().is_empty(),
            "unban" => panel == Panel::Moderation,
            "assign_role" | "remove_role" => {
                panel == Panel::Roles
                    && self.moderation.as_ref().is_some_and(|m| {
                        m.roles
                            .iter()
                            .any(|r| r.id == details && r.server_id == server_id)
                    })
            }
            "delete_role" => {
                panel == Panel::Roles
                    && self.moderation.as_ref().is_some_and(|m| {
                        m.roles
                            .iter()
                            .any(|r| r.id == target && r.server_id == server_id)
                    })
            }
            "delete_automod" => {
                panel == Panel::AutoMod
                    && self.moderation.as_ref().is_some_and(|m| {
                        m.automod_rules
                            .iter()
                            .any(|r| r.id == target && r.server_id == server_id)
                    })
            }
            "delete_reaction_role" => {
                panel == Panel::Roles
                    && self
                        .social
                        .reaction_roles
                        .of(server_id)
                        .any(|rule| rule.id == target)
            }
            "resolve_report" | "dismiss_report" => {
                panel == Panel::Moderation
                    && self.moderation.as_ref().is_some_and(|m| {
                        !m.reports_loading
                            && m.reports
                                .iter()
                                .any(|r| r.id == target && r.server_id == server_id)
                    })
            }
            _ => false,
        }
    }

    pub(crate) fn confirm_destructive_execute(&mut self) -> Vec<Command> {
        let Some(pending) = self.confirm_action.take() else {
            return vec![];
        };
        if !self
            .me
            .as_ref()
            .is_some_and(|me| me.id == pending.account_id)
            || !self.moderation_target_valid(
                &pending.action,
                &pending.server_id,
                &pending.target,
                &pending.details,
                pending.panel,
            )
        {
            return vec![];
        }
        let PendingModeration {
            action,
            server_id,
            target,
            details,
            ..
        } = pending;
        match action.as_str() {
            "ban" => self.ban_member(&server_id, &target, &details),
            "kick" => self.kick_member(&server_id, &target, &details),
            "timeout" => self.timeout_member(&server_id, &target, 300_000),
            "unban" => self.unban_member(&server_id, &target),
            "assign_role" => self.assign_role(&server_id, &target, &details),
            "remove_role" => self.remove_role(&server_id, &target, &details),
            "delete_role" => self.delete_role(&server_id, &target),
            "delete_automod" => self.delete_automod_rule(&server_id, &target),
            "delete_reaction_role" => self.delete_reaction_role(&target),
            "resolve_report" => self.resolve_report(&server_id, &target, "resolved"),
            "dismiss_report" => self.resolve_report(&server_id, &target, "dismissed"),
            _ => vec![],
        }
    }

    pub(crate) fn confirm_destructive_cancel(&mut self) {
        self.confirm_action = None;
    }
}

#[cfg(test)]
mod moderation_confirmation_tests {
    use super::*;

    fn pending() -> PendingModeration {
        PendingModeration {
            action: "timeout".into(),
            account_id: "user-a".into(),
            server_id: "server-a".into(),
            target: "user-b".into(),
            details: "300000".into(),
            panel: Panel::Moderation,
        }
    }

    #[test]
    fn unconfirmed_and_unauthenticated_requests_emit_nothing() {
        let mut state = AppState::default();
        state.confirm_destructive("ban", "server-a", "user-b", "spam");
        assert!(state.confirm_action.is_none());
        state.confirm_action = Some(pending());
        assert!(state.confirm_destructive_execute().is_empty());
        assert!(state.confirm_action.is_none());
        assert!(state.confirm_destructive_execute().is_empty());
    }

    /// A moderator who may: a ban is asked about first, sent only once on a yes, and nothing on a no (D29-09-09).
    fn moderator() -> AppState {
        let mut state = AppState {
            conn: Some(ConnState::Online),
            active_panel: Some(Panel::Moderation),
            selected_server: Some("server-a".into()),
            ..AppState::default()
        };
        state.me = Some(
            serde_json::from_value(serde_json::json!({"_id": "user-a", "username": "ben"}))
                .unwrap(),
        );
        state.servers = vec![
            serde_json::from_value(serde_json::json!({"_id": "server-a", "name": "a"})).unwrap(),
        ];
        state
    }

    #[test]
    fn a_ban_is_asked_about_first_and_sent_once_on_a_yes_and_not_at_all_on_a_no() {
        let mut state = moderator();
        state.confirm_destructive("ban", "server-a", "user-b", "spam");
        let asked = state.confirm_action.as_ref().expect("asked first");
        assert_eq!(
            (asked.action.as_str(), asked.target.as_str()),
            ("ban", "user-b")
        );
        let sent = state.confirm_destructive_execute();
        assert!(
            matches!(
                sent.as_slice(),
                [Command::Moderation(moderation::Cmd::BanMember { server_id, user_id, reason, .. })]
                    if server_id == "server-a" && user_id == "user-b" && reason == "spam"
            ),
            "{sent:?}"
        );
        assert!(
            state.confirm_destructive_execute().is_empty(),
            "never twice"
        );
        state.confirm_destructive("ban", "server-a", "user-b", "spam");
        state.confirm_destructive_cancel();
        assert!(
            state.confirm_destructive_execute().is_empty(),
            "a no sends nothing"
        );
        // A ban needs a reason, and a server the moderator is looking at.
        state.confirm_destructive("ban", "server-a", "user-b", " ");
        assert!(state.confirm_action.is_none());
        state.confirm_destructive("ban", "server-b", "user-b", "spam");
        assert!(state.confirm_action.is_none());
    }

    #[test]
    fn changing_panel_or_disconnect_cancels_confirmation() {
        let mut state = AppState {
            confirm_action: Some(pending()),
            ..AppState::default()
        };
        state.toggle_panel(Panel::Roles);
        assert!(state.confirm_action.is_none());
        state.confirm_action = Some(pending());
        state.moderation = Some(moderation::Moderation::default());
        state.apply(NetEvent::Connection(ConnState::Offline));
        assert!(state.confirm_action.is_none());
        assert!(state.moderation.is_none());
    }
}

#[cfg(test)]
mod device_tests {
    use super::*;

    fn device(id: &str, name: &str) -> DeviceChoice {
        DeviceChoice {
            id: id.into(),
            name: name.into(),
            is_default: false,
        }
    }

    fn devices(inputs: &[(&str, &str)], outputs: &[(&str, &str)]) -> AudioDevices {
        AudioDevices {
            inputs: inputs.iter().map(|(i, n)| device(i, n)).collect(),
            outputs: outputs.iter().map(|(i, n)| device(i, n)).collect(),
            ..AudioDevices::default()
        }
    }

    #[test]
    fn during_a_call_the_devices_are_read_every_ten_seconds_from_when_it_began() {
        let mut s = AppState::default();
        assert!(s.devices_due(50_000).is_empty(), "no call, nothing read");
        let joined = |s: &mut AppState| {
            s.voice_attempt += 1;
            s.voice = Some(VoiceUi {
                channel_id: "v1".into(),
                phase: VoicePhase::Connected,
                sent_frames: 0,
                peers: 0,
                received_rtp: 0,
                lost_rtp: 0,
            });
        };
        joined(&mut s);
        assert!(s.devices_due(60_000).is_empty(), "just opened");
        assert!(s.devices_due(69_999).is_empty());
        assert_eq!(s.devices_due(70_000), [Command::ListAudioDevices]);
        assert!(s.devices_due(75_000).is_empty());
        assert_eq!(s.devices_due(80_000), [Command::ListAudioDevices]);
        // Another call counts from its own beginning.
        joined(&mut s);
        assert!(s.devices_due(81_000).is_empty());
        assert_eq!(s.devices_due(91_000), [Command::ListAudioDevices]);
    }

    #[test]
    fn a_device_plugged_in_or_out_is_said_and_the_chosen_one_gone_first() {
        let prefs = VoicePrefs {
            input_device: Some("usb".into()),
            ..VoicePrefs::default()
        };
        let before = devices(
            &[("mic", "Built-in"), ("usb", "Headset")],
            &[("spk", "Speakers")],
        );
        assert_eq!(device_change(&before, &before, &prefs), None);
        let came = devices(
            &[("mic", "Built-in"), ("usb", "Headset"), ("bt", "Earbuds")],
            &[("spk", "Speakers")],
        );
        assert!(
            device_change(&before, &came, &prefs)
                .unwrap()
                .contains("Earbuds")
        );
        // The chosen one went away, and another came at the same time: the one the call lost is said.
        let swapped = devices(
            &[("mic", "Built-in"), ("bt", "Earbuds")],
            &[("spk", "Speakers")],
        );
        assert!(
            device_change(&before, &swapped, &prefs)
                .unwrap()
                .contains("Headset")
        );
        // One that was not chosen going away changes nothing of the call.
        let fewer = devices(&[("usb", "Headset")], &[("spk", "Speakers")]);
        assert_eq!(device_change(&before, &fewer, &prefs), None);
    }

    #[test]
    fn camera_mic_and_screen_never_enable_without_explicit_action() {
        let mut state = AppState::default();
        assert!(state.voice.is_none());
        assert!(!state.capture_status.camera);
        assert!(!state.capture_status.screen);
        assert!(state.capture_status.running.is_empty());

        let me: User = serde_json::from_value(serde_json::json!({
            "_id": "u1",
            "username": "ada",
            "displayName": "Ada"
        }))
        .unwrap();
        let cmds = state.apply(NetEvent::LoggedIn { user: me });
        assert!(state.voice.is_none());
        assert!(!state.capture_status.camera);
        assert!(!state.capture_status.screen);
        assert!(
            !cmds
                .iter()
                .any(|c| matches!(c, Command::JoinVoice { .. } | Command::Capture { .. })),
            "login must never auto-enable microphone, camera, or screen capture"
        );
    }
}
