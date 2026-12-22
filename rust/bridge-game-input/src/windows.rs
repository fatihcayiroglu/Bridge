//! Windows: `SendInput` with scan codes, which games read whatever the keyboard layout.
//!
//! `SendInput` reports success even when Windows drops the event because the window in front runs
//! elevated, so such windows are refused up front by integrity level. Programs in the Windows
//! folder (shell, lock screen, consent prompt, console) are never a target.

use bridge_controller_pass::GameTarget;
use windows_sys::Win32::System::SystemServices::SECURITY_MANDATORY_MEDIUM_RID;

use crate::{Backend, Control, Event};

/// Covers "medium" and "medium plus"; "high" (elevated) starts at 0x3000.
const MAX_INTEGRITY: u32 = SECURITY_MANDATORY_MEDIUM_RID as u32 + 0x100;
/// Hosts the windows of all Store apps, so it does not identify one.
const SHARED_FRAME: &str = "applicationframehost.exe";

#[derive(Debug)]
pub struct Windows {
    system_folder: String,
}

/// Lower case and with a closing backslash, to compare path prefixes.
fn folder(path: &str) -> String {
    format!("{}\\", path.trim_end_matches('\\').to_lowercase())
}

/// Whether an executable may ever be controlled remotely.
fn eligible(path: &str, system_folder: &str, integrity: Option<u32>) -> bool {
    let path = path.to_lowercase();
    !path.starts_with(system_folder)
        && path.rsplit('\\').next() != Some(SHARED_FRAME)
        // Unreadable means more privileged than Bridge.
        && integrity.is_some_and(|level| level <= MAX_INTEGRITY)
}

impl Windows {
    pub fn open() -> Result<Self, String> {
        let path = sys::system_folder().ok_or("Windows folder not found")?;
        Ok(Self {
            system_folder: folder(&path),
        })
    }

    fn identify(&self, process_id: u32) -> Option<GameTarget> {
        let process = sys::Process::open(process_id)?;
        let path = process.path()?;
        eligible(&path, &self.system_folder, process.integrity()).then_some(GameTarget {
            process_id: process_id.into(),
            process_started: process.started()?.to_string(),
            executable_path: path,
        })
    }
}

impl Backend for Windows {
    fn foreground(&mut self) -> Result<Option<GameTarget>, String> {
        Ok(sys::foreground_process()
            .filter(|pid| *pid != std::process::id())
            .and_then(|pid| self.identify(pid)))
    }

    fn bridge_in_front(&mut self) -> Result<bool, String> {
        Ok(sys::foreground_process() == Some(std::process::id()))
    }

    fn host_modifier_held(&mut self) -> Result<bool, String> {
        Ok(sys::modifier_held())
    }

    fn pointer_on(&mut self, process_id: i64) -> Result<bool, String> {
        Ok(sys::process_under_pointer().is_some_and(|pid| i64::from(pid) == process_id))
    }

    fn send(&mut self, event: Event) -> Result<(), String> {
        let sent = match event {
            Event::Set {
                control: Control::Key(key),
                pressed,
            } => sys::send_key(key.scan, key.extended, pressed),
            Event::Set {
                control: Control::Button(button),
                pressed,
            } => sys::send_button(button, pressed),
            Event::Move { dx, dy } => sys::send_move(dx, dy),
        };
        if sent {
            Ok(())
        } else {
            Err("Windows did not accept the input event".into())
        }
    }
}

/// Ctrl+Alt+S is down now, wherever the keyboard focus is.
pub(crate) fn stop_chord() -> bool {
    sys::chord_held(b'S')
}

/// The Win32 calls. All `unsafe` of this crate is here.
#[allow(unsafe_code)]
mod sys {
    use std::{mem, ptr};

    use bridge_controller_pass::MouseButton;
    use windows_sys::Win32::{
        Foundation::{CloseHandle, FILETIME, HANDLE, HWND, POINT, RECT},
        Graphics::Gdi::ScreenToClient,
        Security::{
            GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation,
            TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TokenIntegrityLevel,
        },
        System::{
            SystemInformation::GetSystemWindowsDirectoryW,
            Threading::{
                GetProcessTimes, OpenProcess, OpenProcessToken, PROCESS_NAME_WIN32,
                PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
            },
        },
        UI::{
            Input::KeyboardAndMouse::{
                GetAsyncKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
                KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, MOUSE_EVENT_FLAGS,
                MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN,
                MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
                MOUSEINPUT, SendInput, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN,
            },
            WindowsAndMessaging::{
                GetClientRect, GetCursorPos, GetForegroundWindow, GetWindowThreadProcessId,
                WindowFromPoint,
            },
        },
    };

    /// An owned kernel handle.
    struct Handle(HANDLE);

    impl Drop for Handle {
        fn drop(&mut self) {
            // SAFETY: the handle was opened by this module and is closed only here.
            unsafe { CloseHandle(self.0) };
        }
    }

    pub struct Process(Handle);

    impl Process {
        pub fn open(process_id: u32) -> Option<Self> {
            // SAFETY: takes no pointers; a null result is handled.
            let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process_id) };
            (!handle.is_null()).then_some(Self(Handle(handle)))
        }

        pub fn path(&self) -> Option<String> {
            let mut buffer = vec![0u16; 4096];
            let mut len = u32::try_from(buffer.len()).ok()?;
            // SAFETY: `buffer` has `len` elements, and `len` is updated to the length written.
            let ok = unsafe {
                QueryFullProcessImageNameW(
                    self.0.0,
                    PROCESS_NAME_WIN32,
                    buffer.as_mut_ptr(),
                    &mut len,
                )
            };
            if ok == 0 {
                return None;
            }
            String::from_utf16(buffer.get(..len as usize)?).ok()
        }

        /// Creation time, in 100 ns units.
        pub fn started(&self) -> Option<u64> {
            const ZERO: FILETIME = FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            };
            let (mut created, mut a, mut b, mut c) = (ZERO, ZERO, ZERO, ZERO);
            // SAFETY: four valid, distinct out pointers and an open process handle.
            let ok = unsafe { GetProcessTimes(self.0.0, &mut created, &mut a, &mut b, &mut c) };
            (ok != 0).then_some(
                u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime),
            )
        }

        /// The mandatory integrity level (0x2000 medium, 0x3000 high).
        pub fn integrity(&self) -> Option<u32> {
            let mut token = ptr::null_mut();
            // SAFETY: an open process handle and a valid out pointer.
            if unsafe { OpenProcessToken(self.0.0, TOKEN_QUERY, &mut token) } == 0 {
                return None;
            }
            let token = Handle(token);
            // Aligned for the structure; it is 16 bytes plus a SID of at most 68.
            let mut buffer = [0u64; 16];
            let mut len = 0;
            // SAFETY: `buffer` is writable for the size given.
            let ok = unsafe {
                GetTokenInformation(
                    token.0,
                    TokenIntegrityLevel,
                    buffer.as_mut_ptr().cast(),
                    u32::try_from(mem::size_of_val(&buffer)).ok()?,
                    &mut len,
                )
            };
            if ok == 0 {
                return None;
            }
            // SAFETY: the call succeeded, so the aligned buffer starts with this structure.
            let label = unsafe { &*buffer.as_ptr().cast::<TOKEN_MANDATORY_LABEL>() };
            let sid = label.Label.Sid;
            // SAFETY: `sid` points to the valid SID that the call wrote into `buffer`.
            let count = unsafe { GetSidSubAuthorityCount(sid) };
            // SAFETY: a valid SID has a count byte.
            let count = unsafe { *count };
            let last = u32::from(count).checked_sub(1)?;
            // SAFETY: `last` is a valid index into the SID's sub-authorities.
            let level = unsafe { GetSidSubAuthority(sid, last) };
            // SAFETY: the pointer returned for a valid index is readable.
            Some(unsafe { *level })
        }
    }

    pub fn system_folder() -> Option<String> {
        let mut buffer = [0u16; 512];
        // SAFETY: `buffer` is writable for the length given.
        let len = unsafe { GetSystemWindowsDirectoryW(buffer.as_mut_ptr(), 512) } as usize;
        String::from_utf16(buffer.get(..len)?)
            .ok()
            .filter(|p| !p.is_empty())
    }

    fn process_of(window: HWND) -> Option<u32> {
        if window.is_null() {
            return None;
        }
        let mut process_id = 0;
        // SAFETY: a stale window handle is allowed; the out pointer is valid.
        unsafe { GetWindowThreadProcessId(window, &mut process_id) };
        (process_id != 0).then_some(process_id)
    }

    /// Null (so `None`) while the lock screen or a consent prompt owns the desktop.
    pub fn foreground_process() -> Option<u32> {
        // SAFETY: no arguments.
        process_of(unsafe { GetForegroundWindow() })
    }

    /// The process whose client area (not title bar or border) is under the pointer.
    pub fn process_under_pointer() -> Option<u32> {
        let mut point = POINT { x: 0, y: 0 };
        // SAFETY: a valid out pointer.
        if unsafe { GetCursorPos(&mut point) } == 0 {
            return None;
        }
        // SAFETY: takes a plain value.
        let window = unsafe { WindowFromPoint(point) };
        let process_id = process_of(window)?;
        let mut area = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        // SAFETY: a valid out pointer; a stale window makes the call fail.
        if unsafe { GetClientRect(window, &mut area) } == 0 {
            return None;
        }
        // SAFETY: a valid in/out pointer; a stale window makes the call fail.
        if unsafe { ScreenToClient(window, &mut point) } == 0 {
            return None;
        }
        let inside = (area.left..area.right).contains(&point.x)
            && (area.top..area.bottom).contains(&point.y);
        inside.then_some(process_id)
    }

    pub fn modifier_held() -> bool {
        [VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN]
            .into_iter()
            .any(|key| {
                // SAFETY: takes a plain value. The top bit (sign) means "down now".
                unsafe { GetAsyncKeyState(i32::from(key)) < 0 }
            })
    }

    /// Ctrl, Alt and this letter are down now.
    pub fn chord_held(letter: u8) -> bool {
        [VK_CONTROL, VK_MENU, u16::from(letter)]
            .into_iter()
            .all(|key| {
                // SAFETY: takes a plain value. The top bit (sign) means "down now".
                unsafe { GetAsyncKeyState(i32::from(key)) < 0 }
            })
    }

    fn send(input: INPUT) -> bool {
        let size = mem::size_of::<INPUT>() as i32;
        // SAFETY: one initialised structure of the size given.
        unsafe { SendInput(1, &input, size) == 1 }
    }

    pub fn send_key(scan: u8, extended: bool, pressed: bool) -> bool {
        let mut flags = KEYEVENTF_SCANCODE;
        if extended {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        if !pressed {
            flags |= KEYEVENTF_KEYUP;
        }
        send(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: 0,
                    wScan: scan.into(),
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        })
    }

    fn send_mouse(dx: i32, dy: i32, flags: MOUSE_EVENT_FLAGS) -> bool {
        send(INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx,
                    dy,
                    mouseData: 0,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        })
    }

    pub fn send_button(button: MouseButton, pressed: bool) -> bool {
        let flags = match (button, pressed) {
            (MouseButton::Left, true) => MOUSEEVENTF_LEFTDOWN,
            (MouseButton::Left, false) => MOUSEEVENTF_LEFTUP,
            (MouseButton::Right, true) => MOUSEEVENTF_RIGHTDOWN,
            (MouseButton::Right, false) => MOUSEEVENTF_RIGHTUP,
            (MouseButton::Middle, true) => MOUSEEVENTF_MIDDLEDOWN,
            (MouseButton::Middle, false) => MOUSEEVENTF_MIDDLEUP,
        };
        send_mouse(0, 0, flags)
    }

    pub fn send_move(dx: i32, dy: i32) -> bool {
        send_mouse(dx, dy, MOUSEEVENTF_MOVE)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_elevated_and_shared_programs_are_never_targets() {
        let system = folder("C:\\Windows");
        let ok = |path, level| eligible(path, &system, level);
        assert!(ok("D:\\Games\\Game.exe", Some(0x2000)));
        assert!(ok("C:\\WindowsGames\\Game.exe", Some(0x2100)));
        for path in [
            "C:\\Windows\\explorer.exe",
            "c:\\WINDOWS\\System32\\cmd.exe",
            "C:\\Windows\\SystemApps\\Microsoft.LockApp_cw5n1h2txyewy\\LockApp.exe",
            "D:\\x\\ApplicationFrameHost.exe",
        ] {
            assert!(!ok(path, Some(0x2000)), "{path}");
        }
        assert!(!ok("D:\\Games\\Game.exe", Some(0x3000)), "elevated");
        assert!(!ok("D:\\Games\\Game.exe", None), "unknown level");
    }

    #[test]
    fn this_process_is_identified_by_path_start_and_level() {
        let me = sys::Process::open(std::process::id()).unwrap();
        let exe = std::env::current_exe().unwrap();
        assert_eq!(
            me.path().unwrap().to_lowercase(),
            exe.to_str().unwrap().to_lowercase()
        );
        assert!(me.started().unwrap() > 0);
        assert!((0x1000..=0x4000).contains(&me.integrity().unwrap()));
    }
}
