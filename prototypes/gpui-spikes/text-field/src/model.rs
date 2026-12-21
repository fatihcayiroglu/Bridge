//! Platform-independent editing model for the Bridge composer.
//!
//! All offsets are UTF-8 byte offsets into `text` and always lie on `char` boundaries.
//! Caret motion steps over extended grapheme clusters, so emoji ZWJ sequences, flags and
//! `İ` written as `I` + U+0307 behave as one character. The platform IME speaks UTF-16;
//! conversion helpers live here so the GPUI view stays thin.

use std::ops::Range;
use std::time::{Duration, Instant};
use unicode_segmentation::UnicodeSegmentation;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum EditKind {
    /// Single keystroke insertions; coalesced per word.
    Typing,
    /// IME composition (marked text) and its commit; one undo step per composition.
    Ime,
    /// Backspace/delete runs; coalesced.
    Delete,
    Paste,
    Other,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Motion {
    Left,
    Right,
    WordLeft,
    WordRight,
    LineStart,
    LineEnd,
    DocStart,
    DocEnd,
    /// Logical-line vertical motion (fallback when no layout is available).
    Up,
    Down,
}

#[derive(Clone, Debug)]
struct Edit {
    start: usize,
    old: String,
    new: String,
}

impl Edit {
    /// Store only the changed span, at UTF-8 boundaries in both versions.
    fn between(before: &str, after: &str) -> Option<Self> {
        let start = before
            .chars()
            .zip(after.chars())
            .take_while(|(a, b)| a == b)
            .map(|(ch, _)| ch.len_utf8())
            .sum::<usize>();
        if start == before.len() && start == after.len() {
            return None;
        }
        let suffix = before[start..]
            .chars()
            .rev()
            .zip(after[start..].chars().rev())
            .take_while(|(a, b)| a == b)
            .map(|(ch, _)| ch.len_utf8())
            .sum::<usize>();
        Some(Self {
            start,
            old: before[start..before.len() - suffix].to_owned(),
            new: after[start..after.len() - suffix].to_owned(),
        })
    }
}

#[derive(Clone, Debug)]
struct Composition {
    marked: Range<usize>,
    text_before: String,
    selection_before: (Range<usize>, bool),
}

#[derive(Clone, Debug)]
struct Transaction {
    edits: Vec<Edit>,
    sel_before: (Range<usize>, bool),
    sel_after: (Range<usize>, bool),
    kind: EditKind,
    at: Instant,
}

const COALESCE_WINDOW: Duration = Duration::from_millis(1500);

#[derive(Clone, Debug)]
pub struct TextModel {
    text: String,
    selection: Range<usize>,
    reversed: bool,
    composition: Option<Composition>,
    undo: Vec<Transaction>,
    redo: Vec<Transaction>,
    coalesce_open: bool,
    goal_column: Option<usize>,
    /// Maximum length in Unicode scalar values (Discord-style message limit). `None` = unlimited.
    pub max_chars: Option<usize>,
}

impl Default for TextModel {
    fn default() -> Self {
        Self::new("")
    }
}

impl TextModel {
    pub fn new(text: &str) -> Self {
        Self {
            text: text.to_string(),
            selection: text.len()..text.len(),
            reversed: false,
            composition: None,
            undo: Vec::new(),
            redo: Vec::new(),
            coalesce_open: false,
            goal_column: None,
            max_chars: None,
        }
    }

    // ── accessors ────────────────────────────────────────────────────────────
    pub fn text(&self) -> &str {
        &self.text
    }
    pub fn selection(&self) -> Range<usize> {
        self.selection.clone()
    }
    pub fn reversed(&self) -> bool {
        self.reversed
    }
    pub fn marked(&self) -> Option<Range<usize>> {
        self.composition.as_ref().map(|state| state.marked.clone())
    }
    pub fn cursor(&self) -> usize {
        if self.reversed {
            self.selection.start
        } else {
            self.selection.end
        }
    }
    pub fn anchor(&self) -> usize {
        if self.reversed {
            self.selection.end
        } else {
            self.selection.start
        }
    }
    pub fn selected_text(&self) -> &str {
        &self.text[self.selection.clone()]
    }
    pub fn can_undo(&self) -> bool {
        self.composition.is_some() || !self.undo.is_empty()
    }
    pub fn can_redo(&self) -> bool {
        self.composition.is_none() && !self.redo.is_empty()
    }

    /// Replace everything and forget history (e.g. after a message is sent).
    pub fn reset(&mut self, text: &str) {
        let max = self.max_chars;
        *self = Self::new(text);
        self.max_chars = max;
    }

    // ── boundaries ───────────────────────────────────────────────────────────
    pub fn clamp(&self, offset: usize) -> usize {
        let mut o = offset.min(self.text.len());
        while !self.text.is_char_boundary(o) {
            o -= 1;
        }
        o
    }

    pub fn prev_grapheme(&self, offset: usize) -> usize {
        self.text
            .grapheme_indices(true)
            .rev()
            .find_map(|(i, _)| (i < offset).then_some(i))
            .unwrap_or(0)
    }

    pub fn next_grapheme(&self, offset: usize) -> usize {
        self.text
            .grapheme_indices(true)
            .find_map(|(i, _)| (i > offset).then_some(i))
            .unwrap_or(self.text.len())
    }

    fn is_word(seg: &str) -> bool {
        seg.chars().any(|c| c.is_alphanumeric() || c == '_')
    }

    /// Byte offsets used by word-wise navigation, also exposed to accessibility clients.
    pub fn word_starts(&self) -> impl Iterator<Item = usize> {
        self.text
            .split_word_bound_indices()
            .filter_map(|(i, segment)| Self::is_word(segment).then_some(i))
    }

    /// Start of the word at or before `offset` (Ctrl+Left semantics).
    pub fn prev_word_start(&self, offset: usize) -> usize {
        self.text
            .split_word_bound_indices()
            .rev()
            .find_map(|(i, s)| (i < offset && Self::is_word(s)).then_some(i))
            .unwrap_or(0)
    }

    /// End of the word at or after `offset` (Ctrl+Right semantics).
    pub fn next_word_end(&self, offset: usize) -> usize {
        self.text
            .split_word_bound_indices()
            .find_map(|(i, s)| (i + s.len() > offset && Self::is_word(s)).then_some(i + s.len()))
            .unwrap_or(self.text.len())
    }

    /// Word (or single non-word segment) containing `offset`, for double-click.
    pub fn word_range_at(&self, offset: usize) -> Range<usize> {
        let offset = self.clamp(offset);
        for (i, s) in self.text.split_word_bound_indices() {
            if offset >= i && offset < i + s.len() {
                return i..i + s.len();
            }
        }
        // at end of text: select the last segment
        self.text
            .split_word_bound_indices()
            .last()
            .map(|(i, s)| i..i + s.len())
            .unwrap_or(0..0)
    }

    pub fn line_start(&self, offset: usize) -> usize {
        self.text[..offset].rfind('\n').map(|i| i + 1).unwrap_or(0)
    }

    pub fn line_end(&self, offset: usize) -> usize {
        self.text[offset..]
            .find('\n')
            .map(|i| offset + i)
            .unwrap_or(self.text.len())
    }

    pub fn line_range_at(&self, offset: usize) -> Range<usize> {
        let offset = self.clamp(offset);
        self.line_start(offset)..self.line_end(offset)
    }

    fn column_of(&self, offset: usize) -> usize {
        self.text[self.line_start(offset)..offset]
            .graphemes(true)
            .count()
    }

    fn offset_for_column(&self, line_start: usize, column: usize) -> usize {
        let end = self.line_end(line_start);
        self.text[line_start..end]
            .grapheme_indices(true)
            .nth(column)
            .map(|(i, _)| line_start + i)
            .unwrap_or(end)
    }

    // ── selection / motion ───────────────────────────────────────────────────
    pub fn move_to(&mut self, offset: usize) {
        let o = self.clamp(offset);
        self.selection = o..o;
        self.reversed = false;
        self.coalesce_open = false;
    }

    pub fn select_to(&mut self, offset: usize) {
        let o = self.clamp(offset);
        let anchor = self.anchor();
        if o < anchor {
            self.selection = o..anchor;
            self.reversed = true;
        } else {
            self.selection = anchor..o;
            self.reversed = false;
        }
        self.coalesce_open = false;
    }

    pub fn select_range(&mut self, range: Range<usize>) {
        let (s, e) = (self.clamp(range.start), self.clamp(range.end));
        self.selection = s.min(e)..s.max(e);
        self.reversed = e < s;
        self.coalesce_open = false;
    }

    pub fn select_all(&mut self) {
        self.select_range(0..self.text.len());
    }

    pub fn motion_target(&mut self, motion: Motion) -> usize {
        let c = self.cursor();
        if !matches!(motion, Motion::Up | Motion::Down) {
            self.goal_column = None;
        }
        match motion {
            Motion::Left => self.prev_grapheme(c),
            Motion::Right => self.next_grapheme(c),
            Motion::WordLeft => self.prev_word_start(c),
            Motion::WordRight => self.next_word_end(c),
            Motion::LineStart => self.line_start(c),
            Motion::LineEnd => self.line_end(c),
            Motion::DocStart => 0,
            Motion::DocEnd => self.text.len(),
            Motion::Up | Motion::Down => {
                let col = match self.goal_column {
                    Some(col) => col,
                    None => {
                        let col = self.column_of(c);
                        self.goal_column = Some(col);
                        col
                    }
                };
                let ls = self.line_start(c);
                if motion == Motion::Up {
                    if ls == 0 {
                        return 0;
                    }
                    let prev_start = self.line_start(ls - 1);
                    self.offset_for_column(prev_start, col)
                } else {
                    let le = self.line_end(c);
                    if le == self.text.len() {
                        return self.text.len();
                    }
                    self.offset_for_column(le + 1, col)
                }
            }
        }
    }

    /// Apply a motion. Without `extend`, Left/Right on a non-empty selection collapse it.
    pub fn apply_motion(&mut self, motion: Motion, extend: bool) {
        if !extend && !self.selection.is_empty() && matches!(motion, Motion::Left | Motion::Right) {
            let o = if motion == Motion::Left {
                self.selection.start
            } else {
                self.selection.end
            };
            self.move_to(o);
            return;
        }
        let goal = self.goal_column;
        let t = self.motion_target(motion);
        if extend {
            self.select_to(t)
        } else {
            self.move_to(t)
        }
        if matches!(motion, Motion::Up | Motion::Down) {
            self.goal_column = goal.or(self.goal_column);
        }
    }

    // ── editing ──────────────────────────────────────────────────────────────
    fn limit_insert<'a>(&self, range: &Range<usize>, new: &'a str) -> &'a str {
        let Some(max) = self.max_chars else {
            return new;
        };
        let remaining_after = self.text.chars().count() - self.text[range.clone()].chars().count();
        let budget = max.saturating_sub(remaining_after);
        let mut taken = 0usize;
        let mut end = 0usize;
        for (i, g) in new.grapheme_indices(true) {
            let n = g.chars().count();
            if taken + n > budget {
                break;
            }
            taken += n;
            end = i + g.len();
        }
        &new[..end]
    }

    /// Core primitive: replace `range` with `new`, record undo, place caret after insert.
    pub fn replace(&mut self, range: Range<usize>, new: &str, kind: EditKind) {
        self.replace_with_selection(range, new, kind, None);
    }

    fn normalized_range(&self, range: Range<usize>) -> Range<usize> {
        self.clamp(range.start.min(range.end))..self.clamp(range.end.max(range.start))
    }

    fn replace_with_selection(
        &mut self,
        range: Range<usize>,
        new: &str,
        kind: EditKind,
        select_inserted: Option<bool>,
    ) {
        let range = self.normalized_range(range);
        let new = self.limit_insert(&range, new);
        if range.is_empty() && new.is_empty() {
            return;
        }
        let sel_before = (self.selection.clone(), self.reversed);
        let old = self.text[range.clone()].to_string();
        self.text.replace_range(range.clone(), new);
        let caret = range.start + new.len();
        self.selection = select_inserted.map_or(caret, |_| range.start)..caret;
        self.reversed = select_inserted.unwrap_or(false) && !self.selection.is_empty();
        self.goal_column = None;
        if let Some(composition) = self.composition.take() {
            self.finish_composition(composition);
        } else if old != new {
            self.record(
                Edit {
                    start: range.start,
                    old,
                    new: new.to_owned(),
                },
                sel_before,
                kind,
            );
        }
    }

    fn record(&mut self, edit: Edit, sel_before: (Range<usize>, bool), kind: EditKind) {
        self.redo.clear();
        let now = Instant::now();
        let sel_after = (self.selection.clone(), self.reversed);
        if let Some(last) = self.undo.last_mut() {
            let same_kind = last.kind == kind;
            let fresh = now.duration_since(last.at) < COALESCE_WINDOW;
            let can = match kind {
                EditKind::Typing => {
                    let prev = last.edits.last().unwrap();
                    let contiguous =
                        prev.start + prev.new.len() == edit.start && edit.old.is_empty();
                    let word_break = prev.new.ends_with(char::is_whitespace)
                        && !edit.new.starts_with(char::is_whitespace);
                    same_kind && fresh && contiguous && !word_break && self.coalesce_open
                }
                EditKind::Delete => same_kind && fresh && self.coalesce_open,
                _ => false,
            };
            if can {
                last.edits.push(edit);
                last.sel_after = sel_after;
                last.at = now;
                self.coalesce_open = true;
                return;
            }
        }
        self.undo.push(Transaction {
            edits: vec![edit],
            sel_before,
            sel_after,
            kind,
            at: now,
        });
        self.coalesce_open = true;
        // Bound history memory.
        if self.undo.len() > 500 {
            self.undo.remove(0);
        }
    }

    pub fn insert(&mut self, new: &str, kind: EditKind) {
        let range = self.marked().unwrap_or(self.selection.clone());
        self.replace(range, new, kind);
    }

    pub fn backspace(&mut self) {
        if self.selection.is_empty() {
            let c = self.cursor();
            let start = self.prev_grapheme_for_delete(c);
            self.replace(start..c, "", EditKind::Delete);
        } else {
            self.replace(self.selection.clone(), "", EditKind::Delete);
        }
    }

    /// Backspace removes one *grapheme* except for scripts where users expect to
    /// remove one code point of a cluster (Indic/Hebrew/Arabic marks). Emoji, flags
    /// and Latin+combining sequences (e.g. "I\u{307}") are removed whole.
    fn prev_grapheme_for_delete(&self, c: usize) -> usize {
        let g = self.prev_grapheme(c);
        let cluster = &self.text[g..c];
        let mut chars = cluster.chars();
        let first = chars.next();
        let has_rtl_or_indic_marks =
            first.is_some_and(|f| matches!(f as u32, 0x0590..=0x08FF | 0x0900..=0x0DFF));
        if has_rtl_or_indic_marks && cluster.chars().count() > 1 {
            let last = cluster.char_indices().last().unwrap().0;
            g + last
        } else {
            g
        }
    }

    pub fn delete_forward(&mut self) {
        if self.selection.is_empty() {
            let c = self.cursor();
            let end = self.next_grapheme(c);
            self.replace(c..end, "", EditKind::Delete);
        } else {
            self.replace(self.selection.clone(), "", EditKind::Delete);
        }
    }

    pub fn delete_word_left(&mut self) {
        if !self.selection.is_empty() {
            return self.backspace();
        }
        let c = self.cursor();
        let s = self.prev_word_start(c);
        self.replace(s..c, "", EditKind::Other);
    }

    pub fn delete_word_right(&mut self) {
        if !self.selection.is_empty() {
            return self.delete_forward();
        }
        let c = self.cursor();
        let e = self.next_word_end(c);
        self.replace(c..e, "", EditKind::Other);
    }

    /// Replace the selection with `f(selection)` and keep it selected (case mapping etc).
    pub fn transform_selection(&mut self, f: impl Fn(&str) -> String) {
        if self.selection.is_empty() {
            return;
        }
        let r = self.selection.clone();
        let new = f(&self.text[r.clone()]);
        self.replace_with_selection(r, &new, EditKind::Other, Some(self.reversed));
        self.coalesce_open = false;
    }

    // ── IME ──────────────────────────────────────────────────────────────────
    /// `setMarkedText` / preedit: replace `range` (or the marked range, or the selection)
    /// with `new` and mark it. `new_sel` is relative to `new` (UTF-8 here).
    /// An empty preedit cancels the active composition.
    pub fn replace_and_mark(
        &mut self,
        range: Option<Range<usize>>,
        new: &str,
        new_sel: Option<Range<usize>>,
    ) {
        if new.is_empty() {
            self.cancel_composition();
            return;
        }
        let range = range
            .or_else(|| self.marked())
            .unwrap_or_else(|| self.selection());
        let range = self.normalized_range(range);
        let start = range.start;
        let marked = start..start + new.len();
        let mut composition = self.composition.take().unwrap_or_else(|| Composition {
            marked: marked.clone(),
            text_before: self.text.clone(),
            selection_before: (self.selection.clone(), self.reversed),
        });

        // The IME may display text beyond the message limit while composing.
        self.text.replace_range(range, new);
        let sel = new_sel.unwrap_or(new.len()..new.len());
        let anchor = start + sel.start.min(new.len());
        let cursor = start + sel.end.min(new.len());
        self.select_range(anchor..cursor);
        self.goal_column = None;
        composition.marked = marked;
        self.composition = Some(composition);
    }

    /// `insertText` / commit. Replaces the marked range if any.
    pub fn commit(&mut self, range: Option<Range<usize>>, new: &str) {
        let range = range.map(|r| self.normalized_range(r));
        let marked = self.marked();
        // GPUI can express cancellation as an empty commit, with or without the marked range.
        if new.is_empty() && (range.is_none() || range == marked) {
            self.cancel_composition();
            return;
        }
        let range = range.or(marked).unwrap_or_else(|| self.selection());
        let kind = if new.graphemes(true).count() <= 1 {
            EditKind::Typing
        } else {
            EditKind::Paste
        };
        self.replace(range, new, kind);
    }

    /// Accept the current preedit in place. Returns whether the text was shortened to fit.
    pub fn unmark(&mut self) -> bool {
        let Some(composition) = self.composition.take() else {
            self.coalesce_open = false;
            return false;
        };
        let range = &composition.marked;
        let kept = self.limit_insert(range, &self.text[range.clone()]).len();
        let removed = range.start + kept..range.end;
        let shortened = !removed.is_empty();
        if shortened {
            self.text.replace_range(removed.clone(), "");
            let remap =
                |offset: usize| offset - offset.saturating_sub(removed.start).min(removed.len());
            self.selection = remap(self.selection.start)..remap(self.selection.end);
            self.reversed &= !self.selection.is_empty();
        }
        self.finish_composition(composition);
        shortened
    }

    /// Discard the entire preedit and restore its original selection and text.
    pub fn cancel_composition(&mut self) -> bool {
        let Some(composition) = self.composition.take() else {
            return false;
        };
        self.text = composition.text_before;
        (self.selection, self.reversed) = composition.selection_before;
        self.goal_column = None;
        self.coalesce_open = false;
        true
    }

    fn finish_composition(&mut self, composition: Composition) {
        if let Some(edit) = Edit::between(&composition.text_before, &self.text) {
            self.record(edit, composition.selection_before, EditKind::Ime);
        }
        self.coalesce_open = false;
        self.goal_column = None;
    }

    // ── undo ─────────────────────────────────────────────────────────────────
    pub fn undo(&mut self) -> bool {
        if self.cancel_composition() {
            return true;
        }
        let Some(t) = self.undo.pop() else {
            return false;
        };
        for e in t.edits.iter().rev() {
            self.text
                .replace_range(e.start..e.start + e.new.len(), &e.old);
        }
        self.selection = t.sel_before.0.clone();
        self.reversed = t.sel_before.1;
        self.goal_column = None;
        self.coalesce_open = false;
        self.redo.push(t);
        true
    }

    pub fn redo(&mut self) -> bool {
        if self.composition.is_some() {
            return false;
        }
        let Some(t) = self.redo.pop() else {
            return false;
        };
        for e in t.edits.iter() {
            self.text
                .replace_range(e.start..e.start + e.old.len(), &e.new);
        }
        self.selection = t.sel_after.0.clone();
        self.reversed = t.sel_after.1;
        self.goal_column = None;
        self.coalesce_open = false;
        self.undo.push(t);
        true
    }

    // ── UTF-16 (platform IME) ────────────────────────────────────────────────
    pub fn to_utf16(&self, offset: usize) -> usize {
        utf8_to_utf16(&self.text, offset)
    }
    pub fn from_utf16(&self, offset: usize) -> usize {
        utf16_to_utf8(&self.text, offset)
    }
    pub fn range_to_utf16(&self, r: &Range<usize>) -> Range<usize> {
        self.to_utf16(r.start)..self.to_utf16(r.end)
    }
    pub fn range_from_utf16(&self, r: &Range<usize>) -> Range<usize> {
        self.from_utf16(r.start)..self.from_utf16(r.end)
    }
}

/// UTF-8 byte offset -> UTF-16 code unit offset (clamped, rounding down within a character).
pub fn utf8_to_utf16(s: &str, offset: usize) -> usize {
    s.char_indices()
        .take_while(|(i, ch)| i + ch.len_utf8() <= offset)
        .map(|(_, ch)| ch.len_utf16())
        .sum()
}

/// UTF-16 code unit offset -> UTF-8 byte offset (clamped; a split surrogate pair rounds down).
pub fn utf16_to_utf8(s: &str, offset: usize) -> usize {
    let mut n16 = 0;
    for (i, ch) in s.char_indices() {
        if n16 + ch.len_utf16() > offset {
            return i;
        }
        n16 += ch.len_utf16();
    }
    s.len()
}
