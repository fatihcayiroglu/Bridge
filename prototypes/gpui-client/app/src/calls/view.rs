//! The call on screen: who, how far, and what can be done.

use gpui::{AnyElement, Context, IntoElement, div, prelude::*, px, rgb};

use super::{Call, Phase};
use crate::a11y;
use crate::i18n::{self, Locale, Msg, t};
use crate::press::Press;
use crate::ui::ClientView;

/// What is said about a call. The time is left out: it would be read aloud every second.
pub(crate) fn status(l: Locale, call: &Call) -> String {
    let name = [("name", call.name.as_str())];
    let mut text = match call.phase {
        Phase::Starting | Phase::Ringing => i18n::textf(l, Msg::CallRinging, &name),
        Phase::Incoming => i18n::textf(l, Msg::CallIncoming, &name),
        Phase::Connecting => format!("{}: {}", call.name, i18n::text(l, Msg::CallConnecting)),
        Phase::Active => i18n::textf(l, Msg::CallActive, &name),
    };
    if call.video {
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
    /// Next to the name of an open direct conversation.
    pub(crate) fn call_button(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let (_, name) = self.state.callable()?;
        let label = i18n::tf(Msg::CallStart, &[("name", &name)]);
        let look = div().px_1().rounded(px(4.)).bg(rgb(0x248046)).child("📞");
        let press = Press::new("call-start", label);
        let call = self.press(look, press, cx, |v, _, cx| v.act(|s| s.start_call(), cx));
        Some(call.into_any_element())
    }

    /// Above whatever else is on screen, so that nobody has to look for it.
    pub(crate) fn call_bar(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let call = self.state.call.as_ref()?;
        let button = |key: &'static str, msg, color| {
            let look = div().px_2().rounded(px(4.)).bg(rgb(color)).child(t(msg));
            (look, Press::new(key, t(msg)))
        };
        let mut bar = div()
            .relative()
            .flex()
            .flex_wrap()
            .items_center()
            .gap_2()
            .px_4()
            .py_2()
            .bg(rgb(0x1f3a2a))
            .child(format!("📞 {}", status(i18n::locale(), call)))
            .child(a11y::track(a11y::CALL_STATUS.0, &self.bounds));
        if call.phase == Phase::Active {
            let levels = self.state.audio_levels;
            bar = bar
                .child(clock(self.state.call_seconds))
                .child(format!("🎙 {}%  🔈 {}%", levels.mic, levels.speaker));
        }
        if call.phase == Phase::Incoming {
            let (look, press) = button("call-accept", Msg::CallAccept, 0x248046);
            bar = bar.child(self.press(look, press, cx, |v, _, cx| v.act(|s| s.accept_call(), cx)));
        } else {
            let muted = self.state.voice_prefs.muted;
            let msg = if muted { Msg::Unmute } else { Msg::Mute };
            let (look, press) = button("call-mute", msg, if muted { 0xda373c } else { 0x404249 });
            bar = bar.child(self.press(look, press.on(muted), cx, |v, _, cx| {
                v.act(|s| s.toggle_mute(), cx)
            }));
        }
        let end = if call.phase == Phase::Incoming {
            Msg::CallDecline
        } else {
            Msg::CallEnd
        };
        let (look, press) = button("call-end", end, 0xda373c);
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
