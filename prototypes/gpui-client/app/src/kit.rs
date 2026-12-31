//! The parts every screen is made of, so that the same thing looks and answers the same everywhere.
//!
//! Colours come from `theme`, pictures from `icons`; whatever is pressed still goes through
//! `ClientView::press`, which adds the keyboard and assistive technology.

use gpui::{
    Animation, AnimationExt, AnyElement, BoxShadow, Context, Div, FontWeight, Pixels, Rgba,
    SharedString, Stateful, Window, div, hsla, point, prelude::*, px,
};

use crate::appearance::{self, Dial, Pick};
use crate::icons::{Icon, icon};
use crate::press::Press;
use crate::theme::{self, Paint};
use crate::ui::{ClientView, Hint};

// Corners.
pub const SMALL: f32 = 6.;
pub const ROUND: f32 = 8.;
pub const CARD: f32 = 12.;

// Sizes of text. At 95 % each of them is what it was before 2027, to the pixel: the arrangement
// "original" is that.
/// On a badge.
pub const TINY: f32 = 11.;
pub const CAPTION: f32 = 12.;
pub const LABEL: f32 = 13.;
/// In panels.
pub const NOTE: f32 = 14.;
/// In lists one goes through.
pub const BODY: f32 = 15.;
/// What people write.
pub const WORDS: f32 = 16.;
pub const TITLE: f32 = 17.;
/// A face that is a sign of its own.
pub const EMOJI: f32 = 21.;
pub const HEADLINE: f32 = 23.;

/// A size of text, as large as the person wants it.
pub fn text(size: f32) -> Pixels {
    px((size * appearance::dial(Dial::TEXT) / 100.).round())
}

/// A corner, as round as the person wants it.
pub fn corner(radius: f32) -> Pixels {
    px((radius * appearance::dial(Dial::CORNER) / 100.).round())
}

/// The line between the parts of the window.
pub fn line() -> Pixels {
    px(appearance::dial(Dial::BORDER))
}

/// The ground of a part of the window: what is behind the window may shine through.
pub fn ground(paint: Paint) -> Rgba {
    Rgba {
        a: appearance::panels_alpha(),
        ..theme::rgb(paint)
    }
}

/// Whether the frame of the window is drawn as it was before there was another.
pub fn original() -> bool {
    appearance::picked(Pick::FRAME) == "original"
}

/// Under what is chosen in a list of places.
pub fn chosen_line() -> Rgba {
    match original() {
        true => theme::rgb(theme::BUTTON),
        false => Rgba {
            a: 0.34,
            ..theme::rgb(theme::CHOSEN)
        },
    }
}

/// Around where one writes. Seen, but not louder than what is written.
pub fn focus_line() -> Rgba {
    let mut color = theme::rgb(theme::CHOSEN_EDGE);
    if !theme::high_contrast() {
        color.a = 0.75;
    }
    color
}

/// How much a button wants to be seen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Look {
    /// One among many.
    Soft,
    /// The thing to do here.
    Primary,
    /// Begins a conversation.
    Go,
    /// Cannot be undone.
    Danger,
}

/// Names and headings, in their font.
pub fn headline(el: Div) -> Div {
    match &appearance::worn().fonts[2] {
        Some(font) => el.font_family(font.clone()),
        None => el,
    }
}

/// The body of a button with words. Give it to `ClientView::press`.
pub fn button(label: impl Into<SharedString>, look: Look) -> Div {
    plate(look).child(label.into())
}

/// The same without its words.
pub fn plate(look: Look) -> Div {
    let (ground, over) = match look {
        Look::Soft => (theme::BUTTON, theme::EDGE),
        Look::Primary => (theme::CHOSEN, theme::MARKED),
        Look::Go => (theme::GO, theme::GOOD_BACK),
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
        .rounded(corner(SMALL))
        .bg(theme::rgb(ground))
        .hover(|d| d.bg(theme::rgb(over)))
        .text_size(text(LABEL))
        .font_weight(FontWeight::MEDIUM)
}

/// One of several choices, or something that is on or off.
pub fn chip(label: impl Into<SharedString>, on: bool) -> Div {
    div()
        .flex()
        // A long name goes on in the next line.
        .max_w_full()
        .items_center()
        .min_h(px(26.))
        .px_2p5()
        .rounded(corner(13.))
        .bg(theme::rgb(if on { theme::CHOSEN } else { theme::BUTTON }))
        .when(!on, |d| d.hover(|d| d.bg(theme::rgb(theme::EDGE))))
        // Seen where it has an edge, as every button has.
        .when(on, |d| d.border_color(theme::rgb(theme::CHOSEN_EDGE)))
        .text_size(text(LABEL))
        .child(div().min_w_0().child(label.into()))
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

/// Whether somebody is there. Told apart by shape, not only by colour: full, a crescent, with a bar, an empty ring.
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
        .relative()
        .children(match status {
            "online" => None,
            "idle" => Some(
                cut()
                    .top(px(-1.))
                    .left(px(-1.))
                    .size(px(5.))
                    .rounded(px(3.)),
            ),
            "dnd" => Some(cut().top(px(3.)).left(px(1.5)).w(px(5.)).h(px(2.))),
            _ => Some(cut().top(px(2.)).left(px(2.)).size(px(4.)).rounded(px(2.))),
        })
}

/// Taken out of the dot of a presence.
fn cut() -> Div {
    div().absolute().bg(theme::rgb(theme::PANEL))
}

/// The words above a group of things.
pub fn overline(words: impl Into<SharedString>) -> Div {
    let words = words.into();
    div()
        .relative()
        .text_size(text(CAPTION))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(theme::rgb(theme::MUTED))
        .child(crate::a11y::said(true, &words))
        .child(words)
}

/// One thing of a list, or what belongs together in a panel.
pub fn card() -> Div {
    div()
        .flex_none()
        .p_3()
        .flex()
        .flex_col()
        .gap_1p5()
        .rounded(corner(ROUND))
        .bg(theme::rgb(theme::RAISED))
}

/// The name of something.
pub fn strong(words: impl Into<SharedString>) -> Div {
    div()
        .min_w_0()
        .truncate()
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(theme::rgb(theme::STRONG))
        .child(words.into())
}

/// The name of a card, on a line of its own.
pub fn title(words: impl Into<SharedString>) -> Div {
    let words = words.into();
    div()
        .relative()
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(theme::rgb(theme::STRONG))
        .child(crate::a11y::said(true, &words))
        .child(words)
}

/// What is said about it.
pub fn quiet(words: impl Into<SharedString>) -> Div {
    let words = words.into();
    div()
        .relative()
        .text_size(text(LABEL))
        .text_color(theme::rgb(theme::MUTED))
        .child(crate::a11y::said(false, &words))
        .child(words)
}

/// Something that is on or off, with its name.
pub fn tick(label: impl Into<SharedString>, on: bool) -> Div {
    let mark = div()
        .flex_none()
        .size(px(18.))
        .flex()
        .items_center()
        .justify_center()
        .rounded(corner(SMALL).min(px(6.)))
        .border(line().max(px(1.)))
        .border_color(theme::rgb(if on {
            theme::CHOSEN_EDGE
        } else {
            theme::MUTED
        }))
        .when(on, |d| {
            d.bg(theme::rgb(theme::CHOSEN))
                .child(icon(Icon::Check, 13., theme::rgb(theme::STRONG)))
        });
    div()
        .flex()
        .items_center()
        .gap_2()
        .min_h(px(28.))
        .px_1()
        .rounded(corner(SMALL))
        .hover(|d| d.bg(theme::rgb(theme::BUTTON)))
        .child(mark)
        .child(div().min_w_0().child(label.into()))
}

/// Something people do together, above the conversation. `end` stands at the end of its title.
pub fn scene(
    id: &'static str,
    sign: Icon,
    title: impl Into<SharedString>,
    end: Option<AnyElement>,
) -> Stateful<Div> {
    let words = div()
        .flex_1()
        .min_w_0()
        .truncate()
        .text_size(text(TITLE))
        .font_weight(FontWeight::SEMIBOLD)
        .child(title.into());
    let head = div()
        .flex()
        .items_center()
        .gap_2()
        .child(icon(sign, 20., theme::rgb(theme::SIGN)))
        .child(headline(words))
        .children(end);
    div()
        .id(id)
        .flex()
        .flex_col()
        .gap_2()
        .mx_4()
        .my_2()
        .p_3()
        .rounded(corner(CARD))
        .bg(theme::rgb(theme::PANEL))
        .border(line().max(px(1.)))
        .border_color(theme::rgb(theme::EDGE))
        .text_size(text(NOTE))
        .child(head)
}

/// What lies above everything else: menus, dialogs.
pub fn raised() -> Div {
    let depth = appearance::dial(Dial::SHADOW) / 100.;
    let shade = |alpha: f32, y, blur| BoxShadow {
        color: hsla(0., 0., 0., (alpha * depth).min(0.9)),
        offset: point(px(0.), px(y)),
        blur_radius: px(blur),
        spread_radius: px(0.),
    };
    div()
        .bg(theme::rgb(theme::MENU))
        .border(line().max(px(1.)))
        .border_color(theme::rgb(theme::EDGE))
        .rounded(corner(ROUND))
        .when(depth > 0., |d| {
            d.shadow(vec![shade(0.28, 8., 24.), shade(0.18, 2., 6.)])
        })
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
pub fn appear(what: Div, id: &'static str) -> AnyElement {
    if appearance::calm() {
        return what.into_any_element();
    }
    let length = 0.11 / (appearance::dial(Dial::SPEED) / 100.);
    let motion = Animation::new(std::time::Duration::from_secs_f32(length));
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
        let color = if on { theme::STRONG } else { theme::SIGN };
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
            .rounded(corner(SMALL))
            .when(on, |d| d.bg(theme::rgb(theme::BUTTON)))
            .hover(|d| d.bg(theme::rgb(theme::BUTTON)))
            .child(icon(sign, 19., theme::rgb(color)));
        self.press(look, press, cx, run)
            .tooltip(move |_, cx| Hint::show(name.clone(), cx))
    }
}
