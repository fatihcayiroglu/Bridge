//! GPUI view for the Bridge composer: multi-line, wrapping, IME-aware text field.
//!
//! Extends the shape of GPUI's `examples/input.rs` (single line, no undo, buggy marked
//! selection mapping) to what a chat composer needs.

use std::borrow::Cow;
use std::ops::Range;

use gpui::{
    App, AvailableSpace, Bounds, ClipboardItem, Context, CursorStyle, Element, ElementId,
    ElementInputHandler, Entity, EntityInputHandler, EventEmitter, FocusHandle, Focusable, Global,
    GlobalElementId, Hsla, KeyBinding, LayoutId, MouseButton, MouseDownEvent, MouseMoveEvent,
    MouseUpEvent, PaintQuad, Pixels, Point, SharedString, Style, TextAlign, TextRun,
    UTF16Selection, UnderlineStyle, Window, WrappedLine, actions, div, fill, hsla, point,
    prelude::*, px, relative, rgb, rgba, size,
};

use crate::mask::{self, MASK_CHAR};
use crate::model::{EditKind, Motion, TextModel, utf16_to_utf8};
use crate::turkish::{self, CaseLocale};

actions!(
    bridge_text,
    [
        Backspace,
        Delete,
        DeleteWordLeft,
        DeleteWordRight,
        Left,
        Right,
        Up,
        Down,
        WordLeft,
        WordRight,
        Home,
        End,
        DocStart,
        DocEnd,
        SelectLeft,
        SelectRight,
        SelectUp,
        SelectDown,
        SelectWordLeft,
        SelectWordRight,
        SelectHome,
        SelectEnd,
        SelectDocStart,
        SelectDocEnd,
        SelectAll,
        Copy,
        Cut,
        Paste,
        Undo,
        Redo,
        Newline,
        Submit,
        Uppercase,
        Lowercase,
        ShowCharacterPalette,
    ]
);

pub const KEY_CONTEXT: &str = "BridgeTextField";

/// Default key bindings (Linux/Windows use Ctrl, macOS Cmd).
pub fn bind_keys(cx: &mut App) {
    let m = if cfg!(target_os = "macos") {
        "cmd"
    } else {
        "ctrl"
    };
    let w = if cfg!(target_os = "macos") {
        "alt"
    } else {
        "ctrl"
    };
    let ctx = Some(KEY_CONTEXT);
    cx.bind_keys([
        KeyBinding::new("backspace", Backspace, ctx),
        KeyBinding::new("shift-backspace", Backspace, ctx),
        KeyBinding::new("delete", Delete, ctx),
        KeyBinding::new(&format!("{w}-backspace"), DeleteWordLeft, ctx),
        KeyBinding::new(&format!("{w}-delete"), DeleteWordRight, ctx),
        KeyBinding::new("left", Left, ctx),
        KeyBinding::new("right", Right, ctx),
        KeyBinding::new("up", Up, ctx),
        KeyBinding::new("down", Down, ctx),
        KeyBinding::new(&format!("{w}-left"), WordLeft, ctx),
        KeyBinding::new(&format!("{w}-right"), WordRight, ctx),
        KeyBinding::new("home", Home, ctx),
        KeyBinding::new("end", End, ctx),
        KeyBinding::new(&format!("{m}-home"), DocStart, ctx),
        KeyBinding::new(&format!("{m}-end"), DocEnd, ctx),
        KeyBinding::new("shift-left", SelectLeft, ctx),
        KeyBinding::new("shift-right", SelectRight, ctx),
        KeyBinding::new("shift-up", SelectUp, ctx),
        KeyBinding::new("shift-down", SelectDown, ctx),
        KeyBinding::new(&format!("{w}-shift-left"), SelectWordLeft, ctx),
        KeyBinding::new(&format!("{w}-shift-right"), SelectWordRight, ctx),
        KeyBinding::new("shift-home", SelectHome, ctx),
        KeyBinding::new("shift-end", SelectEnd, ctx),
        KeyBinding::new(&format!("{m}-shift-home"), SelectDocStart, ctx),
        KeyBinding::new(&format!("{m}-shift-end"), SelectDocEnd, ctx),
        KeyBinding::new(&format!("{m}-a"), SelectAll, ctx),
        KeyBinding::new(&format!("{m}-c"), Copy, ctx),
        KeyBinding::new(&format!("{m}-x"), Cut, ctx),
        KeyBinding::new(&format!("{m}-v"), Paste, ctx),
        KeyBinding::new("shift-insert", Paste, ctx),
        KeyBinding::new(&format!("{m}-z"), Undo, ctx),
        KeyBinding::new(&format!("{m}-shift-z"), Redo, ctx),
        KeyBinding::new(&format!("{m}-y"), Redo, ctx),
        KeyBinding::new("enter", Submit, ctx),
        KeyBinding::new("shift-enter", Newline, ctx),
        // Ctrl+Shift+U is ibus' unicode entry on Linux; use Alt so the IME keeps it.
        KeyBinding::new("alt-u", Uppercase, ctx),
        KeyBinding::new("alt-l", Lowercase, ctx),
        KeyBinding::new("ctrl-cmd-space", ShowCharacterPalette, ctx),
    ]);
}

#[derive(Clone, Debug)]
pub enum TextFieldEvent {
    Changed,
    Submitted(String),
}

/// Layout produced by the last paint; used for hit testing, vertical motion and IME bounds.
#[derive(Clone)]
pub struct FieldLayout {
    /// (byte offset of logical line start, shaped+wrapped line, y offset of the line)
    pub lines: Vec<(usize, WrappedLine, Pixels)>,
    pub bounds: Bounds<Pixels>,
    pub line_height: Pixels,
    /// For a masked field: the model's character boundaries (see [`mask`]); `lines` then hold
    /// display offsets into the mask characters. Never the secret itself.
    pub mask_bounds: Option<Vec<usize>>,
}

impl FieldLayout {
    fn line_for_offset(&self, offset: usize) -> Option<&(usize, WrappedLine, Pixels)> {
        self.lines
            .iter()
            .rev()
            .find(|(start, _, _)| *start <= offset)
    }

    /// Window coordinates of the caret position for `offset`.
    pub fn position_for_offset(&self, offset: usize) -> Option<Point<Pixels>> {
        let offset = match &self.mask_bounds {
            Some(b) => mask::display_from(b, offset),
            None => offset,
        };
        let (start, line, y) = self.line_for_offset(offset)?;
        let p = line.position_for_index(offset - start, self.line_height)?;
        Some(point(
            self.bounds.left() + p.x,
            self.bounds.top() + *y + p.y,
        ))
    }

    /// Closest offset for a window-coordinate point.
    pub fn offset_for_point(&self, p: Point<Pixels>, text_len: usize) -> usize {
        let local = p - self.bounds.origin;
        if local.y < px(0.) {
            return 0;
        }
        for (start, line, y) in &self.lines {
            let h = line.size(self.line_height).height.max(self.line_height);
            if local.y < *y + h {
                let ix = match line
                    .closest_index_for_position(point(local.x, local.y - *y), self.line_height)
                {
                    Ok(ix) | Err(ix) => ix,
                };
                let display = start + ix.min(line.len());
                return match &self.mask_bounds {
                    Some(b) => mask::model_from(b, display),
                    None => display,
                };
            }
        }
        text_len
    }
}

pub struct TextField {
    focus_handle: FocusHandle,
    pub model: TextModel,
    pub placeholder: SharedString,
    pub case_locale: CaseLocale,
    pub multiline: bool,
    /// Let a consumer commit a submission before clearing the editor.
    pub defer_submit_clear: bool,
    /// It stands in something that has a ground and a margin already.
    pub bare: bool,
    layout: Option<FieldLayout>,
    is_selecting: bool,
    goal_x: Option<Pixels>,
    /// Every platform input-handler call, for the manual IME script and tests.
    pub ime_log: Vec<String>,
    log_to_stderr: bool,
    /// Password mode: see [`TextField::masked`].
    masked: bool,
    /// The person looks at what they wrote in it. Drawing only: it stays a secret for copying,
    /// for the input handler and for assistive technology.
    revealed: bool,
}

impl EventEmitter<TextFieldEvent> for TextField {}

impl Focusable for TextField {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl TextField {
    pub fn new(cx: &mut Context<Self>) -> Self {
        Self {
            focus_handle: cx.focus_handle().tab_stop(true),
            model: TextModel::default(),
            placeholder: "Mesaj gönder…".into(),
            case_locale: CaseLocale::Turkish,
            multiline: true,
            defer_submit_clear: false,
            bare: false,
            layout: None,
            is_selecting: false,
            goal_x: None,
            ime_log: Vec::new(),
            log_to_stderr: std::env::var_os("BRIDGE_TEXT_LOG").is_some(),
            masked: false,
            revealed: false,
        }
    }

    /// A single-line password field. `text()` still returns the secret (to submit it), but the
    /// field draws one [`MASK_CHAR`] per character, refuses copy and cut, never publishes the
    /// PRIMARY selection, gives the platform input handler mask characters instead of the text,
    /// and treats the value as one word (word motions and double-click reveal no structure).
    pub fn masked(cx: &mut Context<Self>) -> Self {
        Self {
            placeholder: SharedString::default(),
            multiline: false,
            masked: true,
            ..Self::new(cx)
        }
    }

    pub fn is_masked(&self) -> bool {
        self.masked
    }

    pub fn is_revealed(&self) -> bool {
        self.revealed
    }

    pub fn reveal(&mut self, revealed: bool, cx: &mut Context<Self>) {
        self.revealed = self.masked && revealed;
        cx.notify();
    }

    /// What the field draws for its value: the text, or its mask in password mode.
    pub fn display_text(&self) -> Cow<'_, str> {
        if self.masked && !self.revealed {
            Cow::Owned(mask::masked(self.model.text()))
        } else {
            Cow::Borrowed(self.model.text())
        }
    }

    pub fn text(&self) -> &str {
        self.model.text()
    }

    /// Where the next letter goes.
    pub fn cursor(&self) -> usize {
        self.model.cursor()
    }

    pub fn layout(&self) -> Option<&FieldLayout> {
        self.layout.as_ref()
    }

    /// Replace the entire value as one undoable edit.
    pub fn set_text(&mut self, text: &str, cx: &mut Context<Self>) {
        let text = self.normalize_paste(text);
        self.model
            .replace(0..self.model.text().len(), &text, EditKind::Other);
        self.changed(cx);
    }

    /// Insert plain text using the same selection, composition, and limits as paste.
    pub fn replace_selection(&mut self, text: &str, cx: &mut Context<Self>) {
        let text = self.normalize_paste(text);
        self.model.insert(&text, EditKind::Paste);
        self.changed(cx);
    }

    /// Set the anchor and focus as UTF-8 byte offsets, preserving selection direction.
    pub fn set_selection(&mut self, anchor: usize, focus: usize, cx: &mut Context<Self>) {
        self.model.select_range(anchor..focus);
        self.goal_x = None;
        self.selection_changed(cx);
    }

    /// Run the submit command shared by keyboard, button, and accessibility actions.
    pub fn request_submit(&mut self, cx: &mut Context<Self>) {
        if self.model.marked().is_some() {
            self.accept_preedit(cx);
            return;
        }
        let text = self.model.text().trim().to_string();
        if text.is_empty() {
            return;
        }
        if self.defer_submit_clear {
            cx.emit(TextFieldEvent::Submitted(self.model.text().to_string()));
        } else {
            self.model.reset("");
            cx.emit(TextFieldEvent::Submitted(text));
            self.changed(cx);
        }
    }

    /// Finish an accepted deferred submission.
    pub fn clear_submitted_text(&mut self, cx: &mut Context<Self>) {
        self.model.reset("");
        self.revealed = false;
        self.changed(cx);
    }

    fn normalize_paste(&self, text: &str) -> String {
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        if self.multiline {
            text
        } else {
            text.replace('\n', " ")
        }
    }

    fn log(&mut self, entry: String) {
        if self.log_to_stderr {
            eprintln!("[ime] {entry}");
        }
        self.ime_log.push(entry);
        if self.ime_log.len() > 200 {
            self.ime_log.remove(0);
        }
    }

    fn changed(&mut self, cx: &mut Context<Self>) {
        self.goal_x = None;
        self.publish_primary(cx);
        cx.emit(TextFieldEvent::Changed);
        cx.notify();
    }

    fn selection_changed(&mut self, cx: &mut Context<Self>) {
        self.publish_primary(cx);
        cx.notify();
    }

    fn ime_text(multiline: bool, text: &str) -> Cow<'_, str> {
        if multiline || !text.contains(['\r', '\n']) {
            Cow::Borrowed(text)
        } else {
            // A space for each line-break code unit keeps the preedit selection offsets valid.
            Cow::Owned(text.replace(['\r', '\n'], " "))
        }
    }

    fn accept_preedit(&mut self, cx: &mut Context<Self>) {
        if self.model.unmark() {
            self.changed(cx);
        } else {
            self.selection_changed(cx);
        }
    }

    #[allow(unused_variables)]
    fn publish_primary(&self, cx: &mut Context<Self>) {
        #[cfg(any(target_os = "linux", target_os = "freebsd"))]
        if !self.masked && !self.model.selection().is_empty() {
            cx.write_to_primary(ClipboardItem::new_string(
                self.model.selected_text().to_string(),
            ));
        }
    }

    fn motion(&mut self, motion: Motion, extend: bool, cx: &mut Context<Self>) {
        let motion = match motion {
            Motion::WordLeft if self.masked => Motion::LineStart,
            Motion::WordRight if self.masked => Motion::LineEnd,
            m => m,
        };
        if !matches!(motion, Motion::Up | Motion::Down) {
            self.goal_x = None;
        }
        if matches!(motion, Motion::Up | Motion::Down)
            && let Some(layout) = self.layout.clone()
            && let Some(pos) = layout.position_for_offset(self.model.cursor())
        {
            let x = *self.goal_x.get_or_insert(pos.x);
            let dy = if motion == Motion::Up {
                -layout.line_height
            } else {
                layout.line_height
            };
            let target_y = pos.y + dy + layout.line_height / 2.;
            let target = if target_y < layout.bounds.top() {
                0
            } else {
                layout.offset_for_point(point(x, target_y), self.model.text().len())
            };
            if extend {
                self.model.select_to(target)
            } else {
                self.model.move_to(target)
            }
        } else {
            self.model.apply_motion(motion, extend);
        }
        self.selection_changed(cx);
    }

    // ── action handlers ─────────────────────────────────────────────────────
    fn backspace(&mut self, _: &Backspace, _: &mut Window, cx: &mut Context<Self>) {
        self.model.backspace();
        self.changed(cx);
    }
    fn delete(&mut self, _: &Delete, _: &mut Window, cx: &mut Context<Self>) {
        self.model.delete_forward();
        self.changed(cx);
    }
    fn delete_word_left(&mut self, _: &DeleteWordLeft, _: &mut Window, cx: &mut Context<Self>) {
        if self.masked {
            // One word: delete to the start (or the selection).
            if self.model.selection().is_empty() {
                self.model.select_to(0);
            }
            self.model.backspace();
        } else {
            self.model.delete_word_left();
        }
        self.changed(cx);
    }
    fn delete_word_right(&mut self, _: &DeleteWordRight, _: &mut Window, cx: &mut Context<Self>) {
        if self.masked {
            if self.model.selection().is_empty() {
                self.model.select_to(self.model.text().len());
            }
            self.model.delete_forward();
        } else {
            self.model.delete_word_right();
        }
        self.changed(cx);
    }
    fn left(&mut self, _: &Left, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::Left, false, cx)
    }
    fn right(&mut self, _: &Right, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::Right, false, cx)
    }
    fn up(&mut self, _: &Up, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::Up, false, cx)
    }
    fn down(&mut self, _: &Down, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::Down, false, cx)
    }
    fn word_left(&mut self, _: &WordLeft, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::WordLeft, false, cx)
    }
    fn word_right(&mut self, _: &WordRight, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::WordRight, false, cx)
    }
    fn home(&mut self, _: &Home, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::LineStart, false, cx)
    }
    fn end(&mut self, _: &End, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::LineEnd, false, cx)
    }
    fn doc_start(&mut self, _: &DocStart, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::DocStart, false, cx)
    }
    fn doc_end(&mut self, _: &DocEnd, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::DocEnd, false, cx)
    }
    fn select_left(&mut self, _: &SelectLeft, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::Left, true, cx)
    }
    fn select_right(&mut self, _: &SelectRight, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::Right, true, cx)
    }
    fn select_up(&mut self, _: &SelectUp, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::Up, true, cx)
    }
    fn select_down(&mut self, _: &SelectDown, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::Down, true, cx)
    }
    fn select_word_left(&mut self, _: &SelectWordLeft, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::WordLeft, true, cx)
    }
    fn select_word_right(&mut self, _: &SelectWordRight, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::WordRight, true, cx)
    }
    fn select_home(&mut self, _: &SelectHome, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::LineStart, true, cx)
    }
    fn select_end(&mut self, _: &SelectEnd, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::LineEnd, true, cx)
    }
    fn select_doc_start(&mut self, _: &SelectDocStart, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::DocStart, true, cx)
    }
    fn select_doc_end(&mut self, _: &SelectDocEnd, _: &mut Window, cx: &mut Context<Self>) {
        self.motion(Motion::DocEnd, true, cx)
    }
    fn select_all(&mut self, _: &SelectAll, _: &mut Window, cx: &mut Context<Self>) {
        self.model.select_all();
        self.selection_changed(cx);
    }
    fn copy(&mut self, _: &Copy, _: &mut Window, cx: &mut Context<Self>) {
        if !self.masked && !self.model.selection().is_empty() {
            cx.write_to_clipboard(ClipboardItem::new_string(
                self.model.selected_text().to_string(),
            ));
        }
    }
    fn cut(&mut self, _: &Cut, _: &mut Window, cx: &mut Context<Self>) {
        if !self.masked && !self.model.selection().is_empty() {
            cx.write_to_clipboard(ClipboardItem::new_string(
                self.model.selected_text().to_string(),
            ));
            self.model
                .replace(self.model.selection(), "", EditKind::Other);
            self.changed(cx);
        }
    }
    fn paste(&mut self, _: &Paste, _: &mut Window, cx: &mut Context<Self>) {
        if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
            self.replace_selection(&text, cx);
        }
    }
    fn undo(&mut self, _: &Undo, _: &mut Window, cx: &mut Context<Self>) {
        if self.model.undo() {
            self.changed(cx);
        }
    }
    fn redo(&mut self, _: &Redo, _: &mut Window, cx: &mut Context<Self>) {
        if self.model.redo() {
            self.changed(cx);
        }
    }
    fn newline(&mut self, _: &Newline, _: &mut Window, cx: &mut Context<Self>) {
        if self.multiline {
            self.model.insert("\n", EditKind::Other);
            self.changed(cx);
        }
    }
    fn submit(&mut self, _: &Submit, _: &mut Window, cx: &mut Context<Self>) {
        self.request_submit(cx);
    }
    fn uppercase(&mut self, _: &Uppercase, _: &mut Window, cx: &mut Context<Self>) {
        let loc = self.case_locale;
        self.model
            .transform_selection(|s| turkish::to_upper(s, loc));
        self.changed(cx);
    }
    fn lowercase(&mut self, _: &Lowercase, _: &mut Window, cx: &mut Context<Self>) {
        let loc = self.case_locale;
        self.model
            .transform_selection(|s| turkish::to_lower(s, loc));
        self.changed(cx);
    }
    fn show_character_palette(
        &mut self,
        _: &ShowCharacterPalette,
        window: &mut Window,
        _: &mut Context<Self>,
    ) {
        window.show_character_palette();
    }

    // ── mouse ───────────────────────────────────────────────────────────────
    fn offset_at(&self, p: Point<Pixels>) -> usize {
        self.layout
            .as_ref()
            .map(|l| l.offset_for_point(p, self.model.text().len()))
            .unwrap_or(self.model.text().len())
    }

    fn on_mouse_down(&mut self, ev: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.focus_handle);
        let o = self.offset_at(ev.position);
        self.goal_x = None;
        match ev.click_count {
            2 if self.masked => self.model.select_range(self.model.line_range_at(o)),
            2 => self.model.select_range(self.model.word_range_at(o)),
            n if n >= 3 => self.model.select_range(self.model.line_range_at(o)),
            _ => {
                self.is_selecting = true;
                if ev.modifiers.shift {
                    self.model.select_to(o)
                } else {
                    self.model.move_to(o)
                }
            }
        }
        self.selection_changed(cx);
    }

    fn on_middle_down(&mut self, _ev: &MouseDownEvent, _w: &mut Window, _cx: &mut Context<Self>) {
        #[cfg(any(target_os = "linux", target_os = "freebsd"))]
        {
            let o = self.offset_at(_ev.position);
            if let Some(text) = _cx.read_from_primary().and_then(|i| i.text()) {
                self.model.move_to(o);
                self.replace_selection(&text, _cx);
            }
        }
    }

    fn on_mouse_up(&mut self, _: &MouseUpEvent, _: &mut Window, _: &mut Context<Self>) {
        self.is_selecting = false;
    }

    fn on_mouse_move(&mut self, ev: &MouseMoveEvent, _: &mut Window, cx: &mut Context<Self>) {
        if self.is_selecting {
            let o = self.offset_at(ev.position);
            self.model.select_to(o);
            self.selection_changed(cx);
        }
    }
}

// ── Platform IME bridge ────────────────────────────────────────────────────
impl EntityInputHandler for TextField {
    fn text_for_range(
        &mut self,
        range_utf16: Range<usize>,
        actual_range: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
        let r = self.model.range_from_utf16(&range_utf16);
        let r = r.start.min(r.end)..r.end.max(r.start);
        let r16 = self.model.range_to_utf16(&r);
        actual_range.replace(r16.clone());
        if self.masked {
            // Same UTF-16 length, so the IME's offsets stay valid; never the secret.
            return Some(MASK_CHAR.to_string().repeat(r16.len()));
        }
        Some(self.model.text()[r].to_string())
    }

    fn selected_text_range(
        &mut self,
        _ignore_disabled_input: bool,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        Some(UTF16Selection {
            range: self.model.range_to_utf16(&self.model.selection()),
            reversed: self.model.reversed(),
        })
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        self.model.marked().map(|r| self.model.range_to_utf16(&r))
    }

    fn unmark_text(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        self.log("unmark_text".into());
        self.accept_preedit(cx);
    }

    fn replace_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        text: &str,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // Content-free: typed or composed text is never logged or retained, only its UTF-16 length (G4, 2026-12-10).
        self.log(format!(
            "replace_text_in_range {range_utf16:?} len16={}",
            text.encode_utf16().count()
        ));
        let range = range_utf16.map(|r| self.model.range_from_utf16(&r));
        let text = Self::ime_text(self.multiline, text);
        self.model.commit(range, &text);
        self.changed(cx);
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        new_selected_range_utf16: Option<Range<usize>>,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.log(format!(
            "replace_and_mark_text_in_range {range_utf16:?} len16={} sel={new_selected_range_utf16:?}",
            new_text.encode_utf16().count()
        ));
        let range = range_utf16.map(|r| self.model.range_from_utf16(&r));
        let new_text = Self::ime_text(self.multiline, new_text);
        // The new selection is relative to `new_text`, in UTF-16 units of `new_text`.
        let sel = new_selected_range_utf16
            .map(|r| utf16_to_utf8(&new_text, r.start)..utf16_to_utf8(&new_text, r.end));
        self.model.replace_and_mark(range, &new_text, sel);
        self.changed(cx);
    }

    fn bounds_for_range(
        &mut self,
        range_utf16: Range<usize>,
        _element_bounds: Bounds<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let layout = self.layout.as_ref()?;
        let r = self.model.range_from_utf16(&range_utf16);
        let a = layout.position_for_offset(r.start)?;
        let b = layout.position_for_offset(r.end).unwrap_or(a);
        let end_x = if (b.y - a.y).abs() < px(0.5) && b.x > a.x {
            b.x
        } else {
            a.x + px(1.)
        };
        Some(Bounds::from_corners(
            a,
            point(end_x, a.y + layout.line_height),
        ))
    }

    fn character_index_for_point(
        &mut self,
        p: Point<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<usize> {
        let layout = self.layout.as_ref()?;
        let o = layout.offset_for_point(p, self.model.text().len());
        Some(self.model.to_utf16(o))
    }
}

// ── Element ────────────────────────────────────────────────────────────────
struct TextFieldElement {
    field: Entity<TextField>,
}

struct Prepaint {
    lines: Vec<(usize, WrappedLine, Pixels)>,
    selections: Vec<PaintQuad>,
    caret: Option<PaintQuad>,
    line_height: Pixels,
    mask_bounds: Option<Vec<usize>>,
}

impl IntoElement for TextFieldElement {
    type Element = Self;
    fn into_element(self) -> Self {
        self
    }
}

/// The colours of every field, for an application that has themes.
#[derive(Debug, Clone, Copy)]
pub struct FieldColors {
    pub ground: Hsla,
    /// Around a field, and around the one that is written in.
    pub edge: Hsla,
    pub focus: Hsla,
    pub text: Hsla,
    pub placeholder: Hsla,
}

impl Global for FieldColors {}

impl FieldColors {
    fn of(cx: &App) -> Self {
        cx.try_global().copied().unwrap_or(FieldColors {
            ground: rgb(0x383a40).into(),
            edge: rgb(0x4e5058).into(),
            focus: rgb(0x5865f2).into(),
            text: rgb(0xdbdee1).into(),
            placeholder: hsla(0., 0., 0.5, 0.6),
        })
    }
}

fn runs_for(
    field: &TextField,
    colors: FieldColors,
    window: &Window,
) -> (SharedString, Vec<TextRun>) {
    let style = window.text_style();
    let empty = field.model.text().is_empty();
    let (text, color) = if empty {
        (field.placeholder.clone(), colors.placeholder)
    } else {
        (
            SharedString::from(field.display_text().into_owned()),
            style.color,
        )
    };
    let base = TextRun {
        len: text.len(),
        font: style.font(),
        color,
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    // Marked (preedit) offsets are model offsets; a masked field draws no preedit underline.
    let runs = match field.model.marked().filter(|_| !empty && !field.masked) {
        Some(m) => vec![
            TextRun {
                len: m.start,
                ..base.clone()
            },
            TextRun {
                len: m.end - m.start,
                underline: Some(UnderlineStyle {
                    color: Some(color),
                    thickness: px(1.),
                    wavy: false,
                }),
                ..base.clone()
            },
            TextRun {
                len: text.len() - m.end,
                ..base
            },
        ]
        .into_iter()
        .filter(|r| r.len > 0)
        .collect(),
        None => vec![base],
    };
    (text, runs)
}

impl Element for TextFieldElement {
    type RequestLayoutState = ();
    type PrepaintState = Prepaint;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&gpui::InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        let (text, runs) = runs_for(self.field.read(cx), FieldColors::of(cx), window);
        let font_size = window.text_style().font_size.to_pixels(window.rem_size());
        let line_height = window.line_height();
        let mut style = Style::default();
        style.size.width = relative(1.).into();
        let id = window.request_measured_layout(style, move |known, avail, window, _cx| {
            let width = known.width.or(match avail.width {
                AvailableSpace::Definite(w) => Some(w),
                _ => None,
            });
            let lines = window
                .text_system()
                .shape_text(text.clone(), font_size, &runs, width, None)
                .unwrap_or_default();
            let h: Pixels = lines
                .iter()
                .map(|l| l.size(line_height).height.max(line_height))
                .fold(px(0.), |a, b| a + b);
            let w = width.unwrap_or_else(|| {
                lines
                    .iter()
                    .map(|l| l.width())
                    .fold(px(0.), |a, b| a.max(b))
            });
            size(w, h.max(line_height))
        });
        (id, ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&gpui::InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) -> Prepaint {
        let field = self.field.read(cx);
        let (text, runs) = runs_for(field, FieldColors::of(cx), window);
        let font_size = window.text_style().font_size.to_pixels(window.rem_size());
        let lh = window.line_height();
        let shaped = window
            .text_system()
            .shape_text(text, font_size, &runs, Some(bounds.size.width), None)
            .unwrap_or_default();
        let empty = field.model.text().is_empty();
        let mut lines = Vec::new();
        let (mut start, mut y) = (0usize, px(0.));
        for line in shaped {
            let len = line.len();
            let h = line.size(lh).height.max(lh);
            lines.push((start, line, y));
            start += len + 1;
            y += h;
        }
        let hidden = field.masked && !field.revealed;
        let mask_bounds = hidden.then(|| mask::boundaries(field.model.text()));
        let layout = FieldLayout {
            lines: lines.clone(),
            bounds,
            line_height: lh,
            mask_bounds: mask_bounds.clone(),
        };
        let model = &field.model;
        let (caret_off, sel) = if empty {
            (0, 0..0)
        } else {
            (model.cursor(), model.selection())
        };

        let mut selections = Vec::new();
        if !sel.is_empty()
            && let (Some(a), Some(b)) = (
                layout.position_for_offset(sel.start),
                layout.position_for_offset(sel.end),
            )
        {
            let color = rgba(0x3b82f655);
            if (a.y - b.y).abs() < px(0.5) {
                selections.push(fill(Bounds::from_corners(a, point(b.x, b.y + lh)), color));
            } else {
                selections.push(fill(
                    Bounds::from_corners(a, point(bounds.right(), a.y + lh)),
                    color,
                ));
                if b.y > a.y + lh {
                    selections.push(fill(
                        Bounds::from_corners(
                            point(bounds.left(), a.y + lh),
                            point(bounds.right(), b.y),
                        ),
                        color,
                    ));
                }
                selections.push(fill(
                    Bounds::from_corners(point(bounds.left(), b.y), point(b.x, b.y + lh)),
                    color,
                ));
            }
        }
        let caret = layout
            .position_for_offset(caret_off)
            .map(|p| fill(Bounds::new(p, size(px(2.), lh)), rgb(0x3b82f6)));
        Prepaint {
            lines,
            selections,
            caret,
            line_height: lh,
            mask_bounds,
        }
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&gpui::InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        prepaint: &mut Prepaint,
        window: &mut Window,
        cx: &mut App,
    ) {
        let focus = self.field.read(cx).focus_handle.clone();
        window.handle_input(
            &focus,
            ElementInputHandler::new(bounds, self.field.clone()),
            cx,
        );
        for q in prepaint.selections.drain(..) {
            window.paint_quad(q);
        }
        let lh = prepaint.line_height;
        for (_, line, y) in &prepaint.lines {
            line.paint(
                point(bounds.left(), bounds.top() + *y),
                lh,
                TextAlign::Left,
                Some(bounds),
                window,
                cx,
            )
            .ok();
        }
        if focus.is_focused(window)
            && let Some(c) = prepaint.caret.take()
        {
            window.paint_quad(c);
        }
        let layout = FieldLayout {
            lines: std::mem::take(&mut prepaint.lines),
            bounds,
            line_height: lh,
            mask_bounds: prepaint.mask_bounds.take(),
        };
        self.field.update(cx, |f, _| f.layout = Some(layout));
    }
}

impl Render for TextField {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let colors = FieldColors::of(cx);
        div()
            .id("bridge-text-field")
            .key_context(KEY_CONTEXT)
            .track_focus(&self.focus_handle(cx))
            .cursor(CursorStyle::IBeam)
            .on_action(cx.listener(Self::backspace))
            .on_action(cx.listener(Self::delete))
            .on_action(cx.listener(Self::delete_word_left))
            .on_action(cx.listener(Self::delete_word_right))
            .on_action(cx.listener(Self::left))
            .on_action(cx.listener(Self::right))
            .on_action(cx.listener(Self::up))
            .on_action(cx.listener(Self::down))
            .on_action(cx.listener(Self::word_left))
            .on_action(cx.listener(Self::word_right))
            .on_action(cx.listener(Self::home))
            .on_action(cx.listener(Self::end))
            .on_action(cx.listener(Self::doc_start))
            .on_action(cx.listener(Self::doc_end))
            .on_action(cx.listener(Self::select_left))
            .on_action(cx.listener(Self::select_right))
            .on_action(cx.listener(Self::select_up))
            .on_action(cx.listener(Self::select_down))
            .on_action(cx.listener(Self::select_word_left))
            .on_action(cx.listener(Self::select_word_right))
            .on_action(cx.listener(Self::select_home))
            .on_action(cx.listener(Self::select_end))
            .on_action(cx.listener(Self::select_doc_start))
            .on_action(cx.listener(Self::select_doc_end))
            .on_action(cx.listener(Self::select_all))
            .on_action(cx.listener(Self::copy))
            .on_action(cx.listener(Self::cut))
            .on_action(cx.listener(Self::paste))
            .on_action(cx.listener(Self::undo))
            .on_action(cx.listener(Self::redo))
            .on_action(cx.listener(Self::newline))
            .on_action(cx.listener(Self::submit))
            .on_action(cx.listener(Self::uppercase))
            .on_action(cx.listener(Self::lowercase))
            .on_action(cx.listener(Self::show_character_palette))
            .on_mouse_down(MouseButton::Left, cx.listener(Self::on_mouse_down))
            .on_mouse_down(MouseButton::Middle, cx.listener(Self::on_middle_down))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::on_mouse_up))
            .on_mouse_up_out(MouseButton::Left, cx.listener(Self::on_mouse_up))
            .on_mouse_move(cx.listener(Self::on_mouse_move))
            .w_full()
            .p(px(8.))
            .rounded(px(6.))
            .when(!self.bare, |d| {
                let edge = d.bg(colors.ground).border_1().border_color(colors.edge);
                edge.focus(|d| d.border_color(colors.focus))
            })
            .text_color(colors.text)
            .text_size(px(16.))
            .line_height(px(22.))
            .child(TextFieldElement { field: cx.entity() })
    }
}
