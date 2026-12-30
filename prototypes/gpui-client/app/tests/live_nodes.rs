//! A voice room that lives on another server than the one a client is connected to: two REAL
//! Bridge servers with one database, and between them and the second client what the load balancer
//! does (`haproxy/haproxy.cfg`): `bridgeNode` in the address chooses the server. The sound goes
//! from a microphone to a speaker, both virtual (`scripts/audio-fixture.sh`). Run explicitly with
//! `BRIDGE_G6_URL` and `BRIDGE_G6_NODE2_URL` pointing to a disposable loopback lab whose second
//! server is called `bridge-2`.

use std::{
    env,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use bridge_gpui_client::{
    backend::{BackendLink, Credentials, NetworkRuntime, start_network},
    state::{AppState, Command, ConnState, VoicePhase},
    video::VideoTiles,
};
use bridge_net::{Api, random_id};
use bridge_voice::{
    AudioSink, AudioSource, ToneSource,
    audio::FRAME,
    devices::{SpeakerSink, VoiceControls},
};
use tokio::{
    net::{TcpListener, TcpStream},
    task::AbortHandle,
};

/// The connections to the second server that are open.
type Open = Arc<Mutex<Vec<AbortHandle>>>;

/// Sends whoever names `bridge-2` there, and everybody else to the first server.
async fn route(listener: TcpListener, first: String, second: String, open: Open) {
    while let Ok((mut client, _)) = listener.accept().await {
        let (first, second, kept) = (first.clone(), second.clone(), open.clone());
        let mut head = [0; 2048];
        let task = tokio::spawn(async move {
            let read = client.peek(&mut head).await.unwrap_or_default();
            let line = String::from_utf8_lossy(&head[..read]);
            let line = line.lines().next().unwrap_or_default().to_string();
            let to = match line.contains("bridgeNode=bridge-2") {
                true => second,
                false => first,
            };
            if let Ok(mut server) = TcpStream::connect(&to).await {
                let _ = tokio::io::copy_bidirectional(&mut client, &mut server).await;
            }
            line
        });
        kept.lock().unwrap().push(task.abort_handle());
    }
}

struct Client {
    state: AppState,
    link: BackendLink,
    runtime: NetworkRuntime,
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
        }
    }

    fn send(&self, commands: Vec<Command>) {
        for command in commands {
            self.link.commands.send(command).expect("command channel");
        }
    }

    fn pump(&mut self) {
        while let Ok(event) = self.link.events.try_recv() {
            let commands = self.state.apply(event);
            self.send(commands);
        }
    }

    fn choose(&mut self, input: bool, name: &str) {
        let devices = &self.state.audio_devices;
        let known = match input {
            true => &devices.inputs,
            false => &devices.outputs,
        };
        let device = known.iter().find(|d| d.id.contains(name));
        let id = device.unwrap_or_else(|| panic!("{name}: {known:?}"));
        let commands = self.state.choose_audio_device(input, Some(id.id.clone()));
        self.send(commands);
    }

    fn connected(&self) -> bool {
        let voice = self.state.voice.as_ref();
        voice.is_some_and(|v| v.phase == VoicePhase::Connected)
    }

    fn hears(&self) -> bool {
        self.connected() && self.state.audio_levels.speaker > 5
    }
}

fn wait(clients: &mut [Client; 2], what: &str, ready: impl Fn(&Client, &Client) -> bool) {
    let start = Instant::now();
    while !ready(&clients[0], &clients[1]) {
        for client in clients.iter_mut() {
            client.pump();
        }
        if start.elapsed() > Duration::from_secs(20) {
            for Client { state: s, .. } in clients.iter() {
                eprintln!("{:?} {:?} {:?}", s.conn, s.voice, s.audio_levels);
            }
            panic!("timed out: {what}");
        }
        thread::sleep(Duration::from_millis(10));
    }
    println!("PASS {what} ({} ms)", start.elapsed().as_millis());
}

/// Speaks into `device` until `over`.
fn speak(device: &str, pitch: f32, over: Arc<AtomicBool>) -> thread::JoinHandle<()> {
    let id = format!("pulseaudio:{device}");
    thread::spawn(move || {
        let speaker = SpeakerSink::open(Some(&id), Arc::new(VoiceControls::default()));
        let speaker = speaker.expect("the virtual microphone");
        let mut tone = ToneSource::new(pitch, 9000.0);
        let mut pcm = [0; FRAME];
        let mut next = Instant::now();
        while !over.load(Ordering::Acquire) {
            tone.next_frame(&mut pcm);
            speaker.on_frame("tone", &pcm);
            next += Duration::from_millis(20);
            thread::sleep(next.saturating_duration_since(Instant::now()));
        }
        speaker.close();
    })
}

#[test]
fn a_room_on_another_server_is_entered_heard_and_entered_again() {
    let first = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    let second = env::var("BRIDGE_G6_NODE2_URL").expect("its second server");
    let address = |url: &str| {
        let at = url.strip_prefix("http://127.0.0.1:").expect("loopback");
        format!("127.0.0.1:{}", at.trim_end_matches('/'))
    };
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let listener = runtime.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
    let front = format!("http://{}", listener.local_addr().unwrap());
    let open = Open::default();
    runtime.spawn(route(
        listener,
        address(&first),
        address(&second),
        open.clone(),
    ));

    let (password, unique) = (random_id("N1test!"), random_id("n1"));
    let names = ["a", "b"].map(|n| format!("n{n}{}", &unique[3..13]));
    let api = Api::new(&first).unwrap();
    let (server, room) = runtime.block_on(async {
        let owner = api.register(&names[0], &password, "Bir").await.unwrap();
        let guest = api.register(&names[1], &password, "İki").await.unwrap();
        let server = api.create_server(&owner.token, "Düğümler").await.unwrap();
        let room = api
            .create_channel_of_kind(&owner.token, &server.id, "oda", "voice")
            .await
            .unwrap();
        let code = api.create_invite(&owner.token, &server.id).await.unwrap();
        api.use_invite(&guest.token, &code).await.unwrap();
        (server.id, room.id)
    });

    let mut both = [
        Client::connect(&second, &names[0], &password),
        Client::connect(&front, &names[1], &password),
    ];
    wait(&mut both, "both are online and see the room", |a, b| {
        [a, b].iter().all(|c| {
            let rooms = c.state.voice_channels(&server);
            c.state.conn == Some(ConnState::Online)
                && !c.state.audio_devices.inputs.is_empty()
                && rooms.iter().any(|c| c.id == room)
        })
    });
    let over = Arc::new(AtomicBool::new(false));
    let mut speaking = vec![];
    for (client, end) in both.iter_mut().zip(["a", "b"]) {
        client.choose(true, &format!("bridge_mic_{end}"));
        client.choose(false, &format!("bridge_spk_{end}"));
        let pitch = if end == "a" { 440. } else { 550. };
        speaking.push(speak(&format!("bridge_mic_{end}"), pitch, over.clone()));
    }
    let commands = both[0].state.join_voice(&room);
    both[0].send(commands);
    wait(&mut both, "the second server has the room", |a, _| {
        a.connected()
    });
    open.lock().unwrap().retain(|task| !task.is_finished());
    let usual = open.lock().unwrap().len();
    let commands = both[1].state.join_voice(&room);
    both[1].send(commands);
    wait(&mut both, "who is on the first one is let in", |_, b| {
        b.connected()
    });
    wait(&mut both, "they hear each other", |a, b| {
        a.hears() && b.hears()
    });
    let own: Vec<_> = open.lock().unwrap().drain(usual..).collect();
    assert!(!own.is_empty(), "over a connection of its own");

    // Only the room's connection breaks; the usual one stands.
    for connection in own {
        connection.abort();
    }
    wait(&mut both, "the loss is seen", |_, b| !b.connected());
    assert_eq!(both[1].state.conn, Some(ConnState::Online));
    wait(&mut both, "and the room entered again", |a, b| {
        a.hears() && b.hears()
    });

    let commands = both[1].state.leave_voice();
    both[1].send(commands);
    wait(&mut both, "leaving is heard on the other server", |a, _| {
        a.state.audio_levels.speaker == 0
    });
    over.store(true, Ordering::Release);
    for thread in speaking {
        thread.join().unwrap();
    }
    for client in both {
        client.runtime.shutdown().expect("clean shutdown");
    }
}
