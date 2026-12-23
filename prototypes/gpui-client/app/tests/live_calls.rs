//! Two native clients against a REAL Bridge server: one makes a server, invites the other, and they
//! call each other. The sound goes from a microphone to a speaker, both virtual
//! (`scripts/audio-fixture.sh`). Run explicitly with `BRIDGE_G6_URL` pointing to a disposable
//! loopback lab.

use std::{
    env,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use bridge_gpui_client::{
    backend::{BackendLink, Credentials, NetworkRuntime, start_network},
    calls::Phase,
    i18n::{self, Msg},
    social::{ChannelKind, Writing},
    state::{AppState, Command, ConnState},
    video::VideoTiles,
};
use bridge_net::{Api, random_id};
use bridge_voice::{
    AudioSink, AudioSource, ToneSource,
    audio::FRAME,
    devices::{SpeakerSink, VoiceControls},
};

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

    fn act(&mut self, action: impl FnOnce(&mut AppState) -> Vec<Command>) {
        let commands = action(&mut self.state);
        assert!(!commands.is_empty(), "the state offers this action");
        self.send(commands);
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
        let due = self.state.social_due();
        self.send(due);
    }

    fn phase(&self) -> Option<Phase> {
        self.state.call.as_ref().map(|call| call.phase)
    }

    fn noticed(&self, msg: Msg) -> bool {
        let notice = self.state.inbox.notice.as_deref();
        notice.is_some_and(|text| text.starts_with(i18n::t(msg)))
    }
}

fn wait(clients: &mut [Client; 2], what: &str, ready: impl Fn(&Client, &Client) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !ready(&clients[0], &clients[1]) {
        if Instant::now() >= deadline {
            for Client { state: s, .. } in clients.iter() {
                eprintln!("{:?} {:?} {:?}", s.call, s.inbox.notice, s.last_error);
                eprintln!("  {:?} {:?}", s.audio_levels, s.social.servers);
            }
            panic!("timed out: {what}");
        }
        for client in clients.iter_mut() {
            client.pump();
        }
        thread::sleep(Duration::from_millis(10));
    }
    println!("PASS {what}");
}

/// Somebody who speaks into `device` until the end of the test.
fn speak(device: &'static str, over: Arc<AtomicBool>) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let id = format!("pulseaudio:{device}");
        let speaker = SpeakerSink::open(Some(&id), Arc::new(VoiceControls::default()));
        let speaker = speaker.expect("the virtual microphone");
        let mut tone = ToneSource::new(440.0, 9000.0);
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

fn choose(client: &mut Client, input: bool, name: &str) {
    let devices = &client.state.audio_devices;
    let known = if input {
        &devices.inputs
    } else {
        &devices.outputs
    };
    let device = known.iter().find(|d| d.id.contains(name));
    let id = device
        .unwrap_or_else(|| panic!("{name}: {known:?}"))
        .id
        .clone();
    client.act(|s| s.choose_audio_device(input, Some(id)));
}

#[test]
fn two_people_share_a_server_and_call_each_other() {
    let base = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    assert!(base.starts_with("http://127.0.0.1:") || base.starts_with("http://localhost:"));
    let password = random_id("C1test!");
    let unique = random_id("c1");
    let names = ["c1a", "c1b"].map(|prefix| format!("{prefix}{}", &unique[3..13]));
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let ids = runtime.block_on(async {
        let api = Api::new(&base).unwrap();
        let mut ids = vec![];
        for (name, shown) in names.iter().zip(["Arayan", "Aranan"]) {
            let session = api.register(name, &password, shown).await.unwrap();
            ids.push(session.user.id);
        }
        ids
    });
    let mut clients = names
        .each_ref()
        .map(|name| Client::connect(&base, name, &password));
    let both = &mut clients;
    wait(both, "both are online", |a, b| {
        [a, b].iter().all(|c| {
            c.state.conn == Some(ConnState::Online) && !c.state.audio_devices.inputs.is_empty()
        })
    });
    servers(both);
    calls(both, &ids[1]);
    for client in clients {
        client.runtime.shutdown().expect("clean shutdown");
    }
}

fn servers(both: &mut [Client; 2]) {
    both[0].state.write_server(Some(Writing::Server));
    both[0].act(|s| s.submit_server("Ev"));
    wait(
        both,
        "the new server is open and its channel loaded",
        |a, _| {
            let open = a.state.selected_server.as_ref();
            let named = |id| a.state.servers.iter().any(|s| s.id == id && s.name == "Ev");
            open.is_some_and(|id| named(id.as_str())) && a.state.selected_channel.is_some()
        },
    );
    wait(both, "its owner may add channels", |a, _| {
        a.state.may_create_channels()
    });
    assert!(!both[0].state.may_leave_server(), "the owner stays");
    let voice = Writing::Channel(ChannelKind::Voice);
    both[0].state.write_server(Some(voice));
    both[0].act(|s| s.submit_server("lobi"));
    let server = both[0].state.selected_server.clone().unwrap();
    wait(both, "a voice channel is made", |a, _| {
        let rooms = a.state.voice_channels(&server);
        rooms.iter().any(|c| c.name == "lobi")
    });
    both[0].act(|s| s.invite_people());
    wait(both, "there is a link", |a, _| {
        a.state.invite_link().is_some()
    });
    let link = both[0].state.invite_link().unwrap().to_string();
    both[1].state.write_server(Some(Writing::Invite));
    both[1].act(|s| s.submit_server(&link));
    wait(both, "the other one joined with it", |_, b| {
        b.state.selected_server.as_ref() == Some(&server) && b.state.selected_channel.is_some()
    });
    assert!(!both[1].state.may_create_channels());
}

fn calls(both: &mut [Client; 2], other: &str) {
    for (client, mic, speaker) in [
        (0, "bridge_mic_a", "bridge_spk_a"),
        (1, "bridge_mic_b", "bridge_spk_b"),
    ] {
        choose(&mut both[client], true, mic);
        choose(&mut both[client], false, speaker);
    }
    let over = Arc::new(AtomicBool::new(false));
    // Only one of them speaks: what the other hears comes through the call.
    let speaking = speak("bridge_mic_a", over.clone());
    both[0].act(|s| s.open_dm(other));
    wait(both, "a direct conversation can call", |a, _| {
        a.state.callable().is_some()
    });

    both[0].act(|s| s.start_call());
    wait(both, "it rings on both sides", |a, b| {
        a.phase() == Some(Phase::Ringing) && b.phase() == Some(Phase::Incoming)
    });
    assert_eq!(both[1].state.call.as_ref().unwrap().name, "Arayan");
    both[1].act(|s| s.end_call());
    wait(both, "a declined call is over and said", |a, b| {
        a.phase().is_none() && b.phase().is_none() && a.noticed(Msg::CallDeclined)
    });

    both[0].act(|s| s.start_call());
    wait(both, "it rings again", |_, b| {
        b.phase() == Some(Phase::Incoming)
    });
    both[1].act(|s| s.accept_call());
    wait(both, "they are connected", |a, b| {
        a.phase() == Some(Phase::Active) && b.phase() == Some(Phase::Active)
    });
    wait(both, "the one who is silent hears the other", |a, b| {
        a.state.audio_levels.mic > 5 && b.state.audio_levels.speaker > 5
    });
    assert_eq!(both[0].state.audio_levels.speaker, 0, "nobody speaks there");
    both[0].act(|s| s.toggle_mute());
    wait(both, "muted, nothing arrives", |_, b| {
        b.state.audio_levels.speaker == 0
    });
    both[0].act(|s| s.toggle_mute());
    wait(both, "and it comes back", |_, b| {
        b.state.audio_levels.speaker > 5
    });
    wait(both, "the time runs", |a, b| {
        a.state.call_seconds > 1 && b.state.call_seconds > 1
    });
    both[1].act(|s| s.end_call());
    wait(both, "hung up on both sides", |a, b| {
        a.phase().is_none() && b.phase().is_none() && a.noticed(Msg::CallEnded)
    });

    // Given up before it is answered.
    both[0].act(|s| s.start_call());
    wait(both, "it rings a third time", |_, b| {
        b.phase() == Some(Phase::Incoming)
    });
    both[0].act(|s| s.end_call());
    wait(both, "the ringing stops", |a, b| {
        a.phase().is_none() && b.phase().is_none()
    });

    // The one who leaves the server is still known, the server is not listed any more.
    both[1].state.ask_leave_server(true);
    let server = both[1].state.selected_server.clone();
    if server.is_some() {
        both[1].act(|s| s.leave_server());
        wait(both, "the server was left", |_, b| {
            b.state.servers.is_empty()
        });
    }
    over.store(true, Ordering::Release);
    speaking.join().unwrap();
}
