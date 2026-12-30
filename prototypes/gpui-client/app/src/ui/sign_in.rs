//! What is there before anybody is signed in: the form (which `forms` describes), the bridge, the
//! server it goes to, and language and theme, which somebody needs before they can read the rest.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use gpui::{
    Bounds, ClickEvent, Context, Entity, FocusHandle, Focusable, IntoElement,
    ModifiersChangedEvent, PathBuilder, Pixels, Window, canvas, div, point, prelude::*, px,
};

use super::{CTX_ROOT, ClientView, FocusNext, FocusPrev, SafeLook, WatchFull, publish_tree};
use crate::forms::{self, Button, Field, Form, Line};
use crate::i18n::{self, Locale, Msg};
use crate::icons::{self, Icon};
use crate::press::Press;
use crate::state::{Command, Pairing, SignIn};
use crate::theme::{self, Theme};
use crate::{a11y, kept, kit};

/// What is chosen here before signing in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Choice {
    Language,
    Theme,
}

pub(crate) struct Look {
    open: Option<Choice>,
    /// The step that is waited for: the password, or the second factor.
    code: bool,
    /// Has the keyboard while the server is asked, so that nothing typed goes into a field.
    rest: FocusHandle,
    language_file: Option<PathBuf>,
    /// Runs while the server lets nobody try.
    counting: Option<gpui::Task<()>>,
}

/// 4:05, or 1:04:05.
fn clock(seconds: u64) -> String {
    let (h, m, s) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
    match h {
        0 => format!("{m}:{s:02}"),
        _ => format!("{h}:{m:02}:{s:02}"),
    }
}

/// How large a code for cameras is drawn, with the white around it.
const SQUARES: f32 = 208.;
/// The white that belongs to the code, in squares on each side.
const QUIET: usize = 4;
/// The largest code there is.
const MOST_ROWS: usize = 177;

/// Whole pixels for every square, so that no edge is blurred.
fn draw_squares(rows: &[String], bounds: Bounds<Pixels>, window: &mut Window) {
    let count = rows.len();
    if count == 0 || count > MOST_ROWS {
        return;
    }
    window.paint_quad(gpui::fill(bounds, gpui::white()));
    let scale = window.scale_factor();
    let whole = (f32::from(bounds.size.width) * scale / (count + 2 * QUIET) as f32).floor();
    let one = whole / scale;
    let rest = (f32::from(bounds.size.width) - one * count as f32) / 2.;
    let at = |n: usize, from: Pixels| {
        px((f32::from(from) * scale + rest * scale).round() / scale + one * n as f32)
    };
    for (y, row) in rows.iter().enumerate() {
        let dark = row.as_bytes();
        let mut x = 0;
        while x < dark.len().min(count) {
            let run = dark[x..].iter().take_while(|c| **c == b'1').count();
            if run > 0 {
                let corner = point(at(x, bounds.left()), at(y, bounds.top()));
                let size = gpui::size(px(one * run as f32), px(one));
                window.paint_quad(gpui::fill(Bounds::new(corner, size), gpui::black()));
            }
            x += run.max(1);
        }
    }
}

impl Look {
    pub(crate) fn new(cx: &mut Context<ClientView>) -> Self {
        let rest = cx.focus_handle();
        Look {
            open: None,
            code: false,
            rest,
            language_file: None,
            counting: None,
        }
    }
}

/// The language kept in `file`.
fn kept_language(file: &Path) -> Option<Locale> {
    let kept = kept::settings(file)?;
    let code = kept.get("language")?.as_str()?;
    Locale::ALL.into_iter().find(|l| l.code() == code)
}

/// The bridge of the sign-in page of the web client, in its 1440 × 320.
fn bridge(bounds: Bounds<Pixels>, window: &mut Window) {
    let wide = f32::from(bounds.size.width);
    let scale = (wide / 1440.).max(0.8);
    let left = f32::from(bounds.origin.x) + (wide - 1440. * scale) / 2.;
    let top = f32::from(bounds.origin.y + bounds.size.height) - 320. * scale;
    let at = |x: f32, y: f32| point(px(left + x * scale), px(top + y * scale));
    let mut line = PathBuilder::stroke(px(1.25));
    line.move_to(at(-40., 236.));
    line.cubic_bezier_to(at(420., 40.), at(180., 220.), at(320., 150.));
    line.cubic_bezier_to(at(1020., 40.), at(540., 190.), at(900., 190.));
    line.cubic_bezier_to(at(1480., 236.), at(1120., 150.), at(1260., 220.));
    let hangers = [
        (510., 126.),
        (600., 166.),
        (720., 182.),
        (840., 166.),
        (930., 126.),
        (330., 128.),
        (240., 184.),
        (1110., 128.),
        (1200., 184.),
    ];
    let straight = [
        ((-40., 262.), (1480., 262.)),
        ((420., 40.), (420., 320.)),
        ((1020., 40.), (1020., 320.)),
    ];
    let hangers = hangers.map(|(x, y)| ((x, y), (x, 262.)));
    for ((x, y), (to_x, to_y)) in straight.into_iter().chain(hangers) {
        line.move_to(at(x, y));
        line.line_to(at(to_x, to_y));
    }
    if let Ok(path) = line.build() {
        window.paint_path(path, theme::rgb(theme::EDGE));
    }
}

impl ClientView {
    /// Use the language kept in `file`, and keep one that is chosen there. One that was asked for
    /// when the program was started goes first.
    pub fn keep_language_in(&mut self, file: PathBuf) {
        let asked = std::env::var_os("BRIDGE_LOCALE").is_some_and(|l| !l.is_empty());
        if !asked && let Some(language) = kept_language(&file) {
            i18n::set_locale(language);
        }
        self.sign_in.language_file = Some(file);
    }

    pub(super) fn speak(&mut self, language: Locale, cx: &mut Context<Self>) {
        i18n::set_locale(language);
        if let Some(file) = &self.sign_in.language_file {
            let kept = serde_json::json!({ "language": language.code() }).to_string();
            if let Err(why) = bridge_shell::fsutil::write_atomic(file, kept.as_bytes()) {
                eprintln!("the language could not be kept: {why}");
            }
        }
        cx.notify();
    }

    pub(super) fn languages(&self, cx: &Context<Self>) -> gpui::Div {
        let now = i18n::locale();
        let chips = Locale::ALL.map(|language| {
            let (name, on) = (language.native_name(), language == now);
            let press = Press::new(format!("language-{}", language.code()), name).on(on);
            self.press(kit::chip(name, on), press, cx, move |v, _, cx| {
                v.speak(language, cx)
            })
        });
        div().flex().flex_wrap().gap_2().children(chips)
    }

    /// Shown until the account is signed in: name and password, the code of the second factor, or
    /// either of them at rest while the server is asked.
    pub(super) fn sign_in_view(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> gpui::AnyElement {
        let form = forms::current(i18n::locale(), &self.state);
        let waits = self.state.sign_in == SignIn::Pending;
        match self.state.sign_in {
            SignIn::Credentials { .. } | SignIn::Pairing(_) => self.sign_in.code = false,
            SignIn::TwoFactor { .. } => self.sign_in.code = true,
            _ => {}
        }
        self.keep_sign_in_focus(form.as_ref(), window, cx);
        self.begin_presses();
        let pairing = match &self.state.sign_in {
            SignIn::Pairing(pairing) => Some(pairing.clone()),
            _ => None,
        };
        let pairs = pairing.is_some();
        let fields: &[Field] = match self.sign_in.code {
            true => &[Field::Code],
            false => &[Field::User, Field::Password],
        };
        let high = f32::from(window.viewport_size().height);
        let across = f32::from(window.viewport_size().width);
        // The code needs the room of the mark on low windows, and on those that are wide as well it
        // stands beside the words. So the way back is seen without scrolling.
        let low = pairs && high < 740.;
        let beside = low && high < 520. && across >= 520.;
        // Said outright: from a largest width the height would be that of the wider card.
        let wide = (across * 0.94).min(if beside { 680. } else { 420. });
        // From above, not in the middle: what is added makes it longer and moves nothing.
        let above = ((high - 600.) / 2.).max(if low { 8. } else { 16. });
        let parts = pairing.as_ref().map(|pairing| {
            let room = if beside { high - 150. } else { high - 400. };
            self.pairing_code(pairing, room.clamp(164., SQUARES))
        });
        let (code, words) = parts.unwrap_or_default();
        let card = div()
            .flex_none()
            .w(px(wide))
            .mt(px(above))
            .mb(px(if low { 8. } else { 16. }))
            .p(px(if low { 14. } else { 24. }))
            .flex()
            .gap_4()
            .bg(theme::rgb(theme::PANEL))
            .border(kit::line().max(px(1.)))
            .border_color(theme::rgb(theme::EDGE))
            .rounded(kit::corner(kit::CARD));
        let mut column = div()
            .flex_1()
            .min_w_0()
            .flex()
            .flex_col()
            .gap(px(if low { 8. } else { 16. }))
            .children((!low).then(|| self.sign_in_brand()))
            .children(words);
        let mut left = None;
        match (pairs, beside) {
            (true, true) => left = code,
            (true, false) => column = column.children(code),
            (false, _) => {
                column = column
                    .children(form.as_ref().map(|form| self.sign_in_server(form, cx)))
                    .child(self.sign_in_fields(fields, waits, window, cx));
            }
        }
        let column = column
            .child(self.sign_in_buttons(form.as_ref(), waits, cx))
            .when(!self.sign_in.code && !pairs, |d| {
                d.children(self.sign_in_elsewhere(cx))
            })
            .child(self.sign_in_choices(cx));
        let card = card.children(left).child(column);
        let this: Entity<Self> = cx.entity();
        div()
            .id("sign-in-view")
            .key_context(CTX_ROOT)
            .track_focus(&self.sign_in.rest)
            .relative()
            .size_full()
            .overflow_hidden()
            .bg(theme::rgb(theme::FIELD))
            .text_color(theme::rgb(theme::TEXT))
            .on_action(cx.listener(|_, _: &FocusNext, w, _| w.focus_next()))
            .on_action(cx.listener(|_, _: &FocusPrev, w, _| w.focus_prev()))
            .on_action(cx.listener(|v, _: &WatchFull, w, cx| v.toggle_full(w, cx)))
            .on_action(cx.listener(|v, _: &SafeLook, _, cx| v.safe_look(cx)))
            .on_modifiers_changed(cx.listener(|_, _: &ModifiersChangedEvent, _, cx| cx.notify()))
            .child(
                canvas(|_, _, _| {}, |bounds, _, window, _| bridge(bounds, window))
                    .absolute()
                    .size_full(),
            )
            .child(
                div()
                    .id("sign-in-scroll")
                    .size_full()
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .items_center()
                    .child(card),
            )
            .child(publish_tree(this))
            .into_any_element()
    }

    /// The rest of the window is not shown, so the form owns the keyboard: whenever nothing here
    /// has it (first show, a refusal, the code step), its next empty field takes it.
    fn keep_sign_in_focus(
        &mut self,
        form: Option<&Form>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(form) = form else { return };
        if self.focused_press(window).is_some() || self.form_focused(form, window, cx).is_some() {
            return;
        }
        let empty = |f: &&Field| self.form_field(**f).read(cx).text().is_empty();
        let next = form.fields.iter().find(empty).or(form.fields.first());
        match next {
            Some(field) => window.focus(&self.form_field(*field).read(cx).focus_handle(cx)),
            None => window.focus(&self.sign_in.rest),
        }
    }

    fn sign_in_brand(&self) -> gpui::Div {
        let mark = div()
            .size(px(52.))
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(kit::corner(kit::CARD))
            .bg(theme::rgb(theme::CHOSEN))
            .child(icons::mark(36., theme::rgb(theme::STRONG)));
        let words = div()
            .flex_1()
            .min_w_0()
            .child(kit::headline(kit::title("Bridge")).text_size(kit::text(kit::HEADLINE)))
            .child(kit::quiet(i18n::t(Msg::SignInTagline)));
        div().flex().items_center().gap_4().child(mark).child(words)
    }

    /// Where the password goes, and whether anybody is there.
    fn sign_in_server(&self, form: &Form, cx: &Context<Self>) -> gpui::Div {
        let gone = self.state.server_here == Some(false);
        let open = forms::line_to(&self.state.address) == Some(Line::Open);
        let (sign, paint) = match (gone || open, self.sign_in.code) {
            (true, _) => (Icon::Warning, theme::BAD),
            (_, true) => (Icon::ShieldCheck, theme::MUTED),
            _ => (Icon::Globe, theme::MUTED),
        };
        let words = div().flex_1().min_w_0().children(form.hint.clone());
        div()
            .flex()
            .items_center()
            .gap_2()
            .text_size(kit::text(kit::LABEL))
            .text_color(theme::rgb(paint))
            .child(icons::icon(sign, 18., theme::rgb(paint)))
            .child(words)
            .when(gone, |d| {
                let name = i18n::t(Msg::Retry);
                let again = kit::button(name, kit::Look::Soft).flex_none();
                let press = Press::new("sign-in-retry", name);
                d.child(self.press(again, press, cx, |v, _, cx| {
                    v.dispatch(vec![Command::LookForServer], cx)
                }))
            })
    }

    fn sign_in_fields(
        &self,
        fields: &[Field],
        waits: bool,
        window: &Window,
        cx: &Context<Self>,
    ) -> gpui::Div {
        let field = |field: &Field| {
            let entity = self.form_field(*field);
            let words = div()
                .pb_1()
                .text_size(kit::text(kit::LABEL))
                .text_color(theme::rgb(theme::MUTED))
                .child(i18n::t(field.label()));
            let room = div()
                .relative()
                .flex_1()
                .min_w_0()
                .child(entity.clone())
                .child(a11y::track(field.id().0, &self.bounds));
            let mut row = div().flex().items_center().gap_1().child(room);
            if *field == Field::Password && !waits {
                let shown = entity.read(cx).is_revealed();
                let (sign, name) = match shown {
                    true => (Icon::EyeOff, Msg::HidePassword),
                    false => (Icon::Eye, Msg::ShowPassword),
                };
                let press = Press::new("show-password", i18n::t(name)).on(shown);
                row = row.child(self.icon_button(press, sign, shown, cx, |v, window, cx| {
                    let field = v.sign_in_password.clone();
                    field.update(cx, |f, cx| f.reveal(!f.is_revealed(), cx));
                    window.focus(&field.read(cx).focus_handle(cx));
                }));
            }
            let writes = entity.read(cx).focus_handle(cx).is_focused(window);
            let caps = *field == Field::Password && writes && window.capslock().on;
            div()
                .child(words)
                .child(row)
                .when(*field == Field::Password, |d| {
                    // Its line is always there, so that nothing moves when it is said.
                    d.child(
                        div()
                            .pt_1()
                            .h(kit::text(kit::LABEL) * 1.7)
                            .text_size(kit::text(kit::LABEL))
                            .when(caps, |d| d.child(format!("⇪ {}", i18n::t(Msg::CapsLock)))),
                    )
                })
        };
        div()
            .relative()
            .flex()
            .flex_col()
            .gap_3()
            .children(fields.iter().map(field))
            .when(waits, |d| {
                // Seen, but not to be written in.
                d.opacity(0.6).child(div().absolute().size_full().occlude())
            })
            .child(a11y::track(forms::FORM.0, &self.bounds))
    }

    fn sign_in_buttons(&self, form: Option<&Form>, waits: bool, cx: &Context<Self>) -> gpui::Div {
        let error = form.and_then(|form| form.error.clone());
        let words = error.map(|error| {
            div()
                .text_size(kit::text(kit::NOTE))
                .text_color(theme::rgb(theme::BAD))
                .child(format!("✗ {error}"))
        });
        let wide = |look| {
            kit::plate(look)
                .w_full()
                .min_h(px(40.))
                .justify_center()
                .text_size(kit::text(kit::BODY))
        };
        let buttons = div().flex().flex_col().gap_2().children(words);
        if let Some(left) = self.sign_in_left(cx) {
            let time = [("time", clock(left))];
            let words = i18n::tf(
                Msg::AuthWaitLeft,
                &time.each_ref().map(|(k, v)| (*k, v.as_str())),
            );
            let rest = wide(kit::Look::Soft).text_color(theme::rgb(theme::MUTED));
            let rest = rest.child(words);
            let back = form.filter(|form| form.buttons.contains(&Button::Back));
            return buttons.child(rest).children(
                back.map(|_| self.sign_in_button(Button::Back, wide(kit::Look::Soft), cx)),
            );
        }
        if waits {
            let rest = wide(kit::Look::Soft).text_color(theme::rgb(theme::MUTED));
            return buttons.child(rest.child(i18n::t(Msg::SignInPending)));
        }
        let shown = form.map_or(&[][..], |form| &form.buttons);
        buttons.children(shown.iter().map(|&button| {
            let look = match button {
                Button::Back => kit::Look::Soft,
                _ => kit::Look::Primary,
            };
            self.sign_in_button(button, wide(look), cx)
        }))
    }

    fn sign_in_button(
        &self,
        button: Button,
        look: gpui::Div,
        cx: &Context<Self>,
    ) -> gpui::Stateful<gpui::Div> {
        look.id(("sign-in-button", button as usize))
            .relative()
            .border_1()
            .track_focus(&self.form_focus[button as usize])
            .focus(|d| d.border_color(theme::rgb(theme::STRONG)))
            .cursor_pointer()
            .child(i18n::t(button.label()))
            .child(a11y::track(button.id().0, &self.bounds))
            .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| {
                v.press_form_button(button, cx);
            }))
    }

    fn sign_in_left(&self, cx: &gpui::App) -> Option<u64> {
        self.state.sign_in_left(self.sign_in_user.read(cx).text())
    }

    /// Draws the time that is left once a second, for as long as there is any.
    pub(super) fn count_sign_in_wait(&mut self, cx: &mut Context<Self>) {
        self.sign_in.counting = Some(cx.spawn(async move |view, cx| {
            loop {
                let second = Duration::from_secs(1);
                cx.background_executor().timer(second).await;
                let on = view.update(cx, |v, cx| {
                    v.state.end_sign_in_wait();
                    cx.notify();
                    // A code for another device has its time as well.
                    let pairs = matches!(&v.state.sign_in, SignIn::Pairing(p) if p.until.is_some());
                    v.state.sign_in_wait.is_some() || pairs
                });
                if !on.unwrap_or(false) {
                    return;
                }
            }
        }));
    }

    /// An account is made and a password set anew on the page of the server: it may ask for proof
    /// that somebody is no machine, which only a browser can show.
    fn sign_in_elsewhere(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        forms::line_to(&self.state.address)?;
        let links = [
            ("register", Msg::CreateAccount),
            ("forgot", Msg::ForgotPassword),
        ];
        let links = links.map(|(what, name)| {
            let page = format!("{}/?auth={what}", self.state.address.trim_end_matches('/'));
            let name = i18n::t(name);
            let look = kit::button(name, kit::Look::Soft);
            let press = Press::new(format!("sign-in-{what}"), name);
            self.press(look, press, cx, move |_, _, cx| cx.open_url(&page))
        });
        let row = div().flex().flex_wrap().justify_between().gap_2();
        let pair = (self.state.sign_in != SignIn::Pending).then(|| {
            let name = i18n::t(Msg::PairOpen);
            let look = kit::button(name, kit::Look::Soft).w_full().justify_center();
            let press = Press::new("sign-in-pair", name);
            self.press(look, press, cx, |v, _, cx| v.pair_device(cx))
        });
        let row = row.text_size(kit::text(kit::LABEL)).children(links);
        Some(div().flex().flex_col().gap_2().children(pair).child(row))
    }

    /// The code with which a device that is signed in lets this one in, and what to do with it.
    fn pairing_code(&self, pairing: &Pairing, size: f32) -> (Option<gpui::Div>, Option<gpui::Div>) {
        let note = |words: Msg| {
            div()
                .text_size(kit::text(kit::LABEL))
                .text_color(theme::rgb(theme::MUTED))
                .child(i18n::t(words))
        };
        let all = div()
            .relative()
            .flex()
            .flex_col()
            .gap_2()
            .child(kit::headline(kit::title(i18n::t(Msg::PairOpen))))
            .child(note(Msg::PairHelp))
            .child(a11y::track(forms::FORM.0, &self.bounds));
        let Some((code, rows)) = &pairing.shown else {
            let gets = pairing.error.is_none();
            return (
                None,
                Some(all.when(gets, |d| d.child(note(Msg::PairGetting)))),
            );
        };
        let rows = rows.clone();
        // Dark on white in every theme: a camera needs it so.
        let squares = canvas(
            |_, _, _| {},
            move |bounds, _, window, _| draw_squares(&rows, bounds, window),
        );
        let code = div()
            .flex_none()
            .max_w_full()
            .flex()
            .flex_col()
            .items_center()
            .gap_1()
            .child(squares.size(px(size)))
            .child(kit::strong(code.clone()).text_size(kit::text(kit::HEADLINE)))
            .children(pairing.left(SystemTime::now()).map(|left| {
                let time = clock(left);
                div()
                    .text_size(kit::text(kit::LABEL))
                    .child(i18n::tf(Msg::AuthWaitLeft, &[("time", &time)]))
            }))
            .child(
                note(pairing.stands())
                    .when(pairing.lost, |d| d.text_color(theme::rgb(theme::BAD)))
                    .max_w(px(size + 90.))
                    .text_center(),
            );
        (Some(code), Some(all))
    }

    fn sign_in_choices(&self, cx: &Context<Self>) -> gpui::Div {
        let worn = self.state.looks.edited().theme;
        let system = (None, "system", Msg::ThemeSystem);
        let themes = Theme::ALL.map(|(theme, key, name)| (Some(theme), key, name));
        let themes = || [system].into_iter().chain(themes);
        let theme_now = themes().find(|(theme, ..)| *theme == worn);
        let theme_now = theme_now.map_or(Msg::ThemeSystem, |(.., name)| name);
        let head = |choice: Choice, sign, what: Msg, now: &'static str| {
            let open = self.sign_in.open == Some(choice);
            let name = format!("{}: {now}", i18n::t(what));
            let chip =
                kit::chip(now, open)
                    .gap_2()
                    .child(icons::icon(sign, 15., theme::rgb(theme::SIGN)));
            let key = format!("sign-in-{choice:?}").to_lowercase();
            self.press(chip, Press::new(key, name).on(open), cx, move |v, _, cx| {
                v.sign_in.open = (!open).then_some(choice);
                cx.notify();
            })
        };
        let list = self.sign_in.open.map(|choice| match choice {
            Choice::Language => self.languages(cx),
            Choice::Theme => {
                let chips = themes().map(|(theme, key, name)| {
                    let (name, on) = (i18n::t(name), theme == worn);
                    let press = Press::new(format!("theme-{key}"), name).on(on);
                    self.press(kit::chip(name, on), press, cx, move |v, _, cx| {
                        v.change_look(|l| l.dress(theme), cx)
                    })
                });
                div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .children(chips.collect::<Vec<_>>())
            }
        });
        div()
            .pt_4()
            .border_t_1()
            .border_color(theme::rgb(theme::EDGE))
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .child(head(
                        Choice::Language,
                        Icon::Globe,
                        Msg::Language,
                        i18n::locale().native_name(),
                    ))
                    .child(head(
                        Choice::Theme,
                        Icon::Palette,
                        Msg::Theme,
                        i18n::t(theme_now),
                    )),
            )
            .children(list)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{NetEvent, SignInWait};
    use gpui::{TestAppContext, VisualTestContext};

    fn shown(cx: &mut TestAppContext) -> (Entity<ClientView>, &mut VisualTestContext) {
        cx.update(super::super::bind_keys);
        i18n::set_locale(Locale::En);
        let (commands, mut seen) = tokio::sync::mpsc::unbounded_channel();
        std::thread::spawn(move || while seen.blocking_recv().is_some() {});
        let (view, cx) = cx.add_window_view(move |window, cx| {
            let mut view = ClientView::new(commands, window, cx);
            view.state.address = "https://bridge.example".into();
            view.state.apply(NetEvent::SignInNeeded);
            view
        });
        cx.run_until_parked();
        (view, cx)
    }

    fn press(view: &Entity<ClientView>, cx: &mut VisualTestContext, key: &str) -> bool {
        let done = cx.update(|window, cx| view.update(cx, |v, cx| v.press_named(key, window, cx)));
        cx.run_until_parked();
        done
    }

    #[gpui::test]
    fn another_device_can_let_this_one_in(cx: &mut TestAppContext) {
        let (view, cx) = shown(cx);
        assert!(press(&view, cx, "sign-in-pair"));
        let form = |cx: &mut VisualTestContext| {
            view.read_with(cx, |v, _| forms::current(Locale::En, &v.state).unwrap())
        };
        assert_eq!(form(cx).buttons, [Button::Back]);
        assert!(!press(&view, cx, "sign-in-pair"), "it is under way");
        let tell = |cx: &mut VisualTestContext, pairing| {
            view.update(cx, |v, cx| {
                v.on_net_event(NetEvent::Pairing(pairing), cx);
                cx.notify();
            });
            cx.run_until_parked();
        };
        let shown = Some((
            "BCDF-GHJK".into(),
            vec!["101".into(), "010".into(), "1é".into()],
        ));
        let until = Some(SystemTime::now() + Duration::from_secs(90));
        let code = |lost, read| Pairing {
            shown: shown.clone(),
            until,
            lost,
            read,
            error: None,
        };
        tell(cx, code(false, false));
        let hint = form(cx).hint.unwrap();
        assert!(hint.contains("BCDF-GHJK"), "read aloud too");
        view.read_with(cx, |v, _| assert!(v.sign_in.counting.is_some()));
        tell(cx, code(false, true));
        let read = i18n::text(Locale::En, Msg::PairSeen);
        assert!(form(cx).hint.unwrap().contains(read));
        tell(cx, code(true, true));
        let lost = i18n::text(Locale::En, Msg::PairLost);
        assert!(form(cx).hint.unwrap().contains(lost));
        let over = Pairing {
            error: Some(Msg::PairOver.into()),
            ..Pairing::default()
        };
        tell(cx, over);
        assert_eq!(form(cx).buttons, [Button::PairAgain, Button::Back]);
        // Why it is over is read in whatever language is chosen after it was said.
        for l in Locale::ALL {
            let said = view.read_with(cx, |v, _| forms::current(l, &v.state).unwrap().error);
            assert_eq!(said.as_deref(), Some(i18n::text(l, Msg::PairOver)));
        }
        view.update(cx, |v, cx| v.press_form_button(Button::PairAgain, cx));
        view.read_with(cx, |v, _| {
            assert_eq!(v.state.sign_in, SignIn::Pairing(Pairing::default()));
        });
        view.update(cx, |v, cx| v.press_form_button(Button::Back, cx));
        // What comes too late brings nobody back to the code.
        tell(cx, Pairing::default());
        view.read_with(cx, |v, _| {
            assert_eq!(v.state.sign_in, SignIn::Credentials { error: None });
        });
    }

    #[gpui::test]
    fn a_password_can_be_looked_at_and_is_hidden_again_when_it_is_sent(cx: &mut TestAppContext) {
        let (view, cx) = shown(cx);
        cx.simulate_input("ben");
        cx.simulate_keystrokes("enter");
        cx.simulate_input("gizli");
        let drawn = |cx: &mut VisualTestContext| {
            view.read_with(cx, |v, cx| {
                let field = v.sign_in_password.read(cx);
                (field.display_text().to_string(), field.is_masked())
            })
        };
        assert!(!drawn(cx).0.contains("gizli"));
        assert!(press(&view, cx, "show-password"));
        assert_eq!(
            drawn(cx),
            ("gizli".into(), true),
            "still a secret to everything else"
        );
        // The keyboard is where it was.
        cx.simulate_input("!");
        assert_eq!(drawn(cx).0, "gizli!");
        cx.simulate_keystrokes("enter");
        view.read_with(cx, |v, cx| {
            assert_eq!(v.state.sign_in, SignIn::Pending);
            assert!(!v.sign_in_password.read(cx).is_revealed());
        });
        // Nothing typed while the server is asked is kept for the next try.
        cx.simulate_input("abc");
        assert_eq!(drawn(cx).0, "");
        assert!(!press(&view, cx, "show-password"));
    }

    #[gpui::test]
    fn after_a_wrong_password_the_name_stays_and_the_reason_is_said_in_words(
        cx: &mut TestAppContext,
    ) {
        let (view, cx) = shown(cx);
        // Tab goes from the name to the password, and Enter there sends both.
        cx.simulate_input("ben");
        cx.simulate_keystrokes("tab");
        cx.simulate_input("wrong");
        cx.simulate_keystrokes("enter");
        view.read_with(cx, |v, _| assert_eq!(v.state.sign_in, SignIn::Pending));
        // While the server is asked, the form says so and sends nothing twice.
        let form = |cx: &mut VisualTestContext| {
            view.read_with(cx, |v, _| forms::current(Locale::En, &v.state).unwrap())
        };
        assert!(form(cx).buttons.is_empty() || !form(cx).buttons.contains(&Button::SignIn));
        view.update(cx, |v, cx| {
            v.on_net_event(NetEvent::LoginFailed(Msg::WrongCredentials.into()), cx);
            cx.notify();
        });
        cx.run_until_parked();
        view.read_with(cx, |v, cx| {
            assert_eq!(
                v.sign_in_user.read(cx).text(),
                "ben",
                "the name need not be typed again"
            );
            assert_eq!(v.sign_in_password.read(cx).text(), "", "the password is");
        });
        // Said in words, not by colour alone, and in whatever language is chosen afterwards.
        for l in Locale::ALL {
            let said = view.read_with(cx, |v, _| forms::current(l, &v.state).unwrap().error);
            assert_eq!(said.as_deref(), Some(i18n::text(l, Msg::WrongCredentials)));
        }
    }

    #[gpui::test]
    fn language_and_theme_are_chosen_before_signing_in(cx: &mut TestAppContext) {
        let (view, cx) = shown(cx);
        let dir = std::env::temp_dir().join(format!("bridge-language-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("language.json");
        view.update(cx, |v, _| v.sign_in.language_file = Some(file.clone()));
        assert!(!press(&view, cx, "language-de"), "folded away");
        assert!(press(&view, cx, "sign-in-language"));
        assert!(press(&view, cx, "language-de"));
        assert_eq!(kept_language(&file), Some(Locale::De));
        assert!(press(&view, cx, "sign-in-theme"));
        assert!(!press(&view, cx, "language-de"), "one list at a time");
        assert!(press(&view, cx, "theme-light"));
        let theme =
            |cx: &mut VisualTestContext| view.read_with(cx, |v, _| v.state.looks.edited().theme);
        assert_eq!(theme(cx), Some(Theme::Light));
        assert!(press(&view, cx, "theme-system"));
        assert_eq!(theme(cx), None);
        i18n::set_locale(Locale::Tr);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[gpui::test]
    fn a_server_that_is_gone_is_said_until_it_is_back(cx: &mut TestAppContext) {
        let (view, cx) = shown(cx);
        let hint = |cx: &mut VisualTestContext| {
            view.read_with(cx, |v, _| {
                forms::current(Locale::En, &v.state).unwrap().hint.unwrap()
            })
        };
        let gone = i18n::text(Locale::En, Msg::ServerUnreachable);
        assert!(!press(&view, cx, "sign-in-retry"));
        let feed = |cx: &mut VisualTestContext, event| {
            view.update(cx, |v, cx| {
                v.state.apply(event);
                cx.notify();
            });
            cx.run_until_parked();
        };
        feed(cx, NetEvent::ServerThere(false));
        assert!(hint(cx).contains(gone));
        assert!(press(&view, cx, "sign-in-retry"));
        feed(cx, NetEvent::ServerThere(true));
        assert!(!hint(cx).contains(gone));
        assert!(!press(&view, cx, "sign-in-retry"));
        // The way to an account is there with the password, and gone with the second step.
        let has = |cx: &mut VisualTestContext| {
            view.read_with(cx, |v, _| v.press_id("sign-in-register").is_some())
        };
        assert!(has(cx));
        feed(cx, NetEvent::TwoFactorNeeded);
        assert!(!has(cx));
    }

    #[gpui::test]
    fn after_too_many_tries_the_time_runs_and_then_the_form_is_open_again(cx: &mut TestAppContext) {
        let (view, cx) = shown(cx);
        let hold = |seconds, name: Option<&str>| SignInWait {
            seconds,
            code: false,
            name: name.map(str::to_string),
            since: SystemTime::now(),
        };
        let say = |cx: &mut VisualTestContext, wait: SignInWait| {
            view.update(cx, |v, cx| {
                v.on_net_event(NetEvent::SignInHeld(wait), cx);
                v.on_net_event(NetEvent::LoginFailed("too many".into()), cx);
            });
            cx.run_until_parked();
        };
        let left = |cx: &mut VisualTestContext| view.read_with(cx, |v, cx| v.sign_in_left(cx));
        cx.simulate_input("ben");
        say(cx, hold(900, None));
        assert_eq!(left(cx), Some(900));
        let send = |cx: &mut VisualTestContext, name: &str| {
            view.update(cx, |v, _| v.state.submit_sign_in(name, "x").is_some())
        };
        assert!(!send(cx, "ben"), "nothing is asked of the server");
        // Only one name is slowed: another may be tried.
        say(cx, hold(60, Some("ben")));
        assert_eq!(left(cx), Some(60));
        assert!(!send(cx, " Ben"));
        assert!(send(cx, "eda"));
        // Its time is over: the form opens by itself, and what was written is still there.
        let long_ago = SystemTime::now() - Duration::from_secs(61);
        say(
            cx,
            SignInWait {
                since: long_ago,
                ..hold(60, None)
            },
        );
        cx.executor().advance_clock(Duration::from_secs(1));
        cx.run_until_parked();
        view.read_with(cx, |v, cx| {
            assert_eq!(v.state.sign_in_wait, None);
            assert_eq!(v.state.sign_in, SignIn::Credentials { error: None });
            assert_eq!(v.sign_in_user.read(cx).text(), "ben");
        });
        assert_eq!([clock(65), clock(3725)], ["1:05", "1:02:05"]);
    }
}
