//! macOS: `CGEventPost`, the public way to send input, behind the permission that macOS asks the
//! person for (System Settings › Privacy & Security › Accessibility). Without it [`Macos::open`]
//! fails; nothing here tries to get around it.
//!
//! The game counts as in front only when two sources agree: `NSWorkspace` names its process as the
//! frontmost application, and the window server shows one of its windows uncovered. The first alone
//! may lag behind, the second alone misses an application in front that has no window. Programs of
//! macOS itself, programs of other users, a locked screen and a password field ("secure input") are
//! never a target.
//!
//! Compiled, linted and run in CI on a Mac without a person. Not tried by hand on one.

use bridge_controller_pass::{GameTarget, MouseButton};

use crate::{Backend, Control, Event};

/// Programs that come with macOS: Finder, Dock, login window, Terminal, System Settings.
const SYSTEM_FOLDERS: [&str; 5] = ["/System/", "/usr/", "/bin/", "/sbin/", "/Library/Apple/"];
/// Higher than any title bar with a tool bar in it; what a click there hits is not the game.
const TITLE_BAR: f64 = 52.0;

#[derive(Debug, Default)]
pub struct Macos {
    /// Buttons that are down through this backend: movement is then a drag.
    down: Vec<MouseButton>,
}

/// Position and size on the desktop, in points, from the top left.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Area {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

impl Area {
    fn contains(&self, x: f64, y: f64) -> bool {
        (self.x..self.x + self.w).contains(&x) && (self.y..self.y + self.h).contains(&y)
    }
}

/// A visible window, as the window server lists it.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Shown {
    owner: i32,
    area: Area,
}

/// Whether the front-most window of `owner` is uncovered at its middle. `windows` from front to back.
fn uncovered(windows: &[Shown], owner: i32) -> bool {
    let own = windows.iter().find(|w| w.owner == owner);
    own.is_some_and(|w| {
        let (x, y) = (w.area.x + w.area.w / 2.0, w.area.y + w.area.h / 2.0);
        window_at(windows, x, y).is_some_and(|top| top.owner == owner)
    })
}

fn window_at(windows: &[Shown], x: f64, y: f64) -> Option<&Shown> {
    windows.iter().find(|w| w.area.contains(x, y))
}

/// Whether a click at this point lands in a window of `owner`, below its title bar. A window that
/// fills a display has none.
fn clickable(windows: &[Shown], displays: &[Area], owner: i32, x: f64, y: f64) -> bool {
    window_at(windows, x, y).is_some_and(|w| {
        w.owner == owner && (displays.contains(&w.area) || y >= w.area.y + TITLE_BAR)
    })
}

/// Whether an executable may ever be controlled remotely.
fn eligible(path: &str) -> bool {
    path.starts_with('/') && !SYSTEM_FOLDERS.iter().any(|folder| path.starts_with(folder))
}

/// The virtual key code (`kVK_*`) at the position of a Linux input event code. Like the codes of the
/// other systems it names a place on the keyboard, not a letter.
fn key_code(evdev: u8) -> Option<u16> {
    Some(match evdev {
        1 => 0x35,   // Escape
        2 => 0x12,   // 1
        3 => 0x13,   // 2
        4 => 0x14,   // 3
        5 => 0x15,   // 4
        6 => 0x17,   // 5
        7 => 0x16,   // 6
        8 => 0x1A,   // 7
        9 => 0x1C,   // 8
        10 => 0x19,  // 9
        11 => 0x1D,  // 0
        14 => 0x33,  // Backspace
        16 => 0x0C,  // Q
        17 => 0x0D,  // W
        18 => 0x0E,  // E
        19 => 0x0F,  // R
        20 => 0x11,  // T
        21 => 0x10,  // Y
        22 => 0x20,  // U
        23 => 0x22,  // I
        24 => 0x1F,  // O
        25 => 0x23,  // P
        28 => 0x24,  // Enter
        30 => 0x00,  // A
        31 => 0x01,  // S
        32 => 0x02,  // D
        33 => 0x03,  // F
        34 => 0x05,  // G
        35 => 0x04,  // H
        36 => 0x26,  // J
        37 => 0x28,  // K
        38 => 0x25,  // L
        42 => 0x38,  // Left Shift
        44 => 0x06,  // Z
        45 => 0x07,  // X
        46 => 0x08,  // C
        47 => 0x09,  // V
        48 => 0x0B,  // B
        49 => 0x2D,  // N
        50 => 0x2E,  // M
        54 => 0x3C,  // Right Shift
        57 => 0x31,  // Space
        103 => 0x7E, // Up
        105 => 0x7B, // Left
        106 => 0x7C, // Right
        108 => 0x7D, // Down
        _ => return None,
    })
}

impl Macos {
    /// Fails without the permission to send input, after macOS has shown the person its own question
    /// about it (once per installation).
    pub fn open() -> Result<Self, String> {
        if !sys::may_post() {
            return Err(
                "macOS has not allowed Bridge to send input: System Settings › Privacy & \
                        Security › Accessibility"
                    .into(),
            );
        }
        Ok(Self::default())
    }

    fn front() -> Option<i32> {
        if sys::input_withheld() {
            return None;
        }
        sys::front_process().filter(|pid| uncovered(&sys::windows(), *pid))
    }
}

fn identify(process_id: i32) -> Option<GameTarget> {
    let process = sys::process(process_id)?;
    (process.own && eligible(&process.path)).then_some(GameTarget {
        process_id: process_id.into(),
        process_started: process.started,
        executable_path: process.path,
    })
}

fn own_process() -> Option<i32> {
    i32::try_from(std::process::id()).ok()
}

impl Backend for Macos {
    fn foreground(&mut self) -> Result<Option<GameTarget>, String> {
        let front = Self::front().filter(|pid| Some(*pid) != own_process());
        Ok(front.and_then(identify))
    }

    fn bridge_in_front(&mut self) -> Result<bool, String> {
        let front = sys::front_process();
        Ok(front.is_some() && front == own_process())
    }

    fn host_modifier_held(&mut self) -> Result<bool, String> {
        Ok(sys::modifier_held())
    }

    fn pointer_on(&mut self, process_id: i64) -> Result<bool, String> {
        let (x, y) = sys::pointer().ok_or("macOS did not say where the pointer is")?;
        let Ok(owner) = i32::try_from(process_id) else {
            return Ok(false);
        };
        Ok(clickable(&sys::windows(), &sys::displays(), owner, x, y))
    }

    fn send(&mut self, event: Event) -> Result<(), String> {
        let sent = match event {
            Event::Set {
                control: Control::Key(key),
                pressed,
            } => {
                let code = key_code(key.evdev).ok_or("Key without a position")?;
                sys::send_key(code, pressed)
            }
            Event::Set {
                control: Control::Button(button),
                pressed,
            } => {
                self.down.retain(|b| *b != button);
                if pressed {
                    self.down.push(button);
                }
                sys::send_button(button, pressed)
            }
            Event::Move { dx, dy } => sys::send_move(self.down.first().copied(), dx, dy),
        };
        // The system does not say whether it delivered the event, only whether it could be made.
        sent.ok_or_else(|| "macOS did not accept the input event".into())
    }
}

/// The keys that type "s". A layout without Latin letters (Cyrillic, Greek), or one that macOS does
/// not tell, gets the place where nearly every keyboard has the S printed: the stop key must exist.
fn stop_keys(typed: impl Fn(u16) -> String) -> Vec<u16> {
    const S: u16 = 0x01;
    let keys: Vec<u16> = (0..0x33).filter(|key| typed(*key) == "s").collect();
    if keys.is_empty() { vec![S] } else { keys }
}

/// Tells whether Ctrl+Option+S is down now, wherever the keyboard focus is.
#[derive(Debug)]
pub(crate) struct StopChord {
    /// The keys that type "s" in the current layout.
    keys: Vec<u16>,
}

impl StopChord {
    pub(crate) fn new() -> Result<Self, String> {
        Ok(Self {
            keys: stop_keys(sys::typed),
        })
    }

    pub(crate) fn held(&mut self) -> bool {
        sys::chord_held(&self.keys)
    }
}

/// The calls into macOS. All `unsafe` of this backend is here.
#[allow(unsafe_code)]
mod sys {
    use std::{ffi::c_int, mem};

    use bridge_controller_pass::MouseButton;
    use objc2_app_kit::NSWorkspace;
    use objc2_core_foundation::{
        CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType, CGPoint, CGRect,
    };
    use objc2_core_graphics::{
        CGDisplayBounds, CGError, CGEvent, CGEventField, CGEventFlags, CGEventSource,
        CGEventSourceStateID, CGEventTapLocation, CGEventType, CGGetActiveDisplayList,
        CGMouseButton, CGPreflightPostEventAccess, CGRectMakeWithDictionaryRepresentation,
        CGRequestPostEventAccess, CGSessionCopyCurrentDictionary, CGWindowListCopyWindowInfo,
        CGWindowListOption, kCGWindowAlpha, kCGWindowBounds, kCGWindowOwnerPID,
    };

    use super::{Area, Shown};

    type Record = CFDictionary<CFString, CFType>;

    #[link(name = "Carbon", kind = "framework")]
    unsafe extern "C" {
        /// A password field somewhere takes the keyboard for itself (Carbon, `HIToolbox`).
        safe fn IsSecureEventInputEnabled() -> u8;
    }

    pub fn may_post() -> bool {
        CGPreflightPostEventAccess() || CGRequestPostEventAccess()
    }

    /// The screen is locked, another user is at the computer, or a password is being typed.
    pub fn input_withheld() -> bool {
        if IsSecureEventInputEnabled() != 0 {
            return true;
        }
        let Some(session) = CGSessionCopyCurrentDictionary() else {
            // No window session at all.
            return true;
        };
        let session = record(session);
        let is = |key: &'static str| {
            let value = session.get(&CFString::from_static_str(key));
            value.and_then(|v| v.downcast_ref::<CFBoolean>().map(CFBoolean::as_bool))
        };
        is("CGSSessionScreenIsLocked") == Some(true) || is("kCGSSessionOnConsoleKey") != Some(true)
    }

    /// The dictionaries of the window server have strings as keys.
    fn record(plain: CFRetained<CFDictionary>) -> CFRetained<Record> {
        // SAFETY: documented as CFString keys with property list values, and every CFType is one.
        unsafe { CFRetained::cast_unchecked(plain) }
    }

    pub fn front_process() -> Option<i32> {
        let front = NSWorkspace::sharedWorkspace().frontmostApplication()?;
        Some(front.processIdentifier()).filter(|pid| *pid > 0)
    }

    fn area(r: CGRect) -> Area {
        Area {
            x: r.origin.x,
            y: r.origin.y,
            w: r.size.width,
            h: r.size.height,
        }
    }

    /// The visible windows, from front to back. Needs no permission: names are not read.
    pub fn windows() -> Vec<Shown> {
        let which =
            CGWindowListOption::OptionOnScreenOnly | CGWindowListOption::ExcludeDesktopElements;
        let Some(list) = CGWindowListCopyWindowInfo(which, 0) else {
            return Vec::new();
        };
        // SAFETY: documented as an array of dictionaries.
        let list = unsafe { list.cast_unchecked::<CFDictionary>() };
        list.iter().filter_map(|w| shown(&record(w))).collect()
    }

    fn shown(window: &Record) -> Option<Shown> {
        // SAFETY: a constant of the framework.
        let keys = unsafe { [kCGWindowOwnerPID, kCGWindowAlpha, kCGWindowBounds] };
        let [owner, alpha, bounds] = keys.map(|key| window.get(key));
        let alpha = alpha?.downcast_ref::<CFNumber>()?.as_f64()?;
        let owner = owner?.downcast_ref::<CFNumber>()?.as_i32()?;
        let bounds = bounds?;
        let bounds = bounds.downcast_ref::<CFDictionary>()?;
        let mut rect = CGRect::default();
        // SAFETY: `rect` is valid for writing.
        let read = unsafe { CGRectMakeWithDictionaryRepresentation(Some(bounds), &raw mut rect) };
        (read && alpha > 0.0).then(|| Shown {
            owner,
            area: area(rect),
        })
    }

    pub fn displays() -> Vec<Area> {
        let (mut ids, mut count) = ([0; 16], 0);
        // SAFETY: room for as many entries as stated, and a valid count.
        let got = unsafe { CGGetActiveDisplayList(16, ids.as_mut_ptr(), &raw mut count) };
        if got != CGError::Success {
            return Vec::new();
        }
        let ids = ids.iter().take(count as usize);
        ids.map(|id| area(CGDisplayBounds(*id))).collect()
    }

    pub struct Process {
        pub path: String,
        pub started: String,
        /// It belongs to the person who runs Bridge.
        pub own: bool,
    }

    pub fn process(process_id: i32) -> Option<Process> {
        let mut path = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        let room = u32::try_from(path.len()).ok()?;
        // SAFETY: the buffer is as large as stated.
        let length = unsafe { libc::proc_pidpath(process_id, path.as_mut_ptr().cast(), room) };
        let path = path.get(..usize::try_from(length).ok()?)?;
        let path = std::str::from_utf8(path).ok().filter(|p| !p.is_empty())?;
        // SAFETY: a plain structure of numbers.
        let mut info: libc::proc_bsdinfo = unsafe { mem::zeroed() };
        let size = c_int::try_from(size_of::<libc::proc_bsdinfo>()).ok()?;
        let place = (&raw mut info).cast();
        // SAFETY: `place` is as large as stated.
        let read =
            unsafe { libc::proc_pidinfo(process_id, libc::PROC_PIDTBSDINFO, 0, place, size) };
        // SAFETY: always succeeds.
        let me = unsafe { libc::getuid() };
        (read == size).then(|| Process {
            path: path.to_owned(),
            started: format!("{}.{:06}", info.pbi_start_tvsec, info.pbi_start_tvusec),
            own: info.pbi_uid == me,
        })
    }

    fn flags() -> CGEventFlags {
        CGEventSource::flags_state(CGEventSourceStateID::CombinedSessionState)
    }

    pub fn modifier_held() -> bool {
        let system =
            CGEventFlags::MaskControl | CGEventFlags::MaskAlternate | CGEventFlags::MaskCommand;
        flags().intersects(system)
    }

    pub fn chord_held(keys: &[u16]) -> bool {
        let state = CGEventSourceStateID::CombinedSessionState;
        flags().contains(CGEventFlags::MaskControl | CGEventFlags::MaskAlternate)
            && keys.iter().any(|key| CGEventSource::key_state(state, *key))
    }

    /// The keys of the main block that type this character in the current layout.
    pub fn typed(key: u16) -> String {
        let Some(event) = CGEvent::new_keyboard_event(None, key, true) else {
            return String::new();
        };
        // Whatever is held now does not count.
        CGEvent::set_flags(Some(&event), CGEventFlags::empty());
        let (mut text, mut length) = ([0u16; 4], 0);
        // SAFETY: room for as many units as stated, and a valid count.
        unsafe {
            CGEvent::keyboard_get_unicode_string(
                Some(&event),
                4,
                &raw mut length,
                text.as_mut_ptr(),
            );
        }
        let typed = text.get(..usize::try_from(length).unwrap_or(0));
        String::from_utf16_lossy(typed.unwrap_or_default())
    }

    pub fn pointer() -> Option<(f64, f64)> {
        let at = CGEvent::location(Some(&*CGEvent::new(None)?));
        Some((at.x, at.y))
    }

    /// Input counts as coming from the hardware, so that modifiers combine as they do there.
    fn source() -> Option<CFRetained<CGEventSource>> {
        CGEventSource::new(CGEventSourceStateID::HIDSystemState)
    }

    fn post(event: &CGEvent) {
        CGEvent::post(CGEventTapLocation::HIDEventTap, Some(event));
    }

    pub fn send_key(code: u16, pressed: bool) -> Option<()> {
        post(&*CGEvent::new_keyboard_event(
            source().as_deref(),
            code,
            pressed,
        )?);
        Some(())
    }

    pub fn send_button(button: MouseButton, pressed: bool) -> Option<()> {
        let (which, down, up) = match button {
            MouseButton::Left => (
                CGMouseButton::Left,
                CGEventType::LeftMouseDown,
                CGEventType::LeftMouseUp,
            ),
            MouseButton::Right => (
                CGMouseButton::Right,
                CGEventType::RightMouseDown,
                CGEventType::RightMouseUp,
            ),
            MouseButton::Middle => (
                CGMouseButton::Center,
                CGEventType::OtherMouseDown,
                CGEventType::OtherMouseUp,
            ),
        };
        let at = CGEvent::location(Some(&*CGEvent::new(None)?));
        let kind = if pressed { down } else { up };
        let event = CGEvent::new_mouse_event(source().as_deref(), kind, at, which)?;
        CGEvent::set_integer_value_field(Some(&event), CGEventField::MouseEventClickState, 1);
        post(&event);
        Some(())
    }

    pub fn send_move(held: Option<MouseButton>, dx: i32, dy: i32) -> Option<()> {
        let (kind, which) = match held {
            None => (CGEventType::MouseMoved, CGMouseButton::Left),
            Some(MouseButton::Left) => (CGEventType::LeftMouseDragged, CGMouseButton::Left),
            Some(MouseButton::Right) => (CGEventType::RightMouseDragged, CGMouseButton::Right),
            Some(MouseButton::Middle) => (CGEventType::OtherMouseDragged, CGMouseButton::Center),
        };
        let at = CGEvent::location(Some(&*CGEvent::new(None)?));
        let to = CGPoint::new(at.x + f64::from(dx), at.y + f64::from(dy));
        let event = CGEvent::new_mouse_event(source().as_deref(), kind, to, which)?;
        // Games read how far it moved, not where it is.
        for (field, by) in [
            (CGEventField::MouseEventDeltaX, dx),
            (CGEventField::MouseEventDeltaY, dy),
        ] {
            CGEvent::set_integer_value_field(Some(&event), field, by.into());
        }
        post(&event);
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::key_position;

    fn shown(owner: i32, x: f64, y: f64, w: f64, h: f64) -> Shown {
        Shown {
            owner,
            area: Area { x, y, w, h },
        }
    }

    #[test]
    fn every_allowed_key_has_a_place_of_its_own() {
        let letters = ('A'..='Z').map(|c| format!("Key{c}"));
        let digits = ('0'..='9').map(|c| format!("Digit{c}"));
        let others = [
            "Escape",
            "Backspace",
            "Enter",
            "ShiftLeft",
            "ShiftRight",
            "Space",
            "ArrowUp",
            "ArrowLeft",
            "ArrowRight",
            "ArrowDown",
        ];
        let all: Vec<_> = letters
            .chain(digits)
            .chain(others.map(str::to_owned))
            .collect();
        let mut codes: Vec<_> = all
            .iter()
            .map(|name| key_code(key_position(name).unwrap().evdev).expect(name))
            .collect();
        codes.sort_unstable();
        codes.dedup();
        assert_eq!(codes.len(), all.len());
        assert_eq!(key_code(29), None, "Control");
    }

    #[test]
    fn a_covered_game_is_not_in_front() {
        let game = shown(7, 100.0, 100.0, 800.0, 600.0);
        let menu_bar = shown(1, 0.0, 0.0, 1440.0, 24.0);
        let lock = shown(2, 0.0, 0.0, 1440.0, 900.0);
        assert!(uncovered(&[menu_bar, game], 7));
        assert!(!uncovered(&[lock, menu_bar, game], 7));
        assert!(!uncovered(&[menu_bar], 7), "it has no window");
    }

    #[test]
    fn a_click_counts_only_inside_the_game() {
        let game = shown(7, 100.0, 100.0, 800.0, 600.0);
        let other = shown(8, 700.0, 300.0, 400.0, 400.0);
        let display = Area {
            x: 0.0,
            y: 0.0,
            w: 1440.0,
            h: 900.0,
        };
        let on = |windows: &[Shown], x, y| clickable(windows, &[display], 7, x, y);
        assert!(on(&[other, game], 300.0, 400.0));
        assert!(!on(&[other, game], 800.0, 400.0), "another window");
        assert!(!on(&[game], 300.0, 110.0), "the title bar");
        assert!(!on(&[game], 50.0, 50.0), "the desktop");
        let full = Shown {
            owner: 7,
            area: display,
        };
        assert!(on(&[full], 300.0, 5.0));
    }

    #[test]
    fn programs_of_the_system_are_never_a_target() {
        assert!(eligible("/Applications/Game.app/Contents/MacOS/Game"));
        for path in [
            "/System/Library/CoreServices/Finder.app/Contents/MacOS/Finder",
            "/usr/bin/login",
            "",
        ] {
            assert!(!eligible(path), "{path}");
        }
    }

    #[test]
    fn a_process_is_known_by_its_start_and_path() {
        let me = identify(own_process().unwrap()).expect("this test");
        let exe = std::env::current_exe().unwrap();
        assert_eq!(me.executable_path, exe.to_str().unwrap());
        assert!(me.process_started.parse::<f64>().unwrap() > 1e9);
        // launchd belongs to root.
        assert_eq!(identify(1), None);
    }

    #[test]
    fn there_is_always_a_stop_key() {
        let dvorak = |key| if key == 0x29 { "s" } else { "x" }.to_owned();
        assert_eq!(stop_keys(dvorak), [0x29]);
        assert_eq!(stop_keys(|_| "ы".to_owned()), [0x01]);
        assert_eq!(stop_keys(|_| String::new()), [0x01]);
    }

    /// On a Mac without the permission this says why; with it the pointer really moves.
    #[test]
    fn input_needs_the_permission_of_macos() {
        let mut mac = match Macos::open() {
            Ok(mac) => mac,
            Err(why) => {
                assert!(why.contains("Accessibility"), "{why}");
                println!("PERMISSION missing");
                return;
            }
        };
        println!("PERMISSION given");
        let before = sys::pointer().unwrap();
        let by = if before.0 > 200.0 { -40 } else { 40 };
        mac.send(Event::Move { dx: by, dy: 0 }).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(300));
        let after = sys::pointer().unwrap();
        println!("POINTER {before:?} -> {after:?}");
        assert!((after.0 - before.0 - f64::from(by)).abs() < 1.5);
        assert!(!mac.host_modifier_held().unwrap());
        let layout: Vec<String> = (0..0x33).map(sys::typed).collect();
        println!("KEYS {layout:?}");
        assert!(!StopChord::new().unwrap().held());
        assert!(
            !mac.bridge_in_front().unwrap(),
            "this test is no application"
        );
    }
}
