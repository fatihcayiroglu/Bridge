//! Choosing what to share: screens, programs, windows and cameras with small pictures, the chosen
//! one as it moves, how large and how often it is sent, and what stays out of it. Nobody else sees
//! anything before it is started, and all pictures end with this window.

use std::{cell::Cell, collections::BTreeMap, rc::Rc, sync::Arc, time::Duration};

use bridge_voice::video::VideoKind;
use gpui::{AnyElement, Bounds, MouseButton, RenderImage, ScrollHandle, Task, deferred, relative};

use super::menu::{Item, Overlay};
use super::*;
use crate::icons::{Icon, icon};
use crate::kit::{self, Look};
use crate::media::previews::Previews;
use crate::media::{CaptureChoice, CaptureTarget, How, PART, Share, Tab};
use part::Take;
use settings::Number;

mod part;
mod settings;
mod strip;

/// A choice is at least and at most this wide; as many as fit stand side by side.
const CARD: (f32, f32) = (172., 340.);
const GAP: f32 = 8.;
/// So many of the choices have pictures.
const PICTURED: usize = 24;
/// How often it is looked whether something came or went.
const LOOK: Duration = Duration::from_secs(3);
const TABS: [(Tab, Icon, Msg, &str); 4] = [
    (Tab::Screens, Icon::Screen, Msg::ShareScreens, "screens"),
    (Tab::Programs, Icon::Grid, Msg::SharePrograms, "programs"),
    (Tab::Windows, Icon::Box, Msg::ShareWindows, "windows"),
    (Tab::Cameras, Icon::Video, Msg::ShareCameras, "cameras"),
];

pub(crate) struct Picker {
    tab: Tab,
    chosen: Option<CaptureTarget>,
    part: Option<[u16; 4]>,
    /// What the part is held to, wide and high.
    shape: Option<(u32, u32)>,
    /// How a part is being changed.
    take: Option<Take>,
    /// The number that is being typed.
    typing: Option<Number>,
    /// Whether the large picture has all the room.
    large: bool,
    /// Whether the kinds of sources are open, where there is no room for them side by side.
    tabs_open: bool,
    /// Where there is little room: whether the sources are shown, or what was chosen of them.
    listing: bool,
    /// Whether there was little room when it was drawn last.
    narrow: Cell<bool>,
    /// Where the kinds of sources were drawn last.
    tabs_place: Rc<Cell<Bounds<Pixels>>>,
    /// Whether the border between the list and the picture is held.
    split: bool,
    /// Where the window for choosing was drawn last.
    frame: Rc<Cell<Bounds<Pixels>>>,
    /// Where the large picture was drawn last.
    place: Rc<Cell<Bounds<Pixels>>>,
    /// How many choices stand side by side.
    columns: Cell<usize>,
    /// How high a row of them is.
    card_high: Cell<f32>,
    scrolls: [ScrollHandle; 2],
    /// Whether the camera was switched on to look at it.
    looking: bool,
    previews: Previews,
    painted: BTreeMap<String, Arc<RenderImage>>,
    _news: [Task<()>; 2],
}

impl Picker {
    /// What the settings are for, also before anything is chosen.
    fn kind(&self) -> VideoKind {
        match (&self.chosen, self.tab) {
            (Some(target), _) => target.kind(),
            (None, Tab::Cameras) => VideoKind::Camera,
            _ => VideoKind::Screen,
        }
    }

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
        // What is shared already is where one begins.
        let running = self.state.capture_status.running.first();
        let running = running.map(|r| r.share.clone());
        let chosen = running.as_ref().map(|share| share.target.clone());
        let tab = chosen
            .clone()
            .map(|t| CaptureChoice::new(t, "", None).tab());
        if let Some(share) = &running
            && share.target.kind() == VideoKind::Screen
        {
            previews.show(Some(Share {
                part: None,
                ..share.clone()
            }));
        }
        self.shell.picker = Some(Picker {
            tab: tab.unwrap_or(Tab::Screens),
            chosen,
            part: running.and_then(|share| share.part),
            shape: None,
            take: None,
            typing: None,
            large: false,
            tabs_open: false,
            listing: true,
            narrow: Cell::new(false),
            tabs_place: Rc::default(),
            split: false,
            frame: Rc::default(),
            place: Rc::default(),
            columns: Cell::new(1),
            card_high: Cell::new(0.),
            scrolls: Default::default(),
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
    /// Where the share picker is drawn while it is open. It covers the window, so what is under it is not offered.
    pub(crate) fn picker_frame(&self) -> Option<Bounds<Pixels>> {
        let frame = self.shell.picker.as_ref()?.frame.get();
        (frame.size.width > px(0.) && frame.size.height > px(0.)).then_some(frame)
    }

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
        // Those in sight, and a row on each side. None where the sources are not shown at all.
        let hidden = picker.large || picker.narrow.get() && !picker.listing;
        let scroll = &picker.scrolls[0];
        let row = picker.card_high.get().max(1.);
        let above = -f32::from(scroll.offset().y) / row;
        let seen = f32::from(scroll.bounds().size.height) / row;
        let columns = picker.columns.get();
        let first = (above.floor().max(1.) as usize - 1) * columns;
        let many = (seen.ceil() as usize + 3) * columns;
        let many = if hidden { 0 } else { many.min(PICTURED) };
        let wanted = shown.iter().skip(first).take(many);
        let wanted = wanted.map(|c| c.target.clone());
        picker.previews.want(wanted.collect());
        picker.forget(window);
        // What is gone cannot be chosen any more.
        let there = &self.state.capture_targets.choices;
        let gone = |t: &CaptureTarget| !there.is_empty() && !there.iter().any(|c| c.target == *t);
        if picker.chosen.as_ref().is_some_and(gone) {
            picker.chosen = None;
            picker.large = false;
            picker.previews.show(None);
        }
    }

    /// For the arrow keys: so many stand side by side.
    pub(super) fn share_columns(&self) -> usize {
        self.shell.picker.as_ref().map_or(1, |p| p.columns.get())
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
        if picker.chosen.as_ref() == Some(target) && picker.narrow.get() && picker.listing {
            picker.listing = false;
            return cx.notify();
        }
        picker.listing = false;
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
            how: self.possible(self.state.share_how, picker),
            part: picker.part,
            ..target.into()
        };
        // A camera is one at a time: the look at it ends before it is shared.
        picker.previews.show(None);
        self.act(move |s| s.start_capture(share), cx);
        self.close_overlay(window, cx);
    }

    fn choose_processing(
        &mut self,
        processing: bridge_voice::video::Processing,
        cx: &mut Context<Self>,
    ) {
        self.state.choose_processing(processing);
        cx.notify();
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
        // A very wide window has room for more beside each other, but nothing is torn apart.
        let most = (f32::from(room.width) * 0.72).clamp(1180., 1560.);
        let wide = px(most).min(room.width - px(24.));
        let high = px(800.).min(room.height - px(24.));
        let whole = f32::from(wide);
        let part = self.state.layout.share_side;
        let count = self.share_choices(cx).len();
        let side_wide = match beside {
            true => part.map_or_else(
                || whole - list_wide(count, whole) - 33.,
                |part| (whole * part / 100. - 33.).clamp(SIDE, whole - CARD.0 - 70.),
            ),
            false => whole - 32.,
        };
        picker.narrow.set(!beside);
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
        let tabs = self.share_tabs(picker, whole < TABS_ROOM, cx);
        let search = div()
            .flex()
            .flex_1()
            .min_w(px(120.))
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
            .items_center()
            .gap_1p5()
            .px_4()
            .py_3()
            .children(tabs)
            .child(search);

        let choices = self.share_choices(cx);
        let place = f32::from(wide) - if beside { side_wide + 33. } else { 0. } - 34.;
        let (columns, card) = cards(place, choices.len(), beside);
        picker.columns.set(columns);
        // The picture, two lines of a name and one below it.
        let words = f32::from(kit::text(kit::NOTE)) * 4.4 + 34.;
        picker.card_high.set(front_high(card) + words + GAP);
        // Made only where it is shown: what is made can be pressed.
        let grid = || {
            let cards = choices.iter().zip(items).enumerate();
            let cards = cards
                .map(|(at, (choice, item))| self.share_card(at, choice, item, card, window, cx));
            let none = choices
                .is_empty()
                .then(|| kit::nothing(Icon::Screen, i18n::t(Msg::ShareNothing), "").w_full());
            let errors = self.state.capture_targets.errors.iter();
            let errors = errors.chain(&self.state.capture_error);
            let errors = errors.map(|e| kit::quiet(e.clone()).text_color(theme::rgb(theme::BAD)));
            div()
                .flex()
                .flex_wrap()
                .content_start()
                .gap(px(GAP))
                .children(errors)
                .children(cards)
                .children(none)
        };
        let line = theme::rgb(theme::LINE);
        let body = if picker.large {
            let front = self.share_front(picker, (whole - 34., f32::from(high) - 240.), cx);
            div()
                .flex()
                .flex_col()
                .flex_1()
                .min_h_0()
                .p_4()
                .gap_3()
                .child(self.share_name(picker, cx))
                .border_t(kit::line())
                .border_color(line)
                .children(front.map(|front| div().flex().justify_center().child(front)))
        } else if beside {
            let side = self.share_side(picker, side_wide, cx);
            div()
                .flex()
                .flex_1()
                .min_h_0()
                .border_t(kit::line())
                .border_color(line)
                .child(scrolled("share-choices", &picker.scrolls[0], grid()).flex_1())
                .child(
                    scrolled("share-side", &picker.scrolls[1], side)
                        .flex_none()
                        .w(px(side_wide + 33.))
                        .border_l(kit::line())
                        .border_color(line)
                        .child(self.share_split(picker, (side_wide + 33.) / whole * 100., cx)),
                )
        } else {
            // One after the other: what there is, then what was chosen.
            let listing = picker.listing || picker.chosen.is_none();
            let (key, scroll, one) = match listing {
                true => ("share-choices", &picker.scrolls[0], grid()),
                false => {
                    let side = self.share_side(picker, side_wide, cx);
                    ("share-side", &picker.scrolls[1], side)
                }
            };
            scrolled(key, scroll, one)
                .flex_1()
                .border_t(kit::line())
                .border_color(line)
        };
        let window_of_it = kit::raised()
            .relative()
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
            .child(self.share_foot(picker, beside, cx));
        let frame = picker.frame.clone();
        let window_of_it = window_of_it
            .children(
                (whole < TABS_ROOM)
                    .then(|| self.share_tab_list(picker, cx))
                    .flatten(),
            )
            .child(
                gpui::canvas(move |bounds, _, _| frame.set(bounds), |_, _, _, _| {})
                    .absolute()
                    .inset_0(),
            )
            .on_mouse_move(cx.listener(|v, e: &gpui::MouseMoveEvent, _, cx| {
                v.move_split(
                    e.position.x,
                    e.pressed_button == Some(MouseButton::Left),
                    cx,
                )
            }));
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

    /// Screens, programs, windows, cameras: side by side, or one below the other after a press.
    fn share_tabs(&self, picker: &Picker, narrow: bool, cx: &Context<Self>) -> Vec<AnyElement> {
        if !narrow {
            return TABS
                .map(|tab| self.share_tab_button(picker, tab, cx))
                .into();
        }
        let now = TABS.into_iter().find(|(tab, ..)| *tab == picker.tab);
        let (tab, sign, msg, _) = now.expect("every kind has one");
        let name = i18n::tf(Msg::ShareTabs, &[("name", i18n::t(msg))]);
        let press = Press::new("share-tabs", name).on(picker.tabs_open);
        let look = tab_look(sign, msg, self.share_count(tab), true);
        let place = picker.tabs_place.clone();
        let look = look
            .child(icon(Icon::Down, 14., theme::rgb(theme::SIGN)))
            .child(
                gpui::canvas(move |bounds, _, _| place.set(bounds), |_, _, _, _| {})
                    .absolute()
                    .inset_0(),
            );
        let button = self.press(look, press, cx, |v, _, cx| {
            if let Some(picker) = &mut v.shell.picker {
                picker.tabs_open = !picker.tabs_open;
            }
            cx.notify();
        });
        vec![button.into_any_element()]
    }

    /// The kinds of sources below their button, over what else the window has.
    fn share_tab_list(&self, picker: &Picker, cx: &Context<Self>) -> Option<gpui::Div> {
        if !picker.tabs_open {
            return None;
        }
        let below = picker.tabs_place.get();
        let frame = picker.frame.get();
        let list = kit::raised()
            .absolute()
            .left(below.left() - frame.left())
            .top(below.bottom() - frame.top() + px(4.))
            .p_1()
            .flex()
            .flex_col()
            .items_start()
            .gap_1()
            .rounded(kit::corner(kit::SMALL))
            .occlude();
        Some(list.children(TABS.map(|tab| self.share_tab_button(picker, tab, cx))))
    }

    fn share_tab_button(
        &self,
        picker: &Picker,
        (tab, sign, msg, key): (Tab, Icon, Msg, &str),
        cx: &Context<Self>,
    ) -> AnyElement {
        let (count, on) = (self.share_count(tab), picker.tab == tab);
        let name = format!("{} ({count})", i18n::t(msg));
        let press = Press::new(format!("share-tab-{key}"), name).on(on);
        let look = tab_look(sign, msg, count, on);
        self.press(look, press, cx, move |v, _, cx| v.share_tab(tab, cx))
            .into_any_element()
    }

    fn share_count(&self, tab: Tab) -> usize {
        let all = self.state.capture_targets.choices.iter();
        all.filter(|c| c.tab() == tab).count()
    }

    fn share_tab(&mut self, tab: Tab, cx: &mut Context<Self>) {
        if let Some(picker) = &mut self.shell.picker {
            picker.tab = tab;
            picker.tabs_open = false;
            picker.listing = true;
            picker.large = false;
            picker.looking = false;
            picker.chosen = None;
            picker.part = None;
            picker.previews.show(None);
        }
        self.shell.overlay_at = 0;
        cx.notify();
    }

    /// The border between the list and the picture. `now`: how much the right side has, in percent.
    fn share_split(&self, picker: &Picker, now: f32, cx: &Context<Self>) -> impl IntoElement {
        let (least, most) = crate::layout::SHARE_SIDE;
        let press = Press::new("share-split", i18n::t(Msg::ShareSplit)).slides(
            [now, least, most, 2.],
            format!("% {now:.0}"),
            move |v, by, cx| {
                let next = now - by as f32 * 2.;
                v.state.arrange(|l| l.share_side = Some(next));
                cx.notify();
            },
        );
        let edge = theme::rgb(theme::CHOSEN_EDGE);
        let look = div()
            .absolute()
            .top_0()
            .bottom_0()
            .left(px(-4.))
            .w(px(7.))
            .cursor_col_resize()
            .hover(|d| d.bg(edge))
            .when(picker.split, |d| d.bg(edge));
        // What `press` makes is placed in the flow; this one lies on the line.
        self.press(look, press, cx, |_, _, _| {})
            .absolute()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|v, _, _, cx| {
                    if let Some(picker) = &mut v.shell.picker {
                        picker.split = true;
                    }
                    cx.stop_propagation();
                    cx.notify();
                }),
            )
    }

    fn move_split(&mut self, to: Pixels, held: bool, cx: &mut Context<Self>) {
        let Some(picker) = self.shell.picker.as_mut().filter(|p| p.split) else {
            return;
        };
        if !held {
            picker.split = false;
            // It is kept once, when it is let go.
            self.state.arrange(|_| {});
            return cx.notify();
        }
        let frame = picker.frame.get();
        if frame.size.width > px(0.) {
            let part = (frame.right() - to) / frame.size.width * 100.;
            let (least, most) = crate::layout::SHARE_SIDE;
            self.state.layout.share_side = Some(part.clamp(least, most));
        }
        cx.notify();
    }

    fn share_card(
        &self,
        at: usize,
        choice: &CaptureChoice,
        item: &Item,
        wide: f32,
        window: &Window,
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
            .h(px(front_high(wide)))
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
        let kind = match choice.tab() {
            Tab::Screens => Msg::KindScreen,
            Tab::Programs => Msg::KindProgram,
            Tab::Windows => Msg::KindWindow,
            Tab::Cameras => Msg::KindCamera,
        };
        let below = [
            Some(i18n::t(kind).to_string()),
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
            .w(px(wide))
            .rounded(kit::corner(kit::SMALL))
            .border_2()
            .border_color(theme::rgb(edge))
            .when(on, |d| d.bg(theme::rgb(theme::BUTTON)))
            .hover(|d| d.bg(theme::rgb(theme::BUTTON)))
            .child(front)
            .child(
                div()
                    .flex()
                    .items_start()
                    .gap_1p5()
                    .min_w_0()
                    .child(sign(16.))
                    .child(div().flex_1().min_w_0().overflow_hidden().child(two_lines(
                        &choice.name,
                        wide - 46.,
                        window,
                    ))),
            )
            .child(kit::quiet(below.clone()).text_size(kit::text(kit::CAPTION)));
        let name = match below.is_empty() {
            true => choice.name.clone(),
            false => format!("{}, {below}", choice.name),
        };
        let press = Press::new(item.key.clone(), name).on(on);
        let whole = choice.name.clone();
        self.press(look, press, cx, move |v, w, cx| v.run_overlay(at, w, cx))
            .tooltip(move |_, cx| Hint::show(whole.clone(), cx))
    }

    /// The chosen one as it moves, no larger than this. Of a whole screen a part is chosen in it.
    fn share_front(
        &self,
        picker: &Picker,
        (most_wide, most_high): (f32, f32),
        cx: &Context<Self>,
    ) -> Option<gpui::Stateful<gpui::Div>> {
        let there = &self.state.capture_targets.choices;
        let chosen = picker.chosen.as_ref()?;
        let choice = there.iter().find(|c| c.target == *chosen)?;
        let camera = choice.target.kind() == VideoKind::Camera;
        let whole = self.chosen_size();
        let shape = whole.1 as f32 / whole.0.max(1) as f32;
        let high = (most_wide * shape).clamp(80., most_high.max(80.));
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
        let exact = choice.whole_screen();
        let wide = if exact {
            (high / shape).min(most_wide)
        } else {
            most_wide
        };
        let place = picker.place.clone();
        let front = div()
            .relative()
            .flex_none()
            .w(px(wide))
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
        let front = match exact {
            true => self.part_over(front, picker.part, cx),
            false => front.id("share-front"),
        };
        Some(front)
    }

    /// What it is called, all of it, and the button that gives the picture all the room.
    fn share_name(&self, picker: &Picker, cx: &Context<Self>) -> gpui::Div {
        let mut there = self.state.capture_targets.choices.iter();
        let choice = picker
            .chosen
            .as_ref()
            .and_then(|t| there.find(|c| c.target == *t));
        let large = picker.large;
        let msg = if large {
            Msg::PreviewSmall
        } else {
            Msg::PreviewLarge
        };
        let press = Press::new("share-large", i18n::t(msg)).on(large);
        let button = self.press(
            kit::button(i18n::t(msg), Look::Soft),
            press,
            cx,
            |v, _, cx| {
                if let Some(picker) = &mut v.shell.picker {
                    picker.large = !picker.large;
                }
                cx.notify();
            },
        );
        let name = choice.map_or(String::new(), |c| c.name.clone());
        let back = (picker.narrow.get() && !large).then(|| {
            let words = i18n::t(Msg::ShareSources);
            let look = kit::button("", Look::Soft).gap_1();
            let look = look
                .child(icon(Icon::Left, 14., theme::rgb(theme::SIGN)))
                .child(words);
            self.press(look, Press::new("share-back", words), cx, |v, _, cx| {
                if let Some(picker) = &mut v.shell.picker {
                    picker.listing = true;
                }
                cx.notify();
            })
            .flex_none()
        });
        let name = div().min_w_0().line_clamp(2).text_ellipsis().child(name);
        let row = div().flex().flex_none().items_center().gap_2();
        match back {
            // The name has a line of its own where there is little room.
            Some(back) => {
                let row = row.justify_between().child(back).child(button.flex_none());
                div().flex().flex_col().gap_2().child(row).child(name)
            }
            None => row.child(name.flex_1()).child(button.flex_none()),
        }
    }

    /// The chosen one, and how it is shared.
    fn share_side(&self, picker: &Picker, side: f32, cx: &Context<Self>) -> gpui::Div {
        let column = div().flex().flex_col().gap_3();
        let there = &self.state.capture_targets.choices;
        let chosen = picker.chosen.as_ref();
        let Some(choice) = chosen.and_then(|t| there.iter().find(|c| c.target == *t)) else {
            let hint = div()
                .flex()
                .items_start()
                .gap_2()
                .p_3()
                .rounded(kit::corner(kit::SMALL))
                .bg(theme::rgb(theme::FIELD))
                .child(icon(Icon::Info, 16., theme::rgb(theme::MUTED)))
                .child(kit::quiet(i18n::t(Msg::SharePick)).flex_1().min_w_0());
            // How it will be shared can be said before.
            let settings = self.share_settings(picker, picker.kind(), None, side, cx);
            return column.child(hint).child(settings);
        };
        if let Some(why) = self.asks_itself(&choice.target) {
            return column.child(kit::quiet(i18n::t(why)));
        }
        let kind = choice.target.kind();
        let camera = kind == VideoKind::Camera;
        let look = (camera && picker.looking).then(|| {
            let words = i18n::t(Msg::CameraStop);
            let press = Press::new("share-look", words);
            self.press(kit::button(words, Look::Soft), press, cx, |v, _, cx| {
                v.look_at_camera(cx)
            })
        });
        let note = match choice.leaves_out() {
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
        let region = choice
            .whole_screen()
            .then(|| self.part_group(picker.part, self.chosen_size(), cx));
        let shapes = choice
            .whole_screen()
            .then(|| self.shape_row(picker.part, self.chosen_size(), cx));
        let ticks = self.share_ticks(choice, cx);
        let (wide, high) = self.chosen_size();
        let shape = high as f32 / wide.max(1) as f32;
        // As large as it can be with what belongs to it beside it; with that below, not so large
        // that one has to scroll for it.
        let beside = (side - BESIDE - 1.) * shape;
        let most = if beside >= 170. {
            beside.min(320.)
        } else {
            220.
        };
        // And never more than half of what there is to see at once.
        let most = most.min((picker.scrolls[1].bounds().size.height / px(2.)).max(150.));
        let front = self.share_front(picker, (side, most), cx);
        let front_wide = (most / shape).min(side);
        // Something upright leaves all the room beside it.
        let upright = shape > 1. && side - front_wide >= BESIDE;
        let room = if upright {
            side - front_wide - 16.
        } else {
            side
        };
        let settings = self.share_settings(picker, kind, Some(choice), room, cx);
        let about_it = picker.previews.about().map(|msg| {
            kit::quiet(i18n::t(msg))
                .text_size(kit::text(kit::CAPTION))
                .text_color(theme::rgb(theme::WARN))
        });
        // Beside the picture is room for what belongs to it, or it is below.
        if side - front_wide >= BESIDE {
            let front = front.map(|front| {
                let front = front.w(px(front_wide));
                let column = div().flex().flex_none().flex_col().gap_2();
                column.w(px(front_wide)).child(front).children(shapes)
            });
            let about = div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .gap_3()
                .child(self.share_name(picker, cx))
                .children(look)
                .children(about_it)
                .children(region)
                .child(ticks);
            let (about, below) = match upright {
                true => (about.child(settings), None),
                false => (about, Some(settings)),
            };
            return column
                .child(
                    div()
                        .flex()
                        .items_start()
                        .gap_4()
                        .children(front)
                        .child(about),
                )
                .children(below)
                .children(note);
        }
        column
            .child(self.share_name(picker, cx))
            .children(front)
            .children(shapes)
            .children(about_it)
            .children(look)
            .children(region)
            .child(ticks)
            .child(settings)
            .children(note)
    }

    /// The buttons that start it and that end the choosing stay in sight, however small the window is.
    fn share_foot(&self, picker: &Picker, beside: bool, cx: &Context<Self>) -> gpui::Div {
        let target = picker.chosen.as_ref();
        let status = &self.state.capture_status;
        let msg = match target {
            Some(t) if self.asks_itself(t) == Some(Msg::ScreenNotAllowed) => Msg::ShareAsk,
            Some(t)
                if status
                    .running(t.kind())
                    .is_some_and(|r| r.share.target == *t) =>
            {
                Msg::ShareApply
            }
            Some(t) if status.active(t.kind()) => Msg::ShareInstead,
            _ => Msg::ShareNow,
        };
        let look = kit::button(i18n::t(msg), Look::Primary).min_h(px(34.));
        let missing = target
            .is_none()
            .then(|| i18n::t(Msg::SharePick).to_string());
        let press = Press::new("share-start", i18n::t(msg)).cannot(missing);
        let start = self.press(look, press, cx, |v, w, cx| v.start_share(w, cx));
        let words = i18n::t(Msg::ShareCancel);
        let look = kit::button(words, Look::Soft).min_h(px(34.));
        let press = Press::new("share-cancel", words);
        let cancel = self.press(look, press, cx, |v, w, cx| v.close_overlay(w, cx));
        let summary = self.share_summary(picker).map(|lines| {
            let whole = SharedString::from(lines.join("\n"));
            let lines = lines.into_iter().enumerate().map(|(at, line)| {
                let color = if at == 0 { theme::TEXT } else { theme::MUTED };
                // Nothing of it is cut off: it goes on in the next line.
                div().text_color(theme::rgb(color)).child(line)
            });
            div()
                .id("share-summary")
                .min_w_0()
                .when(beside, |d| d.flex_1())
                .text_size(kit::text(kit::CAPTION))
                .children(lines)
                .tooltip(move |_, cx| Hint::show(whole.clone(), cx))
        });
        let buttons = div()
            .flex()
            .flex_none()
            .justify_end()
            .gap_2()
            .child(cancel)
            .child(start);
        div()
            .flex()
            .flex_none()
            .map(|d| match beside {
                true => d.items_center().justify_end(),
                false => d.flex_col(),
            })
            .gap_2()
            .px_4()
            .py_3()
            .border_t(kit::line())
            .border_color(theme::rgb(theme::LINE))
            .children(summary)
            .child(buttons)
    }

    /// Escape goes one step back. Whether there was one.
    pub(super) fn share_step_back(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.typed_number(false, window, cx) {
            return true;
        }
        let Some(picker) = &mut self.shell.picker else {
            return false;
        };
        let back = [&mut picker.large, &mut picker.tabs_open];
        let open = back.into_iter().find(|open| **open);
        let was = open.map(|open| *open = false).is_some();
        if was {
            cx.notify();
        }
        was
    }
}

/// Narrower than this the kinds of sources do not fit beside the search.
const TABS_ROOM: f32 = 700.;

fn tab_look(sign: Icon, name: Msg, count: usize, on: bool) -> gpui::Div {
    let count = div()
        .text_color(theme::rgb(theme::MUTED))
        .child(count.to_string());
    kit::chip("", on)
        .flex_none()
        .gap_1p5()
        .pl_1()
        .child(icon(sign, 14., theme::rgb(theme::SIGN)))
        .child(i18n::t(name))
        .child(count)
}

/// How wide the large picture and what stands below it are.
const SIDE: f32 = 300.;
/// From here on the settings stand in two columns.
const ROOMY: f32 = 560.;

/// As much of a name as two lines hold, and a sign where that is not all.
fn two_lines(name: &str, wide: f32, window: &Window) -> String {
    let font = window.text_style().font();
    let system = window.text_system();
    let mut wrapper = system.line_wrapper(font, kit::text(kit::NOTE));
    let mut lines = |text: &str| {
        let text = [gpui::LineFragment::text(text)];
        wrapper.wrap_line(&text, px(wide)).count() + 1
    };
    if lines(name) <= 2 {
        return name.into();
    }
    // Found by halves: a title can be very long.
    let ends: Vec<_> = name.char_indices().map(|(at, _)| at).collect();
    let short = |end: usize| format!("{}…", name[..ends[end]].trim_end());
    let (mut fits, mut not) = (0, ends.len() - 1);
    while not - fits > 1 {
        let middle = (fits + not) / 2;
        match lines(&short(middle)) <= 2 {
            true => fits = middle,
            false => not = middle,
        }
    }
    short(fits)
}

/// So much room beside the picture is enough for what belongs to it.
const BESIDE: f32 = 270.;
/// How wide a choice is where the list is made for them.
const CHOICE: f32 = 236.;

/// How wide the list is made for so many: no wider than they need, up to four side by side, and what
/// is chosen keeps its room.
fn list_wide(count: usize, whole: f32) -> f32 {
    let columns = count.div_ceil(3).clamp(1, 4) as f32;
    let wide = columns * (CHOICE + GAP) - GAP + 34.;
    wide.min(whole - SIDE - 33.).max(CARD.0 + 34.)
}

fn front_high(card: f32) -> f32 {
    ((card - 16.) * 0.6).min(150.)
}

/// How many stand side by side in this much room, and how wide each is.
fn cards(room: f32, count: usize, beside: bool) -> (usize, f32) {
    // Alone in a narrow window one is not made as wide as it.
    let most = if beside { CARD.1 } else { CHOICE };
    let fit = ((room + GAP) / (CARD.0 + GAP)).floor().max(1.) as usize;
    let columns = fit.min(count.max(1));
    let wide = (room + GAP) / columns as f32 - GAP;
    (columns, wide.min(most).floor())
}

/// Something that scrolls and shows that there is more.
fn scrolled(id: &'static str, scroll: &ScrollHandle, inside: gpui::Div) -> gpui::Div {
    let high = f32::from(scroll.bounds().size.height);
    let more = f32::from(scroll.max_offset().height);
    let thumb = (more > 1. && high > 1.).then(|| {
        let part = (high / (high + more)).max(0.1);
        let at = (-f32::from(scroll.offset().y) / more).clamp(0., 1.) * (1. - part);
        div()
            .absolute()
            .right(px(3.))
            .top(relative(at))
            .h(relative(part))
            .w(px(4.))
            .rounded(px(2.))
            .bg(theme::rgb(theme::EDGE))
    });
    div()
        .relative()
        .min_w_0()
        .min_h_0()
        .flex()
        .flex_col()
        .child(
            div()
                .id(id)
                .flex_1()
                .min_h_0()
                .overflow_y_scroll()
                .track_scroll(scroll)
                .p_4()
                .child(inside),
        )
        .children(thumb)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn as_many_choices_as_fit_stand_side_by_side() {
        for room in [250., 500., 760., 1100.] {
            for count in [0, 1, 2, 5, 40] {
                let (columns, wide) = cards(room, count, true);
                let all = columns as f32 * (wide + GAP) - GAP;
                assert!(all <= room, "{count} in {room}");
                assert!(wide >= CARD.0, "{count} in {room}");
            }
        }
        assert_eq!(cards(760., 1, true), (1, CARD.1));
        assert_eq!(cards(760., 9, true).0, 4);
    }

    #[test]
    fn the_list_takes_only_what_its_choices_need() {
        assert!(list_wide(1, 1180.) < 1180. * 0.3);
        for count in [0, 1, 4, 9, 60] {
            for whole in [736., 976., 1180.] {
                let list = list_wide(count, whole);
                let side = whole - list - 33.;
                assert!(side >= SIDE - 1., "{count} in {whole}");
                assert!(
                    cards(list - 34., count, true).1 >= CARD.0,
                    "{count} in {whole}"
                );
            }
        }
    }
}
