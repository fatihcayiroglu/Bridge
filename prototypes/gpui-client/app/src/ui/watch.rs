//! The pictures of a voice channel or a call: six ways to look at them, a window that floats, one that
//! stays above everything, and what can be done with a person in the channel.
//!
//! What is not shown is not fetched: every way says how much of each picture it needs.

use std::collections::{BTreeSet, HashMap};

use bridge_voice::{Want, video::VideoKind};
use gpui::{AnyElement, Bounds, SharedString, WindowBounds, WindowHandle, WindowKind, point, size};

use super::menu::{Item, Overlay};
use super::*;
use crate::appearance::{Dial, Pick};
use crate::icons::{Icon, icon};
use crate::state::VoicePerson;
use crate::video::{Shown, picture};

const PLACE: u64 = 9_000_310;
/// How wide the floating window is: at least, usually, at most.
pub(crate) const FLOAT: (f32, f32, f32) = (200., 340., 960.);
/// Cameras and screens are mostly of this shape; others stand in the middle of it.
const SHAPE: f32 = 16. / 9.;
/// Below this height a small picture does.
const SMALL: f32 = 200.;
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

#[derive(Debug, Clone, Copy, PartialEq)]
enum Hold {
    /// Where in the picture it was taken.
    Move(f32, f32),
    Size,
}

#[derive(Default)]
pub(super) struct Watching {
    /// The picture that was made large, by its key.
    chosen: Option<String>,
    hidden: BTreeSet<String>,
    follow: bool,
    full: bool,
    /// The window was that large already.
    was_full: bool,
    /// The system has made the window as large as the screen.
    reached: bool,
    /// Who spoke last. They stay large while nobody else speaks.
    spoke: Option<String>,
    now: Vec<Shown>,
    pub(super) tiles: Option<crate::video::VideoTiles>,
    hold: Option<Hold>,
    /// Where the pictures were drawn last, or where they would be.
    place: Option<Bounds<Pixels>>,
    on_top: Option<WindowHandle<OnTop>>,
    focus: Option<FocusHandle>,
}

/// Which pictures are large and which small, by their place in the list. What is in neither is not
/// needed.
#[derive(Debug, PartialEq, Eq)]
struct Plan {
    large: Vec<usize>,
    small: Vec<usize>,
}

fn plan(way: Way, shown: &[Shown], hidden: &BTreeSet<String>, main: Option<&str>) -> Plan {
    let there: Vec<_> = (0..shown.len())
        .filter(|at| !hidden.contains(&shown[*at].key))
        .collect();
    let chosen = main.and_then(|key| there.iter().copied().find(|at| shown[*at].key == key));
    let one = match way {
        Way::Grid | Way::Full | Way::Compact => chosen,
        Way::Focus | Way::Theater | Way::Float => chosen.or(there.first().copied()),
    };
    let others = || there.iter().copied().filter(|at| Some(*at) != one);
    match (way, one) {
        (Way::Float, one) => Plan {
            large: Vec::from_iter(one),
            small: vec![],
        },
        (_, Some(one)) => Plan {
            large: vec![one],
            small: others().collect(),
        },
        (Way::Compact, None) => Plan {
            large: vec![],
            small: there,
        },
        (_, None) => Plan {
            large: there,
            small: vec![],
        },
    }
}

/// How many stand in a line, and how high each is, so that they are as large as `room` allows.
fn arrange(count: usize, room: (f32, f32), gap: f32) -> (usize, f32) {
    let high = |across: usize| {
        let down = count.div_ceil(across) as f32;
        let wide = (room.0 - gap * (across as f32 - 1.)) / across as f32;
        (wide / SHAPE).min((room.1 - gap * (down - 1.)) / down)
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

    /// The picture that is large: the one that was chosen, or that of who speaks.
    fn main_picture(&self) -> Option<&str> {
        let there = |key: &&String| self.watching.now.iter().any(|s| s.key == **key);
        let chosen = self.watching.chosen.as_ref().filter(there);
        let spoke = self.watching.spoke.as_ref().filter(there);
        let spoke = spoke.filter(|_| self.watching.follow);
        chosen.or(spoke).map(String::as_str)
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
        self.mind_the_screen(window, cx);
        if self.watching.now.is_empty() {
            return None;
        }
        let speaks = |s: &&Shown| {
            let person = self.person(s.user.as_deref());
            s.kind == VideoKind::Camera && person.is_some_and(|p| p.speaking)
        };
        if let Some(who) = self.watching.now.iter().find(speaks) {
            self.watching.spoke = Some(who.key.clone());
        }
        let way = self.way();
        let shown = &self.watching.now;
        let plan = plan(way, shown, &self.watching.hidden, self.main_picture());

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
        let room = room - 2. * gap - if strip > 0. { strip + gap } else { 0. };
        let (across, tall) = arrange(plan.large.len(), (wide - 2. * gap, room), gap);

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
            let line = line.iter().map(|at| self.tile(&shown[*at], tall, true, cx));
            let line = line.collect::<Vec<_>>();
            div().flex().justify_center().gap(px(gap)).children(line)
        });
        let large = (!floats).then(|| large.collect::<Vec<_>>());
        let small = (strip > 0.).then(|| {
            let line = plan.small.iter();
            let line = line.map(|at| self.tile(&shown[*at], strip, false, cx));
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
                true => d.flex_1().min_h_0().bg(gpui::rgb(0x000000)),
                false => d.flex_none(),
            })
            .when_some(self.watching.focus.clone().filter(|_| full), |d, focus| {
                d.track_focus(&focus)
            })
            .children(large.into_iter().flatten())
            .children(small)
            .children(hidden)
            .when(!floats, |d| d.child(self.watch_tools(cx)))
            .child(a11y::track(PLACE, &self.bounds));
        Some(place.into_any_element())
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

    fn tile(&self, shown: &Shown, high: f32, large: bool, cx: &Context<Self>) -> AnyElement {
        let person = self.person(shown.user.as_deref());
        let speaks = shown.kind == VideoKind::Camera && person.is_some_and(|p| p.speaking);
        let muted = person.is_some_and(|p| p.muted);
        let name = self.name_of(shown);
        let mut label = i18n::tf(Msg::WatchEnlarge, &[("name", &name)]);
        for word in person.into_iter().flat_map(states) {
            label = format!("{label}, {word}");
        }
        let on = self.watching.chosen.as_ref() == Some(&shown.key);
        let press = Press::new(format!("video-{}", shown.key), label).on(on);
        let key = shown.key.clone();
        let round = px(appearance::dial(Dial::VIDEO_CORNER));
        let ring = if speaks {
            theme::rgb(theme::LIVE)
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
            .w(px(high * SHAPE))
            .rounded(round)
            .overflow_hidden()
            .bg(gpui::rgb(0x000000))
            .child(picture(
                shown.image.clone(),
                appearance::dial(Dial::VIDEO_CORNER),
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
        self.press(look, press, cx, move |v, _, cx| v.enlarge(&key, cx))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |v, _, w, cx| {
                    cx.stop_propagation();
                    v.open_menu(who.clone(), w, cx)
                }),
            )
            .into_any_element()
    }

    /// Makes a picture large, or the large one as it was.
    fn enlarge(&mut self, key: &str, cx: &mut Context<Self>) {
        let chosen = &mut self.watching.chosen;
        *chosen = match chosen.as_deref() == Some(key) {
            true => None,
            false => Some(key.to_string()),
        };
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
            self.main_picture(),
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
            .child(self.tile(one, high, true, cx))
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
        self.watching.chosen = keys.get(next).cloned();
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
        let Some(hold) = self.watching.hold else {
            return;
        };
        if !held {
            self.watching.hold = None;
            // Written down once, not for every step on the way.
            return self.state.arrange(|_| {});
        }
        let at = self.float_place(window.viewport_size());
        let (x, y) = (f32::from(at.origin.x), f32::from(at.origin.y));
        let (to_x, to_y) = (f32::from(to.x), f32::from(to.y));
        self.state.layout.float = Some(match hold {
            Hold::Move(dx, dy) => (to_x - dx, to_y - dy, f32::from(at.size.width)),
            Hold::Size => (x, y, (to_x - x).max((to_y - y) * SHAPE)),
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
            self.main_picture(),
        );
        plan.large.first().map(|at| &shown[*at])
    }

    fn toggle_on_top(&mut self, cx: &mut Context<Self>) {
        if let Some(window) = self.watching.on_top.take() {
            let _ = window.update(cx, |_, window, _| window.remove_window());
            return cx.notify();
        }
        let Some(grid) = self.video_grid.clone() else {
            return;
        };
        let view = cx.entity();
        let room = size(px(480.), px(270.));
        let options = gpui::WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::centered(None, room, cx))),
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
        let follow = self.watching.follow;
        let name = i18n::t(Msg::WatchFollow);
        items.push(
            Item::new("watch-follow", Icon::Speaker, name, |v, _, cx| {
                v.watching.follow = !v.watching.follow;
                cx.notify();
            })
            .detail(tick(follow)),
        );
        // Wayland has no such windows.
        if !cfg!(target_os = "linux") {
            let name = i18n::t(Msg::WatchOnTop);
            items.push(
                Item::new("watch-top", Icon::Pin, name, |v, _, cx| v.toggle_on_top(cx))
                    .detail(tick(self.watching.on_top.is_some())),
            );
        }
        let name = i18n::t(Msg::WatchFull);
        items.push(
            Item::new("watch-whole", Icon::Screen, name, |v, w, cx| {
                v.toggle_full(w, cx)
            })
            .detail(menu::keys("Shift+F")),
        );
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
            let large = self.watching.chosen.as_ref() == Some(key);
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
                move |v, _, cx| v.enlarge(&one, cx),
            ));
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
                let words = [("percent", &*percent.to_string())];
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
            .bg(gpui::rgb(0x000000))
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

#[cfg(test)]
mod tests {
    use super::*;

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
            let plan = plan(way, &all, &hidden, main);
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
        assert!(plan(Way::Focus, &[], &hidden, None).large.is_empty());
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
            let (across, high) = arrange(count, room, 8.);
            let down = count.div_ceil(across) as f32;
            let wide = across as f32 * high * SHAPE + 8. * (across as f32 - 1.);
            assert!(wide <= room.0 + 0.1, "{count} in {room:?}");
            assert!(down * high + 8. * (down - 1.) <= room.1 + 0.1, "{count}");
        }
        assert_eq!(arrange(2, (900., 340.), 8.).0, 2, "beside each other");
        assert_eq!(arrange(2, (400., 700.), 8.).0, 1, "above each other");
        assert_eq!(arrange(9, (1600., 900.), 8.).0, 3);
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
