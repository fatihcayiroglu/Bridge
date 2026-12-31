//! AccessKit semantics for the client window (uses the GPUI `accesskit` patch from
//! prototypes/gpui-spikes/vendor/gpui; owner: workstream G4). Tree, built from app state after each paint:
//!
//! Window "Bridge — #kanal"     (language = the UI locale's BCP 47 tag)
//! ├─ List "Sunucular"      → ListItem per server (selected state, Click = select)
//! ├─ List "Kanallar"       → ListItem per text channel (selected, Click = select); Focus
//! ├─ List "Sesli Kanallar" → ListItem per voice channel (active state, Click = join voice)
//! ├─ List "Mesajlar"       → ListItem per message row (newest MAX_ROWS loaded rows; RTL rows carry
//! │                          text direction right-to-left)
//! ├─ MultilineTextInput "Mesaj" (value, TextRun per line, selection, text direction; SetValue /
//! │                          ReplaceSelectedText)
//! ├─ (voice session active) Status "Ses" (live polite, media counters only) + Button "ayrıl" + switches
//! ├─ Status (live polite)  connection state + errors
//! └─ Status (live polite)  ANNOUNCE: "New message from {author}: {content}" for the newest delivered row of the
//!                          open channel that someone else wrote
//!
//! Announcements: both AccessKit adapters announce a live node only when its *name* changes (Windows raises
//! UIA_LiveRegionChangedEventId, `accesskit_windows` adapter.rs; Linux emits `object:announcement`,
//! `accesskit_atspi_common` node.rs). The message list's name never changes, so the list itself is not live.
//! New messages are announced through ANNOUNCE instead. It is cleared when the channel changes, and history
//! loads and own messages are never announced.
//!
//! Virtualisation: only the rows GPUI laid out (plus overdraw) have bounds. Rows outside the viewport are
//! exposed without bounds, capped to the newest MAX_ROWS, and the list reports the total via `size_of_set`.
//! Assistive technology can scroll an exposed row into the virtual list viewport.
//!
//! Strings: every label comes from the message catalogue (`i18n`, locales as the web client).

// The catalogue lives in src/i18n/ (owned by G4) and is declared in lib.rs (R1, applied by G2).
use crate::i18n;

use std::borrow::Cow;
use std::cell::RefCell;

use gpui::accessibility::accesskit::{
    Action, ActionData, ActionRequest, Affine, Live, Node, NodeId, Rect, Role, TextDirection,
    TextPosition, TextSelection, Toggled, TreeId, TreeInfo, TreeUpdate,
};
use gpui::{App, Bounds, Focusable, IntoElement, Pixels, Styled, Window, canvas};
use unicode_segmentation::UnicodeSegmentation;

use crate::chess_ui;
use crate::search::Hit;
use crate::state::{AppState, ChannelLog, Delivery, Row, SignIn};
use crate::ui::{BoundsMap, ClientView};
use crate::{calls, control_ui, forms, notes, world_ui};
use i18n::{Locale, Msg};

pub use crate::chess_ui::Control as ChessControl;

pub const ROOT: NodeId = NodeId(1);
pub const SERVERS: NodeId = NodeId(2);
pub const CHANNELS: NodeId = NodeId(3);
pub const MESSAGES: NodeId = NodeId(4);
pub const COMPOSER: NodeId = NodeId(5);
pub const STATUS: NodeId = NodeId(6);
pub const VOICE_CHANNELS: NodeId = NodeId(7);
pub const VOICE_STATUS: NodeId = NodeId(8);
pub const VOICE_LEAVE: NodeId = NodeId(9);
pub const VOICE_MUTE: NodeId = NodeId(10);
pub const VOICE_DEAFEN: NodeId = NodeId(11);
pub const VOICE_PTT: NodeId = NodeId(12);
pub const ANNOUNCE: NodeId = NodeId(15);
pub const CHESS_STATUS: NodeId = NodeId(16);
pub const CHESS_BOARD: NodeId = NodeId(17);
pub const DRAW_ACTIVITY_STATUS: NodeId = NodeId(18);
pub const DRAW_ACTIVITY_BOARD: NodeId = NodeId(19);
pub const CALL_STATUS: NodeId = NodeId(9_000_290);
/// The voice message being recorded.
pub const NOTE_STATUS: NodeId = NodeId(9_000_291);
/// What the last sound of the client was about (crate::cues), for a screen reader.
pub const CUE_STATUS: NodeId = NodeId(9_000_293);
/// Controller Pass: what is going on, and the pad that captures keyboard and mouse.
pub const CONTROL_STATUS: NodeId = NodeId(9_000_000);
pub const CONTROL_PAD: NodeId = NodeId(9_000_001);
const CONTROL_PASS_BASE: u64 = 9_000_010;
/// The 3D world: where this person is, and the picture that takes the walking keys.
pub const WORLD_STATUS: NodeId = NodeId(9_000_100);
pub const WORLD_WALK: NodeId = NodeId(9_000_101);
pub const WORLD_RESULTS: NodeId = NodeId(9_000_102);
/// Only its place on the screen; the buttons beside it lead to the same places.
pub(crate) const WORLD_MAP: u64 = 9_000_103;
const WORLD_BASE: u64 = 9_000_110;
pub const WATCH_PANEL_STATUS: NodeId = NodeId(20);
pub const THREAD_LIST: NodeId = NodeId(21);
pub const SEARCH_PANEL: NodeId = NodeId(22);
pub const PALETTE: NodeId = NodeId(9_000_292);
/// The share picker, while it is open.
pub const SHARE_DIALOG: NodeId = NodeId(9_000_294);
pub const MODERATION_CANCEL: NodeId = NodeId(23);
pub const MODERATION_CONFIRM: NodeId = NodeId(24);

pub fn moderation_confirm_id(confirm: bool) -> NodeId {
    if confirm {
        MODERATION_CONFIRM
    } else {
        MODERATION_CANCEL
    }
}
const THREAD_MESSAGE_BASE: u64 = 8_000_000;
const SERVER_BASE: u64 = 1_000_000;
const CHANNEL_BASE: u64 = 2_000_000;
const MESSAGE_BASE: u64 = 3_000_000;
const RUN_BASE: u64 = 4_000_000;
const VOICE_CHANNEL_BASE: u64 = 5_000_000;
const CHESS_CONTROL_BASE: u64 = 6_000_000;
const CHESS_SQUARE_BASE: u64 = CHESS_CONTROL_BASE + 10;
const CHESS_ROW_BASE: u64 = CHESS_SQUARE_BASE + 64;
pub const MAX_ROWS: usize = 200;

pub fn server_id(i: usize) -> u64 {
    SERVER_BASE + i as u64
}
pub fn channel_id(i: usize) -> u64 {
    CHANNEL_BASE + i as u64
}
pub fn message_id(i: usize) -> u64 {
    MESSAGE_BASE + i as u64
}
pub fn voice_channel_id(i: usize) -> u64 {
    VOICE_CHANNEL_BASE + i as u64
}
pub fn thread_message_id(i: usize) -> u64 {
    THREAD_MESSAGE_BASE + i as u64
}
pub fn search_hit_id(i: usize) -> u64 {
    THREAD_MESSAGE_BASE + 1_000 + i as u64
}

pub fn chess_control_id(control: ChessControl) -> NodeId {
    NodeId(CHESS_CONTROL_BASE + control as u64)
}

pub fn control_pass_id(slot: usize) -> NodeId {
    NodeId(CONTROL_PASS_BASE + slot as u64)
}

pub fn world_id(slot: usize) -> NodeId {
    NodeId(WORLD_BASE + slot as u64)
}

pub fn chess_square_id(index: usize) -> NodeId {
    NodeId(CHESS_SQUARE_BASE + index as u64)
}

/// Words a panel only says, a heading or a line, which are told to assistive technology too.
const SAID_BASE: u64 = 7_000_000_000;

thread_local! {
    /// The words of the frame being drawn, headings marked, in the order they are drawn.
    static SAID: RefCell<Vec<(bool, String)>> = const { RefCell::new(Vec::new()) };
    /// Where each of them was painted.
    static SAID_AT: RefCell<std::collections::HashMap<u64, Bounds<Pixels>>> = Default::default();
}

/// `text` is said where it is drawn: put this in the element that shows it, which is `relative`.
pub(crate) fn said(heading: bool, text: &str) -> impl IntoElement + use<> {
    let id = SAID.with_borrow_mut(|all| {
        all.push((heading, text.to_string()));
        SAID_BASE + all.len() as u64 - 1
    });
    canvas(
        move |b, _, _| {
            SAID_AT.with_borrow_mut(|at| at.insert(id, b));
        },
        |_, _, _, _| {},
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full()
}

/// A new frame: nothing is said until it is drawn.
pub(crate) fn begin_said() {
    SAID.with_borrow_mut(Vec::clear);
    SAID_AT.with_borrow_mut(std::collections::HashMap::clear);
}

/// Whether `inner` is drawn within `outer`.
fn inside(inner: &Rect, outer: &Rect) -> bool {
    inner.x0 >= outer.x0 - 0.5
        && inner.x1 <= outer.x1 + 0.5
        && inner.y0 >= outer.y0 - 0.5
        && inner.y1 <= outer.y1 + 0.5
}

/// The words drawn in this frame that no button or message already holds, which would say them twice.
fn said_nodes(held: &[Rect]) -> Vec<(NodeId, Node)> {
    let within = inside;
    let at = SAID_AT.with_borrow(Clone::clone);
    SAID.with_borrow(|all| {
        let mut seen = std::collections::HashSet::new();
        all.iter()
            .enumerate()
            .filter_map(|(i, (heading, text))| {
                let id = SAID_BASE + i as u64;
                let place = rect(at.get(&id)?);
                let shown = !text.trim().is_empty() && place.x1 > place.x0;
                let new = seen.insert((text.clone(), place.x0 as i64, place.y0 as i64));
                if !shown || !new || held.iter().any(|h| within(&place, h)) {
                    return None;
                }
                let mut node = Node::new(if *heading { Role::Heading } else { Role::Label });
                node.set_label(text.clone());
                node.set_bounds(place);
                Some((NodeId(id), node))
            })
            .collect()
    })
}

thread_local! {
    /// What is not wholly on the screen, and the part of the window that shows it.
    static CUT: std::cell::RefCell<std::collections::HashMap<u64, Bounds<Pixels>>> = Default::default();
    /// The parts that scroll, by their name, and whether they are in this picture.
    static SCROLLERS: std::cell::RefCell<std::collections::HashMap<&'static str, (gpui::ScrollHandle, bool)>> =
        Default::default();
}

/// How a part scrolls that goes with the keyboard.
pub(crate) fn scroller(id: &'static str) -> gpui::ScrollHandle {
    SCROLLERS.with_borrow_mut(|all| {
        let one = all.entry(id).or_default();
        one.1 = true;
        one.0.clone()
    })
}

/// Brings what has the keyboard now onto the screen. Whether something moved.
pub(crate) fn reveal(node: NodeId, map: &BoundsMap) -> bool {
    let cut = CUT.with_borrow(|all| all.get(&node.0).copied());
    let at = map.borrow().get(&node.0).copied();
    let (Some(seen), Some(at)) = (cut, at) else {
        return false;
    };
    // A long text goes with its caret instead.
    if at.size.height > seen.size.height {
        return false;
    }
    SCROLLERS.with_borrow(|all| {
        let around = all.values().filter(|(_, shown)| *shown).map(|(one, _)| one);
        let mut around = around.filter(|one| one.bounds().intersect(&seen) == seen);
        around.next().is_some_and(|one| {
            let by = way_to(at.top(), at.size.height, seen);
            scroll_by(one, by)
        })
    })
}

pub(crate) fn scroll_by(one: &gpui::ScrollHandle, by: Pixels) -> bool {
    let mut offset = one.offset();
    offset.y += by;
    one.set_offset(offset);
    by != gpui::px(0.)
}

/// The next picture says anew what scrolls in it.
pub(crate) fn end_scrollers() {
    SCROLLERS.with_borrow_mut(|all| all.values_mut().for_each(|one| one.1 = false));
}

/// How far a part has to move for a line to be on it.
pub(crate) fn way_to(line: Pixels, height: Pixels, seen: Bounds<Pixels>) -> Pixels {
    let room = gpui::px(8.);
    if line < seen.top() + room {
        seen.top() + room - line
    } else if line + height + room > seen.bottom() {
        seen.bottom() - room - height - line
    } else {
        gpui::px(0.)
    }
}

/// Overlay that records its parent's bounds for node `id` (parent must be `.relative()`).
pub fn track(id: u64, map: &BoundsMap) -> impl IntoElement {
    let map = map.clone();
    canvas(
        move |b, window, _| {
            map.borrow_mut().insert(id, b);
            let seen = window.content_mask().bounds;
            let cut = b.top() < seen.top() || b.bottom() > seen.bottom();
            CUT.with_borrow_mut(|all| match cut {
                true => all.insert(id, seen),
                false => all.remove(&id),
            });
        },
        |_, _, _, _| {},
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full()
}

pub(crate) fn rect(b: &Bounds<Pixels>) -> Rect {
    Rect {
        x0: f32::from(b.left()) as f64,
        y0: f32::from(b.top()) as f64,
        x1: f32::from(b.right()) as f64,
        y1: f32::from(b.bottom()) as f64,
    }
}

pub enum Intent {
    Form(forms::Intent),
    Press(crate::press::Intent),
    /// The keyboard goes to this message, of the thread when true.
    FocusRow(bool, usize),
    FocusControl(usize),
    ActivateControl(usize),
    FocusControlPad,
    FocusWorld(usize),
    ActivateWorld(usize),
    FocusWorldWalk,
    FocusComposer,
    FocusChannels,
    FocusMessages,
    FocusThread,
    ScrollToThreadMessage(usize),
    ScrollToMessage(usize),
    SelectChannel(String),
    SelectServer(String),
    JoinVoice(String),
    LeaveVoice,
    ToggleMute,
    ToggleDeafen,
    TogglePushToTalk,
    SetComposerText(String),
    InsertComposerText(String),
    FocusChessSquare(usize),
    FocusChessControl(ChessControl),
    ActivateChessSquare(usize),
    ActivateChessControl(ChessControl),
    FocusDrawActivity,
    FocusModerationConfirm(bool),
    ActivateModerationConfirm(bool),
    None,
}

/// Map an assistive-technology action onto a UI intent.
pub fn interpret(req: &ActionRequest, v: &ClientView) -> Intent {
    let n = req.target_node.0;
    let value = || match &req.data {
        Some(ActionData::Value(s)) => Some(s.to_string()),
        _ => None,
    };
    if let Some(intent) = forms::interpret(&v.state, req.target_node, req.action, value()) {
        return Intent::Form(intent);
    }
    if v.state.sign_in != SignIn::SignedIn {
        // Only buttons are on screen beside the form.
        let press = v.interpret_press(req.target_node, req.action);
        return press.map_or(Intent::None, Intent::Press);
    }
    if let Some(intent) = v.interpret_press(req.target_node, req.action) {
        return Intent::Press(intent);
    }
    match req.action {
        action @ (Action::Click | Action::Focus)
            if v.state.confirm_action.is_some()
                && matches!(req.target_node, MODERATION_CANCEL | MODERATION_CONFIRM) =>
        {
            let confirm = req.target_node == MODERATION_CONFIRM;
            if action == Action::Focus {
                Intent::FocusModerationConfirm(confirm)
            } else {
                Intent::ActivateModerationConfirm(confirm)
            }
        }
        Action::Focus if req.target_node == COMPOSER => Intent::FocusComposer,
        Action::Focus if req.target_node == CHANNELS => Intent::FocusChannels,
        Action::Focus if req.target_node == MESSAGES => Intent::FocusMessages,
        Action::Focus if req.target_node == THREAD_LIST => Intent::FocusThread,
        Action::Focus
            if n.checked_sub(THREAD_MESSAGE_BASE)
                .is_some_and(|at| (at as usize) < v.rows(true).len()) =>
        {
            Intent::FocusRow(true, (n - THREAD_MESSAGE_BASE) as usize)
        }
        Action::Focus
            if n.checked_sub(MESSAGE_BASE)
                .is_some_and(|at| (at as usize) < v.rows(false).len()) =>
        {
            Intent::FocusRow(false, (n - MESSAGE_BASE) as usize)
        }
        Action::ScrollIntoView if n >= THREAD_MESSAGE_BASE => {
            let index = (n - THREAD_MESSAGE_BASE) as usize;
            let row_count = v
                .state
                .inbox
                .thread
                .as_ref()
                .map(|p| p.log.rows.len())
                .unwrap_or(0);
            if (row_count.saturating_sub(MAX_ROWS)..row_count).contains(&index) {
                Intent::ScrollToThreadMessage(index)
            } else {
                Intent::None
            }
        }
        Action::ScrollIntoView if (MESSAGE_BASE..RUN_BASE).contains(&n) => {
            let index = (n - MESSAGE_BASE) as usize;
            let row_count = v.list_state.item_count();
            if (row_count.saturating_sub(MAX_ROWS)..row_count).contains(&index) {
                Intent::ScrollToMessage(index)
            } else {
                Intent::None
            }
        }
        Action::Click if req.target_node == VOICE_LEAVE => Intent::LeaveVoice,
        Action::Click if req.target_node == VOICE_MUTE => Intent::ToggleMute,
        Action::Click if req.target_node == VOICE_DEAFEN => Intent::ToggleDeafen,
        Action::Click if req.target_node == VOICE_PTT => Intent::TogglePushToTalk,
        Action::Focus
            if req.target_node == CHESS_BOARD
                && v.state
                    .chess
                    .as_ref()
                    .is_some_and(|chess| chess.game.is_some()) =>
        {
            Intent::FocusChessSquare(v.chess_cursor)
        }
        action @ (Action::Click | Action::Focus)
            if (CHESS_CONTROL_BASE..CHESS_SQUARE_BASE).contains(&n) =>
        {
            let control = ChessControl::ALL[(n - CHESS_CONTROL_BASE) as usize];
            if !control.visible(&v.state) {
                Intent::None
            } else if action == Action::Focus {
                Intent::FocusChessControl(control)
            } else {
                Intent::ActivateChessControl(control)
            }
        }
        Action::Focus | Action::Click
            if req.target_node == CONTROL_PAD && v.state.control.controlling().is_some() =>
        {
            Intent::FocusControlPad
        }
        action @ (Action::Click | Action::Focus)
            if (CONTROL_PASS_BASE..CONTROL_PASS_BASE + control_ui::SLOTS as u64).contains(&n) =>
        {
            let slot = (n - CONTROL_PASS_BASE) as usize;
            let offered = control_ui::items(i18n::locale(), &v.state);
            if !offered.iter().any(|i| i.slot == slot) {
                Intent::None
            } else if action == Action::Focus {
                Intent::FocusControl(slot)
            } else {
                Intent::ActivateControl(slot)
            }
        }
        Action::Focus | Action::Click
            if req.target_node == WORLD_WALK && v.state.world.is_some() =>
        {
            Intent::FocusWorldWalk
        }
        action @ (Action::Click | Action::Focus)
            if (WORLD_BASE..WORLD_BASE + world_ui::SLOTS as u64).contains(&n) =>
        {
            let slot = (n - WORLD_BASE) as usize;
            let offered = world_ui::items(i18n::locale(), &v.state);
            if !offered.iter().any(|i| i.slot == slot) {
                Intent::None
            } else if action == Action::Focus {
                Intent::FocusWorld(slot)
            } else {
                Intent::ActivateWorld(slot)
            }
        }
        Action::Focus
            if req.target_node == DRAW_ACTIVITY_BOARD && v.state.draw_activity.is_some() =>
        {
            Intent::FocusDrawActivity
        }
        action @ (Action::Click | Action::Focus)
            if (CHESS_SQUARE_BASE..CHESS_ROW_BASE).contains(&n) =>
        {
            let index = (n - CHESS_SQUARE_BASE) as usize;
            let Some(chess) = v.state.chess.as_ref().filter(|chess| chess.game.is_some()) else {
                return Intent::None;
            };
            if action == Action::Focus {
                Intent::FocusChessSquare(index)
            } else if chess_ui::square_actionable(chess, index) {
                Intent::ActivateChessSquare(index)
            } else {
                Intent::None
            }
        }
        Action::Click | Action::Focus if (SERVER_BASE..CHANNEL_BASE).contains(&n) => v
            .state
            .servers
            .get((n - SERVER_BASE) as usize)
            .map(|s| Intent::SelectServer(s.id.clone()))
            .unwrap_or(Intent::None),
        Action::Click | Action::Focus if (CHANNEL_BASE..MESSAGE_BASE).contains(&n) => v
            .state
            .selected_server
            .as_deref()
            .and_then(|sid| {
                v.state
                    .text_channels(sid)
                    .get((n - CHANNEL_BASE) as usize)
                    .map(|c| c.id.clone())
            })
            .map(Intent::SelectChannel)
            .unwrap_or(Intent::None),
        Action::Click if (VOICE_CHANNEL_BASE..VOICE_CHANNEL_BASE + 1_000).contains(&n) => v
            .state
            .selected_server
            .as_deref()
            .and_then(|sid| {
                v.state
                    .voice_channels(sid)
                    .get((n - VOICE_CHANNEL_BASE) as usize)
                    .map(|c| c.id.clone())
            })
            .map(Intent::JoinVoice)
            .unwrap_or(Intent::None),
        Action::SetValue if req.target_node == COMPOSER => {
            value().map(Intent::SetComposerText).unwrap_or(Intent::None)
        }
        Action::ReplaceSelectedText if req.target_node == COMPOSER => value()
            .map(Intent::InsertComposerText)
            .unwrap_or(Intent::None),
        _ => Intent::None,
    }
}

fn position_for_offset(text: &str, offset: usize) -> TextPosition {
    let line = text[..offset].matches('\n').count();
    let line_start = text[..offset].rfind('\n').map(|i| i + 1).unwrap_or(0);
    TextPosition {
        node: NodeId(RUN_BASE + line as u64),
        character_index: text[line_start..offset].graphemes(true).count(),
    }
}

/// RightToLeft when the text's first strong character is RTL (UAX #9 P2/P3). Otherwise None: the UI direction
/// (left-to-right in every supported locale) applies.
pub fn direction_of(text: &str) -> Option<TextDirection> {
    i18n::is_rtl(text).then_some(TextDirection::RightToLeft)
}

/// What the voice line says about the connection, on screen and to assistive technology.
pub(crate) fn voice_phase(
    l: Locale,
    s: &crate::state::AppState,
    v: &crate::state::VoiceUi,
) -> String {
    match &v.phase {
        crate::state::VoicePhase::Joining if s.voice_returns() => {
            i18n::text(l, Msg::ConnReconnecting).to_string()
        }
        crate::state::VoicePhase::Joining => i18n::text(l, Msg::ConnConnecting).to_string(),
        crate::state::VoicePhase::Connected => i18n::text(l, Msg::VoiceOn).to_string(),
        crate::state::VoicePhase::Failed(e) => i18n::textf(l, Msg::VoiceFailed, &[("error", e)]),
    }
}

/// The figures of the connection, for whoever looks for a fault.
pub(crate) fn voice_detail(
    l: Locale,
    s: &crate::state::AppState,
    v: &crate::state::VoiceUi,
) -> Option<String> {
    let speaking = match s.audio_levels.transmitting {
        true => Msg::Speaking,
        false => Msg::Silent,
    };
    let words = i18n::textf(
        l,
        Msg::VoiceConnectedDetail,
        &[
            ("frames", &v.sent_frames.to_string()),
            ("peers", &v.peers.to_string()),
            ("rtp", &v.received_rtp.to_string()),
            (
                "mic",
                &i18n::percent_in(l, f64::from(s.audio_levels.mic), 0),
            ),
            ("speaking", i18n::text(l, speaking)),
            (
                "speaker",
                &i18n::percent_in(l, f64::from(s.audio_levels.speaker), 0),
            ),
        ],
    );
    (v.phase == crate::state::VoicePhase::Connected).then_some(words)
}

/// What a message says, or what it is when it has no words.
fn words(l: Locale, s: &AppState, log: &ChannelLog, row: &Row) -> String {
    let meta = log.meta.get(&row.id).filter(|_| row.content.is_empty());
    let named = meta.and_then(|meta| {
        let seconds = s.notes.info(&row.id, meta).map(|info| info.seconds);
        notes::without_words(l, meta, seconds)
    });
    named.unwrap_or_else(|| row.content.clone())
}

/// The row, with a word after the name when nobody wrote it by hand.
fn by_name<'a>(l: Locale, log: &ChannelLog, row: &'a Row) -> Cow<'a, Row> {
    if !log.meta.get(&row.id).is_some_and(|meta| meta.automatic) {
        return Cow::Borrowed(row);
    }
    let mut row = row.clone();
    row.author = format!("{} ({})", row.author, i18n::text(l, Msg::BotBadge));
    Cow::Owned(row)
}

/// Accessible label of a message row in locale `l`: "{author}: {content}", plus the delivery state.
pub fn message_label(l: Locale, row: &Row, words: &str) -> String {
    let message = i18n::textf(
        l,
        Msg::MessageItem,
        &[("author", &row.author), ("content", words)],
    );
    let state = match &row.delivery {
        Delivery::Sent => return message,
        Delivery::Sending { .. } => i18n::text(l, Msg::DeliverySending),
        Delivery::Failed { .. } => i18n::text(l, Msg::DeliveryFailed),
    };
    i18n::textf(
        l,
        Msg::MessageItemWithState,
        &[("message", &message), ("state", state)],
    )
}

/// Decides what ANNOUNCE says. Rows are announced only when they arrive while the channel is open: the first
/// observation of a channel (its history) sets the baseline silently, older pages are prepended (the newest row
/// does not change), and rows the signed-in user wrote, or that are still sending, are skipped.
#[derive(Default, Debug)]
pub struct Announcer {
    channel: Option<String>,
    /// Newest announceable row id seen in `channel` (None: the channel has none yet).
    newest: Option<String>,
    baseline_set: bool,
    text: Option<String>,
    serial: u64,
}

impl Announcer {
    /// Observe the open channel. Returns the current announcement (Some until the channel changes).
    pub fn observe(
        &mut self,
        l: Locale,
        channel: Option<&str>,
        rows: Option<&[Row]>,
        me: Option<&str>,
        words: &dyn Fn(&Row) -> String,
    ) -> Option<&str> {
        if self.channel.as_deref() != channel {
            *self = Announcer {
                channel: channel.map(str::to_owned),
                serial: self.serial,
                ..Default::default()
            };
        }
        // The open channel's log is not loaded yet: keep waiting for its first page (the baseline).
        let Some(rows) = rows else {
            return self.text.as_deref();
        };
        let newest = rows.iter().rev().find(|r| {
            matches!(r.delivery, Delivery::Sent)
                && !r.id.starts_with("local:")
                && Some(r.author.as_str()) != me
        });
        let newest_id = newest.map(|r| r.id.clone());
        if !self.baseline_set {
            self.baseline_set = true;
            self.newest = newest_id;
            return self.text.as_deref();
        }
        if newest_id != self.newest {
            self.newest = newest_id;
            if let Some(r) = newest {
                self.serial += 1;
                let mut text = i18n::textf(
                    l,
                    Msg::NewMessageAnnouncement,
                    &[("author", &r.author), ("content", &words(r))],
                );
                // Two identical announcements in a row would leave the node's name unchanged, and neither adapter
                // would raise an event. Alternate a trailing ZERO WIDTH SPACE (speech engines skip it).
                if self.serial.is_multiple_of(2) {
                    text.push('\u{200B}');
                }
                self.text = Some(text);
            }
        }
        self.text.as_deref()
    }
}

thread_local! {
    // One client window per process/UI thread (main.rs). Tests build one view per test thread.
    static ANNOUNCER: RefCell<Announcer> = RefCell::new(Announcer::default());
}

pub fn build_tree(v: &ClientView, window: &Window, cx: &App) -> TreeUpdate {
    let l = i18n::locale();
    let tx = |m: Msg| i18n::text(l, m);
    let bounds = v.bounds.borrow();
    let b = |id: u64| bounds.get(&id).map(rect);
    let mut nodes = vec![];
    let s = &v.state;

    let title = s
        .selected_channel
        .as_ref()
        .and_then(|c| s.channel(c))
        .map(|c| format!("Bridge — #{}", c.name))
        .unwrap_or_else(|| "Bridge".into());
    let mut root = Node::new(Role::Window);
    root.set_label(title);
    root.set_language(l.tag());
    root.set_transform(Affine::scale(window.scale_factor() as f64));
    let mut tree = TreeInfo::new(ROOT);
    tree.toolkit_name = Some("GPUI (Bridge development client)".into());
    tree.toolkit_version = Some("0.2.2".into());
    let form = forms::current(l, s);
    let form_focus = form.as_ref().and_then(|f| v.form_focused(f, window, cx));
    if let Some(form) = &form {
        nodes = v.form_nodes(form, l, cx);
    }
    if s.sign_in != SignIn::SignedIn {
        let presses = v.press_nodes(None);
        let mut children = vec![forms::FORM];
        children.extend(presses.iter().map(|(id, _)| *id));
        root.set_children(children);
        nodes.extend(presses);
        nodes.push((ROOT, root));
        return TreeUpdate {
            nodes,
            tree: Some(tree),
            tree_id: TreeId::ROOT,
            focus: form_focus
                .or_else(|| v.focused_press(window))
                .unwrap_or(ROOT),
        };
    }
    let mut root_children = vec![SERVERS, CHANNELS, VOICE_CHANNELS, MESSAGES, COMPOSER];
    if form.is_some() {
        root_children.push(forms::FORM);
    }
    let loose = forms::loose(s);
    let on_field = |f: &&forms::Field| v.form_field(**f).focus_handle(cx).is_focused(window);
    let form_focus = form_focus.or_else(|| loose.iter().find(on_field).map(|f| f.id()));
    for field in &loose {
        root_children.push(field.id());
        nodes.push(v.field_node(*field, l, cx));
    }
    if let Some(call) = &s.call {
        root_children.push(CALL_STATUS);
        let mut status = Node::new(Role::Status);
        // Somebody who rings does not wait for a pause.
        status.set_live(if call.phase == calls::Phase::Incoming {
            Live::Assertive
        } else {
            Live::Polite
        });
        status.set_label(calls::status(l, call));
        if let Some(r) = b(CALL_STATUS.0) {
            status.set_bounds(r)
        }
        nodes.push((CALL_STATUS, status));
    }
    if let Some((words, _)) = s.cues.said.as_ref().filter(|_| s.cues.announce) {
        root_children.push(CUE_STATUS);
        let mut status = Node::new(Role::Status);
        status.set_live(Live::Polite);
        status.set_label(words.clone());
        nodes.push((CUE_STATUS, status));
    }
    if let Some(draft) = &s.notes.draft {
        root_children.push(NOTE_STATUS);
        let mut status = Node::new(Role::Status);
        status.set_live(Live::Polite);
        status.set_label(notes::status(l, draft));
        if let Some(r) = b(NOTE_STATUS.0) {
            status.set_bounds(r)
        }
        nodes.push((NOTE_STATUS, status));
    }
    if s.voice.is_some() {
        root_children.push(VOICE_STATUS);
        root_children.push(VOICE_LEAVE);
        root_children.extend([VOICE_MUTE, VOICE_DEAFEN, VOICE_PTT]);
    }
    let chess = s.chess.as_ref();
    let chess_notice = chess
        .and_then(|chess| chess.notice.as_deref())
        .or(s.chess_notice.as_deref());
    let chess_controls: Vec<_> = ChessControl::ALL
        .into_iter()
        // Beginning a game is an ordinary button of the room.
        .filter(|control| *control != ChessControl::Start && control.visible(s))
        .collect();
    if chess.is_some() || chess_notice.is_some() {
        root_children.push(CHESS_STATUS);
    }
    if chess.is_some_and(|chess| chess.game.is_some()) {
        root_children.push(CHESS_BOARD);
    }
    root_children.extend(chess_controls.iter().copied().map(chess_control_id));
    let control_items = control_ui::items(l, s);
    if !s.control.is_empty() {
        root_children.push(CONTROL_STATUS);
    }
    if s.control.controlling().is_some() {
        root_children.push(CONTROL_PAD);
    }
    root_children.extend(control_items.iter().map(|i| control_pass_id(i.slot)));
    let world_items = world_ui::items(l, s);
    if s.world_shown() {
        root_children.push(WORLD_STATUS);
    }
    if s.world.is_some() {
        root_children.push(WORLD_WALK);
        if !world_ui::results(l, s.world.as_ref().and_then(|w| w.results.as_ref())).is_empty() {
            root_children.push(WORLD_RESULTS);
        }
    }
    root_children.extend(world_items.iter().map(|i| world_id(i.slot)));
    if s.draw_activity.is_some() {
        root_children.push(DRAW_ACTIVITY_STATUS);
    }
    if s.draw_activity.as_ref().is_some_and(|panel| panel.joined) {
        root_children.push(DRAW_ACTIVITY_BOARD);
    }
    if s.watch.is_some() {
        root_children.push(WATCH_PANEL_STATUS);
    }
    if s.inbox.thread.is_some() {
        root_children.push(THREAD_LIST);
    }
    if s.search.is_some() {
        root_children.push(SEARCH_PANEL);
    }
    if let Some(pending) = &s.confirm_action {
        root_children.extend([MODERATION_CANCEL, MODERATION_CONFIRM]);
        for (confirm, msg) in [
            (false, Msg::ModerationCancel),
            (true, Msg::ModerationConfirm),
        ] {
            let id = moderation_confirm_id(confirm);
            let mut node = Node::new(Role::Button);
            node.set_label(if confirm {
                format!(
                    "{}: {} — {} — {}",
                    tx(msg),
                    pending.action,
                    pending.server_id,
                    pending.target
                )
            } else {
                tx(msg).to_string()
            });
            node.add_action(Action::Click);
            node.add_action(Action::Focus);
            if let Some(r) = b(id.0) {
                node.set_bounds(r);
            }
            nodes.push((id, node));
        }
    }
    root_children.extend([STATUS, ANNOUNCE]);
    let chosen = v.overlay_node(window, cx);
    if v.palette_open() {
        root_children.push(PALETTE);
        let mut field = Node::new(Role::SearchInput);
        field.set_label(tx(Msg::PalettePrompt));
        field.set_value(v.palette_text(cx));
        if let Some(id) = chosen {
            field.set_active_descendant(id);
        }
        if let Some(r) = b(PALETTE.0) {
            field.set_bounds(r);
        }
        nodes.push((PALETTE, field));
    }
    let mut presses = v.press_nodes(None);
    // What a panel says besides its buttons: buttons, and the messages, which have nodes of their own, hold theirs.
    let mut held: Vec<Rect> = presses.iter().filter_map(|(_, n)| n.bounds()).collect();
    held.extend(b(MESSAGES.0));
    let mut said = said_nodes(&held);
    if let Some(frame) = v.picker_frame() {
        // The share picker is a modal dialog: what it holds is its own, and what it covers is hidden until it closes.
        let frame = rect(&frame);
        let within = |n: &Node| n.bounds().is_some_and(|b| inside(&b, &frame));
        let mut dialog = Node::new(Role::Dialog);
        dialog.set_modal();
        dialog.set_label(tx(Msg::ShareTitle));
        dialog.set_bounds(frame);
        let mut held = vec![];
        for (id, node) in presses.iter_mut().chain(said.iter_mut()) {
            if within(node) {
                held.push(*id);
            } else {
                node.set_hidden();
            }
        }
        dialog.set_children(held);
        root_children.push(SHARE_DIALOG);
        nodes.push((SHARE_DIALOG, dialog));
    } else {
        root_children.extend(presses.iter().map(|(id, _)| *id));
        root_children.extend(said.iter().map(|(id, _)| *id));
    }
    nodes.extend(presses);
    nodes.extend(said);
    root.set_children(root_children);
    nodes.push((ROOT, root));

    // Selectable lists use ListBox so platforms expose a selection container.
    // Servers
    let mut list = Node::new(Role::ListBox);
    list.set_label(tx(Msg::ServersList));
    if let Some(r) = b(SERVERS.0) {
        list.set_bounds(r)
    }
    let ids: Vec<NodeId> = (0..s.servers.len()).map(|i| NodeId(server_id(i))).collect();
    list.set_children(ids.clone());
    nodes.push((SERVERS, list));
    for (i, (id, srv)) in ids.iter().zip(&s.servers).enumerate() {
        let mut item = Node::new(Role::ListBoxOption);
        item.set_label(srv.name.clone());
        if let Some(d) = direction_of(&srv.name) {
            item.set_text_direction(d)
        }
        item.set_selected(s.selected_server.as_deref() == Some(srv.id.as_str()));
        item.set_position_in_set(i);
        item.set_size_of_set(s.servers.len());
        item.add_action(Action::Click);
        if let Some(r) = b(id.0) {
            item.set_bounds(r)
        }
        nodes.push((*id, item));
    }

    // Channels
    let channels = s
        .selected_server
        .as_deref()
        .map(|sid| s.text_channels(sid))
        .unwrap_or_default();
    let mut list = Node::new(Role::ListBox);
    list.set_label(tx(Msg::ChannelsList));
    list.add_action(Action::Focus);
    if let Some(r) = b(CHANNELS.0) {
        list.set_bounds(r)
    }
    let ids: Vec<NodeId> = (0..channels.len()).map(|i| NodeId(channel_id(i))).collect();
    list.set_children(ids.clone());
    nodes.push((CHANNELS, list));
    for (i, (id, ch)) in ids.iter().zip(&channels).enumerate() {
        let mut item = Node::new(Role::ListBoxOption);
        item.set_label(format!("#{}", ch.name));
        let limit = ch.age_limited().then(|| tx(Msg::AgeLimit).to_string());
        let section = Some(ch.section.clone()).filter(|s| !s.is_empty());
        let about = section.into_iter().chain(limit).chain(ch.topic.clone());
        let about: Vec<_> = about.filter(|s| !s.is_empty()).collect();

        if let Some(d) = direction_of(&ch.name) {
            item.set_text_direction(d)
        }
        if !about.is_empty() {
            item.set_description(about.join(" · "))
        }
        item.set_selected(s.selected_channel.as_deref() == Some(ch.id.as_str()));
        item.set_position_in_set(i);
        item.set_size_of_set(channels.len());
        item.add_action(Action::Click);
        if let Some(r) = b(id.0) {
            item.set_bounds(r)
        }
        nodes.push((*id, item));
    }

    // Voice channels (join by Click; media counters in VOICE_STATUS, never audio)
    let voice_channels = s
        .selected_server
        .as_deref()
        .map(|sid| s.voice_channels(sid))
        .unwrap_or_default();
    let mut list = Node::new(Role::ListBox);
    list.set_label(tx(Msg::VoiceChannelsList));
    if let Some(r) = b(VOICE_CHANNELS.0) {
        list.set_bounds(r)
    }
    let ids: Vec<NodeId> = (0..voice_channels.len())
        .map(|i| NodeId(voice_channel_id(i)))
        .collect();
    list.set_children(ids.clone());
    nodes.push((VOICE_CHANNELS, list));
    for (i, (id, ch)) in ids.iter().zip(&voice_channels).enumerate() {
        let mut item = Node::new(Role::ListBoxOption);
        item.set_label(format!("🔊 {}", ch.name));
        if let Some(d) = direction_of(&ch.name) {
            item.set_text_direction(d)
        }
        item.set_description(tx(Msg::VoiceChannelDescription));
        item.set_selected(s.voice.as_ref().is_some_and(|v| v.channel_id == ch.id));
        item.set_position_in_set(i);
        item.set_size_of_set(voice_channels.len());
        item.add_action(Action::Click);
        if let Some(r) = b(id.0) {
            item.set_bounds(r)
        }
        nodes.push((*id, item));
    }

    // Voice status + leave control, only while a session exists
    if let Some(v) = &s.voice {
        let name = s
            .channel(&v.channel_id)
            .map(|c| c.name.clone())
            .unwrap_or_else(|| v.channel_id.clone());
        let phase = voice_phase(l, s, v);
        let mut status = Node::new(Role::Status);
        status.set_live(Live::Polite);
        let mut label = i18n::textf(
            l,
            Msg::VoiceStatus,
            &[("channel", &name), ("phase", &phase)],
        );
        if let Some(activity) = s.chess_activity_status(l) {
            label.push_str(" · ");
            label.push_str(&activity);
        }
        if let Some(activity) = s.draw_activity_status(l) {
            label.push_str(" · ");
            label.push_str(&activity);
        }
        if let Some(activity) = s.watch_activity_status(l) {
            label.push_str(" · ");
            label.push_str(&activity);
        }
        status.set_label(label);
        if let Some(r) = b(VOICE_STATUS.0) {
            status.set_bounds(r)
        }
        nodes.push((VOICE_STATUS, status));

        let mut leave = Node::new(Role::Button);
        leave.set_label(tx(Msg::LeaveVoice));
        leave.add_action(Action::Click);
        if let Some(r) = b(VOICE_LEAVE.0) {
            leave.set_bounds(r)
        }
        nodes.push((VOICE_LEAVE, leave));

        // Mute / deafen / push-to-talk switches (stable names, state in Toggled) and device selection.
        let p = &s.voice_prefs;
        let ptt = format!(
            "{}, {}",
            tx(Msg::PushToTalk),
            i18n::textf(l, Msg::PushToTalkHint, &[("key", "F8")])
        );
        let toggles = [
            (
                VOICE_MUTE,
                format!("{} (Ctrl+Shift+M)", tx(Msg::Mute)),
                p.muted,
            ),
            (
                VOICE_DEAFEN,
                format!("{} (Ctrl+Shift+D)", tx(Msg::Deafen)),
                p.deafened,
            ),
            (VOICE_PTT, format!("{ptt} (Ctrl+Shift+T)"), p.push_to_talk),
        ];
        for (id, label, on) in toggles {
            let mut t = Node::new(Role::Switch);
            t.set_label(label);
            t.set_toggled(if on { Toggled::True } else { Toggled::False });
            t.add_action(Action::Click);
            if let Some(r) = b(id.0) {
                t.set_bounds(r)
            }
            nodes.push((id, t));
        }
    }

    if !s.control.is_empty() {
        let mut node = Node::new(Role::Status);
        // Someone wants to act, or acts, on this computer.
        node.set_live(Live::Assertive);
        let mut parts = vec![tx(Msg::ControlTitle).to_string()];
        parts.extend(control_ui::lines(l, &s.control));
        node.set_label(parts.join(" · "));
        if let Some(r) = b(CONTROL_STATUS.0) {
            node.set_bounds(r)
        }
        nodes.push((CONTROL_STATUS, node));
    }
    if s.control.controlling().is_some() {
        let mut pad = Node::new(Role::Button);
        pad.set_label(control_ui::pad_label(
            l,
            v.control_pad_focus.is_focused(window),
        ));
        pad.add_action(Action::Focus);
        pad.add_action(Action::Click);
        if let Some(r) = b(CONTROL_PAD.0) {
            pad.set_bounds(r)
        }
        nodes.push((CONTROL_PAD, pad));
    }
    for item in &control_items {
        let id = control_pass_id(item.slot);
        let mut button = Node::new(Role::Button);
        button.set_label(item.label.clone());
        if matches!(
            item.act,
            control_ui::Act::ChooseGame(_) | control_ui::Act::ChooseMinutes(_)
        ) {
            button.set_selected(item.tone == control_ui::Tone::Chosen);
        }
        button.add_action(Action::Click);
        button.add_action(Action::Focus);
        if let Some(r) = b(id.0) {
            button.set_bounds(r)
        }
        nodes.push((id, button));
    }
    if s.world_shown() {
        let mut node = Node::new(Role::Status);
        node.set_live(Live::Polite);
        let mut parts = vec![tx(Msg::WorldTitle).to_string()];
        parts.extend(world_ui::lines(l, s));
        node.set_label(parts.join(" · "));
        if let Some(r) = b(WORLD_STATUS.0) {
            node.set_bounds(r)
        }
        nodes.push((WORLD_STATUS, node));
    }
    if s.world.is_some() {
        let mut walk = Node::new(Role::Button);
        let focused = v.world_walk_focus.is_focused(window);
        walk.set_label(world_ui::walk_label(l, s, focused));
        let mut hud = world_ui::hud(l, s);
        hud.extend(world_ui::pad_line(l, s));
        if !hud.is_empty() {
            walk.set_description(hud.join(" · "));
        }
        walk.add_action(Action::Focus);
        walk.add_action(Action::Click);
        if let Some(r) = b(WORLD_WALK.0) {
            walk.set_bounds(r)
        }
        nodes.push((WORLD_WALK, walk));
        let results = world_ui::results(l, s.world.as_ref().and_then(|w| w.results.as_ref()));
        if !results.is_empty() {
            let mut node = Node::new(Role::Status);
            node.set_live(Live::Polite);
            node.set_label(results.join(" · "));
            if let Some(r) = b(WORLD_RESULTS.0) {
                node.set_bounds(r)
            }
            nodes.push((WORLD_RESULTS, node));
        }
    }
    for item in &world_items {
        let id = world_id(item.slot);
        let mut button = Node::new(Role::Button);
        button.set_label(item.label.clone());
        if matches!(
            item.act,
            world_ui::Act::Select(_)
                | world_ui::Act::Edit
                | world_ui::Act::Results
                | world_ui::Act::Controls
                | world_ui::Act::Near
        ) {
            button.set_selected(item.tone == control_ui::Tone::Chosen);
        }
        button.add_action(Action::Click);
        button.add_action(Action::Focus);
        if let Some(r) = b(id.0) {
            button.set_bounds(r)
        }
        nodes.push((id, button));
    }
    if chess.is_some() || chess_notice.is_some() {
        let mut parts = vec![tx(Msg::ChessActivity).to_string()];
        if let Some(chess) = chess {
            parts.push(chess_ui::status(l, chess));
            if chess.pending_promotion.is_some() {
                parts.push(tx(Msg::ChessPromotionChoose).into());
            }
        }
        if let Some(reason) = chess_notice {
            parts.push(chess_ui::notice(l, reason).into());
        }
        let mut node = Node::new(Role::Status);
        node.set_live(Live::Polite);
        node.set_label(parts.join(" · "));
        if let Some(r) = b(CHESS_STATUS.0) {
            node.set_bounds(r)
        }
        nodes.push((CHESS_STATUS, node));
    }
    for &control in &chess_controls {
        let id = chess_control_id(control);
        let mut button = Node::new(Role::Button);
        button.set_label(tx(control.label()));
        button.add_action(Action::Click);
        button.add_action(Action::Focus);
        if let Some(r) = b(id.0) {
            button.set_bounds(r)
        }
        nodes.push((id, button));
    }
    if let Some(panel) = s.draw_activity.as_ref() {
        let mut node = Node::new(Role::Status);
        node.set_live(Live::Polite);
        node.set_label(format!(
            "{} · {} {} · {} {}",
            tx(Msg::DrawTogetherActivity),
            tx(Msg::DrawParticipants),
            panel.participants.len(),
            panel.strokes.len(),
            tx(Msg::DrawToolPen),
        ));
        if let Some(r) = b(DRAW_ACTIVITY_STATUS.0) {
            node.set_bounds(r)
        }
        nodes.push((DRAW_ACTIVITY_STATUS, node));
        if panel.joined {
            let mut board = Node::new(Role::Image);
            board.set_label(tx(Msg::DrawTogetherActivity));
            board.add_action(Action::Focus);
            if let Some(r) = b(DRAW_ACTIVITY_BOARD.0) {
                board.set_bounds(r)
            }
            nodes.push((DRAW_ACTIVITY_BOARD, board));
        }
    }
    if let Some(panel) = s.watch.as_ref() {
        let mut node = Node::new(Role::Status);
        node.set_live(Live::Polite);
        let video = panel.video_id.as_deref().unwrap_or("");
        node.set_label(format!(
            "{} · {} · {} {}",
            tx(Msg::WatchTogetherActivity),
            if video.is_empty() {
                tx(Msg::WatchNoVideo).to_string()
            } else {
                video.to_string()
            },
            tx(Msg::DrawParticipants),
            panel.participants.len(),
        ));
        // What plays next and who controls it, so that a screen reader hears what the panel shows.
        let queue = if panel.queue.is_empty() {
            tx(Msg::WatchQueueEmpty).to_string()
        } else {
            format!("{}: {}", tx(Msg::WatchQueue), panel.queue.len())
        };
        let me = s.me_id().unwrap_or_default();
        let control = match panel.host_user_id.as_deref() {
            Some(host) if host == me => tx(Msg::WatchHostBadge).to_string(),
            Some(host) => crate::i18n::textf(
                crate::i18n::locale(),
                Msg::WatchControlOf,
                &[("name", &panel.name_of(host))],
            ),
            None => String::new(),
        };
        let label = format!("{} · {queue} · {control}", node.label().unwrap_or_default());
        node.set_label(label.trim_end_matches(" · ").to_string());
        if let Some(r) = b(WATCH_PANEL_STATUS.0) {
            node.set_bounds(r)
        }
        nodes.push((WATCH_PANEL_STATUS, node));
    }
    if let Some((chess, game)) =
        chess.and_then(|chess| chess.game.as_ref().map(|game| (chess, game)))
    {
        let mut board = Node::new(Role::Grid);
        board.set_label(tx(Msg::ChessBoard));
        board.add_action(Action::Focus);
        board.set_children(
            (0..8)
                .map(|row| NodeId(CHESS_ROW_BASE + row))
                .collect::<Vec<_>>(),
        );
        if let Some(r) = b(CHESS_BOARD.0) {
            board.set_bounds(r)
        }
        nodes.push((CHESS_BOARD, board));
        for row in 0..8 {
            let mut row_node = Node::new(Role::Row);
            row_node.set_children(
                (0..8)
                    .map(|col| chess_square_id(row * 8 + col))
                    .collect::<Vec<_>>(),
            );
            nodes.push((NodeId(CHESS_ROW_BASE + row as u64), row_node));
            for col in 0..8 {
                let index = row * 8 + col;
                let id = chess_square_id(index);
                let mut square = Node::new(Role::GridCell);
                square.set_label(chess_ui::square_label(
                    l,
                    index,
                    game.board[index].as_deref(),
                ));
                square.set_selected(chess.selected == Some((row, col)));
                square.add_action(Action::Focus);
                if chess_ui::square_actionable(chess, index) {
                    square.add_action(Action::Click);
                }
                if let Some(r) = b(id.0) {
                    square.set_bounds(r)
                }
                nodes.push((id, square));
            }
        }
    }

    // Messages (newest MAX_ROWS of the loaded rows)
    let rows = s.current_log().map(|l| l.rows.as_slice()).unwrap_or(&[]);
    let first = rows.len().saturating_sub(MAX_ROWS);
    let mut list = Node::new(Role::List);
    list.set_label(tx(Msg::MessagesList));
    list.add_action(Action::Focus);
    list.set_size_of_set(rows.len());
    if let Some(r) = b(MESSAGES.0) {
        list.set_bounds(r)
    }
    let ids: Vec<NodeId> = (first..rows.len()).map(|i| NodeId(message_id(i))).collect();
    list.set_children(ids.clone());
    nodes.push((MESSAGES, list));
    for (id, (i, row)) in ids.iter().zip(rows.iter().enumerate().skip(first)) {
        let mut item = Node::new(Role::ListItem);
        if let Some(log) = s.current_log() {
            item.set_label(message_label(
                l,
                &by_name(l, log, row),
                &words(l, s, log, row),
            ));
        }
        item.add_action(Action::ScrollIntoView);
        item.add_action(Action::Focus);
        let buttons = v.press_nodes(Some((false, &row.id)));
        item.set_children(buttons.iter().map(|(id, _)| *id).collect::<Vec<_>>());
        nodes.extend(buttons);
        if let Some(d) = direction_of(&row.content) {
            item.set_text_direction(d)
        }
        item.set_position_in_set(i);
        item.set_size_of_set(rows.len());
        if let Some(r) = b(id.0) {
            item.set_bounds(r)
        }
        nodes.push((*id, item));
    }

    // Thread pane replies (newest MAX_ROWS of the pane log), only while the pane is open
    if let Some(pane) = &s.inbox.thread {
        let trows = pane.log.rows.as_slice();
        let tfirst = trows.len().saturating_sub(MAX_ROWS);
        let mut tlist = Node::new(Role::List);
        let tlabel = pane
            .thread
            .as_ref()
            .map(|t| {
                if t.name.is_empty() {
                    tx(Msg::ThreadTitle).to_string()
                } else {
                    t.name.clone()
                }
            })
            .unwrap_or_else(|| tx(Msg::ThreadTitle).to_string());
        tlist.set_label(tlabel);
        tlist.add_action(Action::Focus);
        tlist.set_size_of_set(trows.len());
        if let Some(r) = b(THREAD_LIST.0) {
            tlist.set_bounds(r)
        }
        let tids: Vec<NodeId> = (tfirst..trows.len())
            .map(|i| NodeId(thread_message_id(i)))
            .collect();
        tlist.set_children(tids.clone());
        nodes.push((THREAD_LIST, tlist));
        for (id, (i, row)) in tids.iter().zip(trows.iter().enumerate().skip(tfirst)) {
            let mut item = Node::new(Role::ListItem);
            let said = words(l, s, &pane.log, row);
            item.set_label(message_label(l, &by_name(l, &pane.log, row), &said));
            item.add_action(Action::ScrollIntoView);
            item.add_action(Action::Focus);
            let buttons = v.press_nodes(Some((true, &row.id)));
            item.set_children(buttons.iter().map(|(id, _)| *id).collect::<Vec<_>>());
            nodes.extend(buttons);
            if let Some(d) = direction_of(&row.content) {
                item.set_text_direction(d)
            }
            item.set_position_in_set(i);
            item.set_size_of_set(trows.len());
            if let Some(r) = b(id.0) {
                item.set_bounds(r)
            }
            nodes.push((*id, item));
        }
    }

    // Search panel (workstream G7)
    if let Some(search) = &s.search {
        let mut slist = Node::new(Role::List);
        slist.set_label(tx(Msg::SearchPanel));
        slist.add_action(Action::Focus);
        if let Some(r) = b(SEARCH_PANEL.0) {
            slist.set_bounds(r)
        }
        let sids: Vec<NodeId> = (0..search.hits.len())
            .map(|i| NodeId(search_hit_id(i)))
            .collect();
        slist.set_children(sids.clone());
        nodes.push((SEARCH_PANEL, slist));
        for (id, (i, hit)) in sids.iter().zip(search.hits.iter().enumerate()) {
            let mut item = Node::new(Role::ListItem);
            let label = match hit {
                Hit::Message { message } => {
                    let chan = message.channel_name.as_deref().unwrap_or("kanal");
                    format!("{}: {}", chan, message.message.content)
                }
                Hit::Channel { channel } => channel.name.clone(),
                Hit::Member { user } => user.display_name.clone(),
            };
            item.set_label(label);
            item.add_action(Action::ScrollIntoView);
            item.set_selected(search.selected == i);
            item.set_position_in_set(i);
            item.set_size_of_set(search.hits.len());
            if let Some(r) = b(id.0) {
                item.set_bounds(r)
            }
            nodes.push((*id, item));
        }
    }

    // Composer
    let field = v.composer.read(cx);
    let text = field.text().to_string();
    let mut composer = Node::new(Role::MultilineTextInput);
    composer.set_label(tx(Msg::ComposerLabel));
    if text.is_empty() {
        composer.set_placeholder(field.placeholder.to_string())
    }
    composer.set_value(text.clone());
    let direction = direction_of(&text);
    if let Some(d) = direction {
        composer.set_text_direction(d)
    }
    for a in [Action::Focus, Action::SetValue, Action::ReplaceSelectedText] {
        composer.add_action(a)
    }
    if let Some(r) = b(COMPOSER.0) {
        composer.set_bounds(r)
    }
    let lines: Vec<&str> = text.split('\n').collect();
    let run_ids: Vec<NodeId> = (0..lines.len())
        .map(|i| NodeId(RUN_BASE + i as u64))
        .collect();
    for (i, (id, line)) in run_ids.iter().zip(&lines).enumerate() {
        let mut run = Node::new(Role::TextRun);
        let value = if i + 1 < lines.len() {
            format!("{line}\n")
        } else {
            line.to_string()
        };
        run.set_character_lengths(
            value
                .graphemes(true)
                .map(|g| g.len().min(255) as u8)
                .collect::<Vec<_>>(),
        );
        if let Some(d) = direction_of(line).or(direction) {
            run.set_text_direction(d)
        }
        run.set_value(value);
        nodes.push((*id, run));
    }
    composer.set_children(run_ids);
    composer.set_text_selection(TextSelection {
        anchor: position_for_offset(&text, field.model.anchor()),
        focus: position_for_offset(&text, field.model.cursor()),
    });
    nodes.push((COMPOSER, composer));

    // Status
    let mut status = Node::new(Role::Status);
    status.set_live(Live::Polite);
    let conn = match s.conn {
        Some(crate::state::ConnState::Online) => tx(Msg::ConnOnline),
        Some(crate::state::ConnState::Reconnecting) => tx(Msg::ConnReconnecting),
        Some(crate::state::ConnState::Offline) => tx(Msg::ConnOffline),
        _ => tx(Msg::ConnConnecting),
    };
    status.set_label(match &s.last_error {
        Some(e) => i18n::textf(l, Msg::StatusWithError, &[("status", conn), ("error", e)]),
        None => conn.to_string(),
    });
    if let Some(r) = b(STATUS.0) {
        status.set_bounds(r)
    }
    nodes.push((STATUS, status));

    // New-message announcements
    let me = s.me.as_ref().map(|u| u.display_name.as_str());
    let announcement = ANNOUNCER.with_borrow_mut(|a| {
        a.observe(
            l,
            s.selected_channel.as_deref(),
            s.current_log().map(|log| log.rows.as_slice()),
            me,
            &|row| {
                let log = s.current_log();
                log.map(|log| words(l, s, log, row)).unwrap_or_default()
            },
        )
        .map(str::to_owned)
    });
    let mut announce = Node::new(Role::Status);
    announce.set_live(Live::Polite);
    if let Some(text) = announcement {
        if let Some(d) = direction_of(&text) {
            announce.set_text_direction(d)
        }
        announce.set_label(text);
    }
    nodes.push((ANNOUNCE, announce));

    let focus = if v.palette_open() {
        PALETTE
    } else if let Some(id) = chosen {
        id
    } else if let Some(id) = form_focus {
        id
    } else if s.confirm_action.is_some() && v.moderation_confirm_focus.is_focused(window) {
        MODERATION_CONFIRM
    } else if s.confirm_action.is_some() && v.moderation_cancel_focus.is_focused(window) {
        MODERATION_CANCEL
    } else if field.focus_handle(cx).is_focused(window) {
        COMPOSER
    } else if v.channels_focus.is_focused(window) {
        // Report the selected channel item, as a listbox does.
        channels
            .iter()
            .position(|c| s.selected_channel.as_deref() == Some(c.id.as_str()))
            .map(|i| NodeId(channel_id(i)))
            .unwrap_or(CHANNELS)
    } else if v.messages_focus.is_focused(window) {
        v.cursor_node(false).unwrap_or(MESSAGES)
    } else if v.thread_focus.is_focused(window) && s.inbox.thread.is_some() {
        v.cursor_node(true).unwrap_or(THREAD_LIST)
    } else if let Some(id) = v.focused_press(window) {
        id
    } else if v.chess_board_focus.is_focused(window)
        && chess.is_some_and(|chess| chess.game.is_some())
    {
        chess_square_id(v.chess_cursor)
    } else if v.control_pad_focus.is_focused(window) && s.control.controlling().is_some() {
        CONTROL_PAD
    } else if let Some(item) = control_items
        .iter()
        .find(|i| v.control_focus[i.slot].is_focused(window))
    {
        control_pass_id(item.slot)
    } else if v.world_walk_focus.is_focused(window) && s.world.is_some() {
        WORLD_WALK
    } else if let Some(item) = world_items
        .iter()
        .find(|i| v.world_focus[i.slot].is_focused(window))
    {
        world_id(item.slot)
    } else {
        chess_controls
            .into_iter()
            .find(|control| v.chess_control_focus[*control as usize].is_focused(window))
            .map_or(ROOT, chess_control_id)
    };
    TreeUpdate {
        nodes,
        tree: Some(tree),
        tree_id: TreeId::ROOT,
        focus,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str, author: &str, content: &str, delivery: Delivery) -> Row {
        Row {
            id: id.into(),
            author: author.into(),
            content: content.into(),
            created_at: 0.0,
            delivery,
        }
    }
    fn sent(id: &str, author: &str, content: &str) -> Row {
        row(id, author, content, Delivery::Sent)
    }

    #[test]
    fn message_labels_are_localised_with_delivery_state() {
        let r = sent("m1", "Ayşe", "Günaydın");
        assert_eq!(message_label(Locale::Tr, &r, &r.content), "Ayşe: Günaydın");
        assert_eq!(message_label(Locale::Fr, &r, &r.content), "Ayşe : Günaydın");
        assert_eq!(message_label(Locale::Ja, &r, &r.content), "Ayşe：Günaydın");
        let sending = row(
            "local:1",
            "Ben",
            "selam",
            Delivery::Sending { ack_id: "a".into() },
        );
        assert_eq!(
            message_label(Locale::Tr, &sending, &sending.content),
            "Ben: selam (Gönderiliyor…)"
        );
        assert_eq!(
            message_label(Locale::Zh, &sending, &sending.content),
            "Ben：selam（正在发送…）"
        );
        let failed = row(
            "local:2",
            "Ben",
            "x",
            Delivery::Failed {
                ack_id: "a".into(),
                error: "e".into(),
            },
        );
        assert_eq!(
            message_label(Locale::En, &failed, &failed.content),
            "Ben: x (Could not be sent)"
        );
    }

    #[test]
    fn rtl_content_gets_rtl_direction() {
        assert_eq!(direction_of("مرحبا"), Some(TextDirection::RightToLeft));
        assert_eq!(direction_of("שלום עולם"), Some(TextDirection::RightToLeft));
        assert_eq!(direction_of("hello مرحبا"), None);
        assert_eq!(direction_of("123"), None);
    }

    fn said(row: &Row) -> String {
        row.content.clone()
    }

    #[test]
    fn announcer_skips_history_own_and_pending_rows_and_announces_arrivals() {
        let l = Locale::En;
        let mut a = Announcer::default();
        // Log not loaded yet, then the history page arrives: baseline, silent.
        assert_eq!(a.observe(l, Some("c1"), None, Some("Me"), &said), None);
        let mut rows = vec![sent("m1", "Ece", "old 1"), sent("m2", "Ali", "old 2")];
        assert_eq!(
            a.observe(l, Some("c1"), Some(&rows), Some("Me"), &said),
            None
        );
        // Older history prepended: newest unchanged, silent.
        rows.insert(0, sent("m0", "Ece", "older"));
        assert_eq!(
            a.observe(l, Some("c1"), Some(&rows), Some("Me"), &said),
            None
        );
        // Own pending row, then its ack (server id, author = me): silent.
        rows.push(row(
            "local:1",
            "Me",
            "mine",
            Delivery::Sending { ack_id: "k".into() },
        ));
        assert_eq!(
            a.observe(l, Some("c1"), Some(&rows), Some("Me"), &said),
            None
        );
        rows.pop();
        rows.push(sent("m3", "Me", "mine"));
        assert_eq!(
            a.observe(l, Some("c1"), Some(&rows), Some("Me"), &said),
            None
        );
        // Someone else writes: announced.
        rows.push(sent("m4", "Ece", "yeni"));
        assert_eq!(
            a.observe(l, Some("c1"), Some(&rows), Some("Me"), &said),
            Some("New message from Ece: yeni")
        );
        // Repainting without change keeps the same text (no new event).
        assert_eq!(
            a.observe(l, Some("c1"), Some(&rows), Some("Me"), &said),
            Some("New message from Ece: yeni")
        );
        // Same author and text again: the name still changes (ZWSP alternation), so adapters raise an event.
        rows.push(sent("m5", "Ece", "yeni"));
        let second = a
            .observe(l, Some("c1"), Some(&rows), Some("Me"), &said)
            .unwrap()
            .to_string();
        assert_ne!(second, "New message from Ece: yeni");
        assert_eq!(
            second.trim_end_matches('\u{200B}'),
            "New message from Ece: yeni"
        );
        // Channel switch clears the announcement; the new channel's history is a silent baseline.
        let other = vec![sent("x1", "Ali", "başka")];
        assert_eq!(
            a.observe(l, Some("c2"), Some(&other), Some("Me"), &said),
            None
        );
    }

    #[test]
    fn announcement_is_localised() {
        let mut a = Announcer::default();
        let mut rows = vec![sent("m1", "Ece", "a")];
        a.observe(Locale::Tr, Some("c1"), Some(&rows), None, &said);
        rows.push(sent("m2", "Ece", "b"));
        assert_eq!(
            a.observe(Locale::Tr, Some("c1"), Some(&rows), None, &said),
            Some("Ece yeni mesaj gönderdi: b")
        );
    }
}
