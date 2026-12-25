//! Choosing what to share: screens, programs, windows and cameras with small pictures, the chosen
//! one as it moves, how large and how often it is sent, and what stays out of it. Nobody else sees
//! anything before it is started, and all pictures end with this window.

use std::{cell::Cell, collections::BTreeMap, rc::Rc, sync::Arc, time::Duration};

use bridge_voice::video::VideoKind;
use gpui::{AnyElement, Bounds, MouseButton, Point, RenderImage, Task, deferred, relative};

use super::menu::{Item, Overlay};
use super::*;
use crate::icons::{Icon, icon};
use crate::kit::{self, Look};
use crate::media::previews::Previews;
use crate::media::{CaptureChoice, CaptureTarget, HEIGHTS, How, RATES, SIZES, Share, Size, Tab};

/// How many choices stand side by side, and how many of them have pictures.
pub(super) const COLUMNS: usize = 3;
const PICTURED: usize = 24;
/// How often it is looked whether something came or went.
const LOOK: Duration = Duration::from_secs(3);
/// Smaller than this, in thousandths, a part of a screen is a click and no choice.
const LEAST_PART: u16 = 40;

const TABS: [(Tab, Icon, Msg, &str); 4] = [
    (Tab::Screens, Icon::Screen, Msg::ShareScreens, "screens"),
    (Tab::Programs, Icon::Grid, Msg::SharePrograms, "programs"),
    (Tab::Windows, Icon::Box, Msg::ShareWindows, "windows"),
    (Tab::Cameras, Icon::Video, Msg::ShareCameras, "cameras"),
];

const PARTS: [(&str, Msg, Option<[u16; 4]>); 3] = [
    ("all", Msg::SharePartAll, None),
    ("left", Msg::SharePartLeft, Some([0, 0, 500, 1000])),
    ("right", Msg::SharePartRight, Some([500, 0, 500, 1000])),
];

/// What a screen is shared for, with the size and the rate that suit it.
const PURPOSES: [(&str, Msg, Size); 4] = [
    ("saving", Msg::ShareSaving, size(720, 15)),
    ("balanced", Msg::ShareBalanced, size(1080, 15)),
    ("text", Msg::ShareText, size(2160, 15)),
    ("motion", Msg::ShareMotion, size(1080, 60)),
];
const FACES: [(&str, Msg, Size); 2] = [
    ("saving", Msg::ShareSaving, size(360, 15)),
    ("balanced", Msg::ShareBalanced, size(540, 30)),
];

const fn size(high: u32, fps: u32) -> Size {
    Size { high, fps }
}

pub(crate) struct Picker {
    tab: Tab,
    chosen: Option<CaptureTarget>,
    part: Option<[u16; 4]>,
    /// Where a part began that is being drawn, in thousandths.
    from: Option<Point<f32>>,
    /// Where the large picture was drawn last.
    place: Rc<Cell<Bounds<Pixels>>>,
    /// Whether the camera was switched on to look at it.
    looking: bool,
    previews: Previews,
    painted: BTreeMap<String, Arc<RenderImage>>,
    _news: [Task<()>; 2],
}

impl Picker {
    /// A picture that is replaced leaves the memory of the window.
    fn forget(&mut self, window: &mut Window) {
        let now: BTreeMap<_, _> = self.previews.all().into_iter().collect();
        for (name, image) in std::mem::replace(&mut self.painted, now) {
            let still = self.painted.get(&name);
            if !still.is_some_and(|now| Arc::ptr_eq(now, &image)) {
                let _ = window.drop_image(image);
            }
        }
    }
}

/// The rectangle between two points in thousandths, inside the picture.
fn part_between(a: Point<f32>, b: Point<f32>) -> [u16; 4] {
    let near = |n: f32| (n * 1000.).round().clamp(0., 1000.) as u16;
    let (left, right) = (near(a.x.min(b.x)), near(a.x.max(b.x)));
    let (top, bottom) = (near(a.y.min(b.y)), near(a.y.max(b.y)));
    [left, top, right - left, bottom - top]
}

impl ClientView {
    pub(super) fn open_share(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.shell.overlay == Some(Overlay::Share) {
            return self.close_overlay(window, cx);
        }
        let (previews, mut news) = Previews::new();
        let pictures = cx.spawn(async move |this, cx| {
            while news.recv().await.is_some() {
                while news.try_recv().is_ok() {}
                if this.update(cx, |_, cx| cx.notify()).is_err() {
                    return;
                }
            }
        });
        let lists = cx.spawn(async move |this, cx| {
            loop {
                let look = |v: &mut Self, cx: &mut Context<Self>| {
                    v.dispatch(vec![Command::ListCaptureTargets], cx)
                };
                if this.update(cx, look).is_err() {
                    return;
                }
                cx.background_executor().timer(LOOK).await;
            }
        });
        self.state.capture_error = None;
        self.shell.picker = Some(Picker {
            tab: Tab::Screens,
            chosen: None,
            part: None,
            from: None,
            place: Rc::default(),
            looking: false,
            previews,
            painted: BTreeMap::new(),
            _news: [pictures, lists],
        });
        let field = self.shell.share_field.clone();
        field.update(cx, |f, cx| f.set_text("", cx));
        self.open_menu(Overlay::Share, window, cx);
    }

    /// Lets go of every picture, and of a camera that was only looked at.
    pub(super) fn end_picker(&mut self, window: &mut Window) {
        if let Some(mut picker) = self.shell.picker.take() {
            for (_, image) in std::mem::take(&mut picker.painted) {
                let _ = window.drop_image(image);
            }
        }
    }

    /// Says what there has to be pictures of now. Called before every drawing.
    pub(super) fn mind_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let shown = self.share_choices(cx);
        let Some(picker) = &mut self.shell.picker else {
            return;
        };
        let wanted = shown.iter().take(PICTURED).map(|c| c.target.clone());
        picker.previews.want(wanted.collect());
        picker.forget(window);
        // What is gone cannot be chosen any more.
        let there = &self.state.capture_targets.choices;
        let gone = |t: &CaptureTarget| !there.is_empty() && !there.iter().any(|c| c.target == *t);
        if picker.chosen.as_ref().is_some_and(gone) {
            picker.chosen = None;
            picker.previews.show(None);
        }
    }

    /// What this tab has, as far as it answers the search.
    fn share_choices(&self, cx: &gpui::App) -> Vec<CaptureChoice> {
        let Some(picker) = &self.shell.picker else {
            return vec![];
        };
        let query = self.shell.share_field.read(cx).text().to_string();
        let answers = |c: &&CaptureChoice| {
            let program = c.program.as_ref().map_or("", |(name, _)| name);
            c.tab() == picker.tab && menu::rank(&format!("{} {program}", c.name), &query).is_some()
        };
        let choices = self.state.capture_targets.choices.iter();
        choices.filter(answers).cloned().collect()
    }

    pub(super) fn share_items(&self, cx: &gpui::App) -> Vec<Item> {
        let choices = self.share_choices(cx).into_iter().enumerate();
        let item = |(at, choice): (usize, CaptureChoice)| {
            let sign = match choice.target.kind() {
                VideoKind::Camera => Icon::Video,
                VideoKind::Screen => Icon::Screen,
            };
            let target = choice.target.clone();
            let key = format!("share-choice-{at}");
            Item::new(key, sign, choice.name, move |v, w, cx| {
                v.choose_share(&target, at, w, cx)
            })
            .detail(choice.program.map_or(String::new(), |(name, _)| name))
        };
        choices.map(item).collect()
    }

    /// The first time it is chosen, the second time it is shared.
    fn choose_share(
        &mut self,
        target: &CaptureTarget,
        at: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let how = self.state.share_how;
        let Some(picker) = &mut self.shell.picker else {
            return;
        };
        if picker.chosen.as_ref() == Some(target) {
            return self.start_share(window, cx);
        }
        picker.chosen = Some(target.clone());
        picker.part = None;
        picker.looking = false;
        // A camera goes on only when it is asked to.
        let screen = target.kind() == VideoKind::Screen && self.asks_itself(target).is_none();
        let picker = self.shell.picker.as_ref().expect("there is one");
        let share = Share {
            how,
            ..target.clone().into()
        };
        picker.previews.show(screen.then_some(share));
        self.shell.overlay_at = at;
        cx.notify();
    }

    /// Where the system chooses, or has to allow it first: nothing can be shown before.
    fn asks_itself(&self, target: &CaptureTarget) -> Option<Msg> {
        #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
        if *target == CaptureTarget::MacAskScreen {
            return Some(Msg::ScreenNotAllowed);
        }
        #[cfg(target_os = "linux")]
        if *target == CaptureTarget::DesktopPortal {
            return Some(Msg::ScreenPick);
        }
        let _ = target;
        None
    }

    fn look_at_camera(&mut self, cx: &mut Context<Self>) {
        let how = self.state.share_how;
        if let Some(picker) = &mut self.shell.picker
            && let Some(target) = picker.chosen.clone()
        {
            picker.looking = !picker.looking;
            let share = Share {
                how,
                ..target.into()
            };
            picker.previews.show(picker.looking.then_some(share));
        }
        cx.notify();
    }

    fn start_share(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(picker) = &self.shell.picker else {
            return;
        };
        let Some(target) = picker.chosen.clone() else {
            return;
        };
        let share = Share {
            target,
            how: self.state.share_how,
            part: picker.part,
        };
        // A camera is one at a time: the look at it ends before it is shared.
        picker.previews.show(None);
        self.act(move |s| s.start_capture(share), cx);
        self.close_overlay(window, cx);
    }

    fn share_like(&mut self, change: impl FnOnce(&mut How), cx: &mut Context<Self>) {
        let before = self.state.share_how;
        self.state.share_like(change);
        let how = self.state.share_how;
        // What is left out, and the mirror, are seen at once.
        let seen = |how: How| (how.without_us, how.without_notices, how.mirror);
        if seen(before) != seen(how)
            && let Some(picker) = &self.shell.picker
            && let Some(target) = picker.chosen.clone()
            && (picker.looking || target.kind() == VideoKind::Screen)
        {
            picker.previews.show(Some(Share {
                how,
                ..target.into()
            }));
        }
        cx.notify();
    }

    fn draw_part(&mut self, at: Point<Pixels>, down: bool, cx: &mut Context<Self>) {
        let Some(picker) = &mut self.shell.picker else {
            return;
        };
        let place = picker.place.get();
        if place.size.width <= px(0.) || place.size.height <= px(0.) {
            return;
        }
        let at = gpui::point(
            (at.x - place.left()) / place.size.width,
            (at.y - place.top()) / place.size.height,
        );
        if down {
            picker.from = Some(at);
        }
        let Some(from) = picker.from else { return };
        let part = part_between(from, at);
        let large = part[2] >= LEAST_PART && part[3] >= LEAST_PART;
        picker.part = large.then_some(part);
        cx.notify();
    }

    pub(super) fn share_view(
        &self,
        items: &[Item],
        window: &Window,
        cx: &Context<Self>,
    ) -> AnyElement {
        let Some(picker) = &self.shell.picker else {
            return div().into_any_element();
        };
        let room = window.viewport_size();
        let beside = room.width >= px(760.);
        let wide = px(900.).min(room.width - px(24.));
        let high = px(620.).min(room.height - px(24.));
        let close = Press::new("share-close", i18n::t(Msg::Close));
        let head = div()
            .flex()
            .flex_none()
            .items_center()
            .gap_2()
            .px_4()
            .pt_3()
            .child(kit::title(i18n::t(Msg::ShareTitle)).flex_1().min_w_0())
            .child(self.icon_button(close, Icon::Close, false, cx, |v, w, cx| {
                v.close_overlay(w, cx)
            }));
        let tabs = TABS.map(|(tab, sign, msg, key)| {
            let all = self.state.capture_targets.choices.iter();
            let count = all.filter(|c| c.tab() == tab).count();
            let on = picker.tab == tab;
            let look = kit::chip("", on)
                .gap_1p5()
                .child(icon(sign, 14., theme::rgb(theme::SIGN)))
                .child(i18n::t(msg))
                .child(
                    div()
                        .text_color(theme::rgb(theme::MUTED))
                        .child(count.to_string()),
                );
            let name = format!("{} ({count})", i18n::t(msg));
            let press = Press::new(format!("share-tab-{key}"), name).on(on);
            self.press(look, press, cx, move |v, _, cx| {
                if let Some(picker) = &mut v.shell.picker {
                    picker.tab = tab;
                    picker.chosen = None;
                    picker.previews.show(None);
                }
                v.shell.overlay_at = 0;
                cx.notify();
            })
        });
        let search = div()
            .flex()
            .flex_1()
            .min_w(px(150.))
            .items_center()
            .gap_2()
            .px_2()
            .h(px(32.))
            .rounded(kit::corner(kit::SMALL))
            .bg(theme::rgb(theme::FIELD))
            .child(icon(Icon::Search, 15., theme::rgb(theme::MUTED)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(self.shell.share_field.clone()),
            );
        let bar = div()
            .flex()
            .flex_none()
            .flex_wrap()
            .items_center()
            .gap_1p5()
            .px_4()
            .py_3()
            .children(tabs)
            .child(search);

        let choices = self.share_choices(cx);
        let cards = choices.iter().zip(items).enumerate();
        let cards = cards.map(|(at, (choice, item))| self.share_card(at, choice, item, cx));
        let none = choices
            .is_empty()
            .then(|| kit::nothing(Icon::Screen, i18n::t(Msg::ShareNothing), "").w_full());
        let errors = self.state.capture_targets.errors.iter();
        let errors = errors.chain(&self.state.capture_error);
        let errors = errors.map(|e| kit::quiet(e.clone()).text_color(theme::rgb(theme::BAD)));
        let grid = div()
            .flex()
            .flex_wrap()
            .content_start()
            .gap_2()
            .children(errors)
            .children(cards)
            .children(none);
        let side = self.share_side(picker, cx);
        let line = theme::rgb(theme::LINE);
        let body = if beside {
            div()
                .flex()
                .flex_1()
                .min_h_0()
                .border_t(kit::line())
                .border_color(line)
                .child(
                    div()
                        .id("share-choices")
                        .flex_1()
                        .min_w_0()
                        .overflow_y_scroll()
                        .p_4()
                        .child(grid),
                )
                .child(
                    div()
                        .id("share-side")
                        .flex_none()
                        .w(px(SIDE + 32.))
                        .overflow_y_scroll()
                        .p_4()
                        .border_l(kit::line())
                        .border_color(line)
                        .child(side),
                )
                .into_any_element()
        } else {
            div()
                .id("share-choices")
                .flex_1()
                .min_h_0()
                .overflow_y_scroll()
                .p_4()
                .flex()
                .flex_col()
                .gap_4()
                .border_t(kit::line())
                .border_color(line)
                .child(grid)
                .child(side)
                .into_any_element()
        };
        let window_of_it = kit::raised()
            .w(wide)
            .h(high)
            .rounded(kit::corner(kit::CARD))
            .overflow_hidden()
            .flex()
            .flex_col()
            .text_size(kit::text(kit::NOTE))
            .child(head)
            .child(bar)
            .child(body)
            .children(self.share_foot(picker, cx));
        let holder = self
            .overlay_keys(div().id("share").track_focus(&self.shell.menu_focus), cx)
            .occlude()
            .child(kit::appear(window_of_it, "share"));
        let shade = div()
            .absolute()
            .inset_0()
            .occlude()
            .flex()
            .justify_center()
            .items_center()
            .bg(gpui::rgba(0x00000066))
            .child(holder);
        deferred(shade).with_priority(3).into_any_element()
    }

    fn share_card(
        &self,
        at: usize,
        choice: &CaptureChoice,
        item: &Item,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let picker = self.shell.picker.as_ref();
        let on = picker.is_some_and(|p| p.chosen.as_ref() == Some(&choice.target));
        let marked = at == self.shell.overlay_at;
        let picture = picker.and_then(|p| p.previews.small(&choice.target));
        let pid = choice.program.as_ref().map(|(_, pid)| *pid);
        let sign = picker.zip(pid).and_then(|(p, pid)| p.previews.sign(pid));
        let sign = |side: f32| match &sign {
            Some(sign) => div()
                .flex_none()
                .size(px(side))
                .child(crate::video::picture(sign.clone(), 0.))
                .into_any_element(),
            None => icon(item.sign, side, theme::rgb(theme::SIGN)).into_any_element(),
        };
        let front = div()
            .w_full()
            .h(px(96.))
            .flex()
            .items_center()
            .justify_center()
            .rounded(kit::corner(kit::SMALL))
            .bg(theme::rgb(theme::FIELD))
            .overflow_hidden()
            .child(match picture {
                Some(picture) => crate::video::picture(picture, 4.).into_any_element(),
                None => sign(30.),
            });
        let below = [
            (choice.program.as_ref())
                .filter(|(program, _)| *program != choice.name)
                .map(|(program, _)| program.clone()),
            choice.size.map(|(w, h)| format!("{w}×{h}")),
        ];
        let below: Vec<_> = below.into_iter().flatten().collect();
        let below = below.join(" · ");
        let edge = match (on, marked) {
            (true, _) => theme::CHOSEN_EDGE,
            (_, true) => theme::EDGE,
            _ => theme::MENU,
        };
        let look = div()
            .flex()
            .flex_col()
            .gap_1p5()
            .p_1p5()
            // As many as fit, all equally wide.
            .w(relative(1. / COLUMNS as f32 - 0.02))
            .min_w(px(150.))
            .rounded(kit::corner(kit::SMALL))
            .border_2()
            .border_color(theme::rgb(edge))
            .when(on, |d| d.bg(theme::rgb(theme::BUTTON)))
            .hover(|d| d.bg(theme::rgb(theme::BUTTON)))
            .child(front)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_1p5()
                    .min_w_0()
                    .child(sign(16.))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .child(choice.name.clone()),
                    ),
            )
            .child(
                kit::quiet(below.clone())
                    .truncate()
                    .text_size(kit::text(kit::CAPTION)),
            );
        let name = match below.is_empty() {
            true => choice.name.clone(),
            false => format!("{}, {below}", choice.name),
        };
        let press = Press::new(item.key.clone(), name).on(on);
        self.press(look, press, cx, move |v, w, cx| v.run_overlay(at, w, cx))
    }

    /// The chosen one as it moves, and how it is shared.
    fn share_side(&self, picker: &Picker, cx: &Context<Self>) -> gpui::Div {
        let column = div().flex().flex_col().gap_3();
        let there = &self.state.capture_targets.choices;
        let chosen = picker.chosen.as_ref();
        let Some(choice) = chosen.and_then(|t| there.iter().find(|c| c.target == *t)) else {
            return column.child(kit::quiet(i18n::t(Msg::SharePick)));
        };
        if let Some(why) = self.asks_itself(&choice.target) {
            return column.child(kit::quiet(i18n::t(why)));
        }
        let (kind, how) = (choice.target.kind(), self.state.share_how);
        let camera = kind == VideoKind::Camera;
        let whole = choice
            .size
            .unwrap_or(if camera { (1280, 720) } else { (1920, 1080) });
        let shape = whole.1 as f32 / whole.0.max(1) as f32;
        let high = (SIDE * shape).clamp(80., 230.);
        let live = picker.previews.live();
        let inside = match &live {
            Some(Ok(picture)) => crate::video::picture(picture.clone(), 4.).into_any_element(),
            Some(Err(why)) => kit::quiet(why.clone())
                .p_2()
                .text_color(theme::rgb(theme::BAD))
                .into_any_element(),
            None if camera && !picker.looking => {
                let words = i18n::t(Msg::SharePreviewCamera);
                let press = Press::new("share-look", words);
                let look = kit::button(words, Look::Soft);
                self.press(look, press, cx, |v, _, cx| v.look_at_camera(cx))
                    .into_any_element()
            }
            None => icon(Icon::Clock, 22., theme::rgb(theme::MUTED)).into_any_element(),
        };
        let place = picker.place.clone();
        let mut front = div()
            .relative()
            .w(px(if choice.whole_screen() {
                (high / shape).min(SIDE)
            } else {
                SIDE
            }))
            .h(px(high))
            .flex()
            .items_center()
            .justify_center()
            .rounded(kit::corner(kit::SMALL))
            .bg(theme::rgb(theme::FIELD))
            .overflow_hidden()
            .child(inside)
            .child(
                gpui::canvas(move |bounds, _, _| place.set(bounds), |_, _, _, _| {})
                    .absolute()
                    .inset_0(),
            );
        let mut parts = None;
        if choice.whole_screen() {
            front = front
                .cursor_crosshair()
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|v, e: &gpui::MouseDownEvent, _, cx| {
                        v.draw_part(e.position, true, cx)
                    }),
                )
                .on_mouse_move(cx.listener(|v, e: &gpui::MouseMoveEvent, _, cx| {
                    if e.pressed_button == Some(MouseButton::Left) {
                        v.draw_part(e.position, false, cx)
                    } else if let Some(picker) = &mut v.shell.picker {
                        picker.from = None;
                    }
                }));
            if let Some([x, y, w, h]) = picker.part {
                let of = |n: u16| relative(f32::from(n) / 1000.);
                front = front.child(
                    div()
                        .absolute()
                        .left(of(x))
                        .top(of(y))
                        .w(of(w))
                        .h(of(h))
                        .border_2()
                        .border_color(theme::rgb(theme::CHOSEN_EDGE))
                        .bg(gpui::Rgba {
                            a: 0.25,
                            ..theme::rgb(theme::CHOSEN)
                        }),
                );
            }
            let known = PARTS.iter().any(|(_, _, part)| *part == picker.part);
            let mut chips: Vec<_> = (PARTS.into_iter())
                .map(|(key, msg, part)| {
                    let on = picker.part == part;
                    let look = kit::chip(i18n::t(msg), on);
                    let press = Press::new(format!("share-part-{key}"), i18n::t(msg)).on(on);
                    self.press(look, press, cx, move |v, _, cx| {
                        if let Some(picker) = &mut v.shell.picker {
                            picker.part = part;
                        }
                        cx.notify();
                    })
                    .into_any_element()
                })
                .collect();
            if !known {
                let own = kit::chip(i18n::t(Msg::SharePartOwn), true);
                chips.push(own.into_any_element());
            }
            let hint = kit::quiet(i18n::t(Msg::SharePartHint)).text_size(kit::text(kit::CAPTION));
            parts = Some(group(Msg::SharePart, chips).child(hint));
        }

        let now = how.size(kind);
        let set = move |v: &mut Self, size: Size, cx: &mut Context<Self>| {
            v.share_like(
                |how| match kind {
                    VideoKind::Camera => how.camera = size,
                    VideoKind::Screen => how.screen = size,
                },
                cx,
            )
        };
        let one = |key: String, words: String, on: bool, size: Size| {
            let press = Press::new(key, words.clone()).on(on);
            self.press(kit::chip(words, on), press, cx, move |v, _, cx| {
                set(v, size, cx)
            })
            .into_any_element()
        };
        let purposes: &[_] = if camera { &FACES } else { &PURPOSES };
        let purposes = SIZES.then(|| {
            let chips = purposes.iter().map(|(key, msg, size)| {
                let words = i18n::t(*msg).to_string();
                one(format!("share-for-{key}"), words, now == *size, *size)
            });
            group(Msg::ShareFor, chips.collect())
        });
        // Larger than the source is offered only as "all of it": the first one that is enough.
        let seen = match picker.part {
            Some([_, _, w, h]) => (whole.0 * u32::from(w) / 1000, whole.1 * u32::from(h) / 1000),
            None => whole,
        };
        let enough = HEIGHTS.iter().position(|h| *h >= seen.1);
        let known = choice.size.is_some();
        let heights = HEIGHTS.iter().enumerate();
        let heights = heights.filter(|(at, h)| match camera {
            true => **h <= 1080,
            false => !known || enough.is_none_or(|enough| *at <= enough),
        });
        let heights: Vec<_> = heights
            .map(|(_, h)| {
                let next = Size { high: *h, ..now };
                one(
                    format!("share-high-{h}"),
                    format!("{h}p"),
                    now.high == *h,
                    next,
                )
            })
            .collect();
        let heights = SIZES.then(|| group(Msg::ShareHigh, heights));
        let rates = RATES.iter().filter(|fps| !camera || **fps <= 30);
        let rates = rates.map(|fps| {
            let next = Size { fps: *fps, ..now };
            one(
                format!("share-rate-{fps}"),
                fps.to_string(),
                now.fps == *fps,
                next,
            )
        });
        let rates = group(Msg::ShareRate, rates.collect());
        let sends = now.of(seen);
        let sends = (known && SIZES).then(|| {
            let rate = f64::from(now.kbps(sends)) / 1000.;
            let words = i18n::tf(
                Msg::ShareSends,
                &[
                    ("size", &format!("{}×{}", sends.0, sends.1)),
                    ("fps", &now.fps.to_string()),
                    ("rate", &format!("{rate:.1}")),
                ],
            );
            kit::quiet(words).text_size(kit::text(kit::CAPTION))
        });
        let tick = |key: &str, msg: Msg, on: bool, change: fn(&mut How)| {
            let press = Press::new(key.to_string(), i18n::t(msg)).on(on);
            self.press(kit::tick(i18n::t(msg), on), press, cx, move |v, _, cx| {
                v.share_like(change, cx)
            })
            .into_any_element()
        };
        let mut ticks = vec![];
        if choice.whole_screen() {
            ticks.push(tick(
                "share-no-bridge",
                Msg::ShareHideBridge,
                how.without_us,
                |how| how.without_us = !how.without_us,
            ));
            ticks.push(tick(
                "share-no-notices",
                Msg::ShareHideNotices,
                how.without_notices,
                |how| how.without_notices = !how.without_notices,
            ));
        }
        if camera {
            ticks.push(tick("share-mirror", Msg::ShareMirror, how.mirror, |how| {
                how.mirror = !how.mirror
            }));
        }
        let look = (camera && picker.looking).then(|| {
            let words = i18n::t(Msg::CameraStop);
            let press = Press::new("share-look", words);
            self.press(kit::button(words, Look::Soft), press, cx, |v, _, cx| {
                v.look_at_camera(cx)
            })
        });
        let note = match choice.whole_screen() {
            true => Some(Msg::ShareAllSeen),
            false => (!camera).then_some(Msg::ShareNoSound),
        };
        let note = note.map(|msg| {
            div()
                .flex()
                .items_start()
                .gap_2()
                .text_size(kit::text(kit::CAPTION))
                .child(icon(Icon::Info, 14., theme::rgb(theme::MUTED)))
                .child(kit::quiet(i18n::t(msg)).flex_1().min_w_0())
        });
        column
            .child(front)
            .children(look)
            .children(parts)
            .children((!ticks.is_empty()).then(|| div().children(ticks)))
            .children(purposes)
            .children(heights)
            .child(rates)
            .children(sends)
            .children(note)
    }

    /// The button that starts it stays in sight, however small the window is.
    fn share_foot(&self, picker: &Picker, cx: &Context<Self>) -> Option<gpui::Div> {
        let target = picker.chosen.as_ref()?;
        let active = self.state.capture_status.active(target.kind());
        let msg = match self.asks_itself(target) {
            Some(Msg::ScreenNotAllowed) => Msg::ShareAsk,
            _ if active => Msg::ShareInstead,
            _ => Msg::ShareNow,
        };
        let look = kit::button(i18n::t(msg), Look::Primary).min_h(px(34.));
        let press = Press::new("share-start", i18n::t(msg));
        let start = self.press(look, press, cx, |v, w, cx| v.start_share(w, cx));
        let bar = div()
            .flex()
            .flex_none()
            .justify_end()
            .px_4()
            .py_3()
            .border_t(kit::line())
            .border_color(theme::rgb(theme::LINE));
        Some(bar.child(start))
    }
}

/// How wide the large picture and what stands below it are.
const SIDE: f32 = 288.;

fn group(title: Msg, chips: Vec<AnyElement>) -> gpui::Div {
    div()
        .flex()
        .flex_col()
        .gap_1p5()
        .child(kit::overline(i18n::t(title)))
        .child(div().flex().flex_wrap().gap_1().children(chips))
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::point;

    #[test]
    fn a_part_is_the_same_whichever_corner_it_began_in_and_stays_inside() {
        let (a, b) = (point(0.2, 0.1), point(0.7, 0.9));
        assert_eq!(part_between(a, b), [200, 100, 500, 800]);
        assert_eq!(part_between(b, a), [200, 100, 500, 800]);
        let outside = part_between(point(-1., 0.5), point(3., 2.));
        assert_eq!(outside, [0, 500, 1000, 500]);
    }

    #[test]
    fn every_purpose_is_one_of_the_choices() {
        for (key, _, size) in PURPOSES {
            assert!(HEIGHTS.contains(&size.high), "{key}");
            assert!(RATES.contains(&size.fps), "{key}");
        }
    }
}
