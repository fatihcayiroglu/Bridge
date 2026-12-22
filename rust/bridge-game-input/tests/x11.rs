//! Real injection on a private X server (Xvfb): what the game's window actually receives, and what
//! other windows do not. Needs `Xvfb`; without it the tests fail rather than pass unchecked.
#![cfg(target_os = "linux")]

use std::{
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{Receiver, RecvTimeoutError, channel},
    time::Duration,
};

use bridge_controller_pass::{GameInput, GameTarget, MouseButton};
use bridge_game_input::{Backend, InjectError, Injector, Skip, stop::StopKey, x11::X11};
use x11rb::{
    connection::Connection,
    protocol::{
        Event,
        xproto::{
            ConfigureWindowAux, ConnectionExt as _, CreateWindowAux, EventMask, GrabMode,
            GrabStatus, InputFocus, KEY_PRESS_EVENT, KEY_RELEASE_EVENT, StackMode, WindowClass,
        },
        xtest::ConnectionExt as _,
    },
    rust_connection::RustConnection,
};

struct Server {
    process: Child,
    display: String,
}

impl Server {
    fn start() -> Self {
        let mut process = Command::new("Xvfb")
            .args([
                "-displayfd",
                "1",
                "-screen",
                "0",
                "800x600x24",
                "-nolisten",
                "tcp",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("Xvfb must be installed");
        let mut number = String::new();
        BufReader::new(process.stdout.take().unwrap())
            .read_line(&mut number)
            .unwrap();
        Self {
            process,
            display: format!(":{}", number.trim()),
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

/// A program with one window, in its own process, reporting the input it receives.
struct App {
    process: Child,
    input: ChildStdin,
    lines: Receiver<String>,
}

impl App {
    fn start(server: &Server, x: i16, y: i16) -> Self {
        let mut process = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "window_process", "--nocapture"])
            .env("GAME_INPUT_WINDOW", format!("{x},{y}"))
            .env("DISPLAY", &server.display)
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
        let got = self.lines.recv_timeout(Duration::from_millis(150));
        assert_eq!(got, Err(RecvTimeoutError::Timeout));
    }

    fn command(&mut self, command: &str) {
        writeln!(self.input, "{command}").unwrap();
        assert_eq!(self.next(), command);
    }
}

impl Drop for App {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

/// Not a test of its own: the body of [`App`]'s process.
#[test]
fn window_process() {
    let Ok(place) = std::env::var("GAME_INPUT_WINDOW") else {
        return;
    };
    let (x, y) = place.split_once(',').unwrap();
    let (conn, screen) = x11rb::connect(None).unwrap();
    let conn = std::sync::Arc::new(conn);
    let root = conn.setup().roots[screen].root;
    let window = conn.generate_id().unwrap();
    let wanted = EventMask::KEY_PRESS
        | EventMask::KEY_RELEASE
        | EventMask::BUTTON_PRESS
        | EventMask::BUTTON_RELEASE;
    let look = CreateWindowAux::new()
        .event_mask(wanted)
        .override_redirect(1);
    let (x, y) = (x.parse().unwrap(), y.parse().unwrap());
    let class = WindowClass::INPUT_OUTPUT;
    conn.create_window(0, window, root, x, y, 200, 200, 0, class, 0, &look)
        .unwrap();
    conn.map_window(window).unwrap().check().unwrap();
    println!("@ ready");
    let commands = conn.clone();
    std::thread::spawn(move || {
        for line in std::io::stdin().lines().map_while(Result::ok) {
            let raise = ConfigureWindowAux::new().stack_mode(StackMode::ABOVE);
            match line.as_str() {
                "focus" => commands
                    .set_input_focus(InputFocus::PARENT, window, x11rb::CURRENT_TIME)
                    .unwrap(),
                "raise" => commands.configure_window(window, &raise).unwrap(),
                "cover" => commands
                    .configure_window(window, &raise.x(0).y(0).width(800).height(600))
                    .unwrap(),
                "grab" => {
                    let grab = commands
                        .grab_keyboard(
                            false,
                            window,
                            x11rb::CURRENT_TIME,
                            GrabMode::ASYNC,
                            GrabMode::ASYNC,
                        )
                        .unwrap()
                        .reply()
                        .unwrap();
                    assert_eq!(grab.status, GrabStatus::SUCCESS);
                    println!("@ {line}");
                    continue;
                }
                "hide" => commands.unmap_window(window).unwrap(),
                other => panic!("{other}"),
            }
            .check()
            .unwrap();
            println!("@ {line}");
        }
        std::process::exit(0);
    });
    loop {
        match conn.wait_for_event().unwrap() {
            Event::KeyPress(e) => println!("@ +key {}", e.detail),
            Event::KeyRelease(e) => println!("@ -key {}", e.detail),
            Event::ButtonPress(e) => println!("@ +button {}", e.detail),
            Event::ButtonRelease(e) => println!("@ -button {}", e.detail),
            _ => {}
        }
    }
}

struct Desk {
    // Dropped in this order: injector, windows, server.
    injector: Injector<X11>,
    /// The person at the host.
    person: RustConnection,
    root: u32,
    game: App,
    other: App,
    target: GameTarget,
    _server: Server,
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

impl Desk {
    /// The game at the left with the focus, another program at the right.
    fn new() -> Self {
        let server = Server::start();
        let mut game = App::start(&server, 0, 0);
        let other = App::start(&server, 400, 0);
        let (person, screen) = x11rb::connect(Some(&server.display)).unwrap();
        let root = person.setup().roots[screen].root;
        let mut injector = Injector::new(X11::connect(Some(&server.display)).unwrap());
        game.command("focus");
        let target = injector.backend_mut().foreground().unwrap().unwrap();
        let mut desk = Self {
            injector,
            person,
            root,
            game,
            other,
            target,
            _server: server,
        };
        desk.point(100, 100);
        desk
    }

    fn point(&mut self, x: i16, y: i16) {
        self.person
            .warp_pointer(x11rb::NONE, self.root, 0, 0, 0, 0, x, y)
            .unwrap()
            .check()
            .unwrap();
    }

    fn person_key(&self, code: u8, pressed: bool) {
        let kind = if pressed {
            KEY_PRESS_EVENT
        } else {
            KEY_RELEASE_EVENT
        };
        self.person
            .xtest_fake_input(kind, code, 0, self.root, 0, 0, 0)
            .unwrap()
            .check()
            .unwrap();
    }

    fn inject(&mut self, input: &GameInput) -> Result<Option<Skip>, InjectError> {
        self.injector.inject(&self.target, input)
    }
}

#[test]
fn the_target_is_the_real_process_behind_the_window() {
    let desk = Desk::new();
    assert_eq!(desk.target.process_id, i64::from(desk.game.process.id()));
    let exe = std::env::current_exe().unwrap();
    assert_eq!(desk.target.executable_path, exe.to_str().unwrap());
    assert!(desk.target.process_started.parse::<u64>().unwrap() > 0);
}

#[test]
fn keys_buttons_and_movement_reach_the_game_only() {
    let mut desk = Desk::new();
    // X11 key codes: W 25, Up 111, Space 65.
    for (code, number) in [("KeyW", 25), ("ArrowUp", 111), ("Space", 65)] {
        assert_eq!(desk.inject(&key(code, true)), Ok(None));
        assert_eq!(desk.inject(&key(code, false)), Ok(None));
        assert_eq!(desk.game.next(), format!("+key {number}"));
        assert_eq!(desk.game.next(), format!("-key {number}"));
    }
    for (button, number) in [
        (MouseButton::Left, 1),
        (MouseButton::Middle, 2),
        (MouseButton::Right, 3),
    ] {
        desk.inject(&click(button, true)).unwrap();
        desk.inject(&click(button, false)).unwrap();
        assert_eq!(desk.game.next(), format!("+button {number}"));
        assert_eq!(desk.game.next(), format!("-button {number}"));
    }
    desk.inject(&GameInput::MouseMove { dx: -30, dy: 25 })
        .unwrap();
    let at = desk.person.query_pointer(desk.root).unwrap();
    let at = at.reply().unwrap();
    assert_eq!((at.root_x, at.root_y), (70, 125));
    desk.game.quiet();
    desk.other.quiet();
}

#[test]
fn a_click_cannot_land_on_another_window_or_the_desktop() {
    let mut desk = Desk::new();
    for (x, y) in [(500, 100), (300, 300)] {
        desk.point(x, y);
        let press = desk.inject(&click(MouseButton::Left, true));
        assert_eq!(press, Ok(Some(Skip::PointerOutside)));
    }
    desk.other.quiet();
    desk.game.quiet();
}

#[test]
fn switching_windows_stops_input_and_releases_what_is_held() {
    let mut desk = Desk::new();
    desk.inject(&key("KeyW", true)).unwrap();
    assert_eq!(desk.game.next(), "+key 25");
    desk.other.command("focus");
    assert_eq!(
        desk.inject(&key("KeyA", true)),
        Err(InjectError::TargetLost)
    );
    desk.injector.release_all().unwrap();
    let keys = desk.person.query_keymap().unwrap().reply().unwrap().keys;
    assert_eq!(keys, [0; 32], "nothing is held on the server");
}

#[test]
fn a_window_over_the_game_such_as_a_screen_locker_blocks_input() {
    let mut desk = Desk::new();
    // The focus stays with the game, as with a locker that grabs the keyboard.
    desk.other.command("cover");
    assert_eq!(
        desk.inject(&key("KeyA", true)),
        Err(InjectError::TargetLost)
    );
    let press = desk.inject(&click(MouseButton::Left, true));
    assert_eq!(press, Ok(Some(Skip::PointerOutside)));
    desk.other.command("hide");
    assert_eq!(desk.inject(&key("KeyA", true)), Ok(None));
    assert_eq!(desk.game.next(), "+key 38");
}

#[test]
fn the_hosts_modifiers_block_presses_and_shift_does_not() {
    let mut desk = Desk::new();
    // Left Ctrl, left Alt, left Super.
    for modifier in [37, 64, 133] {
        desk.person_key(modifier, true);
        assert_eq!(desk.game.next(), format!("+key {modifier}"));
        let press = desk.inject(&key("KeyR", true));
        assert_eq!(press, Ok(Some(Skip::HostModifier)), "{modifier}");
        desk.person_key(modifier, false);
        assert_eq!(desk.game.next(), format!("-key {modifier}"));
    }
    desk.inject(&key("ShiftLeft", true)).unwrap();
    assert_eq!(desk.inject(&key("KeyR", true)), Ok(None));
}

#[test]
fn no_window_a_dead_game_and_our_own_window_are_not_targets() {
    let mut desk = Desk::new();
    desk.game.process.kill().unwrap();
    desk.game.process.wait().unwrap();
    assert_eq!(
        desk.inject(&key("KeyA", true)),
        Err(InjectError::TargetLost)
    );
    // Bridge's own window, where a controller could otherwise approve itself.
    let window = desk.person.generate_id().unwrap();
    let look = CreateWindowAux::new();
    let class = WindowClass::INPUT_OUTPUT;
    desk.person
        .create_window(0, window, desk.root, 0, 0, 200, 200, 0, class, 0, &look)
        .unwrap();
    desk.person.map_window(window).unwrap().check().unwrap();
    desk.person
        .set_input_focus(InputFocus::PARENT, window, x11rb::CURRENT_TIME)
        .unwrap()
        .check()
        .unwrap();
    assert_eq!(desk.injector.backend_mut().foreground(), Ok(None));
}

#[test]
fn dropping_the_injector_releases_held_keys() {
    let mut desk = Desk::new();
    desk.inject(&key("KeyW", true)).unwrap();
    assert_eq!(desk.game.next(), "+key 25");
    let fresh = Injector::new(X11::connect(Some(&desk._server.display)).unwrap());
    drop(std::mem::replace(&mut desk.injector, fresh));
    assert_eq!(desk.game.next(), "-key 25");
}

/// The host's emergency stop works while the game has the keyboard to itself, and remote input,
/// which can type an S but no Ctrl or Alt, cannot set it off.
#[test]
fn the_stop_key_works_inside_a_game_that_grabbed_the_keyboard() {
    let mut desk = Desk::new();
    let (tx, stopped) = channel();
    let display = desk._server.display.clone();
    let _key = StopKey::watch_display(&display, move || tx.send(()).unwrap()).unwrap();
    desk.game.command("grab");
    let quiet = |wait| stopped.recv_timeout(Duration::from_millis(wait));

    desk.inject(&key("KeyS", true)).unwrap();
    assert_eq!(quiet(150), Err(RecvTimeoutError::Timeout));
    desk.inject(&key("KeyS", false)).unwrap();
    // Left Ctrl 37, left Alt 64, S 39.
    desk.person_key(37, true);
    desk.person_key(39, true);
    assert_eq!(quiet(150), Err(RecvTimeoutError::Timeout));
    desk.person_key(39, false);
    desk.person_key(64, true);
    assert_eq!(quiet(150), Err(RecvTimeoutError::Timeout));
    desk.person_key(39, true);
    assert_eq!(quiet(1_000), Ok(()));
}
