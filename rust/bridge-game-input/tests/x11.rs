//! Real injection on a private X server (Xvfb): what the game's window actually receives, and what
//! other windows do not. Needs `Xvfb`; without it the tests fail rather than pass unchecked.
#![cfg(target_os = "linux")]

use std::{
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{Receiver, RecvTimeoutError, channel},
    time::Duration,
};

use bridge_controller_pass::{
    GameInput, GameTarget, MouseButton,
    e2e::{SessionBinding, ViewerInput},
};
use bridge_game_input::{Backend, GameHost, InjectError, Injector, Skip, stop::StopKey, x11::X11};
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

const ROLE: &str = "GAME_INPUT_ROLE";

/// A program in its own process that reports lines: a window with the input it receives, or one
/// end of a Controller Pass session.
struct App {
    process: Child,
    input: ChildStdin,
    lines: Receiver<String>,
}

impl App {
    fn start(server: &Server, x: i16, y: i16) -> Self {
        Self::process(server, "window_process", &format!("{x},{y}"))
    }

    /// Another test of this file, as a process of its own. `ROLE` tells it that it is one.
    fn process(server: &Server, body: &str, role: &str) -> Self {
        let mut process = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", body, "--nocapture"])
            .env(ROLE, role)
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

    /// The key is let go for good. While a key is down the X server repeats it, as pairs of a
    /// release and a press 40 ms apart, so a release alone proves nothing.
    fn released(&self, code: u8) {
        let mut last = self.next();
        while let Ok(event) = self.lines.recv_timeout(Duration::from_millis(250)) {
            last = event;
        }
        assert_eq!(last, format!("-key {code}"));
    }

    fn command(&mut self, command: &str) {
        assert_eq!(self.ask(command), command);
    }

    fn ask(&mut self, command: &str) -> String {
        writeln!(self.input, "{command}").unwrap();
        self.next()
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
    let Ok(place) = std::env::var(ROLE) else {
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

const TTL_MS: u64 = 60_000;
const EXPIRES: u64 = 1_800_000_000_000;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Vec<u8> {
    let byte = |at| u8::from_str_radix(&text[at..at + 2], 16).unwrap();
    (0..text.len()).step_by(2).map(byte).collect()
}

/// Not a test of its own: the host's end of a session, with the game and the network outside.
#[test]
fn host_process() {
    if std::env::var(ROLE).is_err() {
        return;
    }
    let mut host = GameHost::new("voice_1", "alice", X11::connect(None).unwrap()).unwrap();
    let mut grant_id = String::new();
    let (tx, commands) = channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lines().map_while(Result::ok) {
            tx.send(line).unwrap();
        }
    });
    println!("@ ready");
    loop {
        let line = match commands.recv_timeout(Duration::from_millis(50)) {
            Ok(line) => line,
            Err(RecvTimeoutError::Timeout) => {
                host.tick(true).unwrap();
                continue;
            }
            // The connection to the server is gone.
            Err(RecvTimeoutError::Disconnected) => return,
        };
        let (command, value) = line.split_once(' ').unwrap_or((&line, ""));
        let answer = match command {
            "asked" => host
                .session_mut()
                .requested("req_1", "bob", "sock_b", "sock_a", value)
                .map(|_| "ok".to_owned())
                .map_err(|e| e.to_string()),
            "approve" => {
                let game = host.foreground().unwrap().unwrap();
                host.session_mut()
                    .approve("alice", "req_1", &game, TTL_MS as f64)
                    .map(|(grant, key)| {
                        grant_id = grant.id;
                        format!("{grant_id} {key}")
                    })
                    .map_err(|e| e.to_string())
            }
            "key" => host
                .session_mut()
                .viewer_key(&grant_id, value, 0, EXPIRES)
                .map_err(|e| e.to_string()),
            "confirm" => {
                host.session_mut().confirm_code("alice").unwrap();
                host.tick(true).unwrap();
                Ok("confirm".into())
            }
            "frame" => host
                .receive(&unhex(value), true)
                .map(|o| format!("{o:?}"))
                .map_err(|e| e.to_string()),
            "pause" => host
                .session_mut()
                .pause("alice")
                .map(|()| "pause".into())
                .map_err(|e| e.to_string()),
            "resume" => host
                .resume("alice")
                .and_then(|()| host.tick(true))
                .map(|()| "resume".into())
                .map_err(|e| e.to_string()),
            "stop" => host
                .session_mut()
                .emergency_stop()
                .map(|()| "stop".into())
                .map_err(|e| e.to_string()),
            "status" => Ok(format!("{:?}", host.session().status())),
            other => panic!("{other}"),
        };
        println!("@ {}", answer.unwrap_or_else(|e| format!("error: {e}")));
    }
}

/// Not a test of its own: the controller's end. It has no display and never sees the host.
#[test]
fn viewer_process() {
    if std::env::var(ROLE).is_err() {
        return;
    }
    let started = std::time::Instant::now();
    let mut viewer = ViewerInput::new();
    println!("@ ready");
    for line in std::io::stdin().lines().map_while(Result::ok) {
        let words: Vec<&str> = line.split(' ').collect();
        let answer = match words[..] {
            ["commit"] => viewer.commitment(),
            ["granted", grant_id, host_key] => {
                let binding = SessionBinding {
                    channel_id: "voice_1".into(),
                    host_user_id: "alice".into(),
                    host_socket_id: "sock_a".into(),
                    viewer_user_id: "bob".into(),
                    viewer_socket_id: "sock_b".into(),
                    request_id: "req_1".into(),
                    grant_id: grant_id.into(),
                    expires_at_ms: EXPIRES,
                };
                let reveal = viewer.granted(&binding, host_key, TTL_MS, 0).unwrap();
                format!("{} {}", reveal.viewer_key, reveal.code)
            }
            ["confirm"] => {
                viewer.confirm_code().unwrap();
                "confirm".into()
            }
            ["press" | "release", code] => {
                let now = u64::try_from(started.elapsed().as_millis()).unwrap();
                match viewer.seal(&key(code, words[0] == "press"), now) {
                    Ok(frame) => hex(&frame),
                    Err(e) => format!("error: {e}"),
                }
            }
            _ => panic!("{line}"),
        };
        println!("@ {answer}");
    }
}

/// The game, the host and the controller as three processes. The test is everything in between: the
/// server and the network, and it may do with the messages what it likes.
struct Session {
    host: App,
    viewer: App,
    game: App,
    _server: Server,
}

impl Session {
    /// Up to the two codes, which the two people have not compared yet.
    fn exchanged() -> (Self, String, String) {
        let server = Server::start();
        let mut game = App::start(&server, 0, 0);
        game.command("focus");
        let mut host = App::process(&server, "host_process", "host");
        let mut viewer = App::process(&server, "viewer_process", "viewer");
        assert_eq!(host.ask(&format!("asked {}", viewer.ask("commit"))), "ok");
        let granted = viewer.ask(&format!("granted {}", host.ask("approve")));
        let (key, viewer_code) = granted.split_once(' ').unwrap();
        let host_code = host.ask(&format!("key {key}"));
        let session = Self {
            host,
            viewer,
            game,
            _server: server,
        };
        (session, host_code, viewer_code.to_owned())
    }

    fn playing() -> Self {
        let (mut session, host_code, viewer_code) = Self::exchanged();
        assert_eq!(host_code, viewer_code);
        session.host.command("confirm");
        session.viewer.command("confirm");
        session
    }

    fn frame(&mut self, what: &str) -> String {
        let frame = self.viewer.ask(what);
        assert!(!frame.starts_with("error"), "{frame}");
        frame
    }

    fn deliver(&mut self, frame: &str) -> String {
        self.host.ask(&format!("frame {frame}"))
    }
}

#[test]
fn input_crosses_two_processes_and_a_server_that_cannot_read_or_change_it() {
    let mut s = Session::playing();
    let press = s.frame("press KeyW");
    let plain = unhex(&press);
    for word in [&b"KeyW"[..], b"pressed", b"input"] {
        assert!(!plain.windows(word.len()).any(|w| w == word));
    }
    // Every byte counts, whichever the server touches: version, number, content and tag.
    for at in 0..plain.len() {
        let mut altered = plain.clone();
        altered[at] ^= 1;
        assert_eq!(s.deliver(&hex(&altered)), "Refused(Forged)", "byte {at}");
    }
    for cut in [0, 1, 9, plain.len() - 1] {
        assert_eq!(s.deliver(&hex(&plain[..cut])), "Refused(Forged)");
    }
    let mut foreign = Session::playing();
    let other = foreign.frame("press KeyW");
    assert_eq!(s.deliver(&other), "Refused(Forged)");
    s.game.quiet();

    // None of that used up the genuine one, which works once.
    assert_eq!(s.deliver(&press), "Injected");
    assert_eq!(s.game.next(), "+key 25");
    assert_eq!(s.deliver(&press), "Refused(Replayed)");
    let (late, release) = (s.frame("press KeyA"), s.frame("release KeyW"));
    assert_eq!(s.deliver(&release), "Injected");
    assert_eq!(s.game.next(), "-key 25");
    assert_eq!(s.deliver(&late), "Refused(Replayed)");
    s.game.quiet();
}

#[test]
fn a_flood_from_the_server_neither_reaches_the_game_nor_outlasts_itself() {
    let mut s = Session::playing();
    let press = s.frame("press KeyW");
    assert_eq!(s.deliver(&press), "Injected");
    assert_eq!(s.game.next(), "+key 25");
    // Junk hides the controller's own frames; what is held is let go rather than left down.
    let until = std::time::Instant::now() + Duration::from_millis(2_500);
    let mut flooded = false;
    while std::time::Instant::now() < until {
        match s.deliver(&"00".repeat(64)).as_str() {
            "Refused(Flooded)" => flooded = true,
            "Refused(Forged)" => {}
            other => panic!("{other}"),
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    assert!(flooded);
    s.game.released(25);
    std::thread::sleep(Duration::from_millis(1_100));
    let again = s.frame("press KeyD");
    assert_eq!(s.deliver(&again), "Injected");
    assert_eq!(s.game.next(), "+key 40");
}

#[test]
fn a_controller_or_server_that_disappears_leaves_no_key_down() {
    let mut s = Session::playing();
    let press = s.frame("press KeyW");
    assert_eq!(s.deliver(&press), "Injected");
    assert_eq!(s.game.next(), "+key 25");
    s.viewer.process.kill().unwrap();
    std::thread::sleep(Duration::from_millis(1_600));
    s.game.released(25);

    let mut s = Session::playing();
    let press = s.frame("press KeyW");
    assert_eq!(s.deliver(&press), "Injected");
    assert_eq!(s.game.next(), "+key 25");
    // The host's end closes when its connection does.
    let Session { host, game, .. } = &mut s;
    drop(std::mem::replace(
        &mut host.input,
        Command::new("true")
            .stdin(Stdio::piped())
            .spawn()
            .unwrap()
            .stdin
            .take()
            .unwrap(),
    ));
    game.released(25);
    assert!(host.process.wait().unwrap().success());
}

#[test]
fn frames_held_back_by_the_server_do_not_outlive_pause_or_stop() {
    let mut s = Session::playing();
    let press = s.frame("press KeyW");
    assert_eq!(s.deliver(&press), "Injected");
    assert_eq!(s.game.next(), "+key 25");
    let held_back = s.frame("press KeyA");
    s.host.command("pause");
    s.game.released(25);
    assert!(s.deliver(&held_back).starts_with("Refused(Gate("));
    s.host.command("resume");
    assert_eq!(s.deliver(&held_back), "Refused(Replayed)");
    let after = s.frame("press KeyD");
    assert_eq!(s.deliver(&after), "Injected");
    assert_eq!(s.game.next(), "+key 40");

    let held_back = s.frame("press KeyA");
    s.host.command("stop");
    s.game.released(40);
    assert_eq!(s.deliver(&held_back), "Refused(Gate(NotActive))");
    // Nor does a new request bring the controller back.
    let again = s.viewer.ask("commit");
    assert!(s.host.ask(&format!("asked {again}")).starts_with("error"));
    s.game.quiet();
}

/// Without the comparison nothing is injected, and a server that puts itself in the middle cannot
/// make the two codes agree.
#[test]
fn nothing_is_injected_before_the_codes_are_compared() {
    let (mut s, host_code, viewer_code) = Session::exchanged();
    assert_eq!(host_code, viewer_code);
    assert!(s.viewer.ask("press KeyW").starts_with("error"));
    s.viewer.command("confirm");
    let early = s.frame("press KeyW");
    assert_eq!(s.deliver(&early), "Refused(Unconfirmed)");
    s.game.quiet();

    // The server answers each side itself, with keys of its own.
    let server = Server::start();
    let mut game = App::start(&server, 0, 0);
    game.command("focus");
    let mut host = App::process(&server, "host_process", "host");
    let mut fake_host = App::process(&server, "host_process", "host");
    let mut viewer = App::process(&server, "viewer_process", "viewer");
    let mut fake_viewer = App::process(&server, "viewer_process", "viewer");
    host.ask(&format!("asked {}", fake_viewer.ask("commit")));
    fake_host.ask(&format!("asked {}", viewer.ask("commit")));
    let seen_by_host = fake_viewer.ask(&format!("granted {}", host.ask("approve")));
    let host_code = host.ask(&format!("key {}", seen_by_host.split_once(' ').unwrap().0));
    let seen_by_viewer = viewer.ask(&format!("granted {}", fake_host.ask("approve")));
    assert_ne!(host_code, seen_by_viewer.split_once(' ').unwrap().1);

    // The viewer's own key instead does not fit what the host was promised, and ends the grant.
    let mut host = App::process(&server, "host_process", "host");
    let mut other = App::process(&server, "viewer_process", "viewer");
    host.ask(&format!("asked {}", other.ask("commit")));
    host.ask("approve");
    let broken = host.ask(&format!(
        "key {}",
        seen_by_viewer.split_once(' ').unwrap().0
    ));
    assert!(broken.starts_with("error"), "{broken}");
    assert_ne!(host.ask("status"), "Active");
}
