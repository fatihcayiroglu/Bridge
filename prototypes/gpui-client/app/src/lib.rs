//! Bridge GPUI development client (workstream D). Isolated prototype: Electron stays production.
pub mod a11y;
pub mod alerts;
pub mod appearance;
pub mod backend;
pub mod calls;
mod chess_ui;
pub mod control;
pub mod control_ui;
pub mod cues;
pub mod desktop;
pub mod drafts;
pub mod draw_ui;
pub mod forms;
pub mod hearing;
pub mod i18n;
pub mod icons;
pub mod kept;
#[cfg(feature = "key-log")]
pub mod keylog;
pub mod kit;
pub mod layout;
pub mod media;
pub mod messaging;
pub mod moderation;
pub mod notes;
pub mod notifications;
pub mod outbox;
mod parts;
mod pictures;
pub mod press;
pub mod sealed;
pub mod search;
pub mod social;
mod sound_prefs;
pub mod stage;
mod stage_view;
pub mod state;
mod storage;
pub mod theme;
pub mod ui;
pub mod updates;
pub mod upload_sessions;
pub mod video;
mod voice;
pub mod world;
pub mod world_ui;

/// Whether this build contains the key-delivery diagnostic at all (false unless built with
/// `--features key-log`). Checked by tests/keylog_config.rs.
pub const KEY_LOG_COMPILED: bool = cfg!(feature = "key-log");

use gpui::{App, WeakEntity};
use tokio::sync::mpsc::UnboundedReceiver;

/// Pump backend events into the view on GPUI's foreground executor.
pub fn spawn_event_pump(
    view: WeakEntity<ui::ClientView>,
    mut events: UnboundedReceiver<state::NetEvent>,
    cx: &mut App,
) {
    cx.spawn(async move |cx| {
        while let Some(ev) = events.recv().await {
            if view.update(cx, |v, cx| v.on_net_event(ev, cx)).is_err() {
                break;
            }
        }
    })
    .detach();
}
