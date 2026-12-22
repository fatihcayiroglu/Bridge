//! Masked (password) mode: the secret is kept for submission but never shown, copied, cut,
//! published to the PRIMARY selection or handed to the platform input handler in clear.

use bridge_text_field::{MASK_CHAR, TextField, TextFieldEvent, bind_keys, mask};
use gpui::{
    ClipboardItem, Entity, EntityInputHandler, Focusable, TestAppContext, VisualTestContext,
};
use std::cell::RefCell;
use std::rc::Rc;

fn setup(cx: &mut TestAppContext) -> (Entity<TextField>, &mut VisualTestContext) {
    cx.update(bind_keys);
    let (field, cx) = cx.add_window_view(|_, cx| TextField::masked(cx));
    cx.update(|window, cx| window.focus(&field.focus_handle(cx)));
    cx.run_until_parked();
    (field, cx)
}

fn text(field: &Entity<TextField>, cx: &mut VisualTestContext) -> String {
    field.read_with(cx, |f, _| f.text().to_string())
}

#[gpui::test]
fn masked_field_keeps_the_secret_for_submission_only(cx: &mut TestAppContext) {
    let (field, cx) = setup(cx);
    field.read_with(cx, |f, _| {
        assert!(f.is_masked());
        assert!(!f.multiline, "a password field is single-line");
    });
    cx.simulate_input("gİzli şifre🙂");
    assert_eq!(text(&field, cx), "gİzli şifre🙂");
    // What the field shows: one mask character per character typed, never the text.
    field.read_with(cx, |f, _| {
        let shown = f.display_text();
        assert_eq!(shown.chars().count(), "gİzli şifre🙂".chars().count());
        assert!(shown.chars().all(|c| c == MASK_CHAR), "{shown}");
    });

    let submitted = Rc::new(RefCell::new(Vec::<String>::new()));
    let sink = submitted.clone();
    cx.update(|_, cx| {
        cx.subscribe(&field, move |_, ev: &TextFieldEvent, _| {
            if let TextFieldEvent::Submitted(s) = ev {
                sink.borrow_mut().push(s.clone());
            }
        })
        .detach();
    });
    // Shift+Enter would insert a newline in a multiline field; here it must not.
    cx.simulate_keystrokes("shift-enter");
    assert_eq!(text(&field, cx), "gİzli şifre🙂");
    cx.simulate_keystrokes("enter");
    assert_eq!(submitted.borrow().as_slice(), ["gİzli şifre🙂"]);
}

#[gpui::test]
fn masked_field_refuses_copy_and_cut(cx: &mut TestAppContext) {
    let (field, cx) = setup(cx);
    cx.write_to_clipboard(ClipboardItem::new_string("önceki pano".into()));
    cx.simulate_input("parola123");
    cx.simulate_keystrokes("ctrl-a ctrl-c");
    assert_eq!(
        cx.read_from_clipboard().and_then(|c| c.text()).as_deref(),
        Some("önceki pano"),
        "copy must not put the secret on the clipboard"
    );
    cx.simulate_keystrokes("ctrl-x");
    assert_eq!(
        text(&field, cx),
        "parola123",
        "cut must not remove the text"
    );
    assert_eq!(
        cx.read_from_clipboard().and_then(|c| c.text()).as_deref(),
        Some("önceki pano"),
        "cut must not put the secret on the clipboard"
    );
}

#[cfg(any(target_os = "linux", target_os = "freebsd"))]
#[gpui::test]
fn masked_field_never_publishes_the_primary_selection(cx: &mut TestAppContext) {
    let (_field, cx) = setup(cx);
    cx.update(|_, cx| cx.write_to_primary(ClipboardItem::new_string("eski".into())));
    cx.simulate_input("parola");
    cx.simulate_keystrokes("ctrl-a shift-left shift-right");
    let primary = cx.update(|_, cx| cx.read_from_primary().and_then(|c| c.text()));
    assert_eq!(primary.as_deref(), Some("eski"));
}

#[gpui::test]
fn masked_field_paste_still_works(cx: &mut TestAppContext) {
    let (field, cx) = setup(cx);
    // A password manager pastes; a pasted newline must not split the secret into two lines.
    cx.write_to_clipboard(ClipboardItem::new_string("abc\r\ndef".into()));
    cx.simulate_keystrokes("ctrl-v");
    assert_eq!(text(&field, cx), "abc def");
}

#[gpui::test]
fn masked_field_gives_the_input_handler_mask_characters(cx: &mut TestAppContext) {
    let (field, cx) = setup(cx);
    cx.simulate_input("şİ🙂x");
    field.update_in(cx, |f, window, cx| {
        // UTF-16 length of "şİ🙂x" is 5 (the emoji is a surrogate pair).
        let mut actual = None;
        let got = f.text_for_range(0..5, &mut actual, window, cx).unwrap();
        assert_eq!(actual, Some(0..5));
        assert_eq!(
            got.encode_utf16().count(),
            5,
            "lengths stay consistent for the IME"
        );
        assert!(got.chars().all(|c| c == MASK_CHAR), "{got}");
        // A partial range is masked too.
        let got = f.text_for_range(1..2, &mut None, window, cx).unwrap();
        assert_eq!(got, MASK_CHAR.to_string());
    });
}

#[gpui::test]
fn an_unmasked_field_is_unchanged(cx: &mut TestAppContext) {
    cx.update(bind_keys);
    let (field, cx) = cx.add_window_view(|_, cx| TextField::new(cx));
    cx.update(|window, cx| window.focus(&field.focus_handle(cx)));
    cx.simulate_input("açık");
    field.read_with(cx, |f, _| {
        assert!(!f.is_masked());
        assert_eq!(f.display_text(), "açık");
    });
    cx.simulate_keystrokes("ctrl-a ctrl-c");
    assert_eq!(
        cx.read_from_clipboard().and_then(|c| c.text()).as_deref(),
        Some("açık")
    );
}

#[test]
fn mask_offsets_map_between_model_and_display() {
    let text = "aş🙂b";
    // Model byte offsets of character boundaries: a=0, ş=1, 🙂=3, b=7, end=8.
    let w = MASK_CHAR.len_utf8();
    assert_eq!(mask::display_offset(text, 0), 0);
    assert_eq!(mask::display_offset(text, 1), w);
    assert_eq!(mask::display_offset(text, 3), 2 * w);
    assert_eq!(mask::display_offset(text, 7), 3 * w);
    assert_eq!(mask::display_offset(text, 8), 4 * w);
    for (display, model) in [(0, 0), (w, 1), (2 * w, 3), (3 * w, 7), (4 * w, 8)] {
        assert_eq!(mask::model_offset(text, display), model);
    }
    // A display offset inside a mask character snaps to the character's start; past the end
    // clamps to the text length.
    assert_eq!(mask::model_offset(text, w + 1), 1);
    assert_eq!(mask::model_offset(text, 100), text.len());
    assert_eq!(mask::masked(text), MASK_CHAR.to_string().repeat(4));
}

#[gpui::test]
fn masked_field_treats_the_value_as_one_word(cx: &mut TestAppContext) {
    let (field, cx) = setup(cx);
    cx.simulate_input("iki kelime şifre");
    // Ctrl+Left would stop at a word boundary and reveal where the spaces are.
    cx.simulate_keystrokes("ctrl-left");
    field.read_with(cx, |f, _| assert_eq!(f.model.cursor(), 0));
    cx.simulate_keystrokes("ctrl-right");
    field.read_with(cx, |f, _| {
        assert_eq!(f.model.cursor(), "iki kelime şifre".len())
    });
    // Ctrl+Backspace deletes everything before the caret, not the last "word".
    cx.simulate_keystrokes("left left ctrl-backspace");
    assert_eq!(text(&field, cx), "re");
    cx.simulate_keystrokes("ctrl-delete");
    assert_eq!(text(&field, cx), "");
}
