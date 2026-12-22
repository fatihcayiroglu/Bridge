//! GPUI-level tests on the headless TestAppContext platform: key bindings, keystroke ->
//! input-handler path, clipboard, events, and the EntityInputHandler (IME) contract.
//! The test platform uses a no-op text system, so pixel layout is covered by
//! `text-field-demo --probe` on a real platform instead.

use bridge_text_field::{TextField, TextFieldEvent, bind_keys};
use gpui::{
    ClipboardItem, Entity, EntityInputHandler, Focusable, TestAppContext, VisualTestContext,
};
use std::cell::RefCell;
use std::ops::Range;
use std::rc::Rc;

fn setup(cx: &mut TestAppContext) -> (Entity<TextField>, &mut VisualTestContext) {
    cx.update(bind_keys);
    let (field, cx) = cx.add_window_view(|_, cx| TextField::new(cx));
    cx.update(|window, cx| window.focus(&field.focus_handle(cx)));
    cx.run_until_parked();
    (field, cx)
}

fn text(field: &Entity<TextField>, cx: &mut VisualTestContext) -> String {
    field.read_with(cx, |f, _| f.text().to_string())
}

#[gpui::test]
fn typing_turkish_through_keystrokes(cx: &mut TestAppContext) {
    let (field, cx) = setup(cx);
    cx.simulate_input("ışğüöç");
    assert_eq!(text(&field, cx), "ışğüöç");
    // Uppercase Turkish letters arrive as key_char too.
    cx.simulate_input("İŞĞÜÖÇ");
    assert_eq!(text(&field, cx), "ışğüöçİŞĞÜÖÇ");
}

#[gpui::test]
fn editing_bindings(cx: &mut TestAppContext) {
    let (field, cx) = setup(cx);
    cx.simulate_input("merhaba dünya");
    cx.simulate_keystrokes("ctrl-backspace");
    assert_eq!(text(&field, cx), "merhaba ");
    cx.simulate_keystrokes("ctrl-z");
    assert_eq!(text(&field, cx), "merhaba dünya");
    cx.simulate_keystrokes("ctrl-left shift-end");
    field.read_with(cx, |f, _| assert_eq!(f.model.selected_text(), "dünya"));
    cx.simulate_keystrokes("alt-u");
    assert_eq!(text(&field, cx), "merhaba DÜNYA");
    cx.simulate_keystrokes("home shift-right shift-right");
    field.read_with(cx, |f, _| assert_eq!(f.model.selected_text(), "me"));
    cx.simulate_keystrokes("backspace");
    assert_eq!(text(&field, cx), "rhaba DÜNYA");
    cx.simulate_keystrokes("ctrl-z ctrl-z");
    assert_eq!(text(&field, cx), "merhaba dünya");
    cx.simulate_keystrokes("ctrl-shift-z");
    assert_eq!(text(&field, cx), "merhaba DÜNYA");
}

#[gpui::test]
fn turkish_uppercase_of_i_via_command(cx: &mut TestAppContext) {
    let (field, cx) = setup(cx);
    cx.simulate_input("istanbul ılık");
    cx.simulate_keystrokes("ctrl-a alt-u");
    assert_eq!(text(&field, cx), "İSTANBUL ILIK");
    cx.simulate_keystrokes("alt-l");
    assert_eq!(text(&field, cx), "istanbul ılık");
}

#[gpui::test]
fn clipboard_copy_cut_paste(cx: &mut TestAppContext) {
    let (field, cx) = setup(cx);
    cx.simulate_input("şeker");
    cx.simulate_keystrokes("ctrl-a ctrl-c");
    assert_eq!(
        cx.read_from_clipboard().and_then(|c| c.text()).as_deref(),
        Some("şeker")
    );
    cx.simulate_keystrokes("ctrl-x");
    assert_eq!(text(&field, cx), "");
    cx.write_to_clipboard(ClipboardItem::new_string("satır1\r\nsatır2 🇹🇷".into()));
    cx.simulate_keystrokes("ctrl-v");
    assert_eq!(text(&field, cx), "satır1\nsatır2 🇹🇷");
    cx.simulate_keystrokes("ctrl-z");
    assert_eq!(text(&field, cx), "");
}

#[gpui::test]
fn enter_submits_shift_enter_inserts_newline(cx: &mut TestAppContext) {
    let (field, cx) = setup(cx);
    let sent = Rc::new(RefCell::new(Vec::<String>::new()));
    let sink = sent.clone();
    cx.update(|_, cx| {
        cx.subscribe(&field, move |_, ev: &TextFieldEvent, _| {
            if let TextFieldEvent::Submitted(t) = ev {
                sink.borrow_mut().push(t.clone());
            }
        })
        .detach();
    });
    cx.simulate_input("ilk");
    cx.simulate_keystrokes("shift-enter");
    cx.simulate_input("ikinci");
    assert_eq!(text(&field, cx), "ilk\nikinci");
    cx.simulate_keystrokes("up");
    field.read_with(cx, |f, _| assert!(f.model.cursor() <= 3));
    cx.simulate_keystrokes("enter");
    assert_eq!(sent.borrow().as_slice(), ["ilk\nikinci".to_string()]);
    assert_eq!(text(&field, cx), "");
}

#[gpui::test]
fn ime_contract_composition_and_enter(cx: &mut TestAppContext) {
    let (field, cx) = setup(cx);
    cx.simulate_input("a😀");
    // The platform IME addresses text in UTF-16: "a😀" is 3 code units.
    field.update_in(cx, |f, window, cx| {
        let sel = f.selected_text_range(false, window, cx).unwrap();
        assert_eq!(sel.range, 3..3);
        f.replace_and_mark_text_in_range(None, "ｋ", Some(1..1), window, cx);
        f.replace_and_mark_text_in_range(None, "か", Some(1..1), window, cx);
        assert_eq!(f.marked_text_range(window, cx), Some(3..4));
        let mut actual = None;
        assert_eq!(
            f.text_for_range(0..4, &mut actual, window, cx).as_deref(),
            Some("a😀か")
        );
        assert_eq!(actual, Some(0..4));
    });
    // Enter reaching the app while composing commits the preedit; it must not send.
    cx.simulate_keystrokes("enter");
    assert_eq!(text(&field, cx), "a😀か");
    field.update_in(cx, |f, window, cx| {
        assert_eq!(f.marked_text_range(window, cx), None);
        f.replace_and_mark_text_in_range(None, "かん", None, window, cx);
        f.replace_text_in_range(None, "漢", window, cx);
        assert_eq!(f.marked_text_range(window, cx), None);
        // IME reconversion: replace a UTF-16 range that lies after the surrogate pair.
        f.replace_text_in_range(Some(4..5), "字", window, cx);
    });
    assert_eq!(text(&field, cx), "a😀か字");
    field.read_with(cx, |f, _| {
        assert!(
            f.ime_log
                .iter()
                .any(|l| l.starts_with("replace_and_mark_text_in_range"))
        );
    });
    cx.simulate_keystrokes("ctrl-z");
    assert_eq!(text(&field, cx), "a😀か漢");
    cx.simulate_keystrokes("ctrl-z");
    assert_eq!(text(&field, cx), "a😀か"); // the whole composition is one undo step
}

#[gpui::test]
fn ime_empty_commit_restores_utf16_selection(cx: &mut TestAppContext) {
    let (field, cx) = setup(cx);
    cx.simulate_input("a😀ş");
    cx.simulate_keystrokes("left shift-left");
    field.update_in(cx, |f, window, cx| {
        // A reversed selection inside the preedit, as some IMEs report it.
        let reversed = Range { start: 2, end: 0 };
        f.replace_and_mark_text_in_range(None, "かん", Some(reversed), window, cx);
        let sel = f.selected_text_range(false, window, cx).unwrap();
        assert_eq!(sel.range, 1..3);
        assert!(sel.reversed);
        f.replace_text_in_range(None, "", window, cx);
        assert_eq!(f.text(), "a😀ş");
        assert_eq!(f.marked_text_range(window, cx), None);
        // The platform may send another empty composition notification after cancellation.
        f.replace_text_in_range(None, "", window, cx);
        let sel = f.selected_text_range(false, window, cx).unwrap();
        assert_eq!(sel.range, 1..3);
        assert!(sel.reversed);
    });
    cx.simulate_keystrokes("ctrl-c");
    assert_eq!(
        cx.read_from_clipboard()
            .and_then(|item| item.text())
            .as_deref(),
        Some("😀")
    );
}

#[gpui::test]
fn single_line_ime_preedit_and_commit_keep_utf16_offsets(cx: &mut TestAppContext) {
    let (field, cx) = setup(cx);
    cx.simulate_input("a😀");
    field.update_in(cx, |f, window, cx| {
        f.multiline = false;
        f.replace_and_mark_text_in_range(None, "ş\r\n😀", Some(1..5), window, cx);
        assert_eq!(f.text(), "a😀ş  😀");
        assert_eq!(f.marked_text_range(window, cx), Some(3..8));
        let sel = f.selected_text_range(false, window, cx).unwrap();
        assert_eq!(sel.range, 4..8);
        f.replace_text_in_range(None, "İ\r\nş", window, cx);
        assert_eq!(f.text(), "a😀İ  ş");
        assert_eq!(f.marked_text_range(window, cx), None);
    });
    cx.simulate_keystrokes("ctrl-z");
    assert_eq!(text(&field, cx), "a😀");
}
