//! Appeals between native clients over a REAL Bridge server, through the client's own state and
//! backend: somebody banned appeals, the owner takes the ban back, and both see it. Run
//! explicitly with `BRIDGE_G6_URL` pointing to a disposable loopback lab.

use std::{
    env, thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use bridge_gpui_client::{
    backend::{BackendLink, Credentials, NetworkRuntime, start_network},
    social::AppealStep,
    state::{AppState, Command, Panel},
    video::VideoTiles,
};
use bridge_net::{Api, ApiError, Verdict, random_id};

/// `BAN_MEMBERS` in `server/lib/permissionMaskInvariant.ts`.
const BAN_MEMBERS: u64 = 1 << 5;

fn now() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    since.as_millis() as i64
}

struct Client {
    state: AppState,
    link: BackendLink,
    runtime: NetworkRuntime,
}

impl Client {
    fn start(base: &str, name: &str, password: &str) -> Self {
        let credentials = Credentials {
            base_url: base.into(),
            username: name.into(),
            password: password.into(),
        };
        let (link, runtime) = start_network(credentials, VideoTiles::new().0).unwrap();
        Self {
            state: AppState::default(),
            link,
            runtime,
        }
    }

    fn act(&mut self, action: impl FnOnce(&mut AppState) -> Vec<Command>) {
        let commands = action(&mut self.state);
        assert!(!commands.is_empty(), "the state offers this action");
        self.send(commands);
    }

    fn send(&self, commands: Vec<Command>) {
        for command in commands {
            self.link.commands.send(command).unwrap();
        }
    }

    fn open(&mut self) {
        self.state.toggle_panel(Panel::Appeals);
        self.act(|s| s.open_appeals(now()));
    }

    fn wait(&mut self, phase: &str, ready: impl Fn(&AppState) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !ready(&self.state) {
            let appeals = &self.state.social.appeals;
            assert!(Instant::now() < deadline, "timed out: {phase} {appeals:?}");
            while let Ok(event) = self.link.events.try_recv() {
                let commands = self.state.apply(event);
                self.send(commands);
            }
            let commands = self.state.social_due();
            self.send(commands);
            thread::sleep(Duration::from_millis(10));
        }
        println!("APPEAL_PHASE_PASS {phase}");
    }

    /// How the only decision about this account stands.
    fn stands(state: &AppState) -> Option<Option<&str>> {
        let decision = state.social.appeals.page()?.mine.first()?;
        Some(decision.appeal.as_ref().map(|appeal| &*appeal.state))
    }
}

#[test]
fn somebody_banned_appeals_and_comes_back() {
    let base = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    assert!(base.starts_with("http://127.0.0.1:") || base.starts_with("http://localhost:"));
    let unique = random_id("ap");
    let names = ["apa", "apb", "apc"].map(|prefix| format!("{prefix}{}", &unique[3..13]));
    let password = random_id("Ap1test!");
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let api = Api::new(&base).unwrap();
    let (server, host, member) = runtime.block_on(async {
        let owner = api.register(&names[0], &password, "Ada").await.unwrap();
        let moderator = api.register(&names[1], &password, "Bora").await.unwrap();
        let member = api.register(&names[2], &password, "Cem").await.unwrap();
        let server = api.create_server(&owner.token, "Appeal Fixture").await;
        let server = server.unwrap().id;
        let invite = api.create_invite(&owner.token, &server).await.unwrap();
        for joins in [&moderator, &member] {
            api.use_invite(&joins.token, &invite).await.unwrap();
        }
        let role = api.create_role(&owner.token, &server, "Mod", "#336699", BAN_MEMBERS);
        let role = role.await.unwrap().id;
        let given = api.assign_role(&owner.token, &server, &moderator.user.id, &role);
        given.await.unwrap();
        let ban = api.moderation_ban(&moderator.token, &server, &member.user.id, "spam");
        ban.await.unwrap();
        let waiting = api.open_appeals(&moderator.token, &server).await.unwrap();
        assert_eq!(waiting.unwrap().appeals, []);
        assert_eq!(
            api.open_appeals(&member.token, &server).await.unwrap(),
            None
        );
        let owners = api.appeals_against_owners(&owner.token).await.unwrap();
        assert_eq!(owners, None, "an owner is no operator");
        (server, owner, member)
    });

    let mut banned = Client::start(&base, &names[2], &password);
    banned.wait("signed in", |s| s.me.is_some());
    banned.open();
    banned.wait("the ban is listed", |s| Client::stands(s) == Some(None));
    let page = banned.state.social.appeals.page().unwrap();
    assert_eq!(
        (&*page.mine[0].action, &*page.mine[0].reason),
        ("ban", "spam")
    );
    let decision = page.mine[0].id.clone();
    let step = Some(AppealStep::Write(decision.clone()));
    banned.state.step_appeal(step.clone());
    banned.act(|s| s.send_appeal("Ben değildim.", now()));
    banned.wait("the appeal waits", |s| {
        Client::stands(s) == Some(Some("submitted"))
    });
    let again = runtime.block_on(api.appeal(&member.token, &decision, "once more"));
    assert!(matches!(again, Err(ApiError::Http { status: 409, .. })));
    // The words for it, as the form shows them.
    banned.state.step_appeal(step);
    banned.act(|s| s.send_appeal("once more", now()));
    banned.wait("a second one is refused in words", |s| {
        let why = s.social.appeals.refused.as_deref();
        why.is_some_and(|why| !why.contains("ALREADY_APPEALED"))
    });

    let mut owner = Client::start(&base, &names[0], &password);
    owner.wait("the owner sees the server", |s| {
        s.selected_server.as_deref() == Some(&server)
    });
    owner.open();
    owner.wait("the owner sees the appeal", |s| {
        s.social.appeals.page().is_some_and(|p| p.open.len() == 1)
    });
    let appeal = owner.state.social.appeals.page().unwrap().open[0].clone();
    assert_eq!(appeal.statement, "Ben değildim.");
    assert_eq!(appeal.appellant_name.as_deref(), Some("Cem"));
    owner
        .state
        .step_appeal(Some(AppealStep::Decide(appeal.id.clone())));
    owner.act(|s| s.decide_appeal(Verdict::Mistaken, "Haklısın, özür dileriz.", now()));
    owner.wait("decided, and gone from the list", |s| {
        let page = s.social.appeals.page();
        s.social.appeals.step.is_none() && page.is_some_and(|p| p.open.is_empty())
    });

    // Nobody asked again: the server said that there is an end.
    banned.wait("the end arrives by itself", |s| {
        Client::stands(s) == Some(Some("overturned"))
    });
    let page = banned.state.social.appeals.page().unwrap();
    let ended = page.mine[0].appeal.as_ref().unwrap();
    assert_eq!(ended.reason_code.as_deref(), Some("mistaken"));
    assert_eq!(ended.answer.as_deref(), Some("Haklısın, özür dileriz."));
    runtime.block_on(async {
        let invite = api.create_invite(&host.token, &server).await.unwrap();
        api.use_invite(&member.token, &invite).await.unwrap();
    });
    println!("APPEAL_PHASE_PASS the ban is gone");
    for client in [banned, owner] {
        drop(client.link);
        client.runtime.shutdown().expect("clean shutdown");
    }
}
