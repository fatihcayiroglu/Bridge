//! Real injection on a Windows desktop: what the game's window actually receives, and what is
//! refused. Takes the keyboard focus, so it runs only when named (see Cargo.toml).
#![cfg(windows)]
#![allow(unsafe_code)]

use std::{
    io::{BufRead, BufReader, Write},
    mem,
    process::{Child, ChildStdin, Command, Stdio},
    ptr,
    sync::mpsc::{Receiver, RecvTimeoutError, channel},
    time::Duration,
};

use bridge_controller_pass::{GameInput, GameTarget, MouseButton};
use bridge_game_input::{Backend, InjectError, Injector, Skip, stop::StopKey, windows::Windows};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM},
    Security::{
        SID, SID_AND_ATTRIBUTES, SID_IDENTIFIER_AUTHORITY, SetTokenInformation,
        TOKEN_ADJUST_DEFAULT, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TokenIntegrityLevel,
    },
    System::{
        LibraryLoader::GetModuleHandleW,
        Threading::{GetCurrentProcess, OpenProcessToken},
    },
    UI::{
        Input::KeyboardAndMouse::{
            GetAsyncKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP,
            SendInput, VK_CONTROL, VK_MENU,
        },
        WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DispatchMessageW, GetCursorPos, GetForegroundWindow,
            GetMessageW, MSG, PostMessageW, RegisterClassW, SetCursorPos, SetForegroundWindow,
            WM_APP, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN,
            WM_MBUTTONUP, WM_RBUTTONDOWN, WM_RBUTTONUP, WNDCLASSW, WS_EX_TOPMOST, WS_POPUP,
            WS_VISIBLE,
        },
    },
};

/// A program with one window, in its own process, reporting the input it receives.
struct App {
    process: Child,
    input: ChildStdin,
    lines: Receiver<String>,
}

impl App {
    fn start(x: i32, elevated: bool) -> Self {
        let mut process = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "window_process", "--nocapture"])
            .env("GAME_INPUT_WINDOW", x.to_string())
            .env("GAME_INPUT_ELEVATED", if elevated { "1" } else { "0" })
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let (tx, lines) = channel();
        let out = BufReader::new(process.stdout.take().unwrap());
        std::thread::spawn(move || {
            for line in out.lines().map_while(Result::ok) {
                if let Some(event) = line.strip_prefix("@ ") {
                    let _ = tx.send(event.to_owned());
                }
            }
        });
        let app = Self {
            input: process.stdin.take().unwrap(),
            process,
            lines,
        };
        assert_eq!(app.next(), "ready");
        app
    }

    fn next(&self) -> String {
        self.lines
            .recv_timeout(Duration::from_secs(10))
            .expect("an event")
    }

    fn quiet(&self) {
        let got = self.lines.recv_timeout(Duration::from_millis(200));
        assert_eq!(got, Err(RecvTimeoutError::Timeout));
    }

    fn focus(&mut self) {
        writeln!(self.input, "focus").unwrap();
        assert_eq!(self.next(), "focus true");
    }
}

impl Drop for App {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

fn person_key(vk: u16, pressed: bool) {
    let input = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if pressed { 0 } else { KEYEVENTF_KEYUP },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let size = mem::size_of::<INPUT>() as i32;
    // SAFETY: one initialised structure of the size given.
    let sent = unsafe { SendInput(1, &input, size) };
    assert_eq!(sent, 1);
}

fn is_down(vk: u16) -> bool {
    // SAFETY: takes a plain value.
    unsafe { GetAsyncKeyState(vk.into()) < 0 }
}

/// CI runners are administrators, so every process starts elevated; a game normally is not.
fn lower_to_medium() {
    let mut token = ptr::null_mut();
    // SAFETY: a pseudo handle that needs no closing.
    let me = unsafe { GetCurrentProcess() };
    // SAFETY: a valid out pointer.
    let ok = unsafe { OpenProcessToken(me, TOKEN_ADJUST_DEFAULT | TOKEN_QUERY, &mut token) };
    assert_ne!(ok, 0);
    let mut medium = SID {
        Revision: 1,
        SubAuthorityCount: 1,
        IdentifierAuthority: SID_IDENTIFIER_AUTHORITY {
            Value: [0, 0, 0, 0, 0, 16],
        },
        SubAuthority: [0x2000],
    };
    let label = TOKEN_MANDATORY_LABEL {
        Label: SID_AND_ATTRIBUTES {
            Sid: (&raw mut medium).cast(),
            Attributes: 0x20, // SE_GROUP_INTEGRITY
        },
    };
    let size = mem::size_of_val(&label) as u32;
    // SAFETY: `label` and the SID it points to outlive the call.
    let ok =
        unsafe { SetTokenInformation(token, TokenIntegrityLevel, (&raw const label).cast(), size) };
    assert_ne!(ok, 0);
}

unsafe extern "system" fn on_message(w: HWND, message: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    // Scan code and the extended bit.
    let scan = (lp >> 16) & 0x1FF;
    match message {
        WM_KEYDOWN => println!("@ +key {scan:03x}"),
        WM_KEYUP => println!("@ -key {scan:03x}"),
        WM_LBUTTONDOWN => println!("@ +left"),
        WM_LBUTTONUP => println!("@ -left"),
        WM_RBUTTONDOWN => println!("@ +right"),
        WM_RBUTTONUP => println!("@ -right"),
        WM_MBUTTONDOWN => println!("@ +middle"),
        WM_MBUTTONUP => println!("@ -middle"),
        WM_APP => {
            // SAFETY: our own window.
            if unsafe { SetForegroundWindow(w) } == 0 {
                // Windows lets a program take the focus after it received an Alt key.
                person_key(VK_MENU, true);
                // SAFETY: our own window.
                unsafe { SetForegroundWindow(w) };
                person_key(VK_MENU, false);
            }
            std::thread::sleep(Duration::from_millis(100));
            // SAFETY: no arguments.
            println!("@ focus {}", unsafe { GetForegroundWindow() } == w);
        }
        // SAFETY: forwards the arguments it was called with.
        _ => return unsafe { DefWindowProcW(w, message, wp, lp) },
    }
    0
}

/// Not a test of its own: the body of [`App`]'s process.
#[test]
fn window_process() {
    let Ok(x) = std::env::var("GAME_INPUT_WINDOW") else {
        return;
    };
    if std::env::var("GAME_INPUT_ELEVATED").as_deref() == Ok("0") {
        lower_to_medium();
    }
    let name: Vec<u16> = "GameInputTest\0".encode_utf16().collect();
    // SAFETY: null means this executable.
    let module = unsafe { GetModuleHandleW(ptr::null()) };
    // SAFETY: every field of this structure may be zero.
    let mut class: WNDCLASSW = unsafe { mem::zeroed() };
    class.lpfnWndProc = Some(on_message);
    class.hInstance = module;
    class.lpszClassName = name.as_ptr();
    // SAFETY: `class` and the name it points to are valid.
    assert_ne!(unsafe { RegisterClassW(&class) }, 0);
    let (ex, style) = (WS_EX_TOPMOST, WS_POPUP | WS_VISIBLE);
    let (n, x, none) = (name.as_ptr(), x.parse().unwrap(), ptr::null_mut());
    // SAFETY: a registered class and valid strings; the other pointers may be null.
    let window = unsafe {
        CreateWindowExW(
            ex,
            n,
            n,
            style,
            x,
            0,
            200,
            200,
            none,
            none,
            module,
            ptr::null(),
        )
    };
    assert!(!window.is_null());
    println!("@ ready");
    let address = window as usize;
    std::thread::spawn(move || {
        for _ in std::io::stdin().lines().map_while(Result::ok) {
            // SAFETY: the window lives as long as this process.
            unsafe { PostMessageW(address as HWND, WM_APP, 0, 0) };
        }
        std::process::exit(0);
    });
    // SAFETY: every field of this structure may be zero.
    let mut message: MSG = unsafe { mem::zeroed() };
    // SAFETY: a valid out pointer.
    while unsafe { GetMessageW(&mut message, ptr::null_mut(), 0, 0) } > 0 {
        // SAFETY: a message from GetMessageW.
        unsafe { DispatchMessageW(&message) };
    }
}

fn key(code: &str, pressed: bool) -> GameInput {
    GameInput::Key {
        code: code.into(),
        pressed,
    }
}

fn click(button: MouseButton, pressed: bool) -> GameInput {
    GameInput::MouseButton { button, pressed }
}

fn point(x: i32, y: i32) {
    // SAFETY: takes plain values.
    assert_ne!(unsafe { SetCursorPos(x, y) }, 0);
}

fn front(injector: &mut Injector<Windows>) -> Option<GameTarget> {
    injector.backend_mut().foreground().unwrap()
}

/// One test, because there is one desktop.
#[test]
fn input_reaches_the_approved_window_only() {
    if std::env::var("GAME_INPUT_WINDOW").is_ok() {
        return;
    }
    let mut injector = Injector::new(Windows::open().unwrap());
    let mut game = App::start(0, false);
    let mut other = App::start(400, false);
    game.focus();
    point(100, 100);
    let target = front(&mut injector).expect("the game is an eligible target");
    assert_eq!(target.process_id, i64::from(game.process.id()));

    // Scan codes arrive as sent, arrows with the extended bit (0x100).
    for (code, scan) in [("KeyW", "011"), ("ArrowUp", "148"), ("Space", "039")] {
        assert_eq!(injector.inject(&target, &key(code, true)), Ok(None));
        assert_eq!(injector.inject(&target, &key(code, false)), Ok(None));
        assert_eq!(game.next(), format!("+key {scan}"));
        assert_eq!(game.next(), format!("-key {scan}"));
    }
    for (button, name) in [
        (MouseButton::Left, "left"),
        (MouseButton::Middle, "middle"),
        (MouseButton::Right, "right"),
    ] {
        injector.inject(&target, &click(button, true)).unwrap();
        injector.inject(&target, &click(button, false)).unwrap();
        assert_eq!(game.next(), format!("+{name}"));
        assert_eq!(game.next(), format!("-{name}"));
    }
    injector
        .inject(&target, &GameInput::MouseMove { dx: 10, dy: 0 })
        .unwrap();
    std::thread::sleep(Duration::from_millis(100));
    let mut at = POINT { x: 0, y: 0 };
    // SAFETY: a valid out pointer.
    assert_ne!(unsafe { GetCursorPos(&mut at) }, 0);
    // Windows applies the host's pointer speed.
    assert!(at.x > 100 && at.y == 100, "{} {}", at.x, at.y);

    // A click over another window, or over the desktop, is dropped.
    for x in [500, 300] {
        point(x, 100);
        let press = injector.inject(&target, &click(MouseButton::Left, true));
        assert_eq!(press, Ok(Some(Skip::PointerOutside)), "{x}");
    }

    // The host's Ctrl does not combine with a remote key.
    // It is sent by key name, so it arrives without a scan code.
    person_key(VK_CONTROL, true);
    assert_eq!(game.next(), "+key 000");
    let press = injector.inject(&target, &key("KeyR", true));
    assert_eq!(press, Ok(Some(Skip::HostModifier)));
    person_key(VK_CONTROL, false);
    assert_eq!(game.next(), "-key 000");
    game.quiet();
    other.quiet();

    // Switching away: nothing new goes in, and the held key is released.
    injector.inject(&target, &key("KeyW", true)).unwrap();
    assert_eq!(game.next(), "+key 011");
    assert!(is_down(0x57));
    other.focus();
    assert_eq!(
        injector.inject(&target, &key("KeyA", true)),
        Err(InjectError::TargetLost)
    );
    injector.release_all().unwrap();
    std::thread::sleep(Duration::from_millis(50));
    assert!(!is_down(0x57));

    // The stop key works in any program, and only as the whole chord.
    let (tx, stopped) = channel();
    let _key = StopKey::watch(move || tx.send(()).unwrap()).unwrap();
    let stop = |wait| stopped.recv_timeout(Duration::from_millis(wait));
    person_key(VK_CONTROL, true);
    person_key(0x53, true);
    assert_eq!(stop(150), Err(RecvTimeoutError::Timeout));
    person_key(VK_MENU, true);
    assert_eq!(stop(1_000), Ok(()));
    for vk in [VK_MENU, 0x53, VK_CONTROL] {
        person_key(vk, false);
    }

    // An elevated window is never a target.
    let mut elevated = App::start(200, true);
    elevated.focus();
    assert_eq!(front(&mut injector), None);

    // Dropping the injector releases as well.
    game.focus();
    injector.inject(&target, &key("KeyD", true)).unwrap();
    assert_eq!(game.next(), "+key 020");
    drop(injector);
    assert_eq!(game.next(), "-key 020");
}
