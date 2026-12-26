//! The sign-in form's commands against a REAL Bridge server: a wrong password, the right one,
//! a wrong second factor, going back, and a backup code. Run explicitly with `BRIDGE_G6_URL`
//! and an account from `scripts/two-factor-fixture.mjs`; the pairing of a new device needs one
//! without a second factor in `BRIDGE_PAIR_USER` and `BRIDGE_PAIR_PASSWORD`.

use std::{
    env, thread,
    time::{Duration, Instant},
};

use bridge_gpui_client::{
    backend::{BackendLink, Credentials, start_network},
    social::{SecurityStep, SecurityWords},
    state::{AppState, Command, Panel, SignIn},
    video::VideoTiles,
};

struct Client {
    state: AppState,
    link: BackendLink,
}

impl Client {
    fn start() -> (Self, bridge_gpui_client::backend::NetworkRuntime) {
        let base_url = env::var("BRIDGE_G6_URL").expect("BRIDGE_G6_URL is needed");
        assert!(
            base_url.starts_with("http://127.0.0.1:") || base_url.starts_with("http://localhost:")
        );
        let credentials = Credentials {
            base_url,
            username: String::new(),
            password: String::new(),
        };
        let (tiles, _) = VideoTiles::new();
        let (link, runtime) = start_network(credentials, tiles).expect("start native network");
        let state = AppState::default();
        (Client { state, link }, runtime)
    }

    fn send_all(&self, commands: Vec<Command>) {
        assert!(!commands.is_empty(), "something is sent");
        for command in commands {
            self.link.commands.send(command).expect("command channel");
        }
    }

    fn send(&self, command: Option<Command>) {
        let command = command.expect("the form accepts this");
        self.link.commands.send(command).expect("command channel");
    }

    fn wait(&mut self, phase: &str, ready: impl Fn(&AppState) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(15);
        while !ready(&self.state) {
            let now = &self.state.sign_in;
            assert!(Instant::now() < deadline, "timed out: {phase} ({now:?})");
            while let Ok(event) = self.link.events.try_recv() {
                for command in self.state.apply(event) {
                    self.link.commands.send(command).expect("command channel");
                }
            }
            thread::sleep(Duration::from_millis(10));
        }
        println!("SIGN_IN_PHASE_PASS {phase}");
    }
}

#[test]
fn the_form_signs_in_to_a_real_server_with_two_factors() {
    let var = |name: &str| env::var(name).unwrap_or_else(|_| panic!("{name} is needed"));
    let (user, password) = (var("BRIDGE_2FA_USER"), var("BRIDGE_2FA_PASSWORD"));
    let (mut client, runtime) = Client::start();
    let form = |s: &AppState| matches!(s.sign_in, SignIn::Credentials { error: None });
    let refused = |s: &AppState| matches!(s.sign_in, SignIn::Credentials { error: Some(_) });
    let second = |s: &AppState| matches!(s.sign_in, SignIn::TwoFactor { error: None });
    client.wait("the form is asked for", form);

    let wrong = client.state.submit_sign_in(&user, "not the password");
    client.send(wrong);
    client.wait("a wrong password is explained", refused);

    let right = client.state.submit_sign_in(&user, &password);
    client.send(right);
    client.wait("the second factor is asked for", second);
    let wrong = client.state.submit_two_factor("000000");
    client.send(wrong);
    client.wait("a wrong code keeps the step", |s| {
        matches!(s.sign_in, SignIn::TwoFactor { error: Some(_) })
    });
    let back = client.state.cancel_two_factor();
    client.send(back);
    client.wait("back at the password", |s| {
        matches!(s.sign_in, SignIn::Credentials { .. })
    });
    let again = client.state.submit_sign_in(&user, &password);
    client.send(again);
    client.wait("the second factor again", second);
    let code = client.state.submit_two_factor(&var("BRIDGE_2FA_CODE"));
    client.send(code);
    client.wait("signed in", |s| s.sign_in == SignIn::SignedIn);
    let me = client.state.me.as_ref().expect("the account");
    assert_eq!(me.username, user);
    drop(client);
    runtime.shutdown().expect("clean shutdown");
}

fn words(password: &str, text: &str) -> SecurityWords {
    SecurityWords {
        password: password.into(),
        text: text.into(),
        ..SecurityWords::default()
    }
}

#[test]
fn a_new_device_is_let_in_by_one_that_is_signed_in() {
    let var = |name: &str| env::var(name).unwrap_or_else(|_| panic!("{name} is needed"));
    let (user, password) = (var("BRIDGE_PAIR_USER"), var("BRIDGE_PAIR_PASSWORD"));
    let form = |s: &AppState| matches!(s.sign_in, SignIn::Credentials { error: None });
    let (mut old, old_runtime) = Client::start();
    old.wait("the form of the old device", form);
    let sent = old.state.submit_sign_in(&user, &password);
    old.send(sent);
    old.wait("the old device is in", |s| s.sign_in == SignIn::SignedIn);
    old.state.toggle_panel(Panel::Security);
    let asked = old.state.open_security(0);
    old.send_all(asked);
    let idle = |s: &AppState| !s.social.security.changing();
    old.wait("its security page", |s| {
        s.social.security.list.items.is_some()
    });

    let (mut new, new_runtime) = Client::start();
    new.wait("the form of the new device", form);
    let code = |s: &AppState| match &s.sign_in {
        SignIn::Pairing(pairing) => pairing.shown.as_ref().map(|(code, _)| code.clone()),
        _ => None,
    };
    let over = |s: &AppState| matches!(&s.sign_in, SignIn::Pairing(p) if p.error.is_some());
    // Looked at and answered on the old device: refused at first, then allowed.
    for allow in [false, true] {
        let sent = new.state.pair_device();
        new.send(sent);
        new.wait("a code", |s| code(s).is_some());
        let shown = code(&new.state).expect("a code");
        old.state.step_security(Some(SecurityStep::Pair));
        let sent = old.state.submit_security(words("", &shown));
        old.send_all(sent);
        let asks = |s: &AppState| match &s.social.security.step {
            Some(SecurityStep::PairAllow { device, .. }) => device.client.clone(),
            _ => None,
        };
        old.wait("which device asks", |s| asks(s).is_some());
        assert!(asks(&old.state).is_some_and(|name| name.starts_with("desktop/")));
        if !allow {
            let sent = old.state.refuse_pairing();
            old.send_all(sent);
            new.wait("it was refused", over);
            old.wait("the old device is done", idle);
            continue;
        }
        let sent = old.state.submit_security(words("not the password", ""));
        old.send_all(sent);
        old.wait("no proof, no entry", |s| {
            idle(s) && s.social.security.refused.is_some()
        });
        let sent = old.state.submit_security(words(&password, ""));
        old.send_all(sent);
        new.wait("the new device is in", |s| s.sign_in == SignIn::SignedIn);
    }
    let me = new.state.me.as_ref().expect("the account");
    assert_eq!(me.username, user);
    // The code is worth nothing a second time, and there are two sessions of this account now.
    old.wait("the old device is done", |s| {
        idle(s) && s.social.security.step.is_none()
    });
    let asked = old.state.open_security(1);
    old.send_all(asked);
    old.wait("both sessions are listed", |s| {
        let page = s.social.security.list.items.as_ref();
        let all = page.and_then(|page| page.sessions.as_ref());
        idle(s)
            && all.is_some_and(|all| {
                let paired = all.activity.iter().any(|one| one.kind == "device_paired");
                paired && all.sessions.len() >= 2
            })
    });
    drop((old, new));
    old_runtime.shutdown().expect("clean shutdown");
    new_runtime.shutdown().expect("clean shutdown");
}
