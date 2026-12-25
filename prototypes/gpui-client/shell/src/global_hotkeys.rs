//! Genuine system-wide hotkeys (opt-in), on top of [`crate::shortcuts::GlobalHotkey`].
//!
//! Electron registers no `globalShortcut`s, so the web client's mute/deafen/push-to-talk only
//! work while its window has focus. Bridge keeps that behaviour by default: nothing is registered
//! unless `global-hotkeys.json` in the data directory says `enabled: true` and lists bindings.
//!
//! Registration needs the OS API, which is unavailable on Linux (no portable X11/Wayland
//! equivalent outside the toolkit) and in headless tests, so [`ActiveHotkeys::start`] fails soft
//! and the caller keeps its in-window shortcuts. Everything that decides *what* would be
//! registered — config parsing, validation, duplicate and conflict handling — is pure and tested.

use serde::Deserialize;

use crate::shortcuts::{GlobalHotkey, Key, Modifier, Platform};

/// File name inside the data directory.
pub const FILE_NAME: &str = "global-hotkeys.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HotkeyAction {
    ToggleMute,
    ToggleDeafen,
    PushToTalk,
}

impl HotkeyAction {
    pub const ALL: [HotkeyAction; 3] = [
        HotkeyAction::ToggleMute,
        HotkeyAction::ToggleDeafen,
        HotkeyAction::PushToTalk,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            HotkeyAction::ToggleMute => "toggle-mute",
            HotkeyAction::ToggleDeafen => "toggle-deafen",
            HotkeyAction::PushToTalk => "push-to-talk",
        }
    }

    pub fn parse(value: &str) -> Option<HotkeyAction> {
        HotkeyAction::ALL
            .into_iter()
            .find(|action| action.as_str() == value)
    }
}

/// One entry of `global-hotkeys.json`; `code` is a `KeyboardEvent.code` (`"KeyM"`, `"F13"`).
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BindingConfig {
    pub action: String,
    pub code: String,
    #[serde(default)]
    pub modifiers: Vec<String>,
}

/// The opt-in file. Missing, unreadable or unknown fields keep every hotkey off.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HotkeyConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub bindings: Vec<BindingConfig>,
}

/// Why the config produced no plan (the app then runs with in-window shortcuts only).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlanError {
    Disabled,
    Unreadable,
    NoValidBindings,
}

/// A validated binding, ready to hand to the OS registrar.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedHotkey {
    pub action: HotkeyAction,
    pub hotkey: GlobalHotkey,
}

impl HotkeyConfig {
    pub fn parse(bytes: &[u8]) -> Result<HotkeyConfig, PlanError> {
        serde_json::from_slice(bytes).map_err(|_| PlanError::Unreadable)
    }

    /// Read `path`; any failure is the "hotkeys off" default. Nobody has to have such a file.
    pub fn load(path: &std::path::Path) -> Result<HotkeyConfig, PlanError> {
        let bytes = crate::fsutil::read_limited(path, 16 * 1024).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => PlanError::Disabled,
            _ => PlanError::Unreadable,
        })?;
        HotkeyConfig::parse(&bytes)
    }

    /// Resolve the file into registrable bindings.
    ///
    /// Fail-safe rules: disabled means empty; an unknown action or key, a bare printable key and a
    /// reserved system/in-app combination are skipped ([`GlobalHotkey`] already enforces the
    /// latter two); the first binding for an action wins, so a later duplicate cannot silently
    /// replace a working mute key; two actions may not claim the same keystroke.
    pub fn plan(&self, platform: Platform) -> Result<Vec<PlannedHotkey>, PlanError> {
        if !self.enabled {
            return Err(PlanError::Disabled);
        }
        let mut plan: Vec<PlannedHotkey> = Vec::new();
        for binding in &self.bindings {
            let Some(action) = HotkeyAction::parse(binding.action.trim()) else {
                continue;
            };
            if plan.iter().any(|planned| planned.action == action) {
                continue;
            }
            let Some(modifiers) = parse_modifiers(&binding.modifiers) else {
                continue;
            };
            let code = binding.code.trim();
            // The GPUI shortcut validator folds Numpad keys into the main keyboard. A global
            // registration must never replace the physical key written in the config.
            if code.starts_with("Numpad") {
                continue;
            }
            let Ok(hotkey) = GlobalHotkey::new(modifiers, code, platform) else {
                continue;
            };
            let Some(key) = key_code(&hotkey.key) else {
                continue;
            };
            // The current macOS backend only recognizes numbered function keys through F20.
            if platform == Platform::MacOs && matches!(key, "F21" | "F22" | "F23" | "F24") {
                continue;
            }
            if plan
                .iter()
                .any(|planned| planned.hotkey.keystroke(platform) == hotkey.keystroke(platform))
            {
                continue;
            }
            plan.push(PlannedHotkey { action, hotkey });
        }
        if plan.is_empty() {
            Err(PlanError::NoValidBindings)
        } else {
            Ok(plan)
        }
    }
}

fn parse_modifiers(values: &[String]) -> Option<Vec<Modifier>> {
    values
        .iter()
        .map(|value| match value.trim().to_ascii_lowercase().as_str() {
            "control" | "ctrl" => Some(Modifier::Control),
            "alt" | "option" => Some(Modifier::Alt),
            "shift" => Some(Modifier::Shift),
            "meta" | "cmd" | "command" | "super" => Some(Modifier::Meta),
            _ => None,
        })
        .collect()
}

/// The `global-hotkey` key code for a validated GPUI key, as its `Code` variant name.
///
/// Kept as a string so the decision is testable on every platform; the platform module maps the
/// name onto the OS enum. `None` means the key has no global equivalent (so it is skipped).
pub fn key_code(key: &Key) -> Option<&'static str> {
    match key {
        Key::Named(name) => named_code(name),
        Key::Modifier(_) => None,
    }
}

fn named_code(name: &str) -> Option<&'static str> {
    let code = match name {
        "a" => "KeyA",
        "b" => "KeyB",
        "c" => "KeyC",
        "d" => "KeyD",
        "e" => "KeyE",
        "f" => "KeyF",
        "g" => "KeyG",
        "h" => "KeyH",
        "i" => "KeyI",
        "j" => "KeyJ",
        "k" => "KeyK",
        "l" => "KeyL",
        "m" => "KeyM",
        "n" => "KeyN",
        "o" => "KeyO",
        "p" => "KeyP",
        "q" => "KeyQ",
        "r" => "KeyR",
        "s" => "KeyS",
        "t" => "KeyT",
        "u" => "KeyU",
        "v" => "KeyV",
        "w" => "KeyW",
        "x" => "KeyX",
        "y" => "KeyY",
        "z" => "KeyZ",
        "0" => "Digit0",
        "1" => "Digit1",
        "2" => "Digit2",
        "3" => "Digit3",
        "4" => "Digit4",
        "5" => "Digit5",
        "6" => "Digit6",
        "7" => "Digit7",
        "8" => "Digit8",
        "9" => "Digit9",
        "space" => "Space",
        "enter" => "Enter",
        "tab" => "Tab",
        "backspace" => "Backspace",
        "delete" => "Delete",
        "insert" => "Insert",
        "home" => "Home",
        "end" => "End",
        "pageup" => "PageUp",
        "pagedown" => "PageDown",
        "left" => "ArrowLeft",
        "right" => "ArrowRight",
        "up" => "ArrowUp",
        "down" => "ArrowDown",
        "`" => "Backquote",
        "-" => "Minus",
        "=" => "Equal",
        "[" => "BracketLeft",
        "]" => "BracketRight",
        "\\" => "Backslash",
        ";" => "Semicolon",
        "'" => "Quote",
        "," => "Comma",
        "." => "Period",
        "/" => "Slash",
        _ => return f_key_code(name),
    };
    Some(code)
}

fn f_key_code(name: &str) -> Option<&'static str> {
    const F: [&str; 24] = [
        "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12", "F13", "F14",
        "F15", "F16", "F17", "F18", "F19", "F20", "F21", "F22", "F23", "F24",
    ];
    name.strip_prefix('f')
        .and_then(|n| n.parse::<usize>().ok())
        .filter(|n| (1..=24).contains(n))
        .map(|n| F[n - 1])
}

/// A hotkey event delivered to the app loop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Event {
    pub action: HotkeyAction,
    pub pressed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StartError {
    /// Linux has no backend here (Electron registers nothing either).
    Unsupported,
    Plan(PlanError),
    /// The OS refused the registration (already taken, or not allowed for this session).
    Rejected,
}

impl From<PlanError> for StartError {
    fn from(error: PlanError) -> Self {
        StartError::Plan(error)
    }
}

/// Escape hatch used by tests and the app: which platform's plan is attempted.
pub fn platform_registers_globals(platform: Platform) -> bool {
    matches!(platform, Platform::Windows | Platform::MacOs)
}

/// Parse the config at `path` and turn it into the plan for `platform`.
pub fn plan_from_file(
    path: &std::path::Path,
    platform: Platform,
) -> Result<Vec<PlannedHotkey>, StartError> {
    if !platform_registers_globals(platform) {
        return Err(StartError::Unsupported);
    }
    Ok(HotkeyConfig::load(path)?.plan(platform)?)
}

#[cfg(any(windows, target_os = "macos"))]
pub use os::ActiveHotkeys;

#[cfg(any(windows, target_os = "macos"))]
mod os {
    use super::{Event, HotkeyAction, PlannedHotkey, StartError};
    use global_hotkey::hotkey::{Code, HotKey, Modifiers};
    use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState};
    use std::collections::{HashMap, HashSet};

    use crate::shortcuts::{GlobalHotkey, Key, Modifier};

    /// Holds the OS registration; polling is non-blocking so the caller can drain it from GPUI's
    /// main loop. Dropping the value unregisters (the manager is dropped).
    pub struct ActiveHotkeys {
        _manager: GlobalHotKeyManager,
        actions: HashMap<u32, HotkeyAction>,
        pressed: HashSet<u32>,
    }

    impl std::fmt::Debug for ActiveHotkeys {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.debug_struct("ActiveHotkeys")
                .field("bindings", &self.actions.len())
                .finish()
        }
    }

    fn modifiers(hotkey: &GlobalHotkey) -> Modifiers {
        let mut mask = Modifiers::empty();
        for modifier in &hotkey.modifiers {
            mask |= match modifier {
                Modifier::Control => Modifiers::CONTROL,
                Modifier::Alt => Modifiers::ALT,
                Modifier::Shift => Modifiers::SHIFT,
                Modifier::Meta => Modifiers::META,
            };
        }
        mask
    }

    fn code(key: &Key) -> Option<Code> {
        let name = super::key_code(key)?;
        Some(match name {
            "KeyA" => Code::KeyA,
            "KeyB" => Code::KeyB,
            "KeyC" => Code::KeyC,
            "KeyD" => Code::KeyD,
            "KeyE" => Code::KeyE,
            "KeyF" => Code::KeyF,
            "KeyG" => Code::KeyG,
            "KeyH" => Code::KeyH,
            "KeyI" => Code::KeyI,
            "KeyJ" => Code::KeyJ,
            "KeyK" => Code::KeyK,
            "KeyL" => Code::KeyL,
            "KeyM" => Code::KeyM,
            "KeyN" => Code::KeyN,
            "KeyO" => Code::KeyO,
            "KeyP" => Code::KeyP,
            "KeyQ" => Code::KeyQ,
            "KeyR" => Code::KeyR,
            "KeyS" => Code::KeyS,
            "KeyT" => Code::KeyT,
            "KeyU" => Code::KeyU,
            "KeyV" => Code::KeyV,
            "KeyW" => Code::KeyW,
            "KeyX" => Code::KeyX,
            "KeyY" => Code::KeyY,
            "KeyZ" => Code::KeyZ,
            "Digit0" => Code::Digit0,
            "Digit1" => Code::Digit1,
            "Digit2" => Code::Digit2,
            "Digit3" => Code::Digit3,
            "Digit4" => Code::Digit4,
            "Digit5" => Code::Digit5,
            "Digit6" => Code::Digit6,
            "Digit7" => Code::Digit7,
            "Digit8" => Code::Digit8,
            "Digit9" => Code::Digit9,
            "Space" => Code::Space,
            "Enter" => Code::Enter,
            "Tab" => Code::Tab,
            "Backspace" => Code::Backspace,
            "Delete" => Code::Delete,
            "Insert" => Code::Insert,
            "Home" => Code::Home,
            "End" => Code::End,
            "PageUp" => Code::PageUp,
            "PageDown" => Code::PageDown,
            "ArrowLeft" => Code::ArrowLeft,
            "ArrowRight" => Code::ArrowRight,
            "ArrowUp" => Code::ArrowUp,
            "ArrowDown" => Code::ArrowDown,
            "Backquote" => Code::Backquote,
            "Minus" => Code::Minus,
            "Equal" => Code::Equal,
            "BracketLeft" => Code::BracketLeft,
            "BracketRight" => Code::BracketRight,
            "Backslash" => Code::Backslash,
            "Semicolon" => Code::Semicolon,
            "Quote" => Code::Quote,
            "Comma" => Code::Comma,
            "Period" => Code::Period,
            "Slash" => Code::Slash,
            "F1" => Code::F1,
            "F2" => Code::F2,
            "F3" => Code::F3,
            "F4" => Code::F4,
            "F5" => Code::F5,
            "F6" => Code::F6,
            "F7" => Code::F7,
            "F8" => Code::F8,
            "F9" => Code::F9,
            "F10" => Code::F10,
            "F11" => Code::F11,
            "F12" => Code::F12,
            "F13" => Code::F13,
            "F14" => Code::F14,
            "F15" => Code::F15,
            "F16" => Code::F16,
            "F17" => Code::F17,
            "F18" => Code::F18,
            "F19" => Code::F19,
            "F20" => Code::F20,
            "F21" => Code::F21,
            "F22" => Code::F22,
            "F23" => Code::F23,
            "F24" => Code::F24,
            _ => return None,
        })
    }

    impl ActiveHotkeys {
        /// Register `plan` with the OS. Any refused binding fails the whole start, so the user is
        /// never left with a half-applied set that hides a conflict.
        pub fn start(plan: &[PlannedHotkey]) -> Result<ActiveHotkeys, StartError> {
            let manager = GlobalHotKeyManager::new().map_err(|_| StartError::Rejected)?;
            let mut actions = HashMap::new();
            for planned in plan {
                let Some(key) = code(&planned.hotkey.key) else {
                    return Err(StartError::Rejected);
                };
                let hotkey = HotKey::new(Some(modifiers(&planned.hotkey)), key);
                manager.register(hotkey).map_err(|_| StartError::Rejected)?;
                actions.insert(hotkey.id(), planned.action);
            }
            Ok(ActiveHotkeys {
                _manager: manager,
                actions,
                pressed: HashSet::new(),
            })
        }

        /// Non-blocking drain of the OS event queue.
        pub fn poll(&mut self) -> Vec<Event> {
            let mut events = Vec::new();
            while let Ok(event) = GlobalHotKeyEvent::receiver().try_recv() {
                let Some(&action) = self.actions.get(&event.id) else {
                    continue;
                };
                let pressed = event.state == HotKeyState::Pressed;
                let changed = if pressed {
                    self.pressed.insert(event.id)
                } else {
                    self.pressed.remove(&event.id)
                };
                if changed {
                    events.push(Event { action, pressed });
                }
            }
            events
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
#[derive(Debug, Clone, Copy)]
pub struct ActiveHotkeys;

#[cfg(not(any(windows, target_os = "macos")))]
impl ActiveHotkeys {
    pub fn start(_plan: &[PlannedHotkey]) -> Result<ActiveHotkeys, StartError> {
        Err(StartError::Unsupported)
    }

    pub fn poll(&mut self) -> Vec<Event> {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(json: &str) -> HotkeyConfig {
        HotkeyConfig::parse(json.as_bytes()).unwrap()
    }

    #[test]
    fn disabled_config_registers_nothing() {
        let cfg = config(
            r#"{"bindings":[{"action":"toggle-mute","code":"KeyM","modifiers":["control"]}]}"#,
        );
        assert_eq!(cfg.plan(Platform::Windows), Err(PlanError::Disabled));
    }

    #[test]
    fn invalid_entries_are_skipped_and_the_first_action_wins() {
        let cfg = config(
            r#"{"enabled":true,"bindings":[
                {"action":"toggle-mute","code":"KeyM","modifiers":["control","alt"]},
                {"action":"toggle-mute","code":"KeyN","modifiers":["control"]},
                {"action":"unknown","code":"KeyK","modifiers":["control"]},
                {"action":"toggle-deafen","code":"NotAKey","modifiers":["control"]},
                {"action":"push-to-talk","code":"F13","modifiers":[]}
            ]}"#,
        );
        let plan = cfg.plan(Platform::Windows).unwrap();
        assert_eq!(plan.len(), 2);
        assert_eq!(plan[0].action, HotkeyAction::ToggleMute);
        assert_eq!(plan[0].hotkey.keystroke(Platform::Windows), "ctrl-alt-m");
        assert_eq!(plan[1].action, HotkeyAction::PushToTalk);
        assert_eq!(plan[1].hotkey.keystroke(Platform::Windows), "f13");
    }

    #[test]
    fn a_bare_printable_key_and_reserved_combos_are_refused() {
        let cfg = config(
            r#"{"enabled":true,"bindings":[
                {"action":"toggle-mute","code":"KeyM","modifiers":[]},
                {"action":"toggle-deafen","code":"Alt","modifiers":["alt"]},
                {"action":"push-to-talk","code":"F8","modifiers":[]}
            ]}"#,
        );
        assert_eq!(cfg.plan(Platform::Windows), Err(PlanError::NoValidBindings));
    }

    #[test]
    fn two_actions_may_not_share_a_keystroke() {
        let cfg = config(
            r#"{"enabled":true,"bindings":[
                {"action":"toggle-mute","code":"KeyM","modifiers":["control","alt"]},
                {"action":"toggle-deafen","code":"KeyM","modifiers":["alt","control"]},
                {"action":"push-to-talk","code":"KeyV","modifiers":["control","alt"]}
            ]}"#,
        );
        let plan = cfg.plan(Platform::Windows).unwrap();
        assert_eq!(plan.len(), 2);
        assert_eq!(plan[1].action, HotkeyAction::PushToTalk);
    }

    #[test]
    fn config_rejects_unknown_fields_and_garbage() {
        assert_eq!(HotkeyConfig::parse(b"{").err(), Some(PlanError::Unreadable));
        assert_eq!(
            HotkeyConfig::parse(br#"{"enabled":true,"extra":1}"#).err(),
            Some(PlanError::Unreadable)
        );
        let empty = HotkeyConfig::default();
        assert_eq!(empty.plan(Platform::MacOs), Err(PlanError::Disabled));
    }

    #[test]
    fn modifier_names_accept_platform_spellings() {
        let modifiers =
            parse_modifiers(&["CTRL".into(), "option".into(), "SHIFT".into(), "cmd".into()]);
        assert_eq!(
            modifiers,
            Some(vec![
                Modifier::Control,
                Modifier::Alt,
                Modifier::Shift,
                Modifier::Meta
            ])
        );
        assert_eq!(parse_modifiers(&["control".into(), "bogus".into()]), None);
    }

    #[test]
    fn every_validated_key_has_a_global_code() {
        // The validator already accepted these codes, so each must map to an OS key.
        for code in [
            "KeyM",
            "Digit4",
            "F1",
            "F24",
            "Space",
            "Enter",
            "ArrowLeft",
            "Slash",
        ] {
            let key = crate::shortcuts::key_from_code(code).unwrap();
            assert!(key_code(&key).is_some(), "{code} has no global code");
        }
        assert_eq!(key_code(&Key::Named("f13".into())), Some("F13"));
        assert_eq!(key_code(&Key::Modifier(Modifier::Control)), None);
        // GPUI-only names are not silently mapped onto a different physical key.
        assert_eq!(key_code(&Key::Named("nope".into())), None);
    }

    #[test]
    fn unknown_modifiers_never_turn_a_chord_into_a_bare_hotkey() {
        let cfg = config(
            r#"{"enabled":true,"bindings":[
            {"action":"push-to-talk","code":"F13","modifiers":["contrl"]},
            {"action":"push-to-talk","code":"F14","modifiers":["control"]},
            {"action":"toggle-mute","code":"F15","modifiers":["bogus"]}
        ]}"#,
        );
        let plan = cfg.plan(Platform::Windows).unwrap();
        assert_eq!(plan.len(), 1);
        assert_eq!(plan[0].action, HotkeyAction::PushToTalk);
        assert_eq!(plan[0].hotkey.keystroke(Platform::Windows), "ctrl-f14");
    }

    #[test]
    fn unsupported_modifier_triggers_do_not_block_supported_bindings() {
        let cfg = config(
            r#"{"enabled":true,"bindings":[
            {"action":"push-to-talk","code":"ControlLeft","modifiers":[]},
            {"action":"toggle-mute","code":"F14","modifiers":[]},
            {"action":"push-to-talk","code":"F15","modifiers":[]}
        ]}"#,
        );
        for platform in [Platform::Windows, Platform::MacOs] {
            let plan = cfg.plan(platform).unwrap();
            assert_eq!(plan.len(), 2);
            assert_eq!(plan[0].action, HotkeyAction::ToggleMute);
            assert_eq!(plan[1].hotkey.keystroke(platform), "f15");
        }
    }

    #[test]
    fn physical_numpad_aliases_and_unsupported_macos_keys_do_not_register_other_keys() {
        let cfg = config(
            r#"{"enabled":true,"bindings":[
            {"action":"toggle-mute","code":"Numpad5","modifiers":["control","alt"]},
            {"action":"toggle-deafen","code":"NumpadEnter","modifiers":["control","alt"]},
            {"action":"push-to-talk","code":"F22","modifiers":[]},
            {"action":"toggle-mute","code":"F13","modifiers":[]},
            {"action":"push-to-talk","code":"F14","modifiers":[]}
        ]}"#,
        );

        let windows = cfg.plan(Platform::Windows).unwrap();
        assert_eq!(windows.len(), 2);
        assert_eq!(windows[0].hotkey.keystroke(Platform::Windows), "f22");
        assert_eq!(windows[1].hotkey.keystroke(Platform::Windows), "f13");

        let macos = cfg.plan(Platform::MacOs).unwrap();
        assert_eq!(macos.len(), 2);
        assert_eq!(macos[0].hotkey.keystroke(Platform::MacOs), "f13");
        assert_eq!(macos[1].hotkey.keystroke(Platform::MacOs), "f14");
    }

    #[test]
    fn linux_has_no_backend_but_the_plan_is_still_validated() {
        assert!(!platform_registers_globals(Platform::Linux));
        let cfg = config(
            r#"{"enabled":true,"bindings":[{"action":"toggle-mute","code":"KeyM","modifiers":["control"]}]}"#,
        );
        assert!(
            cfg.plan(Platform::Linux).is_ok(),
            "the plan itself is platform-neutral"
        );
    }

    #[test]
    fn action_names_round_trip() {
        for action in HotkeyAction::ALL {
            assert_eq!(HotkeyAction::parse(action.as_str()), Some(action));
        }
        assert_eq!(HotkeyAction::parse("nope"), None);
    }

    #[test]
    fn file_plan_reads_the_opt_in_file_fail_closed() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join(FILE_NAME);
        assert_eq!(
            plan_from_file(&missing, Platform::Windows),
            Err(StartError::Plan(PlanError::Disabled)),
            "nobody wrote one: off, and nothing to complain about"
        );
        std::fs::write(&missing, "{").unwrap();
        assert_eq!(
            plan_from_file(&missing, Platform::Windows),
            Err(StartError::Plan(PlanError::Unreadable))
        );

        std::fs::write(
            &missing,
            br#"{"enabled":true,"bindings":[{"action":"toggle-deafen","code":"KeyD","modifiers":["control","alt"]}]}"#,
        )
        .unwrap();
        let plan = plan_from_file(&missing, Platform::Windows).unwrap();
        assert_eq!(plan.len(), 1);
        assert_eq!(plan[0].action, HotkeyAction::ToggleDeafen);
        assert_eq!(
            plan_from_file(&missing, Platform::Linux),
            Err(StartError::Unsupported)
        );
    }

    #[test]
    fn hotkey_error_plumbing_keeps_the_shortcuts_error() {
        // A reserved combo surfaces as a `GlobalHotkeyError` inside the validator; the config
        // simply skips it, which `a_bare_printable_key_and_reserved_combos_are_refused` covers.
        assert_eq!(
            GlobalHotkey::new(vec![], "KeyM", Platform::Windows),
            Err(crate::shortcuts::GlobalHotkeyError::NeedsModifier)
        );
    }
}
