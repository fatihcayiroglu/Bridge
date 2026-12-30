//! What is shared now, in the voice card.

use gpui::AnyElement;

use super::*;

/// Of the way to the server and back: up to here it is not noticed, up to there it is.
const TRIPS: (Duration, Duration) = (Duration::from_millis(120), Duration::from_millis(300));

fn line(round_trip: Option<Duration>) -> Msg {
    match round_trip {
        Some(trip) if trip > TRIPS.1 => Msg::LinePoor,
        Some(trip) if trip > TRIPS.0 => Msg::LineFair,
        _ => Msg::LineGood,
    }
}

impl ClientView {
    /// What is shared now, in the panel of the room: which source, how it really is, and the ways to
    /// change, rest and end it.
    pub(in crate::ui) fn share_strip(&self, cx: &Context<Self>) -> Vec<AnyElement> {
        let running = self.state.capture_status.running.iter();
        let strip = running.map(|r| {
            let kind = r.share.target.kind();
            let camera = kind == VideoKind::Camera;
            let key = |what: &str| format!("{what}-{}", if camera { "camera" } else { "screen" });
            let words = i18n::tf(Msg::ShareGoesOn, &[("name", &r.share.name)]);
            let below = match (r.paused, r.real) {
                (true, _) => i18n::t(Msg::SharePaused).to_string(),
                (_, Some(real)) => {
                    let (w, h) = real.size;
                    let rate = f64::from(real.kbps) / 1000.;
                    let line = i18n::t(line(real.round_trip));
                    let seen = format!("{w}×{h} · {}/s · {rate:.1} Mbit/s", real.fps);
                    match real.round_trip {
                        Some(_) => format!("{seen} · {line}"),
                        None => seen,
                    }
                }
                _ => String::new(),
            };
            let change = Press::new(key("change"), i18n::t(Msg::ShareChange));
            let change = self.icon_button(change, Icon::Settings, false, cx, |v, w, cx| {
                v.open_share(w, cx)
            });
            let (msg, sign) = match r.paused {
                true => (Msg::ShareResume, Icon::Play),
                false => (Msg::SharePause, Icon::Pause),
            };
            let paused = r.paused;
            let word = |words: Msg, sign: Icon, color| {
                kit::button("", Look::Soft)
                    .px_2()
                    .gap_1()
                    .text_size(kit::text(kit::CAPTION))
                    .child(icon(sign, 14., theme::rgb(color)))
                    .child(i18n::t(words))
            };
            let rest = (!camera).then(|| {
                let press = Press::new(key("pause"), i18n::t(msg)).on(paused);
                let short = if paused {
                    Msg::WordResume
                } else {
                    Msg::WordPause
                };
                let look = word(short, sign, theme::SIGN);
                self.press(look, press, cx, move |v, _, cx| {
                    v.act(
                        |s| match paused {
                            true => s.resume_capture(kind),
                            false => s.pause_capture(kind),
                        },
                        cx,
                    )
                })
            });
            let msg = if camera {
                Msg::CameraStop
            } else {
                Msg::ShareStop
            };
            let stop = Press::new(key("stop"), i18n::t(msg));
            let look = word(Msg::WordStop, Icon::Close, theme::BAD);
            let stop = self.press(look, stop, cx, move |v, _, cx| {
                v.act(|s| s.stop_capture(kind), cx)
            });
            let live = if r.paused { theme::MUTED } else { theme::LIVE };
            let dot = div().flex_none().size(px(7.)).rounded(px(4.));
            div()
                .flex()
                .flex_col()
                .px_1()
                .pt_1p5()
                .border_t(kit::line())
                .border_color(theme::rgb(theme::LINE))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_1p5()
                        .child(dot.bg(theme::rgb(live)))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_size(kit::text(kit::NOTE))
                                .child(words),
                        ),
                )
                .child(kit::quiet(below).text_size(kit::text(kit::CAPTION)))
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_1()
                        .pt_1()
                        .children(rest)
                        .child(stop)
                        .child(change),
                )
                .into_any_element()
        });
        strip.collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_way_is_called_a_poor_one() {
        let of = |ms| line(Some(Duration::from_millis(ms)));
        assert_eq!(
            [of(20), of(200), of(900)],
            [Msg::LineGood, Msg::LineFair, Msg::LinePoor]
        );
    }
}
