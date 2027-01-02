//! The pictures of a voice channel or a call: six ways to look at them, a window that floats, one that
//! stays above everything, and what can be done with a person in the channel.
//!
//! What is not shown is not fetched: every way says how much of each picture it needs.

use std::collections::{BTreeSet, HashMap};
use std::time::{Duration, Instant};

use bridge_voice::{Want, video::VideoKind};
use gpui::{
    AnyElement, Bounds, ObjectFit, SharedString, WindowBounds, WindowHandle, WindowKind, point,
    size,
};

use super::menu::{Item, Overlay};
use super::*;
use crate::appearance::{Dial, Pick};
use crate::icons::{Icon, icon};
use crate::layout::{WATCH_ROOM, Watch};
use crate::state::VoicePerson;
use crate::video::{Shown, picture, picture_in};

const PLACE: u64 = 9_000_310;
/// How wide the floating window is: at least, usually, at most.
pub(crate) const FLOAT: (f32, f32, f32) = (200., 340., 960.);
/// Cameras and screens are mostly of this shape; others stand in the middle of it.
const SHAPE: f32 = 16. / 9.;
/// Below this height a small picture does.
const SMALL: f32 = 200.;
/// What the conversation keeps below the pictures, whatever somebody drags.
const TALK: f32 = 230.;
/// Somebody else has to speak this long, and the last one to have been large this long, before the
/// pictures change places.
const SPEAKS: Duration = Duration::from_millis(1200);
const STAYS: Duration = Duration::from_secs(3);
/// So far the mouse goes before a press is a drag.
const DRAG: f32 = 6.;
const VOLUMES: [u8; 6] = [0, 50, 75, 100, 150, 200];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Way {
    Grid,
    Focus,
    Theater,
    Float,
    Compact,
    /// Nothing but pictures. Only for now, so it is not part of a look.
    Full,
}

const WAYS: [(Way, &str, Icon, Msg); 5] = [
    (Way::Grid, "grid", Icon::Grid, Msg::WatchGrid),
    (Way::Focus, "focus", Icon::User, Msg::WatchFocus),
    (Way::Theater, "theater", Icon::Video, Msg::WatchTheater),
    (Way::Float, "float", Icon::Box, Msg::WatchFloat),
    (Way::Compact, "compact", Icon::Sidebar, Msg::WatchCompact),
];

#[derive(Debug, Clone, PartialEq)]
enum Hold {
    /// Where in the picture it was taken.
    Move(f32, f32),
    Size,
    /// The line below the pictures.
    Border,
    /// A picture that is put elsewhere: its key, where it was taken, and whether it has moved.
    Order(String, gpui::Point<Pixels>, bool),
}

/// Who is large because they speak. It does not jump at every word somebody says.
#[derive(Debug, Default)]
struct Steady {
    who: Option<(String, Instant)>,
    next: Option<(String, Instant)>,
}

impl Steady {
    fn hear(&mut self, speaking: &[&str], now: Instant) {
        let Some((who, since)) = &self.who else {
            self.who = speaking.first().map(|key| (key.to_string(), now));
            return;
        };
        let Some(first) = speaking
            .first()
            .filter(|_| !speaking.contains(&who.as_str()))
        else {
            self.next = None;
            return;
        };
        match &self.next {
            Some((next, begun)) if speaking.contains(&next.as_str()) => {
                if now - *begun >= SPEAKS && now - *since >= STAYS {
                    self.who = Some((next.clone(), now));
                    self.next = None;
                }
            }
            _ => self.next = Some((first.to_string(), now)),
        }
    }
}

#[derive(Default)]
pub(super) struct Watching {
    /// The pictures that are kept large, by their keys.
    chosen: Vec<String>,
    hidden: BTreeSet<String>,
    /// How it was arranged before the last change.
    before: Option<Watch>,
    full: bool,
    /// The window was that large already.
    was_full: bool,
    /// The system has made the window as large as the screen.
    reached: bool,
    /// Who spoke last. They stay large while nobody else speaks.
    spoke: Steady,
    now: Vec<Shown>,
    pub(super) tiles: Option<crate::video::VideoTiles>,
    hold: Option<Hold>,
    /// The picture another one is held over.
    over: Option<String>,
    /// Where the pictures were drawn last, or where they would be.
    place: Option<Bounds<Pixels>>,
    on_top: Option<WindowHandle<OnTop>>,
    /// How many screens there were when that window opened: it moves among them.
    screens: usize,
    focus: Option<FocusHandle>,
}

/// The screen after this one, and after the last the first; none where there is only one.
fn next_screen<T: PartialEq + Copy>(all: &[T], now: Option<T>) -> Option<T> {
    if all.len() < 2 {
        return None;
    }
    let at = all.iter().position(|one| Some(*one) == now);
    Some(all[at.map_or(0, |at| (at + 1) % all.len())])
}

/// Which pictures are large and which small, by their place in the list. What is in neither is not
/// needed.
#[derive(Debug, PartialEq, Eq)]
struct Plan {
    large: Vec<usize>,
    small: Vec<usize>,
}

fn plan(way: Way, shown: &[Shown], hidden: &BTreeSet<String>, main: &[&str]) -> Plan {
    let there: Vec<_> = (0..shown.len())
        .filter(|at| !hidden.contains(&shown[*at].key))
        .collect();
    let chosen = |at: &usize| main.contains(&shown[*at].key.as_str());
    let mut large: Vec<_> = there.iter().copied().filter(chosen).collect();
    let one_at_least = matches!(way, Way::Focus | Way::Theater | Way::Float);
    if large.is_empty() && one_at_least {
        large.extend(there.first());
    }
    if way == Way::Float {
        large.truncate(1);
        return Plan {
            large,
            small: vec![],
        };
    }
    let small: Vec<_> = there.into_iter().filter(|at| !large.contains(at)).collect();
    match large.is_empty() && way != Way::Compact {
        true => Plan {
            large: small,
            small: vec![],
        },
        false => Plan { large, small },
    }
}

/// Screens or cameras first, then what somebody put into an order, then as they came.
fn sort(shown: &mut [Shown], watch: &Watch) {
    let first = |s: &Shown| match watch.first.as_deref() {
        Some("screens") => s.kind != VideoKind::Screen,
        Some("cameras") => s.kind != VideoKind::Camera,
        _ => false,
    };
    let place = |s: &Shown| watch.order.iter().position(|key| *key == s.key);
    shown.sort_by_key(|s| (first(s), place(s).unwrap_or(usize::MAX)));
}

/// A picture that is large alone has its own shape, so nothing black stands beside it.
fn shape_of(shown: &Shown) -> f32 {
    let size = shown.image.size(0);
    let (wide, high) = (size.width.0.max(1) as f32, size.height.0.max(1) as f32);
    (wide / high).clamp(0.45, 3.6)
}

/// How many stand in a line, and how high each is, so that they are as large as `room` allows.
fn arrange(count: usize, room: (f32, f32), gap: f32, shape: f32) -> (usize, f32) {
    let high = |across: usize| {
        let down = count.div_ceil(across) as f32;
        let wide = (room.0 - gap * (across as f32 - 1.)) / across as f32;
        (wide / shape).min((room.1 - gap * (down - 1.)) / down)
    };
    let all = (1..=count.max(1)).map(|across| (across, high(across)));
    let best = all.reduce(|a, b| if b.1 > a.1 + 0.5 { b } else { a });
    let (across, high) = best.unwrap_or((1, 0.));
    (across, high.max(1.))
}

impl ClientView {
    fn way(&self) -> Way {
        if self.watching.full {
            return Way::Full;
        }
        let picked = appearance::picked(Pick::WATCH);
        let way = WAYS.iter().find(|(_, key, ..)| *key == picked);
        way.map_or(Way::Grid, |(way, ..)| *way)
    }

    /// Whether only pictures are shown.
    pub(super) fn only_pictures(&self) -> bool {
        self.watching.full
    }

    fn person(&self, user: Option<&str>) -> Option<&VoicePerson> {
        let people = &self.state.voice_people;
        people.iter().find(|p| Some(p.id.as_str()) == user)
    }

    /// The pictures that are large: those that were chosen, or that of who speaks.
    fn main_pictures(&self) -> Vec<&str> {
        let there = |key: &&str| self.watching.now.iter().any(|s| s.key == **key);
        let chosen = self.watching.chosen.iter().map(String::as_str);
        let chosen: Vec<_> = chosen.filter(there).collect();
        if !chosen.is_empty() || !self.state.layout.watch.follow {
            return chosen;
        }
        let spoke = self.watching.spoke.who.as_ref();
        Vec::from_iter(spoke.map(|(key, _)| key.as_str()).filter(there))
    }

    /// Changes the arrangement; the one before can be had back.
    fn arrange_watch(&mut self, change: impl FnOnce(&mut Watch), cx: &mut Context<Self>) {
        self.watching.before = Some(self.state.layout.watch.clone());
        self.state.arrange(|l| change(&mut l.watch));
        cx.notify();
    }

    /// Puts a picture where another one stands.
    fn move_picture(&mut self, key: &str, at: &str, cx: &mut Context<Self>) {
        let shown: Vec<_> = self.watching.now.iter().map(|s| s.key.clone()).collect();
        let shown: Vec<_> = shown.iter().map(String::as_str).collect();
        self.arrange_watch(|w| w.put(key, at, &shown), cx);
    }

    /// Before the places of the last drawing are forgotten.
    pub(super) fn note_place(&mut self) {
        let drawn = self.bounds.borrow();
        let place = drawn.get(&PLACE).or(drawn.get(&a11y::MESSAGES.0));
        self.watching.place = place.copied().or(self.watching.place);
    }

    /// Everything about the pictures that stands above the conversation.
    pub(super) fn videos(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let grid = self.video_grid.clone()?;
        self.watching.now = grid.update(cx, |g, _| g.take(window));
        sort(&mut self.watching.now, &self.state.layout.watch);
        self.mind_the_screen(window, cx);
        if self.watching.now.is_empty() {
            return None;
        }
        let speaks = |s: &&Shown| {
            let person = self.person(s.user.as_deref());
            s.kind == VideoKind::Camera && person.is_some_and(|p| p.speaking)
        };
        let speaking = self.watching.now.iter().filter(speaks);
        let speaking: Vec<_> = speaking.map(|s| s.key.clone()).collect();
        let speaking: Vec<_> = speaking.iter().map(String::as_str).collect();
        self.watching.spoke.hear(&speaking, Instant::now());
        let way = self.way();
        let shown = &self.watching.now;
        let plan = plan(way, shown, &self.watching.hidden, &self.main_pictures());

        let gap = appearance::dial(Dial::VIDEO_GAP);
        let whole = window.viewport_size();
        let place = self.watching.place;
        let wide = place.map_or(f32::from(whole.width) * 0.7, |b| f32::from(b.size.width));
        let high = f32::from(whole.height);
        let part = appearance::dial(Dial::VIDEO_ROOM) / 100.;
        let strip = match (plan.small.is_empty(), way) {
            (true, _) => 0.,
            (_, Way::Compact) => 88.,
            _ => (high * 0.11).clamp(72., 130.),
        };
        let room = match way {
            Way::Full => place.map_or(high * 0.8, |b| f32::from(b.size.height)),
            Way::Theater => high * 0.68,
            // The small ones must not make the large one small.
            _ if strip > 0. => high * (part + 0.08),
            _ => high * part,
        };
        let room = match self.state.layout.watch.room {
            Some(part) if way != Way::Full => high * part / 100.,
            _ => room,
        };
        // The conversation stays, however large the pictures were made.
        let top = place.map_or(60., |b| f32::from(b.origin.y));
        let room = match way {
            Way::Full => room,
            _ => room.min(high - top - TALK).max(strip + 2. * gap + 60.),
        };
        let room = room - 2. * gap - if strip > 0. { strip + gap } else { 0. };
        let shape = match plan.large[..] {
            [one] => shape_of(&shown[one]),
            _ => SHAPE,
        };
        let (across, tall) = arrange(plan.large.len(), (wide - 2. * gap, room), gap, shape);

        let enough = if tall < SMALL { Want::Small } else { Want::All };
        let mut wants: HashMap<_, _> = (shown.iter())
            .map(|s| (s.producer.clone(), Want::Nothing))
            .collect();
        for (list, want) in [(&plan.small, Want::Small), (&plan.large, enough)] {
            wants.extend(list.iter().map(|at| (shown[*at].producer.clone(), want)));
        }
        if self.watching.on_top.is_some()
            && let Some(one) = self.on_top_picture()
        {
            wants.insert(one.producer.clone(), Want::All);
        }
        grid.read(cx).tiles().want(wants);

        let hidden = shown
            .iter()
            .filter(|s| self.watching.hidden.contains(&s.key));
        let hidden = hidden.count();
        let floats = way == Way::Float;
        if floats && hidden == 0 {
            return None;
        }
        let large = plan.large.chunks(across).map(|line| {
            let line = line
                .iter()
                .map(|at| self.tile(&shown[*at], (tall * shape, tall), true, cx));
            let line = line.collect::<Vec<_>>();
            div().flex().justify_center().gap(px(gap)).children(line)
        });
        let large = (!floats).then(|| large.collect::<Vec<_>>());
        let small = (strip > 0.).then(|| {
            let line = plan.small.iter();
            let line = line.map(|at| self.tile(&shown[*at], (strip * SHAPE, strip), false, cx));
            div()
                .id("videos-small")
                .flex_none()
                .flex()
                .overflow_x_scroll()
                .child(
                    // Margins, for what is centred cannot be scrolled to its beginning.
                    div()
                        .flex()
                        .flex_none()
                        .mx_auto()
                        .gap(px(gap))
                        .children(line.collect::<Vec<_>>()),
                )
        });
        let hidden = (hidden > 0).then(|| {
            let words = i18n::tf(Msg::VideosHidden, &[("count", &hidden.to_string())]);
            let name = i18n::t(Msg::VideosShowAll);
            let press = Press::new("videos-show", name);
            let show = self.press(kit::button(name, kit::Look::Soft), press, cx, |v, _, cx| {
                v.watching.hidden.clear();
                cx.notify();
            });
            div()
                .flex()
                .items_center()
                .gap_2()
                .text_size(kit::text(kit::NOTE))
                .text_color(theme::rgb(theme::MUTED))
                .child(words)
                .child(show)
        });
        let full = way == Way::Full;
        let place = div()
            .id("videos")
            .relative()
            .w_full()
            .flex()
            .flex_col()
            .justify_center()
            .gap(px(gap))
            .p(px(gap))
            .map(|d| match full {
                true => d.flex_1().min_h_0().bg(video_ground()),
                false => d.flex_none(),
            })
            .when_some(self.watching.focus.clone().filter(|_| full), |d, focus| {
                d.track_focus(&focus)
            })
            .children(self.own_shares(cx))
            .children(large.into_iter().flatten())
            .children(small)
            .children(hidden)
            .when(!floats, |d| d.child(self.watch_tools(cx)))
            .when(!floats && !full, |d| d.child(self.border(high, cx)))
            .child(a11y::track(PLACE, &self.bounds));
        Some(place.into_any_element())
    }

    /// Above the pictures, while this person shows a screen or a window to the call: what goes out, and the way to
    /// end it, so that it is never shown unknowingly (D13-04-16). The operating system says it too.
    fn own_shares(&self, cx: &Context<Self>) -> Vec<gpui::AnyElement> {
        let shown = shared_here(&self.state.capture_status);
        shown
            .into_iter()
            .map(|(kind, name, paused)| {
                let words = i18n::tf(Msg::ShareGoesOn, &[("name", &name)]);
                let stop = Press::new("watch-share-stop", i18n::t(Msg::ShareStop));
                let stop = self.press(
                    kit::button(i18n::t(Msg::ShareStop), kit::Look::Soft),
                    stop,
                    cx,
                    move |v, _, cx| v.act(|s| s.stop_capture(kind), cx),
                );
                let dot = div().flex_none().size(px(8.)).rounded(px(4.));
                let live = if paused { theme::MUTED } else { theme::LIVE };
                div()
                    .flex()
                    .items_center()
                    .justify_center()
                    .gap_2()
                    .text_size(kit::text(kit::NOTE))
                    .child(dot.bg(theme::rgb(live)))
                    .child(words)
                    .child(stop)
                    .into_any_element()
            })
            .collect()
    }

    /// The line between the pictures and the conversation: dragged, or moved with the arrow keys.
    fn border(&self, high: f32, cx: &Context<Self>) -> impl IntoElement {
        let held = self.watching.hold == Some(Hold::Border);
        let now = self.border_now(high);
        let press = Press::new("watch-border", i18n::t(Msg::VideoRoom)).slides(
            [now, WATCH_ROOM.0, WATCH_ROOM.1, 2.],
            format!("% {now:.0}"),
            move |v, step, cx| {
                let next = v.border_now(high) + step as f32 * 2.;
                let next = next.clamp(WATCH_ROOM.0, WATCH_ROOM.1);
                v.arrange_watch(|w| w.room = Some(next), cx)
            },
        );
        let edge = theme::rgb(theme::CHOSEN_EDGE);
        let look = div()
            .absolute()
            .left_0()
            .right_0()
            .bottom(px(-3.))
            .h(px(7.))
            .cursor_row_resize()
            .hover(|d| d.bg(edge))
            .when(held, |d| d.bg(edge));
        self.press(look, press, cx, |_, _, _| {}).on_mouse_down(
            MouseButton::Left,
            cx.listener(|v, _, _, cx| {
                v.watching.before = Some(v.state.layout.watch.clone());
                v.watching.hold = Some(Hold::Border);
                cx.stop_propagation();
                cx.notify();
            }),
        )
    }

    /// Where the line is, in percent of the window.
    fn border_now(&self, high: f32) -> f32 {
        let drawn = self.watching.place.map(|b| f32::from(b.size.height));
        let room = self.state.layout.watch.room;
        room.or(drawn.map(|h| h / high * 100.))
            .unwrap_or(appearance::dial(Dial::VIDEO_ROOM))
            .clamp(WATCH_ROOM.0, WATCH_ROOM.1)
    }

    /// The two buttons over the pictures.
    fn watch_tools(&self, cx: &Context<Self>) -> gpui::Div {
        let open = self.shell.overlay == Some(Overlay::Watch);
        let ways = Press::new("watch-menu", i18n::t(Msg::WatchMode)).on(open);
        let ways = self.icon_button(ways, Icon::Settings, open, cx, |v, w, cx| {
            v.open_menu(Overlay::Watch, w, cx)
        });
        let full = self.watching.full;
        let name = if full {
            Msg::WatchFullLeave
        } else {
            Msg::WatchFull
        };
        let sign = if full { Icon::Close } else { Icon::Screen };
        let press = Press::new("watch-full", i18n::t(name)).on(full);
        let full = self.icon_button(press, sign, full, cx, |v, w, cx| v.toggle_full(w, cx));
        div()
            .absolute()
            .top_3()
            .right_3()
            .flex()
            .rounded(kit::corner(kit::SMALL))
            .bg(theme::rgb(theme::RAISED))
            .child(ways)
            .child(full)
    }

    fn name_of(&self, shown: &Shown) -> String {
        shown.name.clone().unwrap_or_default()
    }

    fn tile(
        &self,
        shown: &Shown,
        (wide, high): (f32, f32),
        large: bool,
        cx: &Context<Self>,
    ) -> AnyElement {
        let person = self.person(shown.user.as_deref());
        let speaks = shown.kind == VideoKind::Camera && person.is_some_and(|p| p.speaking);
        let muted = person.is_some_and(|p| p.muted);
        let name = self.name_of(shown);
        let mut label = i18n::tf(Msg::WatchEnlarge, &[("name", &name)]);
        for word in person.into_iter().flat_map(states) {
            label = format!("{label}, {word}");
        }
        let on = self.watching.chosen.contains(&shown.key);
        let press = Press::new(format!("video-{}", shown.key), label).on(on);
        let key = shown.key.clone();
        let round = px(appearance::dial(Dial::VIDEO_CORNER));
        let held =
            matches!(&self.watching.hold, Some(Hold::Order(key, _, true)) if *key == shown.key);
        let ring = if self.watching.over.as_ref() == Some(&shown.key) {
            theme::rgb(theme::CHOSEN_EDGE)
        } else if speaks {
            theme::rgb(speaker_ring(appearance::picked(Pick::RING)))
        } else {
            gpui::transparent_black().into()
        };
        let place = appearance::picked(Pick::VIDEO_NAMES);
        let group = SharedString::from(format!("video-{}", shown.key));
        let mark = |sign| icon(sign, 13., gpui::rgb(0xffffff));
        let plate = (!name.is_empty()).then(|| {
            div()
                .absolute()
                .left_2()
                .map(|d| {
                    if place == "top" {
                        d.top_2()
                    } else {
                        d.bottom_2()
                    }
                })
                .max_w(gpui::relative(0.9))
                .flex()
                .items_center()
                .gap_1()
                .px_2()
                .py_0p5()
                .rounded(kit::corner(kit::SMALL))
                // Always legible, whatever the picture and the theme.
                .bg(gpui::rgba(0x000000c0))
                .text_color(gpui::rgb(0xffffff))
                .text_size(kit::text(if large { kit::LABEL } else { kit::TINY }))
                .when(place == "hover", |d| {
                    d.invisible().group_hover(group.clone(), |d| d.visible())
                })
                .child(div().min_w_0().truncate().child(name))
                .children((shown.kind == VideoKind::Screen).then(|| mark(Icon::Screen)))
                .children(speaks.then(|| mark(Icon::Speaker)))
                .children(muted.then(|| mark(Icon::MicOff)))
        });
        let look = div()
            .group(group.clone())
            .relative()
            .flex_none()
            .h(px(high))
            .w(px(wide))
            .when(held, |d| d.opacity(0.4))
            .rounded(round)
            .overflow_hidden()
            .bg(video_ground())
            .child(picture_in(
                shown.image.clone(),
                appearance::dial(Dial::VIDEO_CORNER),
                match shown.kind {
                    // Nothing of a screen is cut off: it is there to be read.
                    VideoKind::Camera if self.state.layout.watch.fill => ObjectFit::Cover,
                    _ => ObjectFit::Contain,
                },
            ))
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .rounded(round)
                    .border_2()
                    .border_color(ring),
            )
            .children(plate);
        let who = Overlay::Person {
            from: format!("video-{}", shown.key),
            user: shown.user.clone().unwrap_or_default(),
            picture: Some(shown.key.clone()),
        };
        let taken = shown.key.clone();
        let ordered = self.way() != Way::Float && self.watching.now.len() > 1;
        self.press(look, press, cx, move |v, _, cx| v.enlarge(&key, cx))
            .when(ordered, |d| {
                d.on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |v, e: &gpui::MouseDownEvent, _, _| {
                        v.watching.hold = Some(Hold::Order(taken.clone(), e.position, false));
                    }),
                )
            })
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |v, _, w, cx| {
                    cx.stop_propagation();
                    v.open_menu(who.clone(), w, cx)
                }),
            )
            .into_any_element()
    }

    /// Makes a picture large, or all as they were.
    fn enlarge(&mut self, key: &str, cx: &mut Context<Self>) {
        let chosen = &mut self.watching.chosen;
        *chosen = match chosen.as_slice() {
            [one] if one == key => vec![],
            _ => vec![key.to_string()],
        };
        cx.notify();
    }

    /// Keeps a picture large beside those that already are, or no more.
    fn pin(&mut self, key: &str, cx: &mut Context<Self>) {
        let chosen = &mut self.watching.chosen;
        match chosen.iter().position(|k| k == key) {
            Some(at) => drop(chosen.remove(at)),
            None => chosen.push(key.to_string()),
        }
        cx.notify();
    }

    fn watch_as(&mut self, key: &'static str, cx: &mut Context<Self>) {
        self.change_look(move |l| l.choose(Pick::WATCH, key), cx);
    }

    // ── The whole screen ─────────────────────────────────────────────────────────────────

    pub(super) fn toggle_full(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.watching.full {
            return self.leave_full(window, cx);
        }
        if self.watching.now.is_empty() {
            return;
        }
        let watching = &mut self.watching;
        watching.full = true;
        watching.was_full = window.is_fullscreen();
        watching.reached = watching.was_full;
        if !watching.was_full {
            window.toggle_fullscreen();
        }
        // The keyboard goes with it: what had it is not drawn.
        let focus = watching.focus.get_or_insert_with(|| cx.focus_handle());
        window.focus(focus);
        cx.notify();
    }

    pub(super) fn leave_full(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let watching = &mut self.watching;
        if !std::mem::take(&mut watching.full) {
            return;
        }
        if !watching.was_full && window.is_fullscreen() {
            window.toggle_fullscreen();
        }
        window.focus(&self.composer.read(cx).focus_handle(cx));
        cx.notify();
    }

    /// The last picture went, or the system took the whole screen away.
    fn mind_the_screen(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.watching.full {
            return;
        }
        let is = window.is_fullscreen();
        let taken = self.watching.reached && !is;
        self.watching.reached |= is;
        if taken || self.watching.now.is_empty() {
            cx.defer_in(window, |v, window, cx| v.leave_full(window, cx));
        }
    }

    // ── The floating window ──────────────────────────────────────────────────────────────

    /// Where the floating window stands, all of it inside.
    fn float_place(&self, room: gpui::Size<Pixels>) -> Bounds<Pixels> {
        let (wide, high) = (f32::from(room.width), f32::from(room.height));
        let usual = (wide - FLOAT.1 - 24., high - FLOAT.1 / SHAPE - 96., FLOAT.1);
        let (x, y, w) = self.state.layout.float.unwrap_or(usual);
        let w = w.clamp(FLOAT.0, FLOAT.2.min(wide - 16.).max(FLOAT.0));
        let h = w / SHAPE;
        let x = x.clamp(8., (wide - w - 8.).max(8.));
        let y = y.clamp(8., (high - h - 8.).max(8.));
        Bounds::new(point(px(x), px(y)), size(px(w), px(h)))
    }

    /// The picture that goes along wherever one goes in Bridge.
    pub(super) fn floating(&self, window: &Window, cx: &Context<Self>) -> Option<AnyElement> {
        if self.way() != Way::Float {
            return None;
        }
        let shown = &self.watching.now;
        let plan = plan(
            Way::Float,
            shown,
            &self.watching.hidden,
            &self.main_pictures(),
        );
        let one = &shown[*plan.large.first()?];
        let at = self.float_place(window.viewport_size());
        let high = f32::from(at.size.height);
        let next = (shown.len() > 1).then(|| {
            let press = Press::new("watch-next", i18n::t(Msg::WatchNext));
            let key = one.key.clone();
            self.icon_button(press, Icon::Right, false, cx, move |v, _, cx| {
                v.next_picture(&key, cx)
            })
        });
        let hold = |hold: fn(gpui::Point<Pixels>, Bounds<Pixels>) -> Hold| {
            cx.listener(move |v: &mut Self, e: &gpui::MouseDownEvent, _, cx| {
                v.watching.hold = Some(hold(e.position, at));
                cx.stop_propagation();
            })
        };
        let grip =
            hold(|to, at| Hold::Move(f32::from(to.x - at.origin.x), f32::from(to.y - at.origin.y)));
        let corner = div()
            .absolute()
            .right_0()
            .bottom_0()
            .size(px(18.))
            .cursor_nwse_resize()
            .child(icon(Icon::Down, 14., gpui::rgb(0xffffff)))
            .on_mouse_down(MouseButton::Left, hold(|_, _| Hold::Size));
        let tools = self.watch_tools(cx).children(next);
        let place = div()
            .id("video-float")
            .absolute()
            .left(at.origin.x)
            .top(at.origin.y)
            .occlude()
            .rounded(px(appearance::dial(Dial::VIDEO_CORNER)))
            .shadow_lg()
            .cursor_move()
            .on_mouse_down(MouseButton::Left, grip)
            .child(self.tile(one, (high * SHAPE, high), true, cx))
            .child(tools)
            .child(corner);
        Some(gpui::deferred(place).with_priority(2).into_any_element())
    }

    fn next_picture(&mut self, after: &str, cx: &mut Context<Self>) {
        let hidden = &self.watching.hidden;
        let there = self
            .watching
            .now
            .iter()
            .filter(|s| !hidden.contains(&s.key));
        let keys: Vec<_> = there.map(|s| s.key.clone()).collect();
        let at = keys.iter().position(|key| key == after);
        let next = at.map_or(0, |at| at + 1) % keys.len().max(1);
        self.watching.chosen = keys.get(next).cloned().into_iter().collect();
        cx.notify();
    }

    /// The mouse moved while it holds the floating window.
    pub(super) fn drag_video(
        &mut self,
        to: gpui::Point<Pixels>,
        held: bool,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        let Some(hold) = self.watching.hold.clone() else {
            return;
        };
        if !held {
            self.watching.hold = None;
            let over = self.watching.over.take();
            if let (Hold::Order(key, _, true), Some(over)) = (&hold, over) {
                self.move_picture(key, &over, cx);
            }
            cx.notify();
            // Written down once, not for every step on the way.
            return self.state.arrange(|_| {});
        }
        match &hold {
            Hold::Border => {
                let top = self.watching.place.map_or(px(0.), |b| b.origin.y);
                let part = (to.y - top) / window.viewport_size().height * 100.;
                self.state.layout.watch.room = Some(part.clamp(WATCH_ROOM.0, WATCH_ROOM.1));
                return cx.notify();
            }
            Hold::Order(key, from, moved) => {
                let far = (to.x - from.x).abs().max((to.y - from.y).abs()) > px(DRAG);
                let is_over = |s: &&Shown| {
                    let place = self.press_bounds(&format!("video-{}", s.key));
                    s.key != *key && place.is_some_and(|b| b.contains(&to))
                };
                let over = self.watching.now.iter().find(is_over);
                let over = over.map(|s| s.key.clone()).filter(|_| *moved || far);
                self.watching.over = over;
                self.watching.hold = Some(Hold::Order(key.clone(), *from, *moved || far));
                return cx.notify();
            }
            Hold::Move(..) | Hold::Size => {}
        }
        let at = self.float_place(window.viewport_size());
        let (x, y) = (f32::from(at.origin.x), f32::from(at.origin.y));
        let (to_x, to_y) = (f32::from(to.x), f32::from(to.y));
        self.state.layout.float = Some(match hold {
            Hold::Move(dx, dy) => (to_x - dx, to_y - dy, f32::from(at.size.width)),
            _ => (x, y, (to_x - x).max((to_y - y) * SHAPE)),
        });
        cx.notify();
    }

    // ── A window of its own ──────────────────────────────────────────────────────────────

    fn on_top_picture(&self) -> Option<&Shown> {
        let shown = &self.watching.now;
        let plan = plan(
            Way::Float,
            shown,
            &self.watching.hidden,
            &self.main_pictures(),
        );
        plan.large.first().map(|at| &shown[*at])
    }

    fn toggle_on_top(&mut self, cx: &mut Context<Self>) {
        if let Some(window) = self.watching.on_top.take() {
            let _ = window.update(cx, |_, window, _| window.remove_window());
            return cx.notify();
        }
        self.open_on_top(None, size(px(480.), px(270.)), cx);
    }

    /// D15-03-08: the window of its own goes to the next screen, as large as it was.
    fn move_on_top(&mut self, cx: &mut Context<Self>) {
        let Some(handle) = self.watching.on_top else {
            return;
        };
        let ids: Vec<_> = cx.displays().iter().map(|d| d.id()).collect();
        let now = handle.update(cx, |_, window, cx| {
            (window.display(cx).map(|d| d.id()), window.bounds().size)
        });
        let Ok((now, room)) = now else {
            return;
        };
        let Some(next) = next_screen(&ids, now) else {
            self.watching.screens = ids.len();
            return cx.notify();
        };
        let _ = handle.update(cx, |_, window, _| window.remove_window());
        self.watching.on_top = None;
        self.open_on_top(Some(next), room, cx);
    }

    fn open_on_top(
        &mut self,
        screen: Option<gpui::DisplayId>,
        room: gpui::Size<Pixels>,
        cx: &mut Context<Self>,
    ) {
        let Some(grid) = self.video_grid.clone() else {
            return;
        };
        self.watching.screens = cx.displays().len();
        let view = cx.entity();
        let options = gpui::WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::centered(screen, room, cx))),
            display_id: screen,
            titlebar: Some(gpui::TitlebarOptions {
                title: Some("Bridge".into()),
                ..Default::default()
            }),
            kind: WindowKind::PopUp,
            focus: false,
            #[cfg(feature = "shots")]
            show: !shots::wanted(),
            window_min_size: Some(size(px(200.), px(120.))),
            ..Default::default()
        };
        // Not while the click is handled: the window that opens asks for this view.
        cx.defer(move |cx| {
            let owner = view.downgrade();
            let opened = cx.open_window(options, move |_, cx| {
                cx.new(|cx| {
                    cx.observe(&grid, |_, _, cx| cx.notify()).detach();
                    OnTop {
                        owner,
                        grid,
                        painted: Default::default(),
                    }
                })
            });
            view.update(cx, |v, cx| {
                match opened {
                    Ok(window) => v.watching.on_top = Some(window),
                    Err(why) => {
                        eprintln!("no window of its own for the picture: {why}");
                        v.state.inbox.notice = Some(i18n::t(Msg::ActionFailed).into());
                    }
                }
                cx.notify();
            });
        });
    }

    /// While Bridge is in the tray nobody sees the pictures in it.
    pub fn rest_videos(&mut self, cx: &mut Context<Self>) {
        let Some(grid) = &self.video_grid else {
            return;
        };
        let kept = self.watching.on_top.and_then(|_| self.on_top_picture());
        let kept = kept.map(|s| s.producer.clone());
        let wants = self.watching.now.iter().map(|s| {
            let want = match kept.as_ref() == Some(&s.producer) {
                true => Want::All,
                false => Want::Nothing,
            };
            (s.producer.clone(), want)
        });
        grid.read(cx).tiles().want(wants.collect());
    }

    // ── Menus ────────────────────────────────────────────────────────────────────────────

    pub(super) fn watch_items(&self) -> Vec<Item> {
        let tick = |on: bool| if on { "✓" } else { "" };
        let picked = appearance::picked(Pick::WATCH);
        let mut items: Vec<_> = WAYS
            .iter()
            .map(|(_, key, sign, msg)| {
                let key: &'static str = key;
                Item::new(
                    format!("watch-{key}"),
                    *sign,
                    i18n::t(*msg),
                    move |v, _, cx| v.watch_as(key, cx),
                )
                .detail(tick(picked == key))
            })
            .collect();
        let watch = &self.state.layout.watch;
        let mut choice = |key: &str, sign, msg, on: bool, change: fn(&mut Watch)| {
            let run = move |v: &mut Self, _: &mut Window, cx: &mut Context<Self>| {
                v.arrange_watch(change, cx)
            };
            items.push(Item::new(key.to_string(), sign, i18n::t(msg), run).detail(tick(on)));
        };
        choice(
            "watch-follow",
            Icon::Speaker,
            Msg::WatchFollow,
            watch.follow,
            |w| w.follow = !w.follow,
        );
        fn first(watch: &mut Watch, kind: &str) {
            watch.first = match watch.first.as_deref() == Some(kind) {
                true => None,
                false => Some(kind.to_string()),
            };
        }
        let now = watch.first.as_deref();
        choice(
            "watch-screens",
            Icon::Screen,
            Msg::WatchScreensFirst,
            now == Some("screens"),
            |w| first(w, "screens"),
        );
        choice(
            "watch-cameras",
            Icon::Video,
            Msg::WatchCamerasFirst,
            now == Some("cameras"),
            |w| first(w, "cameras"),
        );
        choice("watch-fill", Icon::Grid, Msg::WatchFill, watch.fill, |w| {
            w.fill = !w.fill
        });
        // Wayland has no such windows.
        if !cfg!(target_os = "linux") {
            let name = i18n::t(Msg::WatchOnTop);
            items.push(
                Item::new("watch-top", Icon::Pin, name, |v, _, cx| v.toggle_on_top(cx))
                    .detail(tick(self.watching.on_top.is_some())),
            );
            if self.watching.on_top.is_some() && self.watching.screens > 1 {
                let name = i18n::t(Msg::WatchNextScreen);
                items.push(Item::new(
                    "watch-top-move",
                    Icon::Screen,
                    name,
                    |v, _, cx| v.move_on_top(cx),
                ));
            }
        }
        let name = i18n::t(Msg::WatchFull);
        items.push(
            Item::new("watch-whole", Icon::Screen, name, |v, w, cx| {
                v.toggle_full(w, cx)
            })
            .detail(menu::keys("Shift+F")),
        );
        if self.watching.before.is_some() {
            let name = i18n::t(Msg::WatchUndo);
            items.push(Item::new("watch-undo", Icon::Reply, name, |v, _, cx| {
                if let Some(before) = v.watching.before.take() {
                    v.arrange_watch(|w| *w = before, cx);
                }
            }));
        }
        let watching = &self.watching;
        let usual = self.state.layout.watch == Watch::default()
            && self.state.layout.float.is_none()
            && watching.chosen.is_empty()
            && watching.hidden.is_empty();
        if !usual {
            let name = i18n::t(Msg::WatchReset);
            items.push(Item::new("watch-reset", Icon::Retry, name, |v, _, cx| {
                v.watching.chosen.clear();
                v.watching.hidden.clear();
                v.state.layout.float = None;
                v.arrange_watch(|w| *w = Watch::default(), cx);
            }));
        }
        items
    }

    /// What can be done with somebody in the channel, on this computer only.
    pub(super) fn person_items(&self, user: &str, picture: Option<&str>) -> Vec<Item> {
        let mut items = vec![];
        let now = &self.watching.now;
        let own = |s: &&Shown| match picture {
            Some(key) => s.key == key,
            None => s.user.as_deref() == Some(user),
        };
        for shown in now.iter().filter(own) {
            let (key, hidden) = (&shown.key, self.watching.hidden.contains(&shown.key));
            let sign = match shown.kind {
                VideoKind::Screen => Icon::Screen,
                VideoKind::Camera => Icon::Video,
            };
            let large = self.watching.chosen.contains(key);
            let name = i18n::t(if large {
                Msg::VideoUnpin
            } else {
                Msg::VideoPin
            });
            let one = key.clone();
            items.push(Item::new(
                format!("pin-{key}"),
                sign,
                name,
                move |v, _, cx| v.pin(&one, cx),
            ));
            let at = now.iter().position(|s| s.key == *key).unwrap_or(0);
            let before = at.checked_sub(1).and_then(|at| now.get(at));
            for (to, word, sign, msg) in [
                (before, "earlier", Icon::Left, Msg::VideoEarlier),
                (now.get(at + 1), "later", Icon::Right, Msg::VideoLater),
            ] {
                let Some(to) = to.map(|s| s.key.clone()) else {
                    continue;
                };
                let (one, name) = (key.clone(), i18n::t(msg));
                let key = format!("{word}-{key}");
                items.push(Item::new(key, sign, name, move |v, _, cx| {
                    v.move_picture(&one, &to, cx)
                }));
            }
            let name = i18n::t(if hidden {
                Msg::VideoShow
            } else {
                Msg::VideoHide
            });
            let one = key.clone();
            items.push(Item::new(
                format!("hide-{key}"),
                if hidden { sign } else { Icon::VideoOff },
                name,
                move |v, _, cx| {
                    if !v.watching.hidden.remove(&one) {
                        v.watching.hidden.insert(one.clone());
                    }
                    cx.notify();
                },
            ));
        }
        if self.person(Some(user)).is_some() {
            let now = self.state.volume_of(user);
            items.extend(VOLUMES.map(|percent| {
                let words = [("percent", &*i18n::percent(percent, 0))];
                let name = i18n::tf(Msg::PersonVolume, &words);
                let user = user.to_string();
                Item::new(
                    format!("volume-{percent}"),
                    Icon::Speaker,
                    name,
                    move |v, _, cx| v.act(|s| s.set_volume_of(&user, percent), cx),
                )
                .detail(if percent == now { "✓" } else { "" })
            }));
            let me = self.state.me.as_ref().is_some_and(|me| me.id == user);
            if !me && self.state.mutes_members() {
                let muted = self.state.voice_server_muted.contains(user);
                let (name, sign) = match muted {
                    true => (Msg::VoiceUnmuteForAll, Icon::Mic),
                    false => (Msg::VoiceMuteForAll, Icon::MicOff),
                };
                let user = user.to_string();
                items.push(Item::new(
                    "mute-for-all",
                    sign,
                    i18n::t(name),
                    move |v, _, cx| v.act(|s| s.voice_mute(&user, !muted), cx),
                ));
            }
            if !me && self.state.moves_members() {
                let user = user.to_string();
                let name = i18n::t(Msg::VoiceRemoveFromCall);
                items.push(Item::new(
                    "remove-from-call",
                    Icon::Leave,
                    name,
                    move |v, _, cx| v.act(|s| s.voice_remove(&user), cx),
                ));
            }
        }
        items
    }
}

/// What is said of somebody in the channel, in words.
pub(super) fn states(person: &VoicePerson) -> Vec<&'static str> {
    let states = [
        (person.speaking && !person.muted, Msg::PersonSpeaks),
        (person.muted, Msg::PersonMuted),
        (person.deafened, Msg::PersonDeaf),
        (person.shares, Msg::PersonShows),
        (person.camera, Msg::PersonCamera),
    ];
    let states = states.into_iter().filter(|(on, _)| *on);
    states.map(|(_, msg)| i18n::t(msg)).collect()
}

/// One picture in a window that stays above those of other programs. Closing it is all it can do.
pub(super) struct OnTop {
    owner: gpui::WeakEntity<ClientView>,
    grid: Entity<crate::video::VideoGrid>,
    painted: std::collections::BTreeMap<String, std::sync::Arc<gpui::RenderImage>>,
}

impl Render for OnTop {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let one = self.owner.upgrade().and_then(|v| {
            let v = v.read(cx);
            v.on_top_picture().map(|s| s.producer.clone())
        });
        // The other window may be hidden: then nobody else says that the news was seen.
        let mut shown = self.grid.read(cx).tiles().look();
        shown.retain(|s| Some(&s.producer) == one.as_ref());
        crate::video::forget(&mut self.painted, &shown, window);
        let name = shown.first().and_then(|s| s.name.clone());
        div()
            .relative()
            .size_full()
            .bg(video_ground())
            .children(shown.into_iter().next().map(|s| picture(s.image, 0.)))
            .children(name.map(|name| {
                div()
                    .absolute()
                    .left_2()
                    .bottom_2()
                    .px_2()
                    .bg(gpui::rgba(0x000000c0))
                    .text_color(gpui::rgb(0xffffff))
                    .text_size(kit::text(kit::LABEL))
                    .child(name)
            }))
    }
}

/// What is seen around and behind pictures, as the appearance chose it (D13-10-06): black as before, a grey that
/// shows where a picture ends, or the ground of the theme.
fn video_ground() -> gpui::Rgba {
    ground_of(appearance::picked(Pick::VIDEO_GROUND))
}

fn ground_of(picked: &str) -> gpui::Rgba {
    match picked {
        "grey" => gpui::rgb(0x202225),
        "theme" => theme::rgb(theme::GROUND),
        _ => gpui::rgb(0x000000),
    }
}

/// The colour of the frame around who speaks, as the appearance chose it (D13-10-05); never the colour of what is
/// pointed at, so the two are not mistaken for each other.
fn speaker_ring(picked: &str) -> theme::Paint {
    match picked {
        "amber" => theme::WARN,
        "bright" => theme::STRONG,
        _ => theme::LIVE,
    }
}

/// The screens and windows this person shows now, and whether each rests; a camera is seen in its own picture.
fn shared_here(status: &crate::media::CaptureStatus) -> Vec<(VideoKind, String, bool)> {
    let shares = status
        .running
        .iter()
        .filter(|r| r.share.target.kind() != VideoKind::Camera);
    shares
        .map(|r| (r.share.target.kind(), r.share.name.clone(), r.paused))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn running(
        target: crate::media::CaptureTarget,
        name: &str,
        paused: bool,
    ) -> crate::media::Running {
        crate::media::Running {
            share: crate::media::Share {
                target,
                name: name.into(),
                how: crate::media::How::default(),
                part: None,
                most_kbps: None,
            },
            paused,
            real: None,
        }
    }

    #[test]
    fn behind_the_pictures_is_black_unless_another_ground_was_chosen() {
        assert_eq!(ground_of("black"), gpui::rgb(0x000000));
        assert_eq!(ground_of("anything else"), gpui::rgb(0x000000));
        assert_eq!(ground_of("grey"), gpui::rgb(0x202225));
        assert_eq!(ground_of("theme"), theme::rgb(theme::GROUND));
        assert_eq!(Pick::VIDEO_GROUND.info().options[0].0, "black");
    }

    #[test]
    fn the_frame_of_who_speaks_is_as_chosen_and_never_that_of_what_is_pointed_at() {
        assert_eq!(speaker_ring("green"), theme::LIVE);
        assert_eq!(speaker_ring("amber"), theme::WARN);
        assert_eq!(speaker_ring("bright"), theme::STRONG);
        assert_eq!(speaker_ring("anything else"), theme::LIVE);
        for option in Pick::RING.info().options {
            assert_ne!(speaker_ring(option.0), theme::CHOSEN_EDGE);
        }
    }

    #[test]
    fn the_call_window_says_what_screen_goes_out_and_not_the_camera() {
        let mut status = crate::media::CaptureStatus::default();
        assert!(shared_here(&status).is_empty());
        status.running.push(running(
            crate::media::CaptureTarget::AnyCamera,
            "Camera",
            false,
        ));
        assert!(
            shared_here(&status).is_empty(),
            "a camera is seen in its own picture"
        );
        #[cfg(target_os = "linux")]
        {
            status.running.push(running(
                crate::media::CaptureTarget::DesktopPortal,
                "Display 1",
                true,
            ));
            assert_eq!(
                shared_here(&status),
                [(VideoKind::Screen, "Display 1".to_owned(), true)]
            );
        }
    }

    #[test]
    fn the_window_of_its_own_goes_round_the_screens() {
        assert_eq!(next_screen::<u32>(&[], None), None);
        assert_eq!(
            next_screen(&[7], Some(7)),
            None,
            "one screen: nowhere to go"
        );
        assert_eq!(next_screen(&[1, 2, 3], Some(1)), Some(2));
        assert_eq!(
            next_screen(&[1, 2, 3], Some(3)),
            Some(1),
            "after the last, the first"
        );
        assert_eq!(
            next_screen(&[1, 2], None),
            Some(1),
            "a screen that is gone: the first"
        );
        assert_eq!(next_screen(&[1, 2], Some(9)), Some(1));
    }

    fn shown(keys: &[&str]) -> Vec<Shown> {
        let frame = bridge_voice::video::I420Frame::blank(4, 2);
        let image = crate::video::render_image(&frame).unwrap();
        let one = |key: &&str| Shown {
            producer: format!("p-{key}"),
            key: key.to_string(),
            user: None,
            kind: VideoKind::Camera,
            image: image.clone(),
            name: None,
            own: false,
        };
        keys.iter().map(one).collect()
    }

    #[test]
    fn every_way_says_which_pictures_it_needs() {
        let all = shown(&["a", "b", "c", "d"]);
        let hidden = BTreeSet::from(["b".to_string()]);
        let of = |way, main| {
            let main: Vec<_> = Option::<&str>::into_iter(main).collect();
            let plan = plan(way, &all, &hidden, &main);
            (plan.large, plan.small)
        };
        assert_eq!(of(Way::Grid, None), (vec![0, 2, 3], vec![]));
        assert_eq!(of(Way::Grid, Some("c")), (vec![2], vec![0, 3]));
        assert_eq!(of(Way::Full, None), (vec![0, 2, 3], vec![]));
        assert_eq!(of(Way::Focus, None), (vec![0], vec![2, 3]));
        assert_eq!(of(Way::Theater, Some("d")), (vec![3], vec![0, 2]));
        assert_eq!(of(Way::Float, Some("c")), (vec![2], vec![]));
        assert_eq!(of(Way::Compact, None), (vec![], vec![0, 2, 3]));
        // What is hidden does not come back because it was large.
        assert_eq!(of(Way::Focus, Some("b")), (vec![0], vec![2, 3]));
        assert!(plan(Way::Focus, &[], &hidden, &[]).large.is_empty());
        // Several can be kept large.
        let two = plan(Way::Grid, &all, &hidden, &["a", "d"]);
        assert_eq!((two.large, two.small), (vec![0, 3], vec![2]));
        assert_eq!(plan(Way::Float, &all, &hidden, &["c", "d"]).large, [2]);
    }

    #[test]
    fn screens_or_cameras_come_first_and_then_the_own_order() {
        let mut all = shown(&["a", "b", "c", "d"]);
        all[2].kind = VideoKind::Screen;
        let mut watch = Watch {
            order: vec!["d".into(), "b".into()],
            ..Watch::default()
        };
        let mut keys = |watch: &Watch| {
            sort(&mut all, watch);
            all.iter().map(|s| s.key.clone()).collect::<String>()
        };
        assert_eq!(keys(&watch), "dbac");
        watch.first = Some("screens".into());
        assert_eq!(keys(&watch), "cdba");
        watch.first = Some("cameras".into());
        assert_eq!(keys(&watch), "dbac");
    }

    #[test]
    fn who_speaks_becomes_large_but_not_at_every_word() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut steady = Steady::default();
        let who = |s: &Steady| s.who.as_ref().unwrap().0.clone();
        steady.hear(&["a"], at(0));
        assert_eq!(who(&steady), "a", "the first one at once");
        for (ms, speaking) in [
            (500, vec!["b"]),
            // A short word, then silence: it begins anew.
            (900, vec![]),
            (3000, vec!["b"]),
            (3900, vec!["b", "c"]),
        ] {
            steady.hear(&speaking, at(ms));
            assert_eq!(who(&steady), "a", "at {ms}");
        }
        steady.hear(&["c", "b"], at(4300));
        assert_eq!(who(&steady), "b", "whoever began first");
        steady.hear(&["c"], at(4400));
        steady.hear(&["c"], at(6000));
        assert_eq!(who(&steady), "b", "they were large for too short a time");
        steady.hear(&["b", "c"], at(6500));
        steady.hear(&["c"], at(7400));
        assert_eq!(who(&steady), "b", "who speaks along is not replaced");
        steady.hear(&["c"], at(8700));
        assert_eq!(who(&steady), "c");
    }

    #[test]
    fn pictures_are_as_large_as_the_room_allows_and_never_larger() {
        for (count, room) in [
            (1, (900., 340.)),
            (2, (900., 340.)),
            (2, (400., 700.)),
            (4, (900., 500.)),
            (9, (1600., 900.)),
            (16, (1600., 900.)),
        ] {
            let (across, high) = arrange(count, room, 8., SHAPE);
            let down = count.div_ceil(across) as f32;
            let wide = across as f32 * high * SHAPE + 8. * (across as f32 - 1.);
            assert!(wide <= room.0 + 0.1, "{count} in {room:?}");
            assert!(down * high + 8. * (down - 1.) <= room.1 + 0.1, "{count}");
        }
        assert_eq!(
            arrange(2, (900., 340.), 8., SHAPE).0,
            2,
            "beside each other"
        );
        assert_eq!(arrange(2, (400., 700.), 8., SHAPE).0, 1, "above each other");
        assert_eq!(arrange(9, (1600., 900.), 8., SHAPE).0, 3);
    }

    #[gpui::test]
    fn what_is_chosen_is_shown_and_only_that_is_fetched(cx: &mut gpui::TestAppContext) {
        cx.update(bind_keys);
        cx.executor().allow_parking();
        let (tiles, wake) = crate::video::VideoTiles::new();
        let sink = tiles.start_session();
        let frame = bridge_voice::video::I420Frame::blank(64, 36);
        let show = |producer: &str, user: &str, kind| {
            bridge_voice::video::VideoSink::on_video_frame(&sink, producer, kind, &frame);
            sink.of(producer, user, user);
        };
        show("p1", "ada", VideoKind::Screen);
        show("p2", "bob", VideoKind::Camera);
        let (ui_link, _peer) = crate::backend::link();
        let commands = ui_link.commands.clone();
        let (view, cx) = cx.add_window_view(move |window, cx| {
            let grid = cx.new(|cx| crate::video::VideoGrid::new(tiles, wake, cx));
            let mut v = ClientView::new(commands, window, cx);
            let me = serde_json::json!({"_id": "u1", "username": "ben", "displayName": "Ben"});
            v.state.apply(NetEvent::LoggedIn {
                user: serde_json::from_value(me).unwrap(),
            });
            v.set_video_grid(grid, cx);
            v
        });
        cx.simulate_resize(size(px(1300.), px(900.)));
        cx.run_until_parked();
        let there = |cx: &mut gpui::VisualTestContext, key: &str| {
            view.read_with(cx, |v, _| v.press_bounds(key))
        };
        let press = |cx: &mut gpui::VisualTestContext, key: &str| {
            view.update_in(cx, |v, window, cx| {
                assert!(v.press_named(key, window, cx), "{key} is not on screen");
            });
            cx.run_until_parked();
        };
        let choose = |cx: &mut gpui::VisualTestContext, key: &'static str| {
            view.update(cx, |v, cx| v.watch_as(key, cx));
            cx.run_until_parked();
        };
        let (screen, face) = ("video-ada/screen", "video-bob/video");
        let (a, b) = (there(cx, screen).unwrap(), there(cx, face).unwrap());
        assert_eq!(a.size, b.size);
        assert!(a.right() <= b.left(), "beside each other");
        assert_eq!(sink.news(), []);

        // One is large and the other small, and small ones do for that.
        press(cx, face);
        let (a, b) = (there(cx, screen).unwrap(), there(cx, face).unwrap());
        assert!(b.size.width > a.size.width * 2.);
        assert_eq!(sink.news(), [("p1".to_string(), Want::Small)]);
        press(cx, face);
        assert_eq!(sink.news(), [("p1".to_string(), Want::All)]);

        // The line below is moved, dragged pictures change places, and both can be undone.
        let high = |cx: &mut gpui::VisualTestContext| there(cx, screen).unwrap().size.height;
        let usual = high(cx);
        view.update_in(cx, |v, window, cx| {
            v.watching.before = Some(Watch::default());
            v.watching.hold = Some(Hold::Border);
            v.drag_video(point(px(600.), px(230.)), true, window, cx);
            v.drag_video(point(px(600.), px(230.)), false, window, cx);
        });
        cx.run_until_parked();
        assert!(high(cx) < usual, "less room for pictures");
        view.update_in(cx, |v, window, cx| {
            v.watching.hold = Some(Hold::Border);
            v.drag_video(point(px(600.), px(9_000.)), true, window, cx);
            v.drag_video(point(px(600.), px(9_000.)), false, window, cx);
        });
        cx.run_until_parked();
        let talk = view.read_with(cx, |v, _| v.watching.place.unwrap().bottom());
        assert!(talk <= px(900. - TALK + 1.), "the conversation stays");
        let menu = |v: &mut ClientView, key: &str, w: &mut Window, cx: &mut Context<_>| {
            let item = v.watch_items().into_iter().find(|i| i.key == key);
            (item.expect("it is offered").run)(v, w, cx);
        };
        view.update_in(cx, |v, w, cx| menu(v, "watch-reset", w, cx));
        cx.run_until_parked();
        assert_eq!(high(cx), usual);
        let (from, to) = (there(cx, screen).unwrap(), there(cx, face).unwrap());
        let mouse = gpui::Modifiers::default();
        cx.simulate_mouse_down(from.center(), MouseButton::Left, mouse);
        cx.simulate_mouse_move(to.center(), MouseButton::Left, mouse);
        cx.simulate_mouse_up(to.center(), MouseButton::Left, mouse);
        cx.run_until_parked();
        let (a, b) = (there(cx, screen).unwrap(), there(cx, face).unwrap());
        assert!(b.right() <= a.left(), "they changed places");
        assert_eq!(a.size, b.size, "and nothing was made large");
        view.update_in(cx, |v, w, cx| menu(v, "watch-undo", w, cx));
        cx.run_until_parked();
        assert_eq!(there(cx, screen).unwrap(), from);
        let _ = sink.news();

        // A floating one can be dragged but not out of the window, and stays over a panel.
        choose(cx, "float");
        assert!(there(cx, screen).is_some() && there(cx, face).is_none());
        assert_eq!(sink.news(), [("p2".to_string(), Want::Nothing)]);
        view.update_in(cx, |v, window, cx| {
            v.watching.hold = Some(Hold::Move(5., 5.));
            v.drag_video(point(px(-900.), px(100.)), true, window, cx);
            v.drag_video(point(px(-900.), px(100.)), false, window, cx);
            v.toggle_panel(Panel::Center, cx);
        });
        cx.run_until_parked();
        let at = there(cx, screen).unwrap();
        assert_eq!((at.left(), at.top()), (px(9.), px(96.)), "with its edge");
        press(cx, "watch-next");
        assert!(there(cx, screen).is_none() && there(cx, face).is_some());
        view.update(cx, |v, cx| v.toggle_panel(Panel::Center, cx));

        // Nothing but pictures, and Escape leads back.
        press(cx, face);
        choose(cx, "grid");
        press(cx, "watch-full");
        assert!(there(cx, "modules").is_none() && there(cx, screen).is_some());
        cx.simulate_keystrokes("escape");
        cx.run_until_parked();
        assert!(!view.read_with(cx, |v, _| v.only_pictures()));
        assert!(there(cx, "modules").is_some());

        // Hidden for oneself: not fetched, said so, and back with one press.
        let hide = |v: &mut ClientView, w: &mut Window, cx: &mut Context<ClientView>| {
            let items = v.person_items("bob", None);
            let hide = items.into_iter().find(|i| i.key == "hide-bob/video");
            (hide.expect("a way to hide it").run)(v, w, cx);
        };
        let _ = sink.news();
        view.update_in(cx, hide);
        cx.run_until_parked();
        assert!(there(cx, face).is_none());
        assert_eq!(sink.news(), [("p2".to_string(), Want::Nothing)]);
        press(cx, "videos-show");
        assert!(there(cx, face).is_some());
        assert_eq!(sink.news(), [("p2".to_string(), Want::All)]);
    }
}
