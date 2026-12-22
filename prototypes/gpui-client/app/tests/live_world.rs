//! The 3D social world between two native clients and a REAL Bridge server and SFU: login, voice
//! admission, entry, walking, avatars, reports and removal, all through the client's own backend.
//! Run explicitly with `BRIDGE_G6_URL` pointing to a disposable loopback lab started with
//! `SOCIAL_WORLD_ENABLED=true`, inside `scripts/audio-fixture.sh` (no physical media inputs).

use std::{
    env, thread,
    time::{Duration, Instant},
};

use bridge_game_core::{
    avatar::{Appearance, Emote},
    kit::Vec2,
};
use bridge_gpui_client::{
    backend::{BackendLink, Credentials, NetworkRuntime, start_network},
    state::{AppState, Command, VoicePhase},
    video::VideoTiles,
    world::{Reason, WorldCommand, WorldNotice},
};
use bridge_net::{Api, random_id};

struct Client {
    state: AppState,
    link: BackendLink,
    runtime: NetworkRuntime,
    walking: Vec2,
    /// Position corrections by the server.
    jumps: usize,
}

impl Client {
    fn connect(base: &str, username: &str, password: &str) -> Self {
        let credentials = Credentials {
            base_url: base.to_owned(),
            username: username.to_owned(),
            password: password.to_owned(),
        };
        let (tiles, _) = VideoTiles::new();
        let (link, runtime) = start_network(credentials, tiles).expect("start native network");
        Self {
            state: AppState::default(),
            link,
            runtime,
            walking: Vec2::new(0.0, 0.0),
            jumps: 0,
        }
    }

    fn send(&self, commands: Vec<Command>) {
        for command in commands {
            self.link.commands.send(command).expect("command channel");
        }
    }

    fn act(&self, command: WorldCommand) {
        self.send(self.state.world_command(command));
    }

    fn pump(&mut self, now: f64) {
        for _ in 0..64 {
            let Ok(event) = self.link.events.try_recv() else {
                break;
            };
            let before = self.place();
            let commands = self.state.apply(event);
            if before.is_some() && self.place().is_some() && self.place() != before {
                self.jumps += 1;
            }
            self.send(commands);
        }
        let walking = self.walking;
        if let Some(world) = &mut self.state.world
            && let Some(command) = world.tick(now, walking)
        {
            self.act(command);
        }
    }

    fn place(&self) -> Option<Vec2> {
        self.state.world.as_ref().map(|w| w.position())
    }

    fn other(&self) -> Option<&bridge_gpui_client::world::AvatarState> {
        self.state.world.as_ref()?.others().next()
    }
}

struct Lab {
    clients: [Client; 2],
    started: Instant,
}

impl Lab {
    fn step(&mut self) {
        let now = 1.0 + self.started.elapsed().as_secs_f64();
        for client in &mut self.clients {
            client.pump(now);
        }
        thread::sleep(Duration::from_millis(16));
    }

    fn wait(&mut self, phase: &str, ready: impl Fn(&[Client; 2]) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !ready(&self.clients) {
            assert!(Instant::now() < deadline, "timed out: {phase}");
            self.step();
        }
        println!("WORLD_PHASE_PASS {phase}");
    }
}

fn fixture(base: &str, names: &[String; 2], password: &str) -> String {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let api = Api::new(base).expect("isolated fixture endpoint");
        let host = api.register(&names[0], password, "Owner").await.unwrap();
        let server = api
            .create_server(&host.token, "World Fixture")
            .await
            .unwrap();
        let voice = api
            .create_channel_of_kind(&host.token, &server.id, "world-room", "voice")
            .await
            .unwrap();
        let guest = api.register(&names[1], password, "Member").await.unwrap();
        let invite = api.create_invite(&host.token, &server.id).await.unwrap();
        api.use_invite(&guest.token, &invite).await.unwrap();
        voice.id
    })
}

#[test]
fn two_native_clients_share_the_world() {
    let base = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    assert!(base.starts_with("http://127.0.0.1:") || base.starts_with("http://localhost:"));
    assert_eq!(env::var("BRIDGE_AUDIO_FIXTURE").as_deref(), Ok("1"));
    let unique = random_id("w3");
    let names = ["w3a", "w3b"].map(|prefix| format!("{prefix}{}", &unique[3..13]));
    let password = random_id("W3test!");
    let voice = fixture(&base, &names, &password);
    let mut lab = Lab {
        clients: names
            .each_ref()
            .map(|name| Client::connect(&base, name, &password)),
        started: Instant::now(),
    };
    lab.wait("both see the channel", |c| {
        c.iter().all(|c| {
            let mut channels = c.state.channels.values().flatten();
            channels.any(|channel| channel.id == voice)
        })
    });
    for client in &mut lab.clients {
        assert!(!client.state.world_offered(), "not without a voice room");
        let join = client.state.join_voice(&voice);
        client.send(join);
    }
    lab.wait("voice admission and the server's announcement", |c| {
        c.iter().all(|c| {
            let voice = c.state.voice.as_ref();
            voice.is_some_and(|v| v.phase == VoicePhase::Connected) && c.state.world_offered()
        })
    });
    let looks = [3, 4].map(Appearance::random);
    for (client, look) in lab.clients.iter_mut().zip(looks) {
        client.state.world_look = look;
        let enter = client.state.enter_world();
        assert_eq!(enter.len(), 1);
        client.send(enter);
    }
    lab.wait(
        "both are in and see each other as they chose to look",
        |c| {
            let sees = |i: usize| c[i].other().is_some_and(|o| o.look == looks[1 - i]);
            sees(0) && sees(1)
        },
    );
    let can_remove = lab.clients.each_ref().map(|c| {
        let world = c.state.world.as_ref();
        world.is_some_and(|w| w.can_remove)
    });
    assert_eq!(can_remove, [true, false], "the owner moderates");

    // Both walk at once, for real seconds, through the plaza.
    let start = lab.clients.each_ref().map(|c| c.place().unwrap());
    lab.clients[0].walking = Vec2::new(-1.0, 0.0);
    lab.clients[1].walking = Vec2::new(0.6, 0.8);
    let walked = Instant::now();
    while walked.elapsed() < Duration::from_secs(4) {
        lab.step();
    }
    for client in &mut lab.clients {
        client.walking = Vec2::new(0.0, 0.0);
    }
    lab.wait("both end where the other one sees them", |c| {
        let agree = |i: usize| c[i].other().map(|o| o.at) == c[1 - i].place();
        agree(0) && agree(1)
    });
    for (i, client) in lab.clients.iter().enumerate() {
        let to = client.place().unwrap();
        let far = (to.x - start[i].x).hypot(to.z - start[i].z);
        println!("client {i}: {far:.2} m, {} corrections", client.jumps);
        assert!(far > 3.0, "client {i} walked only {far}");
        assert_eq!(client.jumps, 0, "the server never disagreed");
    }

    let hat = Appearance::random(77);
    lab.clients[0].act(WorldCommand::Look(hat));
    lab.clients[0].act(WorldCommand::Emote(Emote::Dance));
    lab.wait("a new look and a dance arrive", |c| {
        let other = c[1].other();
        other.is_some_and(|o| o.look == hat && o.emote == Emote::Dance)
    });

    let id = |c: &Client| c.other().unwrap().user_id.clone();
    let owner = id(&lab.clients[1]);
    let member = id(&lab.clients[0]);
    let notice = |c: &Client| c.state.world.as_ref().and_then(|w| w.notice);
    lab.clients[1].act(WorldCommand::Report {
        user_id: owner.clone(),
        reason: Reason::Other,
    });
    lab.wait("a report is accepted", |c| {
        notice(&c[1]) == Some(WorldNotice::Reported)
    });
    lab.clients[1].act(WorldCommand::Remove { user_id: owner });
    lab.wait("a member cannot remove the owner", |c| {
        notice(&c[1]) == Some(WorldNotice::Failed) && c[0].state.world.is_some()
    });
    lab.clients[0].act(WorldCommand::Remove { user_id: member });
    lab.wait("the owner removes the member", |c| {
        c[1].state.world.is_none()
            && c[1].state.world_notice == Some(WorldNotice::Removed)
            && c[0].other().is_none()
    });
    let again = lab.clients[1].state.enter_world();
    lab.clients[1].send(again);
    lab.wait("who was removed cannot come straight back", |c| {
        !c[1].state.world_joining && c[1].state.world_notice == Some(WorldNotice::Removed)
    });
    let leave = lab.clients[0].state.leave_voice();
    lab.clients[0].send(leave);
    assert!(lab.clients[0].state.world.is_none());
    for client in lab.clients {
        client.runtime.shutdown().expect("clean shutdown");
    }
}
