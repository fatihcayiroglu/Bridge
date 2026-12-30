//! The call on screen: who, how far, and what can be done.

use gpui::{AnyElement, Context, FontWeight, IntoElement, div, prelude::*, px};

use super::{Call, Phase};
use crate::a11y;
use crate::i18n::{self, Locale, Msg, t};
use crate::icons::{Icon, icon};
use crate::kit::{self, Look};
use crate::media::{CaptureTarget, Share};
use crate::press::Press;
use crate::theme;
use crate::ui::ClientView;

/// What is said about a call. The time is left out: it would be read aloud every second.
pub(crate) fn status(l: Locale, call: &Call) -> String {
    let name = [("name", call.name.as_str())];
    if let Some(group) = &call.group {
        let name = [("name", group.name.as_str())];
        let who = [("name", call.name.as_str()), ("group", group.name.as_str())];
        let here = || {
            let names: Vec<&str> = group.people.iter().map(|p| p.name.as_str()).collect();
            match names.is_empty() {
                true => i18n::text(l, Msg::GroupCallAlone).to_string(),
                false => names.join(", "),
            }
        };
        return match call.phase {
            Phase::Incoming => i18n::textf(l, Msg::GroupCallIncoming, &who),
            Phase::Active => {
                format!(
                    "{} · {}",
                    i18n::textf(l, Msg::GroupCallActive, &name),
                    here()
                )
            }
            _ => format!("{}: {}", group.name, i18n::text(l, Msg::CallConnecting)),
        };
    }
    let mut text = match call.phase {
        Phase::Starting | Phase::Ringing => i18n::textf(l, Msg::CallRinging, &name),
        Phase::Incoming => i18n::textf(l, Msg::CallIncoming, &name),
        Phase::Connecting => format!("{}: {}", call.name, i18n::text(l, Msg::CallConnecting)),
        Phase::Active => i18n::textf(l, Msg::CallActive, &name),
    };
    if call.video && !bridge_voice::video::VIDEO_CODEC_BUILT {
        text = format!("{text} · {}", i18n::text(l, Msg::CallSoundOnly));
    }
    text
}

fn clock(seconds: u64) -> String {
    let (hours, rest) = (seconds / 3600, seconds % 3600);
    if hours > 0 {
        return format!("{hours}:{:02}:{:02}", rest / 60, rest % 60);
    }
    format!("{:02}:{:02}", rest / 60, rest % 60)
}

impl ClientView {
    /// Next to the name of an open conversation.
    pub(crate) fn call_buttons(&self, cx: &Context<Self>) -> Vec<AnyElement> {
        let Some(whom) = self.state.callable() else {
            return vec![];
        };
        let button = |id: &'static str, sign, msg, video| {
            let label = i18n::tf(msg, &[("name", whom.name())]);
            let start = move |v: &mut Self, _: &mut gpui::Window, cx: &mut Context<Self>| {
                v.act(|s| s.start_call(video), cx)
            };
            self.icon_button(Press::new(id, label), sign, false, cx, start)
                .into_any_element()
        };
        let mut buttons = vec![button("call-start", Icon::Phone, Msg::CallStart, false)];
        if bridge_voice::video::VIDEO_CODEC_BUILT {
            buttons.push(button("call-video", Icon::Video, Msg::CallStartVideo, true));
        }
        buttons
    }

    /// Above whatever else is on screen, so that nobody has to look for it.
    pub(crate) fn call_bar(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let call = self.state.call.as_ref()?;
        let button =
            |key: &'static str, msg, look| (kit::button(t(msg), look), Press::new(key, t(msg)));
        let ringing = call.phase == Phase::Incoming;
        let mut bar = div()
            .relative()
            .flex()
            .flex_wrap()
            .items_center()
            .gap_2()
            .mx_4()
            .mt_2()
            .px_3()
            .py_2()
            .rounded(kit::corner(kit::CARD))
            .bg(theme::rgb(theme::GOOD_BACK))
            .child(icon(Icon::Phone, 18., theme::rgb(theme::GOOD)))
            .child(
                div()
                    .flex_1()
                    .min_w(px(120.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(status(i18n::locale(), call)),
            )
            .child(a11y::track(a11y::CALL_STATUS.0, &self.bounds));
        if call.phase == Phase::Active {
            let levels = self.state.audio_levels;
            let level = |sign, n: u8| {
                let words = div()
                    .text_size(kit::text(kit::LABEL))
                    .child(i18n::percent(n, 0));
                let sign = icon(sign, 15., theme::rgb(theme::MUTED));
                div().flex().items_center().gap_1().child(sign).child(words)
            };
            bar = bar
                .child(clock(self.state.call_seconds))
                .child(level(Icon::Mic, levels.mic))
                .child(level(Icon::Speaker, levels.speaker));
        }
        if ringing {
            let (look, press) = button("call-accept", Msg::CallAccept, Look::Go);
            bar = bar.child(self.press(look, press, cx, |v, _, cx| v.act(|s| s.accept_call(), cx)));
        } else {
            let muted = self.state.voice_prefs.muted;
            let msg = if muted { Msg::Unmute } else { Msg::Mute };
            let (look, press) = button(
                "call-mute",
                msg,
                if muted { Look::Danger } else { Look::Soft },
            );
            bar = bar.child(self.press(look, press.on(muted), cx, |v, _, cx| {
                v.act(|s| s.toggle_mute(), cx)
            }));
        }
        if self.state.call_has_pictures() {
            let on = call.showing.is_some();
            let msg = if on { Msg::CameraStop } else { Msg::CallCamera };
            let msg = match call.showing {
                Some(bridge_voice::video::VideoKind::Screen) => Msg::ShareStop,
                _ => msg,
            };
            let (look, press) = button(
                "call-camera",
                msg,
                if on { Look::Primary } else { Look::Soft },
            );
            bar = bar.child(self.press(look, press.on(on), cx, move |v, _, cx| {
                let how = v.state.share_how;
                let camera = || Share {
                    how,
                    ..CaptureTarget::AnyCamera.into()
                };
                let camera = (!on).then(camera);
                v.act(|s| s.show_in_call(camera), cx)
            }));
        }
        let end = if ringing {
            Msg::CallDecline
        } else {
            Msg::CallEnd
        };
        let (look, press) = button("call-end", end, Look::Danger);
        let end = self.press(look, press, cx, |v, _, cx| v.act(|s| s.end_call(), cx));
        Some(bar.child(end).into_any_element())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_time_is_read_like_a_clock() {
        assert_eq!(super::clock(0), "00:00");
        assert_eq!(super::clock(754), "12:34");
        assert_eq!(super::clock(3661), "1:01:01");
    }
}
