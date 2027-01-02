//! GPUI views: server/channel sidebar, virtualised message list, composer, status bar.
//!
//! Keyboard model (WAI-ARIA-like, mirrors the web client's intent):
//!   Tab / Shift+Tab   cycle focus: channel list → message list → composer
//!   Alt+Up / Alt+Down previous / next channel (anywhere)
//!   Ctrl+Alt+Up/Down  previous / next server
//!   in channel list   Up/Down select channel, Enter → composer
//!   in message list   Up/Down line scroll, PageUp/PageDown, Home (load older) / End (newest)
//!   Escape            back to the composer (cancels a message edit)
//!   Enter / Shift+Enter (composer) send / newline — from the spike-1 text field
//!   Ctrl+Shift+M / D  mute / deafen;  Ctrl+Shift+T push-to-talk mode;  hold F8 to talk
//!
//! Messaging (G2): the sidebar lists DMs and groups (unread badges); `/dm <id>` and
//! `/grup <ad>: <id>, …` in the composer open them. Rows offer reactions, thread, edit/delete
//! (by the server's rules), inline images and download; the thread opens in a side pane.

use std::{
    cell::RefCell,
    collections::HashMap,
    rc::Rc,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use bridge_net::InboxDestination;
use bridge_text_field::{TextField, TextFieldEvent};
use bridge_voice::video::VideoKind;
use gpui::{
    App, Bounds, Context, Entity, FocusHandle, Focusable, FontWeight, KeyBinding, ListAlignment,
    ListState, MouseButton, PathPromptOptions, Pixels, SharedString, Window, actions, canvas, div,
    img, list, prelude::*, px,
};
use tokio::sync::mpsc::UnboundedSender;

use crate::appearance::{self, Pick};
use crate::icons::Icon;
use crate::kit;
use crate::notes::Notes;
use crate::pictures::Pictures;
use crate::press::{self, Press, Presses, RowCursor};
use crate::theme;
use crate::{
    a11y,
    backend::TalkControl,
    chess_ui::{self, Control as ChessControl},
    control_ui,
    drafts::{DraftOpener, Drafts},
    forms,
    i18n::{self, Msg},
    icons,
    messaging::{
        ComposerTarget, ConvKey,
        list_plan::{self, ListPlan, Rendered},
        mentions::{self, Segment},
        report::DETAIL_MAX,
    },
    outbox::{ChannelOutbox, More},
    search::Hit,
    state::{AppState, ChannelLog, Command, ConnState, Delivery, NetEvent, Panel, SignIn},
    video::VideoGrid,
};

mod keeping;
mod manage;
mod menu;
mod message;
pub mod modules;
mod notices;
mod room;
mod share;
mod shell;
#[cfg(feature = "shots")]
pub mod shots;
mod sign_in;
pub(crate) use shell::{in_settings, panel_title};
mod center;
mod studio;
mod vitals;
mod watch;

/// Quick reactions offered on every row that has a reaction contract.
const QUICK_REACTIONS: [&str; 3] = ["👍", "❤️", "😂"];
/// Inline images are shown at most this tall.
const IMAGE_MAX_H: f32 = 240.;
const STICKER: f32 = 160.;

/// Which list a row belongs to.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Pane {
    Main,
    Thread,
}

/// A virtualised list kept in step with a log by `list_plan` (no full rebuilds).
struct SyncedList {
    state: ListState,
    rendered: Vec<Rendered>,
    key: Option<String>,
}

impl SyncedList {
    fn new() -> Self {
        Self {
            state: ListState::new(0, ListAlignment::Bottom, px(800.)),
            rendered: vec![],
            key: None,
        }
    }

    /// Top-aligned variant (sidebar lists grow downward from the first row).
    fn new_top() -> Self {
        Self {
            state: ListState::new(0, ListAlignment::Top, px(800.)),
            rendered: vec![],
            key: None,
        }
    }

    /// Splice in what changed; reset only when a different log is shown.
    fn sync(&mut self, key: Option<String>, rows: Vec<Rendered>) {
        let same = key == self.key;
        match list_plan::plan(&self.rendered, &rows, same) {
            ListPlan::Keep => {}
            ListPlan::Reset(n) => self.state.reset(n),
            ListPlan::Splices(s) => {
                for (range, count) in s {
                    self.state.splice(range, count);
                }
            }
        }
        self.rendered = rows;
        self.key = key;
    }
}

/// What a row shows, hashed: any change re-measures exactly that row.
fn fingerprint(
    log: &ChannelLog,
    ix: usize,
    images: &Pictures,
    notes: &Notes,
    fresh: Option<&str>,
) -> Rendered {
    let r = &log.rows[ix];
    let meta = log.meta.get(&r.id);
    let image = meta.and_then(picture).map(|url| images.knows(url));
    let face = meta.map(|m| {
        let picture = m.face.picture.as_ref();
        (picture.map(|url| images.knows(url)), m.face.color)
    });
    let voice = meta.and_then(|m| {
        let sound = m.attachment.as_ref().filter(|a| a.is_sound());
        let refused = notes.unplayable.as_ref().filter(|(of, _)| *of == r.id);
        sound.map(|_| {
            let info = notes.info(&r.id, m).map(|i| (i.seconds, &i.bars));
            let playing = notes.of(&r.id);
            let playing = playing.map(|p| (p.at, p.length, p.paused));
            (info, playing, refused, &m.transcript)
        })
    });
    Rendered::new(
        &r.id,
        (
            &r.author,
            &r.content,
            format!("{:?}", r.delivery),
            meta.map(|m| {
                (
                    &m.reactions,
                    m.edited,
                    m.thread_count,
                    m.attachment.as_ref().map(|a| &a.url),
                )
            }),
            image,
            face,
            (
                voice,
                message::place(log, ix, fresh),
                ix + 1 == log.rows.len(),
            ),
        ),
    )
}

/// When a message was written: the hour if it was today, otherwise the day too.
fn hour_of(ms: i64) -> String {
    let at = chrono::DateTime::from_timestamp_millis(ms).unwrap_or_default();
    let at = at.with_timezone(&chrono::Local);
    at.format("%H:%M").to_string()
}

/// The date and the hour, in the order of the language and in the time of this computer.
pub(crate) fn date_of(ms: i64) -> String {
    let at = chrono::DateTime::from_timestamp_millis(ms).unwrap_or_default();
    let at = at.with_timezone(&chrono::Local);
    format!(
        "{} {}",
        message::date_name(at.date_naive()),
        at.format("%H:%M")
    )
}

fn time_of(ms: i64) -> String {
    let at = chrono::DateTime::from_timestamp_millis(ms).unwrap_or_default();
    let at = at.with_timezone(&chrono::Local);
    let hour = at.format("%H:%M").to_string();
    match at.date_naive() == chrono::Local::now().date_naive() {
        true => hour,
        false => format!("{} {hour}", message::day_name(at.date_naive())),
    }
}

/// Where the picture of a message is.
fn picture(meta: &crate::messaging::RowMeta) -> Option<&String> {
    let file = meta.attachment.as_ref().map(|a| &a.url);
    file.or(meta.sticker.as_ref().map(|s| &s.url))
}

actions!(
    bridge_client,
    [
        FocusNext,
        FocusPrev,
        FocusComposer,
        NextChannel,
        PrevChannel,
        NextServer,
        PrevServer,
        ListUp,
        ListDown,
        ListPageUp,
        ListPageDown,
        ListHome,
        ListEnd,
        ListActivate,
        RowLeft,
        RowRight,
        ToggleMute,
        ToggleDeafen,
        TogglePushToTalk,
        SearchUp,
        SearchDown,
        SearchSelect,
        SearchClose,
        LoadNotifications,
        LoadModeration,
        LoadAuditLog,
        TimeoutMember,
        KickMember,
        LoadBans,
        BanMember,
        UnbanMember,
        LoadNotificationPrefs,
        PutServerPref,
        DeleteChannelPref,
        PutChannelPref,
        PutWatchWords,
        LoadRoles,
        LoadAutoMod,
        LoadCommunity,
        LoadPortability,
        LoadDataAccessRequests,
        CreateRole,
        UpdateRole,
        DeleteRole,
        AssignRole,
        RemoveRole,
        CreateAutoModRule,
        UpdateAutoModRule,
        DeleteAutoModRule,
        CreateDataAccessRequest,
        ResolveReport,
        DismissReport,
        ToggleNotifications,
        ToggleModeration,
        ToggleNotificationPrefs,
        ToggleRoles,
        ToggleAutoMod,
        ToggleCommunity,
        TogglePortability,
        ToggleSearch,
        OpenPalette,
        ToggleSidebar,
        OpenModules,
        OpenModule1,
        OpenModule2,
        OpenModule3,
        OpenModule4,
        OpenModule5,
        OpenModule6,
        OpenModule7,
        OpenModule8,
        ToggleRail,
        WatchFull,
        SafeLook,
        OverlayClose
    ]
);

pub const CTX_ROOT: &str = "BridgeClient";
pub const CTX_CHANNELS: &str = "BridgeChannelList";
pub const CTX_MESSAGES: &str = "BridgeMessageList";
/// In the place of the message list. It holds text fields, so no letter may be a shortcut here.
pub const CTX_FORUM: &str = "BridgeForum";
pub const CTX_THREAD: &str = "BridgeThreadList";
pub const CTX_SEARCH: &str = "BridgeSearchList";
/// Menus and the palette of commands.
pub const CTX_OVERLAY: &str = "BridgeOverlay";

pub fn bind_keys(cx: &mut App) {
    bridge_text_field::bind_keys(cx);
    let r = Some(CTX_ROOT);
    cx.bind_keys([
        KeyBinding::new("tab", FocusNext, r),
        KeyBinding::new("shift-tab", FocusPrev, r),
        KeyBinding::new("escape", FocusComposer, r),
        KeyBinding::new("alt-down", NextChannel, r),
        KeyBinding::new("alt-up", PrevChannel, r),
        KeyBinding::new("ctrl-alt-down", NextServer, r),
        KeyBinding::new("ctrl-alt-up", PrevServer, r),
        KeyBinding::new("ctrl-shift-m", ToggleMute, r),
        KeyBinding::new("ctrl-shift-d", ToggleDeafen, r),
        KeyBinding::new("ctrl-shift-t", TogglePushToTalk, r),
        KeyBinding::new("up", ListUp, Some(CTX_CHANNELS)),
        KeyBinding::new("down", ListDown, Some(CTX_CHANNELS)),
        KeyBinding::new("enter", ListActivate, Some(CTX_CHANNELS)),
        KeyBinding::new("up", ListUp, Some(CTX_MESSAGES)),
        KeyBinding::new("down", ListDown, Some(CTX_MESSAGES)),
        KeyBinding::new("pageup", ListPageUp, Some(CTX_MESSAGES)),
        KeyBinding::new("pagedown", ListPageDown, Some(CTX_MESSAGES)),
        KeyBinding::new("home", ListHome, Some(CTX_MESSAGES)),
        KeyBinding::new("end", ListEnd, Some(CTX_MESSAGES)),
        KeyBinding::new("pageup", ListPageUp, Some(CTX_FORUM)),
        KeyBinding::new("pagedown", ListPageDown, Some(CTX_FORUM)),
        KeyBinding::new("up", ListUp, Some(CTX_THREAD)),
        KeyBinding::new("down", ListDown, Some(CTX_THREAD)),
        KeyBinding::new("pageup", ListPageUp, Some(CTX_THREAD)),
        KeyBinding::new("pagedown", ListPageDown, Some(CTX_THREAD)),
        KeyBinding::new("home", ListHome, Some(CTX_THREAD)),
        KeyBinding::new("end", ListEnd, Some(CTX_THREAD)),
        KeyBinding::new("left", RowLeft, Some(CTX_MESSAGES)),
        KeyBinding::new("right", RowRight, Some(CTX_MESSAGES)),
        KeyBinding::new("enter", ListActivate, Some(CTX_MESSAGES)),
        KeyBinding::new("left", RowLeft, Some(CTX_THREAD)),
        KeyBinding::new("right", RowRight, Some(CTX_THREAD)),
        KeyBinding::new("enter", ListActivate, Some(CTX_THREAD)),
        KeyBinding::new("up", SearchUp, Some(CTX_SEARCH)),
        KeyBinding::new("down", SearchDown, Some(CTX_SEARCH)),
        KeyBinding::new("enter", SearchSelect, Some(CTX_SEARCH)),
        KeyBinding::new("escape", SearchClose, Some(CTX_SEARCH)),
        KeyBinding::new("secondary-k", OpenPalette, r),
        KeyBinding::new("secondary-j", OpenModules, r),
        // The modules in the order of their list: the liked ones first (D12-04-07).
        KeyBinding::new("secondary-1", OpenModule1, r),
        KeyBinding::new("secondary-2", OpenModule2, r),
        KeyBinding::new("secondary-3", OpenModule3, r),
        KeyBinding::new("secondary-4", OpenModule4, r),
        KeyBinding::new("secondary-5", OpenModule5, r),
        KeyBinding::new("secondary-6", OpenModule6, r),
        KeyBinding::new("secondary-7", OpenModule7, r),
        KeyBinding::new("secondary-8", OpenModule8, r),
        KeyBinding::new("secondary-b", ToggleSidebar, r),
        KeyBinding::new("secondary-shift-b", ToggleRail, r),
        KeyBinding::new("secondary-shift-f", WatchFull, r),
        // The way out of a look nobody can read. It works on every keyboard and in every field.
        KeyBinding::new("secondary-shift-f9", SafeLook, None),
    ]);
    // Also while the field of the palette has the keyboard.
    let field = format!("{CTX_OVERLAY} > {}", bridge_text_field::KEY_CONTEXT);
    for ctx in [CTX_OVERLAY, field.as_str()] {
        cx.bind_keys([
            KeyBinding::new("up", ListUp, Some(ctx)),
            KeyBinding::new("down", ListDown, Some(ctx)),
            KeyBinding::new("enter", ListActivate, Some(ctx)),
            KeyBinding::new("escape", OverlayClose, Some(ctx)),
        ]);
    }
    cx.bind_keys([
        KeyBinding::new("left", RowLeft, Some(CTX_OVERLAY)),
        KeyBinding::new("right", RowRight, Some(CTX_OVERLAY)),
    ]);
    // Escape is a key of the game there; Tab leaves.
    cx.bind_keys([KeyBinding::new(
        "escape",
        gpui::NoAction {},
        Some(control_ui::CTX_PAD),
    )]);
    // Single-letter shortcuts only where focus is on a list. Bound on the root context they also
    // matched while a text field (composer, moderation, search query, ...) was focused, and GPUI
    // turned those letters into actions instead of text: "mesaj" was typed as "ej".
    for ctx in SHORTCUT_CONTEXTS {
        cx.bind_keys(single_key_shortcuts(Some(ctx)));
    }
}

/// Focus contexts (lists, never text input) where the single-letter shortcuts apply.
pub const SHORTCUT_CONTEXTS: [&str; 3] = [CTX_CHANNELS, CTX_MESSAGES, CTX_THREAD];

fn single_key_shortcuts(ctx: Option<&str>) -> [KeyBinding; 14] {
    [
        KeyBinding::new("n", ToggleNotifications, ctx),
        KeyBinding::new("m", ToggleModeration, ctx),
        KeyBinding::new("a", LoadAuditLog, ctx),
        KeyBinding::new("b", LoadBans, ctx),
        KeyBinding::new("p", ToggleNotificationPrefs, ctx),
        KeyBinding::new("s", PutServerPref, ctx),
        KeyBinding::new("d", DeleteChannelPref, ctx),
        KeyBinding::new("c", PutChannelPref, ctx),
        KeyBinding::new("w", PutWatchWords, ctx),
        KeyBinding::new("r", ToggleRoles, ctx),
        KeyBinding::new("o", ToggleAutoMod, ctx),
        KeyBinding::new("v", ToggleCommunity, ctx),
        KeyBinding::new("x", TogglePortability, ctx),
        KeyBinding::new("f", ToggleSearch, ctx),
    ]
}

/// Push-to-talk key (held).
pub const PTT_KEY: &str = "f8";

pub fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

pub type BoundsMap = Rc<RefCell<HashMap<u64, Bounds<Pixels>>>>;

/// Where the messages begin that were unread when a list was opened.
struct Fresh {
    key: Option<String>,
    unread: usize,
    /// The last message that was known before.
    last: Option<String>,
    row: Option<String>,
}

pub struct ClientView {
    pub state: AppState,
    commands: UnboundedSender<Command>,
    pub(crate) talk_control: Option<TalkControl>,
    pub composer: Entity<TextField>,
    pub moderation_target: Entity<TextField>,
    pub moderation_reason: Entity<TextField>,
    pub watch_words_text_field: Entity<TextField>,
    pub rule_words: Entity<TextField>,
    pub role_name_text_field: Entity<TextField>,
    pub role_color_text_field: Entity<TextField>,
    /// What the role in the form may do.
    pub role_permissions: u64,
    pub rule_limit: Entity<TextField>,
    pub rule_window: Entity<TextField>,
    pub rule_minutes: Entity<TextField>,
    /// Step-up password field (single line; cleared after each submit/cancel).
    pub step_up_password: Entity<TextField>,
    pub report_detail: Entity<TextField>,
    pub friend_name: Entity<TextField>,
    /// Title, first message and tags of a new forum post.
    pub post_fields: [Entity<TextField>; 3],
    pub forum_search: Entity<TextField>,
    pub member_filter: Entity<TextField>,
    pub search_text: Entity<TextField>,
    /// Question and options of a new poll.
    pub poll_fields: [Entity<TextField>; 2],
    pub cup_field: Entity<TextField>,
    /// Title and text of a page.
    pub page_fields: [Entity<TextField>; 2],
    pub task_field: Entity<TextField>,
    /// Title and day of a task that is being changed.
    pub task_fields: [Entity<TextField>; 2],
    /// Text and time of a message to send later.
    pub later_fields: [Entity<TextField>; 2],
    /// The name of a new server or channel, or an invite.
    /// Title, about, place, start, end, how many times.
    pub event_fields: [Entity<TextField>; 6],
    pub event_guest: Entity<TextField>,
    pub asset_name: Entity<TextField>,
    pub sound_search: Entity<TextField>,
    pub stage_topic: Entity<TextField>,
    /// Name, description, an address, and what signs the deliveries to it.
    pub bot_fields: [Entity<TextField>; 4],
    /// What is looked for in the marketplace, and what is written about one package.
    pub package_fields: [Entity<TextField>; 2],
    /// The password, a new one twice, a code, and an address or a name.
    pub security_fields: [Entity<TextField>; 5],
    /// An appeal, or the answer to one.
    pub appeal_field: Entity<TextField>,
    pub reaction_role_field: Entity<TextField>,
    pub sealed_field: Entity<TextField>,
    pub server_field: Entity<TextField>,
    pub topic_field: Entity<TextField>,
    /// Name, about, pronouns, the words of the status.
    pub profile_fields: [Entity<TextField>; 4],
    pub forum_scroll: gpui::ScrollHandle,
    /// Where the caret of the page that is being written was seen last.
    /// What had the keyboard in the last picture.
    pub(crate) last_focus: Option<gpui::accessibility::accesskit::NodeId>,
    pub(crate) page_caret: std::rc::Rc<std::cell::Cell<usize>>,
    pub(crate) report_shown: bool,
    /// Sign-in form: username, masked password, and the second-factor code.
    pub sign_in_user: Entity<TextField>,
    pub sign_in_password: Entity<TextField>,
    pub(crate) sign_in: sign_in::Look,
    pub sign_in_code: Entity<TextField>,
    pub(crate) moderation_confirm_focus: FocusHandle,
    pub(crate) moderation_cancel_focus: FocusHandle,
    pub list_state: ListState,
    main_list: SyncedList,
    thread_list: SyncedList,
    channel_list: SyncedList,
    video_grid: Option<Entity<VideoGrid>>,
    room_part: Option<room::Part>,
    pub(crate) watch_video: Entity<TextField>,
    /// Decoded inline images by attachment URL (built once per URL).
    pub(crate) images: Pictures,
    pub channels_focus: FocusHandle,
    pub messages_focus: FocusHandle,
    pub thread_focus: FocusHandle,
    /// What can be pressed, and where the keyboard is in the message lists (see `press`).
    pub(crate) presses: std::cell::RefCell<Presses>,
    pub row_cursor: Option<RowCursor>,
    pub(crate) chess_board_focus: FocusHandle,
    /// Controller Pass: its buttons by slot, and the pad that captures keyboard and mouse.
    pub(crate) control_focus: [FocusHandle; control_ui::SLOTS],
    pub(crate) form_focus: [FocusHandle; forms::Button::ALL.len()],
    pub control_pad_focus: FocusHandle,
    /// The 3D world: its buttons by slot, and the picture that takes the walking keys.
    pub(crate) world_focus: [FocusHandle; crate::world_ui::SLOTS],
    pub world_walk_focus: FocusHandle,
    pub(crate) world_view: crate::world_ui::WorldView,
    /// Last pointer position on the pad, in whole pixels.
    pub(crate) pad_pointer: Option<(i64, i64)>,
    pub(crate) pad_shift: bool,
    /// Digit keys held on the pad.
    pub(crate) pad_digits: Vec<String>,
    pub(crate) chess_cursor: usize,
    pub(crate) draw_canvas_focus: FocusHandle,
    pub(crate) draw_activity_focus: FocusHandle,
    pub(crate) search_focus: FocusHandle,
    /// The settings have the keyboard while they are open.
    pub(crate) settings_focus: FocusHandle,
    pub(crate) panel_before: Option<Panel>,
    last_draw_cursor_ms: f64,
    pub(crate) chess_control_focus: [FocusHandle; ChessControl::ALL.len()],
    pub drafts: Option<Drafts>,
    /// How the signed-in account's draft store is opened (durable OS-keystore store in the app,
    /// in-memory by default and in headless tests).
    draft_opener: DraftOpener,
    draft_read_failed: bool,
    drafts_file: Option<std::path::PathBuf>,
    unkept: Option<keeping::Unkept>,
    /// The signed-in account's encrypted channel outbox, when enabled for the
    /// connected backend (G8 offline messaging; durable like the drafts).
    outbox: Option<ChannelOutbox>,
    vitals: vitals::Vitals,
    /// Backend the channel outbox was enabled for (`outbox` stays bound to it).
    outbox_base: Option<String>,
    /// Durable chunked-upload sessions for the signed-in account+endpoint (G2), opened
    /// with the outbox; written at upload dispatch, cleared on ack, recovered at login.
    upload_sessions: Option<crate::upload_sessions::UploadSessions>,
    /// A paced replay of queued sends is running (single replay owner).
    outbox_replaying: bool,
    outbox_replay_pending: bool,
    outbox_epoch: u64,
    outbox_dispatched: std::collections::HashSet<String>,
    pub bounds: BoundsMap,
    last_a11y: Option<String>,
    shell: shell::Shell,
    pub(crate) studio: studio::Studio,
    watching: watch::Watching,
    fresh: Option<Fresh>,
    /// Size of the command stream for diagnostics, without retaining payloads.
    pub commands_sent: usize,
}

impl ClientView {
    pub fn new(
        commands: UnboundedSender<Command>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        theme::look_at(window, cx);
        cx.observe_window_appearance(window, |v, window, cx| {
            theme::look_at(window, cx);
            v.follow_rules(cx);
        })
        .detach();
        let composer = cx.new(|cx| {
            let mut f = TextField::new(cx);
            f.placeholder = i18n::t(Msg::ComposerPlaceholder).into();
            f.bare = true;
            f.model.max_chars = Some(4000);
            f.defer_submit_clear = true;
            f
        });
        let moderation_target = cx.new(|cx| {
            let mut f = TextField::new(cx);
            f.placeholder = i18n::text(i18n::locale(), Msg::MemberFind).into();
            f.model.max_chars = Some(256);
            f.defer_submit_clear = true;
            f
        });
        let moderation_reason = cx.new(|cx| {
            let mut f = TextField::new(cx);
            f.placeholder = i18n::text(i18n::locale(), Msg::ModerationReason).into();
            f.model.max_chars = Some(512);
            f.defer_submit_clear = true;
            f
        });
        let watch_words_text_field = cx.new(|cx| {
            let mut f = TextField::new(cx);
            f.placeholder = i18n::text(i18n::locale(), Msg::WatchWordsPlaceholder).into();
            f.model.max_chars = Some(256);
            f.defer_submit_clear = true;
            f
        });
        let role_name_text_field = cx.new(|cx| {
            let mut f = TextField::new(cx);
            f.placeholder = i18n::text(i18n::locale(), Msg::RoleNamePlaceholder).into();
            f.model.max_chars = Some(100);
            f.defer_submit_clear = true;
            f
        });
        let role_color_text_field = cx.new(|cx| {
            let mut f = TextField::new(cx);
            f.placeholder = i18n::text(i18n::locale(), Msg::RoleColor).into();
            f.model.max_chars = Some(7); // #RRGGBB
            f.defer_submit_clear = true;
            f.set_text("#99aab5", cx);
            f
        });
        for field in [&role_name_text_field, &role_color_text_field] {
            cx.subscribe(field, |this, _, ev: &TextFieldEvent, cx| {
                if let TextFieldEvent::Submitted(_) = ev {
                    this.submit_role(cx);
                }
            })
            .detach();
        }
        let step_up_password = cx.new(|cx| {
            // Masked: never drawn, copied, cut or put on PRIMARY in clear.
            let mut f = TextField::masked(cx);
            f.placeholder = "".into();
            f.model.max_chars = Some(128);
            f.defer_submit_clear = true;
            f
        });
        // What a field is for stands above it; an example is all it says itself.
        let single_line = |placeholder: &'static str, max: usize| {
            move |cx: &mut Context<TextField>| {
                let mut f = TextField::new(cx);
                f.placeholder = placeholder.into();
                f.multiline = false;
                f.model.max_chars = Some(max);
                f.defer_submit_clear = true;
                f
            }
        };
        let report_detail = cx.new(single_line("", DETAIL_MAX));
        let friend_name = cx.new(single_line("", 64));
        let several_lines = |max: usize| {
            move |cx: &mut Context<TextField>| {
                let mut f = TextField::new(cx);
                f.placeholder = "".into();
                f.model.max_chars = Some(max);
                f.defer_submit_clear = true;
                f
            }
        };
        let post_text = cx.new(several_lines(bridge_net::POST_TEXT_MAX));
        let page_fields = [
            cx.new(single_line("", bridge_net::PAGE_TITLE_MAX)),
            cx.new(several_lines(bridge_net::PAGE_TEXT_MAX)),
        ];
        // Every edit is kept, as in the composer.
        cx.subscribe(
            &page_fields[0],
            |this, _, ev: &TextFieldEvent, cx| match ev {
                TextFieldEvent::Submitted(_) => this.submit_page(cx),
                TextFieldEvent::Changed => this.keep_page(cx),
            },
        )
        .detach();
        // In the text of a page Enter is a new line; the button saves it.
        cx.subscribe(
            &page_fields[1],
            |this, field, ev: &TextFieldEvent, cx| match ev {
                TextFieldEvent::Submitted(_) => {
                    field.update(cx, |f, cx| f.replace_selection("\n", cx));
                }
                TextFieldEvent::Changed => this.keep_page(cx),
            },
        )
        .detach();
        let task_fields = [
            cx.new(single_line("", bridge_net::TASK_TITLE_MAX)),
            cx.new(single_line("", 10)),
        ];
        for field in &task_fields {
            cx.subscribe(field, |this, _, ev: &TextFieldEvent, cx| {
                if let TextFieldEvent::Submitted(_) = ev {
                    this.save_task(cx);
                }
            })
            .detach();
        }
        let task_field = cx.new(single_line("", bridge_net::TASK_TITLE_MAX));
        cx.subscribe(&task_field, |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = ev {
                this.submit_task(cx);
            }
        })
        .detach();
        let poll_fields = [
            cx.new(single_line("", bridge_net::POLL_QUESTION_MAX)),
            cx.new(several_lines(
                (bridge_net::POLL_OPTION_MAX + 1) * bridge_net::POLL_OPTIONS.end(),
            )),
        ];
        let cup_field = cx.new(single_line("", bridge_net::TOURNAMENT_NAME_MAX));
        let later_fields = [
            cx.new(several_lines(bridge_net::SCHEDULED_TEXT_MAX)),
            cx.new(single_line("", 32)),
        ];
        let appeal_field = cx.new(several_lines(bridge_net::APPEAL_TEXT_MAX));
        let reaction_role_field = cx.new(single_line("", bridge_net::REACTION_MAX));
        let event_fields = [
            cx.new(single_line("", bridge_net::EVENT_TITLE_MAX)),
            cx.new(several_lines(bridge_net::EVENT_ABOUT_MAX)),
            cx.new(single_line("", bridge_net::EVENT_PLACE_MAX)),
            cx.new(single_line("", 32)),
            cx.new(single_line("", 32)),
            cx.new(single_line("", 2)),
        ];
        let event_guest = cx.new(single_line("", 64));
        for field in &event_fields {
            cx.subscribe(field, |this, _, ev: &TextFieldEvent, cx| {
                if let TextFieldEvent::Submitted(_) = ev {
                    this.submit_event(cx);
                }
            })
            .detach();
        }
        cx.subscribe(&event_guest, |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = ev {
                this.submit_event_guest(cx);
            }
        })
        .detach();
        let masked = |cx: &mut Context<TextField>| {
            let mut f = TextField::masked(cx);
            f.placeholder = "".into();
            f.model.max_chars = Some(bridge_net::PASSWORD_MAX);
            f.defer_submit_clear = true;
            f
        };
        let bot_fields = [
            cx.new(single_line("", bridge_net::BOT_NAME_MAX)),
            cx.new(single_line("", 500)),
            cx.new(single_line("https://…", 2048)),
            cx.new(masked),
        ];
        for field in &bot_fields {
            cx.subscribe(field, |this, _, ev: &TextFieldEvent, cx| {
                if let TextFieldEvent::Submitted(_) = ev {
                    this.submit_bot(cx);
                }
            })
            .detach();
        }
        let package_fields = [
            cx.new(single_line(i18n::t(Msg::MktSearch), 100)),
            cx.new(single_line("", bridge_net::PACKAGE_REPORT_MAX)),
        ];
        cx.subscribe(&package_fields[0], |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = ev {
                this.submit_package_search(cx);
            }
        })
        .detach();
        cx.subscribe(&package_fields[1], |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = ev {
                this.submit_package(cx);
            }
        })
        .detach();
        let security_fields = [
            cx.new(masked),
            cx.new(masked),
            cx.new(masked),
            cx.new(single_line("", 32)),
            cx.new(single_line("", 254)),
        ];
        for field in &security_fields {
            cx.subscribe(field, |this, _, ev: &TextFieldEvent, cx| {
                if let TextFieldEvent::Submitted(_) = ev {
                    // One field of a code serves both.
                    if this.state.asks_step_up() {
                        this.submit_step_up(cx);
                    } else {
                        this.submit_security(cx);
                    }
                }
            })
            .detach();
        }
        let sealed_field = cx.new(single_line("", 100));
        cx.subscribe(&sealed_field, |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = ev {
                this.submit_sealed(cx);
            }
        })
        .detach();
        let stage_topic = cx.new(single_line("", crate::stage::TOPIC_MAX));
        let watch_video = cx.new(single_line("", 200));
        cx.subscribe(
            &watch_words_text_field,
            |this, _, ev: &TextFieldEvent, cx| {
                if let TextFieldEvent::Submitted(_) = ev {
                    this.submit_watch_words(cx);
                }
            },
        )
        .detach();
        cx.subscribe(&watch_video, |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = ev {
                this.submit_watch(cx);
            }
        })
        .detach();
        cx.subscribe(&stage_topic, |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = ev {
                this.submit_stage_topic(cx);
            }
        })
        .detach();
        let asset_name = cx.new(single_line("", crate::social::STICKER_NAME_MAX));
        cx.subscribe(&asset_name, |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = ev {
                this.submit_asset(cx);
            }
        })
        .detach();
        let sound_search = cx.new(|cx| {
            let mut f = TextField::new(cx);
            f.placeholder = i18n::text(i18n::locale(), Msg::SoundSearch).into();
            f.model.max_chars = Some(64);
            f.defer_submit_clear = true;
            f
        });
        cx.subscribe(&sound_search, |this, field, ev: &TextFieldEvent, cx| {
            match ev {
                TextFieldEvent::Changed => {
                    let text = field.read(cx).text().to_string();
                    this.act(|s| s.sort_sounds(&text), cx);
                }
                TextFieldEvent::Submitted(_) => this.act(|s| s.find_sounds(), cx),
            }
            cx.notify();
        })
        .detach();
        let server_field = cx.new(single_line("", 512));
        let topic_field = cx.new(single_line("", 1024));
        for field in [&server_field, &topic_field] {
            cx.subscribe(field, |this, _, ev: &TextFieldEvent, cx| {
                if let TextFieldEvent::Submitted(_) = ev {
                    // Name and icon of a group are written in the same fields.
                    if this.state.social.groups.writing.is_some() {
                        return this.submit_group(cx);
                    }
                    this.submit_server(cx);
                }
            })
            .detach();
        }
        let profile_fields = [
            crate::social::NAME_MAX,
            crate::social::BIO_MAX,
            crate::social::PRONOUNS_MAX,
            crate::social::STATUS_MAX,
        ]
        .map(|max| cx.new(single_line("", max)));
        for (i, field) in profile_fields.iter().enumerate() {
            cx.subscribe(field, move |this, _, ev: &TextFieldEvent, cx| {
                if matches!(ev, TextFieldEvent::Changed) {
                    let texts = this.profile_fields.each_ref();
                    let texts = texts.map(|field| field.read(cx).text().to_string());
                    this.state.social.profile.typing(texts);
                    cx.notify();
                }
                if let TextFieldEvent::Submitted(_) = ev {
                    match i {
                        3 => this.save_status_text(cx),
                        _ => this.save_profile(cx),
                    }
                }
            })
            .detach();
        }
        for field in &poll_fields {
            cx.subscribe(field, |this, _, ev: &TextFieldEvent, cx| {
                if let TextFieldEvent::Submitted(_) = ev {
                    this.submit_poll(cx);
                }
            })
            .detach();
        }
        cx.subscribe(&cup_field, |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = ev {
                this.submit_cup(cx);
            }
        })
        .detach();
        for field in &later_fields {
            cx.subscribe(field, |this, _, ev: &TextFieldEvent, cx| {
                if let TextFieldEvent::Submitted(_) = ev {
                    this.submit_later(cx);
                }
            })
            .detach();
        }
        let post_fields = [
            cx.new(single_line("", bridge_net::POST_TITLE_MAX)),
            post_text,
            cx.new(single_line("", 120)),
        ];
        let forum_search = cx.new(single_line(i18n::t(Msg::ForumSearch), 100));
        let [rule_words, rule_limit, rule_window, rule_minutes] =
            [6000, 3, 3, 5].map(|most| cx.new(single_line("", most)));
        for field in [&rule_words, &rule_limit, &rule_window, &rule_minutes] {
            cx.subscribe(field, |this, _, ev: &TextFieldEvent, cx| {
                if let TextFieldEvent::Submitted(_) = ev {
                    this.submit_rule(cx);
                }
            })
            .detach();
        }
        let member_filter = cx.new(single_line("", 64));
        cx.subscribe(&member_filter, |_, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Changed = ev {
                cx.notify();
            }
        })
        .detach();
        let search_text = cx.new(single_line("", 100));
        cx.subscribe(&search_text, |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = ev {
                this.submit_search(cx);
            }
        })
        .detach();
        for field in &post_fields {
            cx.subscribe(field, |this, _, ev: &TextFieldEvent, cx| {
                if let TextFieldEvent::Submitted(_) = ev {
                    this.submit_post(cx);
                }
            })
            .detach();
        }
        cx.subscribe(&forum_search, |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = ev {
                this.submit_forum_search(cx);
            }
        })
        .detach();
        let sign_in_user = cx.new(single_line("", 64));
        let sign_in_password = cx.new(|cx| {
            let mut f = TextField::masked(cx);
            f.placeholder = "".into();
            f.model.max_chars = Some(128);
            f.defer_submit_clear = true;
            f
        });
        // TOTP or backup code; the server accepts at most 128 characters.
        let sign_in_code = cx.new(single_line("", 128));
        cx.subscribe_in(
            &sign_in_user,
            window,
            |this, _, ev: &TextFieldEvent, window, cx| {
                if let TextFieldEvent::Submitted(_) = ev {
                    window.focus(&this.sign_in_password.read(cx).focus_handle(cx));
                }
            },
        )
        .detach();
        cx.subscribe(&sign_in_password, |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = ev {
                this.submit_sign_in(cx);
            }
        })
        .detach();
        cx.subscribe(&sign_in_code, |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = ev {
                this.submit_two_factor(cx);
            }
        })
        .detach();
        cx.subscribe(&step_up_password, |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = ev {
                this.submit_step_up(cx);
            }
        })
        .detach();
        cx.subscribe(&friend_name, |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = ev {
                this.submit_friend(cx);
            }
        })
        .detach();
        cx.subscribe(&report_detail, |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = ev {
                this.submit_report(cx);
            }
        })
        .detach();
        cx.subscribe(&composer, |this, _, ev: &TextFieldEvent, cx| {
            match ev {
                TextFieldEvent::Submitted(text) => {
                    let cmds = this.state.submit(text, now_ms());
                    if cmds.is_empty() {
                        cx.notify();
                        return;
                    }
                    let (cmds, refused) = this.queue_channel_sends(cmds, text);
                    if !refused {
                        this.composer.update(cx, |f, cx| f.clear_submitted_text(cx));
                        this.clear_draft();
                    }
                    this.dispatch(cmds, cx);
                }
                // Every edit is persisted, so a crash or restart loses nothing typed.
                TextFieldEvent::Changed => {
                    this.draft_read_failed = false;
                    this.save_draft(cx);
                }
            }
            cx.notify();
        })
        .detach();
        let main_list = SyncedList::new();
        let list_state = main_list.state.clone();
        let thread_list = SyncedList::new();
        let thread_list_state = thread_list.state.clone();
        let this = cx.entity().downgrade();
        let thread_this = this.clone();
        thread_list_state.set_scroll_handler(move |ev, _, cx| {
            if ev.visible_range.start == 0 {
                thread_this
                    .update(cx, |v, cx| {
                        let cmds = v.state.load_older_thread();
                        v.dispatch(cmds, cx);
                    })
                    .ok();
            }
        });
        list_state.set_scroll_handler(move |ev, _, cx| {
            if ev.visible_range.start == 0 {
                this.update(cx, |v, cx| {
                    let cmds = v.state.load_older();
                    v.dispatch(cmds, cx);
                })
                .ok();
            }
        });
        window.focus(&composer.read(cx).focus_handle(cx));
        let me = cx.entity().downgrade();
        window.on_accessibility_action(cx, move |req, window, cx| {
            me.update(cx, |v, cx| v.handle_a11y(req, window, cx)).ok();
        });
        cx.observe_window_activation(window, |view, window, cx| {
            view.world_behind(!window.is_window_active());
            if !window.is_window_active() {
                let commands = view.state.talk_key(false);
                view.dispatch(commands, cx);
                view.leave_pad(cx);
                view.stop_walking();
                // The click that brings the window back must not go to the game.
                if view.control_pad_focus.is_focused(window) {
                    window.blur();
                }
            }
        })
        .detach();
        // What had the keyboard is gone (a button, or a field of a panel that was closed), and
        // no key would work until the mouse chose something: typing goes on in the composer.
        cx.on_focus_lost(window, |v, window, cx| window.focus(&v.focus_handle(cx)))
            .detach();
        let control_pad_focus = cx.focus_handle().tab_index(6).tab_stop(true);
        cx.on_blur(&control_pad_focus, window, |view, _, cx| view.leave_pad(cx))
            .detach();
        let world_walk_focus = cx.focus_handle().tab_index(6).tab_stop(true);
        cx.on_app_quit(|view, _| {
            view.stop_drawing();
            async {}
        })
        .detach();
        cx.on_blur(&world_walk_focus, window, |view, _, _| view.stop_walking())
            .detach();
        Self {
            watch_words_text_field,
            rule_words,
            role_name_text_field,
            role_color_text_field,
            role_permissions: crate::moderation::NEW_ROLE_PERMISSIONS,
            rule_limit,
            rule_window,
            rule_minutes,
            step_up_password,
            report_detail,
            friend_name,
            post_fields,
            forum_search,
            member_filter,
            search_text,
            poll_fields,
            cup_field,
            page_fields,
            task_field,
            task_fields,
            later_fields,
            event_fields,
            event_guest,
            asset_name,
            sound_search,
            stage_topic,
            bot_fields,
            package_fields,
            security_fields,
            appeal_field,
            reaction_role_field,
            sealed_field,
            server_field,
            topic_field,
            profile_fields,
            forum_scroll: gpui::ScrollHandle::new(),
            last_focus: None,
            page_caret: Default::default(),
            report_shown: false,
            sign_in_user,
            sign_in_password,
            sign_in: sign_in::Look::new(cx),
            sign_in_code,
            state: AppState::default(),
            commands,
            talk_control: None,
            composer,
            moderation_target,
            moderation_reason,
            moderation_confirm_focus: cx.focus_handle().tab_index(24).tab_stop(true),
            moderation_cancel_focus: cx.focus_handle().tab_index(25).tab_stop(true),
            list_state,
            main_list,
            thread_list,
            channel_list: SyncedList::new_top(),
            video_grid: None,
            room_part: None,
            watch_video,
            images: Pictures::default(),
            channels_focus: cx.focus_handle().tab_index(1).tab_stop(true),
            messages_focus: cx.focus_handle().tab_index(2).tab_stop(true),
            chess_board_focus: cx.focus_handle().tab_index(5).tab_stop(true),
            form_focus: std::array::from_fn(|_| cx.focus_handle().tab_index(0).tab_stop(true)),
            control_focus: std::array::from_fn(|_| cx.focus_handle().tab_index(6).tab_stop(true)),
            control_pad_focus,
            world_focus: std::array::from_fn(|_| cx.focus_handle().tab_index(6).tab_stop(true)),
            world_walk_focus,
            world_view: Default::default(),
            pad_pointer: None,
            pad_shift: false,
            pad_digits: Vec::new(),
            draw_canvas_focus: cx.focus_handle().tab_index(6).tab_stop(true),
            draw_activity_focus: cx.focus_handle().tab_index(20).tab_stop(true),
            thread_focus: cx.focus_handle().tab_index(22).tab_stop(true),
            presses: Default::default(),
            row_cursor: None,
            settings_focus: cx.focus_handle(),
            panel_before: None,
            search_focus: cx.focus_handle().tab_index(23).tab_stop(true),
            last_draw_cursor_ms: 0.0,
            chess_cursor: 56,
            chess_control_focus: std::array::from_fn(|index| {
                let order = if index < 2 { 3 + index } else { 4 + index };
                cx.focus_handle().tab_index(order as isize).tab_stop(true)
            }),
            drafts: None,
            draft_opener: Drafts::in_memory_opener(),
            draft_read_failed: false,
            drafts_file: None,
            unkept: None,
            outbox: None,
            vitals: vitals::Vitals::default(),
            outbox_base: None,
            upload_sessions: None,
            outbox_replaying: false,
            outbox_replay_pending: false,
            outbox_epoch: 0,
            outbox_dispatched: Default::default(),
            bounds: Rc::new(RefCell::new(HashMap::new())),
            last_a11y: None,
            shell: shell::Shell::new(cx),
            studio: studio::Studio::new(cx),
            watching: watch::Watching::default(),
            fresh: None,
            commands_sent: 0,
        }
    }

    pub fn set_video_grid(&mut self, grid: Entity<VideoGrid>, cx: &mut Context<Self>) {
        cx.observe(&grid, |_, _, cx| cx.notify()).detach();
        self.watching.tiles = Some(grid.read(cx).tiles().clone());
        self.video_grid = Some(grid);
    }

    fn activate_chess_control(
        &mut self,
        control: ChessControl,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let had_promotion = self
            .state
            .chess
            .as_ref()
            .is_some_and(|chess| chess.pending_promotion.is_some());
        let commands = control.activate(&mut self.state);
        if had_promotion
            && self
                .state
                .chess
                .as_ref()
                .is_some_and(|chess| chess.pending_promotion.is_none())
        {
            window.focus(&self.chess_board_focus);
        }
        self.dispatch(commands, cx);
        cx.notify();
    }

    fn activate_chess_square(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.chess_cursor = index;
        window.focus(&self.chess_board_focus);
        let commands = self.state.chess_click(index / 8, index % 8);
        self.dispatch(commands, cx);
        cx.notify();
    }

    /// Native moderation panel (workstream G7): reports, audit log, member actions.
    fn clear_moderation_inputs(&mut self, cx: &mut Context<Self>) {
        self.moderation_target
            .update(cx, |f, cx| f.set_text("", cx));
        self.moderation_reason
            .update(cx, |f, cx| f.set_text("", cx));
    }

    fn request_member_confirmation(&mut self, action: &str, cx: &mut Context<Self>) {
        let target = self
            .state
            .member_meant(self.moderation_target.read(cx).text());
        let reason = self.moderation_reason.read(cx).text().trim().to_string();
        let server_id = self.state.selected_server.clone().unwrap_or_default();
        let details = match action {
            "timeout" => "300000",
            "unban" => "",
            _ => reason.as_str(),
        };
        self.state
            .confirm_destructive(action, &server_id, &target, details);
        if self.state.confirm_action.is_none() {
            self.state.inbox.notice =
                Some(i18n::text(i18n::locale(), Msg::ModerationInvalidTarget).to_string());
        } else {
            self.clear_moderation_inputs(cx);
        }
        cx.notify();
    }

    fn request_role_confirmation(
        &mut self,
        action: &str,
        server_id: &str,
        role_id: &str,
        cx: &mut Context<Self>,
    ) {
        let member_id = self
            .state
            .member_meant(self.moderation_target.read(cx).text());
        self.state
            .confirm_destructive(action, server_id, &member_id, role_id);
        if self.state.confirm_action.is_none() {
            self.state.inbox.notice =
                Some(i18n::text(i18n::locale(), Msg::ModerationInvalidTarget).to_string());
        }
        cx.notify();
    }

    fn request_report_confirmation(&mut self, action: &str, cx: &mut Context<Self>) {
        let report = self
            .state
            .moderation
            .as_ref()
            .and_then(|m| m.selected_report_idx.and_then(|ix| m.reports.get(ix)))
            .cloned();
        if let Some(report) = report {
            self.state
                .confirm_destructive(action, &report.server_id, &report.id, "");
        } else {
            self.state.confirm_destructive_cancel();
            self.state.inbox.notice =
                Some(i18n::text(i18n::locale(), Msg::ModerationSelectReport).to_string());
        }
        cx.notify();
    }

    fn finish_moderation_confirmation(&mut self, confirm: bool, cx: &mut Context<Self>) {
        if confirm {
            let cmds = self.state.confirm_destructive_execute();
            self.dispatch(cmds, cx);
        } else {
            self.state.confirm_destructive_cancel();
        }
        cx.notify();
    }

    fn moderation_confirm_panel(&self, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let pending = self.state.confirm_action.as_ref()?;
        let locale = i18n::locale();
        let label = match pending.action.as_str() {
            "timeout" => Msg::ModerationTimeoutFive,
            "kick" => Msg::KickMember,
            "ban" => Msg::BanMember,
            "unban" => Msg::UnbanMember,
            "assign_role" => Msg::ModerationAssignRole,
            "remove_role" => Msg::ModerationRemoveRole,
            "delete_role" => Msg::ModerationDeleteRole,
            "delete_automod" | "delete_reaction_role" => Msg::ModerationDeleteRule,
            "resolve_report" => Msg::ResolveReport,
            "dismiss_report" => Msg::DismissReport,
            _ => return None,
        };
        let tx = |msg| i18n::text(locale, msg).to_string();
        let mut panel = div()
            .id("moderation-confirm-panel")
            .px_3()
            .py_2()
            .flex()
            .flex_col()
            .gap_1()
            .border_1()
            .border_color(theme::rgb(theme::WARN))
            .child(div().font_weight(FontWeight::BOLD).child(tx(label)))
            .children(self.state.meant_by(pending));
        if matches!(pending.action.as_str(), "kick" | "ban") {
            panel = panel.child(format!(
                "{}: {}",
                tx(Msg::ModerationReason),
                pending.details
            ));
        }
        let buttons = [
            (false, Msg::ModerationCancel, &self.moderation_cancel_focus),
            (true, Msg::ModerationConfirm, &self.moderation_confirm_focus),
        ];
        panel = panel.child(div().flex().gap_2().children(buttons.into_iter().map(
            |(confirm, msg, focus)| {
                let expected_click = (*pending).clone();
                let expected_key = (*pending).clone();
                div()
                    .id(("moderation-confirm-button", confirm as usize))
                    .relative()
                    .child(a11y::track(
                        a11y::moderation_confirm_id(confirm).0,
                        &self.bounds,
                    ))
                    .track_focus(focus)
                    .px_2()
                    .py_1()
                    .border_1()
                    .border_color(theme::rgb(theme::EDGE))
                    .focus(|style| style.border_color(theme::rgb(theme::WARN)))
                    .cursor_pointer()
                    .child(tx(msg))
                    .on_click(cx.listener(move |v, _, _, cx| {
                        if v.state.confirm_action.as_ref() == Some(&expected_click) {
                            v.finish_moderation_confirmation(confirm, cx);
                        }
                    }))
                    .on_key_down(cx.listener(move |v, event: &gpui::KeyDownEvent, _, cx| {
                        if !event.is_held
                            && !event.keystroke.modifiers.modified()
                            && matches!(event.keystroke.key.as_str(), "enter" | "space")
                        {
                            cx.stop_propagation();
                            if v.state.confirm_action.as_ref() == Some(&expected_key) {
                                v.finish_moderation_confirmation(confirm, cx);
                            }
                        }
                    }))
            },
        )));
        Some(panel.into_any_element())
    }

    /// The password, asked again: the server refused a protected action with 403
    /// STEP_UP_REQUIRED. Shown whichever panel is open. The password lives only in the transient
    /// text field and command; it is cleared after submit/cancel.
    fn step_up_panel(&self, cx: &Context<Self>) -> Option<impl IntoElement> {
        self.state.moderation.as_ref()?.step_up_prompt.as_ref()?;
        let form = forms::current(i18n::locale(), &self.state)?;
        Some(
            div()
                .px_3()
                .py_2()
                .border_t(kit::line())
                .border_color(theme::rgb(theme::LINE))
                .bg(theme::rgb(theme::WARN_BACK))
                .child(self.form_view(&form, cx)),
        )
    }

    pub fn set_talk_control(&mut self, talk_control: TalkControl) {
        self.talk_control = Some(talk_control);
    }

    pub fn dispatch(&mut self, cmds: Vec<Command>, cx: &mut Context<Self>) {
        for c in cmds {
            if let Some(control) = &self.talk_control {
                match &c {
                    Command::TalkKey(down) => {
                        control.set_key(self.state.talk_attempt(), *down);
                        self.commands_sent = self.commands_sent.saturating_add(1);
                        continue;
                    }
                    Command::JoinVoice { .. } | Command::LeaveVoice | Command::Shutdown => {
                        control.set_admission(None);
                    }
                    Command::VoicePrefs(prefs) => control.apply_preferences(prefs, true),
                    _ => {}
                }
            }
            // Durable upload session (G2): persist BEFORE anything is sent, so a restart
            // mid-upload recovers the session. Best-effort at this layer: when no store is
            // open the upload still proceeds (single-session), just without recovery.
            if let Command::Messaging(crate::messaging::Cmd::UploadAndSend {
                server_id,
                channel_id,
                file_name,
                mime,
                source: crate::messaging::UploadSource::Path(path),
                ack_id,
                upload_id,
                ..
            }) = &c
                && let Some(sessions) = &self.upload_sessions
            {
                let meta = std::fs::metadata(path).ok();
                let record = crate::upload_sessions::UploadSessionRecord {
                    ack_id: ack_id.clone(),
                    upload_id: upload_id.clone(),
                    server_id: server_id.clone(),
                    channel_id: channel_id.clone(),
                    file_name: file_name.clone(),
                    mime: mime.clone(),
                    path: path.clone(),
                    size: meta.as_ref().map(|m| m.len()).unwrap_or(0),
                    modified_at_ms: meta
                        .and_then(|m| m.modified().ok())
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as f64)
                        .unwrap_or(0.0),
                    file_sha256: String::new(),
                    created_at: now_ms(),
                };
                if let Err(error) = sessions.put(&record) {
                    eprintln!("{error}");
                } else {
                    // Record the immutable identity without blocking dispatch: stream-hash
                    // in the background, then update the record (only while it still
                    // exists — an ack in between must not resurrect it).
                    let sessions2 = sessions.clone();
                    let mut record2 = record.clone();
                    let hash_path = path.clone();
                    cx.background_executor()
                        .spawn(async move {
                            if let Ok(sha) = bridge_net::stream_file_sha256_hex(&hash_path) {
                                record2.file_sha256 = sha;
                                let still_there = sessions2
                                    .list()
                                    .map(|rs| rs.iter().any(|r| r.ack_id == record2.ack_id))
                                    .unwrap_or(false);
                                if still_there {
                                    let _ = sessions2.put(&record2);
                                }
                            }
                        })
                        .detach();
                }
            }
            let durable_ack = match (&self.outbox, &c) {
                (Some(_), Command::Send { ack_id, .. }) => Some(ack_id.clone()),
                _ => None,
            };
            if self.commands.send(c).is_ok() {
                if let Some(ack_id) = durable_ack {
                    self.state.resume_queued_send(&ack_id);
                    self.outbox_dispatched.insert(ack_id);
                }
                self.commands_sent = self.commands_sent.saturating_add(1);
            } else if let (Some(outbox), Some(ack_id)) = (&self.outbox, durable_ack) {
                outbox.mark_queued(&ack_id);
            }
        }
        self.take_pictures(cx);
        self.sync_list();
        cx.notify();
    }

    /// Feed a backend event into the state (called from the event pump).
    pub fn on_net_event(&mut self, ev: NetEvent, cx: &mut Context<Self>) {
        if let NetEvent::LoggedIn { user } = &ev {
            if self.state.me.as_ref().is_some_and(|old| old.id != user.id) {
                self.leave_account(cx);
                self.state.forget_account();
            }
            self.open_drafts(&user.id);
        }
        // The encrypted outbox tracks the send lifecycle durably (G8): ACK
        // removes the entry, a final failure records it, and a reconnect
        // replays what is still queued — with the SAME ackIds.
        match &ev {
            NetEvent::SendAcked { ack_id, .. } => {
                if let Some(sessions) = &self.upload_sessions {
                    sessions.remove(ack_id);
                }
                if self.outbox_dispatched.remove(ack_id)
                    && let (Some(outbox), Some(drafts)) = (&self.outbox, &self.drafts)
                {
                    let saved = outbox.read().and_then(|entries| {
                        if let Some(entry) = entries.iter().find(|entry| entry.ack_id() == ack_id) {
                            drafts
                                .clear_accepted_revision(entry, now_ms())
                                .map_err(|_| "draft revision cleanup failed".to_owned())?;
                        }
                        Ok(())
                    });
                    if saved.is_ok() {
                        outbox.remove(ack_id);
                    }
                }
            }
            NetEvent::SendFailed { ack_id, error } => {
                if self.outbox_dispatched.remove(ack_id)
                    && let Some(outbox) = &self.outbox
                {
                    outbox.mark_failed(ack_id, error);
                }
            }
            NetEvent::ChannelSendDeferred { ack_id, .. } => {
                if self.outbox_dispatched.remove(ack_id)
                    && let Some(outbox) = &self.outbox
                {
                    outbox.mark_queued(ack_id);
                }
            }
            NetEvent::Connection(ConnState::Reconnecting | ConnState::Offline) => {
                if let Some(outbox) = &self.outbox {
                    outbox.requeue_in_flight();
                }
            }
            NetEvent::SignedOut { .. } => {
                self.leave_account(cx);
                self.drafts = None;
                self.outbox = None;
                self.upload_sessions = None;
            }
            NetEvent::LoginFailed(_) => {
                self.invalidate_outbox();
                self.drafts = None;
                self.outbox = None;
                self.upload_sessions = None;
            }
            _ => {}
        }
        let became_online = matches!(&ev, NetEvent::Connection(ConnState::Online));
        let channels_arrived = matches!(&ev, NetEvent::Channels { .. });
        let before = self.current_ids();
        let clear_mod_inputs = matches!(
            &ev,
            NetEvent::LoggedIn { .. }
                | NetEvent::SignedOut { .. }
                | NetEvent::LoginFailed(_)
                | NetEvent::AccessChanged(_)
                | NetEvent::Connection(
                    ConnState::Connecting | ConnState::Offline | ConnState::Reconnecting
                )
        );
        let prev_server = self.state.selected_server.clone();
        let held = match &ev {
            NetEvent::SignInHeld(_) => true,
            NetEvent::Pairing(pairing) => pairing.until.is_some(),
            _ => false,
        };
        let cmds = self.state.apply(ev);
        if held {
            self.count_sign_in_wait(cx);
        }
        if clear_mod_inputs || prev_server != self.state.selected_server {
            self.clear_moderation_inputs(cx);
        }
        // The backend can select a channel on its own (first channel after login): show the
        // draft kept for it, e.g. from before an app restart.
        if self.current_ids() != before {
            self.save_draft_for(&before, cx);
            self.restore_draft(cx);
        }
        self.dispatch(cmds, cx);
        let due = self.state.social_due();
        self.dispatch(due, cx);
        if std::mem::take(&mut self.state.social.name_sent) {
            self.friend_name.update(cx, |f, cx| f.set_text("", cx));
        }
        self.clear_used_fields(cx);
        if std::mem::take(&mut self.state.social.packages.look_changed) {
            self.look_came(cx);
        }
        self.sync_world(cx);
        if became_online {
            self.start_outbox_replay(cx);
        }
        if channels_arrived {
            self.forget_pages();
        }
        if became_online || channels_arrived {
            self.recover_upload_sessions(cx);
        }
    }

    /// Re-surface durable upload sessions interrupted by a restart (G2): each record whose
    /// source file still exists and whose channel is in the permission-filtered listing
    /// becomes a failed row the user can retry (resuming the chunk session); records for
    /// deleted files or already-surfaced rows are dropped, not-yet-accessible ones kept.
    fn recover_upload_sessions(&mut self, cx: &mut Context<Self>) {
        use crate::messaging::inbox::UploadRecovery;
        let Some(sessions) = self.upload_sessions.clone() else {
            return;
        };
        let Ok(records) = sessions.list() else { return };
        let mut surfaced_any = false;
        for record in &records {
            // Records survive surfacing: only terminal states (file gone/changed) drop
            // them here — ack and explicit user cancellation remove them at those points.
            // A crash between recovery and retry therefore recovers again next login.
            match self.state.recover_upload_session(record, now_ms()) {
                UploadRecovery::Gone | UploadRecovery::Changed => {
                    sessions.remove(&record.ack_id);
                    surfaced_any = true;
                }
                UploadRecovery::Surfaced => surfaced_any = true,
                UploadRecovery::AlreadyPresent | UploadRecovery::NotYetAccessible => {}
            }
        }
        if surfaced_any {
            cx.notify();
        }
    }

    /// Use `opener` for the draft store of the next signed-in account.
    pub fn set_draft_opener(&mut self, opener: DraftOpener) {
        self.draft_opener = opener;
    }

    /// Enable the encrypted channel outbox for the backend at `base_url`
    /// (G8 offline messaging). The queue lives in the signed-in account's
    /// draft store (same encrypted database, same account isolation); entries
    /// survive a restart and replay with their original ackIds. Call before
    /// login, or after — the outbox opens at whichever comes last.
    pub fn enable_channel_outbox(&mut self, base_url: &str, cx: &mut Context<Self>) {
        let base_url = base_url.trim_end_matches('/');
        // The command actor's authenticated endpoint is fixed for this view.
        if self.outbox_base.is_some() {
            return;
        }
        self.invalidate_outbox();
        self.outbox_base = Some(base_url.to_owned());
        if let Some(user) = self.state.me.as_ref().map(|u| u.id.clone()) {
            self.open_channel_outbox(&user);
            if self.state.conn == Some(ConnState::Online) {
                self.start_outbox_replay(cx);
            }
        }
    }

    /// What is being written is kept for this person; nobody else finds it on the screen.
    fn leave_account(&mut self, cx: &mut Context<Self>) {
        if let Some(control) = &self.talk_control {
            control.set_admission(None);
        }
        self.save_draft(cx);
        self.forget_pictures(cx);
        self.invalidate_outbox();
        self.composer.update(cx, |field, cx| {
            field.model.reset("");
            cx.notify();
        });
    }

    fn invalidate_outbox(&mut self) {
        self.outbox_epoch = self.outbox_epoch.wrapping_add(1);
        self.outbox_replaying = false;
        self.outbox_replay_pending = false;
        self.outbox_dispatched.clear();
    }

    /// Open the account's outbox through the draft store (fail-closed: no
    /// drafts store → no outbox → sends are refused while enabled).
    fn open_channel_outbox(&mut self, user_id: &str) {
        self.outbox = match (&self.drafts, &self.outbox_base) {
            (Some(drafts), Some(base)) => {
                if drafts.user_id() != user_id {
                    None
                } else {
                    Some(ChannelOutbox::new(drafts.shared_store(), user_id, base))
                }
            }
            _ => None,
        };
        self.upload_sessions = match (&self.drafts, &self.outbox_base) {
            (Some(drafts), Some(base)) if drafts.user_id() == user_id => Some(
                crate::upload_sessions::UploadSessions::new(drafts.shared_store(), user_id, base),
            ),
            _ => None,
        };
        if let Some(outbox) = &self.outbox {
            // A `sending` entry may have been interrupted by a crash: it is
            // unknown whether the server received it, so it becomes `queued`
            // again and is replayed with the SAME ackId (idempotent).
            if let Err(error) = outbox.restore_after_restart() {
                eprintln!("{error}");
                self.not_kept();
            }
        }
    }

    /// Refusal shown when the durable queue cannot take a send (full or
    /// storage unavailable). Content-free by design.
    fn outbox_refused() -> String {
        i18n::t(Msg::OutboxRefused).to_string()
    }

    /// Persist new channel sends before they are dispatched (fail closed on a
    /// full queue or a storage failure). While offline the send is HELD: the
    /// entry stays `queued` and the reconnect replay dispatches it with the
    /// same ackId (web parity: `dispatchSend` never emits while disconnected).
    /// Returns the commands to keep and whether a send was refused (storage).
    fn queue_channel_sends(&mut self, cmds: Vec<Command>, submitted: &str) -> (Vec<Command>, bool) {
        let online = self.state.conn == Some(ConnState::Online);
        let (mut refused, mut failed) = (false, false);
        let mut kept = Vec::with_capacity(cmds.len());
        for cmd in cmds {
            let Command::Send {
                server_id,
                channel_id,
                content,
                ack_id,
                reply_to,
            } = &cmd
            else {
                kept.push(cmd);
                continue;
            };
            match &self.outbox {
                None if self.outbox_base.is_some() => {
                    // The outbox was requested but its store is unavailable:
                    // never send without durability.
                    self.state.fail_send(ack_id, &Self::outbox_refused());
                    refused = true;
                }
                None => kept.push(cmd),
                Some(outbox) => match self
                    .drafts
                    .as_ref()
                    .expect("outbox uses the draft store")
                    .snapshot(server_id, channel_id, now_ms())
                    .map_err(|_| "draft revision unavailable".to_owned())
                    .and_then(|draft| {
                        outbox.queue_with(
                            server_id,
                            channel_id,
                            content,
                            ack_id,
                            now_ms(),
                            More {
                                draft: draft.as_ref().filter(|draft| draft.text == submitted),
                                reply_to: reply_to.as_deref(),
                            },
                        )
                    }) {
                    Ok(()) => {
                        if online && outbox.mark_sending(ack_id, now_ms()) {
                            kept.push(cmd);
                        }
                        // Held offline: the entry is queued; the reconnect
                        // replay owns its dispatch.
                    }
                    Err(error) => {
                        eprintln!("{error}");
                        failed = true;
                        self.state.fail_send(ack_id, &Self::outbox_refused());
                        refused = true;
                    }
                },
            }
        }
        // A queue that is merely full reads well.
        if failed && self.outbox.as_ref().is_some_and(|o| o.read().is_err()) {
            self.not_kept();
        }
        (kept, refused)
    }

    /// A user retry re-dispatches with the SAME ackId. An entry the queue
    /// refused earlier was never persisted, so the retry persists it FIRST —
    /// a full queue or a failed store must refuse the retry too, never bypass
    /// durability. Offline the retry is held for the reconnect replay.
    fn retry_channel_sends(&mut self, cmds: Vec<Command>) -> Vec<Command> {
        let online = self.state.conn == Some(ConnState::Online);
        let mut kept = Vec::with_capacity(cmds.len());
        for cmd in cmds {
            let Command::Send {
                server_id,
                channel_id,
                content,
                ack_id,
                reply_to,
            } = &cmd
            else {
                kept.push(cmd);
                continue;
            };
            match &self.outbox {
                None if self.outbox_base.is_some() => {
                    self.state.fail_send(ack_id, &Self::outbox_refused());
                }
                None => kept.push(cmd),
                Some(outbox) => {
                    let known = outbox
                        .read()
                        .is_ok_and(|entries| entries.iter().any(|entry| entry.ack_id() == ack_id));
                    if !known
                        && outbox
                            .queue_with(
                                server_id,
                                channel_id,
                                content,
                                ack_id,
                                now_ms(),
                                More {
                                    reply_to: reply_to.as_deref(),
                                    ..More::default()
                                },
                            )
                            .is_err()
                    {
                        self.state.fail_send(ack_id, &Self::outbox_refused());
                        continue;
                    }
                    outbox.mark_queued(ack_id);
                    if online && outbox.mark_sending(ack_id, now_ms()) {
                        kept.push(cmd);
                    }
                }
            }
        }
        kept
    }

    /// The signed-in account's encrypted channel outbox (tests, diagnostics).
    pub fn upload_sessions(&self) -> Option<&crate::upload_sessions::UploadSessions> {
        self.upload_sessions.as_ref()
    }

    /// Row count of the virtualised text-channel list (tests/diagnostics).
    pub fn channel_list_item_count(&self) -> usize {
        self.channel_list.state.item_count()
    }

    pub fn channel_outbox(&self) -> Option<&ChannelOutbox> {
        self.outbox.as_ref()
    }

    /// Retry a failed channel send by ack id with the SAME ackId (the retry
    /// button's handler; a11y intents and tests drive the same path).
    pub fn retry_channel(&mut self, ack_id: &str, cx: &mut Context<Self>) {
        self.act(|s| s.retry(ack_id), cx);
    }

    /// Explicitly cancel a pending/failed upload (terminal): drops its row and session
    /// and removes the durable record, so recovery will not resurrect it.
    pub fn cancel_upload(&mut self, ack_id: &str, cx: &mut Context<Self>) {
        let cancelled = self.state.cancel_pending_upload(ack_id);
        if cancelled && let Some(sessions) = &self.upload_sessions {
            sessions.remove(ack_id);
        }
        cx.notify();
    }

    /// Replay queued sends after (re)connect: one immediately, then one per
    /// second, in queue order (P7 B1: never a burst). Single replay owner;
    /// already-acked or in-flight entries are skipped by their state.
    fn start_outbox_replay(&mut self, cx: &mut Context<Self>) {
        if self.state.conn != Some(ConnState::Online) {
            return;
        }
        if self.outbox_replaying {
            self.outbox_replay_pending = true;
            return;
        }
        let Some(outbox) = &self.outbox else { return };
        let Ok(entries) = outbox.replayable() else {
            return;
        };
        if entries.is_empty() {
            return;
        }
        let ack_ids: Vec<_> = entries
            .into_iter()
            .map(|entry| entry.ack_id().to_owned())
            .collect();
        let epoch = self.outbox_epoch;
        self.outbox_replaying = true;
        cx.spawn(async move |this, cx| {
            for ack_id in ack_ids {
                let sent = this
                    .update(cx, |view, cx| {
                        if view.outbox_epoch != epoch
                            || view.state.conn != Some(ConnState::Online)
                            || view.commands.is_closed()
                        {
                            return false;
                        }
                        let Some(outbox) = &view.outbox else {
                            return false;
                        };
                        let Ok(entries) = outbox.replayable() else {
                            return false;
                        };
                        let Some(entry) = entries.iter().find(|entry| entry.ack_id() == ack_id)
                        else {
                            return false;
                        };
                        if !outbox.mark_sending(entry.ack_id(), now_ms()) {
                            return false;
                        }
                        let cmd = Command::Send {
                            server_id: entry.server_id().to_owned(),
                            channel_id: entry.channel_id().to_owned(),
                            content: entry.content().to_owned(),
                            ack_id: entry.ack_id().to_owned(),
                            reply_to: crate::outbox::reply_to(entry).map(str::to_owned),
                        };
                        view.dispatch(vec![cmd], cx);
                        true
                    })
                    .unwrap_or(false);
                if sent {
                    cx.background_executor()
                        .timer(std::time::Duration::from_millis(
                            crate::outbox::REPLAY_SPACING_MS,
                        ))
                        .await;
                }
            }
            let _ = this.update(cx, |view, cx| {
                if view.outbox_epoch == epoch {
                    view.outbox_replaying = false;
                    if std::mem::take(&mut view.outbox_replay_pending) {
                        view.start_outbox_replay(cx);
                    }
                }
            });
        })
        .detach();
    }

    fn save_draft(&mut self, cx: &mut Context<Self>) {
        let ids = self.current_ids();
        self.save_draft_for(&ids, cx);
    }

    fn save_draft_for(&mut self, ids: &(Option<String>, Option<String>), cx: &mut Context<Self>) {
        if let (Some(d), (Some(s), Some(c))) = (&self.drafts, ids) {
            let text = self.composer.read(cx).text().to_string();
            if self.draft_read_failed && text.is_empty() {
                return;
            }
            match d.save(s, c, &text, now_ms()) {
                Ok(()) => self.kept_again(),
                Err(_) => self.not_kept(),
            }
        }
    }

    fn restore_draft(&mut self, cx: &mut Context<Self>) {
        self.draft_read_failed = false;
        let restored = match (&self.drafts, self.current_ids()) {
            (Some(drafts), (Some(server), Some(channel))) => {
                match drafts.snapshot(&server, &channel, now_ms()) {
                    Ok(Some(draft)) => {
                        if let Some(entry) = self
                            .outbox
                            .as_ref()
                            .and_then(|outbox| outbox.accepted_draft(&server, &channel, &draft))
                        {
                            if drafts.clear_accepted_revision(&entry, now_ms()).is_err() {
                                self.draft_read_failed = true;
                            }
                            String::new()
                        } else {
                            draft.text
                        }
                    }
                    Ok(None) => String::new(),
                    Err(_) => {
                        self.draft_read_failed = true;
                        String::new()
                    }
                }
            }
            _ => String::new(),
        };
        self.composer.update(cx, |f, cx| {
            f.model.reset(&restored); // no undo across channels
            cx.notify();
        });
    }

    /// Keep the virtual lists in step with the logs without losing the scroll anchor: only rows
    /// that were added, removed or changed (edit, reaction, delivery, image) are spliced; a reset
    /// happens only when another channel or conversation is shown (`messaging::list_plan`).
    pub(crate) fn sync_list(&mut self) {
        let key = match &self.state.inbox.selected {
            Some(ConvKey::Dm(id)) => Some(format!("dm:{id}")),
            Some(ConvKey::Group(id)) => Some(format!("gdm:{id}")),
            None => self
                .state
                .selected_channel
                .as_ref()
                .map(|c| format!("ch:{c}")),
        };
        self.find_fresh(key.as_deref());
        let fresh = self.fresh.as_ref().filter(|f| f.key == key);
        let fresh = fresh.and_then(|f| f.row.as_deref());
        let rows = self
            .state
            .current_log()
            .map(|l| {
                (0..l.rows.len())
                    .map(|i| fingerprint(l, i, &self.images, &self.state.notes, fresh))
                    .collect()
            })
            .unwrap_or_default();
        self.main_list.sync(key, rows);
        if let Some(at) = self.state.sought() {
            self.main_list.state.scroll_to_reveal_item(at);
        }
        let pane = self.state.inbox.thread.as_ref();
        let tkey = pane.map(|p| {
            format!(
                "th:{}:{}",
                p.root_id,
                p.thread.as_ref().map(|t| t.id.as_str()).unwrap_or("")
            )
        });
        let trows = pane
            .map(|p| {
                (0..p.log.rows.len())
                    .map(|i| fingerprint(&p.log, i, &self.images, &self.state.notes, None))
                    .collect()
            })
            .unwrap_or_default();
        self.thread_list.sync(tkey, trows);
        // Text-channel sidebar (virtualised): keyed by server so switching servers resets;
        // fingerprint covers name + effective unread + selection (everything the row paints).
        let ckey = self
            .state
            .selected_server
            .as_ref()
            .map(|s| format!("srv:{s}"));
        let side = match &self.state.selected_server {
            Some(server) => shell::side_rows(&self.state, server),
            None => vec![],
        };
        let server = self.state.selected_server.as_deref().unwrap_or_default();
        let text = self.state.text_channels(server);
        let spoken = self.state.voice_channels(server);
        let at_home = self.state.inbox.selected.is_some();
        let crows: Vec<Rendered> = (side.iter())
            .map(|row| {
                let channel = match row.item {
                    Some(shell::SideItem::Text(i)) => text.get(i),
                    Some(shell::SideItem::Voice(i)) => spoken.get(i),
                    None => None,
                };
                let heading = row.heading.as_ref();
                let id = match channel {
                    Some(c) => c.id.clone(),
                    None => heading.map(|h| h.key.clone()).unwrap_or_default(),
                };
                let selected = !at_home && self.state.selected_channel.as_ref() == Some(&id);
                let unread = self.state.channel_unread.get(&id).copied();
                let name = channel.map(|c| (&c.name, &c.kind, c.age_limited()));
                Rendered::new(&id, (name, row, unread, selected))
            })
            .collect();
        self.shell.side = side;
        self.channel_list.sync(ckey, crows);
    }

    /// Pick a file and attach it to the selected channel (upload + file message).
    fn pick_attachment(&mut self, cx: &mut Context<Self>) {
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: None,
        });
        cx.spawn(async move |this, cx| {
            let Ok(Ok(Some(paths))) = paths.await else {
                return;
            };
            let Some(path) = paths.into_iter().next() else {
                return;
            };
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            // Never read the file here: pre-flight by metadata size, upload streams from disk.
            let size = std::fs::metadata(&path).map(|m| m.len()).ok();
            this.update(cx, |v, cx| {
                match size {
                    Some(size) => {
                        let cmds = v
                            .state
                            .attach_file_path(&name, path.clone(), size, now_ms());
                        v.dispatch(cmds, cx);
                    }
                    None => {
                        v.state.inbox.notice =
                            Some(format!("{name}: {}", i18n::t(Msg::FileUnreadable)))
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Put an edit into the composer (own channel messages only, see `AppState::begin_edit`).
    fn begin_edit(&mut self, row_id: &str, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(text) = self.state.begin_edit(row_id) {
            self.composer.update(cx, |f, cx| f.set_text(&text, cx));
            window.focus(&self.composer.read(cx).focus_handle(cx));
        }
        cx.notify();
    }

    /// The next message answers this one. What was written stays; an edit is given up.
    pub(crate) fn begin_answer(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let was_editing = self.state.inbox.editing.is_some();
        if self.state.begin_answer(id) {
            if was_editing {
                self.composer.update(cx, |f, cx| f.set_text("", cx));
            }
            window.focus(&self.composer.read(cx).focus_handle(cx));
        }
        cx.notify();
    }

    /// Whom the next message answers, above the field.
    fn answer_bar(&self, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let quote = self.state.answering()?;
        let words = match quote.words.as_str() {
            "" => i18n::t(Msg::QuoteFile),
            words => words,
        };
        let look = div()
            .flex()
            .items_center()
            .gap_2()
            .mx_4()
            .px_2()
            .py_1()
            .text_size(kit::text(kit::LABEL))
            .text_color(theme::rgb(theme::MUTED))
            .child(icons::icon(Icon::Reply, 15., theme::rgb(theme::MENTION)))
            .child(div().flex_none().child(i18n::t(Msg::Answering)))
            .child(
                div()
                    .flex_none()
                    .max_w(px(160.))
                    .truncate()
                    .text_color(theme::rgb(theme::TEXT))
                    .child(quote.name.clone()),
            )
            .child(div().flex_1().min_w_0().truncate().child(words.to_string()))
            .child(icons::icon(Icon::Close, 13., theme::rgb(theme::MUTED)));
        let press = Press::new("answer-banner", i18n::t(Msg::AnswerCancel).to_string());
        Some(
            self.press(look, press, cx, |v, _, cx| {
                v.state.cancel_answer();
                cx.notify();
            })
            .into_any_element(),
        )
    }

    pub(crate) fn act(
        &mut self,
        f: impl FnOnce(&mut AppState) -> Vec<Command>,
        cx: &mut Context<Self>,
    ) {
        let cmds = f(&mut self.state);
        let cmds = self.retry_channel_sends(cmds);
        self.dispatch(cmds, cx);
    }

    /// Open a conversation in the main list (the channel draft is saved first).
    pub(crate) fn select_conversation(&mut self, key: ConvKey, cx: &mut Context<Self>) {
        let conversation = self.state.inbox.convs.iter().find(|c| c.key == key);
        let unread = conversation.map_or(0, |c| c.unread as usize);
        let list = match &key {
            ConvKey::Dm(id) => format!("dm:{id}"),
            ConvKey::Group(id) => format!("gdm:{id}"),
        };
        self.mark_fresh(list, unread);
        self.navigate(move |s| s.select_conversation(&key), cx);
    }

    /// Remember where the unread messages begin in what is about to be opened.
    fn mark_fresh(&mut self, key: String, unread: usize) {
        let same = self
            .fresh
            .as_ref()
            .is_some_and(|f| f.key.as_ref() == Some(&key));
        if unread == 0 && same {
            return;
        }
        let log = match key.split_once(':') {
            Some(("dm", id)) => self.state.inbox.logs.get(&ConvKey::Dm(id.into())),
            Some(("gdm", id)) => self.state.inbox.logs.get(&ConvKey::Group(id.into())),
            Some((_, id)) => self.state.logs.get(id),
            None => None,
        };
        let last = log.and_then(|l| l.rows.last()).map(|r| r.id.clone());
        self.fresh = (unread > 0).then_some(Fresh {
            key: Some(key),
            unread,
            last,
            row: None,
        });
    }

    /// The history has come: which message was the first new one?
    fn find_fresh(&mut self, open: Option<&str>) {
        let Some(fresh) = self.fresh.as_ref() else {
            return;
        };
        if fresh.row.is_some() || fresh.key.as_deref() != open {
            return;
        }
        let Some(log) = self.state.current_log() else {
            return;
        };
        let known = |id: &String| log.rows.iter().position(|r| r.id == *id);
        let from = match fresh.last.as_ref().and_then(known) {
            Some(at) => at + 1,
            None => log.rows.len().saturating_sub(fresh.unread),
        };
        let new = log.rows.iter().skip(from);
        let first = new
            .map(|r| &r.id)
            .find(|id| !self.state.is_own(id))
            .cloned();
        if first.is_some()
            && let Some(fresh) = &mut self.fresh
        {
            fresh.row = first;
        }
    }

    /// The draft slot of what the composer writes to: drafts belong to channels; a conversation
    /// has none (its text is not mixed into the channel's draft).
    fn current_ids(&self) -> (Option<String>, Option<String>) {
        if self.state.inbox.selected.is_some() {
            return (None, None);
        }
        (
            self.state.selected_server.clone(),
            self.state.selected_channel.clone(),
        )
    }

    fn clear_draft(&mut self) {
        if let (Some(d), (Some(s), Some(c))) = (&self.drafts, self.current_ids()) {
            let _ = d.clear(&s, &c);
        }
    }

    /// Channel/server switches go through here: save the composer draft for the channel being
    /// left (encrypted, bridge-core), restore the draft of the channel being entered.
    pub(crate) fn navigate(
        &mut self,
        f: impl FnOnce(&mut AppState) -> Vec<Command>,
        cx: &mut Context<Self>,
    ) {
        let before = self.current_ids();
        self.save_draft_for(&before, cx);
        let cmds = f(&mut self.state);
        if self.current_ids() != before {
            self.restore_draft(cx);
        }
        self.dispatch(cmds, cx);
        let due = self.state.social_due();
        self.dispatch(due, cx);
        self.clear_used_fields(cx);
    }

    pub(crate) fn open_saved(&mut self, id: &str, cx: &mut Context<Self>) {
        self.navigate(|s| s.open_saved(id), cx);
        cx.notify();
    }

    pub fn select_channel(&mut self, id: &str, cx: &mut Context<Self>) {
        let id = id.to_string();
        self.shell.home = false;
        let unread = self.state.channel_unread.get(&id).copied().unwrap_or(0);
        self.mark_fresh(format!("ch:{id}"), unread as usize);
        self.navigate(move |s| s.select_channel(&id), cx);
    }

    pub fn select_server(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.state.selected_server.as_deref() != Some(id) {
            self.clear_moderation_inputs(cx);
        }
        let id = id.to_string();
        self.navigate(move |s| s.select_server(&id), cx);
    }

    fn step_server(&mut self, delta: isize, cx: &mut Context<Self>) {
        let ids: Vec<String> = self.state.servers.iter().map(|s| s.id.clone()).collect();
        if ids.is_empty() {
            return;
        }
        let cur = self
            .state
            .selected_server
            .as_ref()
            .and_then(|s| ids.iter().position(|i| i == s))
            .unwrap_or(0) as isize;
        let next = ids[(cur + delta).rem_euclid(ids.len() as isize) as usize].clone();
        self.select_server(&next, cx);
    }

    pub fn handle_a11y(
        &mut self,
        req: gpui::accessibility::accesskit::ActionRequest,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let intent = a11y::interpret(&req, self);
        // An AT focus request means "keyboard input goes here next". Moving GPUI's internal focus
        // is not enough when the OS window is inactive: the compositor routes keys to the active
        // window only (WSLg run d: composer reported `focused`, Enter never arrived). So the
        // window is activated as well, as a click on it would.
        if matches!(
            intent,
            a11y::Intent::FocusComposer
                | a11y::Intent::FocusChannels
                | a11y::Intent::FocusMessages
                | a11y::Intent::FocusThread
                | a11y::Intent::FocusChessSquare(_)
                | a11y::Intent::FocusChessControl(_)
                | a11y::Intent::FocusDrawActivity
                | a11y::Intent::FocusControl(_)
                | a11y::Intent::FocusControlPad
                | a11y::Intent::FocusWorld(_)
                | a11y::Intent::FocusWorldWalk
                | a11y::Intent::FocusModerationConfirm(_)
                | a11y::Intent::Press(press::Intent::Focus(_))
                | a11y::Intent::FocusRow(..)
                | a11y::Intent::Form(forms::Intent::FocusField(_) | forms::Intent::FocusButton(_))
        ) && !window.is_window_active()
        {
            window.activate_window();
        }
        match intent {
            a11y::Intent::Form(intent) => self.form_intent(intent, window, cx),
            a11y::Intent::Press(intent) => self.press_intent(intent, window, cx),
            a11y::Intent::FocusRow(in_thread, at) => {
                self.set_cursor(in_thread, at, None, window, cx)
            }
            a11y::Intent::FocusComposer => window.focus(&self.composer.read(cx).focus_handle(cx)),
            a11y::Intent::FocusChannels => window.focus(&self.channels_focus),
            a11y::Intent::FocusMessages => window.focus(&self.messages_focus),
            a11y::Intent::FocusThread => window.focus(&self.thread_focus),
            a11y::Intent::ScrollToThreadMessage(index) => {
                self.thread_list.state.scroll_to_reveal_item(index)
            }
            a11y::Intent::ScrollToMessage(index) => self.list_state.scroll_to_reveal_item(index),
            a11y::Intent::SelectChannel(id) => self.select_channel(&id, cx),
            a11y::Intent::SelectServer(id) => self.select_server(&id, cx),
            a11y::Intent::JoinVoice(id) => {
                let cmds = self.state.join_voice(&id);
                self.dispatch(cmds, cx);
            }
            a11y::Intent::LeaveVoice => {
                let cmds = self.state.leave_voice();
                self.dispatch(cmds, cx);
            }
            a11y::Intent::ToggleMute => {
                let c = self.state.toggle_mute();
                self.dispatch(c, cx);
            }
            a11y::Intent::ToggleDeafen => {
                let c = self.state.toggle_deafen();
                self.dispatch(c, cx);
            }
            a11y::Intent::TogglePushToTalk => {
                let c = self.state.toggle_push_to_talk();
                self.dispatch(c, cx);
            }
            a11y::Intent::SetComposerText(t) => {
                self.composer.update(cx, |f, cx| f.set_text(&t, cx))
            }
            a11y::Intent::InsertComposerText(t) => self
                .composer
                .update(cx, |f, cx| f.replace_selection(&t, cx)),
            a11y::Intent::FocusChessSquare(index) => {
                self.chess_cursor = index;
                window.focus(&self.chess_board_focus);
            }
            a11y::Intent::FocusChessControl(control) => {
                window.focus(&self.chess_control_focus[control as usize])
            }
            a11y::Intent::ActivateChessSquare(index) => {
                self.activate_chess_square(index, window, cx)
            }
            a11y::Intent::ActivateChessControl(control) => {
                self.activate_chess_control(control, window, cx)
            }
            a11y::Intent::FocusControl(slot) => window.focus(&self.control_focus[slot]),
            a11y::Intent::FocusControlPad => window.focus(&self.control_pad_focus),
            a11y::Intent::ActivateControl(slot) => self.activate_control(slot, cx),
            a11y::Intent::FocusWorld(slot) => window.focus(&self.world_focus[slot]),
            a11y::Intent::FocusWorldWalk => window.focus(&self.world_walk_focus),
            a11y::Intent::ActivateWorld(slot) => {
                // As with the mouse: a key that is asked for goes to this button.
                window.focus(&self.world_focus[slot]);
                self.activate_world(slot, cx)
            }
            a11y::Intent::FocusDrawActivity => window.focus(&self.draw_activity_focus),
            a11y::Intent::FocusModerationConfirm(confirm) => {
                if confirm {
                    window.focus(&self.moderation_confirm_focus);
                } else {
                    window.focus(&self.moderation_cancel_focus);
                }
            }
            a11y::Intent::ActivateModerationConfirm(confirm) => {
                self.finish_moderation_confirmation(confirm, cx);
            }
            a11y::Intent::None => {}
        }
        cx.notify();
    }

    /// One virtualised text-channel row (sidebar): same paint as the former eager list,
    /// rendered only when visible in the uniform list.
    /// Open a panel, or close it when it is open.
    pub fn toggle_panel(&mut self, panel: Panel, cx: &mut Context<Self>) {
        self.state.toggle_panel(panel);
        if self.state.is_panel_open(panel) {
            if let Some(module) = modules::Module::of(panel) {
                self.used(module);
            }
            let server = self.state.selected_server.clone().unwrap_or_default();
            let cmds = match panel {
                Panel::None | Panel::Search | Panel::Appearance => vec![],
                Panel::Notifications => self.state.load_inbox("all"),
                Panel::NotificationPrefs => self.state.load_notification_prefs(&server),
                Panel::Moderation => {
                    let mut all = self.state.load_reports(&server);
                    all.extend(self.state.load_bans(&server));
                    all.extend(self.state.load_audit_log(&server, 50, 0));
                    all.extend(self.state.load_members());
                    all
                }
                Panel::Members => self.state.load_members(),
                Panel::Roles => {
                    self.write_role(None, cx);
                    let mut all = self.state.load_roles(&server);
                    all.extend(self.state.load_reaction_roles());
                    all.extend(self.state.load_members());
                    all
                }
                Panel::AutoMod => {
                    // A rule can leave roles alone.
                    let mut all = self.state.load_automod(&server);
                    all.extend(self.state.load_roles(&server));
                    all
                }
                Panel::Community => self.state.load_community(),
                Panel::Portability => self.state.load_portability(),
                Panel::Friends => self.state.load_friends(),
                Panel::Pins => self.state.load_pins(),
                Panel::Sealed => {
                    self.ask_sealed(None, cx);
                    self.state.refresh_sealed()
                }
                Panel::Saved => self.state.load_saved(),
                Panel::Pages => self.state.open_pages(now_ms() as i64),
                Panel::Polls => self.state.open_polls(now_ms() as i64),
                Panel::Games => self.state.open_games(),
                Panel::Servers => {
                    self.write_server(None, cx);
                    vec![]
                }
                Panel::Groups => {
                    let commands = self.state.open_groups();
                    self.fill_now(cx);
                    commands
                }
                Panel::Profile => self.state.open_profile(),
                Panel::Stickers | Panel::Sounds => {
                    let commands = self.state.open_assets(now_ms() as i64);
                    self.fill_now(cx);
                    commands
                }
                Panel::Bots => {
                    let commands = self.state.open_bots(now_ms() as i64);
                    self.fill_now(cx);
                    commands
                }
                Panel::Marketplace => {
                    let commands = self.state.open_packages(now_ms() as i64);
                    self.fill_now(cx);
                    commands
                }
                Panel::Center => self.open_center(cx),
                Panel::Appeals => {
                    let commands = self.state.open_appeals(now_ms() as i64);
                    self.fill_now(cx);
                    commands
                }
                Panel::Security => {
                    let commands = self.state.open_security(now_ms() as i64);
                    self.fill_now(cx);
                    commands
                }
                Panel::Events => {
                    self.write_event(None, cx);
                    self.state.open_events(now_ms() as i64)
                }
                Panel::Later => {
                    self.offer_later_time(cx);
                    self.state.open_later(now_ms() as i64)
                }
            };
            self.dispatch(cmds, cx);
        }
        cx.notify();
    }

    pub(crate) fn row_list(&self, in_thread: bool) -> &ListState {
        if in_thread {
            &self.thread_list.state
        } else {
            &self.list_state
        }
    }
}

impl Focusable for ClientView {
    fn focus_handle(&self, cx: &App) -> FocusHandle {
        self.composer.read(cx).focus_handle(cx)
    }
}

impl ClientView {
    /// Send the sign-in form. The password field is cleared whatever happens, so the secret
    /// stays in the UI only while it is being typed.
    pub fn submit_sign_in(&mut self, cx: &mut Context<Self>) {
        let user = self.sign_in_user.read(cx).text().to_string();
        let password = self.sign_in_password.read(cx).text().to_string();
        self.sign_in_password
            .update(cx, |f, cx| f.clear_submitted_text(cx));
        if let Some(cmd) = self.state.submit_sign_in(&user, &password) {
            self.dispatch(vec![cmd], cx);
        }
        cx.notify();
    }

    /// Send the second-factor code; the field is cleared either way.
    pub fn submit_two_factor(&mut self, cx: &mut Context<Self>) {
        let code = self.sign_in_code.read(cx).text().to_string();
        self.sign_in_code
            .update(cx, |f, cx| f.clear_submitted_text(cx));
        if let Some(cmd) = self.state.submit_two_factor(&code) {
            self.dispatch(vec![cmd], cx);
        }
        cx.notify();
    }

    pub(crate) fn pair_device(&mut self, cx: &mut Context<Self>) {
        if let Some(cmd) = self.state.pair_device() {
            self.dispatch(vec![cmd], cx);
        }
        cx.notify();
    }

    pub fn cancel_two_factor(&mut self, cx: &mut Context<Self>) {
        self.sign_in_code
            .update(cx, |f, cx| f.clear_submitted_text(cx));
        if let Some(cmd) = self.state.cancel_two_factor() {
            self.dispatch(vec![cmd], cx);
        }
        cx.notify();
    }

    fn main_view(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let this = cx.entity();
        let map = self.bounds.clone();
        let has_board = self
            .state
            .chess
            .as_ref()
            .is_some_and(|chess| chess.game.is_some());
        let focused_control_removed = ChessControl::ALL.into_iter().any(|control| {
            self.chess_control_focus[control as usize].is_focused(window)
                && !control.visible(&self.state)
        });
        if focused_control_removed || (!has_board && self.chess_board_focus.is_focused(window)) {
            if has_board {
                window.focus(&self.chess_board_focus);
            } else {
                window.focus(&self.composer.read(cx).focus_handle(cx));
            }
        }
        let offered: Vec<usize> = control_ui::items(i18n::locale(), &self.state)
            .iter()
            .map(|i| i.slot)
            .collect();
        let control_gone = (self.control_pad_focus.is_focused(window)
            && self.state.control.controlling().is_none())
            || self
                .control_focus
                .iter()
                .enumerate()
                .any(|(slot, focus)| focus.is_focused(window) && !offered.contains(&slot));
        let offered: Vec<usize> = crate::world_ui::items(i18n::locale(), &self.state)
            .iter()
            .map(|i| i.slot)
            .collect();
        let mut world_buttons = self.world_focus.iter().enumerate();
        let world_gone = (self.world_walk_focus.is_focused(window) && self.state.world.is_none())
            || world_buttons
                .any(|(slot, focus)| focus.is_focused(window) && !offered.contains(&slot));
        if control_gone || world_gone {
            window.focus(&self.composer.read(cx).focus_handle(cx));
        }
        let messages_focused = self.messages_focus.is_focused(window);
        let thread_focused = self.thread_focus.is_focused(window);
        let messages = {
            let this = this.clone();
            list(self.list_state.clone(), move |ix, _, cx| {
                this.update(cx, |v, cx| v.row_element(ix, Pane::Main, cx))
            })
        };
        // ── thread side pane ──
        let thread_pane = self.state.inbox.thread.as_ref().map(|p| {
            let title = match (&p.thread, &p.error) {
                (_, Some(e)) => i18n::tf(Msg::ThreadOpenFailed, &[("error", e)]),
                (Some(t), None) if t.name.is_empty() => i18n::t(Msg::ThreadTitle).to_string(),
                (Some(t), None) => t.name.clone(),
                (None, None) => i18n::t(Msg::ThreadOpening).to_string(),
            };
            let target_thread = self.state.inbox.target == ComposerTarget::Thread;
            let thread_list = {
                let this = this.clone();
                list(self.thread_list.state.clone(), move |ix, _, cx| {
                    this.update(cx, |v, cx| v.row_element(ix, Pane::Thread, cx))
                })
            };
            div()
                .w(px(340.))
                .h_full()
                .flex()
                .flex_col()
                .border_l(kit::line())
                .border_color(theme::rgb(theme::LINE))
                .bg(kit::ground(theme::CHAT))
                .child(
                    shell::pane_head(Icon::Message, title)
                        .child(self.icon_button(
                            Press::new("thread-close", i18n::t(Msg::Close)),
                            Icon::Close,
                            false,
                            cx,
                            |v, _, cx| v.act(|s| s.close_thread(), cx),
                        ))
                        .border_b(kit::line())
                        .border_color(theme::rgb(theme::LINE)),
                )
                .child(
                    div()
                        .id("thread-list")
                        .key_context(CTX_THREAD)
                        .track_focus(&self.thread_focus)
                        .relative()
                        .flex_1()
                        .when(thread_focused, |d| {
                            d.border_1().border_color(theme::rgb(theme::CHOSEN_EDGE))
                        })
                        .on_action(cx.listener(|v, _: &ListUp, w, cx| {
                            if v.move_cursor(true, -1, w, cx) {
                                let cmds = v.state.load_older_thread();
                                v.dispatch(cmds, cx);
                            }
                        }))
                        .on_action(cx.listener(|v, _: &ListDown, w, cx| {
                            v.move_cursor(true, 1, w, cx);
                        }))
                        .on_action(cx.listener(|v, _: &RowLeft, _, cx| v.move_button(-1, cx)))
                        .on_action(cx.listener(|v, _: &RowRight, _, cx| v.move_button(1, cx)))
                        .on_action(cx.listener(|v, _: &ListActivate, w, cx| v.enter_row(w, cx)))
                        .on_action(cx.listener(|v, _: &ListPageUp, _, cx| {
                            v.thread_list.state.scroll_by(px(-400.));
                            cx.notify();
                        }))
                        .on_action(cx.listener(|v, _: &ListPageDown, _, cx| {
                            v.thread_list.state.scroll_by(px(400.));
                            cx.notify();
                        }))
                        .on_action(cx.listener(|v, _: &ListHome, _, cx| {
                            v.thread_list.state.scroll_to_reveal_item(0);
                            let cmds = v.state.load_older_thread();
                            v.dispatch(cmds, cx);
                        }))
                        .on_action(cx.listener(|v, _: &ListEnd, _, cx| {
                            let n = v.thread_list.state.item_count();
                            if n > 0 {
                                v.thread_list.state.scroll_to_reveal_item(n - 1);
                            }
                            cx.notify();
                        }))
                        .child(thread_list.size_full())
                        .child(a11y::track(a11y::THREAD_LIST.0, &self.bounds)),
                )
                .children((!target_thread).then(|| {
                    let name = i18n::t(Msg::ComposerTargetThread);
                    let press = Press::new("thread-target", name);
                    let look = kit::button(name, kit::Look::Soft);
                    div().p_3().flex().justify_center().child(self.press(
                        look,
                        press,
                        cx,
                        |v, window, cx| {
                            v.state.set_composer_target(true);
                            window.focus(&v.composer.focus_handle(cx));
                            cx.notify();
                        },
                    ))
                }))
        });
        let in_forum = self.state.forum_channel().is_some();
        let render_list = messages;
        let list = div()
            .id("message-list")
            .key_context(if in_forum { CTX_FORUM } else { CTX_MESSAGES })
            .track_focus(&self.messages_focus)
            .relative()
            .flex_1()
            .border_1()
            .when(messages_focused, |d| {
                d.border_color(theme::rgb(theme::CHOSEN_EDGE))
            })
            .on_action(cx.listener(|v, _: &ListUp, w, cx| {
                if v.move_cursor(false, -1, w, cx) {
                    let cmds = v.state.load_older();
                    v.dispatch(cmds, cx);
                }
            }))
            .on_action(cx.listener(|v, _: &ListDown, w, cx| {
                v.move_cursor(false, 1, w, cx);
            }))
            .on_action(cx.listener(|v, _: &RowLeft, _, cx| v.move_button(-1, cx)))
            .on_action(cx.listener(|v, _: &RowRight, _, cx| v.move_button(1, cx)))
            .on_action(cx.listener(|v, _: &ListActivate, w, cx| v.enter_row(w, cx)))
            .on_action(cx.listener(|v, _: &ListPageUp, _, cx| {
                v.scroll_main(-400., cx);
            }))
            .on_action(cx.listener(|v, _: &ListPageDown, _, cx| {
                v.scroll_main(400., cx);
            }))
            .on_action(cx.listener(|v, _: &ListHome, _, cx| {
                v.list_state.scroll_to_reveal_item(0);
                let cmds = v.state.load_older();
                v.dispatch(cmds, cx);
            }))
            .on_action(cx.listener(|v, _: &ListEnd, _, cx| {
                let n = v.list_state.item_count();
                if n > 0 {
                    v.list_state.scroll_to_reveal_item(n - 1);
                }
                cx.notify();
            }))
            .map(|d| {
                if in_forum {
                    d.child(self.forum_view(cx))
                } else {
                    d.child(render_list.size_full())
                        .children(self.empty_conversation())
                }
            })
            .child(a11y::track(a11y::MESSAGES.0, &map));
        let notice = self.state.inbox.notice.clone();
        let editing = self.state.inbox.editing.is_some();
        self.tidy_overlay(window, cx);
        self.mind_picker(window, cx);
        let videos = self.videos(window, cx);
        // Warnings, the call and the voice channel stay: they are above the pictures.
        let only = self.only_pictures();
        let sidebar = (self.sidebar_shown(window) && !only).then(|| self.sidebar(window, cx));
        // The card of the voice channel stays in reach without the sidebar.
        let voice = if sidebar.is_none() {
            self.voice_card(true, cx)
        } else {
            None
        };
        let call_media = self.call_media(cx);
        let playing: Vec<gpui::AnyElement> = [
            self.stage_panel(cx),
            self.control_panel(window, cx),
            self.chess_panel(window, cx).map(|p| p.into_any_element()),
            self.draw_panel(window, cx).map(|p| p.into_any_element()),
            self.draw_activity_panel(window, cx)
                .map(|p| p.into_any_element()),
            self.watch_panel(cx).map(|p| p.into_any_element()),
            self.world_panel(window, cx),
        ]
        .into_iter()
        .flatten()
        .collect();
        let playing = (!playing.is_empty()).then(|| {
            div()
                .id("activities")
                .flex_none()
                .max_h(gpui::relative(0.68))
                .overflow_y_scroll()
                .border_b(kit::line())
                .border_color(theme::rgb(theme::LINE))
                .children(playing)
        });
        self.list_fonts(cx);
        let update = self.update_bar(cx);
        let settings = self.settings(window, cx);
        let aside = self.aside(window, cx).filter(|_| !only);
        let main = div()
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .flex_col()
            .bg(kit::ground(theme::CHAT))
            .children((!only).then(|| self.header(window, cx)))
            .children(update)
            .children(self.trouble())
            .children(self.sealed_strip(cx))
            .children(self.unkept_bar(cx))
            .children(self.call_bar(cx))
            .children(call_media)
            .children(voice)
            .children(videos)
            .children(playing)
            .children((!only).then_some(list))
            .children(notice.map(|n| {
                let name = n;
                self.press(
                    div()
                        .px_4()
                        .text_size(kit::text(kit::LABEL))
                        .text_color(theme::rgb(theme::WARN))
                        .child(name.clone()),
                    Press::new("notice", name.clone()),
                    cx,
                    move |v, _, cx| {
                        v.state.inbox.notice = None;
                        cx.notify();
                    },
                )
            }))
            .when(editing, |d| {
                d.child({
                    let name = i18n::t(Msg::EditingBanner);
                    self.press(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .mx_4()
                            .px_2()
                            .py_1()
                            .text_size(kit::text(kit::LABEL))
                            .text_color(theme::rgb(theme::MUTED))
                            .child(icons::icon(Icon::Edit, 15., theme::rgb(theme::MENTION)))
                            .child(div().flex_1().min_w_0().child(name))
                            .child(icons::icon(Icon::Close, 13., theme::rgb(theme::MUTED))),
                        Press::new("edit-banner", name),
                        cx,
                        move |v, _, cx| {
                            if v.state.cancel_edit() {
                                v.composer.update(cx, |f, cx| f.set_text("", cx));
                            }
                            cx.notify();
                        },
                    )
                })
            })
            .children(self.answer_bar(cx).filter(|_| !only))
            .children(self.report_view(cx))
            .children(self.note_bar(cx))
            .children((!only).then(|| self.composer_bar(window, cx)));
        let place = appearance::picked;
        let root = self.root_keys(cx);
        let folded = self.state.layout.rail_hidden;
        let rail =
            |side: &str| (place(Pick::RAIL) == side && !only && !folded).then(|| self.rail(cx));
        let (mut sidebar, mut aside) = (sidebar, aside);
        let before = (place(Pick::SIDEBAR) == "left").then(|| sidebar.take());
        let aside_before = (place(Pick::ASIDE) == "left").then(|| aside.take());
        let middle = div()
            .relative()
            .flex_1()
            .min_h_0()
            .w_full()
            .flex()
            .children(rail("left"))
            .children(before.flatten())
            .children(aside_before.flatten())
            .child(main)
            .children(thread_pane.filter(|_| !only))
            .children(aside)
            .children(sidebar)
            .children(rail("right"));
        root.children(self.trial_bar(cx))
            .children(rail("top"))
            .child(middle)
            .children(rail("bottom"))
            .children(settings)
            .children(self.question(cx))
            .children(self.floating(window, cx))
            .children(self.overlay_view(window, cx))
            // Publish the accessibility tree after every tracked bound of this frame is known.
            .child(publish_tree(this))
    }

    fn update_bar(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        let version = self.state.update_ready.clone()?;
        let name = i18n::tf(Msg::UpdateRestart, &[("version", &version)]);
        let look = kit::button(name.clone(), kit::Look::Primary);
        let press = Press::new("update-restart", name);
        let button = self.press(look, press, cx, |v, _, cx| {
            v.state.restart_wanted = true;
            cx.quit();
        });
        Some(
            div()
                .flex_none()
                .flex()
                .px_4()
                .py_1()
                .bg(theme::rgb(theme::GOOD_BACK))
                .child(button),
        )
    }

    /// Where one writes, with everything that can go into a message.
    fn composer_bar(&self, window: &Window, cx: &Context<Self>) -> impl IntoElement {
        let original = kit::original();
        let focused = self.composer.focus_handle(cx).is_focused(window) && !original;
        let can_record =
            self.state.voice_message_to().is_some() && self.state.notes.draft.is_none();
        let adding = self.shell.overlay == Some(menu::Overlay::Compose);
        let picking = self.shell.overlay == Some(menu::Overlay::Emoji);
        let add = Press::new("compose-add", i18n::t(Msg::AddToMessage)).on(adding);
        let add = self.icon_button(add, Icon::Plus, adding, cx, |v, w, cx| {
            v.open_menu(menu::Overlay::Compose, w, cx)
        });
        let emoji = Press::new("compose-emoji", i18n::t(Msg::EmojiPick)).on(picking);
        let emoji = self.icon_button(emoji, Icon::Smile, picking, cx, |v, w, cx| {
            v.open_menu(menu::Overlay::Emoji, w, cx)
        });
        let record = can_record.then(|| {
            let press = Press::new("note-record", i18n::t(Msg::NoteRecord));
            self.icon_button(press, Icon::Mic, false, cx, |v, _, cx| {
                v.act(|s| s.record_note(), cx)
            })
        });
        let written = !self.composer.read(cx).text().trim().is_empty();
        let color = match (written, original) {
            (true, true) => theme::CHOSEN_EDGE,
            (true, false) => theme::STRONG,
            _ => theme::FAINT,
        };
        let send = Press::new("compose-send", i18n::t(Msg::SendNow));
        let send = self.signed_button(send, Icon::Send, color, false, cx, |v, _, cx| {
            v.composer.update(cx, |f, cx| f.request_submit(cx))
        });
        let send = send.when(written && !original, |d| d.bg(theme::rgb(theme::CHOSEN)));
        let adds = !self.compose_items().is_empty();
        let group = || div().flex().gap_1().py(px(3.));
        let add = adds.then_some(add);
        let (before, after) = match appearance::picked(Pick::COMPOSER) {
            "right" => {
                let all = group().children(add).child(emoji);
                (None, all.children(record).child(send))
            }
            "left" => {
                let all = group().children(add).child(emoji).children(record);
                (Some(all), group().child(send))
            }
            _ => {
                let after = group().child(emoji).children(record).child(send);
                (add.map(|add| group().child(add)), after)
            }
        };
        div()
            .flex_none()
            .px_4()
            .pb_4()
            .children(self.where_it_goes(cx))
            .child(
                div()
                    .flex()
                    .items_end()
                    .gap_1()
                    .p_1()
                    .rounded(kit::corner(kit::CARD))
                    .border_1()
                    .border_color(match focused {
                        true => kit::focus_line(),
                        false => theme::rgb(theme::LINE),
                    })
                    .bg(theme::rgb(theme::COMPOSER))
                    .children(before)
                    .child(
                        div()
                            .relative()
                            .flex_1()
                            .min_w_0()
                            .child(self.composer.clone())
                            .child(a11y::track(a11y::COMPOSER.0, &self.bounds)),
                    )
                    .child(after),
            )
    }

    /// Said above the composer while it does not write to what is in the middle of the window.
    fn where_it_goes(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        let pane = self.state.inbox.thread.as_ref()?;
        let forum = self.state.forum_channel().is_some();
        if self.state.inbox.target != ComposerTarget::Thread || forum {
            return None;
        }
        let name = pane.thread.as_ref().map(|t| t.name.as_str());
        let name = name.filter(|name| !name.is_empty());
        let name = name.unwrap_or(i18n::t(Msg::ThreadTitle));
        let words = i18n::tf(Msg::ComposerInThread, &[("name", name)]);
        let back = i18n::t(Msg::ComposerTargetChannel);
        let press = Press::new("thread-target", back);
        let look = kit::button(back, kit::Look::Soft).min_h(px(24.));
        let back = self.press(look, press, cx, |v, window, cx| {
            v.state.set_composer_target(false);
            window.focus(&v.composer.focus_handle(cx));
            cx.notify();
        });
        let words = kit::quiet(words).flex_1().min_w_0().truncate();
        Some(
            div()
                .flex()
                .items_center()
                .gap_2()
                .px_2()
                .pb_1()
                .child(icons::icon(Icon::Reply, 15., theme::rgb(theme::MENTION)))
                .child(words)
                .child(back),
        )
    }

    /// The window itself: what every key does in it.
    fn root_keys(&self, cx: &mut Context<Self>) -> gpui::Div {
        div()
            .key_context(CTX_ROOT)
            .size_full()
            .flex()
            .flex_col()
            .bg(theme::rgb(theme::GROUND))
            .text_color(theme::rgb(theme::TEXT))
            .text_size(kit::text(kit::WORDS))
            .when_some(appearance::worn().fonts[0].clone(), |d, font| {
                d.font_family(font)
            })
            .children(self.backdrop())
            .on_action(cx.listener(|_, _: &FocusNext, w, _| w.focus_next()))
            .on_action(cx.listener(|_, _: &FocusPrev, w, _| w.focus_prev()))
            .on_action(cx.listener(|v, _: &FocusComposer, w, cx| {
                // Escape also abandons a report, or an edit in progress (the composer is emptied,
                // nothing is sent).
                if v.state.active_panel.is_some_and(shell::in_settings) {
                    return v.close_panel(w, cx);
                }
                if v.only_pictures() {
                    return v.leave_full(w, cx);
                }
                if v.state.cancel_report() {
                    cx.notify();
                }
                if v.state.cancel_edit() {
                    v.composer.update(cx, |f, cx| f.set_text("", cx));
                    cx.notify();
                }
                if v.state.cancel_answer() {
                    cx.notify();
                }
                w.focus(&v.composer.read(cx).focus_handle(cx))
            }))
            .on_action(
                cx.listener(|v, _: &NextChannel, _, cx| v.navigate(|s| s.step_channel(1), cx)),
            )
            .on_action(
                cx.listener(|v, _: &PrevChannel, _, cx| v.navigate(|s| s.step_channel(-1), cx)),
            )
            .on_action(cx.listener(|v, _: &NextServer, _, cx| v.step_server(1, cx)))
            .on_action(cx.listener(|v, _: &ToggleMute, _, cx| {
                let c = v.state.toggle_mute();
                v.dispatch(c, cx);
            }))
            .on_action(cx.listener(|v, _: &ToggleDeafen, _, cx| {
                let c = v.state.toggle_deafen();
                v.dispatch(c, cx);
            }))
            .on_action(cx.listener(|v, _: &TogglePushToTalk, _, cx| {
                let c = v.state.toggle_push_to_talk();
                v.dispatch(c, cx);
            }))
            .on_action(cx.listener(|v, _: &SearchUp, _, cx| {
                v.state.step_selected(-1);
                cx.notify();
            }))
            .on_action(cx.listener(|v, _: &SearchDown, _, cx| {
                v.state.step_selected(1);
                cx.notify();
            }))
            .on_action(cx.listener(|v, _: &SearchSelect, _, cx| {
                if let Some(search) = v.state.search.as_ref() {
                    v.open_hit(search.selected, cx);
                }
            }))
            .on_action(cx.listener(|v, _: &SearchClose, _, cx| {
                v.state.clear_search();
                cx.notify();
            }))
            .on_action(cx.listener(|v, _: &LoadNotifications, _, cx| {
                let cmds = v.state.load_inbox("all");
                v.dispatch(cmds, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|v, _: &LoadModeration, _, cx| {
                let cmds = v
                    .state
                    .load_reports(&v.state.selected_server.clone().unwrap_or_default());
                v.dispatch(cmds, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|v, _: &LoadAuditLog, _, cx| {
                let cmds = v.state.load_audit_log(
                    &v.state.selected_server.clone().unwrap_or_default(),
                    50,
                    0,
                );
                v.dispatch(cmds, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|v, _: &TimeoutMember, _, cx| {
                v.request_member_confirmation("timeout", cx);
            }))
            .on_action(cx.listener(|v, _: &KickMember, _, cx| {
                v.request_member_confirmation("kick", cx);
            }))
            .on_action(cx.listener(|v, _: &BanMember, _, cx| {
                v.request_member_confirmation("ban", cx);
            }))
            .on_action(cx.listener(|v, _: &UnbanMember, _, cx| {
                v.request_member_confirmation("unban", cx);
            }))
            .on_action(cx.listener(|v, _: &LoadNotificationPrefs, _, cx| {
                let server_id = v.state.selected_server.clone().unwrap_or_default();
                let cmds = v.state.load_notification_prefs(&server_id);
                v.dispatch(cmds, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|v, _: &PutServerPref, _, cx| {
                let server_id = v.state.selected_server.clone().unwrap_or_default();
                let cmds = v.state.put_server_pref(&server_id, "mentions", None);
                v.dispatch(cmds, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|v, _: &DeleteChannelPref, _, cx| {
                let channel_id = v.state.selected_channel.clone().unwrap_or_default();
                let cmds = v.state.delete_channel_pref(&channel_id);
                v.dispatch(cmds, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|v, _: &PutChannelPref, _, cx| {
                let channel_id = v.state.selected_channel.clone().unwrap_or_default();
                let cmds = v.state.put_channel_pref(&channel_id, "mentions", None);
                v.dispatch(cmds, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|v, _: &PutWatchWords, _, cx| v.submit_watch_words(cx)))
            .on_action(cx.listener(|v, _: &LoadRoles, _, cx| {
                let server_id = v.state.selected_server.clone().unwrap_or_default();
                let cmds = v.state.load_roles(&server_id);
                v.dispatch(cmds, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|v, _: &LoadAutoMod, _, cx| {
                let server_id = v.state.selected_server.clone().unwrap_or_default();
                let cmds = v.state.load_automod(&server_id);
                v.dispatch(cmds, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|v, _: &LoadCommunity, _, cx| {
                let cmds = v.state.load_community();
                v.dispatch(cmds, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|v, _: &LoadPortability, _, cx| {
                let cmds = v.state.load_portability();
                v.dispatch(cmds, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|v, _: &LoadDataAccessRequests, _, cx| {
                let cmds = v.state.load_data_access_requests();
                v.dispatch(cmds, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|v, _: &ToggleNotifications, _, cx| {
                v.toggle_panel(Panel::Notifications, cx)
            }))
            .on_action(
                cx.listener(|v, _: &ToggleModeration, _, cx| v.toggle_panel(Panel::Moderation, cx)),
            )
            .on_action(cx.listener(|v, _: &ToggleNotificationPrefs, _, cx| {
                v.toggle_panel(Panel::NotificationPrefs, cx)
            }))
            .on_action(cx.listener(|v, _: &ToggleRoles, _, cx| v.toggle_panel(Panel::Roles, cx)))
            .on_action(
                cx.listener(|v, _: &ToggleAutoMod, _, cx| v.toggle_panel(Panel::AutoMod, cx)),
            )
            .on_action(
                cx.listener(|v, _: &ToggleCommunity, _, cx| v.toggle_panel(Panel::Community, cx)),
            )
            .on_action(
                cx.listener(|v, _: &TogglePortability, _, cx| {
                    v.toggle_panel(Panel::Portability, cx)
                }),
            )
            .on_action(cx.listener(|v, _: &ToggleSearch, _, cx| v.toggle_panel(Panel::Search, cx)))
            .on_action(cx.listener(|v, _: &CreateDataAccessRequest, _, cx| {
                let cmds = v
                    .state
                    .create_data_access_request(vec!["client_error_metadata".into()]);
                v.dispatch(cmds, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|v, _: &ResolveReport, _, cx| {
                v.request_report_confirmation("resolve_report", cx);
            }))
            .on_action(cx.listener(|v, _: &DismissReport, _, cx| {
                v.request_report_confirmation("dismiss_report", cx);
            }))
            .on_action(cx.listener(|v, _: &LoadBans, _, cx| {
                let cmds = v
                    .state
                    .load_bans(&v.state.selected_server.clone().unwrap_or_default());
                v.dispatch(cmds, cx);
                cx.notify();
            }))
            // Push-to-talk: F8 held anywhere in the window (key repeat ignored).
            .on_key_down(cx.listener(|v, e: &gpui::KeyDownEvent, _, cx| {
                if e.keystroke.key == PTT_KEY && !e.keystroke.modifiers.modified() && !e.is_held {
                    let c = v.state.talk_key(true);
                    v.dispatch(c, cx);
                }
            }))
            .on_key_up(cx.listener(|v, e: &gpui::KeyUpEvent, _, cx| {
                if e.keystroke.key == PTT_KEY {
                    let c = v.state.talk_key(false);
                    v.dispatch(c, cx);
                }
            }))
            .on_action(cx.listener(|v, _: &PrevServer, _, cx| v.step_server(-1, cx)))
            .on_action(cx.listener(|v, _: &OpenPalette, w, cx| v.open_palette(w, cx)))
            .on_action(
                cx.listener(|v, _: &OpenModules, w, cx| v.open_menu(menu::Overlay::Modules, w, cx)),
            )
            .on_action(cx.listener(|v, _: &OpenModule1, _, cx| v.open_nth_module(0, cx)))
            .on_action(cx.listener(|v, _: &OpenModule2, _, cx| v.open_nth_module(1, cx)))
            .on_action(cx.listener(|v, _: &OpenModule3, _, cx| v.open_nth_module(2, cx)))
            .on_action(cx.listener(|v, _: &OpenModule4, _, cx| v.open_nth_module(3, cx)))
            .on_action(cx.listener(|v, _: &OpenModule5, _, cx| v.open_nth_module(4, cx)))
            .on_action(cx.listener(|v, _: &OpenModule6, _, cx| v.open_nth_module(5, cx)))
            .on_action(cx.listener(|v, _: &OpenModule7, _, cx| v.open_nth_module(6, cx)))
            .on_action(cx.listener(|v, _: &OpenModule8, _, cx| v.open_nth_module(7, cx)))
            .on_action(cx.listener(|v, _: &ToggleSidebar, w, cx| v.toggle_sidebar(w, cx)))
            .on_action(cx.listener(|v, _: &ToggleRail, _, cx| v.toggle_rail(cx)))
            .on_action(cx.listener(|v, _: &SafeLook, _, cx| v.safe_look(cx)))
            .child(Self::drags(cx))
    }

    /// Follows the mouse while it drags something, whatever it is over: a panel covers the root, so
    /// the root's own listeners would not hear of it there.
    fn drags(cx: &Context<Self>) -> impl IntoElement {
        let (moved, released) = (cx.weak_entity(), cx.weak_entity());
        gpui::canvas(
            |_, _, _| {},
            move |_, _, window, _| {
                window.on_mouse_event(move |e: &gpui::MouseMoveEvent, phase, w, cx| {
                    if phase.capture() {
                        let held = e.pressed_button == Some(MouseButton::Left);
                        let _ = moved.update(cx, |v, cx| v.drag(e.position, held, w, cx));
                    }
                });
                window.on_mouse_event(move |e: &gpui::MouseUpEvent, phase, w, cx| {
                    if phase.capture() && e.button == MouseButton::Left {
                        let _ = released.update(cx, |v, cx| v.drag(e.position, false, w, cx));
                    }
                });
            },
        )
        .absolute()
        .size_0()
    }

    fn drag(
        &mut self,
        to: gpui::Point<Pixels>,
        held: bool,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        self.drag_edge(to, held, window, cx);
        self.drag_dial(to, held, cx);
        self.drag_video(to, held, window, cx);
    }
}

/// The name of a button that shows only a picture.
pub(crate) struct Hint(SharedString);

impl Hint {
    pub(crate) fn show(name: impl Into<SharedString>, cx: &mut App) -> gpui::AnyView {
        let name = name.into();
        cx.new(|_| Hint(name)).into()
    }
}

impl Render for Hint {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        kit::raised()
            .px_2()
            .py_1()
            .rounded(kit::corner(kit::SMALL))
            .bg(theme::rgb(theme::HINT))
            .text_color(theme::rgb(theme::STRONG))
            .text_size(kit::text(kit::LABEL))
            .child(self.0.clone())
    }
}

/// Hands the accessibility tree to the platform when it changed.
fn publish_tree(view: Entity<ClientView>) -> impl IntoElement {
    canvas(
        |_, _, _| {},
        move |_, _, window, cx| {
            let tree = a11y::build_tree(view.read(cx), window, cx);
            view.read(cx).end_presses();
            if view.read(cx).last_focus != Some(tree.focus) {
                let moved = a11y::reveal(tree.focus, &view.read(cx).bounds);
                view.update(cx, |v, _| v.last_focus = Some(tree.focus));
                if moved {
                    let me = view.entity_id();
                    cx.defer(move |cx| cx.notify(me));
                }
            }
            a11y::end_scrollers();
            let key = format!("{tree:?}");
            if view.read(cx).last_a11y.as_deref() != Some(key.as_str()) {
                window.set_accessibility_tree(tree);
                view.update(cx, |v, _| v.last_a11y = Some(key));
            }
        },
    )
    .size_0()
}

impl Render for ClientView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.state.sign_in != SignIn::SignedIn {
            return self.sign_in_view(window, cx);
        }
        self.keep_report_focus(window, cx);
        self.keep_form_focus(window, cx);
        self.name_composer(cx);
        self.note_place();
        self.begin_presses();
        self.begin_pictures(cx);
        self.main_view(window, cx).into_any_element()
    }
}
