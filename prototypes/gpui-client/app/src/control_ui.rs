//! The Controller Pass screens: what a [`ControlUi`] says and offers, and how the panel draws it.
//!
//! The first half has no GPUI in it. The accessibility tree and the panel are built from the same
//! [`items`] and [`lines`], so neither can offer something the other does not.

use bridge_controller_pass::{GameInput, GameTarget};
use gpui::{
    Context, FontWeight, KeyDownEvent, KeyUpEvent, ModifiersChangedEvent, MouseButton, Pixels,
    Point, Window, div, prelude::*, px,
};

use crate::theme;
use crate::{
    a11y,
    control::{
        ControlCommand, ControlUi, HostUi, MINUTES, Notice, Pass, Person, STOP_KEY_LABEL, ViewerUi,
        key_code, mouse_button, program_name,
    },
    i18n::{self, Locale, Msg, isolate},
    icons::Icon,
    kit,
    state::{AppState, Command},
    ui::ClientView,
};

/// Key context of the control pad. `bind_keys` frees Escape there, which games use; Tab stays a way
/// out for people who use only the keyboard.
pub const CTX_PAD: &str = "ControlPad";
const LEAVE_KEY: &str = "Tab";

/// The host's choices for one request, kept while it is on screen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlChoice {
    request_id: String,
    pub game: Option<GameTarget>,
    pub minutes: u8,
}

impl Default for ControlChoice {
    fn default() -> Self {
        Self {
            request_id: String::new(),
            game: None,
            minutes: MINUTES[0],
        }
    }
}

impl ControlChoice {
    /// Starts over for a new request. The program shown first stays chosen when the host visits
    /// another one, so the button under the pointer never changes its meaning by itself.
    pub fn keep_for(&mut self, host: &HostUi) {
        let HostUi::Asked {
            request_id, games, ..
        } = host
        else {
            *self = Self::default();
            return;
        };
        if self.request_id != *request_id {
            *self = Self {
                request_id: request_id.clone(),
                ..Self::default()
            };
        }
        if self.game.as_ref().is_none_or(|g| !games.contains(g)) {
            self.game = games.first().cloned();
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Act {
    Send(ControlCommand),
    ChooseGame(GameTarget),
    ChooseMinutes(u8),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Plain,
    Chosen,
    Danger,
}

impl Tone {
    pub(crate) fn look(self) -> kit::Look {
        match self {
            Tone::Plain => kit::Look::Soft,
            Tone::Chosen => kit::Look::Primary,
            Tone::Danger => kit::Look::Danger,
        }
    }
}

/// One button. `slot` names its focus handle and accessibility node.
#[derive(Debug, Clone, PartialEq)]
pub struct Item {
    pub slot: usize,
    pub label: String,
    pub act: Act,
    pub tone: Tone,
}

const ASK: usize = 0;
const MAX_ASK: usize = 8;
const GAME: usize = ASK + MAX_ASK;
const MINUTE: usize = GAME + 4;
const REST: usize = MINUTE + MINUTES.len();
/// Focus handles needed.
pub const SLOTS: usize = REST + 12;

/// Name and the end of the id: names are chosen freely, so two people can have the same one.
pub(crate) fn who(person: &Person) -> String {
    isolate(&format!("{} (#{})", person.name, person.tag()))
}

pub fn items(l: Locale, state: &AppState) -> Vec<Item> {
    use ControlCommand as C;
    let ui = &state.control;
    let tx = |msg| i18n::text(l, msg).to_owned();
    let mut items = Vec::new();
    let mut add = |slot, label, act, tone| {
        items.push(Item {
            slot,
            label,
            act,
            tone,
        });
    };
    for (i, person) in ui.can_ask.iter().take(MAX_ASK).enumerate() {
        let ask = C::Ask {
            host_id: person.id.clone(),
        };
        let label = i18n::textf(l, Msg::ControlAsk, &[("name", &who(person))]);
        add(ASK + i, label, Act::Send(ask), Tone::Plain);
    }
    let grant = |pass: &Pass| pass.grant_id.clone();
    let compare = |add: &mut dyn FnMut(usize, String, Act, Tone), pass: &Pass| {
        if pass.code.is_some() {
            let (grant_id, other) = (grant(pass), grant(pass));
            let same = Act::Send(C::CodeMatches { grant_id });
            let differ = Act::Send(C::CodeDiffers { grant_id: other });
            add(REST, tx(Msg::ControlCodeMatches), same, Tone::Plain);
            add(REST + 1, tx(Msg::ControlCodeDiffers), differ, Tone::Danger);
        }
    };
    let mut revoke = None;
    match &ui.host {
        HostUi::Idle => {}
        HostUi::Asked {
            request_id, games, ..
        } => {
            let choice = &state.control_choice;
            let tone = |chosen| if chosen { Tone::Chosen } else { Tone::Plain };
            for (i, game) in games.iter().take(MINUTE - GAME).enumerate() {
                let label = isolate(program_name(game));
                let chosen = choice.game.as_ref() == Some(game);
                let act = Act::ChooseGame(game.clone());
                add(GAME + i, label, act, tone(chosen));
            }
            if let Some(game) = &choice.game {
                for (i, n) in MINUTES.into_iter().enumerate() {
                    let label = i18n::textf(l, Msg::ControlMinutes, &[("n", &n.to_string())]);
                    let act = Act::ChooseMinutes(n);
                    add(MINUTE + i, label, act, tone(choice.minutes == n));
                }
                let name = isolate(program_name(game));
                let approve = C::Approve {
                    request_id: request_id.clone(),
                    game: game.clone(),
                    minutes: choice.minutes,
                };
                let label = i18n::textf(l, Msg::ControlApprove, &[("game", &name)]);
                add(REST + 2, label, Act::Send(approve), Tone::Plain);
            }
            let request_id = request_id.clone();
            let reject = Act::Send(C::Reject { request_id });
            add(REST + 3, tx(Msg::ControlReject), reject, Tone::Danger);
        }
        HostUi::Compare { pass, .. } => {
            compare(&mut add, pass);
            revoke = Some(grant(pass));
        }
        HostUi::Waiting { pass, .. } => revoke = Some(grant(pass)),
        HostUi::Active { pass, .. } => {
            let grant_id = grant(pass);
            let pause = Act::Send(C::Pause { grant_id });
            add(REST + 4, tx(Msg::ControlPause), pause, Tone::Plain);
            revoke = Some(grant(pass));
        }
        HostUi::Paused { pass, .. } => {
            let grant_id = grant(pass);
            let resume = Act::Send(C::Resume { grant_id });
            add(REST + 5, tx(Msg::ControlResume), resume, Tone::Plain);
            revoke = Some(grant(pass));
        }
        HostUi::Stopped => {
            let allow = Act::Send(C::AllowAgain);
            add(REST + 6, tx(Msg::ControlAllowAgain), allow, Tone::Plain);
        }
    }
    if let Some(grant_id) = revoke {
        let end = Act::Send(C::End { grant_id });
        add(REST + 7, tx(Msg::ControlRevoke), end, Tone::Danger);
        let label = i18n::textf(l, Msg::ControlStop, &[("key", STOP_KEY_LABEL)]);
        add(REST + 8, label, Act::Send(C::EmergencyStop), Tone::Danger);
    }
    match &ui.viewer {
        ViewerUi::Idle => {}
        ViewerUi::Asking(_) => {
            let cancel = Act::Send(C::CancelAsk);
            add(REST + 9, tx(Msg::ControlCancel), cancel, Tone::Plain);
        }
        ViewerUi::Compare(pass) | ViewerUi::Waiting(pass) | ViewerUi::Active(pass) => {
            if matches!(ui.viewer, ViewerUi::Compare(_)) {
                compare(&mut add, pass);
            }
            let grant_id = grant(pass);
            let end = Act::Send(C::End { grant_id });
            add(REST + 10, tx(Msg::ControlRelease), end, Tone::Plain);
        }
    }
    if ui.notice.is_some() {
        let dismiss = Act::Send(C::DismissNotice);
        add(REST + 11, tx(Msg::ControlDismiss), dismiss, Tone::Plain);
    }
    items
}

pub fn notice(l: Locale, notice: &Notice) -> String {
    let msg = match notice {
        Notice::Refused(code) => match code.as_str() {
            "DISABLED" => Msg::ControlErrDisabled,
            "HOST_BUSY" | "VIEWER_BUSY" | "ALREADY_CONTROLLING" | "ALREADY_GRANTED" => {
                Msg::ControlErrBusy
            }
            "HOST_NOT_IN_ROOM" | "VIEWER_NOT_IN_ROOM" => Msg::ControlErrLeft,
            _ => return i18n::textf(l, Msg::ControlErrRefused, &[("code", &isolate(code))]),
        },
        Notice::Unsupported(why) => {
            return i18n::textf(l, Msg::ControlErrUnsupported, &[("reason", &isolate(why))]);
        }
        Notice::Rejected => Msg::ControlErrRejected,
        Notice::NoAnswer => Msg::ControlErrNoAnswer,
        Notice::EndedByOther => Msg::ControlErrEnded,
        Notice::OtherLeft => Msg::ControlErrLeft,
        Notice::Expired => Msg::ControlErrExpired,
        Notice::GameLeft => Msg::ControlErrGameLeft,
        Notice::ShareEnded => Msg::ControlErrShareEnded,
        Notice::ConnectionFailed => Msg::ControlErrConnection,
        Notice::KeysFailed => Msg::ControlErrKeys,
        Notice::CodeDiffers => Msg::ControlErrCode,
        Notice::InputFailed => Msg::ControlErrInput,
        Notice::EmergencyStopped => Msg::ControlErrStopped,
    };
    i18n::text(l, msg).into()
}

/// What the panel says, without the running time: assistive technology reads it on every change.
pub fn lines(l: Locale, ui: &ControlUi) -> Vec<String> {
    let mut lines = Vec::new();
    let name = |msg, person: &Person| i18n::textf(l, msg, &[("name", &who(person))]);
    let compare = |lines: &mut Vec<String>, pass: &Pass| {
        if let Some(code) = &pass.code {
            lines.push(name(Msg::ControlCompare, &pass.with));
            lines.push(spaced(code));
        } else {
            lines.push(i18n::text(l, Msg::ControlConnecting).into());
        }
    };
    match &ui.host {
        HostUi::Idle => {}
        HostUi::Asked { viewer, games, .. } => {
            lines.push(name(Msg::ControlRequested, viewer));
            let hint = if games.is_empty() {
                Msg::ControlNoGame
            } else {
                Msg::ControlChooseGame
            };
            lines.push(i18n::text(l, hint).into());
            if bridge_game_input::xwayland_only() {
                lines.push(i18n::text(l, Msg::ControlXwaylandOnly).into());
            }
        }
        HostUi::Compare { pass, .. } => compare(&mut lines, pass),
        HostUi::Waiting { game, .. } => {
            let game = isolate(program_name(game));
            lines.push(i18n::textf(l, Msg::ControlSwitch, &[("game", &game)]));
        }
        HostUi::Active { pass, game } => {
            let args = [
                ("name", &*who(&pass.with)),
                ("game", &isolate(program_name(game))),
            ];
            lines.push(i18n::textf(l, Msg::ControlHostActive, &args));
        }
        HostUi::Paused { pass, .. } => lines.push(name(Msg::ControlPaused, &pass.with)),
        HostUi::Stopped => lines.push(i18n::text(l, Msg::ControlStopped).into()),
    }
    match &ui.viewer {
        ViewerUi::Idle => {}
        ViewerUi::Asking(host) => lines.push(name(Msg::ControlAsking, host)),
        ViewerUi::Compare(pass) => compare(&mut lines, pass),
        ViewerUi::Waiting(pass) => lines.push(name(Msg::ControlWaiting, &pass.with)),
        ViewerUi::Active(pass) => lines.push(name(Msg::ControlActive, &pass.with)),
    }
    if let Some(why) = &ui.notice {
        lines.push(notice(l, why));
    }
    lines
}

/// "123 456": easier to read out loud.
fn spaced(code: &str) -> String {
    match code.split_at_checked(3) {
        Some((a, b)) if code.len() == 6 => format!("{a} {b}"),
        _ => code.to_owned(),
    }
}

pub fn time_left(l: Locale, ui: &ControlUi) -> Option<String> {
    let pass = match (&ui.host, &ui.viewer) {
        (
            HostUi::Compare { pass, .. }
            | HostUi::Waiting { pass, .. }
            | HostUi::Active { pass, .. }
            | HostUi::Paused { pass, .. },
            _,
        )
        | (_, ViewerUi::Compare(pass) | ViewerUi::Waiting(pass) | ViewerUi::Active(pass)) => pass,
        _ => return None,
    };
    let time = format!("{}:{:02}", pass.seconds_left / 60, pass.seconds_left % 60);
    Some(i18n::textf(l, Msg::ControlTimeLeft, &[("time", &time)]))
}

pub fn pad_label(l: Locale, focused: bool) -> String {
    if focused {
        i18n::textf(l, Msg::ControlPadActive, &[("key", LEAVE_KEY)])
    } else {
        i18n::text(l, Msg::ControlPadStart).into()
    }
}

impl ClientView {
    fn send_control(&mut self, command: ControlCommand, cx: &mut Context<Self>) {
        self.dispatch(vec![Command::Control(command)], cx);
    }

    /// Runs the button in `slot`, if it is still offered.
    pub(crate) fn activate_control(&mut self, slot: usize, cx: &mut Context<Self>) {
        let item = items(i18n::locale(), &self.state)
            .into_iter()
            .find(|i| i.slot == slot);
        match item.map(|i| i.act) {
            Some(Act::Send(command)) => self.send_control(command, cx),
            Some(Act::ChooseGame(game)) => self.state.control_choice.game = Some(game),
            Some(Act::ChooseMinutes(n)) => self.state.control_choice.minutes = n,
            None => {}
        }
        cx.notify();
    }

    /// The pad lost the keyboard or the window: nothing may stay pressed on the host.
    pub(crate) fn leave_pad(&mut self, cx: &mut Context<Self>) {
        self.pad_pointer = None;
        self.pad_shift = false;
        self.pad_digits.clear();
        if self.state.control.viewer != ViewerUi::Idle {
            self.send_control(ControlCommand::PadLeft, cx);
        }
    }

    fn pad_input(&mut self, input: GameInput, cx: &mut Context<Self>) {
        if self.state.control.controlling().is_some() {
            self.send_control(ControlCommand::Input(input), cx);
        }
    }

    fn pad_key(&mut self, key: &str, pressed: bool, cx: &mut Context<Self>) {
        if let Some(code) = key_code(key) {
            self.pad_digits.retain(|c| *c != code);
            if pressed && code.starts_with("Digit") {
                self.pad_digits.push(code.clone());
            }
            self.pad_input(GameInput::Key { code, pressed }, cx);
        } else if !pressed && key.chars().count() == 1 && !key.chars().all(char::is_alphabetic) {
            // With Shift held, the release of "1" arrives as "!", which does not say which digit it
            // was. Better to release one digit too many than to leave one pressed on the host.
            for code in std::mem::take(&mut self.pad_digits) {
                let pressed = false;
                self.pad_input(GameInput::Key { code, pressed }, cx);
            }
        }
    }

    fn pad_button(&mut self, button: MouseButton, pressed: bool, cx: &mut Context<Self>) {
        if let Some(button) = mouse_button(button) {
            self.pad_input(GameInput::MouseButton { button, pressed }, cx);
        }
    }

    fn pad_move(&mut self, to: Point<Pixels>, cx: &mut Context<Self>) {
        let whole = |v: Pixels| f32::from(v).round() as i64;
        let to = (whole(to.x), whole(to.y));
        if let Some(from) = self.pad_pointer.replace(to) {
            let (dx, dy) = (to.0 - from.0, to.1 - from.1);
            if (dx, dy) != (0, 0) {
                self.pad_input(GameInput::MouseMove { dx, dy }, cx);
            }
        }
    }

    fn control_button(&self, item: &Item, cx: &Context<Self>) -> gpui::AnyElement {
        let slot = item.slot;
        let focus = &self.control_focus[slot];
        kit::plate(item.tone.look())
            .id(("control-pass", slot))
            .relative()
            .border_1()
            .border_color(gpui::transparent_black())
            .track_focus(focus)
            .focus(|d| d.border_color(theme::rgb(theme::STRONG)))
            .child(if item.tone == Tone::Chosen {
                format!("✓ {}", item.label)
            } else {
                item.label.clone()
            })
            .child(a11y::track(a11y::control_pass_id(slot).0, &self.bounds))
            .on_click(cx.listener(move |v, _, window, cx| {
                window.focus(&v.control_focus[slot]);
                v.activate_control(slot, cx);
            }))
            .into_any_element()
    }

    fn control_pad(&self, window: &Window, cx: &Context<Self>) -> gpui::AnyElement {
        let focused = self.control_pad_focus.is_focused(window);
        div()
            .id("control-pad")
            .key_context(CTX_PAD)
            .track_focus(&self.control_pad_focus)
            .relative()
            .w_full()
            .h(px(220.))
            .flex()
            .items_center()
            .justify_center()
            .p_2()
            .rounded(px(4.))
            .bg(theme::rgb(theme::FIELD))
            .border_2()
            .border_color(theme::rgb(if focused { theme::LIVE } else { theme::EDGE }))
            .child(pad_label(i18n::locale(), focused))
            .child(a11y::track(a11y::CONTROL_PAD.0, &self.bounds))
            .on_key_down(cx.listener(|v, e: &KeyDownEvent, _, cx| {
                let m = &e.keystroke.modifiers;
                // Shortcuts belong to this computer.
                if !e.is_held && !m.control && !m.alt && !m.platform {
                    v.pad_key(&e.keystroke.key, true, cx);
                }
            }))
            .on_key_up(cx.listener(|v, e: &KeyUpEvent, _, cx| {
                v.pad_key(&e.keystroke.key, false, cx);
            }))
            .on_modifiers_changed(cx.listener(|v, e: &ModifiersChangedEvent, _, cx| {
                let shift = e.modifiers.shift;
                if v.pad_shift != shift {
                    v.pad_shift = shift;
                    let code = "ShiftLeft".into();
                    v.pad_input(
                        GameInput::Key {
                            code,
                            pressed: shift,
                        },
                        cx,
                    );
                }
            }))
            .on_mouse_move(cx.listener(|v, e: &gpui::MouseMoveEvent, window, cx| {
                if v.control_pad_focus.is_focused(window) {
                    v.pad_move(e.position, cx);
                }
            }))
            .on_hover(cx.listener(|v, inside: &bool, _, _| {
                // Coming back elsewhere is not a movement.
                if !inside {
                    v.pad_pointer = None;
                }
            }))
            .on_any_mouse_down(cx.listener(|v, e: &gpui::MouseDownEvent, window, cx| {
                if v.control_pad_focus.is_focused(window) {
                    v.pad_button(e.button, true, cx);
                } else {
                    // This click only starts it.
                    window.focus(&v.control_pad_focus);
                    v.pad_pointer = None;
                    cx.notify();
                }
            }))
            .capture_any_mouse_up(cx.listener(|v, e: &gpui::MouseUpEvent, _, cx| {
                v.pad_button(e.button, false, cx);
            }))
            .on_mouse_up_out(
                MouseButton::Left,
                cx.listener(|v, e: &gpui::MouseUpEvent, _, cx| v.pad_button(e.button, false, cx)),
            )
            .on_mouse_up_out(
                MouseButton::Right,
                cx.listener(|v, e: &gpui::MouseUpEvent, _, cx| v.pad_button(e.button, false, cx)),
            )
            .into_any_element()
    }

    /// Both screens; nothing while there is nothing to say or offer.
    pub(crate) fn control_panel(
        &self,
        window: &Window,
        cx: &Context<Self>,
    ) -> Option<gpui::AnyElement> {
        let (l, ui) = (i18n::locale(), &self.state.control);
        if ui.is_empty() {
            return None;
        }
        let items = items(l, &self.state);
        let row = |range: std::ops::Range<usize>| {
            let mut row = div().flex().flex_wrap().gap_1();
            for item in items.iter().filter(|i| range.contains(&i.slot)) {
                row = row.child(self.control_button(item, cx));
            }
            row
        };
        let mut status = div().relative().flex().flex_col().gap_1();
        for line in lines(l, ui) {
            // The code is read to somebody else.
            let code = line.chars().all(|c| c.is_ascii_digit() || c == ' ');
            status = status.child(div().child(line).when(code, |d| {
                d.text_size(kit::text(kit::HEADLINE))
                    .font_weight(FontWeight::BOLD)
            }));
        }
        let title = i18n::text(l, Msg::ControlTitle);
        let mut panel = kit::scene("control-pass-panel", Icon::Gamepad, title, None)
            // Someone else acts on this computer.
            .when(matches!(ui.host, HostUi::Active { .. }), |d| {
                d.border_2().border_color(theme::rgb(theme::STOP))
            })
            .child(status.child(a11y::track(a11y::CONTROL_STATUS.0, &self.bounds)));
        if let Some(left) = time_left(l, ui) {
            panel = panel.child(left);
        }
        if ui.controlling().is_some() {
            panel = panel.child(self.control_pad(window, cx));
        }
        Some(
            panel
                .child(row(ASK..GAME))
                .child(row(GAME..MINUTE))
                .child(row(MINUTE..REST))
                .child(row(REST..SLOTS))
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn person(name: &str) -> Person {
        Person {
            id: "user-1a2b".into(),
            name: name.into(),
        }
    }
    fn game(path: &str) -> GameTarget {
        GameTarget {
            process_id: 7,
            process_started: "1".into(),
            executable_path: path.into(),
        }
    }
    fn pass(code: Option<&str>) -> Pass {
        Pass {
            grant_id: "g1".into(),
            with: person("Ayşe"),
            code: code.map(str::to_owned),
            seconds_left: 61,
        }
    }
    fn state(control: ControlUi) -> AppState {
        let mut state = AppState::default();
        state.control_choice.keep_for(&control.host);
        state.control = control;
        state
    }
    fn acts(state: &AppState) -> Vec<Act> {
        let items = items(Locale::En, state);
        let mut slots: Vec<_> = items.iter().map(|i| i.slot).collect();
        slots.dedup();
        assert_eq!(slots.len(), items.len(), "two buttons share a slot");
        assert!(slots.iter().all(|s| *s < SLOTS));
        items.into_iter().map(|i| i.act).collect()
    }
    fn asked(id: &str, games: Vec<GameTarget>) -> HostUi {
        HostUi::Asked {
            request_id: id.into(),
            viewer: person("Ayşe"),
            games,
        }
    }

    #[test]
    fn without_a_known_game_a_request_can_only_be_declined() {
        let s = state(ControlUi {
            host: asked("r1", vec![]),
            ..Default::default()
        });
        let reject = ControlCommand::Reject {
            request_id: "r1".into(),
        };
        assert_eq!(acts(&s), [Act::Send(reject)]);
    }

    #[test]
    fn approval_names_the_program_shown_and_the_chosen_time() {
        let (a, b) = (game("C:\\Games\\a.exe"), game("/usr/games/b"));
        let mut s = state(ControlUi {
            host: asked("r1", vec![a.clone(), b.clone()]),
            ..Default::default()
        });
        s.control_choice.minutes = 3;
        let approve = |g: &GameTarget| {
            Act::Send(ControlCommand::Approve {
                request_id: "r1".into(),
                game: g.clone(),
                minutes: 3,
            })
        };
        assert!(acts(&s).contains(&approve(&a)));
        let labels: Vec<_> = items(Locale::En, &s).into_iter().map(|i| i.label).collect();
        assert!(
            labels
                .iter()
                .any(|t| t.contains("Allow") && t.contains("a.exe"))
        );
        // The host looked at another program: the choice stays.
        s.control_choice
            .keep_for(&asked("r1", vec![b.clone(), a.clone()]));
        assert_eq!(s.control_choice.game, Some(a));
        // A new request starts over.
        s.control_choice.keep_for(&asked("r2", vec![b.clone()]));
        assert_eq!(
            (s.control_choice.game, s.control_choice.minutes),
            (Some(b), 1)
        );
    }

    #[test]
    fn every_stage_of_a_grant_offers_revoke_and_the_emergency_stop() {
        let g = game("/g");
        for host in [
            HostUi::Compare {
                pass: pass(None),
                game: g.clone(),
            },
            HostUi::Compare {
                pass: pass(Some("123456")),
                game: g.clone(),
            },
            HostUi::Waiting {
                pass: pass(Some("123456")),
                game: g.clone(),
            },
            HostUi::Active {
                pass: pass(Some("123456")),
                game: g.clone(),
            },
            HostUi::Paused {
                pass: pass(Some("123456")),
                game: g.clone(),
            },
        ] {
            let acts = acts(&state(ControlUi {
                host: host.clone(),
                ..Default::default()
            }));
            let grant_id = "g1".to_owned();
            assert!(
                acts.contains(&Act::Send(ControlCommand::End { grant_id })),
                "{host:?}"
            );
            assert!(
                acts.contains(&Act::Send(ControlCommand::EmergencyStop)),
                "{host:?}"
            );
        }
    }

    #[test]
    fn the_code_can_only_be_confirmed_once_it_is_shown() {
        let offers = |code| {
            let s = state(ControlUi {
                viewer: ViewerUi::Compare(pass(code)),
                ..Default::default()
            });
            let shown = lines(Locale::En, &s.control).iter().any(|t| t == "123 456");
            let confirm = Act::Send(ControlCommand::CodeMatches {
                grant_id: "g1".into(),
            });
            (shown, acts(&s).contains(&confirm))
        };
        assert_eq!(offers(Some("123456")), (true, true));
        assert_eq!(offers(None), (false, false));
    }

    #[test]
    fn people_with_the_same_name_can_be_told_apart_and_time_is_shown() {
        let s = state(ControlUi {
            viewer: ViewerUi::Active(pass(Some("123456"))),
            ..Default::default()
        });
        let text = lines(Locale::En, &s.control).join(" ");
        assert!(text.contains("Ayşe") && text.contains("#1a2b"), "{text}");
        assert!(
            !text.contains("1:01"),
            "the time is not read out every second"
        );
        assert!(time_left(Locale::En, &s.control).unwrap().contains("1:01"));
    }
}
