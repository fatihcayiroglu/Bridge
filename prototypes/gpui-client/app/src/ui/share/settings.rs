//! How something is shared: what for, how large, how often, how much of the line, and what stays out.
//! What is not possible is said with the reason, and what is estimated is told apart from what is
//! measured.

use bridge_voice::video::{Codec, Processing, Speeds, VideoKind};
use gpui::{AnyElement, relative};

use super::*;
use crate::media::size::{HEIGHTS, NATIVE, OWN_HIGH, OWN_KBPS, Plan, RATES, Size, USUAL_KBPS, Why};

/// Something to share for, with the size and the rate that suit it.
struct Purpose {
    key: &'static str,
    name: Msg,
    size: Size,
    /// It is what its name says or nothing. The others become the nearest that is possible.
    exact: bool,
}

const fn purpose(key: &'static str, name: Msg, high: u32, fps: u32) -> Purpose {
    let size = Size::new(high, fps);
    Purpose {
        key,
        name,
        size,
        exact: matches!(high, 2160 | 4320) || fps > 60,
    }
}

const PURPOSES: [Purpose; 10] = [
    purpose("saving", Msg::ShareSaving, 480, 15),
    purpose("performance", Msg::SharePerformance, 720, 30),
    purpose("balanced", Msg::ShareBalanced, 1080, 15),
    purpose("text", Msg::ShareText, NATIVE, 15),
    purpose("film", Msg::ShareFilm, 1080, 30),
    purpose("game", Msg::ShareGame, 1080, 60),
    purpose("fast", Msg::ShareFast, 1080, 120),
    purpose("four", Msg::ShareFour, 2160, 30),
    purpose("eight", Msg::ShareEight, 4320, 30),
    purpose("maximum", Msg::ShareMaximum, NATIVE, 60),
];
const FACES: [Purpose; 4] = [
    purpose("saving", Msg::ShareSaving, 360, 15),
    purpose("balanced", Msg::ShareBalanced, 540, 30),
    purpose("performance", Msg::SharePerformance, 720, 30),
    purpose("maximum", Msg::ShareMaximum, 1080, 30),
];

/// Which kind of limit it is.
fn limit(why: Why) -> Msg {
    match why {
        Why::Source(_) | Why::Rate(_) => Msg::LimitSource,
        Why::Computer(_) => Msg::LimitCodec,
    }
}

/// A limit: which kind, and what it says.
fn limited(kind: Msg, words: String) -> gpui::Div {
    note(format!("{}: {words}", i18n::t(kind)))
}

pub(super) fn why_words(why: Why) -> String {
    let (msg, key, n) = match why {
        Why::Source(high) => (Msg::WhySource, "high", high),
        Why::Rate(fps) => (Msg::WhyRate, "fps", fps),
        Why::Computer(fps) => (Msg::WhyComputer, "fps", fps),
    };
    i18n::tf(msg, &[(key, &n.to_string())])
}

fn mbit(kbps: u32) -> String {
    i18n::number(f64::from(kbps) / 1000., 1)
}

fn note_of(msg: Msg) -> gpui::Div {
    note(i18n::t(msg).to_string())
}

fn note(words: String) -> gpui::Div {
    kit::quiet(words).text_size(kit::text(kit::CAPTION))
}

pub(super) fn group(title: Msg, chips: Vec<AnyElement>) -> gpui::Div {
    div()
        .flex()
        .flex_col()
        .gap_1p5()
        .child(kit::overline(i18n::t(title)))
        .child(div().flex().flex_wrap().gap_1().children(chips))
}

impl ClientView {
    /// What the server plans for this, in kilobits a second.
    pub(super) fn most_kbps(&self, kind: VideoKind) -> Option<u32> {
        self.state.most_kbps(kind)
    }

    /// What is known of the chosen one, as far as it is shared.
    fn has(
        &self,
        choice: Option<&CaptureChoice>,
        part: Option<[u16; 4]>,
    ) -> crate::media::size::Has {
        let mut has = choice.map(CaptureChoice::has).unwrap_or_default();
        has.size = has.size.map(|whole| part::seen_of(part, whole));
        has
    }

    /// What would be sent of it, with everything that decides that.
    fn plan(&self, kind: VideoKind, choice: Option<&CaptureChoice>, picker: &Picker) -> Plan {
        let has = self.has(choice, picker.part);
        let speed = Speeds::known(self.state.capture_status.codec);
        let liked = self.state.share_how.size(kind);
        Plan::new(liked, has, speed, self.most_kbps(kind))
    }

    /// The nearest to what somebody likes that this source and this computer can do.
    pub(super) fn possible(&self, how: How, picker: &Picker) -> How {
        let there = &self.state.capture_targets.choices;
        let chosen = picker.chosen.as_ref();
        let choice = chosen.and_then(|t| there.iter().find(|c| c.target == *t));
        let mut how = how;
        if let Some(choice) = choice {
            let kind = choice.target.kind();
            let now = self.plan(kind, Some(choice), picker).now;
            match kind {
                VideoKind::Camera => how.camera = now,
                VideoKind::Screen => how.screen = now,
            }
        }
        how
    }

    fn set_size(&mut self, kind: VideoKind, size: Size, cx: &mut Context<Self>) {
        let change = |how: &mut How| match kind {
            VideoKind::Camera => how.camera = size,
            VideoKind::Screen => how.screen = size,
        };
        self.share_like(change, cx);
    }

    /// Every setting. `choice` may be missing: then they are for what will be chosen.
    pub(super) fn share_settings(
        &self,
        picker: &Picker,
        kind: VideoKind,
        choice: Option<&CaptureChoice>,
        side: f32,
        cx: &Context<Self>,
    ) -> gpui::Div {
        let how = self.state.share_how;
        let (camera, advanced) = (kind == VideoKind::Camera, how.advanced);
        let plan = self.plan(kind, choice, picker);
        let Plan { liked, now, .. } = plan;

        let one = |key: String, words: String, on: bool, size: Size, why: Option<Why>| {
            let look = kit::chip(words.clone(), on);
            let press = Press::new(key, words).on(on).cannot(why.map(why_words));
            let press = self.press(look, press, cx, move |v, _, cx| v.set_size(kind, size, cx));
            press.into_any_element()
        };
        let purposes: &[Purpose] = if camera { &FACES } else { &PURPOSES };
        let sized = |p: &Purpose| match p.exact {
            true => p.size,
            false => plan.possible(p.size),
        };
        // Two may come to the same here; the first of them is it.
        let which = purposes.iter().position(|p| p.size == liked);
        let which = which.or_else(|| purposes.iter().position(|p| sized(p) == now));
        let mut chips: Vec<_> = (purposes.iter().enumerate())
            .map(|(at, p)| {
                let why = plan.why_not(p.size).filter(|_| p.exact);
                let words = i18n::t(p.name).to_string();
                one(
                    format!("share-for-{}", p.key),
                    words,
                    which == Some(at),
                    p.size,
                    why,
                )
            })
            .collect();
        let best = plan.best();
        if choice.is_some() && !camera {
            let high = match best.high {
                NATIVE => i18n::t(Msg::ShareNative).to_string(),
                high => format!("{high}p"),
            };
            let what = format!("{high} · {} FPS", best.fps);
            let words = i18n::tf(Msg::ShareBest, &[("what", &what)]);
            let on = which.is_none() && best == liked;
            chips.insert(0, one("share-for-best".into(), words, on, best, None));
        }
        let mine = how.mine.filter(|_| !camera);
        if let Some(mine) = mine {
            let words = i18n::t(Msg::ShareMine).to_string();
            let on = which.is_none() && mine == liked;
            chips.push(one(
                "share-for-mine".into(),
                words,
                on,
                mine,
                plan.why_not(mine),
            ));
        }
        if which.is_none() && mine != Some(liked) && liked != best {
            chips.push(kit::chip(i18n::t(Msg::ShareOwn), true).into_any_element());
            if !camera {
                let words = i18n::t(Msg::ShareKeepOwn);
                let press = Press::new("share-keep-mine", words);
                let keep = self.press(kit::button(words, Look::Soft), press, cx, |v, _, cx| {
                    v.share_like(|how| how.mine = Some(how.screen), cx)
                });
                chips.push(keep.into_any_element());
            }
        }
        // Why what is dark cannot be chosen, also for who does not rest the mouse on it.
        let mut why: Vec<(Why, Vec<&str>)> = vec![];
        for p in purposes.iter().filter(|p| p.exact) {
            let Some(not) = plan.why_not(p.size) else {
                continue;
            };
            match why.iter_mut().find(|(one, _)| *one == not) {
                Some((_, names)) => names.push(i18n::t(p.name)),
                None => why.push((not, vec![i18n::t(p.name)])),
            }
        }
        let why = why.into_iter().map(|(why, names)| {
            limited(
                limit(why),
                format!("{} — {}", why_words(why), names.join(", ")),
            )
        });
        let purposes = group(Msg::ShareFor, chips).children(why);
        let mut groups = vec![];
        if advanced {
            let rates = RATES
                .iter()
                .filter(|fps| !camera || **fps <= 60)
                .map(|fps| {
                    let next = Size { fps: *fps, ..now };
                    let key = format!("share-rate-{fps}");
                    one(
                        key,
                        fps.to_string(),
                        now.fps == *fps,
                        next,
                        plan.why_not(next),
                    )
                });
            let rates = group(Msg::ShareRate, rates.collect());
            let sizes = || vec![self.heights(kind, &plan, cx), rates];
            groups.push(self.fold(0, Msg::GroupSize, sizes, cx));
            let line = || vec![self.rates(kind, &plan, cx)];
            groups.push(self.fold(1, Msg::GroupLine, line, cx));
            let processing = || vec![self.processing(cx)];
            groups.push(self.fold(2, Msg::GroupProcessing, processing, cx));
        }
        let each = relative(if side >= ROOMY { 0.48 } else { 1. });
        div()
            .flex()
            .flex_col()
            .gap_3()
            .child(purposes)
            .children(self.advanced_tick(cx))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .justify_between()
                    .gap_y_3()
                    .children(groups.into_iter().map(|one| one.w(each))),
            )
            .child(self.expected(kind, &plan))
    }

    /// Settings that are shut and opened together.
    fn fold(
        &self,
        at: u8,
        name: Msg,
        inside: impl FnOnce() -> Vec<gpui::Div>,
        cx: &Context<Self>,
    ) -> gpui::Div {
        let open = self.state.share_how.shut & (1 << at) == 0;
        let sign = if open { Icon::Down } else { Icon::Right };
        let look = div()
            .flex()
            .items_center()
            .gap_1()
            .rounded(kit::corner(kit::SMALL))
            .hover(|d| d.bg(theme::rgb(theme::BUTTON)))
            .child(icon(sign, 14., theme::rgb(theme::SIGN)))
            .child(i18n::t(name));
        let press = Press::new(format!("share-fold-{at}"), i18n::t(name)).on(open);
        let head = self.press(look, press, cx, move |v, _, cx| {
            v.share_like(|how| how.shut ^= 1 << at, cx)
        });
        let inside = if open { inside() } else { vec![] };
        div().flex().flex_col().gap_2().child(head).children(inside)
    }

    /// Who writes the pictures (D15-05-10): Bridge decides, the graphics chip, or the processor.
    fn processing(&self, cx: &Context<Self>) -> gpui::Div {
        let chosen = Processing::chosen();
        let chip = Codec::H264.by_chip();
        let chips = Processing::ALL.map(|one| {
            let words = i18n::t(match one {
                Processing::Automatic => Msg::ProcessingAuto,
                Processing::Chip => Msg::ProcessingChip,
                Processing::Processor => Msg::ProcessingProcessor,
            });
            let cannot = (one == Processing::Chip && !chip)
                .then(|| i18n::t(Msg::ProcessingNoChip).to_string());
            let press = Press::new(format!("share-processing-{}", one.key()), words)
                .on(chosen == one)
                .cannot(cannot);
            let look = kit::chip(words, chosen == one);
            self.press(look, press, cx, move |v, _, cx| {
                v.choose_processing(one, cx)
            })
            .into_any_element()
        });
        let note = match (chosen, chip) {
            (Processing::Processor, _) => Msg::ProcessingProcessorNote,
            (_, false) => Msg::ProcessingNoChip,
            _ => Msg::ProcessingNote,
        };
        group(Msg::GroupProcessing, chips.into_iter().collect()).child(note_of(note))
    }

    fn heights(&self, kind: VideoKind, plan: &Plan, cx: &Context<Self>) -> gpui::Div {
        let (now, has) = (plan.now, plan.has);
        let native = (NATIVE, i18n::t(Msg::ShareNative).to_string());
        let heights = HEIGHTS.iter().map(|high| (*high, format!("{high}p")));
        let heights = heights.filter(|(high, _)| kind == VideoKind::Screen || *high <= 2160);
        let chips = heights.chain([native]).map(|(high, words)| {
            let next = Size { high, ..now };
            // Another rate may make it possible; what the source has not, nothing does.
            let slow = plan.why_not(Size { fps: 15, ..next });
            let press = Press::new(format!("share-high-{high}"), words.clone());
            let press = press.on(now.high == high).cannot(slow.map(why_words));
            let look = kit::chip(words, now.high == high);
            let next = plan.possible(next);
            self.press(look, press, cx, move |v, _, cx| v.set_size(kind, next, cx))
                .into_any_element()
        });
        let shown = match now.high {
            NATIVE => has.size.map_or(1080, |(w, h)| w.min(h)),
            high => high,
        };
        let own = self.number(Number::High, Msg::ShareOwnHigh, shown, OWN_HIGH, 20, cx);
        group(Msg::ShareHigh, chips.collect()).child(own)
    }

    fn rates(&self, kind: VideoKind, plan: &Plan, cx: &Context<Self>) -> gpui::Div {
        let now = plan.now;
        let on = now.kbps.is_none();
        let words = i18n::t(Msg::ShareAuto);
        let press = Press::new("share-rate-auto", words).on(on);
        let auto = self.press(kit::chip(words, on), press, cx, move |v, _, cx| {
            v.set_size(kind, Size { kbps: None, ..now }, cx)
        });
        let (gets, _) = plan.line();
        let most = plan.server.unwrap_or(USUAL_KBPS);
        let range = (OWN_KBPS.0, OWN_KBPS.1.min(most));
        let own = self.number(Number::Kbps, Msg::ShareBitrate, gets, range, 500, cx);
        group(Msg::ShareBitrate, vec![auto.into_any_element()]).child(own)
    }

    /// What is to be expected, and what it really is while it is shared.
    fn expected(&self, kind: VideoKind, plan: &Plan) -> gpui::Div {
        let real = self.state.capture_status.running(kind).and_then(|r| r.real);
        // Four that are easily taken for each other.
        let or = |n: Option<u32>| n.map_or("?".into(), |n| n.to_string());
        let measured = match &real {
            Some(real) => i18n::tf(Msg::RatesReal, &[("fps", &real.fps.to_string())]),
            None => i18n::t(Msg::RatesNotYet).to_string(),
        };
        let rates = note(i18n::tf(
            Msg::SumRates,
            &[
                ("picked", &plan.now.fps.to_string()),
                ("source", &or(plan.has.fps)),
                ("can", &or(plan.can())),
                ("real", &measured),
            ],
        ));
        let real = real.map(|real| {
            note(i18n::tf(
                Msg::SumReal,
                &[
                    ("size", &format!("{}×{}", real.size.0, real.size.1)),
                    ("fps", &real.fps.to_string()),
                    ("rate", &mbit(real.kbps)),
                ],
            ))
        });
        let column = div().flex().flex_col().gap_1();
        if plan.has.size.is_none() {
            return column.children(real);
        }
        let (gets, wants) = plan.line();
        // Below half of it one sees the difference.
        let short = (gets * 2 < wants).then(|| {
            let most = &mbit(gets);
            let words = i18n::tf(Msg::ShareWants, &[("want", &mbit(wants)), ("most", most)]);
            limited(Msg::LimitLine, words).text_color(theme::rgb(theme::WARN))
        });
        let load = plan.load().map(|part| {
            let part = (part * 100.).ceil();
            note(i18n::tf(
                Msg::ShareLoad,
                &[("part", &i18n::percent(part, 0))],
            ))
        });
        let codec = self.state.share_how.advanced;
        let codec = codec.then(|| {
            let words = match plan.codec() {
                Codec::Vp8 => Msg::ShareCodec,
                Codec::H264 => Msg::ShareChip,
            };
            note(i18n::t(words).into())
        });
        column
            .children(short)
            .child(rates)
            .children(load)
            .children(codec)
            .children(real.map(|real| real.text_color(theme::rgb(theme::GOOD))))
    }

    fn share_tick(
        &self,
        key: &str,
        msg: Msg,
        on: bool,
        change: fn(&mut How),
        cx: &Context<Self>,
    ) -> AnyElement {
        let press = Press::new(key.to_string(), i18n::t(msg)).on(on);
        self.press(kit::tick(i18n::t(msg), on), press, cx, move |v, _, cx| {
            v.share_like(change, cx)
        })
        .into_any_element()
    }

    fn advanced_tick(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let on = self.state.share_how.advanced;
        let change = |how: &mut How| how.advanced = !how.advanced;
        Some(self.share_tick("share-advanced", Msg::ShareAdvanced, on, change, cx))
    }

    /// What is left out of the picture, and what cannot be.
    pub(super) fn share_ticks(&self, choice: &CaptureChoice, cx: &Context<Self>) -> gpui::Div {
        let how = self.state.share_how;
        let ticks = div().flex().flex_col();
        if choice.target.kind() == VideoKind::Camera {
            let change = |how: &mut How| how.mirror = !how.mirror;
            return ticks.child(self.share_tick(
                "share-mirror",
                Msg::ShareMirror,
                how.mirror,
                change,
                cx,
            ));
        }
        if choice.leaves_out() {
            let bridge = |how: &mut How| how.without_us = !how.without_us;
            let notices = |how: &mut How| how.without_notices = !how.without_notices;
            return ticks
                .child(self.share_tick(
                    "share-no-bridge",
                    Msg::ShareHideBridge,
                    how.without_us,
                    bridge,
                    cx,
                ))
                .child(self.share_tick(
                    "share-no-notices",
                    Msg::ShareHideNotices,
                    how.without_notices,
                    notices,
                    cx,
                ));
        }
        let all = choice.whole_screen();
        ticks.children(all.then(|| {
            let words = i18n::t(Msg::SystemShowsAll).to_string();
            limited(Msg::LimitSystem, words).text_color(theme::rgb(theme::WARN))
        }))
    }

    /// Everything about it in a few words, beside the button that starts it.
    pub(super) fn share_summary(&self, picker: &Picker) -> Option<Vec<String>> {
        let chosen = picker.chosen.as_ref()?;
        let mut there = self.state.capture_targets.choices.iter();
        let choice = there.find(|c| c.target == *chosen)?;
        let kind = choice.target.kind();
        let how = self.state.share_how;
        let plan = self.plan(kind, Some(choice), picker);
        let mut first = vec![choice.name.clone()];
        let from = plan.has.size;
        let size = |(w, h): (u32, u32)| format!("{w}×{h}");
        first.extend(from.map(|from| i18n::tf(Msg::SumFrom, &[("size", &size(from))])));
        let running = self.state.capture_status.running(kind);
        let same = |r: &&crate::media::Running| r.share.target == *chosen && !r.paused;
        let real = running.filter(same).and_then(|r| r.real);
        let second = match (real, plan.sends()) {
            (Some(real), _) => Some((Msg::SumReal, real.size, real.fps, real.kbps)),
            (None, Some(sends)) => Some((Msg::SumPlanned, sends, plan.now.fps, plan.line().0)),
            _ => None,
        };
        let second = second.map(|(msg, to, fps, kbps)| {
            let of = [
                ("size", &*size(to)),
                ("fps", &*fps.to_string()),
                ("rate", &*mbit(kbps)),
            ];
            i18n::tf(msg, &of)
        });
        let codec = i18n::t(match real.map_or(plan.codec(), |real| real.codec) {
            Codec::Vp8 => Msg::SumCodec,
            Codec::H264 => Msg::SumChip,
        })
        .to_string();
        let second: Vec<_> = second.into_iter().chain([codec]).collect();
        let mut third = vec![i18n::t(Msg::SumNoSound).to_string()];
        if choice.whole_screen() {
            let leaves = choice.leaves_out();
            let both = [
                ("Bridge", leaves && how.without_us),
                (i18n::t(Msg::WordNotices), leaves && how.without_notices),
            ];
            for (msg, hidden) in [(Msg::SumHidden, true), (Msg::SumSeen, false)] {
                let what = both.iter().filter(|(_, is)| *is == hidden);
                let what: Vec<_> = what.map(|(name, _)| *name).collect();
                if !what.is_empty() {
                    third.push(i18n::tf(msg, &[("what", &what.join(", "))]));
                }
            }
        }
        Some([first, second, third].map(|line| line.join(" · ")).into())
    }

    /// A number with a button on each side. It is stepped with the arrow keys, and typed after a press.
    pub(super) fn number(
        &self,
        which: Number,
        name: Msg,
        now: u32,
        (least, most): (u32, u32),
        step: i32,
        cx: &Context<Self>,
    ) -> gpui::Div {
        let (name, key) = (i18n::t(name), which.key());
        let typing = self
            .shell
            .picker
            .as_ref()
            .is_some_and(|p| p.typing == Some(which));
        let words = match which {
            Number::Kbps => mbit(now),
            _ => now.to_string(),
        };
        let small = if which == Number::Kbps { 100 } else { 1 };
        let button = |by: i32| {
            let (msg, sign, way) = match by > 0 {
                true => (Msg::PartMore, "+", "more"),
                false => (Msg::PartLess, "−", "less"),
            };
            let press = Press::new(
                format!("share-{way}-{key}"),
                i18n::tf(msg, &[("name", name)]),
            );
            let look = kit::button(sign, Look::Soft)
                .min_w(px(26.))
                .justify_center();
            self.press(look, press, cx, move |v, _, cx| {
                v.set_number(which, now.saturating_add_signed(by * step), cx)
            })
        };
        let middle = if typing {
            div()
                .flex_1()
                .min_w(px(48.))
                .px_1()
                .rounded(kit::corner(kit::SMALL))
                .bg(theme::rgb(theme::FIELD))
                .child(self.shell.number_field.clone())
                .into_any_element()
        } else {
            let press = Press::new(
                format!("share-number-{key}"),
                i18n::tf(Msg::TypeNumber, &[("name", name)]),
            );
            let press = press.typed().slides(
                [now as f32, least as f32, most as f32, small as f32],
                words.clone(),
                move |v, by, cx| v.set_number(which, now.saturating_add_signed(by * small), cx),
            );
            let look = div()
                .flex_1()
                .min_w(px(48.))
                .flex()
                .justify_center()
                .rounded(kit::corner(kit::SMALL))
                .bg(theme::rgb(theme::FIELD))
                .cursor_text()
                .child(words.clone());
            self.press(look, press, cx, move |v, w, cx| {
                v.type_number(which, &words, w, cx)
            })
            .into_any_element()
        };
        let row = div().flex().items_center().gap_1();
        div()
            .child(note(name.to_string()))
            .child(row.child(button(-1)).child(middle).child(button(1)))
    }

    fn type_number(
        &mut self,
        which: Number,
        words: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(picker) = &mut self.shell.picker {
            picker.typing = Some(which);
            let field = self.shell.number_field.clone();
            field.update(cx, |f, cx| f.set_text(words, cx));
            window.focus(&field.read(cx).focus_handle(cx));
        }
        cx.notify();
    }

    /// Takes what was typed, if it is a number. Whether something was being typed at all.
    pub(in crate::ui) fn typed_number(
        &mut self,
        take: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let picker = self.shell.picker.as_mut();
        let Some(which) = picker.and_then(|p| p.typing.take()) else {
            return false;
        };
        let text = self.shell.number_field.read(cx).text().to_string();
        if let Some(number) = which.read(&text).filter(|_| take) {
            self.set_number(which, number, cx);
        }
        window.focus(&self.shell.share_field.read(cx).focus_handle(cx));
        cx.notify();
        true
    }

    fn set_number(&mut self, which: Number, to: u32, cx: &mut Context<Self>) {
        let Some(picker) = &self.shell.picker else {
            return;
        };
        let kind = picker.kind();
        let now = self.state.share_how.size(kind);
        match which {
            Number::Part(at) => {
                let whole = self.chosen_size();
                let all = if at % 2 == 0 { whole.0 } else { whole.1 };
                let part = picker.part.map_or(0, |part| part[at]);
                let before = f64::from(part) * f64::from(all) / f64::from(PART);
                self.nudge_part(at, to.min(all) as i32 - before.round() as i32);
                cx.notify();
            }
            Number::High => {
                // The pictures have an even number of rows.
                let high = to.clamp(OWN_HIGH.0, OWN_HIGH.1) & !1;
                self.set_size(kind, Size { high, ..now }, cx);
            }
            Number::Kbps => {
                let most = self.most_kbps(kind).unwrap_or(USUAL_KBPS);
                let kbps = to.clamp(OWN_KBPS.0, OWN_KBPS.1.min(most).max(OWN_KBPS.0));
                self.set_size(
                    kind,
                    Size {
                        kbps: Some(kbps),
                        ..now
                    },
                    cx,
                );
            }
        }
    }
}

/// A number that can be typed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Number {
    /// Of a part: from the left, from the top, how wide, how high.
    Part(usize),
    High,
    Kbps,
}

impl Number {
    fn key(self) -> String {
        match self {
            Number::Part(at) => at.to_string(),
            Number::High => "high".into(),
            Number::Kbps => "kbps".into(),
        }
    }

    /// The rate is written in megabits, with a point or a comma.
    fn read(self, text: &str) -> Option<u32> {
        let text = text.trim();
        match self {
            Number::Kbps => {
                let mbit: f64 = text.replace(',', ".").parse().ok()?;
                (mbit.is_finite() && mbit > 0.).then_some((mbit * 1000.).min(1e9) as u32)
            }
            _ => text.parse().ok(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::{CaptureChoice, CaptureTarget};
    use gpui::Entity;

    #[test]
    fn numbers_are_read_as_they_are_written() {
        assert_eq!(Number::Kbps.read(" 2,5 "), Some(2500));
        assert_eq!(Number::Kbps.read("12.0"), Some(12_000));
        assert_eq!(Number::High.read("1200"), Some(1200));
        for wrong in ["", "x", "-3", "NaN", "inf"] {
            assert_eq!(Number::Kbps.read(wrong), None, "{wrong}");
            assert_eq!(Number::Part(0).read(wrong), None, "{wrong}");
        }
    }

    /// The share picker of a signed-in window, with `choice` among the sources and chosen if `chosen`.
    fn picker_with(
        cx: &mut gpui::TestAppContext,
        choice: CaptureChoice,
        chosen: bool,
    ) -> (Entity<ClientView>, &mut gpui::VisualTestContext) {
        let (view, cx, peer) = picker_and_peer(cx, choice, chosen);
        std::mem::forget(peer);
        (view, cx)
    }

    /// The same, with the other end of the line to the backend, to see what was sent.
    fn picker_and_peer(
        cx: &mut gpui::TestAppContext,
        choice: CaptureChoice,
        chosen: bool,
    ) -> (
        Entity<ClientView>,
        &mut gpui::VisualTestContext,
        crate::backend::BackendPeer,
    ) {
        cx.update(crate::ui::bind_keys);
        cx.executor().allow_parking();
        let (ui_link, peer) = crate::backend::link();
        let commands = ui_link.commands.clone();
        let (view, cx) = cx.add_window_view(move |window, cx| {
            let mut v = ClientView::new(commands, window, cx);
            let me = serde_json::json!({"_id": "u1", "username": "ben", "displayName": "Ben"});
            v.state.apply(crate::state::NetEvent::LoggedIn {
                user: serde_json::from_value(me).unwrap(),
            });
            v.state.conn = Some(crate::state::ConnState::Online);
            v.state.voice = Some(crate::state::VoiceUi {
                channel_id: "v1".into(),
                phase: crate::state::VoicePhase::Connected,
                sent_frames: 0,
                peers: 1,
                received_rtp: 0,
                lost_rtp: 0,
            });
            v
        });
        cx.simulate_resize(gpui::size(px(1500.), px(1100.)));
        view.update_in(cx, |v, window, cx| {
            let target = choice.target.clone();
            v.state.capture_targets.choices = vec![choice];
            v.open_share(window, cx);
            let picker = v.shell.picker.as_mut().unwrap();
            if chosen {
                picker.chosen = Some(target);
            }
            cx.notify();
        });
        cx.run_until_parked();
        (view, cx, peer)
    }

    /// Where this build has no video codec, pictures cannot be shared, and the picker is not offered at all: in a
    /// signed-in window, in a voice room, asking for it leaves no picker and no share overlay once it is drawn.
    fn share_is_not_offered(cx: &mut gpui::TestAppContext) {
        cx.update(crate::ui::bind_keys);
        cx.executor().allow_parking();
        let (ui_link, _peer) = crate::backend::link();
        let commands = ui_link.commands.clone();
        let (view, cx) = cx.add_window_view(move |window, cx| {
            let mut v = ClientView::new(commands, window, cx);
            let me = serde_json::json!({"_id": "u1", "username": "ben", "displayName": "Ben"});
            v.state.apply(crate::state::NetEvent::LoggedIn {
                user: serde_json::from_value(me).unwrap(),
            });
            v.state.conn = Some(crate::state::ConnState::Online);
            v
        });
        cx.simulate_resize(gpui::size(px(1500.), px(1100.)));
        view.update_in(cx, |v, window, cx| {
            v.state.capture_targets.choices = vec![screen_of_4k()];
            v.open_share(window, cx);
            cx.notify();
        });
        cx.run_until_parked();
        view.update_in(cx, |v, window, cx| {
            assert!(!v.may_show());
            // What every drawing does first.
            v.tidy_overlay(window, cx);
            assert!(v.shell.picker.is_none() && v.shell.overlay != Some(Overlay::Share));
        });
    }

    fn screen_of_4k() -> CaptureChoice {
        let mut screen =
            CaptureChoice::new(CaptureTarget::AnyCamera, "Display 1", Some((3840, 2160)));
        screen.fps = Some(60);
        screen
    }

    #[gpui::test]
    fn each_purpose_sets_its_size_and_the_nearest_possible_is_planned(
        cx: &mut gpui::TestAppContext,
    ) {
        let _turn = crate::sound_prefs::hold_processing();
        if !bridge_voice::video::VIDEO_CODEC_BUILT {
            return share_is_not_offered(cx);
        }
        // Nothing chosen yet, and outside a voice room: how screens will be shared is set before, with
        // no plan of a server to hold it back.
        let (view, cx) = picker_with(cx, screen_of_4k(), false);
        view.update(cx, |v, cx| {
            v.state.voice = None;
            cx.notify();
        });
        cx.run_until_parked();
        let wanted: [(&str, (u32, u32)); 10] = [
            ("saving", (480, 15)),
            ("performance", (720, 30)),
            ("balanced", (1080, 15)),
            ("text", (NATIVE, 15)),
            ("film", (1080, 30)),
            ("game", (1080, 60)),
            ("fast", (1080, 120)),
            ("four", (2160, 30)),
            ("eight", (4320, 30)),
            ("maximum", (NATIVE, 60)),
        ];
        let mut rates = vec![];
        for (key, (high, fps)) in wanted {
            // An exact purpose that this computer or the line cannot do is refused, with the reason, and
            // changes nothing; what the encoder measured on this computer decides that.
            let (before, refused) = view.read_with(cx, |v, _| {
                let picker = v.shell.picker.as_ref().unwrap();
                let plan = v.plan(VideoKind::Screen, None, picker);
                let size = Size::new(high, fps);
                let exact = PURPOSES.iter().find(|p| p.key == key).unwrap().exact;
                (
                    v.state.share_how.size(VideoKind::Screen),
                    exact && plan.why_not(size).is_some(),
                )
            });
            view.update_in(cx, |v, window, cx| {
                let pressed = v.press_named(&format!("share-for-{key}"), window, cx);
                assert!(pressed, "{key} is not on screen");
            });
            cx.run_until_parked();
            view.read_with(cx, |v, _| {
                let liked = v.state.share_how.size(VideoKind::Screen);
                if refused {
                    assert_eq!(liked, before, "{key} is refused and changes nothing");
                    return;
                }
                assert_eq!(
                    (liked.high, liked.fps),
                    (high, fps),
                    "{key} asks for its own size"
                );
                // For a source of 3840×2160 at 60 a second, what it has not cannot be sent.
                let speed = Speeds::known(v.state.capture_status.codec);
                let plan = Plan::new(liked, screen_of_4k().has(), speed, None);
                let (w, h) = plan.sends().expect("something is sent");
                assert!(
                    w <= 3840 && h <= 2160,
                    "{key} sends no more than the source: {w}×{h}"
                );
                assert!(plan.now.fps <= 60, "{key}: {} a second", plan.now.fps);
                let (kbps, _) = plan.line();
                assert!(kbps > 0, "{key} plans a rate");
                rates.push((key, kbps));
            });
        }
        // Saving uses the least of the line, the most of the source the most.
        let rate = |key: &str| rates.iter().find(|(k, _)| *k == key).unwrap().1;
        assert!(
            rate("saving") < rate("balanced") && rate("balanced") <= rate("maximum"),
            "{rates:?}"
        );
    }

    #[gpui::test]
    fn the_summary_names_source_plan_codec_and_sound_and_calls_a_plan_a_plan(
        cx: &mut gpui::TestAppContext,
    ) {
        let _turn = crate::sound_prefs::hold_processing();
        if !bridge_voice::video::VIDEO_CODEC_BUILT {
            return share_is_not_offered(cx);
        }
        let mut camera = CaptureChoice::new(CaptureTarget::AnyCamera, "Camera", Some((1280, 720)));
        camera.fps = Some(30);
        let (view, cx) = picker_with(cx, camera, true);
        view.read_with(cx, |v, _| {
            let picker = v.shell.picker.as_ref().unwrap();
            let lines = v
                .share_summary(picker)
                .expect("a summary beside the button");
            assert_eq!(lines.len(), 3, "{lines:?}");
            assert!(lines[0].starts_with("Camera"), "{lines:?}");
            let from = i18n::tf(Msg::SumFrom, &[("size", "1280×720")]);
            assert!(lines[0].contains(&from), "{lines:?}");
            let choice = &v.state.capture_targets.choices[0];
            let plan = v.plan(VideoKind::Camera, Some(choice), picker);
            let (w, h) = plan.sends().unwrap();
            let fps = plan.now.fps.to_string();
            let size = format!("{w}×{h}");
            let rate = mbit(plan.line().0);
            let of = [("size", &*size), ("fps", &*fps), ("rate", &*rate)];
            // Nothing is sent yet, so it is what is planned, never what was measured.
            assert!(
                lines[1].starts_with(&i18n::tf(Msg::SumPlanned, &of)),
                "{lines:?}"
            );
            assert!(
                !lines[1].starts_with(&i18n::tf(Msg::SumReal, &of)),
                "{lines:?}"
            );
            let codec = i18n::t(match plan.codec() {
                Codec::Vp8 => Msg::SumCodec,
                Codec::H264 => Msg::SumChip,
            });
            assert!(lines[1].ends_with(codec), "{lines:?}");
            assert!(lines[2].starts_with(i18n::t(Msg::SumNoSound)), "{lines:?}");
        });
        // Once it is sent and measured, what was measured takes the place of the plan.
        view.update(cx, |v, cx| {
            let share = crate::media::Share {
                target: CaptureTarget::AnyCamera,
                name: "Camera".into(),
                how: v.state.share_how,
                part: None,
                most_kbps: None,
            };
            let real = crate::media::Real {
                size: (960, 540),
                fps: 24,
                kbps: 1_234,
                codec: Codec::Vp8,
                round_trip: None,
            };
            v.state.capture_status.camera = true;
            let running = crate::media::Running {
                share,
                paused: false,
                real: Some(real),
            };
            v.state.capture_status.running = vec![running];
            cx.notify();
        });
        cx.run_until_parked();
        view.read_with(cx, |v, _| {
            let lines = v.share_summary(v.shell.picker.as_ref().unwrap()).unwrap();
            let rate = mbit(1_234);
            let of = [("size", "960×540"), ("fps", "24"), ("rate", &*rate)];
            assert!(
                lines[1].starts_with(&i18n::tf(Msg::SumReal, &of)),
                "{lines:?}"
            );
            assert!(lines[1].ends_with(i18n::t(Msg::SumCodec)), "{lines:?}");
        });
    }

    #[gpui::test]
    fn the_search_keeps_the_sources_whose_name_or_program_answers_it(
        cx: &mut gpui::TestAppContext,
    ) {
        let _turn = crate::sound_prefs::hold_processing();
        if !bridge_voice::video::VIDEO_CODEC_BUILT {
            return share_is_not_offered(cx);
        }
        let camera = |name: &str, program: Option<&str>| {
            let mut c = CaptureChoice::new(CaptureTarget::AnyCamera, name, Some((1280, 720)));
            c.program = program.map(|p| (p.to_string(), 7));
            c
        };
        let (view, cx, _peer) = picker_and_peer(cx, camera("Ön kamera", None), false);
        view.update_in(cx, |v, _, cx| {
            v.state.capture_targets.choices = vec![
                camera("Ön kamera", None),
                camera("Arka kamera", None),
                camera("Sanal", Some("İzleyici")),
            ];
            v.shell.picker.as_mut().unwrap().tab = crate::media::Tab::Cameras;
            cx.notify();
        });
        let shown = |view: &Entity<ClientView>, cx: &mut gpui::VisualTestContext, words: &str| {
            view.update_in(cx, |v, _, cx| {
                v.shell
                    .share_field
                    .update(cx, |f, cx| f.set_text(words, cx));
            });
            cx.run_until_parked();
            view.read_with(cx, |v, cx| {
                v.share_choices(cx)
                    .into_iter()
                    .map(|c| c.name)
                    .collect::<Vec<_>>()
            })
        };
        assert_eq!(
            shown(&view, cx, "").len(),
            3,
            "nothing searched, all of the tab"
        );
        assert_eq!(shown(&view, cx, "arka"), ["Arka kamera"]);
        assert_eq!(
            shown(&view, cx, "izleyici"),
            ["Sanal"],
            "by its program too"
        );
        assert!(shown(&view, cx, "yok böyle").is_empty());
        // The search stays in the window, wide or narrow, where the kinds of sources fold into a menu.
        for wide in [1500., 800., 640., 520., 420., 360.] {
            cx.simulate_resize(gpui::size(px(wide), px(700.)));
            cx.run_until_parked();
            let field = view.read_with(cx, |v, cx| {
                v.shell.share_field.read(cx).layout().map(|l| l.bounds)
            });
            let field = field.unwrap_or_else(|| panic!("no search at {wide}"));
            // The search keeps its own least width (120 with its sign), and so room for a few words.
            assert!(field.size.width >= px(90.), "{wide}: {:?}", field.size);
            assert!(field.right() <= px(wide), "{wide}: {:?}", field);
        }
    }

    #[gpui::test]
    fn nothing_is_sent_before_share_is_pressed_and_its_buttons_stay_in_reach(
        cx: &mut gpui::TestAppContext,
    ) {
        let _turn = crate::sound_prefs::hold_processing();
        if !bridge_voice::video::VIDEO_CODEC_BUILT {
            return share_is_not_offered(cx);
        }
        let mut camera = CaptureChoice::new(CaptureTarget::AnyCamera, "Camera", Some((1280, 720)));
        camera.fps = Some(30);
        let (view, cx, mut peer) = picker_and_peer(cx, camera, true);
        let there = |view: &Entity<ClientView>, cx: &mut gpui::VisualTestContext, key: &str| {
            cx.run_until_parked();
            view.read_with(cx, |v, _| v.press_bounds(key).is_some())
        };
        let press = |view: &Entity<ClientView>, cx: &mut gpui::VisualTestContext, key: &str| {
            view.update_in(cx, |v, window, cx| {
                assert!(v.press_named(key, window, cx), "{key}")
            });
            cx.run_until_parked();
        };
        let started = |peer: &mut crate::backend::BackendPeer| {
            let mut n = 0;
            while let Ok(command) = peer.commands.try_recv() {
                if let Command::Capture {
                    action: crate::media::CaptureAction::Start(_),
                    ..
                } = command
                {
                    n += 1;
                }
            }
            n
        };
        // Choosing, changing and the simple and the advanced settings send nothing.
        press(&view, cx, "share-for-performance");
        assert!(there(&view, cx, "share-advanced"));
        press(&view, cx, "share-advanced");
        view.read_with(cx, |v, _| assert!(v.state.share_how.advanced));
        // In the advanced settings the groups fold, one by one.
        assert!(there(&view, cx, "share-fold-0"));
        press(&view, cx, "share-fold-0");
        press(&view, cx, "share-fold-0");
        assert_eq!(
            started(&mut peer),
            0,
            "nothing of the picture left before Share"
        );
        // Share and Cancel stay in reach, in a narrow window too.
        for wide in [1500., 800.] {
            cx.simulate_resize(gpui::size(px(wide), px(700.)));
            assert!(
                there(&view, cx, "share-start") && there(&view, cx, "share-cancel"),
                "{wide}"
            );
        }
        press(&view, cx, "share-start");
        assert_eq!(started(&mut peer), 1, "Share starts it, once");
        view.read_with(cx, |v, _| {
            assert!(v.shell.picker.is_none(), "the picker closes")
        });
    }

    #[gpui::test]
    fn where_nothing_is_chosen_a_note_says_to_choose_and_share_waits(
        cx: &mut gpui::TestAppContext,
    ) {
        let _turn = crate::sound_prefs::hold_processing();
        if !bridge_voice::video::VIDEO_CODEC_BUILT {
            return share_is_not_offered(cx);
        }
        let (view, cx, mut peer) = picker_and_peer(cx, screen_of_4k(), false);
        view.read_with(cx, |v, _| {
            assert!(v.shell.picker.as_ref().unwrap().chosen.is_none())
        });
        view.update_in(cx, |v, window, cx| {
            v.press_named("share-start", window, cx);
        });
        cx.run_until_parked();
        let mut sent = 0;
        while let Ok(command) = peer.commands.try_recv() {
            sent += usize::from(matches!(command, Command::Capture { .. }));
        }
        assert_eq!(sent, 0, "nothing starts without a choice");
        view.read_with(cx, |v, _| {
            assert!(v.shell.picker.is_some(), "the picker stays open")
        });
    }

    #[gpui::test]
    fn a_running_share_is_paused_resumed_and_stopped_and_camera_and_screen_each_have_a_line(
        cx: &mut gpui::TestAppContext,
    ) {
        let _turn = crate::sound_prefs::hold_processing();
        let (view, cx, mut peer) = picker_and_peer(cx, screen_of_4k(), false);
        let running = |target: CaptureTarget, name: &str, paused: bool| crate::media::Running {
            share: crate::media::Share {
                target,
                name: name.into(),
                how: crate::media::How::default(),
                part: None,
                most_kbps: None,
            },
            paused,
            real: None,
        };
        let sent = |peer: &mut crate::backend::BackendPeer| {
            let mut out = vec![];
            while let Ok(command) = peer.commands.try_recv() {
                if let Command::Capture { action, .. } = command {
                    out.push(action);
                }
            }
            out
        };
        // One line for each that is shared.
        view.update(cx, |v, cx| {
            v.state.capture_status.camera = true;
            v.state.capture_status.running =
                vec![running(CaptureTarget::AnyCamera, "Camera", false)];
            assert_eq!(v.share_strip(cx).len(), 1);
            let screen = running(CaptureTarget::AnyCamera, "Display 1", false);
            v.state.capture_status.running.push(screen);
            assert_eq!(v.share_strip(cx).len(), 2);
            v.state.capture_status.running.pop();
        });
        sent(&mut peer);
        view.update(cx, |v, _| {
            let kind = VideoKind::Camera;
            // Paused once; pausing what rests already sends nothing.
            let paused = v.state.pause_capture(kind);
            assert!(matches!(&paused[..], [Command::Capture { action: crate::media::CaptureAction::Pause(k), .. }] if *k == kind));
            v.state.capture_status.running[0].paused = true;
            assert!(v.state.pause_capture(kind).is_empty());
            // Going on starts the same share again.
            let resumed = v.state.resume_capture(kind);
            let [Command::Capture { action: crate::media::CaptureAction::Start(share), .. }] = &resumed[..] else {
                panic!("{resumed:?}");
            };
            assert_eq!(share.name, "Camera");
            // Stopping ends it.
            let stopped = v.state.stop_capture(kind);
            assert!(matches!(&stopped[..], [Command::Capture { action: crate::media::CaptureAction::Stop(k), .. }] if *k == kind));
            // Outside a voice room nothing is sent.
            v.state.voice = None;
            assert!(v.state.stop_capture(kind).is_empty() && v.state.pause_capture(kind).is_empty());
        });
    }

    /// The automatic choice can be left: size, rate and bit rate are set by hand and kept, and the
    /// automatic bit rate comes back with one press (D14-02-07).
    #[gpui::test]
    fn size_rate_and_bit_rate_are_set_by_hand_and_the_automatic_rate_comes_back(
        cx: &mut gpui::TestAppContext,
    ) {
        let _turn = crate::sound_prefs::hold_processing();
        if !bridge_voice::video::VIDEO_CODEC_BUILT {
            return share_is_not_offered(cx);
        }
        let mut camera = CaptureChoice::new(CaptureTarget::AnyCamera, "Camera", Some((1280, 720)));
        camera.fps = Some(30);
        let (view, cx) = picker_with(cx, camera, true);
        let press = |view: &Entity<ClientView>, cx: &mut gpui::VisualTestContext, key: &str| {
            cx.run_until_parked();
            view.update_in(cx, |v, window, cx| {
                assert!(v.press_named(key, window, cx), "{key}")
            });
            cx.run_until_parked();
        };
        let size = |view: &Entity<ClientView>, cx: &mut gpui::VisualTestContext| {
            view.read_with(cx, |v, _| v.state.share_how.size(VideoKind::Camera))
        };
        press(&view, cx, "share-advanced");
        press(&view, cx, "share-rate-24");
        assert_eq!(size(&view, cx).fps, 24);
        // What this computer's encoder can do decides the nearest possible: the rate stays unless it cannot.
        let planned = |view: &Entity<ClientView>, cx: &mut gpui::VisualTestContext, want: Size| {
            view.read_with(cx, |v, _| {
                let picker = v.shell.picker.as_ref().unwrap();
                let choice = v.state.capture_targets.choices.first();
                v.plan(VideoKind::Camera, choice, picker).possible(want)
            })
        };
        let wanted = Size {
            high: 480,
            ..size(&view, cx)
        };
        let expected = planned(&view, cx, wanted);
        press(&view, cx, "share-high-480");
        let now = size(&view, cx);
        assert_eq!(
            (now.high, now.fps),
            (expected.high, expected.fps),
            "the rate stays when the size changes, as far as the computer can"
        );
        assert_eq!(now.high, 480);
        assert_eq!(now.kbps, None, "the bit rate is still chosen by itself");
        press(&view, cx, "share-more-kbps");
        let by_hand = size(&view, cx).kbps.expect("a bit rate of its own");
        assert!(by_hand >= OWN_KBPS.0, "{by_hand}");
        press(&view, cx, "share-more-kbps");
        assert!(size(&view, cx).kbps.unwrap() > by_hand);
        press(&view, cx, "share-rate-auto");
        let now = size(&view, cx);
        assert_eq!((now.high, now.fps, now.kbps), (480, expected.fps, None));
        // A size of its own, between the usual ones.
        press(&view, cx, "share-more-high");
        let own = size(&view, cx).high;
        assert!(own > 480 && own < 720 && !HEIGHTS.contains(&own), "{own}");
        assert_eq!(own % 2, 0, "the pictures have an even number of rows");
    }

    #[test]
    fn every_purpose_has_a_name_of_its_own_and_can_be_chosen_by_hand_too() {
        for all in [&PURPOSES[..], &FACES[..]] {
            for (at, one) in all.iter().enumerate() {
                assert!(
                    all[at + 1..]
                        .iter()
                        .all(|p| p.key != one.key && p.size != one.size)
                );
                let high = one.size.high;
                assert!(
                    [NATIVE, 540].contains(&high) || HEIGHTS.contains(&high),
                    "{}",
                    one.key
                );
                assert!(RATES.contains(&one.size.fps), "{}", one.key);
            }
        }
    }
}
