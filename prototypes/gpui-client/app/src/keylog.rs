//! Key-delivery diagnostics for test runs. Compiled ONLY with the `key-log` cargo feature
//! (off by default, never in a release/production build) and additionally switched on at run time
//! by `BRIDGE_KEY_LOG=1`.
//!
//! It must never leak what the user types (messages, passwords, IME compositions):
//! * printable keys are not logged; they are counted, and the line shows `<printable #n>`;
//! * named keys (enter, tab, escape, arrows, backspace, F-keys...) and modifiers are logged,
//!   because they are what delivery tests need ("did Enter arrive?");
//! * `key_char` / composed text is never read;
//! * the target is the innermost key context (e.g. `BridgeTextField`), i.e. the element role.

use std::sync::atomic::{AtomicU64, Ordering};

use gpui::{App, KeystrokeEvent};

static PRINTABLE: AtomicU64 = AtomicU64::new(0);

/// Keys whose names carry no user content.
const NAMED: &[&str] = &[
    "enter",
    "tab",
    "escape",
    "backspace",
    "delete",
    "insert",
    "home",
    "end",
    "pageup",
    "pagedown",
    "up",
    "down",
    "left",
    "right",
    "space",
    "f1",
    "f2",
    "f3",
    "f4",
    "f5",
    "f6",
    "f7",
    "f8",
    "f9",
    "f10",
    "f11",
    "f12",
    "shift",
    "control",
    "alt",
    "platform",
    "function",
    "capslock",
    "menu",
];

/// Content-free description of a keystroke. Pure, so redaction is unit-tested.
pub fn describe(
    key: &str,
    ctrl: bool,
    alt: bool,
    shift: bool,
    platform: bool,
    action: Option<&str>,
    target: Option<&str>,
) -> String {
    let mut mods = String::new();
    for (on, name) in [
        (ctrl, "ctrl-"),
        (alt, "alt-"),
        (platform, "super-"),
        (shift, "shift-"),
    ] {
        if on {
            mods.push_str(name);
        }
    }
    let k = if NAMED.contains(&key) {
        key.to_string()
    } else {
        // Shortcut letters (ctrl-a) are also redacted: the action name says what they did.
        format!(
            "<printable #{}>",
            PRINTABLE.fetch_add(1, Ordering::Relaxed) + 1
        )
    };
    format!(
        "[key] {mods}{k} action={} target={}",
        action.unwrap_or("-"),
        target.unwrap_or("-")
    )
}

pub fn printable_count() -> u64 {
    PRINTABLE.load(Ordering::Relaxed)
}

/// Install the observer if `BRIDGE_KEY_LOG` is set. Writes to stderr only.
pub fn install(cx: &mut App) {
    if std::env::var_os("BRIDGE_KEY_LOG").is_none() {
        return;
    }
    cx.observe_keystrokes(|ev: &KeystrokeEvent, _, _| {
        let m = &ev.keystroke.modifiers;
        let target = ev
            .context_stack
            .last()
            .and_then(|c| c.primary())
            .map(|e| e.key.to_string());
        eprintln!(
            "{}",
            describe(
                &ev.keystroke.key,
                m.control,
                m.alt,
                m.shift,
                m.platform,
                ev.action.as_ref().map(|a| a.name()),
                target.as_deref()
            )
        );
    })
    .detach();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn printable_keys_and_shortcut_letters_are_redacted() {
        for key in ["a", "ş", "İ", "1", "😀", "p"] {
            let line = describe(
                key,
                false,
                false,
                false,
                false,
                None,
                Some("BridgeTextField"),
            );
            // The key field is the token between "[key] " and " action=" (the fixed words
            // "action"/"target" contain ASCII letters, so a whole-line check would be meaningless).
            let field = line
                .strip_prefix("[key] ")
                .unwrap()
                .split(" action=")
                .next()
                .unwrap();
            // The whole key field must be exactly `<printable #N>`: the key was replaced, not
            // decorated (a substring check would collide with the counter digits).
            let n = field
                .strip_prefix("<printable #")
                .and_then(|r| r.strip_suffix('>'));
            assert!(
                n.is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())),
                "{line}"
            );
            if !key.is_ascii() {
                assert!(!line.contains(key), "{line}");
            }
        }
        let line = describe(
            "a",
            true,
            false,
            false,
            false,
            Some("bridge_text::SelectAll"),
            None,
        );
        assert!(line.starts_with("[key] ctrl-<printable #"), "{line}");
        assert!(line.contains("action=bridge_text::SelectAll"));
    }

    #[test]
    fn named_keys_and_targets_are_logged() {
        let line = describe(
            "enter",
            false,
            false,
            false,
            false,
            Some("bridge_text::Submit"),
            Some("BridgeTextField"),
        );
        assert_eq!(
            line,
            "[key] enter action=bridge_text::Submit target=BridgeTextField"
        );
        assert_eq!(
            describe("tab", false, false, true, false, None, None),
            "[key] shift-tab action=- target=-"
        );
    }
}
