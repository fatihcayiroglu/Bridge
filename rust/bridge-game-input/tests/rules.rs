//! The injection rules on a fake operating system, driven by real encrypted frames.

use std::{cell::RefCell, rc::Rc};

use bridge_controller_pass::{
    GameInput, GameTarget, InputDenial, MouseButton, Status,
    e2e::{Refusal, SessionBinding, ViewerInput},
    is_game_key,
};
use bridge_game_input::{
    Backend, Control, Event, GameHost, HOLD_TIMEOUT_MS, HostError, Outcome, Skip, key_position,
};

#[derive(Default)]
struct Os {
    /// Answers to `foreground`, in order; the last one stays.
    front: Vec<Option<GameTarget>>,
    bridge: bool,
    modifier: bool,
    pointer_outside: bool,
    send_fails: bool,
    sent: Vec<String>,
}

#[derive(Clone, Default)]
struct Fake(Rc<RefCell<Os>>);

impl Backend for Fake {
    fn foreground(&mut self) -> Result<Option<GameTarget>, String> {
        let mut os = self.0.borrow_mut();
        if os.front.len() > 1 {
            Ok(os.front.remove(0))
        } else {
            os.front.first().cloned().ok_or_else(|| "no display".into())
        }
    }
    fn bridge_in_front(&mut self) -> Result<bool, String> {
        Ok(self.0.borrow().bridge)
    }
    fn host_modifier_held(&mut self) -> Result<bool, String> {
        Ok(self.0.borrow().modifier)
    }
    fn pointer_on(&mut self, process_id: i64) -> Result<bool, String> {
        assert_eq!(process_id, 7);
        Ok(!self.0.borrow().pointer_outside)
    }
    fn send(&mut self, event: Event) -> Result<(), String> {
        let mut os = self.0.borrow_mut();
        if os.send_fails {
            return Err("denied".into());
        }
        os.sent.push(match event {
            Event::Set { control, pressed } => {
                let sign = if pressed { '+' } else { '-' };
                match control {
                    Control::Key(k) => format!("{sign}{:02x}", k.scan),
                    Control::Button(b) => format!("{sign}{b:?}"),
                }
            }
            Event::Move { dx, dy } => format!("{dx},{dy}"),
        });
        Ok(())
    }
}

fn game() -> GameTarget {
    GameTarget {
        process_id: 7,
        process_started: "100".into(),
        executable_path: "/games/game".into(),
    }
}

/// Same process id, started later.
fn impostor() -> GameTarget {
    GameTarget {
        process_started: "200".into(),
        ..game()
    }
}

struct Rig {
    os: Fake,
    host: GameHost<Fake>,
    viewer: ViewerInput,
    clock: u64,
}

const W: &str = "+11";
const W_UP: &str = "-11";

fn w(pressed: bool) -> GameInput {
    GameInput::Key {
        code: "KeyW".into(),
        pressed,
    }
}

fn button(pressed: bool) -> GameInput {
    GameInput::MouseButton {
        button: MouseButton::Left,
        pressed,
    }
}

impl Rig {
    /// Approved and confirmed, with the host still looking at Bridge.
    fn approved() -> Self {
        let os = Fake::default();
        os.0.borrow_mut().front = vec![None];
        let mut host = GameHost::new("voice_1", "alice", os.clone()).unwrap();
        let mut viewer = ViewerInput::new();
        let s = host.session_mut();
        s.requested("req_1", "bob", "sock_b", "sock_a", &viewer.commitment())
            .unwrap();
        let (grant, key) = s.approve("alice", "req_1", &game(), 60_000.0).unwrap();
        let reveal = viewer
            .granted(
                &SessionBinding {
                    channel_id: "voice_1".into(),
                    host_user_id: "alice".into(),
                    host_socket_id: "sock_a".into(),
                    viewer_user_id: "bob".into(),
                    viewer_socket_id: "sock_b".into(),
                    request_id: "req_1".into(),
                    grant_id: grant.id.clone(),
                    expires_at_ms: 9,
                },
                &key,
                60_000,
                0,
            )
            .unwrap();
        let code = s.viewer_key(&grant.id, &reveal.viewer_key, 0, 9).unwrap();
        assert_eq!(code, reveal.code);
        s.confirm_code("alice").unwrap();
        viewer.confirm_code().unwrap();
        Self {
            os,
            host,
            viewer,
            clock: 0,
        }
    }

    /// In control, with the game in front.
    fn playing() -> Self {
        let mut rig = Self::approved();
        rig.front(&[Some(game())]);
        rig.host.tick(true).unwrap();
        rig
    }

    fn front(&self, answers: &[Option<GameTarget>]) {
        self.os.0.borrow_mut().front = answers.to_vec();
    }

    fn os(&self, change: impl FnOnce(&mut Os)) {
        change(&mut self.os.0.borrow_mut());
    }

    fn send(&mut self, input: &GameInput) -> Result<Outcome, HostError> {
        let frame = self.viewer.seal(input, self.clock).unwrap();
        self.host.receive(&frame, true)
    }

    fn wait(&mut self, ms: f64) {
        self.host.session_mut().host_mut().skip_time(ms);
        self.clock += ms as u64;
    }

    fn sent(&self) -> Vec<String> {
        self.os.0.borrow().sent.clone()
    }

    fn status(&self) -> Status {
        self.host.session().status()
    }
}

#[test]
fn every_allowed_key_has_its_own_position_and_nothing_else_has_one() {
    let mut codes: Vec<String> = (b'A'..=b'Z').map(|c| format!("Key{}", c as char)).collect();
    codes.extend((0..=9).map(|d| format!("Digit{d}")));
    codes.extend(
        "ArrowUp ArrowDown ArrowLeft ArrowRight Space ShiftLeft ShiftRight Enter Escape Backspace"
            .split(' ')
            .map(str::to_owned),
    );
    let mut seen = Vec::new();
    for code in &codes {
        assert!(is_game_key(code));
        let key = key_position(code).unwrap_or_else(|| panic!("{code}"));
        assert!(!seen.contains(&(key.scan, key.extended)) && !seen.contains(&(key.evdev, true)));
        // Linux numbers the unprefixed keys by scan code.
        assert!(key.extended || key.scan == key.evdev, "{code}");
        seen.push((key.scan, key.extended));
    }
    for code in [
        "ControlLeft",
        "AltLeft",
        "MetaLeft",
        "Tab",
        "F4",
        "Delete",
        "",
    ] {
        assert!(!is_game_key(code) && key_position(code).is_none());
    }
}

#[test]
fn accepted_input_is_injected_in_order() {
    let mut rig = Rig::playing();
    for input in [
        w(true),
        GameInput::MouseMove { dx: -3, dy: 4 },
        button(true),
        button(false),
        w(false),
    ] {
        assert_eq!(rig.send(&input), Ok(Outcome::Injected));
    }
    assert_eq!(rig.sent(), [W, "-3,4", "+Left", "-Left", W_UP]);
}

#[test]
fn the_host_may_still_be_in_bridge_until_the_game_was_in_front_once() {
    let mut rig = Rig::approved();
    assert_eq!(rig.send(&w(true)), Ok(Outcome::WaitingForGame));
    rig.host.tick(true).unwrap();
    assert_eq!(rig.status(), Status::Active);
    rig.front(&[Some(impostor())]);
    assert_eq!(rig.send(&w(true)), Ok(Outcome::WaitingForGame));
    rig.front(&[Some(game())]);
    assert_eq!(rig.send(&w(true)), Ok(Outcome::Injected));
    rig.front(&[None]);
    assert_eq!(
        rig.send(&w(false)),
        Ok(Outcome::Refused(Refusal::Gate(InputDenial::TargetChanged)))
    );
    assert_eq!(rig.status(), Status::Idle);
    assert_eq!(rig.sent(), [W, W_UP]);
}

#[test]
fn the_game_must_be_in_front_at_the_instant_of_injection() {
    for other in [None, Some(impostor())] {
        let mut rig = Rig::playing();
        rig.send(&w(true)).unwrap();
        // In front when the session decides, gone right before the event goes out.
        rig.front(&[Some(game()), other]);
        assert!(matches!(rig.send(&button(true)), Err(HostError::Native(_))));
        assert_eq!(rig.sent(), [W, W_UP]);
        assert_eq!(rig.status(), Status::Idle);
    }
}

#[test]
fn losing_the_game_or_the_stream_releases_keys_even_if_nothing_arrives() {
    for (stream, front) in [
        (true, None),
        (true, Some(impostor())),
        (false, Some(game())),
    ] {
        let mut rig = Rig::playing();
        rig.send(&w(true)).unwrap();
        rig.front(&[front]);
        rig.host.tick(stream).unwrap();
        assert_eq!(rig.sent(), [W, W_UP]);
        assert_eq!(rig.status(), Status::Idle);
    }
}

#[test]
fn an_unreadable_foreground_ends_control() {
    let mut rig = Rig::playing();
    rig.send(&w(true)).unwrap();
    rig.front(&[]);
    rig.host.tick(true).unwrap();
    assert_eq!(rig.status(), Status::Idle);
    assert_eq!(rig.sent(), [W, W_UP]);
}

#[test]
fn remote_presses_never_combine_with_the_hosts_modifiers() {
    let mut rig = Rig::playing();
    rig.send(&w(true)).unwrap();
    rig.os(|os| os.modifier = true);
    let r = GameInput::Key {
        code: "KeyR".into(),
        pressed: true,
    };
    for press in [&r, &button(true)] {
        assert_eq!(rig.send(press), Ok(Outcome::Skipped(Skip::HostModifier)));
    }
    assert_eq!(rig.send(&w(false)), Ok(Outcome::Injected), "release");
    assert_eq!(rig.sent(), [W, W_UP]);
}

#[test]
fn clicks_outside_the_game_are_dropped_but_buttons_are_still_released() {
    let mut rig = Rig::playing();
    rig.send(&button(true)).unwrap();
    rig.os(|os| os.pointer_outside = true);
    assert_eq!(rig.send(&button(false)), Ok(Outcome::Injected));
    let outside = Ok(Outcome::Skipped(Skip::PointerOutside));
    assert_eq!(rig.send(&button(true)), outside);
    assert_eq!(rig.send(&w(true)), Ok(Outcome::Injected), "keys go on");
    assert_eq!(rig.sent(), ["+Left", "-Left", W]);
}

#[test]
fn repeats_and_releases_of_keys_not_held_do_nothing() {
    let mut rig = Rig::playing();
    let unchanged = Ok(Outcome::Skipped(Skip::Unchanged));
    assert_eq!(rig.send(&w(false)), unchanged, "the host may hold it");
    rig.send(&w(true)).unwrap();
    assert_eq!(rig.send(&w(true)), unchanged);
    assert_eq!(rig.sent(), [W]);
}

#[test]
fn a_silent_controller_loses_its_held_keys_and_regains_them_by_repeating() {
    let mut rig = Rig::playing();
    rig.send(&w(true)).unwrap();
    rig.wait(HOLD_TIMEOUT_MS - 200.0);
    rig.host.tick(true).unwrap();
    assert_eq!(rig.sent(), [W]);
    rig.send(&w(true)).unwrap();
    rig.wait(HOLD_TIMEOUT_MS - 200.0);
    rig.host.tick(true).unwrap();
    assert_eq!(rig.sent(), [W], "a repeat counts as a sign of life");
    rig.wait(400.0);
    rig.host.tick(true).unwrap();
    assert_eq!(rig.sent(), [W, W_UP]);
    assert_eq!(rig.status(), Status::Active);
    assert_eq!(rig.send(&w(true)), Ok(Outcome::Injected));
}

#[test]
fn every_end_of_control_releases_what_is_held() {
    type End = fn(&mut Rig);
    let ends: [End; 6] = [
        |r| r.host.session_mut().pause("alice").unwrap(),
        |r| r.host.session_mut().revoke("alice").unwrap(),
        |r| r.host.session_mut().emergency_stop().unwrap(),
        |r| r.host.session_mut().viewer_disconnected("bob").unwrap(),
        |r| {
            r.wait(60_000.0);
            r.host.tick(true).unwrap();
        },
        |r| {
            let other = GameHost::new("voice_1", "alice", Fake::default()).unwrap();
            drop(std::mem::replace(&mut r.host, other));
        },
    ];
    for (i, end) in ends.into_iter().enumerate() {
        let mut rig = Rig::playing();
        rig.send(&w(true)).unwrap();
        rig.send(&button(true)).unwrap();
        end(&mut rig);
        assert_eq!(rig.sent(), [W, "+Left", W_UP, "-Left"], "end {i}");
    }
}

#[test]
fn a_failed_release_is_reported_and_retried() {
    let mut rig = Rig::playing();
    rig.send(&w(true)).unwrap();
    rig.os(|os| os.send_fails = true);
    assert!(rig.host.session_mut().revoke("alice").is_err());
    assert_eq!(rig.status(), Status::Idle, "control is over regardless");
    assert!(rig.host.tick(true).is_err());
    rig.os(|os| os.send_fails = false);
    rig.host.tick(true).unwrap();
    assert_eq!(rig.sent(), [W, W_UP]);
}

#[test]
fn a_failed_press_ends_control_and_is_still_released() {
    let mut rig = Rig::playing();
    rig.os(|os| os.send_fails = true);
    assert!(rig.send(&w(true)).is_err());
    assert_eq!(rig.status(), Status::Idle);
    rig.os(|os| os.send_fails = false);
    rig.host.tick(true).unwrap();
    assert_eq!(rig.sent(), [W_UP]);
}

#[test]
fn pause_blocks_and_resume_waits_for_the_game_again() {
    let mut rig = Rig::playing();
    rig.host.session_mut().pause("alice").unwrap();
    assert_eq!(
        rig.send(&w(true)),
        Ok(Outcome::Refused(Refusal::Gate(InputDenial::Paused)))
    );
    rig.front(&[None]);
    rig.host.resume("alice").unwrap();
    rig.host.tick(true).unwrap();
    assert_eq!(rig.send(&w(true)), Ok(Outcome::WaitingForGame));
    rig.front(&[Some(game())]);
    assert_eq!(rig.send(&w(true)), Ok(Outcome::Injected));
}

#[test]
fn a_quick_pause_and_resume_in_bridge_does_not_end_control() {
    let mut rig = Rig::playing();
    rig.front(&[None]);
    rig.host.session_mut().pause("alice").unwrap();
    rig.host.resume("alice").unwrap();
    rig.host.tick(true).unwrap();
    assert_eq!(rig.status(), Status::Active);
}

#[test]
fn coming_back_to_bridge_pauses_and_only_a_resume_continues() {
    // Noticed by the timer, or by a frame that arrives first.
    for by_frame in [false, true] {
        let mut rig = Rig::playing();
        rig.send(&w(true)).unwrap();
        assert!(rig.host.in_game());
        rig.front(&[None]);
        rig.os(|os| os.bridge = true);
        if by_frame {
            assert_eq!(
                rig.send(&w(true)),
                Ok(Outcome::Refused(Refusal::Gate(InputDenial::Paused)))
            );
        } else {
            rig.host.tick(true).unwrap();
        }
        assert_eq!(rig.status(), Status::Paused);
        assert!(!rig.host.in_game());
        assert_eq!(rig.sent().last().map(String::as_str), Some(W_UP));
        // The game in front again is not enough.
        rig.front(&[Some(game())]);
        rig.os(|os| os.bridge = false);
        rig.host.tick(true).unwrap();
        assert_eq!(rig.status(), Status::Paused);
        rig.host.resume("alice").unwrap();
        rig.host.tick(true).unwrap();
        assert!(rig.host.in_game());
    }
}

#[test]
fn a_key_that_cannot_be_released_on_the_way_to_bridge_is_retried_while_paused() {
    let mut rig = Rig::playing();
    rig.send(&w(true)).unwrap();
    rig.front(&[None]);
    rig.os(|os| {
        os.bridge = true;
        os.send_fails = true;
    });
    assert!(rig.host.tick(true).is_err());
    assert_eq!(rig.status(), Status::Paused);
    rig.os(|os| os.send_fails = false);
    rig.host.tick(true).unwrap();
    assert_eq!(rig.sent().last().map(String::as_str), Some(W_UP));
}

#[test]
fn a_packet_that_arrives_while_paused_neither_acts_nor_ends_control() {
    let mut rig = Rig::playing();
    rig.host.session_mut().pause("alice").unwrap();
    let before = rig.sent().len();
    rig.front(&[None]);
    for _ in 0..3 {
        assert_eq!(
            rig.send(&w(true)),
            Ok(Outcome::Refused(Refusal::Gate(InputDenial::Paused)))
        );
    }
    assert_eq!((rig.status(), rig.sent().len()), (Status::Paused, before));
}

#[test]
fn debug_output_reveals_no_input() {
    let mut rig = Rig::playing();
    rig.send(&w(true)).unwrap();
    let shown = format!("{:?}", rig.host);
    assert!(!shown.contains("KeyW") && !shown.contains("17"), "{shown}");
}
