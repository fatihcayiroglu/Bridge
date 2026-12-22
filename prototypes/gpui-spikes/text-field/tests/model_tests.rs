//! Pure editing-model tests (no GPUI): graphemes, Turkish, words, undo, IME, UTF-16.
use bridge_text_field::model::{Motion, TextModel, utf8_to_utf16, utf16_to_utf8};
use bridge_text_field::turkish::{CaseLocale, to_lower, to_upper};
use std::ops::Range;

fn typed(s: &str) -> TextModel {
    let mut m = TextModel::default();
    for g in unicode_graphemes(s) {
        m.commit(None, &g);
    }
    m
}

fn unicode_graphemes(s: &str) -> Vec<String> {
    use unicode_segmentation::UnicodeSegmentation;
    s.graphemes(true).map(str::to_string).collect()
}

#[test]
fn turkish_letters_type_and_delete_as_single_characters() {
    let mut m = typed("ışğüöç İŞĞÜÖÇ");
    assert_eq!(m.text(), "ışğüöç İŞĞÜÖÇ");
    m.backspace();
    assert_eq!(m.text(), "ışğüöç İŞĞÜÖ");
    m.apply_motion(Motion::DocStart, false);
    m.apply_motion(Motion::Right, false);
    assert_eq!(m.cursor(), "ı".len()); // 2 bytes, one step
    m.delete_forward();
    assert_eq!(m.text(), "ığüöç İŞĞÜÖ");
}

#[test]
fn decomposed_dotted_capital_i_is_one_grapheme() {
    let mut m = TextModel::new("I\u{307}zmir");
    m.apply_motion(Motion::DocStart, false);
    m.apply_motion(Motion::Right, false);
    assert_eq!(m.cursor(), 3); // 'I' (1) + U+0307 (2)
    m.backspace();
    assert_eq!(m.text(), "zmir");
}

#[test]
fn emoji_clusters_move_and_delete_whole() {
    for e in ["😀", "👨‍👩‍👧‍👦", "🇹🇷", "👍🏽"] {
        let mut m = TextModel::new(&format!("a{e}b"));
        m.apply_motion(Motion::DocStart, false);
        m.apply_motion(Motion::Right, false);
        m.apply_motion(Motion::Right, false);
        assert_eq!(m.cursor(), 1 + e.len(), "{e}");
        m.backspace();
        assert_eq!(m.text(), "ab", "{e}");
    }
}

#[test]
fn rtl_backspace_removes_one_code_point_of_a_cluster() {
    // Hebrew letter + point: backspace removes only the point (what Hebrew typists expect).
    let mut m = TextModel::new("שָ");
    m.backspace();
    assert_eq!(m.text(), "ש");
}

#[test]
fn word_motion_with_turkish_words() {
    let mut m = TextModel::new("çalışıyor güzel, öğün");
    m.apply_motion(Motion::DocStart, false);
    m.apply_motion(Motion::WordRight, false);
    assert_eq!(&m.text()[..m.cursor()], "çalışıyor");
    m.apply_motion(Motion::WordRight, false);
    assert_eq!(&m.text()[..m.cursor()], "çalışıyor güzel");
    m.apply_motion(Motion::WordRight, false);
    assert_eq!(m.cursor(), m.text().len());
    m.apply_motion(Motion::WordLeft, true);
    assert_eq!(m.selected_text(), "öğün");
    assert!(m.reversed());
    m.delete_word_left();
    assert_eq!(m.text(), "çalışıyor güzel, ");
    assert_eq!(m.word_range_at(3), 0.."çalışıyor".len());
}

#[test]
fn selection_extend_and_collapse() {
    let mut m = TextModel::new("abcdef");
    m.apply_motion(Motion::Left, true);
    m.apply_motion(Motion::Left, true);
    assert_eq!(m.selected_text(), "ef");
    m.apply_motion(Motion::Right, true); // anchor stays at the end: selection shrinks to "f"
    assert_eq!(m.selected_text(), "f");
    m.apply_motion(Motion::Left, false); // collapses to the selection start
    assert_eq!(m.cursor(), 5);
    assert!(m.selection().is_empty());
    m.select_all();
    m.commit(None, "X");
    assert_eq!(m.text(), "X");
}

#[test]
fn multiline_vertical_motion_keeps_goal_column() {
    let mut m = TextModel::new("uzun bir satır\nkısa\nyine uzun satır");
    m.move_to("uzun bir sat".len());
    m.apply_motion(Motion::Down, false);
    assert_eq!(m.cursor(), "uzun bir satır\nkısa".len()); // clamped to line end
    m.apply_motion(Motion::Down, false);
    let third = "uzun bir satır\nkısa\n".len();
    assert_eq!(&m.text()[third..m.cursor()], "yine uzun sa"); // goal column 12 kept across "kısa"
    m.apply_motion(Motion::Up, true);
    m.apply_motion(Motion::Up, true);
    assert_eq!(m.cursor(), "uzun bir sat".len());
    assert!(m.reversed());
    m.apply_motion(Motion::LineStart, false);
    assert_eq!(m.cursor(), 0);
}

#[test]
fn undo_coalesces_by_word_and_redo_restores() {
    let mut m = typed("merhaba dünya");
    assert_eq!(m.text(), "merhaba dünya");
    assert!(m.undo());
    assert_eq!(m.text(), "merhaba ");
    assert!(m.undo());
    assert_eq!(m.text(), "");
    assert!(!m.undo());
    assert!(m.redo());
    assert!(m.redo());
    assert_eq!(m.text(), "merhaba dünya");
    assert_eq!(m.cursor(), m.text().len());
    // A caret move breaks coalescing.
    m.apply_motion(Motion::Left, false);
    m.commit(None, "X");
    m.undo();
    assert_eq!(m.text(), "merhaba dünya");
}

#[test]
fn undo_restores_selection_after_delete() {
    let mut m = TextModel::new("İstanbul Ankara");
    m.select_range(0.."İstanbul".len());
    m.backspace();
    assert_eq!(m.text(), " Ankara");
    m.undo();
    assert_eq!(m.text(), "İstanbul Ankara");
    assert_eq!(m.selected_text(), "İstanbul");
}

#[test]
fn ime_composition_is_one_undo_step_and_keeps_marked_range() {
    // Japanese-style composition: k -> か -> かん -> 漢 (commit)
    let mut m = TextModel::new("ab");
    m.replace_and_mark(None, "k", None);
    assert_eq!(m.marked(), Some(2..3));
    m.replace_and_mark(None, "か", Some(3..3));
    assert_eq!(m.text(), "abか");
    assert_eq!(m.marked(), Some(2..5));
    assert_eq!(m.cursor(), 5);
    m.replace_and_mark(None, "かん", Some(0..6)); // IME selects the whole preedit
    assert_eq!(m.selection(), 2..8);
    m.commit(None, "漢");
    assert_eq!(m.text(), "ab漢");
    assert_eq!(m.marked(), None);
    assert_eq!(m.cursor(), 5);
    m.commit(None, "!");
    m.undo();
    assert_eq!(m.text(), "ab漢");
    m.undo();
    assert_eq!(m.text(), "ab"); // whole composition gone in one step
}

#[test]
fn ime_cancel_with_empty_preedit_removes_marked_text() {
    let mut m = TextModel::new("x");
    m.replace_and_mark(None, "ş", None);
    m.replace_and_mark(None, "", None);
    assert_eq!(m.text(), "x");
    assert_eq!(m.marked(), None);
    assert!(!m.can_undo());
}

#[test]
fn ime_cancel_restores_reversed_selection_and_preserves_redo() {
    let mut m = TextModel::new("ş😀ı");
    m.commit(None, "!");
    assert!(m.undo());
    m.select_range("ş😀".len().."ş".len());
    m.replace_and_mark(None, "か", None);
    m.replace_and_mark(None, "かん", None);
    assert!(!m.can_redo());
    assert!(!m.redo());
    m.commit(m.marked(), "");
    assert_eq!(m.text(), "ş😀ı");
    assert_eq!(m.selected_text(), "😀");
    assert!(m.reversed());
    assert!(!m.can_undo());
    assert!(m.redo());
    assert_eq!(m.text(), "ş😀ı!");
}

#[test]
fn empty_ime_notifications_without_preedit_leave_text_selection_and_history() {
    let mut m = TextModel::new("ab");
    m.commit(None, "c");
    // Reversed on purpose (a backwards selection).
    m.select_range(Range { start: 2, end: 0 });
    m.replace_and_mark(Some(0..3), "", None);
    m.commit(None, "");
    assert_eq!(m.text(), "abc");
    assert_eq!(m.selected_text(), "ab");
    assert!(m.reversed());
    assert!(m.undo());
    assert!(m.redo());
    assert_eq!(m.selection(), 3..3);
    // An explicit deletion outside composition still edits the requested range.
    m.commit(Some(1..2), "");
    assert_eq!(m.text(), "ac");
}

#[test]
fn preedit_clamps_replacement_and_relative_selection_to_valid_string_ranges() {
    let mut m = TextModel::new("ş😀ı");
    // Reversed and out of bounds on purpose: an IME can send either.
    m.replace_and_mark(
        Some(Range { start: 999, end: 1 }),
        "👩‍🔬",
        Some(Range { start: 999, end: 1 }),
    );
    assert_eq!(m.text(), "👩‍🔬");
    assert_eq!(m.marked(), Some(0..m.text().len()));
    assert_eq!(m.selected_text(), "👩‍🔬");
    assert!(m.reversed());
    assert_eq!(m.cursor(), 0);
    assert!(m.undo());
    assert_eq!(m.text(), "ş😀ı");
    assert!(!m.can_redo());
}

#[test]
fn ime_commit_undo_and_redo_apply_one_edit_across_explicit_range_updates() {
    let mut m = TextModel::new("çé語😀g");
    m.select_range(0.."ç".len());
    m.replace_and_mark(None, "ş", None);
    let penultimate = "şé語".len().."şé語😀".len();
    m.replace_and_mark(Some(penultimate), "界", None);
    m.commit(None, "字");
    assert_eq!(m.text(), "şé語字g");
    assert!(m.undo());
    assert_eq!(m.text(), "çé語😀g");
    assert_eq!(m.selected_text(), "ç");
    assert!(!m.can_undo());
    assert!(m.redo());
    assert_eq!(m.text(), "şé語字g");
    assert_eq!(m.cursor(), "şé語字".len());
}

#[test]
fn accepting_preedit_enforces_the_limit_and_keeps_selection_valid() {
    let mut m = TextModel::new("aZ");
    m.max_chars = Some(4);
    m.move_to(1);
    m.replace_and_mark(None, "ş👍🏽", Some("ş👍🏽".len()..0));
    assert_eq!(m.text(), "aş👍🏽Z");
    assert!(m.unmark());
    assert_eq!(m.text(), "aşZ");
    assert_eq!(m.selected_text(), "ş");
    assert!(m.reversed());
    assert!(m.undo());
    assert_eq!(m.text(), "aZ");
    assert_eq!(m.selection(), 1..1);
    assert!(m.redo());
    assert_eq!(m.selected_text(), "ş");
    assert!(m.reversed());
}

#[test]
fn dead_key_composition_produces_turkish_letter() {
    // Dead-key style: preedit "¸" then commit "ç" replacing it.
    let mut m = TextModel::new("");
    m.replace_and_mark(None, "¸", None);
    m.commit(None, "ç");
    assert_eq!(m.text(), "ç");
}

#[test]
fn utf16_offsets_with_astral_emoji() {
    let s = "ş😀ı";
    assert_eq!(utf8_to_utf16(s, 0), 0);
    assert_eq!(utf8_to_utf16(s, 2), 1); // after ş (BMP)
    assert_eq!(utf8_to_utf16(s, 6), 3); // after 😀 (surrogate pair)
    assert_eq!(utf8_to_utf16(s, 5), 1); // within the UTF-8 bytes of 😀
    assert_eq!(utf16_to_utf8(s, 3), 6);
    assert_eq!(utf16_to_utf8(s, 2), 2); // inside a surrogate pair rounds down
    assert_eq!(utf16_to_utf8(s, 99), s.len());
    let mut m = TextModel::new(s);
    // IME replaces "ı" addressed in UTF-16 (3..4)
    let r = m.range_from_utf16(&(3..4));
    m.commit(Some(r), "i");
    assert_eq!(m.text(), "ş😀i");
}

#[test]
fn max_length_is_enforced_by_grapheme() {
    let mut m = TextModel::new("");
    m.max_chars = Some(5);
    m.commit(None, "abcd");
    m.commit(None, "👍🏽"); // 2 scalars: does not fit in the 1 remaining
    assert_eq!(m.text(), "abcd");
    m.commit(None, "ğx");
    assert_eq!(m.text(), "abcdğ");
}

#[test]
fn turkish_case_commands_on_selection() {
    let mut m = TextModel::new("istanbul ılık");
    m.select_all();
    m.transform_selection(|s| to_upper(s, CaseLocale::Turkish));
    assert_eq!(m.text(), "İSTANBUL ILIK");
    assert_eq!(m.selected_text(), "İSTANBUL ILIK");
    m.transform_selection(|s| to_lower(s, CaseLocale::Turkish));
    assert_eq!(m.text(), "istanbul ılık");
    m.undo();
    m.undo();
    assert_eq!(m.text(), "istanbul ılık");
}

#[test]
fn case_expansion_selects_only_the_text_that_fits() {
    let mut m = TextModel::new("aßz");
    m.max_chars = Some(3);
    m.select_range("aß".len()..1);
    m.transform_selection(|text| to_upper(text, CaseLocale::Turkish));
    assert_eq!(m.text(), "aSz");
    assert_eq!(m.selected_text(), "S");
    assert!(m.reversed());
    assert!(m.undo());
    assert_eq!(m.selected_text(), "ß");
    assert!(m.redo());
    assert_eq!(m.selected_text(), "S");
}
