//! The sign-in form's commands against a REAL Bridge server: a wrong password, the right one,
//! a wrong second factor, going back, and a backup code. Run explicitly with `BRIDGE_G6_URL`
//! and an account from `scripts/two-factor-fixture.mjs`.

use std::{
    env, thread,
    time::{Duration, Instant},
};

use bridge_gpui_client::{
    backend::{BackendLink, Credentials, start_network},
    state::{AppState, Command, SignIn},
    video::VideoTiles,
};

struct Client {
    state: AppState,
    link: BackendLink,
}

impl Client {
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
    let base = var("BRIDGE_G6_URL");
    assert!(base.starts_with("http://127.0.0.1:") || base.starts_with("http://localhost:"));
    let (user, password) = (var("BRIDGE_2FA_USER"), var("BRIDGE_2FA_PASSWORD"));
    let credentials = Credentials {
        base_url: base,
        username: String::new(),
        password: String::new(),
    };
    let (tiles, _) = VideoTiles::new();
    let (link, runtime) = start_network(credentials, tiles).expect("start native network");
    let mut client = Client {
        state: AppState::default(),
        link,
    };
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
