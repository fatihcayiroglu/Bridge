//! What the live tests of the social world share: native clients on a REAL Bridge server and SFU, all
//! through the client's own backend, in one voice channel. See `live_world.rs` for how to run them.

use std::{
    env, thread,
    time::{Duration, Instant},
};

use bridge_game_core::kit::Vec2;
use bridge_gpui_client::{
    backend::{BackendLink, Credentials, NetworkRuntime, start_network},
    state::{AppState, Command, ConnState, VoicePhase},
    video::VideoTiles,
    world::{WorldCommand, game::Held},
};
use bridge_net::{Api, random_id};

pub struct Client {
    pub state: AppState,
    pub link: BackendLink,
    pub runtime: NetworkRuntime,
    pub walking: Vec2,
    /// Position corrections by the server.
    pub jumps: usize,
}

impl Client {
    pub fn connect(base: &str, username: &str, password: &str) -> Self {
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

    pub fn send(&self, commands: Vec<Command>) {
        for command in commands {
            self.link.commands.send(command).expect("command channel");
        }
    }

    pub fn act(&self, command: WorldCommand) {
        self.send(self.state.world_command(command));
    }

    pub fn pump(&mut self, now: f64) {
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
            && let Some(command) = world.step(
                now,
                Held {
                    dir: walking,
                    jump: false,
                    action: false,
                },
            )
        {
            self.act(command);
        }
    }

    pub fn place(&self) -> Option<Vec2> {
        self.state.world.as_ref().map(|w| w.position())
    }

    pub fn other(&self) -> Option<&bridge_gpui_client::world::AvatarState> {
        self.state.world.as_ref()?.others().next()
    }
}

/// No detour: straight to the server.
pub fn direct(_: usize, base: &str) -> String {
    base.to_owned()
}

/// Where to walk now: along the lane at x = -8, which nothing stands in, then to the door.
pub fn towards(from: Vec2, door: Vec2) -> Vec2 {
    let to = if (from.z - door.z).abs() > 1.0 {
        Vec2::new(-8.0, door.z)
    } else {
        door
    };
    let axis = |d: f64| if d.abs() < 0.6 { 0.0 } else { d.signum() };
    match axis(to.x - from.x) {
        0.0 => Vec2::new(0.0, axis(to.z - from.z)),
        x => Vec2::new(x, 0.0),
    }
}

pub struct Lab<const N: usize> {
    pub clients: [Client; N],
    pub started: Instant,
}

impl<const N: usize> Lab<N> {
    pub fn step(&mut self) {
        let now = 1.0 + self.started.elapsed().as_secs_f64();
        for client in &mut self.clients {
            client.pump(now);
        }
        thread::sleep(Duration::from_millis(16));
    }

    pub fn wait(&mut self, phase: &str, ready: impl Fn(&[Client; N]) -> bool) {
        self.wait_for(phase, 20, ready);
    }

    pub fn wait_for(&mut self, phase: &str, secs: u64, ready: impl Fn(&[Client; N]) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(secs);
        while !ready(&self.clients) {
            assert!(
                Instant::now() < deadline,
                "timed out: {phase}; connections and voice {:?}",
                self.clients.each_ref().map(|c| (
                    &c.state.conn,
                    &c.state.last_error,
                    &c.state.voice
                ))
            );
            self.step();
        }
        println!("WORLD_PHASE_PASS {phase}");
    }
}

pub fn fixture(base: &str, names: &[String], password: &str) -> String {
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
        for name in &names[1..] {
            let guest = api.register(name, password, "Member").await.unwrap();
            let invite = api.create_invite(&host.token, &server.id).await.unwrap();
            api.use_invite(&guest.token, &invite).await.unwrap();
        }
        voice.id
    })
}

/// `N` people in one voice channel of a fresh server, the first of them its owner. `address` may
/// put something between a client and the server.
pub fn voice_room<const N: usize>(address: impl Fn(usize, &str) -> String) -> Lab<N> {
    let base = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    assert!(base.starts_with("http://127.0.0.1:") || base.starts_with("http://localhost:"));
    assert_eq!(env::var("BRIDGE_AUDIO_FIXTURE").as_deref(), Ok("1"));
    let unique = random_id("w3");
    let names: [String; N] = std::array::from_fn(|i| format!("w3{i}{}", &unique[3..13]));
    let password = random_id("W3test!");
    let voice = fixture(&base, &names, &password);
    // One after the other: the server refuses too many sign-ins at one moment.
    let clients = std::array::from_fn(|i| {
        let mut client = Client::connect(&address(i, &base), &names[i], &password);
        let deadline = Instant::now() + Duration::from_secs(20);
        while client.state.conn != Some(ConnState::Online) {
            assert!(
                Instant::now() < deadline,
                "{:?} {:?}",
                client.state.conn,
                client.state.last_error
            );
            client.pump(0.0);
            thread::sleep(Duration::from_millis(16));
        }
        client
    });
    let mut lab = Lab {
        clients,
        started: Instant::now(),
    };
    lab.wait("everyone sees the channel", |c| {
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
    lab
}
