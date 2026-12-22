//! In-app keyboard shortcuts: the web client's table, resolved per platform into GPUI keystroke
//! strings (`"cmd-k"`, `"ctrl-shift-m"`, `"alt-left"`) for `cx.bind_keys`.
//!
//! Sources: `CommandPalettePanel.svelte` (Ctrl/Cmd+K), `GlobalSearchPanel.svelte` (Ctrl/Cmd+F,
//! Ctrl/Cmd+Shift+K), `navigation-history.ts` (Alt+←/→, no other modifier), `VoicePanel.svelte`
//! (Ctrl+Shift+M mute, Ctrl+Shift+D deafen; `ctrlKey` on every platform; not in text inputs) and
//! the Electron menu (CmdOrCtrl+Plus/-/0 zoom, CmdOrCtrl+Q quit). Electron's CmdOrCtrl+R reload
//! and F12 DevTools act on a web view and have no GPUI counterpart, so they are not bound.
//!
//! Global (system-wide) hotkeys: Electron registers none (`globalShortcut` is unused), so in
//! Electron push-to-talk and mute only work while Bridge has focus. [`GlobalHotkey`] validates an
//! opt-in global binding; registering it with the OS is the platform layer's job.

use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Platform {
    MacOs,
    Windows,
    Linux,
}

impl Platform {
    pub fn current() -> Platform {
        if cfg!(target_os = "macos") {
            Platform::MacOs
        } else if cfg!(windows) {
            Platform::Windows
        } else {
            Platform::Linux
        }
    }

    /// Electron's `CmdOrCtrl`.
    fn cmd_or_ctrl(self) -> &'static str {
        match self {
            Platform::MacOs => "cmd",
            _ => "ctrl",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Action {
    ToggleCommandPalette,
    ToggleSearch,
    HistoryBack,
    HistoryForward,
    ToggleMute,
    ToggleDeafen,
    ZoomIn,
    ZoomOut,
    ZoomReset,
    Quit,
}

/// GPUI key context in which text-entry elements live; mute/deafen are bound outside it
/// (the web client ignores them while an INPUT/TEXTAREA has focus).
pub const TEXT_INPUT_CONTEXT: &str = "TextInput";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Binding {
    pub action: Action,
    pub keystroke: String,
    /// GPUI context predicate, `None` for everywhere.
    pub context: Option<String>,
}

/// The shortcut table for `platform`.
pub fn bindings(platform: Platform) -> Vec<Binding> {
    let m = platform.cmd_or_ctrl();
    let not_in_text = Some(format!("!{TEXT_INPUT_CONTEXT}"));
    let b = |action, keystroke: String, context: Option<String>| Binding {
        action,
        keystroke,
        context,
    };
    vec![
        b(Action::ToggleCommandPalette, format!("{m}-k"), None),
        b(Action::ToggleSearch, format!("{m}-f"), None),
        b(Action::ToggleSearch, format!("{m}-shift-k"), None),
        b(Action::HistoryBack, "alt-left".into(), None),
        b(Action::HistoryForward, "alt-right".into(), None),
        b(
            Action::ToggleMute,
            "ctrl-shift-m".into(),
            not_in_text.clone(),
        ),
        b(Action::ToggleDeafen, "ctrl-shift-d".into(), not_in_text),
        // "Plus": with and without Shift, as Chromium accepts both on US layouts.
        b(Action::ZoomIn, format!("{m}-="), None),
        b(Action::ZoomIn, format!("{m}-+"), None),
        b(Action::ZoomOut, format!("{m}--"), None),
        b(Action::ZoomReset, format!("{m}-0"), None),
        b(Action::Quit, format!("{m}-q"), None),
    ]
}

/// Electron's zoom limits: +0.1 / −0.1 steps within [0.5, 3].
pub fn zoom(current: f32, action: Action) -> f32 {
    let next = match action {
        Action::ZoomIn => current + 0.1,
        Action::ZoomOut => current - 0.1,
        Action::ZoomReset => 1.0,
        _ => current,
    };
    (next.clamp(0.5, 3.0) * 10.0).round() / 10.0
}

// ─── Key codes (KeyboardEvent.code, as the web client stores them) ──────────

/// A modifier key bound on its own (a common push-to-talk choice).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Modifier {
    Control,
    Alt,
    Shift,
    Meta,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Key {
    /// A GPUI key name (`"a"`, `"f13"`, `"space"`, `"` + "`" + `"`).
    Named(String),
    Modifier(Modifier),
}

/// Map a `KeyboardEvent.code` to a GPUI key; `None` for codes Bridge does not bind (Escape is
/// the capture cancel key in the web client).
pub fn key_from_code(code: &str) -> Option<Key> {
    let named = |s: &str| Some(Key::Named(s.to_owned()));
    if let Some(letter) = code.strip_prefix("Key") {
        if letter.len() == 1 && letter.as_bytes()[0].is_ascii_uppercase() {
            return named(&letter.to_ascii_lowercase());
        }
        return None;
    }
    if let Some(digit) = code.strip_prefix("Digit") {
        if digit.len() == 1 && digit.as_bytes()[0].is_ascii_digit() {
            return named(digit);
        }
        return None;
    }
    if let Some(n) = code.strip_prefix('F') {
        if let Ok(n) = n.parse::<u8>()
            && (1..=24).contains(&n)
            && !code[1..].starts_with('0')
        {
            return named(&format!("f{n}"));
        }
        return None;
    }
    if let Some(n) = code.strip_prefix("Numpad")
        && n.len() == 1
        && n.as_bytes()[0].is_ascii_digit()
    {
        return named(n);
    }
    match code {
        "ControlLeft" | "ControlRight" => Some(Key::Modifier(Modifier::Control)),
        "AltLeft" | "AltRight" => Some(Key::Modifier(Modifier::Alt)),
        "ShiftLeft" | "ShiftRight" => Some(Key::Modifier(Modifier::Shift)),
        "MetaLeft" | "MetaRight" | "OSLeft" | "OSRight" => Some(Key::Modifier(Modifier::Meta)),
        "Space" => named("space"),
        "Enter" | "NumpadEnter" => named("enter"),
        "Tab" => named("tab"),
        "Backspace" => named("backspace"),
        "Delete" => named("delete"),
        "Insert" => named("insert"),
        "Home" => named("home"),
        "End" => named("end"),
        "PageUp" => named("pageup"),
        "PageDown" => named("pagedown"),
        "ArrowLeft" => named("left"),
        "ArrowRight" => named("right"),
        "ArrowUp" => named("up"),
        "ArrowDown" => named("down"),
        "Backquote" => named("`"),
        "Minus" => named("-"),
        "Equal" => named("="),
        "BracketLeft" => named("["),
        "BracketRight" => named("]"),
        "Backslash" => named("\\"),
        "Semicolon" => named(";"),
        "Quote" => named("'"),
        "Comma" => named(","),
        "Period" => named("."),
        "Slash" => named("/"),
        _ => None,
    }
}

// ─── Global hotkeys (opt-in) ────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GlobalHotkeyError {
    UnknownKey(String),
    /// A bare printable key would swallow normal typing in every other application.
    NeedsModifier,
    /// Collides with a system or in-app shortcut.
    Reserved(String),
}

impl fmt::Display for GlobalHotkeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}

/// A validated system-wide hotkey (for push-to-talk or mute while Bridge is in the background).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GlobalHotkey {
    pub modifiers: Vec<Modifier>,
    pub key: Key,
}

impl GlobalHotkey {
    /// Validate `modifiers` + `code`. Allowed without modifiers: F13–F24 and a lone modifier key
    /// (push-to-talk on e.g. Right Ctrl). Printable keys and F1–F12 need Ctrl, Alt or Meta.
    pub fn new(
        mut modifiers: Vec<Modifier>,
        code: &str,
        platform: Platform,
    ) -> Result<GlobalHotkey, GlobalHotkeyError> {
        let key =
            key_from_code(code).ok_or_else(|| GlobalHotkeyError::UnknownKey(code.to_owned()))?;
        modifiers.sort_by_key(|m| *m as u8);
        modifiers.dedup();
        let strong = modifiers
            .iter()
            .any(|m| matches!(m, Modifier::Control | Modifier::Alt | Modifier::Meta));
        let free = match &key {
            Key::Modifier(_) => modifiers.is_empty(),
            Key::Named(name) => name
                .strip_prefix('f')
                .and_then(|n| n.parse::<u8>().ok())
                .is_some_and(|n| (13..=24).contains(&n)),
        };
        if !free && !strong {
            return Err(GlobalHotkeyError::NeedsModifier);
        }
        let hotkey = GlobalHotkey { modifiers, key };
        let stroke = hotkey.keystroke(platform);
        let reserved_system = match platform {
            Platform::MacOs => &["cmd-q", "cmd-w", "cmd-tab", "cmd-space", "cmd-h", "cmd-m"][..],
            Platform::Windows => &["alt-f4", "alt-tab", "ctrl-alt-delete", "cmd-l"][..],
            Platform::Linux => &["alt-f4", "alt-tab", "ctrl-alt-delete", "ctrl-alt-t"][..],
        };
        let in_app = bindings(platform)
            .into_iter()
            .any(|b| b.keystroke == stroke);
        if reserved_system.contains(&stroke.as_str()) || in_app {
            return Err(GlobalHotkeyError::Reserved(stroke));
        }
        Ok(hotkey)
    }

    /// GPUI-style keystroke text, modifiers in a fixed order.
    pub fn keystroke(&self, platform: Platform) -> String {
        let mut parts: Vec<String> = self
            .modifiers
            .iter()
            .map(|m| {
                match (m, platform) {
                    (Modifier::Control, _) => "ctrl",
                    (Modifier::Alt, _) => "alt",
                    (Modifier::Shift, _) => "shift",
                    (Modifier::Meta, Platform::MacOs) => "cmd",
                    (Modifier::Meta, _) => "cmd",
                }
                .to_owned()
            })
            .collect();
        parts.push(match &self.key {
            Key::Named(n) => n.clone(),
            Key::Modifier(Modifier::Control) => "control".into(),
            Key::Modifier(Modifier::Alt) => "alt".into(),
            Key::Modifier(Modifier::Shift) => "shift".into(),
            Key::Modifier(Modifier::Meta) => "cmd".into(),
        });
        parts.join("-")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn table_matches_the_web_client() {
        let mac = bindings(Platform::MacOs);
        let win = bindings(Platform::Windows);
        let find = |t: &[Binding], a| {
            t.iter()
                .filter(|b| b.action == a)
                .map(|b| b.keystroke.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(find(&mac, Action::ToggleCommandPalette), ["cmd-k"]);
        assert_eq!(find(&win, Action::ToggleCommandPalette), ["ctrl-k"]);
        assert_eq!(find(&win, Action::ToggleSearch), ["ctrl-f", "ctrl-shift-k"]);
        assert_eq!(find(&mac, Action::HistoryBack), ["alt-left"]);
        // The web client checks ctrlKey (not metaKey) for mute/deafen on every platform.
        assert_eq!(find(&mac, Action::ToggleMute), ["ctrl-shift-m"]);
        assert_eq!(find(&win, Action::ToggleDeafen), ["ctrl-shift-d"]);
        let mute = mac.iter().find(|b| b.action == Action::ToggleMute).unwrap();
        assert_eq!(mute.context.as_deref(), Some("!TextInput"));
        assert_eq!(find(&win, Action::Quit), ["ctrl-q"]);
    }

    #[test]
    fn no_keystroke_is_bound_twice() {
        for platform in [Platform::MacOs, Platform::Windows, Platform::Linux] {
            let mut seen = HashSet::new();
            for b in bindings(platform) {
                assert!(
                    seen.insert((b.keystroke.clone(), b.context.clone())),
                    "{platform:?} {}",
                    b.keystroke
                );
            }
        }
    }

    #[test]
    fn zoom_follows_electron_limits() {
        assert_eq!(zoom(1.0, Action::ZoomIn), 1.1);
        assert_eq!(zoom(3.0, Action::ZoomIn), 3.0);
        assert_eq!(zoom(0.5, Action::ZoomOut), 0.5);
        assert_eq!(zoom(2.3, Action::ZoomReset), 1.0);
        let mut z = 1.0;
        for _ in 0..30 {
            z = zoom(z, Action::ZoomIn);
        }
        assert_eq!(z, 3.0);
    }

    #[test]
    fn maps_keyboard_event_codes() {
        assert_eq!(key_from_code("KeyV"), Some(Key::Named("v".into())));
        assert_eq!(key_from_code("Digit7"), Some(Key::Named("7".into())));
        assert_eq!(key_from_code("F13"), Some(Key::Named("f13".into())));
        assert_eq!(key_from_code("Backquote"), Some(Key::Named("`".into())));
        assert_eq!(
            key_from_code("ControlRight"),
            Some(Key::Modifier(Modifier::Control))
        );
        for bad in [
            "Escape",
            "Keyv",
            "KeyAB",
            "F25",
            "F0",
            "F01",
            "Digit",
            "",
            "Fn",
            "Unidentified",
        ] {
            assert_eq!(key_from_code(bad), None, "{bad}");
        }
    }

    #[test]
    fn global_hotkey_validation() {
        let p = Platform::Windows;
        assert!(GlobalHotkey::new(vec![], "F13", p).is_ok());
        assert!(GlobalHotkey::new(vec![], "ControlRight", p).is_ok());
        assert_eq!(
            GlobalHotkey::new(vec![], "KeyV", p),
            Err(GlobalHotkeyError::NeedsModifier)
        );
        assert_eq!(
            GlobalHotkey::new(vec![Modifier::Shift], "KeyV", p),
            Err(GlobalHotkeyError::NeedsModifier)
        );
        assert_eq!(
            GlobalHotkey::new(vec![], "F5", p),
            Err(GlobalHotkeyError::NeedsModifier)
        );
        let ok = GlobalHotkey::new(
            vec![Modifier::Shift, Modifier::Control, Modifier::Control],
            "KeyV",
            p,
        )
        .unwrap();
        assert_eq!(ok.keystroke(p), "ctrl-shift-v");
        assert!(matches!(
            GlobalHotkey::new(vec![Modifier::Alt], "F4", p),
            Err(GlobalHotkeyError::Reserved(_))
        ));
        // In-app shortcuts are not taken over system-wide.
        assert!(matches!(
            GlobalHotkey::new(vec![Modifier::Control, Modifier::Shift], "KeyM", p),
            Err(GlobalHotkeyError::Reserved(_))
        ));
        assert!(matches!(
            GlobalHotkey::new(vec![Modifier::Meta], "KeyQ", Platform::MacOs),
            Err(GlobalHotkeyError::Reserved(_))
        ));
        assert!(matches!(
            GlobalHotkey::new(vec![], "Escape", p),
            Err(GlobalHotkeyError::UnknownKey(_))
        ));
    }
}
