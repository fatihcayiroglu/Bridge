//! What Bridge itself takes of this computer, measured while the control center is open and not
//! otherwise. Nothing of it is kept or sent. What the system does not tell is said to be unknown.

use std::collections::VecDeque;
use std::time::Duration;

use bridge_shell::{battery, graphics, load};
use gpui::{FramePulse, GpuSpecs};

use super::*;
use crate::icons::Icon;
use crate::social::view::{line, part};
use crate::state::VoicePhase;

const PAUSE: Duration = Duration::from_secs(2);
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
    charge: Option<u8>,
    draining: bool,
}

#[derive(Debug, Default)]
pub(crate) struct Vitals {
    looks: VecDeque<Look>,
    machine: Machine,
    screen: Option<GpuSpecs>,
    watching: bool,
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

fn measure(name: Msg, value: String, graph: gpui::Stateful<gpui::Div>) -> gpui::Div {
    div()
        .flex()
        .flex_wrap()
        .items_end()
        .justify_between()
        .gap_2()
        .child(
            div()
                .min_w_0()
                .child(kit::overline(i18n::t(name)))
                .child(line(value, theme::TEXT)),
        )
        .child(graph)
}

impl ClientView {
    /// Measure for as long as the control center is open.
    pub(super) fn watch_vitals(&mut self, cx: &mut Context<Self>) {
        if std::mem::replace(&mut self.vitals.watching, true) {
            return;
        }
        self.vitals.looks.clear();
        gpui::take_frame_pulse();
        cx.spawn(async move |this, cx| {
            let mut meter = load::Meter::default();
            // The first reading has nothing about the processor yet.
            meter.read();
            loop {
                let open = this.update(cx, |v, cx| {
                    let open = v.state.is_panel_open(Panel::Center);
                    v.vitals.watching = open;
                    if open {
                        v.state.reach = None;
                        v.dispatch(vec![Command::Reach], cx);
                    }
                    open
                });
                if !open.unwrap_or(false) {
                    return;
                }
                cx.background_executor().timer(PAUSE).await;
                let read = cx.background_executor().spawn(async move {
                    let machine = Machine {
                        load: meter.read(),
                        card: graphics::own_memory(),
                        charge: battery::charge(),
                        draining: battery::on_battery().unwrap_or(false),
                    };
                    (machine, meter)
                });
                let machine;
                (machine, meter) = read.await;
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
        let look = Look {
            processor: load.own_processor,
            memory: load.own_memory as f32 / (1 << 20) as f32,
            frames: gpui::take_frame_pulse(),
            reach: self.state.reach.map(|reach| reach.as_secs_f32() * 1000.),
        };
        self.vitals.add(look, machine);
        cx.notify();
    }

    pub(super) fn vitals_part(&self) -> Option<gpui::Div> {
        let vitals = &self.vitals;
        let now = vitals.looks.back()?;
        let all = |value: fn(&Look) -> Option<f32>| vitals.looks.iter().map(value).collect();
        let one = |value: f32| format!("{value:.1}");
        let unknown = || i18n::t(Msg::VitalUnknown).to_string();
        let said = |known: bool, words: String| if known { words } else { unknown() };

        let known = vitals.machine.load.is_some();
        let processor = said(known, format!("{} %", one(now.processor)));
        let memory = said(known, format!("{:.0} MB", now.memory));
        let frames = match (now.frame(), now.frames.rate()) {
            (None, _) => i18n::t(Msg::VitalStill).to_string(),
            (Some(each), rate) => {
                let longest = one(now.frames.longest.as_secs_f32() * 1000.);
                let words = [("each", one(each)), ("longest", longest)];
                let words = words.each_ref().map(|(name, word)| (*name, word.as_str()));
                let each = i18n::tf(Msg::VitalFrames, &words);
                match rate {
                    Some(rate) => format!("{rate:.0} fps · {each}"),
                    None => each,
                }
            }
        };
        let reach = now.reach.map_or_else(unknown, |ms| format!("{ms:.0} ms"));
        let card = part(Icon::Screen, theme::SIGN, Msg::CenterNow)
            .child(measure(
                Msg::VitalProcessor,
                processor,
                graph("processor", all(|l| Some(l.processor)), LEAST_PROCESSOR),
            ))
            .child(measure(
                Msg::VitalMemory,
                memory,
                graph("memory", all(|l| Some(l.memory)), 1.),
            ))
            .child(measure(
                Msg::VitalPictures,
                frames,
                graph("frames", all(Look::frame), LEAST_FRAME),
            ))
            .child(measure(
                Msg::VitalServer,
                reach,
                graph("reach", all(|l| l.reach), 50.),
            ));
        Some(
            card.children(self.vital_facts())
                .child(kit::overline(i18n::t(Msg::VitalParts)))
                .children(self.running_parts())
                .child(line(i18n::t(Msg::VitalPrivate), theme::MUTED)),
        )
    }

    fn vital_facts(&self) -> Vec<gpui::Div> {
        let machine = &self.vitals.machine;
        let mut facts = vec![];
        let named =
            |name: Msg, words: &str| line(format!("{}: {words}", i18n::t(name)), theme::TEXT);
        let screen = self.vitals.screen.as_ref();
        let drawn_by = match screen {
            None => i18n::t(Msg::VitalUnknown).to_string(),
            Some(card) if card.is_software_emulated => i18n::t(Msg::VitalNoCard).into(),
            Some(card) => card.device_name.clone(),
        };
        facts.push(named(Msg::VitalCard, &drawn_by));
        // What a processor draws lies in the memory above.
        if screen.is_none_or(|card| !card.is_software_emulated) {
            let held = machine.card.map(|bytes| format!("{} MB", bytes >> 20));
            let held = held.unwrap_or_else(|| i18n::t(Msg::VitalUnknown).into());
            facts.push(named(Msg::VitalCardMemory, &held));
        }
        if let Some(voice) = &self.state.voice
            && voice.phase == VoicePhase::Connected
        {
            let sent = voice.received_rtp + voice.lost_rtp;
            let lost = voice.lost_rtp as f64 * 100. / sent.max(1) as f64;
            let words = format!("{lost:.1} % ({}/{sent})", voice.lost_rtp);
            facts.push(named(Msg::VitalLost, &words));
        }
        if let Some(charge) = machine.charge {
            let how = if machine.draining {
                Msg::VitalDrains
            } else {
                Msg::VitalPlugged
            };
            let words = format!("{charge} % · {}", i18n::t(how));
            facts.push(named(Msg::VitalBattery, &words));
        }
        facts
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
        let mut lines: Vec<_> = parts
            .into_iter()
            .map(|(name, on)| {
                let state = if on { Msg::VitalOn } else { Msg::VitalOff };
                let paint = if on { theme::TEXT } else { theme::MUTED };
                line(format!("{}: {}", i18n::t(name), i18n::t(state)), paint)
            })
            .collect();
        let waiting = s.waiting_to_send();
        if waiting > 0 {
            let n = waiting.to_string();
            lines.push(line(i18n::tf(Msg::VitalWaiting, &[("n", &n)]), theme::TEXT));
        }
        lines
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
