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

use bridge_text_field::{TextField, TextFieldEvent};
use bridge_voice::video::VideoKind;
use gpui::{
    App, Bounds, Context, Entity, FocusHandle, Focusable, FontWeight, Image, ImageFormat,
    KeyBinding, ListAlignment, ListState, MouseButton, PathPromptOptions, Pixels, SharedString,
    Window, actions, canvas, div, img, list, prelude::*, px, rgb,
};
use tokio::sync::mpsc::UnboundedSender;

use crate::notes::Notes;
use crate::press::{self, Press, Presses, RowCursor};
use crate::{
    a11y,
    backend::TalkControl,
    chess_ui::{self, Control as ChessControl},
    control_ui,
    drafts::{DraftOpener, Drafts},
    forms,
    i18n::{self, Msg, isolate},
    messaging::{
        ComposerTarget, ConvKey,
        list_plan::{self, ListPlan, Rendered},
        mentions::{self, Segment},
        report::DETAIL_MAX,
    },
    outbox::ChannelOutbox,
    search::Hit,
    state::{AppState, ChannelLog, Command, ConnState, Delivery, NetEvent, Panel, SignIn},
    video::VideoGrid,
};

/// Quick reactions offered on every row that has a reaction contract.
const QUICK_REACTIONS: [&str; 3] = ["👍", "❤️", "😂"];
/// Inline images are shown at most this tall.
const IMAGE_MAX_H: f32 = 240.;
const STICKER: f32 = 160.;

/// Unicode glyph for a server piece id (`"wK"`, `"bP"`, …). Unknown ids stay visible as `·`.
fn chess_glyph(piece: &str) -> &'static str {
    match piece {
        "wK" => "♔",
        "wQ" => "♕",
        "wR" => "♖",
        "wB" => "♗",
        "wN" => "♘",
        "wP" => "♙",
        "bK" => "♚",
        "bQ" => "♛",
        "bR" => "♜",
        "bB" => "♝",
        "bN" => "♞",
        "bP" => "♟",
        _ => "·",
    }
}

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

/// A button of a message.
pub(crate) fn button(label: String) -> gpui::Div {
    div()
        .px_1()
        .rounded(px(4.))
        .bg(rgb(0x2b2d31))
        .text_size(px(12.))
        .child(label)
}

/// What a row shows, hashed: any change re-measures exactly that row.
fn fingerprint(
    log: &ChannelLog,
    ix: usize,
    images: &HashMap<String, Arc<Image>>,
    notes: &Notes,
) -> Rendered {
    let r = &log.rows[ix];
    let meta = log.meta.get(&r.id);
    let image = meta.and_then(picture).map(|url| images.contains_key(url));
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
            voice,
        ),
    )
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
        ToggleSearch
    ]
);

pub const CTX_ROOT: &str = "BridgeClient";
pub const CTX_CHANNELS: &str = "BridgeChannelList";
pub const CTX_MESSAGES: &str = "BridgeMessageList";
/// In the place of the message list. It holds text fields, so no letter may be a shortcut here.
pub const CTX_FORUM: &str = "BridgeForum";
pub const CTX_THREAD: &str = "BridgeThreadList";
pub const CTX_SEARCH: &str = "BridgeSearchList";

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

pub struct ClientView {
    pub state: AppState,
    commands: UnboundedSender<Command>,
    talk_control: Option<TalkControl>,
    pub composer: Entity<TextField>,
    pub moderation_target: Entity<TextField>,
    pub moderation_reason: Entity<TextField>,
    pub watch_words_text_field: Entity<TextField>,
    pub automod_rule_type: Entity<TextField>,
    pub role_name_text_field: Entity<TextField>,
    pub role_color_text_field: Entity<TextField>,
    pub role_permissions_text_field: Entity<TextField>,
    pub automod_config_text_field: Entity<TextField>,
    pub automod_enabled_text_field: Entity<TextField>,
    /// Step-up password field (single line; cleared after each submit/cancel).
    pub step_up_password: Entity<TextField>,
    pub report_detail: Entity<TextField>,
    pub friend_name: Entity<TextField>,
    /// Title, first message and tags of a new forum post.
    pub post_fields: [Entity<TextField>; 3],
    pub forum_search: Entity<TextField>,
    /// Question and options of a new poll.
    pub poll_fields: [Entity<TextField>; 2],
    /// Text and time of a message to send later.
    pub later_fields: [Entity<TextField>; 2],
    /// The name of a new server or channel, or an invite.
    /// Title, about, place, start, end, how many times.
    pub event_fields: [Entity<TextField>; 6],
    pub event_guest: Entity<TextField>,
    pub asset_name: Entity<TextField>,
    pub stage_topic: Entity<TextField>,
    /// Name and description.
    pub bot_fields: [Entity<TextField>; 2],
    pub server_field: Entity<TextField>,
    pub topic_field: Entity<TextField>,
    /// Name, about, pronouns, the words of the status.
    pub profile_fields: [Entity<TextField>; 4],
    pub forum_scroll: gpui::ScrollHandle,
    pub(crate) report_shown: bool,
    /// Sign-in form: username, masked password, and the second-factor code.
    pub sign_in_user: Entity<TextField>,
    pub sign_in_password: Entity<TextField>,
    pub sign_in_code: Entity<TextField>,
    pub(crate) moderation_confirm_focus: FocusHandle,
    pub(crate) moderation_cancel_focus: FocusHandle,
    pub list_state: ListState,
    main_list: SyncedList,
    thread_list: SyncedList,
    channel_list: SyncedList,
    video_grid: Option<Entity<VideoGrid>>,
    media_picker: bool,
    /// Decoded inline images by attachment URL (built once per URL).
    pub(crate) images: HashMap<String, Arc<Image>>,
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
    pub(crate) watch_panel_focus: FocusHandle,
    pub(crate) search_focus: FocusHandle,
    last_draw_cursor_ms: f64,
    pub(crate) chess_control_focus: [FocusHandle; ChessControl::ALL.len()],
    pub drafts: Option<Drafts>,
    /// How the signed-in account's draft store is opened (durable OS-keystore store in the app,
    /// in-memory by default and in headless tests).
    draft_opener: DraftOpener,
    draft_read_failed: bool,
    /// The signed-in account's encrypted channel outbox, when enabled for the
    /// connected backend (G8 offline messaging; durable like the drafts).
    outbox: Option<ChannelOutbox>,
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
    /// Size of the command stream for diagnostics, without retaining payloads.
    pub commands_sent: usize,
}

impl ClientView {
    pub fn new(
        commands: UnboundedSender<Command>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let composer = cx.new(|cx| {
            let mut f = TextField::new(cx);
            f.placeholder = i18n::t(Msg::ComposerPlaceholder).into();
            f.model.max_chars = Some(4000);
            f.defer_submit_clear = true;
            f
        });
        let moderation_target = cx.new(|cx| {
            let mut f = TextField::new(cx);
            f.placeholder = i18n::text(i18n::locale(), Msg::ModerationMemberId).into();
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
        let automod_rule_type = cx.new(|cx| {
            let mut f = TextField::new(cx);
            f.placeholder = i18n::text(i18n::locale(), Msg::AutoMod).into();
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
        let role_permissions_text_field = cx.new(|cx| {
            let mut f = TextField::new(cx);
            f.placeholder = i18n::text(i18n::locale(), Msg::RolePermissions).into();
            f.model.max_chars = Some(20);
            f.defer_submit_clear = true;
            f.set_text("0", cx);
            f
        });
        let automod_config_text_field = cx.new(|cx| {
            let mut f = TextField::new(cx);
            f.placeholder = "{}".into();
            f.model.max_chars = Some(4096);
            f.defer_submit_clear = true;
            f.set_text("{}", cx);
            f
        });
        let automod_enabled_text_field = cx.new(|cx| {
            let mut f = TextField::new(cx);
            f.placeholder = "true".into();
            f.model.max_chars = Some(5);
            f.defer_submit_clear = true;
            f.set_text("true", cx);
            f
        });
        let step_up_password = cx.new(|cx| {
            // Masked: never drawn, copied, cut or put on PRIMARY in clear.
            let mut f = TextField::masked(cx);
            f.placeholder = i18n::t(Msg::StepUpPassword).into();
            f.model.max_chars = Some(128);
            f.defer_submit_clear = true;
            f
        });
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
        let report_detail = cx.new(single_line(i18n::t(Msg::ReportDetail), DETAIL_MAX));
        let friend_name = cx.new(single_line(i18n::t(Msg::FriendName), 64));
        let several_lines = |placeholder: Msg, max: usize| {
            move |cx: &mut Context<TextField>| {
                let mut f = TextField::new(cx);
                f.placeholder = i18n::t(placeholder).into();
                f.model.max_chars = Some(max);
                f.defer_submit_clear = true;
                f
            }
        };
        let post_text = cx.new(several_lines(
            Msg::ForumFirstMessage,
            bridge_net::POST_TEXT_MAX,
        ));
        let poll_fields = [
            cx.new(single_line(
                i18n::t(Msg::PollQuestion),
                bridge_net::POLL_QUESTION_MAX,
            )),
            cx.new(several_lines(
                Msg::PollOptionsField,
                (bridge_net::POLL_OPTION_MAX + 1) * bridge_net::POLL_OPTIONS.end(),
            )),
        ];
        let later_fields = [
            cx.new(several_lines(
                Msg::LaterText,
                bridge_net::SCHEDULED_TEXT_MAX,
            )),
            cx.new(single_line(i18n::t(Msg::LaterTime), 32)),
        ];
        let event_fields = [
            cx.new(single_line("", bridge_net::EVENT_TITLE_MAX)),
            cx.new(several_lines(Msg::EventAbout, bridge_net::EVENT_ABOUT_MAX)),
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
        let bot_fields = [bridge_net::BOT_NAME_MAX, 500].map(|most| cx.new(single_line("", most)));
        for field in &bot_fields {
            cx.subscribe(field, |this, _, ev: &TextFieldEvent, cx| {
                if let TextFieldEvent::Submitted(_) = ev {
                    this.submit_bot(cx);
                }
            })
            .detach();
        }
        let stage_topic = cx.new(single_line("", crate::stage::TOPIC_MAX));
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
        let server_field = cx.new(single_line("", 512));
        let topic_field = cx.new(single_line("", 1024));
        for field in [&server_field, &topic_field] {
            cx.subscribe(field, |this, _, ev: &TextFieldEvent, cx| {
                if let TextFieldEvent::Submitted(_) = ev {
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
        for field in &later_fields {
            cx.subscribe(field, |this, _, ev: &TextFieldEvent, cx| {
                if let TextFieldEvent::Submitted(_) = ev {
                    this.submit_later(cx);
                }
            })
            .detach();
        }
        let post_fields = [
            cx.new(single_line(
                i18n::t(Msg::ForumPostTitle),
                bridge_net::POST_TITLE_MAX,
            )),
            post_text,
            cx.new(single_line(i18n::t(Msg::ForumTags), 120)),
        ];
        let forum_search = cx.new(single_line(i18n::t(Msg::ForumSearch), 100));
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
        let sign_in_user = cx.new(single_line(i18n::t(Msg::SignInUser), 64));
        let sign_in_password = cx.new(|cx| {
            let mut f = TextField::masked(cx);
            f.placeholder = i18n::t(Msg::SignInPassword).into();
            f.model.max_chars = Some(128);
            f.defer_submit_clear = true;
            f
        });
        // TOTP or backup code; the server accepts at most 128 characters.
        let sign_in_code = cx.new(single_line(i18n::t(Msg::TwoFactorCode), 128));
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
            automod_rule_type,
            role_name_text_field,
            role_color_text_field,
            role_permissions_text_field,
            automod_config_text_field,
            automod_enabled_text_field,
            step_up_password,
            report_detail,
            friend_name,
            post_fields,
            forum_search,
            poll_fields,
            later_fields,
            event_fields,
            event_guest,
            asset_name,
            stage_topic,
            bot_fields,
            server_field,
            topic_field,
            profile_fields,
            forum_scroll: gpui::ScrollHandle::new(),
            report_shown: false,
            sign_in_user,
            sign_in_password,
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
            media_picker: false,
            images: HashMap::new(),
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
            watch_panel_focus: cx.focus_handle().tab_index(21).tab_stop(true),
            thread_focus: cx.focus_handle().tab_index(22).tab_stop(true),
            presses: Default::default(),
            row_cursor: None,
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
            outbox: None,
            outbox_base: None,
            upload_sessions: None,
            outbox_replaying: false,
            outbox_replay_pending: false,
            outbox_epoch: 0,
            outbox_dispatched: Default::default(),
            bounds: Rc::new(RefCell::new(HashMap::new())),
            last_a11y: None,
            commands_sent: 0,
        }
    }

    pub fn set_video_grid(&mut self, grid: Entity<VideoGrid>) {
        self.video_grid = Some(grid);
    }

    fn chess_button(&self, control: ChessControl, cx: &Context<Self>) -> gpui::AnyElement {
        let focus = &self.chess_control_focus[control as usize];
        div()
            .id(("chess-control", control as usize))
            .relative()
            .track_focus(focus)
            .px_2()
            .py_1()
            .border_1()
            .border_color(rgb(0x404249))
            .focus(|style| style.border_color(rgb(0xf0b232)))
            .rounded(px(4.))
            .bg(rgb(0x404249))
            .child(i18n::text(i18n::locale(), control.label()))
            .child(a11y::track(a11y::chess_control_id(control).0, &self.bounds))
            .on_click(cx.listener(move |v, _, window, cx| {
                window.focus(&v.chess_control_focus[control as usize]);
                v.activate_chess_control(control, window, cx);
            }))
            .on_key_down(
                cx.listener(move |v, event: &gpui::KeyDownEvent, window, cx| {
                    if !event.is_held
                        && !event.keystroke.modifiers.modified()
                        && matches!(event.keystroke.key.as_str(), "enter" | "space")
                    {
                        cx.stop_propagation();
                        v.activate_chess_control(control, window, cx);
                    }
                }),
            )
            .into_any_element()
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

    /// All input routes use the same reducer, and only the server applies a move.
    fn chess_panel(&self, window: &Window, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let locale = i18n::locale();
        let chess = self.state.chess.as_ref();
        let notice = chess
            .and_then(|chess| chess.notice.as_deref())
            .or(self.state.chess_notice.as_deref());
        if chess.is_none() && notice.is_none() {
            return None;
        }
        let mut panel = div()
            .id("chess-panel")
            .px_4()
            .py_2()
            .border_t_1()
            .border_color(rgb(0x1f2023))
            .flex()
            .flex_col()
            .gap_1()
            .child(
                div()
                    .font_weight(FontWeight::BOLD)
                    .child(i18n::text(locale, Msg::ChessActivity)),
            );
        let mut status = div()
            .relative()
            .text_size(px(12.))
            .text_color(rgb(0xdbdee1));
        if let Some(chess) = chess {
            status = status.child(chess_ui::status(locale, chess));
        }
        if let Some(reason) = notice {
            status = status.child(
                div()
                    .text_color(rgb(0xf0b232))
                    .child(chess_ui::notice(locale, reason)),
            );
        }
        panel = panel.child(status.child(a11y::track(a11y::CHESS_STATUS.0, &self.bounds)));
        let Some((chess, game)) =
            chess.and_then(|chess| chess.game.as_ref().map(|game| (chess, game)))
        else {
            return Some(panel.into_any_element());
        };

        let board_focused = self.chess_board_focus.is_focused(window);
        let mut rows = div()
            .id("chess-board")
            .relative()
            .track_focus(&self.chess_board_focus)
            .flex()
            .flex_col()
            .child(a11y::track(a11y::CHESS_BOARD.0, &self.bounds))
            .on_key_down(cx.listener(|view, event: &gpui::KeyDownEvent, window, cx| {
                if event.keystroke.modifiers.modified() {
                    return;
                }
                let key = event.keystroke.key.as_str();
                if let Some(index) = chess_ui::adjacent_square(view.chess_cursor, key) {
                    cx.stop_propagation();
                    view.chess_cursor = index;
                    cx.notify();
                } else if !event.is_held && matches!(key, "enter" | "space") {
                    cx.stop_propagation();
                    view.activate_chess_square(view.chess_cursor, window, cx);
                }
            }));
        for row in 0..8 {
            let mut line = div().flex();
            for col in 0..8 {
                let index = row * 8 + col;
                let glyph = game.board[index].as_deref().map(chess_glyph).unwrap_or(" ");
                let light = (row + col) % 2 == 0;
                let picked = chess.selected == Some((row, col));
                let focused = board_focused && self.chess_cursor == index;
                let background = rgb(if picked {
                    0xa4bcff
                } else if light {
                    0xe8e8e8
                } else {
                    0x8b8b8b
                });
                line = line.child(
                    div()
                        .id(("chess-square", index))
                        .relative()
                        .w(px(28.))
                        .h(px(28.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_size(px(20.))
                        .text_color(rgb(0x1f2023))
                        .bg(background)
                        .border_2()
                        .border_color(if focused { rgb(0x1b3686) } else { background })
                        .child(glyph)
                        .child(a11y::track(a11y::chess_square_id(index).0, &self.bounds))
                        .on_click(cx.listener(move |v, _, window, cx| {
                            v.activate_chess_square(index, window, cx);
                        })),
                );
            }
            rows = rows.child(line);
        }
        panel = panel.child(rows);
        if chess.pending_promotion.is_some() {
            panel = panel.child(i18n::text(locale, Msg::ChessPromotionChoose));
        }
        let mut controls = div().flex().flex_wrap().gap_2().text_size(px(12.));
        for control in ChessControl::ALL
            .into_iter()
            .skip(2)
            .filter(|control| control.visible(&self.state))
        {
            controls = controls.child(self.chess_button(control, cx));
        }
        Some(panel.child(controls).into_any_element())
    }

    fn activity_button(
        &self,
        button: crate::draw_ui::ActivityButton,
        cx: &Context<Self>,
    ) -> gpui::AnyElement {
        {
            let name = i18n::text(i18n::locale(), button.label());
            self.press(
                div()
                    .px_2()
                    .py_1()
                    .border_1()
                    .border_color(rgb(0x404249))
                    .rounded(px(4.))
                    .bg(rgb(0x404249))
                    .child(name),
                Press::new(format!("activity-control-{}", button as usize), name)
                    .node(a11y::activity_control_id(button as usize).0),
                cx,
                move |v, _, cx| {
                    v.act(|s| button.activate(s), cx);
                    cx.notify();
                },
            )
        }
        .into_any_element()
    }

    /// Activity Draw Together panel (`draw:*` wire; the persistent channel
    /// canvas below stays a separate feature). All input routes through the
    /// same reducer methods the tests exercise; the server stays authority.
    fn draw_activity_panel(&self, window: &Window, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let locale = i18n::locale();
        let panel = self.state.draw_activity.as_ref()?;
        let tx = |msg: Msg| i18n::text(locale, msg).to_string();
        let mut strokes = panel.strokes.clone();
        if let Some(local) = panel.local_stroke.as_ref() {
            strokes.push(local.clone());
        }
        let cursors: Vec<(f32, f32, u32)> = panel
            .cursors
            .values()
            .map(|(nx, ny)| {
                let color = panel
                    .participants
                    .first()
                    .and_then(|p| u32::from_str_radix(p.color.trim_start_matches('#'), 16).ok())
                    .unwrap_or(0x2d9cdb);
                (
                    (nx.clamp(0.0, 1.0) as f32) * 640.0,
                    (ny.clamp(0.0, 1.0) as f32) * 480.0,
                    color,
                )
            })
            .collect();
        let keyboard_cursor = panel.keyboard_cursor;
        let cursor_focused = self.draw_activity_focus.is_focused(window);
        let origin_cell = std::sync::Arc::new(std::sync::Mutex::new(None::<(f32, f32)>));
        let origin_for_prepaint = origin_cell.clone();
        let origin_for_mouse = origin_cell.clone();
        let origin_for_move = origin_cell.clone();
        let blended = |hex: &str, opacity: f64, eraser: bool| -> u32 {
            if eraser {
                return 0xffffff;
            }
            let v = u32::from_str_radix(hex.trim_start_matches('#'), 16).unwrap_or(0xffffff);
            let a = opacity.clamp(0.0, 1.0);
            let blend = |c: u32| ((c as f64) * a + 255.0 * (1.0 - a)).round() as u32;
            (blend((v >> 16) & 0xff) << 16) | (blend((v >> 8) & 0xff) << 8) | blend(v & 0xff)
        };
        let canvas_el = canvas(
            move |bounds, _window, _cx| {
                if let Ok(mut cell) = origin_for_prepaint.lock() {
                    *cell = Some((f32::from(bounds.origin.x), f32::from(bounds.origin.y)));
                }
                bounds
            },
            move |_bounds, _prepaint, window, _cx| {
                for stroke in &strokes {
                    if stroke.points.is_empty() {
                        continue;
                    }
                    let pt = |p: &crate::draw_ui::StrokePoint| {
                        gpui::point(px(p.x as f32), px(p.y as f32))
                    };
                    let color = rgb(blended(
                        &stroke.color,
                        stroke.opacity,
                        stroke.tool == "eraser",
                    ));
                    let mut builder = if stroke.tool == "fill" {
                        gpui::PathBuilder::fill()
                    } else {
                        gpui::PathBuilder::stroke(px(stroke.size.max(1) as f32))
                    };
                    match stroke.tool.as_str() {
                        "line" => {
                            if let (Some(first), Some(last)) =
                                (stroke.points.first(), stroke.points.last())
                            {
                                builder.move_to(pt(first));
                                builder.line_to(pt(last));
                            }
                        }
                        "rect" => {
                            if stroke.points.len() >= 2 {
                                let first = &stroke.points[0];
                                let last = &stroke.points[stroke.points.len() - 1];
                                builder.move_to(pt(first));
                                builder.line_to(gpui::point(px(last.x as f32), px(first.y as f32)));
                                builder.line_to(pt(last));
                                builder.line_to(gpui::point(px(first.x as f32), px(last.y as f32)));
                                builder.close();
                            }
                        }
                        "circle" => {
                            if stroke.points.len() >= 2 {
                                let first = &stroke.points[0];
                                let last = &stroke.points[stroke.points.len() - 1];
                                let ccx = (first.x + last.x) as f32 / 2.0;
                                let ccy = (first.y + last.y) as f32 / 2.0;
                                let rx = ((last.x - first.x).abs() as f32) / 2.0;
                                let ry = ((last.y - first.y).abs() as f32) / 2.0;
                                for i in 0..=32 {
                                    let angle = (i as f32 / 32.0) * std::f32::consts::TAU;
                                    let p = gpui::point(
                                        px(ccx + rx * angle.cos()),
                                        px(ccy + ry * angle.sin()),
                                    );
                                    if i == 0 {
                                        builder.move_to(p);
                                    } else {
                                        builder.line_to(p);
                                    }
                                }
                                builder.close();
                            }
                        }
                        "text" => {
                            if let Some(first) = stroke.points.first() {
                                builder.move_to(pt(first));
                                builder.line_to(gpui::point(
                                    px(first.x as f32 + 0.5),
                                    px(first.y as f32),
                                ));
                            }
                        }
                        _ => {
                            if stroke.tool == "fill" {
                                if let Some(first) = stroke.points.first() {
                                    builder.move_to(pt(first));
                                }
                                for p in stroke.points.iter().skip(1) {
                                    builder.line_to(pt(p));
                                }
                                builder.close();
                            } else {
                                if let Some(first) = stroke.points.first() {
                                    builder.move_to(pt(first));
                                }
                                for p in stroke.points.iter().skip(1) {
                                    builder.line_to(pt(p));
                                }
                                if stroke.points.len() == 1 {
                                    let p0 = stroke.points[0];
                                    builder.line_to(gpui::point(
                                        px(p0.x as f32 + 0.5),
                                        px(p0.y as f32),
                                    ));
                                }
                            }
                        }
                    }
                    if let Ok(path) = builder.build() {
                        window.paint_path(path, color);
                    }
                }
                for (x, y, color) in &cursors {
                    let mut builder = gpui::PathBuilder::stroke(px(6.));
                    builder.move_to(gpui::point(px(*x), px(*y)));
                    builder.line_to(gpui::point(px(*x + 0.5), px(*y)));
                    if let Ok(path) = builder.build() {
                        window.paint_path(path, rgb(*color));
                    }
                }
                if cursor_focused && let Some((kx, ky)) = keyboard_cursor {
                    let mut builder = gpui::PathBuilder::stroke(px(1.5));
                    builder.move_to(gpui::point(px(kx as f32 - 6.0), px(ky as f32 - 6.0)));
                    builder.line_to(gpui::point(px(kx as f32 + 6.0), px(ky as f32 - 6.0)));
                    builder.line_to(gpui::point(px(kx as f32 + 6.0), px(ky as f32 + 6.0)));
                    builder.line_to(gpui::point(px(kx as f32 - 6.0), px(ky as f32 + 6.0)));
                    builder.close();
                    if let Ok(path) = builder.build() {
                        window.paint_path(path, rgb(0xf0b232));
                    }
                }
            },
        )
        .w(px(640.))
        .h(px(480.));

        let tools: [(&str, Msg); 7] = [
            ("pen", Msg::DrawToolPen),
            ("eraser", Msg::DrawToolEraser),
            ("line", Msg::DrawToolLine),
            ("rect", Msg::DrawToolRect),
            ("circle", Msg::DrawToolCircle),
            ("fill", Msg::DrawToolFill),
            ("text", Msg::DrawToolText),
        ];
        let active_tool = panel.active_tool.clone();
        let active_color = panel.active_color.clone();
        let active_size = panel.active_size;
        let swatches = [
            "#1a1a2e", "#ff0000", "#00aa00", "#0000ff", "#f0b232", "#ff00ff", "#00cccc", "#ffffff",
        ];
        let me = self
            .state
            .me
            .as_ref()
            .map(|u| u.id.clone())
            .unwrap_or_default();
        let is_host = panel.is_host(&me);
        let mut toolbar = div().flex().flex_wrap().gap_1().text_size(px(12.));
        for (i, (tool, msg)) in tools.iter().enumerate() {
            let tool_name = tool.to_string();
            let label = tx(*msg);
            let active = *tool == active_tool.as_str();
            toolbar = toolbar.child({
                let name = label;
                self.press(
                    div()
                        .px_2()
                        .py_1()
                        .border_1()
                        .border_color(if active { rgb(0xf0b232) } else { rgb(0x404249) })
                        .bg(rgb(0x404249))
                        .child(name.clone()),
                    Press::new(format!("draw-activity-tool-{}", i), name.clone()),
                    cx,
                    move |v, _, cx| {
                        v.act(
                            |s| {
                                let (color, size) = s
                                    .draw_activity
                                    .as_ref()
                                    .map(|p| (p.active_color.clone(), p.active_size))
                                    .unwrap_or_else(|| ("#1a1a2e".into(), 4));
                                s.draw_set_tool(&tool_name, &color, size)
                            },
                            cx,
                        );
                        cx.notify();
                    },
                )
            });
        }
        let mut swatch_row = div()
            .flex()
            .gap_1()
            .items_center()
            .child(tx(Msg::DrawColor));
        for (i, hex) in swatches.iter().enumerate() {
            let hex_owned = hex.to_string();
            let tool_now = active_tool.clone();
            let size_now = active_size;
            let value = u32::from_str_radix(hex.trim_start_matches('#'), 16).unwrap_or(0xffffff);
            swatch_row = swatch_row.child({
                self.press(
                    div()
                        .w(px(18.))
                        .h(px(18.))
                        .border_1()
                        .border_color(if *hex == active_color.as_str() {
                            rgb(0xf0b232)
                        } else {
                            rgb(0x404249)
                        })
                        .bg(rgb(value)),
                    Press::new(
                        format!("draw-activity-color-{}", i),
                        format!("{} {hex}", tx(Msg::DrawColor)),
                    ),
                    cx,
                    move |v, _, cx| {
                        let tool = tool_now.clone();
                        v.act(|s| s.draw_set_tool(&tool, &hex_owned, size_now), cx);
                        cx.notify();
                    },
                )
            });
        }
        let sizes: [u8; 8] = [1, 2, 4, 6, 10, 16, 24, 40];
        let size_index = sizes.iter().position(|s| *s >= active_size).unwrap_or(2);
        let smaller = sizes[size_index.saturating_sub(1)];
        let larger = sizes[(size_index + 1).min(sizes.len() - 1)];
        let tool_for_size_down = active_tool.clone();
        let color_for_size_down = active_color.clone();
        let tool_for_size_up = active_tool.clone();
        let color_for_size_up = active_color.clone();
        let opacity_pct = (panel.active_opacity * 100.0).round() as u32;
        let opacity_steps = [1.0f64, 0.75, 0.5, 0.25];
        let opacity_index = opacity_steps
            .iter()
            .position(|o| (*o - panel.active_opacity).abs() < 0.01)
            .unwrap_or(0);
        let next_opacity = opacity_steps[(opacity_index + 1) % opacity_steps.len()];

        let participants_line = panel
            .participants
            .iter()
            .map(|p| {
                if panel.host_user_id.as_deref() == Some(p.user_id.as_str()) {
                    format!("{} ({})", p.display_name, tx(Msg::WatchHostBadge))
                } else {
                    p.display_name.clone()
                }
            })
            .collect::<Vec<_>>()
            .join(" · ");

        let mut canvas_wrap = div()
            .relative()
            .track_focus(&self.draw_activity_focus)
            .w(px(640.))
            .h(px(480.))
            .bg(rgb(0xffffff))
            .border_1()
            .border_color(rgb(0x404249))
            .child(canvas_el)
            .child(a11y::track(a11y::DRAW_ACTIVITY_BOARD.0, &self.bounds));
        for stroke in &panel.strokes {
            if stroke.tool != "text" {
                continue;
            }
            if let (Some(first), Some(text)) = (stroke.points.first(), stroke.text.as_ref()) {
                canvas_wrap = canvas_wrap.child(
                    div()
                        .absolute()
                        .left(px(first.x.max(0) as f32))
                        .top(px(first.y.max(0) as f32))
                        .text_color(rgb(u32::from_str_radix(
                            stroke.color.trim_start_matches('#'),
                            16,
                        )
                        .unwrap_or(0x1a1a2e)))
                        .child(text.clone()),
                );
            }
        }
        let canvas_wrap = canvas_wrap
            .on_key_down(
                cx.listener(|view, event: &gpui::KeyDownEvent, _window, cx| {
                    let modifiers = event.keystroke.modifiers;
                    let key = event.keystroke.key.as_str();
                    if modifiers.control && key == "z" && !event.is_held {
                        view.act(|s| s.draw_undo(), cx);
                        cx.notify();
                        return;
                    }
                    if modifiers.modified() {
                        return;
                    }
                    let step = 8;
                    let cur = view
                        .state
                        .draw_activity
                        .as_ref()
                        .and_then(|p| p.keyboard_cursor)
                        .unwrap_or((320, 240));
                    match key {
                        "arrowup" | "arrowdown" | "arrowleft" | "arrowright" => {
                            let (nx, ny) = match key {
                                "arrowup" => (cur.0, cur.1 - step),
                                "arrowdown" => (cur.0, cur.1 + step),
                                "arrowleft" => (cur.0 - step, cur.1),
                                _ => (cur.0 + step, cur.1),
                            };
                            if let Some(p) = view.state.draw_activity.as_mut() {
                                p.keyboard_cursor = Some((nx.clamp(0, 640), ny.clamp(0, 480)));
                            }
                            cx.notify();
                        }
                        "enter" | "space" if !event.is_held => {
                            cx.stop_propagation();
                            let (x, y) = (cur.0, cur.1);
                            view.act(
                                |s| {
                                    let is_text = s
                                        .draw_activity
                                        .as_ref()
                                        .is_some_and(|p| p.active_tool == "text");
                                    if is_text {
                                        s.draw_commit_text(x, y)
                                    } else {
                                        let mut cmds = s.draw_begin_stroke(x, y);
                                        cmds.extend(s.draw_end_stroke());
                                        cmds
                                    }
                                },
                                cx,
                            );
                            cx.notify();
                        }
                        "backspace" => {
                            view.state.draw_backspace_text();
                            cx.notify();
                        }
                        other if !event.is_held && other.chars().count() == 1 => {
                            let ch = other.chars().next().unwrap();
                            let is_text = view
                                .state
                                .draw_activity
                                .as_ref()
                                .is_some_and(|p| p.active_tool == "text");
                            if is_text {
                                let text = ch.to_string();
                                view.state.draw_type_text(&text);
                                cx.notify();
                            } else if let Some(tool) = match ch {
                                '1' | 'p' => Some("pen"),
                                '2' | 'e' => Some("eraser"),
                                '3' | 'l' => Some("line"),
                                '4' | 'r' => Some("rect"),
                                '5' | 'c' => Some("circle"),
                                '6' | 'f' => Some("fill"),
                                '7' | 't' => Some("text"),
                                _ => None,
                            } {
                                view.act(
                                    |s| {
                                        let (color, size) = s
                                            .draw_activity
                                            .as_ref()
                                            .map(|p| (p.active_color.clone(), p.active_size))
                                            .unwrap_or_else(|| ("#1a1a2e".into(), 4));
                                        s.draw_set_tool(tool, &color, size)
                                    },
                                    cx,
                                );
                                cx.notify();
                            }
                        }
                        _ => {}
                    }
                }),
            )
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |view, event: &gpui::MouseDownEvent, _window, cx| {
                    let (ox, oy) = origin_for_mouse
                        .lock()
                        .ok()
                        .and_then(|c| *c)
                        .unwrap_or((0.0, 0.0));
                    let x = ((f32::from(event.position.x) - ox).round() as i32).clamp(0, 640);
                    let y = ((f32::from(event.position.y) - oy).round() as i32).clamp(0, 480);
                    view.act(
                        |s| {
                            let is_text = s
                                .draw_activity
                                .as_ref()
                                .is_some_and(|p| p.active_tool == "text");
                            if is_text {
                                s.draw_commit_text(x, y)
                            } else {
                                s.draw_begin_stroke(x, y)
                            }
                        },
                        cx,
                    );
                    cx.notify();
                }),
            )
            .on_mouse_move(
                cx.listener(move |view, event: &gpui::MouseMoveEvent, _window, cx| {
                    let (ox, oy) = origin_for_move
                        .lock()
                        .ok()
                        .and_then(|c| *c)
                        .unwrap_or((0.0, 0.0));
                    let x = ((f32::from(event.position.x) - ox).round() as i32).clamp(0, 640);
                    let y = ((f32::from(event.position.y) - oy).round() as i32).clamp(0, 480);
                    let now = now_ms();
                    let send_cursor = now - view.last_draw_cursor_ms >= 50.0;
                    if send_cursor {
                        view.last_draw_cursor_ms = now;
                    }
                    view.act(
                        |s| {
                            let point = crate::draw_ui::StrokePoint { x, y };
                            let mut cmds = s.draw_append_points(vec![point]);
                            if send_cursor {
                                cmds.extend(s.draw_cursor(x as f64 / 640.0, y as f64 / 480.0));
                            }
                            cmds
                        },
                        cx,
                    );
                    cx.notify();
                }),
            )
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|view, _event: &gpui::MouseUpEvent, _window, cx| {
                    view.act(|s| s.draw_end_stroke(), cx);
                    cx.notify();
                }),
            );

        let mut panel_el = div()
            .id("draw-activity-panel")
            .px_4()
            .py_2()
            .border_t_1()
            .border_color(rgb(0x1f2023))
            .flex()
            .flex_col()
            .gap_1()
            .child(
                div()
                    .flex()
                    .gap_2()
                    .items_center()
                    .relative()
                    .child(
                        div()
                            .font_weight(FontWeight::BOLD)
                            .child(tx(Msg::DrawTogetherActivity)),
                    )
                    .child(
                        div()
                            .text_size(px(12.))
                            .text_color(rgb(0xdbdee1))
                            .child(format!(
                                "{}: {}",
                                tx(Msg::DrawParticipants),
                                participants_line
                            )),
                    )
                    .child(a11y::track(a11y::DRAW_ACTIVITY_STATUS.0, &self.bounds)),
            )
            .child(toolbar)
            .child(
                swatch_row
                    .child({
                        let name = "−";
                        self.press(
                            div()
                                .px_2()
                                .border_1()
                                .border_color(rgb(0x404249))
                                .child(name),
                            Press::new(
                                "draw-activity-size-down",
                                format!("{} −", tx(Msg::DrawSizeLabel)),
                            ),
                            cx,
                            move |v, _, cx| {
                                let tool = tool_for_size_down.clone();
                                let color = color_for_size_down.clone();
                                v.act(|s| s.draw_set_tool(&tool, &color, smaller), cx);
                                cx.notify();
                            },
                        )
                    })
                    .child(div().text_size(px(12.)).child(format!(
                        "{} {}",
                        tx(Msg::DrawSizeLabel),
                        active_size
                    )))
                    .child({
                        let name = "+";
                        self.press(
                            div()
                                .px_2()
                                .border_1()
                                .border_color(rgb(0x404249))
                                .child(name),
                            Press::new(
                                "draw-activity-size-up",
                                format!("{} +", tx(Msg::DrawSizeLabel)),
                            ),
                            cx,
                            move |v, _, cx| {
                                let tool = tool_for_size_up.clone();
                                let color = color_for_size_up.clone();
                                v.act(|s| s.draw_set_tool(&tool, &color, larger), cx);
                                cx.notify();
                            },
                        )
                    })
                    .child({
                        let name = format!("{} {}%", tx(Msg::DrawOpacity), opacity_pct);
                        self.press(
                            div()
                                .px_2()
                                .border_1()
                                .border_color(rgb(0x404249))
                                .child(name.clone()),
                            Press::new("draw-activity-opacity", name.clone()),
                            cx,
                            move |v, _, cx| {
                                v.act(|s| s.draw_set_opacity(next_opacity), cx);
                                cx.notify();
                            },
                        )
                    }),
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_1()
                    .text_size(px(12.))
                    .child({
                        let name = tx(Msg::DrawUndo);
                        self.press(
                            div()
                                .px_2()
                                .py_1()
                                .border_1()
                                .border_color(rgb(0x404249))
                                .bg(rgb(0x404249))
                                .child(name.clone()),
                            Press::new("draw-activity-undo", name.clone()),
                            cx,
                            move |v, _, cx| {
                                v.act(|s| s.draw_undo(), cx);
                                cx.notify();
                            },
                        )
                    })
                    .when(is_host, |row| {
                        row.child({
                            let name = tx(Msg::DrawClear);
                            self.press(
                                div()
                                    .px_2()
                                    .py_1()
                                    .border_1()
                                    .border_color(rgb(0x404249))
                                    .bg(rgb(0x404249))
                                    .child(name.clone()),
                                Press::new("draw-activity-clear", name.clone()),
                                cx,
                                move |v, _, cx| {
                                    v.act(|s| s.draw_clear(), cx);
                                    cx.notify();
                                },
                            )
                        })
                    })
                    .child({
                        let name = tx(Msg::Leave);
                        self.press(
                            div()
                                .px_2()
                                .py_1()
                                .border_1()
                                .border_color(rgb(0x404249))
                                .bg(rgb(0x404249))
                                .child(name.clone()),
                            Press::new("draw-activity-leave", name.clone()),
                            cx,
                            move |v, _, cx| {
                                v.act(|s| s.leave_draw_activity(), cx);
                                cx.notify();
                            },
                        )
                    }),
            )
            .child(canvas_wrap);
        if panel.active_tool == "text" {
            panel_el = panel_el.child(div().text_size(px(12.)).child(panel.text_draft.clone()));
        }
        if let Some(notice) = panel.notice.as_ref() {
            panel_el = panel_el.child(
                div()
                    .text_size(px(12.))
                    .text_color(rgb(0xf0b232))
                    .child(notice.clone()),
            );
        }
        Some(panel_el.into_any_element())
    }

    /// Watch Together panel: synchronized playback state and host controls.
    /// No media is embedded (owner restriction); playback itself stays in
    /// the browser/web client, this panel carries the shared clock state.
    fn watch_panel(&self, _window: &Window, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let locale = i18n::locale();
        let panel = self.state.watch.as_ref()?;
        let tx = |msg: Msg| i18n::text(locale, msg).to_string();
        let me = self
            .state
            .me
            .as_ref()
            .map(|u| u.id.clone())
            .unwrap_or_default();
        let is_host = panel.is_host(&me);
        let now = now_ms() as u64;
        let position = panel.position_at(now);
        let fmt = |ms: u64| {
            let total = ms / 1000;
            let (h, m, s) = (total / 3600, (total % 3600) / 60, total % 60);
            if h > 0 {
                format!("{h}:{m:02}:{s:02}")
            } else {
                format!("{m:02}:{s:02}")
            }
        };
        let position_label = match panel.video_id.as_deref() {
            Some(id) => format!(
                "{id} · {} · {}",
                fmt(position),
                tx(if panel.playing {
                    Msg::WatchPlay
                } else {
                    Msg::WatchPause
                })
            ),
            None => tx(Msg::WatchNoVideo),
        };
        let draft = panel.video_draft.clone();
        let mut el = div()
            .id("watch-panel")
            .px_4()
            .py_2()
            .border_t_1()
            .border_color(rgb(0x1f2023))
            .flex()
            .flex_col()
            .gap_1()
            .child(
                div()
                    .flex()
                    .gap_2()
                    .items_center()
                    .relative()
                    .track_focus(&self.watch_panel_focus)
                    .child(
                        div()
                            .font_weight(FontWeight::BOLD)
                            .child(tx(Msg::WatchTogetherActivity)),
                    )
                    .child(
                        div()
                            .text_size(px(12.))
                            .text_color(rgb(0xdbdee1))
                            .child(format!(
                                "{} · {} {} · r{}",
                                position_label,
                                tx(Msg::DrawParticipants),
                                panel.participants.len(),
                                panel.revision,
                            )),
                    )
                    .when(is_host, |row| {
                        row.child(
                            div()
                                .text_size(px(12.))
                                .text_color(rgb(0xf0b232))
                                .child(tx(Msg::WatchHostBadge)),
                        )
                    })
                    .child(a11y::track(a11y::WATCH_PANEL_STATUS.0, &self.bounds))
                    .on_key_down(
                        cx.listener(|view, event: &gpui::KeyDownEvent, _window, cx| {
                            if event.keystroke.modifiers.modified() {
                                return;
                            }
                            let key = event.keystroke.key.as_str();
                            match key {
                                "backspace" => {
                                    if let Some(p) = view.state.watch.as_mut() {
                                        p.video_draft.pop();
                                    }
                                    cx.notify();
                                }
                                "enter" if !event.is_held => {
                                    cx.stop_propagation();
                                    view.act(
                                        |s| {
                                            let draft = s
                                                .watch
                                                .as_ref()
                                                .map(|p| p.video_draft.clone())
                                                .unwrap_or_default();
                                            let cmds = s.watch_load(&draft);
                                            if !cmds.is_empty()
                                                && let Some(p) = s.watch.as_mut()
                                            {
                                                p.video_draft.clear();
                                            }
                                            cmds
                                        },
                                        cx,
                                    );
                                    cx.notify();
                                }
                                "space" if !event.is_held => {
                                    cx.stop_propagation();
                                    let now = now_ms() as u64;
                                    view.act(
                                        |s| {
                                            let pos = s
                                                .watch
                                                .as_ref()
                                                .map(|p| p.position_at(now))
                                                .unwrap_or(0);
                                            let playing =
                                                s.watch.as_ref().is_some_and(|p| p.playing);
                                            if playing {
                                                s.watch_pause(pos)
                                            } else {
                                                s.watch_play(pos)
                                            }
                                        },
                                        cx,
                                    );
                                    cx.notify();
                                }
                                other if !event.is_held && other.chars().count() == 1 => {
                                    if let Some(p) = view.state.watch.as_mut()
                                        && p.video_draft.len() < 32
                                    {
                                        p.video_draft.push_str(other);
                                    }
                                    cx.notify();
                                }
                                _ => {}
                            }
                        }),
                    ),
            )
            .child(
                div()
                    .flex()
                    .gap_2()
                    .items_center()
                    .text_size(px(12.))
                    .child(if draft.is_empty() {
                        tx(Msg::WatchLoad)
                    } else {
                        draft.clone()
                    }),
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_1()
                    .text_size(px(12.))
                    .when(is_host, |row| {
                        row.child({
                            let name = tx(Msg::WatchLoad);
                            self.press(
                                div()
                                    .px_2()
                                    .py_1()
                                    .border_1()
                                    .border_color(rgb(0x404249))
                                    .bg(rgb(0x404249))
                                    .child(name.clone()),
                                Press::new("watch-load-btn", name.clone()),
                                cx,
                                move |v, _, cx| {
                                    v.act(
                                        |s| {
                                            let draft = s
                                                .watch
                                                .as_ref()
                                                .map(|p| p.video_draft.clone())
                                                .unwrap_or_default();
                                            let cmds = s.watch_load(&draft);
                                            if !cmds.is_empty()
                                                && let Some(p) = s.watch.as_mut()
                                            {
                                                p.video_draft.clear();
                                            }
                                            cmds
                                        },
                                        cx,
                                    );
                                    cx.notify();
                                },
                            )
                        })
                        .child({
                            let name = tx(Msg::WatchPlay);
                            self.press(
                                div()
                                    .px_2()
                                    .py_1()
                                    .border_1()
                                    .border_color(rgb(0x404249))
                                    .bg(rgb(0x404249))
                                    .child(name.clone()),
                                Press::new("watch-play-btn", name.clone()),
                                cx,
                                move |v, _, cx| {
                                    let now = now_ms() as u64;
                                    v.act(
                                        |s| {
                                            let pos = s
                                                .watch
                                                .as_ref()
                                                .map(|p| p.position_at(now))
                                                .unwrap_or(0);
                                            s.watch_play(pos)
                                        },
                                        cx,
                                    );
                                    cx.notify();
                                },
                            )
                        })
                        .child({
                            let name = tx(Msg::WatchPause);
                            self.press(
                                div()
                                    .px_2()
                                    .py_1()
                                    .border_1()
                                    .border_color(rgb(0x404249))
                                    .bg(rgb(0x404249))
                                    .child(name.clone()),
                                Press::new("watch-pause-btn", name.clone()),
                                cx,
                                move |v, _, cx| {
                                    let now = now_ms() as u64;
                                    v.act(
                                        |s| {
                                            let pos = s
                                                .watch
                                                .as_ref()
                                                .map(|p| p.position_at(now))
                                                .unwrap_or(0);
                                            s.watch_pause(pos)
                                        },
                                        cx,
                                    );
                                    cx.notify();
                                },
                            )
                        })
                        .child({
                            let name = tx(Msg::WatchSeekBack);
                            self.press(
                                div()
                                    .px_2()
                                    .py_1()
                                    .border_1()
                                    .border_color(rgb(0x404249))
                                    .bg(rgb(0x404249))
                                    .child(name.clone()),
                                Press::new("watch-seek-back-btn", name.clone()),
                                cx,
                                move |v, _, cx| {
                                    let now = now_ms() as u64;
                                    v.act(
                                        |s| {
                                            let pos = s
                                                .watch
                                                .as_ref()
                                                .map(|p| p.position_at(now).saturating_sub(10_000))
                                                .unwrap_or(0);
                                            s.watch_seek(pos)
                                        },
                                        cx,
                                    );
                                    cx.notify();
                                },
                            )
                        })
                        .child({
                            let name = tx(Msg::WatchSeekForward);
                            self.press(
                                div()
                                    .px_2()
                                    .py_1()
                                    .border_1()
                                    .border_color(rgb(0x404249))
                                    .bg(rgb(0x404249))
                                    .child(name.clone()),
                                Press::new("watch-seek-forward-btn", name.clone()),
                                cx,
                                move |v, _, cx| {
                                    let now = now_ms() as u64;
                                    v.act(
                                        |s| {
                                            let pos = s
                                                .watch
                                                .as_ref()
                                                .map(|p| {
                                                    (p.position_at(now) + 10_000)
                                                        .min(crate::state::WATCH_MAX_POSITION_MS)
                                                })
                                                .unwrap_or(0);
                                            s.watch_seek(pos)
                                        },
                                        cx,
                                    );
                                    cx.notify();
                                },
                            )
                        })
                    })
                    .child({
                        let name = i18n::t(Msg::SyncNow);
                        self.press(
                            div()
                                .px_2()
                                .py_1()
                                .border_1()
                                .border_color(rgb(0x404249))
                                .bg(rgb(0x404249))
                                .child(name),
                            Press::new("watch-sync-btn", name),
                            cx,
                            move |v, _, cx| {
                                v.act(|s| s.watch_sync_request(), cx);
                                cx.notify();
                            },
                        )
                    })
                    .child({
                        let name = tx(Msg::Leave);
                        self.press(
                            div()
                                .px_2()
                                .py_1()
                                .border_1()
                                .border_color(rgb(0x404249))
                                .bg(rgb(0x404249))
                                .child(name.clone()),
                            Press::new("watch-leave-btn", name.clone()),
                            cx,
                            move |v, _, cx| {
                                v.act(|s| s.leave_watch(), cx);
                                cx.notify();
                            },
                        )
                    }),
            );
        if let Some(notice) = panel.notice.as_ref() {
            el = el.child(
                div()
                    .text_size(px(12.))
                    .text_color(rgb(0xf0b232))
                    .child(notice.clone()),
            );
        }
        Some(el.into_any_element())
    }

    /// Native notifications panel (workstream G7): attention inbox entries with mark-read.
    fn notifications_panel(
        &self,
        _window: &Window,
        cx: &Context<Self>,
    ) -> Option<gpui::AnyElement> {
        let notifications = self.state.notifications.as_ref()?;
        let locale = i18n::locale();
        let tx = |msg: Msg| i18n::text(locale, msg).to_string();
        let mut panel = div()
            .id("notifications-panel")
            .w_full()
            .h_full()
            .flex()
            .flex_col()
            .bg(rgb(0x2b2d31))
            .child(
                div()
                    .px_3()
                    .py_2()
                    .border_b_1()
                    .border_color(rgb(0x1f2023))
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .font_weight(FontWeight::BOLD)
                            .child(tx(Msg::Notifications)),
                    ),
            );
        if notifications.loading {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(rgb(0x949ba4))
                    .child(tx(Msg::Loading)),
            );
        } else if let Some(e) = notifications.error.as_deref() {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(rgb(0xf0b232))
                    .child(format!(
                        "{}: {e}",
                        tx(Msg::LabeledError).replace("{label}", &tx(Msg::Notifications))
                    )),
            );
        } else if notifications.items.is_empty() {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(rgb(0x949ba4))
                    .child(tx(Msg::SearchNoResults)),
            );
        } else {
            let counts = &notifications.counts;
            let total = counts.all;
            panel = panel.child(
                div()
                    .px_3()
                    .py_1()
                    .text_size(px(11.))
                    .text_color(rgb(0x949ba4))
                    .child(format!("{total} {}", tx(Msg::SearchResults))),
            );
            let items: Vec<_> = notifications
                .items
                .iter()
                .enumerate()
                .map(|(ix, item)| {
                    let label = match item.kind.as_str() {
                        "mention" => format!(
                            "@{}",
                            item.sender
                                .as_ref()
                                .map(|s| s.display_name.clone())
                                .unwrap_or_default()
                        ),
                        "reply" => item
                            .sender
                            .as_ref()
                            .map(|s| s.display_name.clone())
                            .unwrap_or_default(),
                        "watch" => item
                            .sender
                            .as_ref()
                            .map(|s| s.display_name.clone())
                            .unwrap_or_default(),
                        "dm" => format!(
                            "DM: {}",
                            item.sender
                                .as_ref()
                                .map(|s| s.display_name.clone())
                                .unwrap_or_default()
                        ),
                        "gdm" => format!(
                            "GDM: {}",
                            item.sender
                                .as_ref()
                                .map(|s| s.display_name.clone())
                                .unwrap_or_default()
                        ),
                        "reminder" => i18n::t(Msg::ReminderItem).to_string(),
                        _ => item.kind.clone(),
                    };
                    let preview = item.preview.as_deref().unwrap_or("");
                    let item_id = item.id.clone();
                    {
                        let name = format!("{label}: {preview}");
                        self.press(
                            div()
                                .px_2()
                                .py_1()
                                .border_b_1()
                                .border_color(rgb(0x1f2023))
                                .text_size(px(12.))
                                .child(name.clone()),
                            Press::new(format!("notification-item-{}", ix), name.clone()),
                            cx,
                            move |v, _, cx| {
                                let cmds = v.state.mark_inbox_read(&item_id);
                                v.dispatch(cmds, cx);
                                cx.notify();
                            },
                        )
                    }
                })
                .collect();
            panel = panel.child(div().flex_1().children(items));
            panel = panel.child({
                let name = tx(Msg::OpReadReceipt).to_string();
                self.press(
                    div()
                        .px_3()
                        .py_1()
                        .text_size(px(12.))
                        .text_color(rgb(0x949ba4))
                        .child(name.clone()),
                    Press::new("notifications-read-all", name.clone()),
                    cx,
                    move |v, _, cx| {
                        let cmds = v.state.mark_inbox_read_all();
                        v.dispatch(cmds, cx);
                        cx.notify();
                    },
                )
            });
        }
        Some(panel.into_any_element())
    }

    /// Native notification preferences panel (workstream G7): channel/server mute levels
    /// and watch words.
    fn notification_prefs_panel(
        &self,
        _window: &Window,
        cx: &Context<Self>,
    ) -> Option<gpui::AnyElement> {
        let notifications = self.state.notifications.as_ref()?;
        let locale = i18n::locale();
        let tx = |msg: Msg| i18n::text(locale, msg).to_string();
        let mut panel = div()
            .id("notification-prefs-panel")
            .w_full()
            .h_full()
            .flex()
            .flex_col()
            .bg(rgb(0x2b2d31))
            .child(
                div()
                    .px_3()
                    .py_2()
                    .border_b_1()
                    .border_color(rgb(0x1f2023))
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .font_weight(FontWeight::BOLD)
                            .child(tx(Msg::ServerPref)),
                    ),
            );
        let label = tx(Msg::SystemNotices);
        let on = self.state.alerts.on();
        let look = div()
            .m_3()
            .px_2()
            .rounded(px(4.))
            .bg(rgb(if on { 0x5865f2 } else { 0x404249 }))
            .child(label.clone());
        let press = Press::new("system-notices", label).on(on);
        panel = panel.child(self.press(look, press, cx, |v, _, cx| {
            v.state.toggle_alerts();
            cx.notify();
        }));
        if notifications.prefs_loading {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(rgb(0x949ba4))
                    .child(tx(Msg::Loading)),
            );
            return Some(panel.into_any_element());
        }
        if let Some(e) = notifications.prefs_error.as_deref() {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(rgb(0xf0b232))
                    .child(format!(
                        "{}: {e}",
                        tx(Msg::LabeledError).replace("{label}", &tx(Msg::ServerPref))
                    )),
            );
            return Some(panel.into_any_element());
        }
        let prefs = notifications.prefs.as_ref();
        let level = prefs.map(|p| p.server_level.as_str()).unwrap_or("all");
        let mute_until = prefs.and_then(|p| p.server_mute_until);
        let muted = mute_until.is_some_and(|t| t > 0.0);
        let level_el = div()
            .text_size(px(12.))
            .text_color(rgb(0xdbdee1))
            .child(format!("{}: {}", tx(Msg::MuteServer), level));
        let status_el = div()
            .text_size(px(11.))
            .text_color(rgb(0x949ba4))
            .child(if muted {
                format!("{} {}", tx(Msg::MuteServer), mute_until.unwrap_or(0.0))
            } else {
                tx(Msg::UnmuteServer).to_string()
            });
        let mute_btn = {
            let name = tx(Msg::MuteServer);
            self.press(
                div()
                    .px_2()
                    .py_1()
                    .border_1()
                    .border_color(rgb(0x404249))
                    .bg(rgb(0x404249))
                    .text_size(px(11.))
                    .child(name.clone()),
                Press::new("mute-server-btn", name.clone()),
                cx,
                move |v, _, cx| {
                    let server_id = v.state.selected_server.clone().unwrap_or_default();
                    let cmds = v.state.put_server_pref(&server_id, "mute", None);
                    v.dispatch(cmds, cx);
                    cx.notify();
                },
            )
        };
        let unmute_btn = {
            let name = tx(Msg::UnmuteServer);
            self.press(
                div()
                    .px_2()
                    .py_1()
                    .border_1()
                    .border_color(rgb(0x404249))
                    .bg(rgb(0x404249))
                    .text_size(px(11.))
                    .child(name.clone()),
                Press::new("unmute-server-btn", name.clone()),
                cx,
                move |v, _, cx| {
                    let server_id = v.state.selected_server.clone().unwrap_or_default();
                    let cmds = v.state.put_server_pref(&server_id, "all", None);
                    v.dispatch(cmds, cx);
                    cx.notify();
                },
            )
        };
        let prefs_section = div()
            .px_3()
            .py_2()
            .flex()
            .flex_col()
            .gap_1()
            .child(level_el)
            .child(status_el)
            .child(mute_btn)
            .child(unmute_btn);
        panel = panel.child(prefs_section);
        // Channel mute section
        let channel_id = self.state.selected_channel.clone().unwrap_or_default();
        let channel_pref = notifications
            .prefs
            .as_ref()
            .and_then(|p| p.channels.iter().find(|cp| cp.channel_id == channel_id));
        let channel_level = channel_pref.map(|cp| cp.level.as_str()).unwrap_or("all");
        let channel_mute_until = channel_pref.and_then(|cp| cp.mute_until);
        let channel_muted = channel_mute_until.is_some_and(|t| t > 0.0);
        let channel_level_el = div()
            .text_size(px(12.))
            .text_color(rgb(0xdbdee1))
            .child(format!("{}: {}", tx(Msg::MuteChannel), channel_level));
        let channel_status_el =
            div()
                .text_size(px(11.))
                .text_color(rgb(0x949ba4))
                .child(if channel_muted {
                    format!(
                        "{} {}",
                        tx(Msg::MuteChannel),
                        channel_mute_until.unwrap_or(0.0)
                    )
                } else {
                    tx(Msg::UnmuteChannel).to_string()
                });
        let channel_mute_btn = {
            let name = tx(Msg::MuteChannel);
            self.press(
                div()
                    .px_2()
                    .py_1()
                    .border_1()
                    .border_color(rgb(0x404249))
                    .bg(rgb(0x404249))
                    .text_size(px(11.))
                    .child(name.clone()),
                Press::new("mute-channel-btn", name.clone()),
                cx,
                move |v, _, cx| {
                    let cid = v.state.selected_channel.clone().unwrap_or_default();
                    let cmds = v.state.put_channel_pref(&cid, "mute", None);
                    v.dispatch(cmds, cx);
                    cx.notify();
                },
            )
        };
        let channel_unmute_btn = {
            let name = tx(Msg::UnmuteChannel);
            self.press(
                div()
                    .px_2()
                    .py_1()
                    .border_1()
                    .border_color(rgb(0x404249))
                    .bg(rgb(0x404249))
                    .text_size(px(11.))
                    .child(name.clone()),
                Press::new("unmute-channel-btn", name.clone()),
                cx,
                move |v, _, cx| {
                    let cid = v.state.selected_channel.clone().unwrap_or_default();
                    let cmds = v.state.put_channel_pref(&cid, "all", None);
                    v.dispatch(cmds, cx);
                    cx.notify();
                },
            )
        };
        let channel_prefs_section = div()
            .px_3()
            .py_2()
            .flex()
            .flex_col()
            .gap_1()
            .child(channel_level_el)
            .child(channel_status_el)
            .child(channel_mute_btn)
            .child(channel_unmute_btn);
        panel = panel.child(channel_prefs_section);
        // Watch words section
        let watch_words: Vec<String> = notifications
            .prefs
            .as_ref()
            .map(|p| p.watch_words.clone())
            .unwrap_or_default();
        let watch_header = div()
            .px_3()
            .py_2()
            .border_t_1()
            .border_color(rgb(0x1f2023))
            .flex()
            .flex_col()
            .gap_1()
            .child(
                div()
                    .font_weight(FontWeight::BOLD)
                    .child(tx(Msg::WatchWords)),
            );
        panel = panel.child(watch_header);
        // Check if we're currently editing a word (needs to be available in outer scope)
        let editing_idx = notifications.editing_watch_word_idx;
        let editing_original = notifications.editing_watch_word_original.as_ref();

        if watch_words.is_empty() {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(rgb(0x949ba4))
                    .child(i18n::text(i18n::locale(), Msg::WatchWordsPlaceholder).to_string()),
            );
        } else {
            // Clone watch_words for the map closure
            let watch_words_for_map = watch_words.clone();
            let words_el: Vec<_> = watch_words_for_map
                .iter()
                .enumerate()
                .map(|(idx, w)| {
                    let word = w.clone();
                    let is_editing = editing_idx == Some(idx);

                    if is_editing {
                        // Editing mode: show input field with Save/Cancel buttons
                        let original = editing_original.cloned().unwrap_or_default();
                        div()
                            .px_2()
                            .py_1()
                            .border_1()
                            .border_color(rgb(0x404249))
                            .bg(rgb(0x383a3f))
                            .text_size(px(11.))
                            .flex()
                            .items_center()
                            .gap_1()
                            .child(
                                div()
                                    .flex_1()
                                    .px_2()
                                    .py_1()
                                    .border_1()
                                    .border_color(rgb(0x404249))
                                    .bg(rgb(0x383a3f))
                                    .text_size(px(11.))
                                    .child(self.watch_words_text_field.clone()),
                            )
                            .child({
                                let name = tx(Msg::SaveRole);
                                self.press(
                                    div()
                                        .px_1()
                                        .py_0p5()
                                        .border_1()
                                        .border_color(rgb(0x404249))
                                        .bg(rgb(0x404249))
                                        .text_size(px(10.))
                                        .child(name.clone()),
                                    Press::new(format!("watch-word-save-{idx}"), name.clone()),
                                    cx,
                                    move |v, _, cx| {
                                        let server_id =
                                            v.state.selected_server.clone().unwrap_or_default();
                                        let new_word = v
                                            .watch_words_text_field
                                            .read(cx)
                                            .text()
                                            .trim()
                                            .to_string();
                                        let current_words = v
                                            .state
                                            .notifications
                                            .as_ref()
                                            .and_then(|n| n.prefs.as_ref())
                                            .map(|p| p.watch_words.clone())
                                            .unwrap_or_default();
                                        if idx < current_words.len() && !new_word.is_empty() {
                                            let mut words = current_words;
                                            words[idx] = new_word;
                                            // Deduplicate and limit to 10
                                            words.sort();
                                            words.dedup();
                                            words.truncate(10);
                                            // Do NOT clear editing state here - server response will handle it
                                            let cmds = v.state.put_watch_words(&server_id, words).0;
                                            v.dispatch(cmds, cx);
                                        }
                                        cx.notify();
                                    },
                                )
                            })
                            .child({
                                let name = tx(Msg::ModerationCancel);
                                self.press(
                                    div()
                                        .px_1()
                                        .py_0p5()
                                        .border_1()
                                        .border_color(rgb(0x404249))
                                        .bg(rgb(0x404249))
                                        .text_size(px(10.))
                                        .text_color(rgb(0xf04747))
                                        .child(name.clone()),
                                    Press::new(format!("watch-word-cancel-{idx}"), name.clone()),
                                    cx,
                                    move |v, _, cx| {
                                        // Cancel: restore original word in input, clear editing state
                                        v.watch_words_text_field
                                            .update(cx, |f, cx| f.set_text(&original, cx));
                                        if let Some(n) = v.state.notifications.as_mut() {
                                            n.editing_watch_word_idx = None;
                                            n.editing_watch_word_original = None;
                                        }
                                        cx.notify();
                                    },
                                )
                            })
                    } else {
                        // Normal mode: show word with Edit/Remove buttons
                        div()
                            .px_2()
                            .py_1()
                            .border_1()
                            .border_color(rgb(0x404249))
                            .bg(rgb(0x383a3f))
                            .text_size(px(11.))
                            .flex()
                            .items_center()
                            .gap_1()
                            .child(word.clone())
                            .child({
                                let name = tx(Msg::EditWatchWord);
                                self.press(
                                    div()
                                        .px_1()
                                        .py_0p5()
                                        .border_1()
                                        .border_color(rgb(0x404249))
                                        .bg(rgb(0x404249))
                                        .text_size(px(10.))
                                        .child(name.clone()),
                                    Press::new(
                                        format!("watch-word-edit-{idx}"),
                                        format!("{}: {word}", tx(Msg::EditWatchWord)),
                                    ),
                                    cx,
                                    move |v, _, cx| {
                                        let current_words = v
                                            .state
                                            .notifications
                                            .as_ref()
                                            .and_then(|n| n.prefs.as_ref())
                                            .map(|p| p.watch_words.clone())
                                            .unwrap_or_default();
                                        if idx < current_words.len() {
                                            // Enter editing mode: pre-fill input, set editing state
                                            v.watch_words_text_field.update(cx, |f, cx| {
                                                f.set_text(&current_words[idx], cx)
                                            });
                                            if let Some(n) = v.state.notifications.as_mut() {
                                                n.editing_watch_word_idx = Some(idx);
                                                n.editing_watch_word_original =
                                                    Some(current_words[idx].clone());
                                            }
                                        }
                                        cx.notify();
                                    },
                                )
                            })
                            .child({
                                let name = tx(Msg::RemoveWatchWord);
                                self.press(
                                    div()
                                        .px_1()
                                        .py_0p5()
                                        .border_1()
                                        .border_color(rgb(0x404249))
                                        .bg(rgb(0x404249))
                                        .text_size(px(10.))
                                        .text_color(rgb(0xf04747))
                                        .child(name.clone()),
                                    Press::new(
                                        format!("watch-word-remove-{idx}"),
                                        format!("{}: {word}", tx(Msg::RemoveWatchWord)),
                                    ),
                                    cx,
                                    move |v, _, cx| {
                                        let server_id =
                                            v.state.selected_server.clone().unwrap_or_default();
                                        let current_words = v
                                            .state
                                            .notifications
                                            .as_ref()
                                            .and_then(|n| n.prefs.as_ref())
                                            .map(|p| p.watch_words.clone())
                                            .unwrap_or_default();
                                        if idx < current_words.len() {
                                            let mut words = current_words;
                                            words.remove(idx);
                                            let cmds = v.state.put_watch_words(&server_id, words).0;
                                            v.dispatch(cmds, cx);
                                        }
                                        cx.notify();
                                    },
                                )
                            })
                    }
                })
                .collect();
            panel = panel.child(div().flex().flex_wrap().gap_1().children(words_el));
            // Clear all button (disabled while editing)
            if editing_idx.is_none() {
                panel = panel.child(div().px_3().py_1().child({
                    let name = tx(Msg::ClearWatchWords);
                    self.press(
                        div()
                            .px_2()
                            .py_1()
                            .border_1()
                            .border_color(rgb(0x404249))
                            .bg(rgb(0x404249))
                            .text_size(px(11.))
                            .text_color(rgb(0xf04747))
                            .child(name.clone()),
                        Press::new("watch-words-clear", name.clone()),
                        cx,
                        move |v, _, cx| {
                            let server_id = v.state.selected_server.clone().unwrap_or_default();
                            let cmds = v.state.put_watch_words(&server_id, vec![]).0;
                            v.dispatch(cmds, cx);
                            cx.notify();
                        },
                    )
                }));
            }
        }
        // Watch words input (only for adding new words, not when editing)
        if editing_idx.is_none() {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .flex()
                    .gap_1()
                    .child(
                        div()
                            .flex_1()
                            .px_2()
                            .py_1()
                            .border_1()
                            .border_color(rgb(0x404249))
                            .bg(rgb(0x383a3f))
                            .text_size(px(11.))
                            .child(self.watch_words_text_field.clone()),
                    )
                    .child({
                        let name = i18n::t(Msg::Add);
                        self.press(
                            div()
                                .px_2()
                                .py_1()
                                .border_1()
                                .border_color(rgb(0x404249))
                                .bg(rgb(0x404249))
                                .text_size(px(11.))
                                .child(name),
                            Press::new("watch-words-add", name),
                            cx,
                            move |v, _, cx| {
                                let server_id = v.state.selected_server.clone().unwrap_or_default();
                                let watch_words_text =
                                    v.watch_words_text_field.read(cx).text().trim().to_string();
                                let new_words: Vec<String> = watch_words_text
                                    .split_whitespace()
                                    .map(|w| w.to_string())
                                    .collect();
                                if !new_words.is_empty() {
                                    let current_words = v
                                        .state
                                        .notifications
                                        .as_ref()
                                        .and_then(|n| n.prefs.as_ref())
                                        .map(|p| p.watch_words.clone())
                                        .unwrap_or_default();
                                    let mut all_words = current_words;
                                    all_words.extend(new_words);
                                    // Deduplicate and limit to 10
                                    all_words.sort();
                                    all_words.dedup();
                                    all_words.truncate(10);
                                    let cmds = v.state.put_watch_words(&server_id, all_words).0;
                                    v.dispatch(cmds, cx);
                                    // Clear input after adding
                                    v.watch_words_text_field
                                        .update(cx, |f, cx| f.set_text("", cx));
                                }
                                cx.notify();
                            },
                        )
                    }),
            );
        }
        Some(panel.into_any_element())
    }

    /// Native moderation panel (workstream G7): reports, audit log, member actions.
    fn clear_moderation_inputs(&mut self, cx: &mut Context<Self>) {
        self.moderation_target
            .update(cx, |f, cx| f.set_text("", cx));
        self.moderation_reason
            .update(cx, |f, cx| f.set_text("", cx));
    }

    fn request_member_confirmation(&mut self, action: &str, cx: &mut Context<Self>) {
        let target = self.moderation_target.read(cx).text().trim().to_string();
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
        let member_id = self.moderation_target.read(cx).text().trim().to_string();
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
            "delete_automod" => Msg::ModerationDeleteRule,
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
            .border_color(rgb(0xf0b232))
            .child(div().font_weight(FontWeight::BOLD).child(tx(label)))
            .child(format!(
                "{}: {}",
                tx(Msg::ModerationServerId),
                pending.server_id
            ))
            .child(format!(
                "{}: {}",
                tx(Msg::ModerationTargetId),
                pending.target
            ));
        if matches!(pending.action.as_str(), "kick" | "ban") {
            panel = panel.child(format!(
                "{}: {}",
                tx(Msg::ModerationReason),
                pending.details
            ));
        }
        if matches!(pending.action.as_str(), "assign_role" | "remove_role") {
            panel = panel
                .child(format!("{}: {}", tx(Msg::RoleName), pending.details))
                .child(tx(Msg::ModerationRoleUnavailable));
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
                    .border_color(rgb(0x404249))
                    .focus(|style| style.border_color(rgb(0xf0b232)))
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

    fn moderation_panel(&self, _window: &Window, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let moderation = self.state.moderation.as_ref()?;
        let locale = i18n::locale();
        let tx = |msg: Msg| i18n::text(locale, msg).to_string();
        let mut panel = div()
            .id("moderation-panel")
            .w_full()
            .h_full()
            .flex()
            .flex_col()
            .bg(rgb(0x2b2d31))
            .child(
                div()
                    .px_3()
                    .py_2()
                    .border_b_1()
                    .border_color(rgb(0x1f2023))
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .font_weight(FontWeight::BOLD)
                            .child(tx(Msg::Moderation)),
                    ),
            );
        panel = panel.child(
            div()
                .px_3()
                .py_2()
                .flex()
                .flex_col()
                .gap_1()
                .child(tx(Msg::ModerationMemberId))
                .child(self.moderation_target.clone())
                .child(tx(Msg::ModerationReason))
                .child(self.moderation_reason.clone())
                .child(
                    div().flex().flex_wrap().gap_1().children(
                        [
                            ("timeout", Msg::ModerationTimeoutFive),
                            ("kick", Msg::KickMember),
                            ("ban", Msg::BanMember),
                            ("unban", Msg::UnbanMember),
                        ]
                        .into_iter()
                        .enumerate()
                        .map(|(index, (action, msg))| {
                            let name = tx(msg);
                            self.press(
                                div()
                                    .px_2()
                                    .py_1()
                                    .border_1()
                                    .border_color(rgb(0x404249))
                                    .child(name.clone()),
                                Press::new(
                                    format!("moderation-member-action-{}", index),
                                    name.clone(),
                                ),
                                cx,
                                move |v, _, cx| v.request_member_confirmation(action, cx),
                            )
                        }),
                    ),
                ),
        );
        if moderation.reports_loading {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(rgb(0x949ba4))
                    .child(tx(Msg::Loading)),
            );
        } else if let Some(e) = moderation.reports_error.as_deref() {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(rgb(0xf0b232))
                    .child(format!(
                        "{}: {e}",
                        tx(Msg::LabeledError).replace("{label}", &tx(Msg::Moderation))
                    )),
            );
        } else if moderation.reports.is_empty() {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(rgb(0x949ba4))
                    .child(tx(Msg::SearchNoResults)),
            );
        } else {
            panel = panel.child(
                div()
                    .px_3()
                    .py_1()
                    .text_size(px(11.))
                    .text_color(rgb(0x949ba4))
                    .child(format!(
                        "{} {}",
                        moderation.reports.len(),
                        tx(Msg::SearchResults)
                    )),
            );
            let rows: Vec<_> = moderation
                .reports
                .iter()
                .enumerate()
                .map(|(ix, report)| {
                    {
                        self.press(
                            div()
                                .px_2()
                                .py_1()
                                .border_b_1()
                                .border_color(rgb(0x1f2023))
                                .text_size(px(12.))
                                .when(moderation.selected_report_idx == Some(ix), |d| {
                                    d.bg(rgb(0x404249))
                                })
                                .children(report.lines(locale).into_iter().enumerate().map(
                                    |(line, text)| {
                                        div()
                                            .when(line != 1, |d| {
                                                d.text_size(px(11.)).text_color(rgb(0x949ba4))
                                            })
                                            .child(text)
                                    },
                                )),
                            Press::new(
                                format!("moderation-report-{}", ix),
                                report.lines(locale).join(", "),
                            ),
                            cx,
                            move |v, _, cx| {
                                // Selection alone never resolves a report.
                                v.state.confirm_destructive_cancel();
                                if let Some(m) = v.state.moderation.as_mut() {
                                    m.selected_report_idx = Some(ix);
                                }
                                cx.notify();
                            },
                        )
                    }
                })
                .collect();
            panel = panel.child(div().flex_1().children(rows));
            panel = panel.child(
                div().flex().gap_2().px_3().py_1().children(
                    [
                        ("resolve_report", Msg::ResolveReport),
                        ("dismiss_report", Msg::DismissReport),
                    ]
                    .into_iter()
                    .enumerate()
                    .map(|(index, (action, msg))| {
                        let name = tx(msg);
                        self.press(
                            div()
                                .px_2()
                                .py_1()
                                .border_1()
                                .border_color(rgb(0x404249))
                                .child(name.clone()),
                            Press::new(format!("moderation-report-action-{}", index), name.clone()),
                            cx,
                            move |v, _, cx| v.request_report_confirmation(action, cx),
                        )
                    }),
                ),
            );
            // Audit log section
            if !moderation.audit_log.is_empty() {
                panel = panel.child(
                    div()
                        .px_3()
                        .py_1()
                        .border_t_1()
                        .border_color(rgb(0x1f2023))
                        .flex()
                        .flex_col()
                        .gap_1()
                        .child(
                            div()
                                .font_weight(FontWeight::BOLD)
                                .text_size(px(11.))
                                .child(tx(Msg::AuditLog)),
                        ),
                );
                let entries: Vec<_> = moderation
                    .audit_log
                    .iter()
                    .enumerate()
                    .map(|(ix, entry)| {
                        div()
                            .id(("audit-log-entry", ix))
                            .px_2()
                            .py_1()
                            .border_b_1()
                            .border_color(rgb(0x1f2023))
                            .text_size(px(11.))
                            .text_color(rgb(0x949ba4))
                            .child(format!(
                                "{} · {} · {}",
                                entry.action.as_deref().unwrap_or("action"),
                                entry.target_name.as_deref().unwrap_or("?"),
                                entry.detail.as_deref().unwrap_or("")
                            ))
                    })
                    .collect();
                panel = panel.child(div().flex().flex_col().gap_0p5().children(entries));
            }
            // Bans section
            if !moderation.bans.is_empty() {
                panel = panel.child(
                    div()
                        .px_3()
                        .py_1()
                        .border_t_1()
                        .border_color(rgb(0x1f2023))
                        .flex()
                        .flex_col()
                        .gap_1()
                        .child(
                            div()
                                .font_weight(FontWeight::BOLD)
                                .text_size(px(11.))
                                .child(tx(Msg::BanMember)),
                        ),
                );
                let ban_entries: Vec<_> = moderation
                    .bans
                    .iter()
                    .enumerate()
                    .map(|(ix, ban)| {
                        div()
                            .id(("ban-entry", ix))
                            .px_2()
                            .py_1()
                            .border_b_1()
                            .border_color(rgb(0x1f2023))
                            .text_size(px(11.))
                            .text_color(rgb(0x949ba4))
                            .child(format!(
                                "{} · {}",
                                ban.name(),
                                ban.reason.as_deref().unwrap_or("")
                            ))
                            .into_any_element()
                    })
                    .collect();
                panel = panel.child(div().flex().flex_col().gap_0p5().children(ban_entries));
            }
        }
        Some(panel.into_any_element())
    }

    /// Native roles panel (workstream G7): server role list with create/edit/delete,
    /// member assignment and permission display.
    fn roles_panel(&self, _window: &Window, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let locale = i18n::locale();
        let tx = |msg: Msg| i18n::text(locale, msg).to_string();
        let moderation = self.state.moderation.as_ref()?;
        let server_id = self.state.selected_server.clone().unwrap_or_default();
        let mut panel = div()
            .id("roles-panel")
            .w_full()
            .h_full()
            .flex()
            .flex_col()
            .bg(rgb(0x2b2d31))
            .child(
                div()
                    .px_3()
                    .py_2()
                    .border_b_1()
                    .border_color(rgb(0x1f2023))
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(div().font_weight(FontWeight::BOLD).child(tx(Msg::Roles))),
            );
        panel = panel.child(
            div()
                .px_3()
                .py_2()
                .flex()
                .flex_col()
                .gap_1()
                .child(tx(Msg::ModerationMemberId))
                .child(self.moderation_target.clone())
                .child(tx(Msg::ModerationRoleUnavailable)),
        );
        if moderation.roles_error.as_deref().is_some() {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(rgb(0xf0b232))
                    .child(format!(
                        "{}: {}",
                        tx(Msg::LabeledError).replace("{label}", &tx(Msg::Roles)),
                        moderation.roles_error.as_deref().unwrap_or("")
                    )),
            );
        } else {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .text_size(px(12.))
                            .text_color(rgb(0xdbdee1))
                            .child(format!("{}: {}", tx(Msg::ServerPref), server_id)),
                    )
                    .child({
                        let name = tx(Msg::Loading);
                        self.press(
                            div()
                                .px_2()
                                .py_1()
                                .border_1()
                                .border_color(rgb(0x404249))
                                .bg(rgb(0x404249))
                                .text_size(px(11.))
                                .child(name.clone()),
                            Press::new("load-roles-btn", name.clone()),
                            cx,
                            move |v, _, cx| {
                                let sid = v.state.selected_server.clone().unwrap_or_default();
                                let cmds = v.state.load_roles(&sid);
                                v.dispatch(cmds, cx);
                                cx.notify();
                            },
                        )
                    }),
            );
            // Role list
            if moderation.roles.is_empty() {
                panel = panel.child(
                    div()
                        .px_3()
                        .py_2()
                        .text_size(px(12.))
                        .text_color(rgb(0x949ba4))
                        .child(i18n::t(Msg::NoRolesFound)),
                );
            } else {
                let header_row = div()
                    .px_2()
                    .py_1()
                    .flex()
                    .gap_2()
                    .text_size(px(11.))
                    .text_color(rgb(0x949ba4))
                    .child(i18n::t(Msg::ColumnName))
                    .child(i18n::t(Msg::ColumnColor))
                    .child(i18n::t(Msg::ColumnPosition))
                    .child(i18n::t(Msg::Permissions))
                    .child(i18n::t(Msg::ColumnActions));
                panel = panel.child(header_row);

                // Check if we're currently editing a role
                let editing_idx = moderation.editing_role_idx;
                let editing_original = moderation.editing_role_original.clone();

                // Filter roles for this server and collect OWNED data for closures
                let server_roles: Vec<(usize, String, String, String, u64, i32)> = moderation
                    .roles
                    .iter()
                    .filter(|role| role.server_id == server_id)
                    .enumerate()
                    .map(|(ix, role)| {
                        (
                            ix,
                            role.id.clone(),
                            role.name.clone(),
                            role.color.clone(),
                            role.permissions,
                            role.position,
                        )
                    })
                    .collect();

                let role_rows: Vec<_> = server_roles
                    .into_iter()
                    .map(
                        |(
                            server_ix,
                            role_id,
                            role_name,
                            role_color,
                            role_permissions,
                            role_position,
                        )| {
                            let role_id = role_id.clone();
                            let role_name = role_name.clone();
                            let role_color = role_color.clone();
                            let assign_role_id = role_id.clone();
                            let remove_role_id = role_id.clone();
                            let assign_server_id = server_id.clone();
                            let remove_server_id = server_id.clone();
                            let delete_server_id = server_id.clone();
                            let delete_role_id = role_id.clone();
                            let is_editing = editing_idx == Some(server_ix);
                            let editing_original = editing_original.clone();

                            if is_editing {
                                // Editing mode: show inline form with Save/Cancel
                                div()
                                    .id(("role-row-edit", server_ix))
                                    .px_2()
                                    .py_1()
                                    .border_b_1()
                                    .border_color(rgb(0x1f2023))
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .text_size(px(12.))
                                    .text_color(rgb(0xdbdee1))
                                    .child(
                                        div()
                                            .w(px(16.))
                                            .h(px(16.))
                                            .rounded(px(8.))
                                            .bg(rgb(u32::from_str_radix(
                                                role_color.trim_start_matches('#'),
                                                16,
                                            )
                                            .unwrap_or(0x99aab5)))
                                            .child(format!("  {}", role_name)),
                                    )
                                    .child(
                                        div()
                                            .w(px(80.))
                                            .px_2()
                                            .py_1()
                                            .border_1()
                                            .border_color(rgb(0x404249))
                                            .bg(rgb(0x383a3f))
                                            .text_size(px(11.))
                                            .child(self.role_color_text_field.clone()),
                                    )
                                    .child(
                                        div()
                                            .w(px(100.))
                                            .px_2()
                                            .py_1()
                                            .border_1()
                                            .border_color(rgb(0x404249))
                                            .bg(rgb(0x383a3f))
                                            .text_size(px(11.))
                                            .child(self.role_permissions_text_field.clone()),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .gap_1()
                                            .child({
                                                let name = tx(Msg::SaveRole);
                                                self.press(
                                                    div()
                                                        .px_1()
                                                        .py_0p5()
                                                        .border_1()
                                                        .border_color(rgb(0x404249))
                                                        .bg(rgb(0x404249))
                                                        .text_size(px(10.))
                                                        .child(name.clone()),
                                                    Press::new(
                                                        format!("role-save-{server_ix}"),
                                                        name.clone(),
                                                    ),
                                                    cx,
                                                    move |v, _, cx| {
                                                        let sid = v
                                                            .state
                                                            .selected_server
                                                            .clone()
                                                            .unwrap_or_default();
                                                        let name = v
                                                            .role_name_text_field
                                                            .read(cx)
                                                            .text()
                                                            .trim()
                                                            .to_string();
                                                        let color = v
                                                            .role_color_text_field
                                                            .read(cx)
                                                            .text()
                                                            .trim()
                                                            .to_string();
                                                        let perms_str = v
                                                            .role_permissions_text_field
                                                            .read(cx)
                                                            .text()
                                                            .trim()
                                                            .to_string();
                                                        let cmds = v.state.save_role_edit(
                                                            &sid, &name, &color, &perms_str,
                                                        );
                                                        v.dispatch(cmds, cx);
                                                        cx.notify();
                                                    },
                                                )
                                            })
                                            .child({
                                                let name = tx(Msg::ModerationCancel);
                                                self.press(
                                                    div()
                                                        .px_1()
                                                        .py_0p5()
                                                        .border_1()
                                                        .border_color(rgb(0x8b0000))
                                                        .bg(rgb(0x8b0000))
                                                        .text_size(px(10.))
                                                        .text_color(rgb(0xf04747))
                                                        .child(name.clone()),
                                                    Press::new(
                                                        format!("role-cancel-{server_ix}"),
                                                        name.clone(),
                                                    ),
                                                    cx,
                                                    move |v, _, cx| {
                                                        // Restore original values in form fields
                                                        if let Some(orig) = &editing_original {
                                                            v.role_name_text_field
                                                                .update(cx, |f, cx| {
                                                                    f.set_text(&orig.name, cx)
                                                                });
                                                            v.role_color_text_field
                                                                .update(cx, |f, cx| {
                                                                    f.set_text(&orig.color, cx)
                                                                });
                                                            v.role_permissions_text_field.update(
                                                                cx,
                                                                |f, cx| {
                                                                    f.set_text(
                                                                        &orig
                                                                            .permissions
                                                                            .to_string(),
                                                                        cx,
                                                                    )
                                                                },
                                                            );
                                                        }
                                                        let cmds = v.state.cancel_role_edit();
                                                        v.dispatch(cmds, cx);
                                                        cx.notify();
                                                    },
                                                )
                                            }),
                                    )
                                    .into_any_element()
                            } else {
                                // Normal mode: show role with Edit/Delete buttons
                                div()
                                    .id(("role-row", server_ix))
                                    .px_2()
                                    .py_1()
                                    .border_b_1()
                                    .border_color(rgb(0x1f2023))
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .text_size(px(12.))
                                    .text_color(rgb(0xdbdee1))
                                    .child(
                                        div()
                                            .w(px(16.))
                                            .h(px(16.))
                                            .rounded(px(8.))
                                            .bg(rgb(u32::from_str_radix(
                                                role_color.trim_start_matches('#'),
                                                16,
                                            )
                                            .unwrap_or(0x99aab5)))
                                            .child(format!("  {}", role_name)),
                                    )
                                    .child(role_color.clone())
                                    .child(role_position.to_string())
                                    .child(role_permissions.to_string())
                                    .child(
                                        div()
                                            .flex()
                                            .gap_1()
                                            .child({
                                                let name = tx(Msg::ModerationAssignRole);
                                                self.press(
                                                    div().px_1().py_1().child(name.clone()),
                                                    Press::new(
                                                        format!("assign-role-{}", server_ix),
                                                        format!(
                                                            "{}: {role_name}",
                                                            tx(Msg::ModerationAssignRole)
                                                        ),
                                                    ),
                                                    cx,
                                                    move |v, _, cx| {
                                                        v.request_role_confirmation(
                                                            "assign_role",
                                                            &assign_server_id,
                                                            &assign_role_id,
                                                            cx,
                                                        );
                                                    },
                                                )
                                            })
                                            .child({
                                                let name = tx(Msg::ModerationRemoveRole);
                                                self.press(
                                                    div().px_1().py_1().child(name.clone()),
                                                    Press::new(
                                                        format!("remove-role-{}", server_ix),
                                                        format!(
                                                            "{}: {role_name}",
                                                            tx(Msg::ModerationRemoveRole)
                                                        ),
                                                    ),
                                                    cx,
                                                    move |v, _, cx| {
                                                        v.request_role_confirmation(
                                                            "remove_role",
                                                            &remove_server_id,
                                                            &remove_role_id,
                                                            cx,
                                                        );
                                                    },
                                                )
                                            }),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .gap_1()
                                            .child({
                                                let role_name = role_name.clone();
                                                let name = tx(Msg::EditRole);
                                                self.press(
                                                    div()
                                                        .px_1()
                                                        .py_0p5()
                                                        .border_1()
                                                        .border_color(rgb(0x404249))
                                                        .bg(rgb(0x404249))
                                                        .text_size(px(10.))
                                                        .child(name.clone()),
                                                    Press::new(
                                                        format!("role-edit-{server_ix}"),
                                                        format!(
                                                            "{}: {role_name}",
                                                            tx(Msg::EditRole)
                                                        ),
                                                    ),
                                                    cx,
                                                    move |v, _, cx| {
                                                        let cmds =
                                                            v.state.start_role_edit(server_ix);
                                                        // Pre-fill form fields with current values
                                                        v.role_name_text_field
                                                            .update(cx, |f, cx| {
                                                                f.set_text(&role_name, cx)
                                                            });
                                                        v.role_color_text_field
                                                            .update(cx, |f, cx| {
                                                                f.set_text(&role_color, cx)
                                                            });
                                                        v.role_permissions_text_field.update(
                                                            cx,
                                                            |f, cx| {
                                                                f.set_text(
                                                                    &role_permissions.to_string(),
                                                                    cx,
                                                                )
                                                            },
                                                        );
                                                        v.dispatch(cmds, cx);
                                                        cx.notify();
                                                    },
                                                )
                                            })
                                            .child({
                                                let name = i18n::t(Msg::Delete);
                                                self.press(
                                                    div()
                                                        .px_1()
                                                        .py_0p5()
                                                        .border_1()
                                                        .border_color(rgb(0x8b0000))
                                                        .bg(rgb(0x8b0000))
                                                        .text_size(px(10.))
                                                        .child(name),
                                                    Press::new(
                                                        format!("role-delete-{server_ix}"),
                                                        format!("{}: {role_name}", tx(Msg::Delete)),
                                                    ),
                                                    cx,
                                                    move |v, _, cx| {
                                                        let sid = delete_server_id.clone();
                                                        let rid = delete_role_id.clone();
                                                        v.state.confirm_destructive(
                                                            "delete_role",
                                                            &sid,
                                                            &rid,
                                                            "",
                                                        );
                                                        cx.notify();
                                                    },
                                                )
                                            }),
                                    )
                                    .into_any_element()
                            }
                        },
                    )
                    .collect();
                panel = panel.child(div().flex().flex_col().gap_0p5().children(role_rows));
            }
            // Create role form
            panel = panel.child(
                div()
                    .id("create-role-form")
                    .px_3()
                    .py_2()
                    .border_t_1()
                    .border_color(rgb(0x1f2023))
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .font_weight(FontWeight::BOLD)
                            .text_size(px(12.))
                            .child(tx(Msg::CreateRole)),
                    )
                    .child(
                        div()
                            .flex()
                            .gap_1()
                            .child(
                                div()
                                    .flex_1()
                                    .px_2()
                                    .py_1()
                                    .border_1()
                                    .border_color(rgb(0x404249))
                                    .bg(rgb(0x383a3f))
                                    .text_size(px(11.))
                                    .child(self.role_name_text_field.clone()),
                            )
                            .child(
                                div()
                                    .w(px(80.))
                                    .px_2()
                                    .py_1()
                                    .border_1()
                                    .border_color(rgb(0x404249))
                                    .bg(rgb(0x383a3f))
                                    .text_size(px(11.))
                                    .child(self.role_color_text_field.clone()),
                            )
                            .child(
                                div()
                                    .w(px(100.))
                                    .px_2()
                                    .py_1()
                                    .border_1()
                                    .border_color(rgb(0x404249))
                                    .bg(rgb(0x383a3f))
                                    .text_size(px(11.))
                                    .child(self.role_permissions_text_field.clone()),
                            )
                            .child({
                                let name = tx(Msg::CreateRole);
                                self.press(
                                    div()
                                        .px_2()
                                        .py_1()
                                        .border_1()
                                        .border_color(rgb(0x404249))
                                        .bg(rgb(0x404249))
                                        .text_size(px(11.))
                                        .child(name.clone()),
                                    Press::new("role-create", name.clone()),
                                    cx,
                                    move |v, _, cx| {
                                        let sid =
                                            v.state.selected_server.clone().unwrap_or_default();
                                        let name = v
                                            .role_name_text_field
                                            .read(cx)
                                            .text()
                                            .trim()
                                            .to_string();
                                        let color = v
                                            .role_color_text_field
                                            .read(cx)
                                            .text()
                                            .trim()
                                            .to_string();
                                        let perms_str = v
                                            .role_permissions_text_field
                                            .read(cx)
                                            .text()
                                            .trim()
                                            .to_string();
                                        let permissions = perms_str.parse::<u64>().unwrap_or(0);
                                        if !name.is_empty() && !color.is_empty() {
                                            let cmds = v.state.create_role(
                                                &sid,
                                                &name,
                                                &color,
                                                permissions,
                                            );
                                            v.dispatch(cmds, cx);
                                            // Clear name field after creating
                                            v.role_name_text_field
                                                .update(cx, |f, cx| f.set_text("", cx));
                                        }
                                        cx.notify();
                                    },
                                )
                            }),
                    ),
            );
        }
        Some(panel.into_any_element())
    }

    /// Native AutoMod panel (workstream G7): AutoMod rule list and management.
    fn automod_panel(&self, _window: &Window, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let locale = i18n::locale();
        let tx = |msg: Msg| i18n::text(locale, msg).to_string();
        let moderation = self.state.moderation.as_ref()?;
        let server_id = self.state.selected_server.clone().unwrap_or_default();
        let mut panel = div()
            .id("automod-panel")
            .w_full()
            .h_full()
            .flex()
            .flex_col()
            .bg(rgb(0x2b2d31))
            .child(
                div()
                    .px_3()
                    .py_2()
                    .border_b_1()
                    .border_color(rgb(0x1f2023))
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(div().font_weight(FontWeight::BOLD).child(tx(Msg::AutoMod))),
            );
        if moderation.automod_error.as_deref().is_some() {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(rgb(0xf0b232))
                    .child(format!(
                        "{}: {}",
                        tx(Msg::LabeledError).replace("{label}", &tx(Msg::AutoMod)),
                        moderation.automod_error.as_deref().unwrap_or("")
                    )),
            );
        } else {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .text_size(px(12.))
                            .text_color(rgb(0xdbdee1))
                            .child(format!("{}: {}", tx(Msg::ServerPref), server_id)),
                    )
                    .child({
                        let name = tx(Msg::Loading);
                        self.press(
                            div()
                                .px_2()
                                .py_1()
                                .border_1()
                                .border_color(rgb(0x404249))
                                .bg(rgb(0x404249))
                                .text_size(px(11.))
                                .child(name.clone()),
                            Press::new("load-automod-btn", name.clone()),
                            cx,
                            move |v, _, cx| {
                                let sid = v.state.selected_server.clone().unwrap_or_default();
                                let cmds = v.state.load_automod(&sid);
                                v.dispatch(cmds, cx);
                                cx.notify();
                            },
                        )
                    }),
            );
            // Rule list
            if moderation.automod_rules.is_empty() {
                panel = panel.child(
                    div()
                        .px_3()
                        .py_2()
                        .text_size(px(12.))
                        .text_color(rgb(0x949ba4))
                        .child(i18n::t(Msg::NoAutoModRules)),
                );
            } else {
                let header_row = div()
                    .px_2()
                    .py_1()
                    .flex()
                    .gap_2()
                    .text_size(px(11.))
                    .text_color(rgb(0x949ba4))
                    .child(i18n::t(Msg::ColumnType))
                    .child(i18n::t(Msg::ColumnEnabled))
                    .child(i18n::t(Msg::ColumnConfig))
                    .child(i18n::t(Msg::ColumnActions));
                panel = panel.child(header_row);

                // Check if we're currently editing an AutoMod rule
                let editing_idx = moderation.editing_automod_idx;
                let editing_original = moderation.editing_automod_original.clone();

                // Filter rules for this server and collect OWNED data for closures
                let server_rules: Vec<(usize, String, String, bool, serde_json::Value)> =
                    moderation
                        .automod_rules
                        .iter()
                        .filter(|rule| rule.server_id == server_id)
                        .enumerate()
                        .map(|(ix, rule)| {
                            (
                                ix,
                                rule.id.clone(),
                                rule.rule_type.clone(),
                                rule.enabled,
                                rule.config.clone(),
                            )
                        })
                        .collect();

                let rule_rows: Vec<_> = server_rules
                    .into_iter()
                    .map(|(server_ix, rule_id, rule_type, enabled, rule_config)| {
                        let rule_id = rule_id.clone();
                        let rule_type = rule_type.clone();
                        let rule_config = rule_config.clone();
                        let enable_server_id = server_id.clone();
                        let delete_server_id = server_id.clone();
                        let enable_rule_id = rule_id.clone();
                        let delete_rule_id = rule_id.clone();
                        let is_editing = editing_idx == Some(server_ix);
                        let editing_original = editing_original.clone();

                        if is_editing {
                            // Editing mode: show inline form with Save/Cancel
                            div()
                                .id(("automod-row-edit", server_ix))
                                .px_2()
                                .py_1()
                                .border_b_1()
                                .border_color(rgb(0x1f2023))
                                .flex()
                                .items_center()
                                .gap_2()
                                .text_size(px(12.))
                                .text_color(rgb(0xdbdee1))
                                .child(rule_type.clone())
                                .child(
                                    div()
                                        .w(px(80.))
                                        .px_2()
                                        .py_1()
                                        .border_1()
                                        .border_color(rgb(0x404249))
                                        .bg(rgb(0x383a3f))
                                        .text_size(px(11.))
                                        .child(self.automod_enabled_text_field.clone()),
                                )
                                .child(
                                    div()
                                        .flex_1()
                                        .px_2()
                                        .py_1()
                                        .border_1()
                                        .border_color(rgb(0x404249))
                                        .bg(rgb(0x383a3f))
                                        .text_size(px(11.))
                                        .child(self.automod_config_text_field.clone()),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .gap_1()
                                        .child({
                                            let name = tx(Msg::SaveRole);
                                            self.press(
                                                div()
                                                    .px_1()
                                                    .py_0p5()
                                                    .border_1()
                                                    .border_color(rgb(0x404249))
                                                    .bg(rgb(0x404249))
                                                    .text_size(px(10.))
                                                    .child(name.clone()),
                                                Press::new(
                                                    format!("automod-save-{server_ix}"),
                                                    name.clone(),
                                                ),
                                                cx,
                                                move |v, _, cx| {
                                                    let sid = v
                                                        .state
                                                        .selected_server
                                                        .clone()
                                                        .unwrap_or_default();
                                                    let config_str = v
                                                        .automod_config_text_field
                                                        .read(cx)
                                                        .text()
                                                        .trim()
                                                        .to_string();
                                                    let enabled_str = v
                                                        .automod_enabled_text_field
                                                        .read(cx)
                                                        .text()
                                                        .trim()
                                                        .to_string();
                                                    let cmds = v.state.save_automod_edit(
                                                        &sid,
                                                        &config_str,
                                                        &enabled_str,
                                                    );
                                                    v.dispatch(cmds, cx);
                                                    cx.notify();
                                                },
                                            )
                                        })
                                        .child({
                                            let name = tx(Msg::ModerationCancel);
                                            self.press(
                                                div()
                                                    .px_1()
                                                    .py_0p5()
                                                    .border_1()
                                                    .border_color(rgb(0x8b0000))
                                                    .bg(rgb(0x8b0000))
                                                    .text_size(px(10.))
                                                    .text_color(rgb(0xf04747))
                                                    .child(name.clone()),
                                                Press::new(
                                                    format!("automod-cancel-{server_ix}"),
                                                    name.clone(),
                                                ),
                                                cx,
                                                move |v, _, cx| {
                                                    // Restore original values in form fields
                                                    if let Some(orig) = &editing_original {
                                                        v.automod_config_text_field.update(
                                                            cx,
                                                            |f, cx| {
                                                                f.set_text(
                                                                    &orig.config.to_string(),
                                                                    cx,
                                                                )
                                                            },
                                                        );
                                                        v.automod_enabled_text_field.update(
                                                            cx,
                                                            |f, cx| {
                                                                f.set_text(
                                                                    &orig.enabled.to_string(),
                                                                    cx,
                                                                )
                                                            },
                                                        );
                                                    }
                                                    let cmds = v.state.cancel_automod_edit();
                                                    v.dispatch(cmds, cx);
                                                    cx.notify();
                                                },
                                            )
                                        }),
                                )
                                .into_any_element()
                        } else {
                            // Normal mode: show rule with Enable/Disable/Delete buttons
                            // Clone for both closures to avoid move errors
                            let rule_config_for_toggle = rule_config.clone();
                            let rule_config_for_edit = rule_config.clone();
                            div()
                                .id(("automod-row", server_ix))
                                .px_2()
                                .py_1()
                                .border_b_1()
                                .border_color(rgb(0x1f2023))
                                .flex()
                                .items_center()
                                .gap_2()
                                .text_size(px(12.))
                                .text_color(rgb(0xdbdee1))
                                .child(rule_type.clone())
                                .child(if enabled {
                                    i18n::t(Msg::StateOn)
                                } else {
                                    i18n::t(Msg::StateOff)
                                })
                                .child(
                                    div()
                                        .w(px(300.))
                                        .text_size(px(11.))
                                        .text_color(rgb(0x949ba4))
                                        .child(rule_config.to_string()),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .gap_1()
                                        .child({
                                            let name = if enabled {
                                                i18n::t(Msg::Disable)
                                            } else {
                                                i18n::t(Msg::Enable)
                                            };
                                            self.press(
                                                div()
                                                    .px_1()
                                                    .py_0p5()
                                                    .border_1()
                                                    .border_color(rgb(0x404249))
                                                    .bg(rgb(0x404249))
                                                    .text_size(px(10.))
                                                    .child(name),
                                                Press::new(
                                                    format!("automod-toggle-{server_ix}"),
                                                    name,
                                                ),
                                                cx,
                                                move |v, _, cx| {
                                                    let sid = enable_server_id.clone();
                                                    let rid = enable_rule_id.clone();
                                                    let cmds = v.state.update_automod_rule(
                                                        &sid,
                                                        &rid,
                                                        rule_config_for_toggle.clone(),
                                                        !enabled,
                                                    );
                                                    v.dispatch(cmds, cx);
                                                    cx.notify();
                                                },
                                            )
                                        })
                                        .child({
                                            let name = tx(Msg::EditRole);
                                            self.press(
                                                div()
                                                    .px_1()
                                                    .py_0p5()
                                                    .border_1()
                                                    .border_color(rgb(0x404249))
                                                    .bg(rgb(0x404249))
                                                    .text_size(px(10.))
                                                    .child(name.clone()),
                                                Press::new(
                                                    format!("automod-edit-{server_ix}"),
                                                    format!("{}: {rule_type}", tx(Msg::EditRole)),
                                                ),
                                                cx,
                                                move |v, _, cx| {
                                                    let cmds =
                                                        v.state.start_automod_edit(server_ix);
                                                    // Pre-fill form fields with current values
                                                    v.automod_config_text_field.update(
                                                        cx,
                                                        |f, cx| {
                                                            f.set_text(
                                                                &rule_config_for_edit.to_string(),
                                                                cx,
                                                            )
                                                        },
                                                    );
                                                    v.automod_enabled_text_field.update(
                                                        cx,
                                                        |f, cx| {
                                                            f.set_text(&enabled.to_string(), cx)
                                                        },
                                                    );
                                                    v.dispatch(cmds, cx);
                                                    cx.notify();
                                                },
                                            )
                                        })
                                        .child({
                                            let name = i18n::t(Msg::Delete);
                                            self.press(
                                                div()
                                                    .px_1()
                                                    .py_0p5()
                                                    .border_1()
                                                    .border_color(rgb(0x8b0000))
                                                    .bg(rgb(0x8b0000))
                                                    .text_size(px(10.))
                                                    .child(name),
                                                Press::new(
                                                    format!("automod-delete-{server_ix}"),
                                                    format!("{}: {rule_type}", tx(Msg::Delete)),
                                                ),
                                                cx,
                                                move |v, _, cx| {
                                                    let sid = delete_server_id.clone();
                                                    let rid = delete_rule_id.clone();
                                                    v.state.confirm_destructive(
                                                        "delete_automod",
                                                        &sid,
                                                        &rid,
                                                        "",
                                                    );
                                                    cx.notify();
                                                },
                                            )
                                        }),
                                )
                                .into_any_element()
                        }
                    })
                    .collect();
                panel = panel.child(div().flex().flex_col().gap_0p5().children(rule_rows));
            }
            // Create rule form
            panel = panel.child(
                div()
                    .id("create-automod-form")
                    .px_3()
                    .py_2()
                    .border_t_1()
                    .border_color(rgb(0x1f2023))
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .font_weight(FontWeight::BOLD)
                            .text_size(px(12.))
                            .child(i18n::t(Msg::AddAutoModRule)),
                    )
                    .child(
                        div()
                            .flex()
                            .gap_1()
                            .child(
                                div()
                                    .flex_1()
                                    .px_2()
                                    .py_1()
                                    .border_1()
                                    .border_color(rgb(0x404249))
                                    .bg(rgb(0x383a3f))
                                    .text_size(px(11.))
                                    .child(self.automod_rule_type.clone()),
                            )
                            .child({
                                let name = i18n::t(Msg::Create);
                                self.press(
                                    div()
                                        .px_2()
                                        .py_1()
                                        .border_1()
                                        .border_color(rgb(0x404249))
                                        .bg(rgb(0x404249))
                                        .text_size(px(11.))
                                        .child(name),
                                    Press::new("automod-create", name),
                                    cx,
                                    move |v, _, cx| {
                                        let sid =
                                            v.state.selected_server.clone().unwrap_or_default();
                                        let rule_type =
                                            v.automod_rule_type.read(cx).text().trim().to_string();
                                        let cmds = v.state.create_automod_rule(
                                            &sid,
                                            &rule_type,
                                            serde_json::json!({}),
                                            true,
                                        );
                                        v.dispatch(cmds, cx);
                                        cx.notify();
                                    },
                                )
                            }),
                    ),
            );
        }
        Some(panel.into_any_element())
    }

    /// Native community panel (workstream G7): discoverable community servers.
    fn community_panel(&self, _window: &Window, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let locale = i18n::locale();
        let tx = |msg: Msg| i18n::text(locale, msg).to_string();
        let moderation = self.state.moderation.as_ref()?;
        let mut panel = div()
            .id("community-panel")
            .w_full()
            .h_full()
            .flex()
            .flex_col()
            .bg(rgb(0x2b2d31))
            .child(
                div()
                    .px_3()
                    .py_2()
                    .border_b_1()
                    .border_color(rgb(0x1f2023))
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .font_weight(FontWeight::BOLD)
                            .child(tx(Msg::Community)),
                    ),
            );
        if moderation.community_error.as_deref().is_some() {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(rgb(0xf0b232))
                    .child(format!(
                        "{}: {}",
                        tx(Msg::LabeledError).replace("{label}", &tx(Msg::Community)),
                        moderation.community_error.as_deref().unwrap_or("")
                    )),
            );
        } else {
            panel = panel.child(div().px_3().py_2().flex().flex_col().gap_1().child({
                let name = tx(Msg::Loading);
                self.press(
                    div()
                        .px_2()
                        .py_1()
                        .border_1()
                        .border_color(rgb(0x404249))
                        .bg(rgb(0x404249))
                        .text_size(px(11.))
                        .child(name.clone()),
                    Press::new("load-community-btn", name.clone()),
                    cx,
                    move |v, _, cx| {
                        let cmds = v.state.load_community();
                        v.dispatch(cmds, cx);
                        cx.notify();
                    },
                )
            }));
            if moderation.community_loading {
                panel = panel.child(
                    div()
                        .px_3()
                        .py_2()
                        .text_size(px(12.))
                        .text_color(rgb(0x949ba4))
                        .child(tx(Msg::Loading)),
                );
            }
            // Community server list
            if moderation.community_servers.is_empty() && !moderation.community_loading {
                panel = panel.child(
                    div()
                        .px_3()
                        .py_2()
                        .text_size(px(12.))
                        .text_color(rgb(0x949ba4))
                        .child(i18n::t(Msg::NoCommunityServers)),
                );
            } else if !moderation.community_servers.is_empty() {
                let header_row = div()
                    .px_2()
                    .py_1()
                    .flex()
                    .gap_2()
                    .text_size(px(11.))
                    .text_color(rgb(0x949ba4))
                    .child(i18n::t(Msg::ColumnServer))
                    .child(i18n::t(Msg::ColumnCategory))
                    .child(i18n::t(Msg::ColumnMembers))
                    .child(i18n::t(Msg::ColumnFeatured))
                    .child(i18n::t(Msg::ColumnActions));
                panel = panel.child(header_row);
                let server_rows: Vec<_> = moderation
                    .community_servers
                    .iter()
                    .enumerate()
                    .map(|(ix, server)| {
                        let server_id = server.id.clone();
                        let joined = moderation
                            .community_joined_ids
                            .iter()
                            .any(|id| id == &server.id)
                            || self.state.servers.iter().any(|s| s.id == server.id);
                        let pending = moderation.community_join_pending.as_deref()
                            == Some(server.id.as_str());
                        let busy = moderation.community_join_pending.is_some();
                        let join_label = if joined {
                            i18n::t(Msg::Joined)
                        } else if pending {
                            i18n::t(Msg::Joining)
                        } else {
                            i18n::t(Msg::Join)
                        };
                        let join_enabled = !joined && !busy;
                        div()
                            .id(("community-server", ix))
                            .px_2()
                            .py_1()
                            .border_b_1()
                            .border_color(rgb(0x1f2023))
                            .flex()
                            .items_center()
                            .gap_2()
                            .text_size(px(12.))
                            .text_color(rgb(0xdbdee1))
                            .child(server.name.clone())
                            .child(server.category.clone().unwrap_or_default())
                            .child(server.member_count.to_string())
                            .child(if server.featured { "★" } else { "" })
                            .child(div().flex().gap_1().child({
                                let look = div()
                                    .px_1()
                                    .py_0p5()
                                    .bg(rgb(0x404249))
                                    .text_size(px(10.))
                                    .child(join_label);
                                if join_enabled {
                                    self.press(
                                        look,
                                        Press::new(
                                            format!("community-join-{ix}"),
                                            format!("{join_label}: {}", server.name),
                                        ),
                                        cx,
                                        move |v, _, cx| {
                                            // The server decides whether this account may join.
                                            let cmds = v.state.join_community_server(&server_id);
                                            v.dispatch(cmds, cx);
                                        },
                                    )
                                    .into_any_element()
                                } else {
                                    look.opacity(0.6).into_any_element()
                                }
                            }))
                            .into_any_element()
                    })
                    .collect();
                panel = panel.child(div().flex().flex_col().gap_0p5().children(server_rows));
            }
        }
        Some(panel.into_any_element())
    }

    /// Native portability panel (workstream G7): personal data export summary.
    fn portability_panel(&self, _window: &Window, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let locale = i18n::locale();
        let tx = |msg: Msg| i18n::text(locale, msg).to_string();
        let moderation = self.state.moderation.as_ref()?;
        let mut panel = div()
            .id("portability-panel")
            .w_full()
            .h_full()
            .flex()
            .flex_col()
            .bg(rgb(0x2b2d31))
            .child(
                div()
                    .px_3()
                    .py_2()
                    .border_b_1()
                    .border_color(rgb(0x1f2023))
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .font_weight(FontWeight::BOLD)
                            .child(tx(Msg::Portability)),
                    ),
            );
        if moderation.portability_error.as_deref().is_some() {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(rgb(0xf0b232))
                    .child(format!(
                        "{}: {}",
                        tx(Msg::LabeledError).replace("{label}", &tx(Msg::Portability)),
                        moderation.portability_error.as_deref().unwrap_or("")
                    )),
            );
        } else {
            panel = panel.child(div().px_3().py_2().flex().flex_col().gap_1().child({
                let name = tx(Msg::Loading);
                self.press(
                    div()
                        .px_2()
                        .py_1()
                        .border_1()
                        .border_color(rgb(0x404249))
                        .bg(rgb(0x404249))
                        .text_size(px(11.))
                        .child(name.clone()),
                    Press::new("load-portability-btn", name.clone()),
                    cx,
                    move |v, _, cx| {
                        let cmds = v.state.load_portability();
                        v.dispatch(cmds, cx);
                        cx.notify();
                    },
                )
            }));
            if let Some(export) = &moderation.portability {
                let export_card = div()
                    .px_3()
                    .py_2()
                    .border_t_1()
                    .border_color(rgb(0x1f2023))
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .font_weight(FontWeight::BOLD)
                            .text_size(px(12.))
                            .child(i18n::t(Msg::ExportSummary)),
                    )
                    .child(i18n::tf(
                        Msg::ExportAccount,
                        &[("value", &export.username.to_string())],
                    ))
                    .child(i18n::tf(
                        Msg::ExportServers,
                        &[("value", &export.servers.len().to_string())],
                    ))
                    .child(i18n::tf(
                        Msg::ExportChannels,
                        &[("value", &export.channels.len().to_string())],
                    ))
                    .child(i18n::tf(
                        Msg::ExportMessages,
                        &[("value", &export.messages_count.to_string())],
                    ))
                    .child(i18n::tf(
                        Msg::ExportWithheld,
                        &[("value", &export.withheld.len().to_string())],
                    ))
                    .child(div().flex().gap_2().mt_2().child({
                        let name = i18n::t(Msg::DownloadExport);
                        self.press(
                            div()
                                .px_2()
                                .py_1()
                                .border_1()
                                .border_color(rgb(0x404249))
                                .bg(rgb(0x404249))
                                .text_size(px(11.))
                                .child(name),
                            Press::new("download-portability-btn", name),
                            cx,
                            move |v, _, cx| {
                                let cmds = v.state.download_portability();
                                v.dispatch(cmds, cx);
                                cx.notify();
                            },
                        )
                    }));
                panel = panel.child(export_card);
            } else {
                panel = panel.child(
                    div()
                        .px_3()
                        .py_2()
                        .text_size(px(12.))
                        .text_color(rgb(0x949ba4))
                        .child(i18n::t(Msg::NoExportData)),
                );
            }
            // Show download status/errors
            if let Some((data, filename)) = &moderation.portability_download {
                panel =
                    panel.child(
                        div()
                            .px_3()
                            .py_2()
                            .border_t_1()
                            .border_color(rgb(0x1f2023))
                            .bg(rgb(0x1a3c1a))
                            .flex()
                            .gap_2()
                            .items_center()
                            .child(div().text_size(px(11.)).text_color(rgb(0x4ade80)).child(
                                format!(
                                    "✓ {}",
                                    i18n::tf(
                                        Msg::DownloadComplete,
                                        &[("file", filename), ("bytes", &data.len().to_string())]
                                    )
                                ),
                            ))
                            .child({
                                let name = i18n::t(Msg::SaveToDownloads);
                                self.press(
                                    div()
                                        .px_2()
                                        .py_1()
                                        .border_1()
                                        .border_color(rgb(0x404249))
                                        .bg(rgb(0x404249))
                                        .text_size(px(11.))
                                        .child(name),
                                    Press::new("save-portability-btn", name),
                                    cx,
                                    move |v, _, cx| {
                                        let cmds = v.state.save_portability_download();
                                        v.dispatch(cmds, cx);
                                        cx.notify();
                                    },
                                )
                            }),
                    );
            }
            if let Some(error) = &moderation.portability_download_error {
                panel = panel.child(
                    div()
                        .px_3()
                        .py_2()
                        .border_t_1()
                        .border_color(rgb(0x1f2023))
                        .bg(rgb(0x3c1a1a))
                        .text_size(px(11.))
                        .text_color(rgb(0xf87171))
                        .child(format!(
                            "✗ {}",
                            i18n::tf(Msg::DownloadFailed, &[("error", error)])
                        )),
                );
            }
            if let Some(saved_path) = &moderation.portability_download_saved {
                panel = panel.child(
                    div()
                        .px_3()
                        .py_2()
                        .border_t_1()
                        .border_color(rgb(0x1f2023))
                        .bg(rgb(0x1a3c1a))
                        .text_size(px(11.))
                        .text_color(rgb(0x4ade80))
                        .child(format!(
                            "✓ {}",
                            i18n::tf(Msg::SavedTo, &[("path", saved_path)])
                        )),
                );
            }
            // Server export download status
            if let Some((data, filename)) = &moderation.server_portability_download {
                panel =
                    panel.child(
                        div()
                            .px_3()
                            .py_2()
                            .border_t_1()
                            .border_color(rgb(0x1f2023))
                            .bg(rgb(0x1a3c1a))
                            .flex()
                            .gap_2()
                            .items_center()
                            .child(div().text_size(px(11.)).text_color(rgb(0x4ade80)).child(
                                format!(
                                    "✓ {} · {}",
                                    i18n::t(Msg::ServerExport),
                                    i18n::tf(
                                        Msg::DownloadComplete,
                                        &[("file", filename), ("bytes", &data.len().to_string())]
                                    )
                                ),
                            ))
                            .child({
                                let name = i18n::t(Msg::SaveToDownloads);
                                self.press(
                                    div()
                                        .px_2()
                                        .py_1()
                                        .border_1()
                                        .border_color(rgb(0x404249))
                                        .bg(rgb(0x404249))
                                        .text_size(px(11.))
                                        .child(name),
                                    Press::new("save-server-portability-btn", name),
                                    cx,
                                    move |v, _, cx| {
                                        let cmds = v.state.save_server_portability_download();
                                        v.dispatch(cmds, cx);
                                        cx.notify();
                                    },
                                )
                            }),
                    );
            }
            if let Some(error) = &moderation.server_portability_download_error {
                panel = panel.child(
                    div()
                        .px_3()
                        .py_2()
                        .border_t_1()
                        .border_color(rgb(0x1f2023))
                        .bg(rgb(0x3c1a1a))
                        .text_size(px(11.))
                        .text_color(rgb(0xf87171))
                        .child(format!(
                            "✗ {} · {}",
                            i18n::t(Msg::ServerExport),
                            i18n::tf(Msg::DownloadFailed, &[("error", error)])
                        )),
                );
            }
            if let Some(saved_path) = &moderation.server_portability_download_saved {
                panel = panel.child(
                    div()
                        .px_3()
                        .py_2()
                        .border_t_1()
                        .border_color(rgb(0x1f2023))
                        .bg(rgb(0x1a3c1a))
                        .text_size(px(11.))
                        .text_color(rgb(0x4ade80))
                        .child(format!(
                            "✓ {} · {}",
                            i18n::t(Msg::ServerExport),
                            i18n::tf(Msg::SavedTo, &[("path", saved_path)])
                        )),
                );
            }
        }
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
                .border_t_1()
                .border_color(rgb(0x1f2023))
                .bg(rgb(0x3a2f1a))
                .child(self.form_view(&form, cx)),
        )
    }

    /// Native message search panel (workstream G7): shown while a search is in
    /// progress or has results; clicking a message hit switches to its channel.
    fn search_panel(&self, window: &Window, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let search = self.state.search.as_ref()?;
        let locale = i18n::locale();
        let tx = |msg: Msg| i18n::text(locale, msg).to_string();
        let focused = self.search_focus.is_focused(window);
        let header = div()
            .px_3()
            .py_2()
            .border_b_1()
            .border_color(rgb(0x1f2023))
            .flex()
            .items_center()
            .gap_2()
            .child(i18n::text(locale, Msg::SearchPanel))
            .child(
                div()
                    .text_size(px(11.))
                    .text_color(rgb(0x949ba4))
                    .child(format!("– {}", isolate(&search.query))),
            )
            .child({
                let name = "✕";
                self.press(
                    div()
                        .px_1()
                        .py_1()
                        .rounded(px(4.))
                        .when(focused, |d| d.bg(rgb(0x404249)))
                        .child(name),
                    Press::new("search-close", i18n::t(Msg::Close)).node(a11y::SEARCH_PANEL.0),
                    cx,
                    move |v, _, cx| {
                        v.state.clear_search();
                        cx.notify();
                    },
                )
            });
        let mut panel = div()
            .id("search-panel")
            .key_context(CTX_SEARCH)
            .track_focus(&self.search_focus)
            .w_full()
            .h_full()
            .flex()
            .flex_col()
            .bg(rgb(0x2b2d31))
            .child(header);
        if search.loading {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(rgb(0x949ba4))
                    .child(tx(Msg::Searching)),
            );
        } else if let Some(e) = search.error.as_deref() {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(rgb(0xf0b232))
                    .child(format!("{}: {e}", tx(Msg::SearchFailed))),
            );
        } else if search.hits.is_empty() {
            panel = panel.child(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(rgb(0x949ba4))
                    .child(tx(Msg::SearchNoResults)),
            );
        } else {
            let count_line = div()
                .px_3()
                .py_1()
                .text_size(px(11.))
                .text_color(rgb(0x949ba4))
                .child(format!("{} {}", search.hits.len(), tx(Msg::SearchResults)));
            panel = panel.child(count_line);
            // Own the data each hit needs so the click closure can be 'static.
            let hit_rows: Vec<(String, Option<String>, Option<String>)> = search
                .hits
                .iter()
                .map(|hit| {
                    let (label, server_id, channel_id) = match hit {
                        Hit::Message { message } => {
                            let chan = message.channel_name.as_deref().unwrap_or("kanal");
                            (
                                format!(
                                    "{} {}",
                                    i18n::text(locale, Msg::SearchInChannel)
                                        .replace("{channel}", chan),
                                    message.message.content
                                ),
                                message.message.server_id.clone(),
                                Some(message.message.channel_id.clone()),
                            )
                        }
                        Hit::Channel { channel } => (
                            channel.name.clone(),
                            Some(channel.server_id.clone()),
                            Some(channel.id.clone()),
                        ),
                        Hit::Member { user } => (
                            user.display_name.clone(),
                            self.state.selected_server.clone(),
                            None,
                        ),
                    };
                    (label, server_id, channel_id)
                })
                .collect();
            let hit_els: Vec<_> = hit_rows
                .into_iter()
                .enumerate()
                .map(|(ix, (label, server_id, channel_id))| {
                    let selected = search.selected == ix;
                    {
                        let name = label;
                        self.press(
                            div()
                                .key_context(CTX_SEARCH)
                                .px_2()
                                .py_1()
                                .border_b_1()
                                .border_color(rgb(0x1f2023))
                                .when(selected, |d| d.bg(rgb(0x404249)).text_color(rgb(0xffffff)))
                                .when(!selected, |d| d.cursor_pointer().text_color(rgb(0xdbdee1)))
                                .text_size(px(12.))
                                .child(name.clone()),
                            Press::new(format!("search-hit-{}", ix), name.clone())
                                .node(a11y::search_hit_id(ix)),
                            cx,
                            move |v, _, cx| {
                                let need_switch =
                                    server_id.as_deref() != v.state.selected_server.as_deref();
                                if need_switch && let Some(sid) = server_id.as_deref() {
                                    v.select_server(sid, cx);
                                }
                                let mut cmds = vec![];
                                if let Some(cid) = channel_id.as_deref() {
                                    cmds.extend(v.state.select_channel(cid));
                                }
                                v.dispatch(cmds, cx);
                                cx.notify();
                            },
                        )
                    }
                })
                .collect();
            panel = panel.child(div().flex_1().children(hit_els));
            if search.has_more {
                panel = panel.child({
                    let name = i18n::t(Msg::MoreResults);
                    self.press(
                        div()
                            .px_3()
                            .py_1()
                            .text_size(px(12.))
                            .text_color(rgb(0x949ba4))
                            .child(name),
                        Press::new("search-more", name),
                        cx,
                        move |v, _, cx| {
                            let cmds = v.state.load_older_search();
                            v.dispatch(cmds, cx);
                            cx.notify();
                        },
                    )
                });
            }
        }
        Some(panel.into_any_element())
    }

    fn draw_panel(&self, _window: &Window, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let draw = self.state.draw.as_ref()?;
        if !draw.joined {
            return None;
        }
        let strokes = draw.strokes.clone();
        let origin_cell = std::sync::Arc::new(std::sync::Mutex::new(None::<(f32, f32)>));
        let origin_for_prepaint = origin_cell.clone();
        let origin_for_mouse = origin_cell.clone();
        let origin_for_mouse_move = origin_cell.clone();
        let canvas_el = canvas(
            move |bounds, _window, _cx| {
                if let Ok(mut cell) = origin_for_prepaint.lock() {
                    *cell = Some((f32::from(bounds.origin.x), f32::from(bounds.origin.y)));
                }
                bounds
            },
            move |_bounds, _prepaint, window, _cx| {
                for stroke in &strokes {
                    if stroke.points.is_empty() {
                        continue;
                    }
                    let color = if stroke.tool == crate::draw_ui::Tool::Eraser {
                        gpui::rgb(0x1f2023) // background color acts as eraser
                    } else {
                        gpui::rgb(if stroke.color.starts_with('#') {
                            u32::from_str_radix(stroke.color.trim_start_matches('#'), 16)
                                .unwrap_or(0xffffff)
                        } else {
                            0xffffff
                        })
                    };
                    // Use PathBuilder for proper stroke rendering.
                    let mut builder = gpui::PathBuilder::stroke(px(stroke.width.max(1) as f32));
                    match stroke.tool {
                        crate::draw_ui::Tool::Line => {
                            if let (Some(first), Some(last)) =
                                (stroke.points.first(), stroke.points.last())
                            {
                                builder
                                    .move_to(gpui::point(px(first.x as f32), px(first.y as f32)));
                                builder.line_to(gpui::point(px(last.x as f32), px(last.y as f32)));
                            }
                        }
                        crate::draw_ui::Tool::Rect => {
                            if stroke.points.len() >= 2 {
                                let first = &stroke.points[0];
                                let last = &stroke.points[stroke.points.len() - 1];
                                builder
                                    .move_to(gpui::point(px(first.x as f32), px(first.y as f32)));
                                builder.line_to(gpui::point(px(last.x as f32), px(first.y as f32)));
                                builder.line_to(gpui::point(px(last.x as f32), px(last.y as f32)));
                                builder.line_to(gpui::point(px(first.x as f32), px(last.y as f32)));
                                builder.close();
                            }
                        }
                        crate::draw_ui::Tool::Circle => {
                            if stroke.points.len() >= 2 {
                                let first = &stroke.points[0];
                                let last = &stroke.points[stroke.points.len() - 1];
                                let cx = (first.x + last.x) as f32 / 2.0;
                                let cy = (first.y + last.y) as f32 / 2.0;
                                let rx = ((last.x - first.x).abs() as f32) / 2.0;
                                let ry = ((last.y - first.y).abs() as f32) / 2.0;
                                // Approximate circle with 32 line segments.
                                let steps = 32;
                                for i in 0..=steps {
                                    let angle = (i as f32 / steps as f32) * std::f32::consts::TAU;
                                    let px_ = cx + rx * angle.cos();
                                    let py_ = cy + ry * angle.sin();
                                    if i == 0 {
                                        builder.move_to(gpui::point(gpui::px(px_), gpui::px(py_)));
                                    } else {
                                        builder.line_to(gpui::point(gpui::px(px_), gpui::px(py_)));
                                    }
                                }
                                builder.close();
                            }
                        }
                        _ => {
                            if let Some(first) = stroke.points.first() {
                                builder
                                    .move_to(gpui::point(px(first.x as f32), px(first.y as f32)));
                            }
                            for p in stroke.points.iter().skip(1) {
                                builder.line_to(gpui::point(px(p.x as f32), px(p.y as f32)));
                            }
                        }
                    }
                    if let Ok(path) = builder.build() {
                        window.paint_path(path, color);
                    }
                }
            },
        )
        .w(px(640.))
        .h(px(480.))
        .border_1()
        .border_color(rgb(0x1f2023));
        let panel = div()
            .id("draw-panel")
            .px_4()
            .py_2()
            .border_t_1()
            .border_color(rgb(0x1f2023))
            .flex()
            .flex_col()
            .gap_1()
            .child(div().font_weight(FontWeight::BOLD).child(i18n::t(Msg::DrawTogetherActivity)))
            .child(div().flex().gap_2().children([i18n::t(Msg::DrawToolPen), i18n::t(Msg::DrawToolEraser)].iter().enumerate().map(|(i, label)| {
                let tool = if *label == "Eraser" { crate::draw_ui::Tool::Eraser } else { crate::draw_ui::Tool::Pen };
                { let name = *label; self.press(div().px_2().py_1().border_1().border_color(rgb(0x1f2023)).child(name), Press::new(format!("tool-{}", i), name), cx, move |view, _, cx| {
                        view.act(|s| {
                            if let Some(draw) = s.draw.as_mut() {
                                draw.active_tool = tool;
                            }
                            vec![]
                        }, cx);
                        cx.notify();
                    }) }
            })))
            .child(div().relative().track_focus(&self.draw_canvas_focus).child(canvas_el)
                .on_key_down(cx.listener(|view, event: &gpui::KeyDownEvent, _window, cx| {
                    if event.keystroke.modifiers.modified() { return; }
                    let key = event.keystroke.key.as_str();
                    // Arrow-key navigation for accessibility.
                    let step = 8;
                    let cur = view.state.draw.as_ref().map(|d| d.cursor.unwrap_or((320, 240))).unwrap_or((320, 240));
                    let (nx, ny) = match key {
                        "arrowup" => (cur.0, cur.1 - step),
                        "arrowdown" => (cur.0, cur.1 + step),
                        "arrowleft" => (cur.0 - step, cur.1),
                        "arrowright" => (cur.0 + step, cur.1),
                        "space" | "enter" => {
                            let Some(me) = view.state.me.as_ref().map(|u| u.id.clone()) else { return; };
                            let me2 = me.clone();
                            let (cx_, cy_) = (cur.0, cur.1);
                            view.act(move |s| {
                                let (finished, channel_id) = match s.draw.as_mut() {
                                    Some(draw) => {
                                        draw.begin_stroke_as(&me2, cx_, cy_);
                                        let st = draw.end_stroke();
                                        let cid = draw.channel_id.clone();
                                        (st, cid)
                                    }
                                    None => (None, None),
                                };
                                match (finished, channel_id) {
                                    (Some(st), Some(cid)) => {
                                        let tool_str = match st.tool {
                                            crate::draw_ui::Tool::Pen => "pen",
                                            crate::draw_ui::Tool::Eraser => "eraser",
                                            crate::draw_ui::Tool::Line => "line",
                                            crate::draw_ui::Tool::Rect => "rect",
                                            crate::draw_ui::Tool::Circle => "circle",
                                        };
                                        let payload = serde_json::json!({
                                            "id": st.id,
                                            "tool": tool_str,
                                            "color": st.color,
                                            "width": st.width,
                                            "points": st.points.iter().map(|p| serde_json::json!({"x": p.x, "y": p.y})).collect::<Vec<_>>(),
                                            "userId": st.user_id,
                                            "ts": st.ts,
                                        });
                                        vec![crate::state::Command::CanvasDraw { channel_id: cid, stroke: payload }]
                                    }
                                    _ => vec![],
                                }
                            }, cx);
                            (cur.0, cur.1)
                        }
                        _ => return,
                    };
                    // Clamp cursor to canvas bounds.
                    let nx = nx.clamp(0, 640);
                    let ny = ny.clamp(0, 480);
                    if let Some(draw) = view.state.draw.as_mut() {
                        draw.cursor = Some((nx, ny));
                    }
                    cx.notify();
                }))
                .on_mouse_down(MouseButton::Left, cx.listener(move |view, event: &gpui::MouseDownEvent, _window, cx| {
                    let (ox, oy) = origin_for_mouse.lock().ok().and_then(|c| *c).unwrap_or((0.0, 0.0));
                    let x = (f32::from(event.position.x) - ox) as i32;
                    let y = (f32::from(event.position.y) - oy) as i32;
                    let Some(me) = view.state.me.as_ref().map(|u| u.id.clone()) else { return; };
                    view.act(|s| {
                        if let Some(draw) = s.draw.as_mut() {
                            draw.begin_stroke_as(&me, x, y);
                        }
                        vec![]
                    }, cx);
                    cx.notify();
                }))
                .on_mouse_move(cx.listener(move |view, event: &gpui::MouseMoveEvent, _window, cx| {
                    let (ox, oy) = origin_for_mouse_move.lock().ok().and_then(|c| *c).unwrap_or((0.0, 0.0));
                    let x = (f32::from(event.position.x) - ox) as i32;
                    let y = (f32::from(event.position.y) - oy) as i32;
                    view.act(|s| {
                        if let Some(draw) = s.draw.as_mut() {
                            draw.append_point(x, y);
                        }
                        vec![]
                    }, cx);
                    cx.notify();
                }))
                .on_mouse_up(MouseButton::Left, cx.listener(|view, _event: &gpui::MouseUpEvent, _window, cx| {
                    view.act(|s| {
                        let finished = s.draw.as_mut().and_then(|d| d.end_stroke());
                        let channel_id = s.draw.as_ref().and_then(|d| d.channel_id.clone());
                        match (finished, channel_id) {
                            (Some(st), Some(cid)) => {
                                let tool_str = match st.tool {
                                    crate::draw_ui::Tool::Pen => "pen",
                                    crate::draw_ui::Tool::Eraser => "eraser",
                                    crate::draw_ui::Tool::Line => "line",
                                    crate::draw_ui::Tool::Rect => "rect",
                                    crate::draw_ui::Tool::Circle => "circle",
                                };
                                let payload = serde_json::json!({
                                    "id": st.id,
                                    "tool": tool_str,
                                    "color": st.color,
                                    "width": st.width,
                                    "points": st.points.iter().map(|p| serde_json::json!({"x": p.x, "y": p.y})).collect::<Vec<_>>(),
                                    "userId": st.user_id,
                                    "ts": st.ts,
                                });
                                vec![crate::state::Command::CanvasDraw { channel_id: cid, stroke: payload }]
                            }
                            _ => vec![],
                        }
                    }, cx);
                    cx.notify();
                })))
            .child(div().text_size(px(12.)).text_color(rgb(0xdbdee1)).child(i18n::tf(Msg::DrawStrokes, &[("n", &draw.strokes.len().to_string())])))
            .child(div().flex().gap_2().child(
                { let name = i18n::t(Msg::DrawUndo); self.press(div().px_2().py_1().border_1().border_color(rgb(0x1f2023)).child(name), Press::new("draw-undo", name), cx, move |view, _, cx| {
                        view.act(|s| {
                            let me = s.me.as_ref().map(|u| u.id.clone()).unwrap_or_default();
                            let (stroke_id, channel_id) = match s.draw.as_mut() {
                                Some(d) => (d.undo_last(&me), d.channel_id.clone()),
                                None => (None, None),
                            };
                            match (stroke_id, channel_id) {
                                (Some(id), Some(cid)) => vec![crate::state::Command::CanvasStrokeDelete { channel_id: cid, stroke_id: id }],
                                _ => vec![],
                            }
                        }, cx);
                        cx.notify();
                    }) }
            ).child(
                { let name = i18n::t(Msg::DrawClear); self.press(div().px_2().py_1().border_1().border_color(rgb(0x1f2023)).child(name), Press::new("draw-clear", name), cx, move |view, _, cx| {
                        view.act(|s| {
                            if let Some(draw) = s.draw.as_mut() {
                                draw.clear();
                            }
                            let channel_id = s.draw.as_ref().and_then(|d| d.channel_id.clone());
                            match channel_id {
                                Some(cid) => vec![crate::state::Command::CanvasClear { channel_id: cid }],
                                None => vec![],
                            }
                        }, cx);
                        cx.notify();
                    }) }
            ));
        Some(panel.into_any_element())
    }

    fn media_controls(&self, cx: &mut Context<Self>) -> Option<gpui::AnyElement> {
        let in_room =
            |voice: &crate::state::VoiceUi| voice.phase == crate::state::VoicePhase::Connected;
        let in_call = |call: &crate::calls::Call| call.phase != crate::calls::Phase::Incoming;
        if !self.state.voice.as_ref().is_some_and(in_room)
            && !self.state.call.as_ref().is_some_and(in_call)
        {
            return None;
        }
        let control = |label: String| {
            div()
                .px_2()
                .py_1()
                .rounded(px(4.))
                .bg(rgb(0x404249))
                .child(label)
        };
        let mut row = div().flex().flex_wrap().gap_1();
        row = row.child({
            let name = i18n::t(Msg::MediaDevices).to_string();
            self.press(
                control(name.clone()),
                Press::new("media-pickers", name.clone()),
                cx,
                move |view, _, cx| {
                    view.media_picker = !view.media_picker;
                    if view.media_picker {
                        view.dispatch(
                            vec![Command::ListAudioDevices, Command::ListCaptureTargets],
                            cx,
                        );
                    }
                    cx.notify();
                },
            )
        });
        for (kind, id, label) in [
            (VideoKind::Camera, "stop-camera", Msg::CameraStop),
            (VideoKind::Screen, "stop-screen", Msg::ShareStop),
        ] {
            if self.state.capture_status.active(kind) {
                row = row.child({
                    let name = i18n::t(label).to_string();
                    self.press(
                        control(name.clone()),
                        Press::new(id, name.clone()),
                        cx,
                        move |view, _, cx| {
                            let commands = view.state.stop_capture(kind);
                            view.dispatch(commands, cx);
                        },
                    )
                });
            }
        }
        let mut panel = div().flex().flex_col().gap_1().px_1().child(row);
        if let Some(error) = &self.state.capture_error {
            panel = panel.child(div().child(error.clone()));
        }
        if !self.media_picker {
            return Some(panel.into_any_element());
        }
        let mut choices = div()
            .id("media-device-list")
            .max_h(px(170.))
            .overflow_y_scroll();
        choices = choices.child({
            let name = i18n::t(Msg::ReloadDevices).to_string();
            self.press(
                control(name.clone()),
                Press::new("reload-media-devices", name.clone()),
                cx,
                move |view, _, cx| {
                    view.dispatch(
                        vec![Command::ListAudioDevices, Command::ListCaptureTargets],
                        cx,
                    );
                },
            )
        });
        for (label, input, devices, selected) in [
            (
                Msg::InputDevice,
                true,
                &self.state.audio_devices.inputs,
                &self.state.voice_prefs.input_device,
            ),
            (
                Msg::OutputDevice,
                false,
                &self.state.audio_devices.outputs,
                &self.state.voice_prefs.output_device,
            ),
        ] {
            let mut options = vec![(None, i18n::t(Msg::DefaultDevice).to_string())];
            options.extend(
                devices
                    .iter()
                    .map(|device| (Some(device.id.clone()), device.name.clone())),
            );
            let mut list = div()
                .flex()
                .flex_wrap()
                .gap_1()
                .child(i18n::tf(Msg::FromNextJoin, &[("kind", i18n::t(label))]));
            for (index, (target, name)) in options.into_iter().enumerate() {
                let name = if target == *selected {
                    format!("✓ {name}")
                } else {
                    name
                };
                list = list.child({
                    self.press(
                        control(name.clone()),
                        Press::new(format!("audio-{input}-{index}"), name.clone()),
                        cx,
                        move |view, _, cx| {
                            let commands = view.state.choose_audio_device(input, target.clone());
                            view.dispatch(commands, cx);
                        },
                    )
                });
            }
            choices = choices.child(list);
        }
        let pictures = (self.state.call.is_none() || self.state.call_has_pictures())
            && self.state.speaks_on_stage() != Some(false);
        if bridge_voice::video::VIDEO_CODEC_BUILT && pictures {
            for (index, choice) in self.state.capture_targets.choices.iter().enumerate() {
                let target = choice.target.clone();
                if self.state.capture_status.active(target.kind()) {
                    continue;
                }
                let label = match target.kind() {
                    VideoKind::Camera => i18n::tf(Msg::CameraStart, &[("name", &choice.name)]),
                    VideoKind::Screen => i18n::tf(Msg::ShareStart, &[("name", &choice.name)]),
                };
                choices = choices.child({
                    let name = label;
                    self.press(
                        control(name.clone()),
                        Press::new(format!("capture-target-{index}"), name.clone()),
                        cx,
                        move |view, _, cx| {
                            let commands = view.state.start_capture(target.clone());
                            view.dispatch(commands, cx);
                        },
                    )
                });
            }
            for error in &self.state.capture_targets.errors {
                choices = choices.child(div().child(error.clone()));
            }
        }
        Some(panel.child(choices).into_any_element())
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
        self.sync_list();
        cx.notify();
    }

    /// Feed a backend event into the state (called from the event pump).
    pub fn on_net_event(&mut self, ev: NetEvent, cx: &mut Context<Self>) {
        if let NetEvent::LoggedIn { user } = &ev {
            if self.state.me.as_ref().is_some_and(|old| old.id != user.id) {
                if let Some(control) = &self.talk_control {
                    control.set_admission(None);
                }
                self.save_draft(cx);
                self.invalidate_outbox();
                let hidden_in_tray = self.state.hidden_in_tray;
                let world_look = self.state.world_look;
                self.state = AppState::default();
                self.state.hidden_in_tray = hidden_in_tray;
                // Kept per computer, in the avatar file.
                self.state.world_look = world_look;
                self.composer.update(cx, |field, cx| {
                    field.model.reset("");
                    cx.notify();
                });
            }
            self.drafts = (self.draft_opener)(&user.id);
            if self.outbox_base.is_some() {
                self.open_channel_outbox(&user.id);
            }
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
                | NetEvent::LoginFailed(_)
                | NetEvent::AccessChanged(_)
                | NetEvent::Connection(
                    ConnState::Connecting | ConnState::Offline | ConnState::Reconnecting
                )
        );
        let prev_server = self.state.selected_server.clone();
        let cmds = self.state.apply(ev);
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
        self.sync_world(cx);
        if became_online {
            self.start_outbox_replay(cx);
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
        let mut refused = false;
        let mut kept = Vec::with_capacity(cmds.len());
        for cmd in cmds {
            let Command::Send {
                server_id,
                channel_id,
                content,
                ack_id,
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
                        outbox.queue_with_draft(
                            server_id,
                            channel_id,
                            content,
                            ack_id,
                            now_ms(),
                            draft.as_ref().filter(|draft| draft.text == submitted),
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
                        self.state.fail_send(ack_id, &Self::outbox_refused());
                        refused = true;
                    }
                },
            }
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
                            .queue_send(server_id, channel_id, content, ack_id, now_ms())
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

    fn save_draft_for(&self, ids: &(Option<String>, Option<String>), cx: &mut Context<Self>) {
        if let (Some(d), (Some(s), Some(c))) = (&self.drafts, ids) {
            let text = self.composer.read(cx).text().to_string();
            if self.draft_read_failed && text.is_empty() {
                return;
            }
            if d.save(s, c, &text, now_ms()).is_err() {
                eprintln!("draft not saved");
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
    fn sync_list(&mut self) {
        // Decode newly fetched images once.
        for (url, st) in &self.state.inbox.attachments {
            if let crate::messaging::AttachmentState::Loaded { mime, bytes } = st
                && !self.images.contains_key(url)
                && let Some(format) = ImageFormat::from_mime_type(mime)
            {
                self.images.insert(
                    url.clone(),
                    Arc::new(Image::from_bytes(format, bytes.as_ref().clone())),
                );
            }
        }
        let key = match &self.state.inbox.selected {
            Some(ConvKey::Dm(id)) => Some(format!("dm:{id}")),
            Some(ConvKey::Group(id)) => Some(format!("gdm:{id}")),
            None => self
                .state
                .selected_channel
                .as_ref()
                .map(|c| format!("ch:{c}")),
        };
        let rows = self
            .state
            .current_log()
            .map(|l| {
                (0..l.rows.len())
                    .map(|i| fingerprint(l, i, &self.images, &self.state.notes))
                    .collect()
            })
            .unwrap_or_default();
        self.main_list.sync(key, rows);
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
                    .map(|i| fingerprint(&p.log, i, &self.images, &self.state.notes))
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
        let crows: Vec<Rendered> = self
            .state
            .selected_server
            .as_ref()
            .map(|sid| {
                let channels = self.state.text_channels(sid);
                (channels.iter().enumerate())
                    .map(|(ix, c)| {
                        let selected = self.state.inbox.selected.is_none()
                            && self.state.selected_channel.as_deref() == Some(c.id.as_str());
                        let unread = if selected {
                            0
                        } else {
                            self.state.channel_unread.get(&c.id).copied().unwrap_or(0)
                        };
                        let above = crate::social::heading_above(&channels, ix);
                        let name = crate::social::channel_name(c);
                        Rendered::new(&c.id, (name, above, unread, selected))
                    })
                    .collect()
            })
            .unwrap_or_default();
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
    fn select_conversation(&mut self, key: ConvKey, cx: &mut Context<Self>) {
        self.navigate(move |s| s.select_conversation(&key), cx);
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
    fn navigate(&mut self, f: impl FnOnce(&mut AppState) -> Vec<Command>, cx: &mut Context<Self>) {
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
                | a11y::Intent::FocusWatchPanel
                | a11y::Intent::FocusActivityButton(_)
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
            a11y::Intent::CycleInputDevice => {
                let c = self.state.cycle_input_device();
                self.dispatch(c, cx);
            }
            a11y::Intent::CycleOutputDevice => {
                let c = self.state.cycle_output_device();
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
            a11y::Intent::ActivateWorld(slot) => self.activate_world(slot, cx),
            a11y::Intent::FocusDrawActivity => window.focus(&self.draw_activity_focus),
            a11y::Intent::FocusWatchPanel => window.focus(&self.watch_panel_focus),
            a11y::Intent::FocusActivityButton(button) => match button {
                crate::draw_ui::ActivityButton::DrawStart
                | crate::draw_ui::ActivityButton::DrawJoin
                | crate::draw_ui::ActivityButton::DrawLeave => {
                    window.focus(&self.draw_activity_focus)
                }
                crate::draw_ui::ActivityButton::WatchStart
                | crate::draw_ui::ActivityButton::WatchJoin
                | crate::draw_ui::ActivityButton::WatchLeave => {
                    window.focus(&self.watch_panel_focus)
                }
            },
            a11y::Intent::ActivateActivityButton(button) => {
                let cmds = button.activate(&mut self.state);
                self.dispatch(cmds, cx);
            }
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
    fn channel_row(&self, ix: usize, focused: bool, cx: &mut Context<Self>) -> gpui::AnyElement {
        let Some(sid) = self.state.selected_server.clone() else {
            return div().into_any_element();
        };
        let channels = self.state.text_channels(&sid);
        let Some(c) = channels.get(ix) else {
            return div().into_any_element();
        };
        let id = c.id.clone();
        let selected = self.state.inbox.selected.is_none()
            && self.state.selected_channel.as_deref() == Some(c.id.as_str());
        let unread = if selected {
            0
        } else {
            self.state.channel_unread.get(&c.id).copied().unwrap_or(0)
        };
        let above = crate::social::heading_above(&channels, ix).map(channel_heading);
        let line = div()
            .id(SharedString::from(format!("channel-{ix}")))
            .relative()
            .px_2()
            .py_1()
            .rounded(px(4.))
            .when(selected, |d| d.bg(rgb(0x404249)).text_color(rgb(0xffffff)))
            .when(selected && focused, |d| {
                d.border_1().border_color(rgb(0x5865f2))
            })
            .when(unread > 0, |d| {
                d.font_weight(FontWeight::BOLD).text_color(rgb(0xf2f3f5))
            })
            .child(crate::social::channel_name(c))
            .when(unread > 0, |d| {
                d.child(
                    div()
                        .px_1()
                        .rounded(px(8.))
                        .bg(rgb(0xda373c))
                        .text_color(rgb(0xffffff))
                        .text_size(px(11.))
                        .child(unread.to_string()),
                )
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |v, _, _, cx| v.select_channel(&id, cx)),
            )
            .child(a11y::track(a11y::channel_id(ix), &self.bounds));
        div().children(above).child(line).into_any_element()
    }

    /// Open a panel, or close it when it is open.
    pub fn toggle_panel(&mut self, panel: Panel, cx: &mut Context<Self>) {
        self.state.toggle_panel(panel);
        if self.state.is_panel_open(panel) {
            let server = self.state.selected_server.clone().unwrap_or_default();
            let cmds = match panel {
                Panel::None | Panel::Search => vec![],
                Panel::Notifications => self.state.load_inbox("all"),
                Panel::NotificationPrefs => self.state.load_notification_prefs(&server),
                Panel::Moderation => self.state.load_reports(&server),
                Panel::Roles => self.state.load_roles(&server),
                Panel::AutoMod => self.state.load_automod(&server),
                Panel::Community => self.state.load_community(),
                Panel::Portability => self.state.load_portability(),
                Panel::Friends => self.state.load_friends(),
                Panel::Pins => self.state.load_pins(),
                Panel::Saved => self.state.load_saved(),
                Panel::Polls => self.state.open_polls(),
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

    /// The panels, each with a button. The letters they also have work in the lists.
    fn panel_buttons(&self, cx: &Context<Self>) -> impl IntoElement {
        let buttons = [
            (Panel::Search, "🔎", Msg::SearchPanel),
            (Panel::Notifications, "🔔", Msg::Notifications),
            (Panel::NotificationPrefs, "🔕", Msg::NotificationSettings),
            (Panel::Moderation, "🛡", Msg::Moderation),
            (Panel::Roles, "🎭", Msg::Roles),
            (Panel::AutoMod, "🤖", Msg::AutoMod),
            (Panel::Community, "🌍", Msg::Community),
            (Panel::Portability, "📦", Msg::Portability),
            (Panel::Friends, "👥", Msg::Friends),
            (Panel::Pins, "📌", Msg::PinnedMessages),
            (Panel::Saved, "🔖", Msg::Saved),
            (Panel::Polls, "📊", Msg::Polls),
            (Panel::Later, "🕒", Msg::Later),
            (Panel::Events, "📅", Msg::Events),
            (Panel::Stickers, "🧩", Msg::Stickers),
            (Panel::Sounds, "📯", Msg::Soundboard),
            (Panel::Bots, "🧰", Msg::Bots),
            (Panel::Groups, "👪", Msg::Groups),
            (Panel::Servers, "➕", Msg::ServerAdd),
            (Panel::Profile, "👤", Msg::Profile),
        ];
        div()
            .flex()
            .gap_1()
            .text_size(px(12.))
            .children(buttons.into_iter().map(|(panel, icon, label)| {
                let open = self.state.is_panel_open(panel);
                let look = div()
                    .px_1()
                    .rounded(px(4.))
                    .bg(rgb(if open { 0x5865f2 } else { 0x2b2d31 }))
                    .child(icon);
                let press = Press::new(format!("panel-{panel:?}"), i18n::t(label));
                self.press(look, press.on(open), cx, move |v, _, cx| {
                    v.toggle_panel(panel, cx)
                })
                .tooltip(move |_, cx| cx.new(|_| Hint(i18n::t(label))).into())
            }))
    }

    pub(crate) fn row_list(&self, in_thread: bool) -> &ListState {
        if in_thread {
            &self.thread_list.state
        } else {
            &self.list_state
        }
    }

    /// Scroll the virtualised channel list to the selected channel (keyboard stepping).
    fn reveal_selected_channel(&mut self) {
        let Some(sid) = self.state.selected_server.clone() else {
            return;
        };
        let Some(sel) = self.state.selected_channel.clone() else {
            return;
        };
        if let Some(ix) = self
            .state
            .text_channels(&sid)
            .iter()
            .position(|c| c.id == sel)
        {
            self.channel_list.state.scroll_to_reveal_item(ix);
        }
    }

    fn row_element(&self, ix: usize, pane: Pane, cx: &mut Context<Self>) -> gpui::AnyElement {
        let log = match pane {
            Pane::Main => self.state.current_log(),
            Pane::Thread => self.state.inbox.thread.as_ref().map(|p| &p.log),
        };
        let Some((row, meta)) = log.and_then(|l| l.rows.get(ix).map(|r| (r, l.meta.get(&r.id))))
        else {
            return div().into_any_element();
        };
        let (status, color) = match &row.delivery {
            Delivery::Sent => (None, rgb(0xdbdee1)),
            Delivery::Sending { .. } => (
                Some(i18n::t(Msg::DeliverySending).to_string()),
                rgb(0x949ba4),
            ),
            Delivery::Failed { error, .. } => (
                Some(i18n::tf(Msg::DeliveryFailedWithError, &[("error", error)])),
                rgb(0xf23f43),
            ),
        };
        // Mentions: `<@id>` resolved to names, the signed-in user's highlighted.
        let me = self.state.me.as_ref();
        let me_ref = mentions::Me {
            id: me.map(|u| u.id.as_str()).unwrap_or(""),
            username: me.map(|u| u.username.as_str()).unwrap_or(""),
        };
        let names = &self.state.inbox.names;
        let segments =
            mentions::segments(&row.content, &me_ref, &|id: &str| names.get(id).cloned());
        // Right-to-left messages are right-aligned (G4 R2b); glyph reordering is the text system's.
        let content = div()
            .flex()
            .flex_wrap()
            .text_color(color)
            .when(crate::i18n::is_rtl(&row.content), |d| d.justify_end())
            .children(segments.into_iter().map(|seg| {
                match seg {
                    Segment::Text(t) => div().child(t),
                    Segment::Mention { label, me } => div()
                        .px_0p5()
                        .rounded(px(3.))
                        .bg(rgb(if me { 0x5c4a1e } else { 0x3c4270 }))
                        .text_color(rgb(if me { 0xf0b232 } else { 0xc9cdfb }))
                        .child(label),
                }
            }));
        let row_id = row.id.clone();
        let sent = row.delivery == Delivery::Sent;
        let in_conv = self.state.inbox.selected.is_some();
        let in_group = matches!(self.state.inbox.selected, Some(ConvKey::Group(_)));
        let main = pane == Pane::Main;
        let my_id = me.map(|u| u.id.clone()).unwrap_or_default();
        let mut actions = div().flex().flex_wrap().gap_1();
        if sent && let Some(meta) = meta {
            // Reactions: chips (mine highlighted) + quick picks; groups have no server contract.
            if !in_group && main {
                for (emoji, users) in &meta.reactions {
                    let mine = users.contains(&my_id);
                    let (rid, e) = (row_id.clone(), emoji.clone());
                    actions = actions.child({
                        let name = format!("{emoji} {}", users.len());
                        self.press(
                            button(name.clone()).when(mine, |d| d.bg(rgb(0x3c4270))),
                            Press::new(
                                format!("react-{}-{emoji}", row.id),
                                format!("{emoji} {}", users.len()),
                            )
                            .of_row(!main, &row.id)
                            .on(mine),
                            cx,
                            move |v, _, cx| v.act(|s| s.toggle_reaction(&rid, &e, now_ms()), cx),
                        )
                    });
                }
                for emoji in QUICK_REACTIONS
                    .iter()
                    .filter(|e| !meta.reactions.contains_key(**e))
                {
                    let (rid, e) = (row_id.clone(), emoji.to_string());
                    actions = actions.child({
                        let name = format!("+{emoji}");
                        self.press(
                            button(name.clone()),
                            Press::new(
                                format!("quick-{}-{emoji}", row.id),
                                format!("{} {emoji}", i18n::t(Msg::AddReaction)),
                            )
                            .of_row(!main, &row.id),
                            cx,
                            move |v, _, cx| v.act(|s| s.toggle_reaction(&rid, &e, now_ms()), cx),
                        )
                    });
                }
            }
            if main && !in_conv {
                let rid = row_id.clone();
                let label = if meta.thread_count > 0 {
                    format!(
                        "💬 {}",
                        i18n::tf(Msg::ReplyCount, &[("n", &meta.thread_count.to_string())])
                    )
                } else {
                    format!("💬 {}", i18n::t(Msg::Reply))
                };
                actions = actions.child({
                    let name = label;
                    self.press(
                        button(name.clone()),
                        Press::new(format!("thread-{}", row.id), name.clone())
                            .of_row(!main, &row.id),
                        cx,
                        move |v, _, cx| v.act(|s| s.open_thread(&rid), cx),
                    )
                });
                if self.state.is_own(&row.id) && (meta.kind == "normal" || meta.kind == "text") {
                    let rid = row_id.clone();
                    actions = actions.child({
                        let name = i18n::t(Msg::Edit).to_string();
                        self.press(
                            button(name.clone()),
                            Press::new(format!("edit-{}", row.id), name.clone())
                                .of_row(!main, &row.id),
                            cx,
                            move |v, w, cx| v.begin_edit(&rid, w, cx),
                        )
                    });
                }
                if self.state.is_own(&row.id) || self.state.owns_selected_server() {
                    let rid = row_id.clone();
                    actions = actions.child({
                        let name = i18n::t(Msg::Delete).to_string();
                        self.press(
                            button(name.clone()).text_color(rgb(0xf23f43)),
                            Press::new(format!("delete-{}", row.id), name.clone())
                                .of_row(!main, &row.id),
                            cx,
                            move |v, _, cx| v.act(|s| s.delete_row(&rid, now_ms()), cx),
                        )
                    });
                }
            }
        }
        if sent
            && main
            && let Some(meta) = meta
        {
            actions = actions.children(self.keep_buttons(&row.id, meta.pinned, cx));
        }
        if self.state.can_report(&row.id, !main) {
            let rid = row_id.clone();
            let label = i18n::t(Msg::ReportMessage).to_string();
            actions = actions.child({
                let name = label;
                self.press(
                    button(name.clone()),
                    Press::new(format!("report-{}", row.id), name.clone()).of_row(!main, &row.id),
                    cx,
                    move |v, _, cx| v.begin_report(&rid, !main, cx),
                )
            });
        }
        if let Delivery::Failed { ack_id, .. } = &row.delivery {
            let ack = ack_id.clone();
            let conv_or_thread = in_conv || pane == Pane::Thread;
            actions = actions.child({
                let name = i18n::t(Msg::Retry).to_string();
                self.press(
                    button(name.clone()),
                    Press::new(format!("retry-{}", row.id), name.clone()).of_row(!main, &row.id),
                    cx,
                    move |v, _, cx| {
                        v.act(
                            |s| {
                                if conv_or_thread {
                                    s.retry_messaging(&ack)
                                } else {
                                    s.retry(&ack)
                                }
                            },
                            cx,
                        )
                    },
                )
            });
            // Upload rows (in-memory or recovered) also get explicit terminal cancel.
            if self.state.pending_uploads.contains_key(ack_id) {
                let cancel_ack = ack_id.clone();
                actions = actions.child({
                    let name = i18n::t(Msg::ModerationCancel).to_string();
                    self.press(
                        button(name.clone()),
                        Press::new(format!("cancel-upload-{}", row.id), name.clone())
                            .of_row(!main, &row.id),
                        cx,
                        move |v, _, cx| v.cancel_upload(&cancel_ack, cx),
                    )
                });
            }
        }
        // Attachment: inline image when loaded, else a file line; always downloadable.
        let attachment = meta.and_then(|m| m.attachment.as_ref()).map(|a| {
            let rid = row_id.clone();
            let image = self.images.get(&a.url).cloned();
            let state_line = match self.state.inbox.attachments.get(&a.url) {
                Some(crate::messaging::AttachmentState::Loading) => {
                    Some(i18n::t(Msg::Loading).to_string())
                }
                Some(crate::messaging::AttachmentState::Failed(e)) => {
                    Some(i18n::tf(Msg::AttachmentPreviewFailed, &[("error", e)]))
                }
                _ => None,
            };
            div()
                .flex()
                .flex_col()
                .gap_1()
                .children(image.map(|i| img(i).max_h(px(IMAGE_MAX_H)).max_w(px(420.))))
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .child(format!("📎 {}", a.file_name))
                        .children(state_line)
                        .child({
                            let name = i18n::t(Msg::Download).to_string();
                            self.press(
                                button(name.clone()),
                                Press::new(format!("save-{}", row.id), name.clone())
                                    .of_row(!main, &row.id),
                                cx,
                                move |v, _, cx| v.act(|s| s.save_attachment(&rid), cx),
                            )
                        }),
                )
        });
        let sound = meta.filter(|m| m.attachment.as_ref().is_some_and(|a| a.is_sound()));
        let sound = sound.map(|meta| self.note_player(row, meta, !main, cx));
        let sticker = meta.and_then(|m| m.sticker.as_ref()).map(|sticker| {
            let picture = self.images.get(&sticker.url).cloned();
            let name = i18n::tf(Msg::StickerNamed, &[("name", &sticker.name)]);
            let picture = picture.map(|p| img(p).max_h(px(STICKER)).max_w(px(STICKER)));
            div()
                .flex()
                .when(picture.is_none(), |d| d.child(name))
                .children(picture)
        });
        let edited = meta.is_some_and(|m| m.edited);
        let here = self.on_row(!main, &row.id);
        div()
            .relative()
            .px_4()
            .py_1()
            .when(here, |d| d.bg(rgb(0x3a3c43)))
            .flex()
            .flex_col()
            .child(
                div()
                    .flex()
                    .gap_2()
                    .child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(0xf2f3f5))
                            .child(row.author.clone()),
                    )
                    .when(edited, |d| {
                        d.child(
                            div()
                                .text_size(px(11.))
                                .text_color(rgb(0x949ba4))
                                .child(i18n::t(Msg::Edited).to_string()),
                        )
                    }),
            )
            .when(!row.content.is_empty(), |d| d.child(content))
            .children(sound)
            .children(sticker)
            .children(attachment)
            .children(status.map(|s| div().text_size(px(11.)).text_color(rgb(0x949ba4)).child(s)))
            .child(actions)
            .when(main, |d| {
                d.child(a11y::track(a11y::message_id(ix), &self.bounds))
            })
            .when(pane == Pane::Thread, |d| {
                d.child(a11y::track(a11y::thread_message_id(ix), &self.bounds))
            })
            .into_any_element()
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

    pub fn cancel_two_factor(&mut self, cx: &mut Context<Self>) {
        self.sign_in_code
            .update(cx, |f, cx| f.clear_submitted_text(cx));
        if let Some(cmd) = self.state.cancel_two_factor() {
            self.dispatch(vec![cmd], cx);
        }
        cx.notify();
    }

    /// Shown until the account is signed in: the username/password form, the code step, or
    /// a "signing in" line while the backend works.
    fn sign_in_view(&mut self, window: &mut Window, cx: &mut Context<Self>) -> gpui::AnyElement {
        let form = forms::current(i18n::locale(), &self.state);
        // The rest of the window is not shown, so the form owns the keyboard: whenever nothing
        // in it has focus (first show, after a re-render, after the code step), take it.
        if let Some(form) = &form
            && let Some(first) = form.fields.first()
            && self.form_focused(form, window, cx).is_none()
        {
            self.form_intent(forms::Intent::FocusField(*first), window, cx);
        }
        let this = cx.entity();
        div()
            .id("sign-in-view")
            .key_context(CTX_ROOT)
            .size_full()
            .flex()
            .items_center()
            .justify_center()
            .bg(rgb(0x1e1f22))
            .text_color(rgb(0xdbdee1))
            .on_action(cx.listener(|_, _: &FocusNext, w, _| w.focus_next()))
            .on_action(cx.listener(|_, _: &FocusPrev, w, _| w.focus_prev()))
            .child(
                div()
                    .w(px(360.))
                    .p_4()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .bg(rgb(0x2b2d31))
                    .rounded(px(8.))
                    .child(div().text_size(px(20.)).child("Bridge"))
                    .children(form.map(|f| self.form_view(&f, cx))),
            )
            .child(publish_tree(this))
            .into_any_element()
    }

    fn main_view(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let this = cx.entity();
        let map = self.bounds.clone();
        let sel_server = self.state.selected_server.clone();
        let sel_channel = self.state.selected_channel.clone();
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
        let channels_focused = self.channels_focus.is_focused(window);
        let messages_focused = self.messages_focus.is_focused(window);
        let thread_focused = self.thread_focus.is_focused(window);
        let channel_title = match self.state.selected_conversation() {
            Some(c) => match c.key {
                ConvKey::Dm(_) => format!("@ {}", c.title),
                ConvKey::Group(_) => format!("👥 {}", c.title),
            },
            None => sel_channel
                .as_ref()
                .and_then(|c| self.state.channel(c))
                .map(|c| format!("# {}", c.name))
                .unwrap_or_else(|| "Bridge".into()),
        };
        let in_conv = self.state.inbox.selected.is_some();
        let conn = match self.state.conn {
            Some(ConnState::Online) => i18n::t(Msg::ConnOnline),
            Some(ConnState::Connecting) | None => i18n::t(Msg::ConnConnecting),
            Some(ConnState::Reconnecting) => i18n::t(Msg::ConnReconnecting),
            Some(ConnState::Offline) => i18n::t(Msg::ConnOffline),
        };
        let status = match (&self.state.me, &self.state.last_error) {
            (_, Some(e)) => i18n::tf(Msg::StatusWithError, &[("status", conn), ("error", e)]),
            (Some(u), None) => format!("{conn} · {}", u.display_name),
            (None, None) => conn.to_string(),
        };

        let update = self.state.update_ready.clone().map(|version| {
            let name = i18n::tf(Msg::UpdateRestart, &[("version", &version)]);
            self.press(
                div()
                    .px_2()
                    .rounded(px(4.))
                    .bg(rgb(0x248046))
                    .child(name.clone()),
                Press::new("update-restart", name),
                cx,
                |v, _, cx| {
                    v.state.restart_wanted = true;
                    cx.quit();
                },
            )
        });
        let servers = self.state.servers.iter().enumerate().map(|(i, s)| {
            let id = s.id.clone();
            let selected = sel_server.as_deref() == Some(s.id.as_str());
            {
                let name = s.name.clone();
                let picture = s.icon_url.as_ref().and_then(|url| self.images.get(url));
                let picture = picture.map(|p| img(p.clone()).size(px(20.)).rounded(px(4.)));
                self.press(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .px_2()
                        .py_1()
                        .rounded(px(4.))
                        .when(selected, |d| d.bg(rgb(0x404249)))
                        .children(picture)
                        .child(name.clone()),
                    Press::new(format!("server-{i}"), name.clone()).node(a11y::server_id(i)),
                    cx,
                    move |v, _, cx| v.select_server(&id, cx),
                )
            }
        });
        // Text channels render through the virtualised channel_list (see channel_row);
        // sync_list keeps its row count/fingerprints current.
        let voice_channels = sel_server
            .as_deref()
            .map(|sid| self.state.voice_channels(sid))
            .unwrap_or_default();
        let voice_active = self.state.voice.as_ref().map(|v| v.channel_id.clone());
        let voice_items = voice_channels.iter().enumerate().map(|(i, c)| {
            let id = c.id.clone();
            let active = voice_active.as_deref() == Some(c.id.as_str());
            {
                let name = crate::social::channel_name(c);
                let line = self.press(
                    div()
                        .px_2()
                        .py_1()
                        .rounded(px(4.))
                        .when(active, |d| d.bg(rgb(0x404249)).text_color(rgb(0xffffff)))
                        .child(name.clone()),
                    Press::new(format!("voice-channel-{i}"), name.clone())
                        .node(a11y::voice_channel_id(i)),
                    cx,
                    move |v, _, cx| {
                        let cmds = v.state.join_voice(&id);
                        v.dispatch(cmds, cx);
                    },
                );
                let above = crate::social::heading_above(&voice_channels, i).map(channel_heading);
                div().children(above).child(line)
            }
        });
        // Chess entry point next to the voice channel line: start when the room is idle,
        // join when someone already runs Chess. The server remains the permission authority.
        let chess_button = [ChessControl::Start, ChessControl::Join]
            .into_iter()
            .find(|control| control.visible(&self.state))
            .map(|control| self.chess_button(control, cx));
        let activity_buttons = crate::draw_ui::ActivityButton::ALL
            .into_iter()
            .filter(|button| button.visible(&self.state))
            .map(|button| self.activity_button(button, cx))
            .collect::<Vec<_>>();
        // Voice status line with a leave control; media counters only, never audio.
        let voice_status = self.state.voice.as_ref().map(|v| {
            let phase = a11y::voice_phase(i18n::locale(), &self.state, v);
            let name = self
                .state
                .channel(&v.channel_id)
                .map(|c| c.name.clone())
                .unwrap_or_else(|| v.channel_id.clone());
            let p = &self.state.voice_prefs;
            let toggle = |label: String, on: bool| {
                div()
                    .px_1()
                    .rounded(px(4.))
                    .bg(rgb(if on { 0xda373c } else { 0x404249 }))
                    .child(label)
            };
            let devices = &self.state.audio_devices;
            let input = AppState::device_name(&devices.inputs, &p.input_device);
            let output = AppState::device_name(&devices.outputs, &p.output_device);
            div()
                .relative()
                .flex()
                .flex_wrap()
                .gap_2()
                .child(format!("🔊 {name} · {phase}"))
                .children(self.state.chess_activity_status(crate::i18n::locale()))
                .children(self.state.draw_activity_status(crate::i18n::locale()))
                .children(self.state.watch_activity_status(crate::i18n::locale()))
                .children(chess_button)
                .children(activity_buttons)
                .child(a11y::track(a11y::VOICE_STATUS.0, &map))
                .child({
                    let name = if p.muted {
                        i18n::t(Msg::Unmute).to_string()
                    } else {
                        i18n::t(Msg::Mute).to_string()
                    };
                    self.press(
                        toggle(name.clone(), p.muted),
                        Press::new("voice-mute", name.clone())
                            .on(p.muted)
                            .node(a11y::VOICE_MUTE.0),
                        cx,
                        move |v, _, cx| {
                            let c = v.state.toggle_mute();
                            v.dispatch(c, cx);
                        },
                    )
                })
                .child({
                    let name = if p.deafened {
                        i18n::t(Msg::Undeafen).to_string()
                    } else {
                        i18n::t(Msg::Deafen).to_string()
                    };
                    self.press(
                        toggle(name.clone(), p.deafened),
                        Press::new("voice-deafen", name.clone())
                            .on(p.deafened)
                            .node(a11y::VOICE_DEAFEN.0),
                        cx,
                        move |v, _, cx| {
                            let c = v.state.toggle_deafen();
                            v.dispatch(c, cx);
                        },
                    )
                })
                .child({
                    let name = if p.push_to_talk {
                        format!("{} (F8)", i18n::t(Msg::PushToTalk))
                    } else {
                        i18n::t(Msg::OpenMicrophone).to_string()
                    };
                    self.press(
                        toggle(name.clone(), p.push_to_talk),
                        Press::new("voice-ptt", name.clone())
                            .on(p.push_to_talk)
                            .node(a11y::VOICE_PTT.0),
                        cx,
                        move |v, _, cx| {
                            let c = v.state.toggle_push_to_talk();
                            v.dispatch(c, cx);
                        },
                    )
                })
                .child({
                    let name = i18n::tf(
                        Msg::DeviceChoice,
                        &[("kind", i18n::t(Msg::InputDevice)), ("device", &input)],
                    );
                    self.press(
                        toggle(name.clone(), false),
                        Press::new("voice-input", name.clone())
                            .on(false)
                            .node(a11y::VOICE_INPUT.0),
                        cx,
                        move |v, _, cx| {
                            let c = v.state.cycle_input_device();
                            v.dispatch(c, cx);
                        },
                    )
                })
                .child({
                    let name = i18n::tf(
                        Msg::DeviceChoice,
                        &[("kind", i18n::t(Msg::OutputDevice)), ("device", &output)],
                    );
                    self.press(
                        toggle(name.clone(), false),
                        Press::new("voice-output", name.clone())
                            .on(false)
                            .node(a11y::VOICE_OUTPUT.0),
                        cx,
                        move |v, _, cx| {
                            let c = v.state.cycle_output_device();
                            v.dispatch(c, cx);
                        },
                    )
                })
                .child({
                    let name = i18n::t(Msg::Leave).to_string();
                    self.press(
                        div()
                            .px_1()
                            .rounded(px(4.))
                            .bg(rgb(0x404249))
                            .child(name.clone()),
                        Press::new("voice-leave", name.clone()).node(a11y::VOICE_LEAVE.0),
                        cx,
                        move |v, _, cx| {
                            let cmds = v.state.leave_voice();
                            v.dispatch(cmds, cx);
                        },
                    )
                })
        });

        let render_list = {
            let this = this.clone();
            list(self.list_state.clone(), move |ix, _, cx| {
                this.update(cx, |v, cx| v.row_element(ix, Pane::Main, cx))
            })
        };
        let channel_render = {
            let this = this.clone();
            list(self.channel_list.state.clone(), move |ix, _, cx| {
                this.update(cx, |v, cx| v.channel_row(ix, channels_focused, cx))
            })
        };
        // ── conversations (DMs and groups) ──
        let sel_conv = self.state.inbox.selected.clone();
        let conv_items = self.state.inbox.convs.iter().enumerate().map(|(i, c)| {
            let key = c.key.clone();
            let selected = sel_conv.as_ref() == Some(&c.key);
            let icon = match c.key {
                ConvKey::Dm(_) => "@",
                ConvKey::Group(_) => "👥",
            };
            {
                let name = format!("{icon} {}", c.title);
                self.press(
                    div()
                        .px_2()
                        .py_1()
                        .rounded(px(4.))
                        .flex()
                        .justify_between()
                        .when(selected, |d| d.bg(rgb(0x404249)).text_color(rgb(0xffffff)))
                        .when(c.unread > 0 && !selected, |d| {
                            d.font_weight(FontWeight::BOLD).text_color(rgb(0xf2f3f5))
                        })
                        .child(name.clone())
                        .when(c.unread > 0, |d| {
                            d.child(
                                div()
                                    .px_1()
                                    .rounded(px(8.))
                                    .bg(rgb(0xda373c))
                                    .text_color(rgb(0xffffff))
                                    .text_size(px(11.))
                                    .child(c.unread.to_string()),
                            )
                        }),
                    Press::new(format!("conv-{i}"), name.clone()),
                    cx,
                    move |v, _, cx| v.select_conversation(key.clone(), cx),
                )
            }
        });
        let mentions = self.state.inbox.mentions;
        let notice = self.state.inbox.notice.clone();
        // ── thread side pane ──
        let thread_pane = self.state.inbox.thread.as_ref().map(|p| {
            let title = match (&p.thread, &p.error) {
                (_, Some(e)) => i18n::tf(Msg::ThreadOpenFailed, &[("error", e)]),
                (Some(t), None) => format!(
                    "🧵 {}",
                    if t.name.is_empty() {
                        i18n::t(Msg::ThreadTitle)
                    } else {
                        t.name.as_str()
                    }
                ),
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
                .border_l_1()
                .border_color(rgb(0x1f2023))
                .child(
                    div()
                        .px_3()
                        .py_2()
                        .flex()
                        .justify_between()
                        .font_weight(FontWeight::BOLD)
                        .child(title)
                        .child({
                            let name = "✕";
                            self.press(
                                div().px_1().child(name),
                                Press::new("thread-close", i18n::t(Msg::Close)),
                                cx,
                                move |v, _, cx| v.act(|s| s.close_thread(), cx),
                            )
                        }),
                )
                .child(
                    div()
                        .id("thread-list")
                        .key_context(CTX_THREAD)
                        .track_focus(&self.thread_focus)
                        .relative()
                        .flex_1()
                        .when(thread_focused, |d| d.border_1().border_color(rgb(0x5865f2)))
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
                .child({
                    let name = if target_thread {
                        i18n::t(Msg::ComposerTargetThread)
                    } else {
                        i18n::t(Msg::ComposerTargetChannel)
                    };
                    self.press(
                        div()
                            .mx_3()
                            .mb_2()
                            .px_2()
                            .rounded(px(4.))
                            .bg(rgb(if target_thread { 0x3c4270 } else { 0x2b2d31 }))
                            .text_size(px(12.))
                            .child(name),
                        Press::new("thread-target", name),
                        cx,
                        move |v, _, cx| {
                            v.state.set_composer_target(!target_thread);
                            cx.notify();
                        },
                    )
                })
        });
        let editing = self.state.inbox.editing.is_some();
        let in_forum = self.state.forum_channel().is_some();
        let can_record =
            self.state.voice_message_to().is_some() && self.state.notes.draft.is_none();
        let can_attach = !in_conv && !in_forum && sel_channel.is_some();

        div()
            .key_context(CTX_ROOT)
            .size_full()
            .flex()
            .bg(rgb(0x313338))
            .text_color(rgb(0xdbdee1))
            .text_size(px(15.))
            .on_action(cx.listener(|_, _: &FocusNext, w, _| w.focus_next()))
            .on_action(cx.listener(|_, _: &FocusPrev, w, _| w.focus_prev()))
            .on_action(cx.listener(|v, _: &FocusComposer, w, cx| {
                // Escape also abandons a report, or an edit in progress (the composer is emptied,
                // nothing is sent).
                if v.state.cancel_report() {
                    cx.notify();
                }
                if v.state.cancel_edit() {
                    v.composer.update(cx, |f, cx| f.set_text("", cx));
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
                // Extract owned data first so the mutable state borrows below don't
                // conflict with the immutable `selected_hit()` borrow.
                let Some(hit) = v.state.selected_hit().cloned() else {
                    return;
                };
                let server_id = v.state.hit_server_id(&hit);
                let need_switch = server_id.as_deref() != v.state.selected_server.as_deref();
                if let Some(sid) = server_id.clone()
                    && need_switch
                {
                    v.select_server(&sid, cx);
                }
                let mut cmds = vec![];
                match hit {
                    Hit::Message { message } => {
                        cmds.extend(v.state.select_channel(&message.message.channel_id));
                    }
                    Hit::Channel { channel } => {
                        cmds.extend(v.state.select_channel(&channel.id));
                    }
                    Hit::Member { .. } => {}
                }
                v.dispatch(cmds, cx);
                cx.notify();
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
            .on_action(cx.listener(|v, _: &PutWatchWords, _, cx| {
                let server_id = v.state.selected_server.clone().unwrap_or_default();
                let watch_words_text = v.watch_words_text_field.read(cx).text().trim().to_string();
                let words: Vec<String> = watch_words_text
                    .split_whitespace()
                    .map(|w| w.to_string())
                    .collect();
                if !words.is_empty() {
                    let cmds = v.state.put_watch_words(&server_id, words).0;
                    v.dispatch(cmds, cx);
                }
                cx.notify();
            }))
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
            // ── sidebar ──
            .child(
                div()
                    .w(px(240.))
                    .h_full()
                    .flex()
                    .flex_col()
                    .bg(rgb(0x2b2d31))
                    .child(
                        div()
                            .relative()
                            .px_3()
                            .py_2()
                            .font_weight(FontWeight::BOLD)
                            .child(i18n::t(Msg::ServersList))
                            .children(servers)
                            .child(a11y::track(a11y::SERVERS.0, &map)),
                    )
                    .child(
                        div()
                            .id("channel-list")
                            .key_context(CTX_CHANNELS)
                            .track_focus(&self.channels_focus)
                            .relative()
                            .flex_1()
                            .px_3()
                            .py_2()
                            .flex()
                            .flex_col()
                            .gap_0p5()
                            .on_action(cx.listener(|v, _: &ListUp, _, cx| {
                                v.navigate(|s| s.step_channel(-1), cx);
                                v.reveal_selected_channel();
                            }))
                            .on_action(cx.listener(|v, _: &ListDown, _, cx| {
                                v.navigate(|s| s.step_channel(1), cx);
                                v.reveal_selected_channel();
                            }))
                            .on_action(cx.listener(|v, _: &ListActivate, w, cx| {
                                w.focus(&v.composer.read(cx).focus_handle(cx))
                            }))
                            .child(
                                div()
                                    .font_weight(FontWeight::BOLD)
                                    .child(i18n::t(Msg::ChannelsList)),
                            )
                            .child(div().flex_1().child(channel_render.size_full()))
                            .child(a11y::track(a11y::CHANNELS.0, &map)),
                    )
                    .child(
                        div()
                            .id("voice-channel-list")
                            .relative()
                            .flex_1()
                            .px_3()
                            .py_2()
                            .flex()
                            .flex_col()
                            .gap_0p5()
                            .overflow_y_scroll()
                            .child(
                                div()
                                    .font_weight(FontWeight::BOLD)
                                    .child(i18n::t(Msg::VoiceChannelsList)),
                            )
                            .children(voice_items)
                            .child(a11y::track(a11y::VOICE_CHANNELS.0, &map)),
                    )
                    .child(
                        div()
                            .id("conversation-list")
                            .flex_1()
                            .px_3()
                            .py_2()
                            .flex()
                            .flex_col()
                            .gap_0p5()
                            .overflow_y_scroll()
                            .child(
                                div()
                                    .flex()
                                    .justify_between()
                                    .font_weight(FontWeight::BOLD)
                                    .child(i18n::t(Msg::ConversationsList))
                                    .when(mentions > 0, |d| {
                                        d.child({
                                            let name = format!("@ {mentions}");
                                            self.press(
                                                div()
                                                    .px_1()
                                                    .rounded(px(8.))
                                                    .bg(rgb(0xf0b232))
                                                    .text_color(rgb(0x1f2023))
                                                    .text_size(px(11.))
                                                    .child(name.clone()),
                                                Press::new("mentions-badge", name.clone()),
                                                cx,
                                                move |v, _, cx| {
                                                    v.state.clear_mentions();
                                                    cx.notify();
                                                },
                                            )
                                        })
                                    }),
                            )
                            .children(conv_items)
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(rgb(0x949ba4))
                                    .child(i18n::t(Msg::DmGroupHint)),
                            ),
                    ),
            )
            // ── main ──
            .child(
                div()
                    .flex_1()
                    .h_full()
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .px_4()
                            .py_2()
                            .border_b_1()
                            .border_color(rgb(0x1f2023))
                            .font_weight(FontWeight::BOLD)
                            .flex()
                            .flex_wrap()
                            .justify_between()
                            .gap_2()
                            .child(
                                div()
                                    .flex()
                                    .gap_2()
                                    .child(channel_title)
                                    .children(self.call_buttons(cx)),
                            )
                            .child(self.panel_buttons(cx)),
                    )
                    .children(self.call_bar(cx))
                    .child(
                        div()
                            .id("message-list")
                            .key_context(if in_forum { CTX_FORUM } else { CTX_MESSAGES })
                            .track_focus(&self.messages_focus)
                            .relative()
                            .flex_1()
                            .when(messages_focused, |d| {
                                d.border_1().border_color(rgb(0x5865f2))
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
                                }
                            })
                            .child(a11y::track(a11y::MESSAGES.0, &map)),
                    )
                    .children(notice.map(|n| {
                        let name = n;
                        self.press(
                            div()
                                .px_4()
                                .text_size(px(12.))
                                .text_color(rgb(0xf0b232))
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
                                    .px_4()
                                    .text_size(px(12.))
                                    .text_color(rgb(0x949ba4))
                                    .child(name),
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
                    .children(self.report_view(cx))
                    .children(self.note_bar(cx))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .when(can_attach, |d| {
                                d.child({
                                    let name = "📎";
                                    self.press(
                                        div().pl_4().child(name),
                                        Press::new("attach", i18n::t(Msg::AttachFile)),
                                        cx,
                                        move |v, _, cx| v.pick_attachment(cx),
                                    )
                                })
                            })
                            .when(can_record, |d| {
                                d.child(self.press(
                                    div().pl_4().child("🎤"),
                                    Press::new("note-record", i18n::t(Msg::NoteRecord)),
                                    cx,
                                    |v, _, cx| v.act(|s| s.record_note(), cx),
                                ))
                            })
                            .child(
                                div()
                                    .relative()
                                    .flex_1()
                                    .px_4()
                                    .py_2()
                                    .child(self.composer.clone())
                                    .child(a11y::track(a11y::COMPOSER.0, &map)),
                            ),
                    )
                    .children(self.moderation_confirm_panel(cx))
                    .children(self.step_up_panel(cx))
                    .children(self.chess_panel(window, cx))
                    .children(self.draw_panel(window, cx))
                    .children(self.draw_activity_panel(window, cx))
                    .children(self.watch_panel(window, cx))
                    .when(self.state.is_panel_open(Panel::Notifications), |d| {
                        d.children(self.notifications_panel(window, cx))
                    })
                    .when(self.state.is_panel_open(Panel::NotificationPrefs), |d| {
                        d.children(self.notification_prefs_panel(window, cx))
                    })
                    .when(self.state.is_panel_open(Panel::Moderation), |d| {
                        d.children(self.moderation_panel(window, cx))
                    })
                    .when(self.state.is_panel_open(Panel::Roles), |d| {
                        d.children(self.roles_panel(window, cx))
                    })
                    .when(self.state.is_panel_open(Panel::AutoMod), |d| {
                        d.children(self.automod_panel(window, cx))
                    })
                    .when(self.state.is_panel_open(Panel::Community), |d| {
                        d.children(self.community_panel(window, cx))
                    })
                    .when(self.state.is_panel_open(Panel::Portability), |d| {
                        d.children(self.portability_panel(window, cx))
                    })
                    .when(self.state.is_panel_open(Panel::Friends), |d| {
                        d.child(self.friends_panel(cx))
                    })
                    .when(self.state.is_panel_open(Panel::Pins), |d| {
                        d.child(self.pins_panel(cx))
                    })
                    .when(self.state.is_panel_open(Panel::Saved), |d| {
                        d.child(self.saved_panel(cx))
                    })
                    .when(self.state.is_panel_open(Panel::Polls), |d| {
                        d.child(self.polls_panel(cx))
                    })
                    .when(self.state.is_panel_open(Panel::Later), |d| {
                        d.child(self.later_panel(cx))
                    })
                    .when(self.state.is_panel_open(Panel::Profile), |d| {
                        d.child(self.profile_panel(cx))
                    })
                    .when(self.state.is_panel_open(Panel::Events), |d| {
                        d.child(self.events_panel(cx))
                    })
                    .when(self.state.is_panel_open(Panel::Groups), |d| {
                        d.child(self.groups_panel(cx))
                    })
                    .when(self.state.is_panel_open(Panel::Stickers), |d| {
                        d.child(self.stickers_panel(cx))
                    })
                    .when(self.state.is_panel_open(Panel::Bots), |d| {
                        d.child(self.bots_panel(cx))
                    })
                    .when(self.state.is_panel_open(Panel::Sounds), |d| {
                        d.child(self.sounds_panel(cx))
                    })
                    .when(self.state.is_panel_open(Panel::Servers), |d| {
                        d.child(self.servers_panel(cx))
                    })
                    .when(self.state.is_panel_open(Panel::Search), |d| {
                        d.children(self.search_panel(window, cx))
                    })
                    .children(self.control_panel(window, cx))
                    .children(self.world_panel(window, cx))
                    .children(self.stage_panel(cx))
                    .children(voice_status)
                    .children(self.media_controls(cx))
                    .children(self.video_grid.clone())
                    .child(
                        div()
                            .relative()
                            .px_4()
                            .pb_2()
                            .text_size(px(12.))
                            .text_color(rgb(0x949ba4))
                            .child(status)
                            .children(update)
                            .child(a11y::track(a11y::STATUS.0, &map)),
                    ),
            )
            .children(thread_pane)
            // Publish the accessibility tree after every tracked bound of this frame is known.
            .child(publish_tree(this))
    }
}

/// The name of a button that shows only a picture.
struct Hint(&'static str);

impl Render for Hint {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .px_2()
            .py_1()
            .rounded(px(4.))
            .bg(rgb(0x111214))
            .text_color(rgb(0xf2f3f5))
            .text_size(px(12.))
            .child(self.0)
    }
}

/// Hands the accessibility tree to the platform when it changed.
fn channel_heading(name: &str) -> gpui::Div {
    div()
        .px_2()
        .pt_2()
        .text_size(px(11.))
        .text_color(rgb(0x949ba4))
        .child(name.to_string())
}

fn publish_tree(view: Entity<ClientView>) -> impl IntoElement {
    canvas(
        |_, _, _| {},
        move |_, _, window, cx| {
            let tree = a11y::build_tree(view.read(cx), window, cx);
            view.read(cx).end_presses();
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
        self.begin_presses();
        self.main_view(window, cx).into_any_element()
    }
}
