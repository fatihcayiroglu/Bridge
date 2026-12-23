//! The bar of the message being recorded, and the player in a message.

use std::time::Duration;

use gpui::{AnyElement, Context, Hsla, IntoElement, div, prelude::*, px};

use super::Stage;
use crate::a11y;
use crate::i18n::{self, Locale, Msg, t};
use crate::kit::{Look, button};
use crate::messaging::RowMeta;
use crate::press::Press;
use crate::state::Row;
use crate::theme;
use crate::ui::ClientView;

const BAR_HEIGHT: f32 = 24.0;

pub(crate) fn clock(time: Duration) -> String {
    let seconds = time.as_secs();
    format!("{}:{:02}", seconds / 60, seconds % 60)
}

/// What is said about the message being recorded. The time is left out: it would be read aloud
/// every second.
pub(crate) fn status(l: Locale, draft: &super::Draft) -> String {
    let say = match &draft.stage {
        Stage::Opening | Stage::Recording { .. } => i18n::text(l, Msg::NoteRecording).to_string(),
        Stage::Full => i18n::text(l, Msg::NoteFull).to_string(),
        Stage::Sending => i18n::text(l, Msg::NoteSending).to_string(),
        Stage::Failed(error) => i18n::textf(l, Msg::NoteFailed, &[("error", error)]),
    };
    format!("{} · {say}", draft.name)
}

/// The words for a message that has none itself: a sticker, a voice message, a file.
pub(crate) fn without_words(l: Locale, meta: &RowMeta, seconds: Option<u32>) -> Option<String> {
    if let Some(sticker) = &meta.sticker {
        return Some(i18n::textf(
            l,
            Msg::StickerNamed,
            &[("name", &sticker.name)],
        ));
    }
    let file = meta.attachment.as_ref()?;
    if meta.kind != "voice_message" && meta.voice.is_none() {
        return Some(file.file_name.clone());
    }
    let name = i18n::text(l, Msg::NoteMessage);
    Some(match (&meta.transcript, seconds) {
        (Some(words), _) => format!("{name}: {words}"),
        (None, Some(seconds)) => {
            format!("{name}, {}", clock(Duration::from_secs(seconds.into())))
        }
        _ => name.to_string(),
    })
}

fn wave(bars: &[u8], heard: f32, now: Hsla) -> AnyElement {
    let until = (bars.len() as f32 * heard).round() as usize;
    let bar = |(ix, height): (usize, &u8)| {
        let part = (f32::from(*height) / 255.0).max(0.1);
        div()
            .w(px(3.))
            .h(px(BAR_HEIGHT * part))
            .rounded(px(1.))
            .bg(if ix < until {
                now
            } else {
                theme::rgb(theme::FAINT).into()
            })
    };
    div()
        .flex()
        .items_center()
        .gap(px(1.))
        .h(px(BAR_HEIGHT))
        .children(bars.iter().enumerate().map(bar))
        .into_any_element()
}

impl ClientView {
    pub(crate) fn note_bar(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let draft = self.state.notes.draft.as_ref()?;
        let mut bar = div()
            .relative()
            .flex()
            .flex_wrap()
            .items_center()
            .gap_2()
            .px_4()
            .py_2()
            .bg(theme::rgb(theme::PANEL))
            .child(format!("🎤 {}", status(i18n::locale(), draft)))
            .child(a11y::track(a11y::NOTE_STATUS.0, &self.bounds));
        if let Stage::Recording { length, level } = draft.stage {
            let loud = div()
                .h_full()
                .w(px(60.0 * level.clamp(0.0, 1.0)))
                .bg(theme::rgb(theme::LIVE));
            let meter = div()
                .h(px(6.))
                .w(px(60.))
                .bg(theme::rgb(theme::FIELD))
                .child(loud);
            bar = bar.child(clock(length)).child(meter);
        }
        if !matches!(draft.stage, Stage::Opening | Stage::Sending) {
            let msg = match draft.stage {
                Stage::Failed(_) => Msg::Retry,
                _ => Msg::NoteSend,
            };
            bar = bar.child(self.press(
                button(t(msg), Look::Primary),
                Press::new("note-send", t(msg)),
                cx,
                |v, _, cx| v.act(|s| s.send_note(), cx),
            ));
        }
        if draft.stage != Stage::Sending {
            bar = bar.child(self.press(
                button(t(Msg::NoteDiscard), Look::Soft),
                Press::new("note-discard", t(Msg::NoteDiscard)),
                cx,
                |v, _, cx| v.act(|s| s.discard_note(), cx),
            ));
        }
        Some(bar.into_any_element())
    }

    /// The buttons and the waveform of a message with sound.
    pub(crate) fn note_player(
        &self,
        row: &Row,
        meta: &RowMeta,
        in_thread: bool,
        cx: &Context<Self>,
    ) -> AnyElement {
        let notes = &self.state.notes;
        let info = notes.info(&row.id, meta);
        let playing = notes.of(&row.id);
        let sounds = playing.is_some_and(|p| !p.paused);
        let known = info.map(|i| Duration::from_secs(i.seconds.into()));
        let length = playing.and_then(|p| p.length).or(known);
        let at = playing.map(|p| p.at).unwrap_or_default();
        let press = |key: &str, msg: Msg, look: String| {
            let look = button(look, Look::Soft);
            let press = Press::new(format!("{key}-{}", row.id), t(msg));
            (look, press.of_row(in_thread, &row.id))
        };
        let (sign, msg) = match sounds {
            true => ("⏸", Msg::NotePause),
            false => ("▶", Msg::NotePlay),
        };
        let (look, play) = press("note-play", msg, format!("{sign} {}", t(msg)));
        let id = row.id.clone();
        let mut line = div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap_2()
            .child(self.press(look, play, cx, move |v, _, cx| {
                v.act(|s| s.play_note(&id), cx)
            }));
        if let Some(bars) = info.map(|i| &i.bars).filter(|bars| !bars.is_empty()) {
            let whole = length.unwrap_or_default().as_secs_f32().max(0.001);
            let heard = (at.as_secs_f32() / whole).min(1.0);
            line = line.child(wave(bars, heard, theme::rgb(theme::CHOSEN_EDGE).into()));
        }
        line = line.children(match (playing, length) {
            (Some(_), Some(length)) => Some(format!("{} / {}", clock(at), clock(length))),
            (Some(_), None) => Some(t(Msg::Loading).to_string()),
            (None, length) => length.map(clock),
        });
        if playing.is_some_and(|p| p.length.is_some()) {
            for (key, msg, look, ahead) in [
                ("note-back", Msg::NoteBack, "−5", false),
                ("note-ahead", Msg::NoteAhead, "+5", true),
            ] {
                let (look, press) = press(key, msg, look.into());
                line = line.child(self.press(look, press, cx, move |v, _, cx| {
                    v.act(|s| s.seek_note(ahead), cx)
                }));
            }
        }
        let refused = notes.unplayable.as_ref().filter(|(of, _)| *of == row.id);
        div()
            .flex()
            .flex_col()
            .gap_1()
            .child(line)
            .children(refused.map(|(_, e)| i18n::tf(Msg::NoteUnplayable, &[("error", e)])))
            .children(meta.transcript.clone())
            .into_any_element()
    }
}
