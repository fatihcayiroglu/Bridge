//! What Bridge itself takes of this computer, measured while the control center is open and not
//! otherwise. Nothing of it is kept or sent. What the system does not tell is said to be unknown.

use std::collections::VecDeque;
use std::time::Duration;

use bridge_shell::heat::{self, Heat};
use bridge_shell::{battery, graphics, load};
use gpui::{FramePulse, GpuSpecs};

use super::*;
use crate::icons::Icon;
use crate::social::view::{line, part};
use crate::state::{MediaFlow, MediaLook, VoicePhase};
use bridge_voice::video::VideoKind;

const PAUSE: Duration = Duration::from_secs(2);
/// The battery is asked every ten seconds.
const BATTERY_EVERY: u32 = 5;
/// Two minutes.
const KEPT: usize = 60;
/// One processor takes some time of every hundred: below this, a graph would be all noise.
const LEAST_PROCESSOR: f32 = 5.;
/// A picture for a screen of 60 has to be ready in this time.
const LEAST_FRAME: f32 = 16.7;

#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Look {
    processor: f32,
    /// In megabytes.
    memory: f32,
    frames: FramePulse,
    /// How long the server took to answer, in milliseconds.
    reach: Option<f32>,
    /// How busy the graphics card was for Bridge since the look before, in percent (D29-06-03).
    card: Option<f32>,
}

impl Look {
    /// How long a picture took to make, in milliseconds.
    fn frame(&self) -> Option<f32> {
        let drawn = self.frames.drawn;
        (drawn > 0).then(|| self.frames.worked.as_secs_f32() * 1000. / drawn as f32)
    }
}

/// What the system says beside that; asked in the background, for it reads files.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Machine {
    load: Option<load::Load>,
    card: Option<u64>,
    /// How long the busiest engine of the card worked for Bridge so far, in nanoseconds.
    card_time: Option<u64>,
    charge: Option<u8>,
    draining: bool,
    heat: Option<Heat>,
}

#[derive(Debug, Default)]
pub(crate) struct Vitals {
    looks: VecDeque<Look>,
    machine: Machine,
    /// What was measured of the voice channel, before and now.
    media: (Option<MediaLook>, Option<MediaLook>),
    screen: Option<GpuSpecs>,
    watching: bool,
    /// The card's time at the look before, and when it was read.
    card_before: Option<(u64, std::time::Instant)>,
}

/// Of a time the card worked between two readings, the part of the time between them; nothing when one is missing or
/// the counter went back, as it does when the program draws on another card.
fn busy_between(
    before: Option<(u64, std::time::Instant)>,
    now: Option<(u64, std::time::Instant)>,
) -> Option<f32> {
    let ((was, then), (is, at)) = (before?, now?);
    let worked = is.checked_sub(was)?;
    let passed = at.checked_duration_since(then)?.as_nanos();
    (passed > 0).then(|| (worked as f64 * 100. / passed as f64).min(100.) as f32)
}

impl Vitals {
    fn add(&mut self, look: Look, machine: Machine) {
        if self.looks.len() == KEPT {
            self.looks.pop_front();
        }
        self.looks.push_back(look);
        self.machine = machine;
    }
}

/// The last of `values` with the way there: the newest on the right, the highest as high as fits.
fn graph(key: &'static str, values: Vec<Option<f32>>, least: f32) -> gpui::Stateful<gpui::Div> {
    const HIGH: f32 = 28.;
    let top = values.iter().flatten().copied().fold(least, f32::max);
    let missing = KEPT.saturating_sub(values.len());
    let bars = std::iter::repeat_n(None, missing).chain(values);
    let bar = move |value: Option<f32>| {
        let height = value.map_or(0., |v| (v.max(0.) / top * HIGH).max(1.));
        div()
            .w(px(2.))
            .h(px(height))
            .bg(theme::rgb(theme::SIGN))
            .into_any_element()
    };
    div()
        .id(key)
        .flex_none()
        .h(px(HIGH))
        .flex()
        .items_end()
        .gap(px(1.))
        .children(bars.map(bar))
}

fn named(name: Msg, words: &str) -> gpui::Div {
    line(format!("{}: {words}", i18n::t(name)), theme::TEXT)
}

/// What is told of a sound or a picture. What needs two measurements is left out before the second.
fn flow_words(now: &MediaFlow, before: Option<(&MediaFlow, Duration)>, own: bool) -> String {
    let mut words = vec![];
    let (flow, picture) = (&now.flow, now.picture.is_some());
    if picture && flow.size != (0, 0) {
        words.push(format!("{}×{}", flow.size.0, flow.size.1));
    }
    let put = |msg, name, value: String| i18n::tf(msg, &[(name, value.as_str())]);
    if let Some((before, took)) = before {
        let past = &before.flow;
        let took = took.as_secs_f64().max(0.001);
        let frames = flow.frames.saturating_sub(past.frames);
        if picture {
            words.push(format!("{:.0} fps", frames as f64 / took));
        }
        let bits = flow.bytes.saturating_sub(past.bytes) as f64 * 8. / took / 1000.;
        words.push(match bits >= 1000. {
            true => format!("{} Mbit/s", i18n::number(bits / 1000., 1)),
            false => format!("{bits:.0} kbit/s"),
        });
        if picture && frames > 0 {
            let work = flow.work.saturating_sub(past.work).as_secs_f64() * 1000. / frames as f64;
            let msg = if own {
                Msg::MediaEncode
            } else {
                Msg::MediaDecode
            };
            words.push(put(msg, "ms", i18n::number(work, 1)));
        }
        if !own {
            let lost = now.lost.saturating_sub(before.lost);
            let sent = now.packets.saturating_sub(before.packets) + lost;
            if sent > 0 {
                let percent = lost as f64 * 100. / sent as f64;
                words.push(put(Msg::MediaLost, "percent", i18n::percent(percent, 1)));
            }
        }
    }
    if !own {
        let jitter = flow.jitter.as_secs_f64() * 1000.;
        words.push(put(Msg::MediaJitter, "ms", i18n::number(jitter, 1)));
    }
    if let Some(codec) = flow.codec.filter(|_| picture) {
        let by = match codec.on_chip() {
            true => Msg::MediaByChip,
            false => Msg::MediaBySoftware,
        };
        words.push(format!("{} {}", codec.name(), i18n::t(by)));
    }
    if flow.skipped > 0 {
        words.push(put(Msg::MediaSkipped, "n", flow.skipped.to_string()));
    }
    words.join(" · ")
}

/// One figure with the way there.
struct Gauge {
    key: &'static str,
    name: Msg,
    /// `None`: the system does not tell.
    value: Option<String>,
    more: String,
    past: Vec<Option<f32>>,
    least: f32,
}

impl Gauge {
    fn words(&self) -> String {
        let value = self.value.clone();
        value.unwrap_or_else(|| i18n::t(Msg::VitalUnknown).to_string())
    }

    fn line(self) -> gpui::Div {
        let words = match self.more.is_empty() {
            true => self.words(),
            false => format!("{} · {}", self.words(), self.more),
        };
        div()
            .flex()
            .flex_wrap()
            .items_end()
            .justify_between()
            .gap_2()
            .child(
                div()
                    .min_w_0()
                    .child(kit::overline(i18n::t(self.name)))
                    .child(line(words, theme::TEXT)),
            )
            .child(graph(self.key, self.past, self.least))
    }

    fn tile(self) -> gpui::Div {
        // A figure is large, a sentence is not.
        let figure = |words: &str| words.starts_with(|c: char| c.is_ascii_digit());
        let words = self.words();
        let known = self.value.as_deref().is_some_and(figure);
        kit::card()
            .flex_1()
            .min_w(px(240.))
            .child(kit::overline(i18n::t(self.name)))
            .child(match known {
                true => div()
                    .text_size(kit::text(kit::HEADLINE))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(theme::rgb(theme::STRONG))
                    .child(words),
                false => line(words, theme::MUTED),
            })
            .child(graph(self.key, self.past, self.least))
    }
}

impl ClientView {
    /// Measure for as long as the control center is open.
    pub(super) fn watch_vitals(&mut self, cx: &mut Context<Self>) {
        if std::mem::replace(&mut self.vitals.watching, true) {
            return;
        }
        self.vitals.looks.clear();
        self.vitals.media = (None, None);
        self.vitals.card_before = None;
        gpui::take_frame_pulse();
        cx.spawn(async move |this, cx| {
            let mut meter = load::Meter::default();
            // The first reading has nothing about the processor yet.
            meter.read();
            // On a Mac another program has to be asked; the battery changes slowly.
            let (mut power, mut turn) = ((None, false), 0u32);
            loop {
                let open = this.update(cx, |v, cx| {
                    let open = v.state.is_panel_open(Panel::Center);
                    v.vitals.watching = open;
                    if open {
                        v.state.reach = None;
                        v.state.media_look = None;
                        v.dispatch(vec![Command::Reach], cx);
                    }
                    open
                });
                if !open.unwrap_or(false) {
                    return;
                }
                cx.background_executor().timer(PAUSE).await;
                let ask = turn.is_multiple_of(BATTERY_EVERY);
                turn += 1;
                let read = cx.background_executor().spawn(async move {
                    if ask {
                        power = (battery::charge(), battery::on_battery().unwrap_or(false));
                    }
                    let machine = Machine {
                        load: meter.read(),
                        card: graphics::own_memory(),
                        card_time: graphics::own_engine_time(),
                        charge: power.0,
                        draining: power.1,
                        heat: heat::heat(),
                    };
                    (machine, meter, power)
                });
                let machine;
                (machine, meter, power) = read.await;
                let _ = this.update(cx, |v, cx| v.take_vitals(machine, cx));
            }
        })
        .detach();
    }

    fn take_vitals(&mut self, mut machine: Machine, cx: &mut Context<Self>) {
        // Not while a click is handled: the window is taken then.
        if self.vitals.screen.is_none() {
            self.vitals.screen = cx.windows().into_iter().find_map(|window| {
                let specs = window.update(cx, |_, window, _| window.gpu_specs());
                specs.ok().flatten()
            });
        }
        // Windows and its kind tell it to whoever draws, not in a file.
        machine.card = machine.card.or_else(|| {
            cx.windows().into_iter().find_map(|window| {
                let held = window.update(cx, |_, window, _| window.graphics_memory());
                held.ok().flatten()
            })
        });
        let load = machine.load.unwrap_or_default();
        let card_now = machine.card_time.map(|ns| (ns, std::time::Instant::now()));
        let look = Look {
            processor: load.own_processor,
            memory: load.own_memory as f32 / (1 << 20) as f32,
            frames: gpui::take_frame_pulse(),
            reach: self.state.reach.map(|reach| reach.as_secs_f32() * 1000.),
            card: busy_between(self.vitals.card_before, card_now),
        };
        self.vitals.card_before = card_now;
        self.vitals.media.0 = self.vitals.media.1.take();
        self.vitals.media.1 = self.state.media_look.take();
        self.vitals.add(look, machine);
        cx.notify();
    }

    /// What is measured, newest last. Nothing before the first measurement.
    fn gauges(&self) -> Vec<Gauge> {
        let vitals = &self.vitals;
        let Some(now) = vitals.looks.back() else {
            return vec![];
        };
        let all = |value: fn(&Look) -> Option<f32>| vitals.looks.iter().map(value).collect();
        let one = |value: f32| i18n::number(value, 1);
        let known = vitals.machine.load.is_some();
        let frames = match (now.frame(), now.frames.rate()) {
            (None, _) => (i18n::t(Msg::VitalStill).to_string(), String::new()),
            (Some(each), rate) => {
                let longest = one(now.frames.longest.as_secs_f32() * 1000.);
                let words = [("each", one(each)), ("longest", longest)];
                let words = words.each_ref().map(|(name, word)| (*name, word.as_str()));
                let each = i18n::tf(Msg::VitalFrames, &words);
                match rate {
                    Some(rate) => (format!("{rate:.0} fps"), each),
                    None => (each, String::new()),
                }
            }
        };
        vec![
            Gauge {
                key: "processor",
                name: Msg::VitalProcessor,
                value: known.then(|| i18n::percent(now.processor, 1)),
                more: String::new(),
                past: all(|l| Some(l.processor)),
                least: LEAST_PROCESSOR,
            },
            Gauge {
                key: "memory",
                name: Msg::VitalMemory,
                value: known.then(|| format!("{:.0} MB", now.memory)),
                more: String::new(),
                past: all(|l| Some(l.memory)),
                least: 1.,
            },
            Gauge {
                key: "frames",
                name: Msg::VitalPictures,
                value: Some(frames.0),
                more: frames.1,
                past: all(Look::frame),
                least: LEAST_FRAME,
            },
            Gauge {
                key: "card",
                name: Msg::VitalCardBusy,
                value: now.card.map(|busy| i18n::percent(busy, 1)),
                more: String::new(),
                past: all(|l| l.card),
                least: LEAST_PROCESSOR,
            },
            Gauge {
                key: "reach",
                name: Msg::VitalServer,
                value: now.reach.map(|ms| format!("{ms:.0} ms")),
                more: String::new(),
                past: all(|l| l.reach),
                least: 50.,
            },
        ]
    }

    /// The four figures at a glance.
    pub(super) fn gauge_tiles(&self) -> gpui::Div {
        div()
            .flex()
            .flex_wrap()
            .gap_2()
            .children(self.gauges().into_iter().map(Gauge::tile))
    }

    /// What Bridge itself takes now.
    pub(super) fn vitals_part(&self) -> Option<gpui::Div> {
        let gauges = self.gauges();
        if gauges.is_empty() {
            return None;
        }
        let own = gauges.into_iter().filter(|g| g.key != "reach");
        Some(
            part(Icon::Screen, theme::SIGN, Msg::CenterNow)
                .children(own.map(Gauge::line))
                .children(self.card_facts())
                .child(kit::overline(i18n::t(Msg::VitalParts)))
                .children(self.running_parts())
                .child(line(i18n::t(Msg::VitalPrivate), theme::MUTED)),
        )
    }

    /// How the way to the server and to the people in a room is.
    pub(super) fn connection_part(&self) -> gpui::Div {
        let reach = self.gauges().into_iter().filter(|g| g.key == "reach");
        let mut card = part(Icon::Globe, theme::SIGN, Msg::CenterConnection)
            .child(line(self.connection_words(), theme::TEXT))
            .children(reach.map(Gauge::line));
        let waiting = self.state.waiting_to_send();
        if waiting > 0 {
            let n = waiting.to_string();
            card = card.child(line(i18n::tf(Msg::VitalWaiting, &[("n", &n)]), theme::TEXT));
        }
        card = card.child(kit::overline(i18n::t(Msg::VitalPartVoice)));
        let Some(voice) = &self.state.voice else {
            return card.child(line(i18n::t(Msg::VitalOff), theme::MUTED));
        };
        card = card.child(line(
            a11y::voice_phase(i18n::locale(), &self.state, voice),
            theme::TEXT,
        ));
        if voice.phase == VoicePhase::Connected {
            let sent = voice.received_rtp + voice.lost_rtp;
            // Without a packet nothing can be lost, and nothing is known.
            let words = match sent {
                0 => "—".to_string(),
                _ => {
                    let lost = voice.lost_rtp as f64 * 100. / sent as f64;
                    format!("{lost:.1} % ({}/{sent})", voice.lost_rtp)
                }
            };
            card = card.child(named(Msg::VitalLost, &words));
            card = card.children(self.media_lines());
        }
        card
    }

    /// Every sound and picture of the channel, over the last two seconds.
    fn media_lines(&self) -> Vec<gpui::Div> {
        let (before, now) = &self.vitals.media;
        let Some(now) = now else {
            return vec![];
        };
        let way = now
            .round_trip
            .map(|way| format!("{} ms", i18n::number(way.as_secs_f64() * 1000., 1)));
        let way = way.unwrap_or_else(|| i18n::t(Msg::VitalUnknown).into());
        let mut lines = vec![
            named(Msg::MediaWay, &way),
            div().child(kit::overline(i18n::t(Msg::MediaTitle))),
        ];
        let tiles = self.watching.tiles.as_ref();
        lines.extend(now.flows.iter().map(|flow| {
            let own = flow.name.is_empty();
            let kind = i18n::t(match flow.picture {
                None => Msg::MediaSound,
                Some(VideoKind::Screen) => Msg::MediaScreen,
                Some(VideoKind::Camera) => Msg::MediaCamera,
            });
            let who = if own {
                i18n::t(Msg::MediaOwn)
            } else {
                &flow.name
            };
            let rests = tiles.is_some_and(|tiles| tiles.rests(&flow.producer));
            let words = match rests {
                true => i18n::t(Msg::MediaRests).to_string(),
                false => {
                    let took = before.as_ref().map(|before| now.at - before.at);
                    let past = before.iter().flat_map(|b| &b.flows);
                    let past = past.into_iter().find(|f| f.producer == flow.producer);
                    flow_words(flow, past.zip(took), own)
                }
            };
            line(format!("{who} · {kind}: {words}"), theme::TEXT)
        }));
        lines.push(line(i18n::t(Msg::MediaCodec), theme::MUTED));
        lines
    }

    fn connection_words(&self) -> &'static str {
        i18n::t(match self.state.conn {
            Some(ConnState::Online) => Msg::ConnOnline,
            Some(ConnState::Reconnecting) => Msg::ConnReconnecting,
            Some(ConnState::Offline) => Msg::ConnOffline,
            _ => Msg::ConnConnecting,
        })
    }

    fn card_facts(&self) -> Vec<gpui::Div> {
        let mut facts = vec![];
        let screen = self.vitals.screen.as_ref();
        let drawn_by = match screen {
            None => i18n::t(Msg::VitalUnknown).to_string(),
            Some(card) if card.is_software_emulated => i18n::t(Msg::VitalNoCard).into(),
            Some(card) => card.device_name.clone(),
        };
        facts.push(named(Msg::VitalCard, &drawn_by));
        // What a processor draws lies in the memory above.
        if screen.is_none_or(|card| !card.is_software_emulated) {
            let held = format_card_memory(self.vitals.machine.card);
            facts.push(named(Msg::VitalCardMemory, &held));
        }
        facts
    }

    /// Battery and warmth. Nothing before the system was asked.
    pub(super) fn power_facts(&self) -> Vec<gpui::Div> {
        let machine = &self.vitals.machine;
        if self.vitals.looks.is_empty() {
            return vec![];
        }
        let battery = match machine.charge {
            None => i18n::t(Msg::VitalUnknown).to_string(),
            Some(charge) => {
                let how = match machine.draining {
                    true => Msg::VitalDrains,
                    false => Msg::VitalPlugged,
                };
                format!("{charge} % · {}", i18n::t(how))
            }
        };
        let heat = i18n::t(match machine.heat {
            None => Msg::VitalUnknown,
            Some(Heat::Usual) => Msg::HeatUsual,
            Some(Heat::Fair) => Msg::HeatFair,
            Some(Heat::Serious) => Msg::HeatSerious,
            Some(Heat::Critical) => Msg::HeatCritical,
        });
        vec![
            named(Msg::VitalBattery, &battery),
            named(Msg::VitalHeat, heat),
        ]
    }

    pub(super) fn too_warm(&self) -> bool {
        matches!(
            self.vitals.machine.heat,
            Some(Heat::Serious | Heat::Critical)
        )
    }

    /// The parts of Bridge that run only when they are needed, and what waits to be sent.
    fn running_parts(&self) -> Vec<gpui::Div> {
        let s = &self.state;
        let parts = [
            (Msg::VitalPartVoice, s.voice.is_some()),
            (Msg::VitalPartCall, s.call.is_some()),
            (Msg::VitalPartStage, s.stage.is_some()),
            (Msg::VitalPartWorld, s.world.is_some()),
            (Msg::VitalPartNote, s.notes.draft.is_some()),
            (Msg::VitalPartSealed, s.sealed.code.is_some()),
        ];
        let lines = parts.into_iter().map(|(name, on)| {
            let state = if on { Msg::VitalOn } else { Msg::VitalOff };
            let paint = if on { theme::TEXT } else { theme::MUTED };
            line(format!("{}: {}", i18n::t(name), i18n::t(state)), paint)
        });
        lines.collect()
    }
}

fn format_card_memory(bytes: Option<u64>) -> String {
    bytes
        .map(|bytes| format!("{} MB", bytes >> 20))
        .unwrap_or_else(|| i18n::t(Msg::VitalUnknown).into())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// D13-07-17: VRAM usage is formatted in megabytes when reported and marked unknown otherwise.
    #[test]
    fn card_memory_reports_megabytes_or_unknown() {
        assert_eq!(format_card_memory(Some(512 * 1024 * 1024)), "512 MB");
        assert_eq!(format_card_memory(Some(0)), "0 MB");
        assert_eq!(format_card_memory(None), i18n::t(Msg::VitalUnknown));
    }

    /// D12-06-16: a measured value is shown with its unit; what the system does not tell is said to
    /// be unknown, never shown as nothing or as a zero.
    #[test]
    fn what_is_not_told_is_called_unknown() {
        let gauge = |value: Option<&str>| Gauge {
            key: "test",
            name: Msg::VitalCard,
            value: value.map(str::to_string),
            more: String::new(),
            past: vec![],
            least: 0.,
        };
        assert_eq!(gauge(Some("12 %")).words(), "12 %");
        let unknown = gauge(None).words();
        assert_eq!(unknown, i18n::t(Msg::VitalUnknown));
        assert!(!unknown.trim().is_empty() && !unknown.chars().any(|c| c.is_ascii_digit()));
    }

    #[test]
    fn the_card_is_as_busy_as_it_worked_between_two_readings() {
        let start = std::time::Instant::now();
        let later = start + Duration::from_secs(2);
        assert_eq!(
            busy_between(Some((0, start)), Some((500_000_000, later))),
            Some(25.)
        );
        // Worked on more engines than one at a time never reads above all of it.
        assert_eq!(
            busy_between(Some((0, start)), Some((9_000_000_000, later))),
            Some(100.)
        );
        assert_eq!(busy_between(None, Some((5, later))), None);
        assert_eq!(busy_between(Some((5, start)), None), None);
        // A counter that went back, or no time between, says nothing.
        assert_eq!(busy_between(Some((9, start)), Some((5, later))), None);
        assert_eq!(busy_between(Some((0, start)), Some((5, start))), None);
    }

    #[test]
    fn the_oldest_make_room() {
        let mut vitals = Vitals::default();
        for n in 0..KEPT + 5 {
            let look = Look {
                processor: n as f32,
                ..Look::default()
            };
            vitals.add(look, Machine::default());
        }
        assert_eq!(vitals.looks.len(), KEPT);
        assert_eq!(vitals.looks[0].processor, 5.);
    }

    #[test]
    fn a_picture_takes_what_all_took_shared_between_them() {
        let mut look = Look::default();
        assert_eq!(look.frame(), None, "nothing was drawn, which is not fast");
        look.frames = FramePulse {
            presented: 9,
            drawn: 4,
            worked: Duration::from_millis(10),
            ..FramePulse::default()
        };
        assert_eq!(look.frame(), Some(2.5));
    }

    #[test]
    fn a_stream_is_told_by_what_changed_between_two_looks() {
        let mut now = MediaFlow {
            producer: "p".into(),
            name: "Ada".into(),
            picture: Some(VideoKind::Screen),
            flow: bridge_voice::Flow {
                bytes: 1_000_000,
                jitter: Duration::from_micros(2_500),
                frames: 100,
                work: Duration::from_millis(300),
                skipped: 0,
                size: (1280, 720),
                codec: Some(bridge_voice::video::Codec::H264),
            },
            packets: 1_000,
            lost: 50,
        };
        let before = now.clone();
        now.flow.bytes += 500_000;
        now.flow.frames += 60;
        now.flow.work += Duration::from_millis(120);
        now.packets += 90;
        now.lost += 10;
        let two = Duration::from_secs(2);
        let words = flow_words(&now, Some((&before, two)), false);
        let two_of = |unit| format!("{} {unit}", i18n::number(2., 1));
        for word in [
            "1280×720".into(),
            "30 fps".into(),
            two_of("Mbit/s"),
            i18n::number(2., 1),
            i18n::percent(10., 1),
            i18n::number(2.5, 1),
        ] {
            assert!(words.contains(&word), "{word} in {words}");
        }
        assert!(
            words.contains(&format!("H.264 {}", i18n::t(Msg::MediaByChip))),
            "{words}"
        );
        now.flow.codec = Some(bridge_voice::video::Codec::Vp8);
        let soft = flow_words(&now, Some((&before, two)), false);
        assert!(
            soft.contains(&format!("VP8 {}", i18n::t(Msg::MediaBySoftware))),
            "{soft}"
        );
        // Pictures left out because this computer was behind are told only when there are any (D13-07-10).
        let skipped = |n: &str| i18n::tf(Msg::MediaSkipped, &[("n", n)]);
        assert!(!soft.contains(&skipped("0")), "{soft}");
        now.flow.skipped = 3;
        let behind = flow_words(&now, Some((&before, two)), false);
        assert!(behind.contains(&skipped("3")), "{behind}");
        now.flow.skipped = 0;
        // Nothing is claimed before the second look.
        let first = flow_words(&now, None, false);
        assert!(!first.contains("fps") && !first.contains('%'), "{first}");
        now.picture = None;
        let sound = flow_words(&now, Some((&before, two)), true);
        assert_eq!(sound, two_of("Mbit/s"));
    }

    #[gpui::test]
    fn it_measures_only_while_somebody_looks(cx: &mut gpui::TestAppContext) {
        cx.update(bind_keys);
        cx.executor().allow_parking();
        let (ui_link, mut peer) = crate::backend::link();
        let commands = ui_link.commands.clone();
        let (view, cx) = cx.add_window_view(move |window, cx| {
            let mut v = ClientView::new(commands, window, cx);
            let me = serde_json::json!({"_id": "u1", "username": "ben", "displayName": "Ben"});
            v.state.apply(NetEvent::LoggedIn {
                user: serde_json::from_value(me).unwrap(),
            });
            v
        });
        let mut asked = move || {
            let all = std::iter::from_fn(|| peer.commands.try_recv().ok());
            all.filter(|c| matches!(c, Command::Reach)).count()
        };
        view.update(cx, |v, cx| v.toggle_panel(Panel::Center, cx));
        cx.run_until_parked();
        assert_eq!(asked(), 1);
        view.update(cx, |v, _| {
            v.state.apply(NetEvent::Reached(Duration::from_millis(12)))
        });
        cx.executor().advance_clock(PAUSE);
        cx.run_until_parked();
        view.read_with(cx, |v, _| {
            let look = v.vitals.looks.back().expect("a look");
            assert_eq!(look.reach, Some(12.));
            assert!(look.memory > 1.);
        });
        assert_eq!(asked(), 1);
        view.update(cx, |v, cx| v.toggle_panel(Panel::Center, cx));
        for _ in 0..4 {
            cx.executor().advance_clock(PAUSE);
            cx.run_until_parked();
        }
        assert_eq!(asked(), 0, "nobody looks any more");
        assert!(!view.read_with(cx, |v, _| v.vitals.watching));
    }
}
