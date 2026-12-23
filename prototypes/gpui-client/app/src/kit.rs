//! The parts every screen is made of, so that the same thing looks and answers the same everywhere.
//!
//! Colours come from `theme`, pictures from `icons`; whatever is pressed still goes through
//! `ClientView::press`, which adds the keyboard and assistive technology.

use std::sync::atomic::{AtomicU32, Ordering};

use gpui::{
    Animation, AnimationExt, AnyElement, BoxShadow, Context, Div, FontWeight, Pixels, SharedString,
    Stateful, Window, div, hsla, point, prelude::*, px,
};

use crate::icons::{Icon, icon};
use crate::press::Press;
use crate::theme::{self, Paint};
use crate::ui::{ClientView, Hint};

// Corners.
pub const SMALL: f32 = 6.;
pub const ROUND: f32 = 8.;
pub const CARD: f32 = 12.;

// Sizes of text.
pub const CAPTION: f32 = 11.;
pub const LABEL: f32 = 12.;
pub const BODY: f32 = 14.;
pub const TITLE: f32 = 16.;
pub const HEADLINE: f32 = 22.;

/// Percent.
static TEXT_SCALE: AtomicU32 = AtomicU32::new(100);
pub const TEXT_SCALES: [u32; 4] = [90, 100, 115, 130];

pub fn set_text_scale(percent: u32) {
    TEXT_SCALE.store(percent, Ordering::Relaxed);
}

/// A size of text, as large as the person wants it.
pub fn text(size: f32) -> Pixels {
    px((size * TEXT_SCALE.load(Ordering::Relaxed) as f32 / 100.).round())
}

/// How much a button wants to be seen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Look {
    /// One among many.
    Soft,
    /// The thing to do here.
    Primary,
    /// Cannot be undone.
    Danger,
}

/// The body of a button with words. Give it to `ClientView::press`.
pub fn button(label: impl Into<SharedString>, look: Look) -> Div {
    let (ground, over) = match look {
        Look::Soft => (theme::BUTTON, theme::EDGE),
        Look::Primary => (theme::CHOSEN, theme::MARKED),
        Look::Danger => (theme::STOP, theme::DANGER),
    };
    div()
        .flex()
        .items_center()
        .justify_center()
        .gap_1()
        .min_h(px(28.))
        .px_3()
        .py_0p5()
        .rounded(px(SMALL))
        .bg(theme::rgb(ground))
        .hover(|d| d.bg(theme::rgb(over)))
        .text_size(text(LABEL))
        .font_weight(FontWeight::MEDIUM)
        .child(label.into())
}

/// One of several choices, or something that is on or off.
pub fn chip(label: impl Into<SharedString>, on: bool) -> Div {
    div()
        .flex()
        .items_center()
        .min_h(px(26.))
        .px_2p5()
        .rounded(px(13.))
        .bg(theme::rgb(if on { theme::CHOSEN } else { theme::BUTTON }))
        .when(!on, |d| d.hover(|d| d.bg(theme::rgb(theme::EDGE))))
        .text_size(text(LABEL))
        .child(label.into())
}

/// How many wait.
pub fn count(n: usize, ground: Paint, words: Paint) -> Div {
    let shown = if n > 99 { "99+".into() } else { n.to_string() };
    div()
        .flex()
        .flex_none()
        .items_center()
        .justify_center()
        .h(px(18.))
        .min_w(px(18.))
        .px(px(5.))
        .rounded(px(9.))
        .bg(theme::rgb(ground))
        .text_color(theme::rgb(words))
        .text_size(text(CAPTION))
        .font_weight(FontWeight::SEMIBOLD)
        .child(shown)
}

/// Whether somebody is there.
pub fn presence(status: &str) -> Div {
    let color = match status {
        "online" => theme::LIVE,
        "idle" => theme::NOTICE,
        "dnd" => theme::BADGE,
        _ => theme::FAINT,
    };
    div()
        .size(px(12.))
        .rounded(px(6.))
        .border_2()
        .border_color(theme::rgb(theme::PANEL))
        .bg(theme::rgb(color))
}

/// The words above a group of things.
pub fn overline(words: impl Into<SharedString>) -> Div {
    div()
        .text_size(text(CAPTION))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(theme::rgb(theme::MUTED))
        .child(words.into())
}

/// What lies above everything else: menus, dialogs.
pub fn raised() -> Div {
    let shade = |alpha, y, blur| BoxShadow {
        color: hsla(0., 0., 0., alpha),
        offset: point(px(0.), px(y)),
        blur_radius: px(blur),
        spread_radius: px(0.),
    };
    div()
        .bg(theme::rgb(theme::PANEL))
        .border_1()
        .border_color(theme::rgb(theme::EDGE))
        .rounded(px(ROUND))
        .shadow(vec![shade(0.28, 8., 24.), shade(0.18, 2., 6.)])
}

/// Says that there is nothing here, and what one can do about it.
pub fn nothing(sign: Icon, title: impl Into<SharedString>, hint: impl Into<SharedString>) -> Div {
    div()
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap_2()
        .p_4()
        .child(
            div()
                .size(px(56.))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(28.))
                .bg(theme::rgb(theme::RAISED))
                .child(icon(sign, 26., theme::rgb(theme::CHOSEN_EDGE))),
        )
        .child(
            div()
                .text_size(text(TITLE))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(theme::rgb(theme::STRONG))
                .child(title.into()),
        )
        .child(
            div()
                .text_size(text(LABEL))
                .text_color(theme::rgb(theme::MUTED))
                .child(hint.into()),
        )
}

/// Comes into sight, unless the person wants things to stay calm.
pub fn appear(what: Div, id: &'static str, calm: bool) -> AnyElement {
    if calm {
        return what.into_any_element();
    }
    let motion = Animation::new(std::time::Duration::from_millis(110));
    what.with_animation(id, motion, |d, at| d.opacity(at))
        .into_any_element()
}

impl ClientView {
    /// A button that is only a picture. Its name appears next to the mouse, and is read aloud.
    pub(crate) fn icon_button(
        &self,
        press: Press,
        sign: Icon,
        on: bool,
        cx: &Context<Self>,
        run: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> Stateful<Div> {
        let color = if on { theme::STRONG } else { theme::MUTED };
        self.signed_button(press, sign, color, on, cx, run)
    }

    pub(crate) fn signed_button(
        &self,
        press: Press,
        sign: Icon,
        color: Paint,
        on: bool,
        cx: &Context<Self>,
        run: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> Stateful<Div> {
        let name = press.name().to_string();
        let look = div()
            .flex()
            .flex_none()
            .items_center()
            .justify_center()
            .size(px(32.))
            .rounded(px(SMALL))
            .when(on, |d| d.bg(theme::rgb(theme::BUTTON)))
            .hover(|d| d.bg(theme::rgb(theme::BUTTON)))
            .child(icon(sign, 19., theme::rgb(color)));
        self.press(look, press, cx, run)
            .tooltip(move |_, cx| Hint::show(name.clone(), cx))
    }
}
