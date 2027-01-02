//! Buttons. Whatever can be pressed on screen goes through `ClientView::press`, so that it works
//! with the mouse, with the keyboard (Tab, then Enter or Space) and through assistive technology
//! alike, and stops working in all three at once when it leaves the screen.
//!
//! Buttons of message rows are not in the Tab order: a list has hundreds. The list has a cursor
//! instead (`RowCursor`): up and down choose a message, left and right one of its buttons, Enter
//! presses it.

use std::collections::HashMap;
use std::rc::Rc;

use gpui::accessibility::accesskit::{Action, Node, NodeId, Role, Toggled};
use gpui::{ClickEvent, Context, Div, FocusHandle, SharedString, Stateful, Window, prelude::*};

use crate::a11y;
use crate::state::Row;
use crate::theme;
use crate::ui::ClientView;

const BASE: u64 = 1_000_000_000;
/// After everything that has a place of its own in the Tab order.
const LAST: isize = 30;

type Run = Rc<dyn Fn(&mut ClientView, &mut Window, &mut Context<ClientView>)>;
/// One step down (-1) or up (1).
type Step = Rc<dyn Fn(&mut ClientView, i32, &mut Context<ClientView>)>;

/// A value that is chosen by sliding.
struct Slide {
    /// Now, least, most, step.
    range: [f32; 4],
    words: String,
    step: Step,
}

/// What a button is.
pub struct Press {
    key: String,
    label: String,
    on: Option<bool>,
    row: Option<(bool, String)>,
    node: Option<u64>,
    slide: Option<Slide>,
    cannot: Option<String>,
    typed: bool,
}

impl Press {
    /// `key` names the button for as long as it is on screen; `label` is what it is called.
    pub fn new(key: impl Into<String>, label: impl Into<String>) -> Self {
        Press {
            key: key.into(),
            label: label.into(),
            on: None,
            row: None,
            node: None,
            slide: None,
            cannot: None,
            typed: false,
        }
    }

    /// A slider: `range` is the value now, the least, the most, and the step; `words` is how the
    /// value is read. The arrow keys and assistive technology step it.
    pub(crate) fn slides(
        mut self,
        range: [f32; 4],
        words: String,
        step: impl Fn(&mut ClientView, i32, &mut Context<ClientView>) + 'static,
    ) -> Self {
        let step: Step = Rc::new(step);
        self.slide = Some(Slide { range, words, step });
        self
    }

    pub(crate) fn name(&self) -> &str {
        &self.label
    }

    /// A button that is on or off.
    pub fn on(mut self, on: bool) -> Self {
        self.on = Some(on);
        self
    }

    /// A slider that can be pressed too, to type its value.
    pub fn typed(mut self) -> Self {
        self.typed = true;
        self
    }

    /// It is there and does nothing, for this reason. `None`: it works.
    pub fn cannot(mut self, why: Option<String>) -> Self {
        self.cannot = why;
        self
    }

    /// A button of a message.
    pub fn of_row(mut self, in_thread: bool, row: &str) -> Self {
        self.row = Some((in_thread, row.to_string()));
        self
    }

    /// It has a node of its own in the accessibility tree already.
    pub fn node(mut self, id: u64) -> Self {
        self.node = Some(id);
        self
    }
}

struct Shown {
    id: NodeId,
    press: Press,
    focus: Option<FocusHandle>,
    run: Run,
}

/// The buttons of the frame being drawn, or of the last one.
#[derive(Default)]
pub struct Presses {
    /// Never used twice, so that a request for a button that is gone cannot reach another.
    next: u64,
    known: HashMap<String, (NodeId, FocusHandle)>,
    shown: Vec<Shown>,
    at: HashMap<String, usize>,
}

impl Presses {
    fn show(&mut self, press: Press, run: Run, focus: impl FnOnce() -> FocusHandle) -> &Shown {
        let next = &mut self.next;
        let (id, handle) = self.known.entry(press.key.clone()).or_insert_with(|| {
            *next += 1;
            (NodeId(press.node.unwrap_or(BASE + *next)), focus())
        });
        let shown = Shown {
            id: *id,
            focus: press.row.is_none().then(|| handle.clone()),
            press,
            run,
        };
        // A list may draw a row twice while it measures.
        let at = match self.at.get(&shown.press.key) {
            Some(at) => {
                self.shown[*at] = shown;
                *at
            }
            None => {
                self.at.insert(shown.press.key.clone(), self.shown.len());
                self.shown.push(shown);
                self.shown.len() - 1
            }
        };
        &self.shown[at]
    }

    fn get(&self, key: &str) -> Option<&Shown> {
        self.shown.get(*self.at.get(key)?)
    }

    fn of_row<'a>(&'a self, cursor: &'a RowCursor) -> impl Iterator<Item = &'a Shown> {
        self.shown.iter().filter(|s| {
            let row = s.press.row.as_ref();
            row.is_some_and(|(t, id)| *t == cursor.in_thread && *id == cursor.row)
        })
    }
}

/// Where the keyboard is in a message list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RowCursor {
    pub in_thread: bool,
    pub row: String,
    /// Its place when last seen, to go on from when the message is gone.
    at: usize,
    /// The chosen button.
    pub button: Option<String>,
}

/// What assistive technology asks of a button.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Intent {
    Press(String),
    Focus(String),
    /// Move a slider.
    Step(String, i32),
}

impl ClientView {
    /// Make `el` a button.
    pub(crate) fn press(
        &self,
        el: Div,
        press: Press,
        cx: &Context<Self>,
        run: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> Stateful<Div> {
        let cannot = press.cannot.clone();
        let run: Run = match cannot {
            Some(_) => Rc::new(|_, _, _| {}),
            None => Rc::new(run),
        };
        let key = press.key.clone();
        let step = press.slide.as_ref().map(|s| s.step.clone());
        let chosen = self
            .row_cursor
            .as_ref()
            .is_some_and(|c| c.button.as_deref() == Some(key.as_str()));
        let (id, focus) = {
            let mut presses = self.presses.borrow_mut();
            let shown = presses.show(press, run.clone(), || cx.focus_handle());
            (shown.id, shown.focus.clone())
        };
        el.id(SharedString::from(key))
            .relative()
            .cursor_pointer()
            .border_1()
            .when(chosen, |d| d.border_color(theme::rgb(theme::STRONG)))
            .when_some(focus, |d, focus| {
                d.track_focus(&focus.tab_index(LAST).tab_stop(true))
                    .focus(|s| s.border_color(theme::rgb(theme::STRONG)))
            })
            .on_click(cx.listener(move |v, _: &ClickEvent, window, cx| run(v, window, cx)))
            .when_some(step, |d, step| {
                d.on_key_down(cx.listener(move |v, e: &gpui::KeyDownEvent, _, cx| {
                    let by = match e.keystroke.key.as_str() {
                        "left" | "down" => -1,
                        "right" | "up" => 1,
                        "pagedown" => -5,
                        "pageup" => 5,
                        _ => return,
                    };
                    cx.stop_propagation();
                    step(v, by, cx);
                }))
            })
            .when_some(cannot, |d, why| {
                let why = SharedString::from(why);
                // Told apart by its edge too: paler words alone are hard to read.
                d.opacity(theme::OFF as f32)
                    .border_dashed()
                    .border_color(theme::rgb(theme::MUTED))
                    .cursor_default()
                    .tooltip(move |_, cx| crate::ui::Hint::show(why.clone(), cx))
            })
            .child(a11y::track(id.0, &self.bounds))
    }

    /// A new frame: nothing is on screen until it is drawn.
    pub(crate) fn begin_presses(&self) {
        let mut presses = self.presses.borrow_mut();
        presses.shown.clear();
        presses.at.clear();
        self.bounds.borrow_mut().clear();
        a11y::begin_said();
    }

    /// The frame is drawn. Forgets the buttons that are gone.
    pub(crate) fn end_presses(&self) {
        let mut presses = self.presses.borrow_mut();
        let Presses { known, at, .. } = &mut *presses;
        known.retain(|key, _| at.contains_key(key));
    }

    /// Where a button is on screen.
    pub(crate) fn press_bounds(&self, key: &str) -> Option<gpui::Bounds<gpui::Pixels>> {
        let id = self.press_id(key)?;
        self.bounds.borrow().get(&id.0).copied()
    }

    pub(crate) fn press_id(&self, key: &str) -> Option<NodeId> {
        self.presses.borrow().get(key).map(|s| s.id)
    }

    /// Press a button by its name. False when it is not on screen.
    pub fn press_named(&mut self, key: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let run = self.presses.borrow().get(key).map(|s| s.run.clone());
        if let Some(run) = &run {
            run(self, window, cx);
            cx.notify();
        }
        run.is_some()
    }

    pub(crate) fn press_intent(
        &mut self,
        intent: Intent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match intent {
            Intent::Press(key) => {
                self.press_named(&key, window, cx);
            }
            Intent::Step(key, by) => {
                let step = {
                    let presses = self.presses.borrow();
                    let slide = presses.get(&key).and_then(|s| s.press.slide.as_ref());
                    slide.map(|s| s.step.clone())
                };
                if let Some(step) = step {
                    step(self, by, cx);
                }
            }
            Intent::Focus(key) => {
                let (focus, row) = match self.presses.borrow().get(&key) {
                    Some(s) => (s.focus.clone(), s.press.row.clone()),
                    None => return,
                };
                if let Some(focus) = focus {
                    window.focus(&focus);
                } else if let Some((in_thread, row)) = row
                    && let Some(at) = self.rows(in_thread).iter().position(|r| r.id == row)
                {
                    self.set_cursor(in_thread, at, Some(key), window, cx);
                }
            }
        }
    }

    pub(crate) fn interpret_press(&self, target: NodeId, action: Action) -> Option<Intent> {
        let presses = self.presses.borrow();
        let shown = presses.shown.iter().find(|s| s.id == target)?;
        let key = shown.press.key.clone();
        let slides = shown.press.slide.is_some();
        match action {
            Action::Click => Some(Intent::Press(key)),
            Action::Focus => Some(Intent::Focus(key)),
            Action::Increment if slides => Some(Intent::Step(key, 1)),
            Action::Decrement if slides => Some(Intent::Step(key, -1)),
            _ => None,
        }
    }

    /// The nodes of the buttons of a message, or of those outside the message lists.
    pub(crate) fn press_nodes(&self, row: Option<(bool, &str)>) -> Vec<(NodeId, Node)> {
        let bounds = self.bounds.borrow();
        let presses = self.presses.borrow();
        let of = |s: &&Shown| s.press.row.as_ref().map(|(t, id)| (*t, id.as_str())) == row;
        presses
            .shown
            .iter()
            .filter(of)
            .filter(|s| s.press.node.is_none())
            .map(|s| {
                let mut node = Node::new(Role::Button);
                node.set_label(s.press.label.clone());
                if let Some(on) = s.press.on {
                    node.set_toggled(if on { Toggled::True } else { Toggled::False });
                }
                if let Some(why) = &s.press.cannot {
                    node.set_disabled();
                    node.set_description(why.clone());
                }
                node.add_action(Action::Focus);
                if let Some(slide) = &s.press.slide {
                    node.set_role(Role::Slider);
                    node.set_value(slide.words.clone());
                    let [now, least, most, step] = slide.range.map(f64::from);
                    node.set_numeric_value(now);
                    node.set_min_numeric_value(least);
                    node.set_max_numeric_value(most);
                    node.set_numeric_value_step(step);
                    node.add_action(Action::Increment);
                    node.add_action(Action::Decrement);
                }
                if s.press.slide.is_none() || s.press.typed {
                    node.add_action(Action::Click);
                }
                if let Some(b) = bounds.get(&s.id.0) {
                    node.set_bounds(a11y::rect(b));
                }
                (s.id, node)
            })
            .collect()
    }

    /// The button that has the keyboard.
    pub(crate) fn focused_press(&self, window: &Window) -> Option<NodeId> {
        let presses = self.presses.borrow();
        let focused = |s: &&Shown| s.focus.as_ref().is_some_and(|f| f.is_focused(window));
        presses.shown.iter().find(focused).map(|s| s.id)
    }

    /// Steps the slider that has the keyboard. Whether one has.
    pub(crate) fn step_focused(
        &mut self,
        by: i32,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let step = {
            let presses = self.presses.borrow();
            let focused = |s: &&Shown| s.focus.as_ref().is_some_and(|f| f.is_focused(window));
            let slide = presses.shown.iter().find(focused);
            slide.and_then(|s| Some(s.press.slide.as_ref()?.step.clone()))
        };
        let there = step.is_some();
        if let Some(step) = step {
            step(self, by, cx);
        }
        there
    }

    /// Where the keyboard is inside a message list that has it: a button or a message.
    pub(crate) fn cursor_node(&self, in_thread: bool) -> Option<NodeId> {
        let cursor = self
            .row_cursor
            .as_ref()
            .filter(|c| c.in_thread == in_thread)?;
        if let Some(key) = &cursor.button
            && let Some(shown) = self.presses.borrow().get(key)
        {
            return Some(shown.id);
        }
        let rows = self.rows(in_thread);
        let at = rows.iter().position(|r| r.id == cursor.row)?;
        (at >= rows.len().saturating_sub(a11y::MAX_ROWS)).then(|| row_node(in_thread, at))
    }

    pub(crate) fn rows(&self, in_thread: bool) -> &[Row] {
        let log = if in_thread {
            self.state.inbox.thread.as_ref().map(|p| &p.log)
        } else {
            self.state.current_log()
        };
        log.map_or(&[], |l| &l.rows)
    }

    /// Whether the keyboard is on this message.
    pub(crate) fn on_row(&self, in_thread: bool, row: &str) -> bool {
        let cursor = self.row_cursor.as_ref();
        cursor.is_some_and(|c| c.in_thread == in_thread && c.row == row)
    }

    pub(crate) fn set_cursor(
        &mut self,
        in_thread: bool,
        at: usize,
        button: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(row) = self.rows(in_thread).get(at).map(|r| r.id.clone()) else {
            return;
        };
        self.row_cursor = Some(RowCursor {
            in_thread,
            row,
            at,
            button,
        });
        self.row_list(in_thread).scroll_to_reveal_item(at);
        window.focus(if in_thread {
            &self.thread_focus
        } else {
            &self.messages_focus
        });
        cx.notify();
    }

    /// To the next message (1) or the previous one (-1). A message taller than the list is
    /// scrolled through before it is left. True when there is none before this one.
    pub(crate) fn move_cursor(
        &mut self,
        in_thread: bool,
        step: isize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let rows = self.rows(in_thread);
        let Some(last) = rows.len().checked_sub(1) else {
            return true;
        };
        let cursor = self.row_cursor.as_ref();
        let cursor = cursor.filter(|c| c.in_thread == in_thread);
        let here = cursor.map(|c| rows.iter().position(|r| r.id == c.row).ok_or(c.at));
        let to = match here {
            Some(Ok(at)) => {
                if self.scroll_within(in_thread, at, step) {
                    cx.notify();
                    return false;
                }
                if step < 0 && at == 0 {
                    return true;
                }
                at.saturating_add_signed(step).min(last)
            }
            // The message is gone: the one that took its place.
            Some(Err(at)) => at.min(last),
            None => self.last_visible(in_thread).unwrap_or(last).min(last),
        };
        self.set_cursor(in_thread, to, None, window, cx);
        false
    }

    /// To the next button (1) of the message, or the previous one (-1).
    pub(crate) fn move_button(&mut self, step: isize, cx: &mut Context<Self>) {
        let Some(cursor) = &self.row_cursor else {
            return;
        };
        let presses = self.presses.borrow();
        let keys: Vec<&str> = presses
            .of_row(cursor)
            .map(|s| s.press.key.as_str())
            .collect();
        let at = cursor
            .button
            .as_deref()
            .and_then(|b| keys.iter().position(|k| *k == b));
        let to = match (at, step) {
            (None, 1..) => Some(0),
            (None, _) => None,
            // Before the first one is the message itself.
            (Some(0), ..0) => None,
            (Some(at), _) => Some(at.saturating_add_signed(step).min(keys.len() - 1)),
        };
        let button = to.and_then(|to| keys.get(to)).map(|k| k.to_string());
        drop(presses);
        if let Some(cursor) = &mut self.row_cursor {
            cursor.button = button;
        }
        cx.notify();
    }

    /// Enter in a message list: press the chosen button, or choose the first one.
    pub(crate) fn enter_row(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let button = self.row_cursor.as_ref().and_then(|c| c.button.clone());
        match button {
            Some(key) if self.press_named(&key, window, cx) => {}
            _ => {
                if let Some(cursor) = &mut self.row_cursor {
                    cursor.button = None;
                }
                self.move_button(1, cx);
            }
        }
    }

    fn scroll_within(&self, in_thread: bool, at: usize, step: isize) -> bool {
        let bounds = self.bounds.borrow();
        let (Some(row), Some(list)) = (
            bounds.get(&row_node(in_thread, at).0),
            bounds.get(&list_node(in_thread).0),
        ) else {
            return false;
        };
        let slack = gpui::px(1.);
        let hidden = if step < 0 {
            row.top() < list.top() - slack && row.bottom() > list.top()
        } else {
            row.bottom() > list.bottom() + slack && row.top() < list.bottom()
        };
        if hidden && row.size.height > list.size.height {
            let by = list.size.height * 0.5;
            let by = if step < 0 { -by } else { by };
            self.row_list(in_thread).scroll_by(by);
            return true;
        }
        false
    }

    fn last_visible(&self, in_thread: bool) -> Option<usize> {
        let bounds = self.bounds.borrow();
        let list = bounds.get(&list_node(in_thread).0)?;
        (0..self.rows(in_thread).len()).rev().find(|at| {
            bounds
                .get(&row_node(in_thread, *at).0)
                .is_some_and(|b| b.top() < list.bottom() && b.bottom() > list.top())
        })
    }
}

fn list_node(in_thread: bool) -> NodeId {
    if in_thread {
        a11y::THREAD_LIST
    } else {
        a11y::MESSAGES
    }
}

fn row_node(in_thread: bool, at: usize) -> NodeId {
    NodeId(if in_thread {
        a11y::thread_message_id(at)
    } else {
        a11y::message_id(at)
    })
}
