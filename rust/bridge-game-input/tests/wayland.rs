//! Injection in a real Wayland session (sway without a screen): a game that runs through XWayland
//! receives it, and nothing else ever does. Needs `sway`, `Xwayland`, `foot` and `swaylock`; without
//! them the test fails rather than passes unchecked.
#![cfg(target_os = "linux")]

use std::{
    fs,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

use bridge_controller_pass::{GameInput, MouseButton};
use bridge_game_input::{Backend, InjectError, Injector, Skip, open_backend, stop::StopKey};
use x11rb::{
    connection::Connection,
    protocol::{
        Event,
        xproto::{ConnectionExt as _, CreateWindowAux, EventMask, WindowClass},
        xtest::ConnectionExt as _,
    },
    wrapper::ConnectionExt as _,
};

/// Where the parts of the session run, each in its own process.
const ROLE: &str = "GAME_INPUT_WAYLAND_ROLE";

struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn wait<T>(what: &str, mut ready: impl FnMut() -> Option<T>) -> T {
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(value) = ready() {
            return value;
        }
        assert!(Instant::now() < until, "{what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// A folder for the sockets and files of one session, removed at the end.
struct Folder(PathBuf);

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Starts the compositor and, in it, this test again: only there are the variables of the session
/// set as a desktop sets them.
#[test]
fn only_the_xwayland_game_is_reached() {
    if std::env::var_os(ROLE).is_some() {
        return;
    }
    let folder = std::env::temp_dir().join(format!("bridge-wayland-{}", std::process::id()));
    fs::create_dir(&folder).unwrap();
    let folder = Folder(folder);
    let private = std::os::unix::fs::PermissionsExt::from_mode(0o700);
    fs::set_permissions(&folder.0, private).unwrap();
    let place = folder.0.to_str().unwrap();
    let exe = std::env::current_exe().unwrap();
    let exe = exe.to_str().unwrap();
    let config = folder.0.join("sway.conf");
    let run = |role: &str| format!("exec env {ROLE}={role} {exe} --exact {role} --nocapture");
    fs::write(
        &config,
        format!(
            "xwayland force\noutput HEADLESS-1 resolution 800x600\n{} > {place}/log 2>&1\n",
            run("in_the_session"),
        ),
    )
    .unwrap();
    let _sway = Running(
        Command::new("sway")
            .arg("--config")
            .arg(&config)
            .envs([
                ("XDG_RUNTIME_DIR", place),
                ("WLR_BACKENDS", "headless"),
                ("WLR_RENDERER", "pixman"),
                ("WLR_LIBINPUT_NO_DEVICES", "1"),
            ])
            .env_remove("DISPLAY")
            .env_remove("WAYLAND_DISPLAY")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("sway must be installed"),
    );
    let until = Instant::now() + Duration::from_secs(60);
    let log = loop {
        let log = fs::read_to_string(folder.0.join("log")).unwrap_or_default();
        if log.contains("test result:") || Instant::now() > until {
            break log;
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    println!("{log}");
    assert!(log.contains("test result: ok. 1 passed"));
    assert!(log.contains("ALL CHECKED"));
}

/// Not a test of its own: an X11 window that writes down what it receives.
#[test]
fn game_window() {
    if std::env::var(ROLE).as_deref() != Ok("game_window") {
        return;
    }
    let (conn, screen) = x11rb::connect(None).unwrap();
    let root = conn.setup().roots[screen].root;
    let window = conn.generate_id().unwrap();
    let wanted = EventMask::KEY_PRESS
        | EventMask::KEY_RELEASE
        | EventMask::BUTTON_PRESS
        | EventMask::BUTTON_RELEASE;
    // Without a picture the compositor would not show it.
    let look = CreateWindowAux::new()
        .event_mask(wanted)
        .background_pixel(conn.setup().roots[screen].white_pixel);
    let class = WindowClass::INPUT_OUTPUT;
    conn.create_window(0, window, root, 0, 0, 300, 300, 0, class, 0, &look)
        .unwrap();
    let name = x11rb::protocol::xproto::AtomEnum::WM_NAME;
    let text = x11rb::protocol::xproto::AtomEnum::STRING;
    conn.change_property8(
        x11rb::protocol::xproto::PropMode::REPLACE,
        window,
        name,
        text,
        b"game",
    )
    .unwrap();
    conn.map_window(window).unwrap().check().unwrap();
    let mut got = String::new();
    let file = Path::new(&std::env::var("XDG_RUNTIME_DIR").unwrap()).join("game");
    loop {
        match conn.wait_for_event().unwrap() {
            Event::KeyPress(e) => got += &format!("+{} ", e.detail),
            Event::KeyRelease(e) => got += &format!("-{} ", e.detail),
            Event::ButtonPress(e) => got += &format!("+b{} ", e.detail),
            Event::ButtonRelease(e) => got += &format!("-b{} ", e.detail),
            _ => continue,
        }
        fs::write(&file, &got).unwrap();
    }
}

fn sway(command: &str) {
    let done = Command::new("swaymsg").arg(command).output().unwrap();
    assert!(done.status.success(), "{command}: {done:?}");
}

/// Not a test of its own: the checks, run inside the session.
#[test]
fn in_the_session() {
    if std::env::var(ROLE).as_deref() != Ok("in_the_session") {
        return;
    }
    let folder = PathBuf::from(std::env::var("XDG_RUNTIME_DIR").unwrap());
    let read = |name: &str| fs::read_to_string(folder.join(name)).unwrap_or_default();
    let key = |pressed| GameInput::Key {
        code: "KeyW".into(),
        pressed,
    };
    let click = |pressed| GameInput::MouseButton {
        button: MouseButton::Left,
        pressed,
    };

    let mut input = Injector::new(open_backend().expect("XWayland is there"));
    assert_eq!(input.backend_mut().foreground(), Ok(None), "no window yet");
    let game = Running(
        Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "game_window", "--nocapture"])
            .env(ROLE, "game_window")
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let target = wait("the game is in front", || {
        input.backend_mut().foreground().unwrap()
    });
    assert_eq!(target.process_id, i64::from(game.0.id()));
    let _stop = StopKey::watch(|| ()).expect("the stop key can be read");

    // The only window fills the screen, and the pointer starts in the middle of it.
    sway("seat seat0 cursor set 400 300");
    wait("the pointer is over the game", || {
        input
            .backend_mut()
            .pointer_on(target.process_id)
            .unwrap()
            .then_some(())
    });
    for one in [key(true), key(false), click(true), click(false)] {
        assert_eq!(input.inject(&target, &one), Ok(None));
    }
    wait("the game has it", || {
        (read("game") == "+25 -25 +b1 -b1 ").then_some(())
    });

    // A Wayland window beside it, with the keyboard.
    let typed = folder.join("typed");
    let _native = Running(
        Command::new("foot")
            .args(["sh", "-c", &format!("cat > {}", typed.display())])
            .stderr(Stdio::null())
            .spawn()
            .expect("foot must be installed"),
    );
    wait("the Wayland window took the keyboard", || {
        input
            .backend_mut()
            .foreground()
            .unwrap()
            .is_none()
            .then_some(())
    });
    wait("the terminal runs", || typed.exists().then_some(()));
    for one in [key(true), GameInput::MouseMove { dx: 5, dy: 5 }] {
        assert_eq!(input.inject(&target, &one), Err(InjectError::TargetLost));
    }
    // Even an event that bypasses the check stays among the X11 windows.
    let (person, screen) = x11rb::connect(None).unwrap();
    let root = person.setup().roots[screen].root;
    for (kind, code) in [(2, 25), (3, 25), (2, 36), (3, 36)] {
        person
            .xtest_fake_input(kind, code, 0, root, 0, 0, 0)
            .unwrap();
    }
    person.sync().unwrap();
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(read("typed"), "");

    // The keyboard is back in the game, but the pointer is over the Wayland window.
    sway("[title=game] focus");
    wait("the game is back", || {
        (input.backend_mut().foreground().unwrap().as_ref() == Some(&target)).then_some(())
    });
    sway("seat seat0 cursor set 700 300");
    wait("the pointer left the game", || {
        (!input.backend_mut().pointer_on(target.process_id).unwrap()).then_some(())
    });
    let skipped = Ok(Some(Skip::PointerOutside));
    assert_eq!(input.inject(&target, &click(true)), skipped);

    // What it holds is let go when the screen is locked, and nothing new is pressed.
    let before = read("game");
    assert_eq!(input.inject(&target, &key(true)), Ok(None));
    wait("the key is down", || (read("game") != before).then_some(()));
    let _lock = Running(
        Command::new("swaylock")
            .args(["--color", "000000"])
            .stderr(Stdio::null())
            .spawn()
            .expect("swaylock must be installed"),
    );
    wait("the screen is locked", || {
        input
            .backend_mut()
            .foreground()
            .unwrap()
            .is_none()
            .then_some(())
    });
    assert_eq!(input.release_all(), Ok(()));
    assert!(!input.is_holding());
    assert_eq!(
        input.inject(&target, &key(true)),
        Err(InjectError::TargetLost)
    );
    println!("ALL CHECKED");
}
