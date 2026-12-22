//! End-to-end encrypted input: what a hostile media or signaling server can and cannot do, and that
//! consent, revocation and emergency stop hold on encrypted frames.

use bridge_controller_pass::{
    Error, GameInput, GameTarget, Host, HostEnvironment, InputDenial, Status,
    e2e::{
        E2eError, HostInput, MAX_FRAMES_PER_SECOND, MAX_KEY_DELAY_MS, Received, Refusal, Reveal,
        SessionBinding, ViewerInput,
    },
};

const TTL: u64 = 60_000;
const EXPIRES: u64 = 1_800_000_000_000;
/// The viewer's clock runs on its own epoch.
const VIEWER_EPOCH: u64 = 5_000_000;

#[derive(Debug)]
struct Fake {
    now: f64,
    grants: u32,
    released: u32,
    release_fails: bool,
}

impl Host for Fake {
    fn now_ms(&self) -> f64 {
        self.now
    }
    fn new_grant_id(&mut self) -> String {
        self.grants += 1;
        format!("grant_{}", self.grants)
    }
    fn release_all_input(&mut self) -> Result<(), String> {
        self.released += 1;
        if self.release_fails {
            Err("Native release unavailable".into())
        } else {
            Ok(())
        }
    }
}

fn target() -> GameTarget {
    GameTarget {
        process_id: 431,
        process_started: "start-11".into(),
        executable_path: "C:/Games/TestGame.exe".into(),
    }
}

fn env() -> HostEnvironment {
    HostEnvironment {
        stream_live: true,
        foreground_target: Some(target()),
    }
}

fn key_w(pressed: bool) -> GameInput {
    GameInput::Key {
        code: "KeyW".into(),
        pressed,
    }
}

fn binding(grant_id: &str) -> SessionBinding {
    SessionBinding {
        channel_id: "voice_1".into(),
        host_user_id: "alice".into(),
        host_socket_id: "sock_a".into(),
        viewer_user_id: "bob".into(),
        viewer_socket_id: "sock_b".into(),
        request_id: "req_1".into(),
        grant_id: grant_id.into(),
        expires_at_ms: EXPIRES,
    }
}

struct Pair {
    host: HostInput<Fake>,
    viewer: ViewerInput,
    grant_id: String,
    host_code: String,
    viewer_code: String,
}

fn new_host() -> HostInput<Fake> {
    let fake = Fake {
        now: 10_000.0,
        grants: 0,
        released: 0,
        release_fails: false,
    };
    HostInput::new("voice_1", "alice", fake).unwrap()
}

/// Runs the exchange on an existing host session, up to (not including) the code confirmation.
fn exchange_on(
    mut host: HostInput<Fake>,
    viewer_binding: impl FnOnce(&mut SessionBinding),
) -> Pair {
    let mut viewer = ViewerInput::new();
    host.requested("req_1", "bob", "sock_b", "sock_a", &viewer.commitment())
        .unwrap();
    let (grant, host_key) = host
        .approve("alice", "req_1", &target(), TTL as f64)
        .unwrap();
    let mut b = binding(&grant.id);
    viewer_binding(&mut b);
    let Reveal { viewer_key, code } = viewer.granted(&b, &host_key, TTL, VIEWER_EPOCH).unwrap();
    let host_code = host
        .viewer_key(&grant.id, &viewer_key, VIEWER_EPOCH, EXPIRES)
        .unwrap();
    Pair {
        host,
        viewer,
        grant_id: grant.id,
        host_code,
        viewer_code: code,
    }
}

impl Pair {
    fn unconfirmed() -> Self {
        exchange_on(new_host(), |_| {})
    }

    fn ready() -> Self {
        Self::unconfirmed().confirmed()
    }

    fn confirmed(mut self) -> Self {
        assert_eq!(self.host_code, self.viewer_code);
        self.host.confirm_code("alice").unwrap();
        self.viewer.confirm_code().unwrap();
        self
    }

    fn advance(&mut self, ms: f64) {
        self.host.host_mut().now += ms;
    }

    /// The viewer's clock, in step with the host's but on another epoch.
    fn viewer_now(&mut self) -> u64 {
        VIEWER_EPOCH + (self.host.host_mut().now - 10_000.0) as u64
    }

    fn seal(&mut self, input: &GameInput) -> Vec<u8> {
        let now = self.viewer_now();
        self.viewer.seal(input, now).unwrap()
    }

    fn receive(&mut self, frame: &[u8]) -> Received {
        self.host.receive(frame, Some(&env())).unwrap()
    }
}

fn gate(d: InputDenial) -> Received {
    Received::Refused(Refusal::Gate(d))
}

#[test]
fn confirmed_session_delivers_input_and_shows_nothing_on_the_wire() {
    let mut p = Pair::ready();
    assert_eq!(p.host_code.len(), 7);
    for pressed in [true, false] {
        let frame = p.seal(&key_w(pressed));
        assert!(!frame.windows(4).any(|w| w == b"KeyW" || w == b"\"inp"));
        assert_eq!(p.receive(&frame), Received::Input(key_w(pressed)));
    }
    let shown = format!(
        "{:?} {:?} {:?}",
        p.host,
        p.viewer,
        Received::Input(key_w(true))
    );
    assert!(!shown.contains("KeyW"), "{shown}");
}

#[test]
fn neither_end_uses_the_session_before_its_user_confirms_the_code() {
    let mut p = Pair::unconfirmed();
    assert_eq!(
        p.viewer.seal(&key_w(true), VIEWER_EPOCH),
        Err(E2eError::NotReady)
    );
    p.viewer.confirm_code().unwrap();
    let frame = p.seal(&key_w(true));
    assert_eq!(p.receive(&frame), Received::Refused(Refusal::Unconfirmed));
    assert_eq!(p.host.confirm_code("bob"), Err(Error::NotHost.into()));
    assert!(!p.host.is_ready());
    p.host.confirm_code("alice").unwrap();
    assert_eq!(p.receive(&frame), Received::Input(key_w(true)));
}

#[test]
fn the_session_is_bound_to_every_identity_the_grant_and_its_expiry() {
    let changes: [fn(&mut SessionBinding); 8] = [
        |b| b.channel_id = "voice_2".into(),
        |b| b.host_user_id = "mallory".into(),
        |b| b.host_socket_id = "sock_x".into(),
        |b| b.viewer_user_id = "mallory".into(),
        |b| b.viewer_socket_id = "sock_x".into(),
        |b| b.request_id = "req_2".into(),
        |b| b.grant_id = "grant_9".into(),
        |b| b.expires_at_ms += 1,
    ];
    for (i, change) in changes.into_iter().enumerate() {
        let mut p = exchange_on(new_host(), change);
        // Even if both users wrongly confirm, the keys differ and nothing gets through.
        p.host.confirm_code("alice").unwrap();
        p.viewer.confirm_code().unwrap();
        let frame = p.seal(&key_w(true));
        assert_eq!(
            p.receive(&frame),
            Received::Refused(Refusal::Forged),
            "field {i}"
        );
    }
}

/// A server in the middle runs its own exchange with each end. It can complete both, but the two
/// people see different codes.
#[test]
fn a_server_that_swaps_keys_is_exposed_by_the_code() {
    let mut same = 0;
    for _ in 0..50 {
        let mut host = new_host();
        let mut to_host = ViewerInput::new();
        let mut viewer = ViewerInput::new();
        host.requested("req_1", "bob", "sock_b", "sock_a", &to_host.commitment())
            .unwrap();
        let (grant, host_key) = host
            .approve("alice", "req_1", &target(), TTL as f64)
            .unwrap();
        let mut to_viewer = new_host();
        to_viewer
            .requested("req_1", "bob", "sock_b", "sock_a", &viewer.commitment())
            .unwrap();
        let (_, fake_host_key) = to_viewer
            .approve("alice", "req_1", &target(), TTL as f64)
            .unwrap();
        let b = binding(&grant.id);
        let seen_by_viewer = viewer
            .granted(&b, &fake_host_key, TTL, VIEWER_EPOCH)
            .unwrap();
        let forged = to_host.granted(&b, &host_key, TTL, VIEWER_EPOCH).unwrap();
        let seen_by_host = host
            .viewer_key(&grant.id, &forged.viewer_key, VIEWER_EPOCH, EXPIRES)
            .unwrap();
        same += u32::from(seen_by_host == seen_by_viewer.code);
    }
    assert!(same <= 1, "{same} of 50 codes matched");
}

#[test]
fn a_key_that_breaks_the_commitment_comes_late_or_is_invalid_ends_the_grant() {
    type Attack = fn(&mut HostInput<Fake>, &str, &str) -> Result<String, E2eError>;
    let attacks: [(Attack, E2eError); 5] = [
        (
            |h, g, _| {
                let mut other = ViewerInput::new();
                let key = other
                    .granted(&binding(g), &"A".repeat(42).add_tail(), TTL, 0)
                    .map(|r| r.viewer_key);
                // An all-but-zero host key is a small-order point: refused by the viewer's side.
                assert!(key.is_err());
                h.viewer_key(g, &ViewerInput::new().commitment(), 0, EXPIRES)
            },
            E2eError::CommitmentMismatch,
        ),
        (
            |h, g, _| h.viewer_key(g, "short", 0, EXPIRES),
            E2eError::BadKey,
        ),
        (
            |h, _, k| h.viewer_key("grant_9", k, 0, EXPIRES),
            E2eError::KeyRefused,
        ),
        (
            |h, g, k| {
                h.host_mut().now += MAX_KEY_DELAY_MS + 1.0;
                h.viewer_key(g, k, 0, EXPIRES)
            },
            E2eError::KeyRefused,
        ),
        (
            |h, g, k| h.viewer_key(g, k, u64::MAX, EXPIRES),
            E2eError::KeyRefused,
        ),
    ];
    for (i, (attack, expected)) in attacks.into_iter().enumerate() {
        let mut host = new_host();
        let mut viewer = ViewerInput::new();
        host.requested("req_1", "bob", "sock_b", "sock_a", &viewer.commitment())
            .unwrap();
        let (grant, host_key) = host
            .approve("alice", "req_1", &target(), TTL as f64)
            .unwrap();
        let key = viewer
            .granted(&binding(&grant.id), &host_key, TTL, 0)
            .unwrap()
            .viewer_key;
        assert_eq!(
            attack(&mut host, &grant.id, &key),
            Err(expected),
            "attack {i}"
        );
        assert_eq!(host.status(), Status::Idle, "attack {i}");
        assert_eq!(host.host_mut().released, 1, "attack {i}");
        assert!(
            host.viewer_key(&grant.id, &key, 0, EXPIRES).is_err(),
            "no retry"
        );
    }
}

trait AddTail {
    fn add_tail(self) -> String;
}
impl AddTail for String {
    /// 43 base64url characters: 32 zero bytes, a small-order X25519 point.
    fn add_tail(mut self) -> String {
        self.push('A');
        self
    }
}

#[test]
fn altered_truncated_and_foreign_frames_are_refused_without_using_a_sequence() {
    let mut p = Pair::ready();
    let mut other = Pair::ready();
    let frame = p.seal(&key_w(true));
    for i in 0..frame.len() {
        let mut bad = frame.clone();
        bad[i] ^= 1;
        assert_eq!(
            p.receive(&bad),
            Received::Refused(Refusal::Forged),
            "byte {i}"
        );
        p.advance(10.0);
    }
    for bad in [
        &frame[..0],
        &frame[..8],
        &frame[..frame.len() - 1],
        &[1u8; 2000][..],
    ] {
        assert_eq!(p.receive(bad), Received::Refused(Refusal::Forged));
    }
    let foreign = other.seal(&key_w(true));
    assert_eq!(p.receive(&foreign), Received::Refused(Refusal::Forged));
    let fresh = p.seal(&key_w(true));
    assert_eq!(p.receive(&fresh), Received::Input(key_w(true)));
}

#[test]
fn frames_cannot_be_replayed_reordered_or_held_back() {
    let mut p = Pair::ready();
    let a = p.seal(&key_w(true));
    let b = p.seal(&key_w(false));
    assert_eq!(p.receive(&b), Received::Input(key_w(false)));
    assert_eq!(p.receive(&b), Received::Refused(Refusal::Replayed));
    assert_eq!(p.receive(&a), Received::Refused(Refusal::Replayed));
    let held = p.seal(&key_w(true));
    p.advance(751.0);
    assert_eq!(p.receive(&held), gate(InputDenial::Stale));
}

#[test]
fn a_frame_seen_while_paused_cannot_be_used_after_resuming() {
    let mut p = Pair::ready();
    p.host.pause("alice").unwrap();
    let frame = p.seal(&key_w(true));
    assert_eq!(p.receive(&frame), gate(InputDenial::Paused));
    p.host.resume("alice").unwrap();
    assert_eq!(p.receive(&frame), Received::Refused(Refusal::Replayed));
    let next = p.seal(&key_w(true));
    assert_eq!(p.receive(&next), Received::Input(key_w(true)));
}

#[test]
fn frames_from_an_ended_grant_do_not_open_under_the_next_one() {
    let mut p = Pair::ready();
    let old = p.seal(&key_w(true));
    p.host.revoke("alice").unwrap();
    assert_eq!(p.receive(&old), gate(InputDenial::NotActive));
    let mut next = exchange_on(p.host, |_| {}).confirmed();
    assert_ne!(next.grant_id, p.grant_id);
    assert_eq!(next.receive(&old), Received::Refused(Refusal::Forged));
}

#[test]
fn authentic_but_disallowed_input_is_still_refused_by_the_host() {
    let mut p = Pair::ready();
    for input in [
        GameInput::Key {
            code: "MetaLeft".into(),
            pressed: true,
        },
        GameInput::MouseMove { dx: 151, dy: 0 },
    ] {
        let frame = p.seal(&input);
        assert_eq!(p.receive(&frame), gate(InputDenial::InvalidInput));
    }
    let frame = p.seal(&key_w(true));
    let elsewhere = HostEnvironment {
        stream_live: true,
        foreground_target: None,
    };
    assert_eq!(
        p.host.receive(&frame, Some(&elsewhere)).unwrap(),
        gate(InputDenial::TargetChanged)
    );
    assert_eq!(p.host.status(), Status::Idle);
}

#[test]
fn both_genuine_and_junk_floods_are_limited() {
    let mut p = Pair::ready();
    let mut accepted = 0;
    let mut limited = 0;
    for _ in 0..120 {
        let frame = p.seal(&key_w(true));
        match p.receive(&frame) {
            Received::Input(_) => accepted += 1,
            Received::Refused(Refusal::Gate(InputDenial::RateLimited)) => limited += 1,
            other => panic!("{other:?}"),
        }
    }
    assert_eq!((accepted, limited), (90, 30));
    p.advance(1_001.0);
    let mut junk = [0; 2];
    for _ in 0..MAX_FRAMES_PER_SECOND + 50 {
        match p.receive(&[1; 40]) {
            Received::Refused(Refusal::Forged) => junk[0] += 1,
            Received::Refused(Refusal::Flooded) => junk[1] += 1,
            other => panic!("{other:?}"),
        }
    }
    assert_eq!(junk, [MAX_FRAMES_PER_SECOND, 50]);
}

#[test]
fn revoke_disconnect_expiry_and_emergency_stop_take_effect_at_once() {
    type End = fn(&mut HostInput<Fake>) -> Result<(), E2eError>;
    let ends: [End; 4] = [
        |h| h.revoke("alice"),
        |h| h.viewer_disconnected("bob"),
        |h| {
            h.host_mut().now += TTL as f64;
            h.sweep()
        },
        |h| h.emergency_stop(),
    ];
    for (i, end) in ends.into_iter().enumerate() {
        for release_fails in [false, true] {
            let mut p = Pair::ready();
            let in_flight = p.seal(&key_w(true));
            p.host.host_mut().release_fails = release_fails;
            assert_eq!(end(&mut p.host).is_err(), release_fails, "end {i}");
            assert_eq!(p.host.host_mut().released, 1, "end {i}");
            assert_eq!(
                p.receive(&in_flight),
                gate(InputDenial::NotActive),
                "end {i}"
            );
            assert_eq!(p.host.confirm_code("alice"), Err(E2eError::NotReady));
        }
    }
}

#[test]
fn emergency_stop_also_refuses_later_requests() {
    let mut p = Pair::ready();
    p.host.emergency_stop().unwrap();
    assert_eq!(p.host.status(), Status::Closed);
    assert_eq!(
        p.host.requested(
            "req_2",
            "bob",
            "sock_b",
            "sock_a",
            &ViewerInput::new().commitment()
        ),
        Err(Error::NotAccepting.into())
    );
}

#[test]
fn a_viewer_key_exchange_is_single_use_and_its_session_expires() {
    let mut p = Pair::ready();
    let b = binding(&p.grant_id);
    let key = ViewerInput::new().commitment();
    assert_eq!(p.viewer.granted(&b, &key, TTL, 0), Err(E2eError::NotReady));
    assert_eq!(
        p.viewer.seal(&key_w(true), VIEWER_EPOCH + TTL),
        Err(E2eError::Ended)
    );
    let mut q = Pair::ready();
    q.viewer.end();
    assert_eq!(
        q.viewer.seal(&key_w(true), VIEWER_EPOCH),
        Err(E2eError::Ended)
    );
}

#[test]
fn a_request_without_a_valid_commitment_never_becomes_pending() {
    let mut host = new_host();
    for bad in ["", "short", &"=".repeat(43)] {
        assert_eq!(
            host.requested("req_1", "bob", "sock_b", "sock_a", bad),
            Err(E2eError::BadKey)
        );
    }
    assert_eq!(host.status(), Status::Idle);
}
