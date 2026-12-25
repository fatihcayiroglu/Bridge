//! Two native clients against a REAL Bridge server: one makes a server, invites the other, and they
//! call each other. The sound goes from a microphone to a speaker, both virtual
//! (`scripts/audio-fixture.sh`). Run explicitly with `BRIDGE_G6_URL` pointing to a disposable
//! loopback lab.

use std::{
    env,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use bridge_gpui_client::{
    backend::{BackendLink, Credentials, NetworkRuntime, start_network},
    calls::Phase,
    i18n::{self, Msg},
    media::CaptureTarget,
    notes::Stage,
    social::{
        Ask, ChannelKind, GroupAsk, GroupWriting, SecurityStep, SecurityWords, SoundChange,
        StickerChange, Writing,
    },
    state::{AppState, Command, ConnState, Panel, SignIn, VoicePhase},
    video::VideoTiles,
};
use bridge_net::{Api, Channel, ChannelSetting, random_id};
use bridge_voice::{
    AudioSink, AudioSource, ToneSource,
    audio::FRAME,
    devices::{SpeakerSink, VoiceControls},
    video::VideoKind,
};

struct Client {
    user: String,
    state: AppState,
    link: BackendLink,
    runtime: NetworkRuntime,
    tiles: VideoTiles,
}

impl Client {
    fn connect(base: &str, username: &str, password: &str) -> Self {
        let credentials = Credentials {
            base_url: base.to_owned(),
            username: username.to_owned(),
            password: password.to_owned(),
        };
        let (tiles, _) = VideoTiles::new();
        let (link, runtime) =
            start_network(credentials, tiles.clone()).expect("start native network");
        Self {
            user: username.to_owned(),
            state: AppState::default(),
            link,
            runtime,
            tiles,
        }
    }

    #[track_caller]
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
    wait_all(clients, what, |all| ready(&all[0], &all[1]));
}

fn wait_all(clients: &mut [Client], what: &str, ready: impl Fn(&[Client]) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(15);
    // The news can be faster than the answer to the one who made the change.
    let busy = |c: &Client| {
        let s = &c.state.social;
        s.servers.changing()
            || s.groups.changing()
            || s.assets.changing()
            || s.bots.changing()
            || s.security.changing()
            || s.rules.list.loading
    };
    while clients.iter().any(busy) || !ready(clients) {
        if Instant::now() >= deadline {
            for Client { state: s, .. } in clients.iter() {
                eprintln!("{:?} {:?} {:?}", s.call, s.inbox.notice, s.last_error);
                eprintln!("  {:?} {:?}", s.capture_error, s.capture_status);
                eprintln!("  {:?} {:?}", s.audio_levels, s.social.servers);
                let channels = s.channels.values().flatten();
                let channels: Vec<_> = channels.map(|c| (&c.name, &c.topic)).collect();
                eprintln!("  {:?} {channels:?}", s.selected_server);
                let last = s
                    .current_log()
                    .and_then(|log| Some((log.rows.last()?, &log.meta)));
                let last = last.map(|(row, meta)| (row, meta.get(&row.id)));
                eprintln!("  {last:?} {:?}", s.social.assets);
                eprintln!("  {:?} {:?} {:?}", s.conn, s.sign_in, s.social.security);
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

/// Somebody who speaks into `device` until the end of the test. The tests run at the same time and
/// share devices: with one pitch for all, two speakers in opposite phase would be silence.
fn speak(device: &'static str, over: Arc<AtomicBool>) -> thread::JoinHandle<()> {
    static SPEAKERS: AtomicU32 = AtomicU32::new(0);
    let pitch = 440.0 + 70.0 * SPEAKERS.fetch_add(1, Ordering::Relaxed) as f32;
    thread::spawn(move || {
        let id = format!("pulseaudio:{device}");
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
    // Nothing is sent when it is the chosen one already.
    let commands = client.state.choose_audio_device(input, Some(id));
    client.send(commands);
}

/// Accounts with these names, and a client for each.
fn people<const N: usize>(names: [&str; N]) -> ([Client; N], [String; N], String) {
    let base = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    assert!(base.starts_with("http://127.0.0.1:") || base.starts_with("http://localhost:"));
    let password = random_id("C1test!");
    let unique = random_id("c1");
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let api = Api::new(&base).unwrap();
    let mut index = 0;
    let made = names.map(|shown| {
        let user = format!("c{index}{}", &unique[3..13]);
        index += 1;
        let session = runtime.block_on(api.register(&user, &password, shown));
        (user, session.unwrap().user.id)
    });
    let clients = made
        .each_ref()
        .map(|(user, _)| Client::connect(&base, user, &password));
    (clients, made.map(|(_, id)| id), password)
}

fn online(all: &[Client]) -> bool {
    all.iter().all(|c| {
        c.state.conn == Some(ConnState::Online) && !c.state.audio_devices.inputs.is_empty()
    })
}

/// Pictures that came from somebody else.
fn pictures(client: &Client) -> u64 {
    let all = client.tiles.producers().into_iter();
    let theirs = all.filter(|(id, ..)| !id.starts_with('~'));
    theirs.map(|(.., count)| count).sum()
}

fn in_call(client: &Client) -> usize {
    let call = client.state.call.as_ref();
    let call = call.filter(|call| call.phase == Phase::Active);
    let group = call.and_then(|call| call.group.as_ref());
    let people = group.into_iter().flat_map(|group| &group.people);
    people.filter(|person| person.connected).count()
}

/// The camera is virtual as well (`BRIDGE_FIXTURE_CAMERA=1`).
#[test]
fn three_people_see_and_hear_each_other_in_a_group() {
    let (mut clients, ids, _) = people(["Bir", "İki", "Üç"]);
    let all = &mut clients[..];
    wait_all(all, "three are online", online);
    for client in all.iter_mut() {
        choose(client, true, "bridge_mic_b");
        choose(client, false, "bridge_spk_b");
    }
    choose(&mut all[0], true, "bridge_mic_a");
    let over = Arc::new(AtomicBool::new(false));
    let speaking = speak("bridge_mic_a", over.clone());
    all[0].act(|s| s.create_group("Ekip", &ids[1..]));
    wait_all(all, "all of them have the group", |all| {
        all.iter().all(|c| {
            let mut convs = c.state.inbox.convs.iter();
            convs.any(|conv| conv.title == "Ekip")
        })
    });
    for client in all.iter_mut() {
        let convs = &client.state.inbox.convs;
        let key = convs
            .iter()
            .find(|c| c.title == "Ekip")
            .unwrap()
            .key
            .clone();
        // It is open already for the one who made it.
        let open = client.state.select_conversation(&key);
        client.send(open);
    }

    all[0].act(|s| s.start_call(true));
    wait_all(all, "it rings for the others", |all| {
        let rings = |c: &Client| c.phase() == Some(Phase::Incoming);
        all[0].phase() == Some(Phase::Active) && all[1..].iter().all(rings)
    });
    let group = all[1].state.call.as_ref().unwrap().group.as_ref();
    assert_eq!(group.unwrap().name, "Ekip");
    all[1].act(|s| s.accept_call());
    wait_all(all, "two are connected", |all| {
        in_call(&all[0]) == 1 && in_call(&all[1]) == 1
    });
    all[2].act(|s| s.accept_call());
    wait_all(all, "everybody with everybody", |all| {
        all.iter().all(|c| in_call(c) == 2)
    });
    wait_all(all, "who called is heard and seen by both", |all| {
        let there = |c: &Client| c.state.audio_levels.speaker > 5 && pictures(c) > 10;
        all[0].state.capture_status.camera && all[1..].iter().all(there)
    });
    let shown = all[1].tiles.producers();
    assert_eq!((shown[0].1, shown[0].2), (VideoKind::Camera, (640, 480)));
    let own = all[0].tiles.producers();
    assert!(own.iter().any(|(id, ..)| id.starts_with('~')), "a preview");
    assert!(!all[1].state.capture_status.camera, "nobody else is shown");
    assert_eq!(pictures(&all[0]), 0);

    all[1].act(|s| s.show_in_call(Some(CaptureTarget::AnyCamera.into())));
    wait_all(all, "another one is seen too", |all| pictures(&all[0]) > 10);
    all[0].act(|s| s.show_in_call(None));
    wait_all(all, "the first camera is off", |all| {
        let own = all[0].tiles.producers();
        !all[0].state.capture_status.camera && !own.iter().any(|(id, ..)| id.starts_with('~'))
    });

    all[0].act(|s| s.toggle_push_to_talk());
    let heard = |c: &Client| c.state.audio_levels.speaker > 5;
    wait_all(all, "push to talk: silent until the key", |all| {
        all[1..].iter().all(|c| c.state.audio_levels.speaker == 0)
    });
    all[0].act(|s| s.talk_key(true));
    wait_all(all, "the key is held: heard", |all| {
        all[1..].iter().all(heard)
    });
    all[0].act(|s| s.talk_key(false));
    wait_all(all, "let go: silent", |all| {
        all[1..].iter().all(|c| c.state.audio_levels.speaker == 0)
    });

    all[0].act(|s| s.end_call());
    wait_all(all, "the others go on without the first", |all| {
        all[0].phase().is_none() && all[1..].iter().all(|c| in_call(c) == 1)
    });
    let before = pictures(&all[2]);
    wait_all(all, "and still see each other", |all| {
        pictures(&all[2]) > before + 10
    });
    all[0].act(|s| s.start_call(false));
    wait_all(all, "calling again joins the same call", |all| {
        all.iter().all(|c| in_call(c) == 2)
    });
    all[1].act(|s| s.end_call());
    wait_all(all, "two are left", |all| in_call(&all[0]) == 1);
    managed(all, &ids);
    all[0].act(|s| s.end_call());
    wait_all(all, "all have left", |all| {
        all.iter().all(|c| c.phase().is_none())
    });
    over.store(true, Ordering::Release);
    speaking.join().unwrap();
    for client in clients {
        client.runtime.shutdown().expect("clean shutdown");
    }
}

/// The group changes while the first and the third are in its call.
fn managed(all: &mut [Client], ids: &[String; 3]) {
    let title = |c: &Client| {
        c.state
            .open_group()
            .map(|g| (g.name.clone(), g.members.len()))
    };
    all[0].state.write_group(Some(GroupWriting::Rename));
    all[0].act(|s| s.submit_group("Takım", "🎲"));
    wait_all(all, "everybody sees the new name", |all| {
        all.iter().all(|c| title(c) == Some(("Takım".into(), 3)))
    });
    let third = GroupAsk::Remove(ids[2].clone());
    all[0].state.ask_group(Some(third));
    all[0].act(|s| s.answer_group());
    wait_all(
        all,
        "who is removed is out of the call and the group",
        |all| all[2].phase().is_none() && title(&all[2]).is_none() && in_call(&all[0]) == 0,
    );
    assert!(all[2].noticed(Msg::GroupCallRemoved));
    wait_all(all, "the others see who is left", |all| {
        all[..2]
            .iter()
            .all(|c| title(c) == Some(("Takım".into(), 2)))
    });
    all[1].state.ask_group(Some(GroupAsk::Delete));
    assert!(all[1].state.group_question().is_none(), "not the owner");
    all[1].state.ask_group(Some(GroupAsk::Leave));
    all[1].act(|s| s.answer_group());
    wait_all(all, "one left", |all| {
        title(&all[1]).is_none() && title(&all[0]) == Some(("Takım".into(), 1))
    });
}

#[test]
fn two_people_share_a_server_and_call_each_other() {
    let (mut clients, ids, password) = people(["Arayan", "Aranan"]);
    let both = &mut clients;
    wait_all(both, "both are online", online);
    servers(both);
    calls(both, &ids[1]);
    voice_messages(both, &ids);
    assets(both);
    stage(both);
    bots(both);
    settings(both, &password);
    profile(both);
    for client in clients {
        client.runtime.shutdown().expect("clean shutdown");
    }
}

/// The code an authenticator app shows for `key`, `later` steps of half a minute from now.
fn code(key: &str, later: u32) -> String {
    const CODE: &str = r#"
const [key, later] = process.argv.slice(1);
const bits = [...key].map(c => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
const bytes = Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2)));
const step = Buffer.alloc(8);
step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + Number(later)));
const mac = require('crypto').createHmac('sha1', bytes).update(step).digest();
const at = mac[19] & 15;
console.log(String((mac.readUInt32BE(at) & 0x7fffffff) % 1e6).padStart(6, '0'));
"#;
    let node = std::process::Command::new("node")
        .args(["-e", CODE, key, &later.to_string()])
        .output()
        .expect("node");
    String::from_utf8(node.stdout).unwrap().trim().to_owned()
}

/// With `ACCESS_TOKEN_TTL` of the lab at some seconds, the token ends many times over.
#[test]
fn an_account_stays_signed_in_is_secured_and_ends() {
    let ([mut one], _, password) = people(["Hesap"]);
    let all = std::slice::from_mut(&mut one);
    let is_online = |c: &[Client]| c[0].state.conn == Some(ConnState::Online);
    wait_all(all, "the account is online", is_online);
    // Over the whole life of several tokens the connection never drops.
    let until = Instant::now() + Duration::from_secs(25);
    while Instant::now() < until {
        all[0].pump();
        assert_eq!(all[0].state.conn, Some(ConnState::Online));
        thread::sleep(Duration::from_millis(20));
    }
    println!("PASS the connection outlives its token");

    let words = |password: &str, new: &str, code: String| SecurityWords {
        password: password.into(),
        new: new.into(),
        repeat: new.into(),
        code,
        text: String::new(),
    };
    let step = |all: &mut [Client], step: SecurityStep, words: SecurityWords| {
        all[0].state.step_security(Some(step));
        all[0].act(|s| s.submit_security(words));
    };
    all[0].state.toggle_panel(Panel::Security);
    all[0].act(|s| s.open_security(0));
    wait_all(all, "the security of the account is read", |c| {
        c[0].state.social.security.list.items.is_some()
    });
    let new = random_id("Yeni1!");
    step(
        all,
        SecurityStep::Password,
        words("yanlis", &new, "".into()),
    );
    wait_all(all, "a wrong password is refused", |c| {
        c[0].state.social.security.refused.is_some()
    });
    step(
        all,
        SecurityStep::Password,
        words(&password, &new, "".into()),
    );
    wait_all(
        all,
        "the password is changed and the session goes on",
        |c| c[0].noticed(Msg::PasswordChanged) && is_online(c),
    );
    step(all, SecurityStep::TwoFactorOn, words(&new, "", "".into()));
    wait_all(all, "the server gives a key and its picture", |c| {
        let enrolment = c[0].state.social.security.enrolment.as_ref();
        enrolment.is_some_and(|e| e.picture.is_some())
    });
    let key = &all[0].state.social.security.enrolment;
    let key = key.as_ref().unwrap().secret.clone();
    all[0].act(|s| s.submit_security(words("", "", code(&key, 0))));
    wait_all(all, "a second factor is on, with backup codes", |c| {
        let security = &c[0].state.social.security;
        security.two_factor() && security.codes.is_some() && is_online(c)
    });
    let codes = all[0].state.social.security.codes.take().unwrap();

    // Out, and in again with the second factor, in the same window.
    all[0].send(vec![Command::SignOut]);
    wait_all(all, "signed out", |c| {
        c[0].state.sign_in == SignIn::Credentials { error: None } && c[0].state.me.is_none()
    });
    let user = all[0].user.clone();
    let sign_in = |all: &mut [Client], code: &str| {
        let command = all[0].state.submit_sign_in(&user, &new).unwrap();
        all[0].send(vec![command]);
        wait_all(all, "a code is asked for", |c| {
            matches!(c[0].state.sign_in, SignIn::TwoFactor { .. })
        });
        let command = all[0].state.submit_two_factor(code).unwrap();
        all[0].send(vec![command]);
        wait_all(all, "signed in again", |c| {
            c[0].state.sign_in == SignIn::SignedIn && is_online(c)
        });
    };
    sign_in(all, codes[0].expose());

    all[0].state.toggle_panel(Panel::Security);
    all[0].act(|s| s.open_security(0));
    wait_all(all, "a backup code is used up", |c| {
        let page = c[0].state.social.security.list.items.as_ref();
        page.is_some_and(|p| p.two_factor.backup_remaining as usize == codes.len() - 1)
    });
    // Ended everywhere: this window asks again.
    step(all, SecurityStep::Everywhere, SecurityWords::default());
    let out = |c: &[Client]| {
        matches!(c[0].state.sign_in, SignIn::Credentials { .. }) && c[0].state.me.is_none()
    };
    wait_all(all, "signed out everywhere", out);
    sign_in(all, codes[1].expose());

    all[0].state.toggle_panel(Panel::Security);
    all[0].act(|s| s.open_security(0));
    wait_all(all, "the account is read again", |c| {
        c[0].state.social.security.two_factor()
    });
    let proof = codes[2].expose().to_owned();
    step(all, SecurityStep::DeleteAccount, words(&new, "", proof));
    wait_all(all, "the account is gone", out);
    let command = all[0].state.submit_sign_in(&user, &new).unwrap();
    all[0].send(vec![command]);
    wait_all(all, "nobody signs in to it", |c| {
        matches!(&c[0].state.sign_in, SignIn::Credentials { error: Some(_) })
    });
    one.runtime.shutdown().expect("clean shutdown");
}

/// Sent by the first and heard by the second: to a person, then in a channel.
fn voice_messages(both: &mut [Client; 2], ids: &[String; 2]) {
    let over = Arc::new(AtomicBool::new(false));
    let speaking = speak("bridge_mic_a", over.clone());
    let server = both[0].state.selected_server.clone().unwrap();
    let channel = both[0].state.text_channels(&server)[0].id.clone();
    for in_channel in [false, true] {
        if in_channel {
            for client in both.iter_mut() {
                let open = client.state.select_channel(&channel);
                client.send(open);
            }
        } else {
            both[0].act(|s| s.open_dm(&ids[1]));
            both[1].act(|s| s.open_dm(&ids[0]));
        }
        wait(both, "a voice message can be recorded", |a, b| {
            let loaded = |c: &Client| c.state.current_log().is_some_and(|log| log.loaded);
            a.state.voice_message_to().is_some() && loaded(a) && loaded(b)
        });
        both[0].act(|s| s.record_note());
        wait(both, "a second and a half is recorded", |a, _| {
            let draft = a.state.notes.draft.as_ref();
            let long = Duration::from_millis(1500);
            draft.is_some_and(|draft| match draft.stage {
                Stage::Recording { length, level } => length > long && level > 0.1,
                _ => false,
            })
        });
        both[0].act(|s| s.send_note());
        let voice = |c: &Client| {
            let log = c.state.current_log()?;
            let row = log.rows.last()?;
            let meta = log.meta.get(&row.id)?;
            let info = c.state.notes.info(&row.id, meta)?.clone();
            Some((row.id.clone(), meta.attachment.clone()?, info))
        };
        wait(
            both,
            "both have it, with its length and waveform",
            |a, b| {
                let full = |c| voice(c).is_some_and(|(_, _, info)| info.seconds >= 1);
                a.state.notes.draft.is_none() && full(a) && full(b)
            },
        );
        let (message, file, info) = voice(&both[1]).unwrap();
        assert!(file.is_sound());
        let loud = info.bars.iter().filter(|bar| **bar > 40).count();
        assert!(loud > 32, "{info:?}");
        both[1].act(|s| s.play_note(&message));
        wait(both, "it is played", |_, b| {
            let playing = b.state.notes.playing.as_ref();
            playing.is_some_and(|p| p.length.is_some() && p.at > Duration::from_millis(500))
        });
        both[1].act(|s| s.play_note(&message));
        let paused = both[1].state.notes.playing.clone().unwrap();
        assert!(paused.paused);
        both[1].act(|s| s.play_note(&message));
        assert!(both[1].state.notes.playing.as_ref().unwrap().at >= paused.at);
        wait(both, "and goes on to its end", |_, b| {
            b.state.notes.playing.is_none()
        });
        assert_eq!(both[1].state.notes.unplayable, None);
    }
    over.store(true, Ordering::Release);
    speaking.join().unwrap();
}

/// A valid one-pixel PNG.
const PIXEL: &[u8] = &[
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0,
    1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 13, 0x49, 0x44, 0x41, 0x54,
    0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0, 0x1f, 0, 5, 0, 1, 0xff, 0x89, 0x99, 0x3d, 0x1d, 0, 0,
    0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
];

/// Half a second of a tone, 8 kHz, one channel.
fn wav() -> Vec<u8> {
    let sample = |n: u32| (f64::from(n) * 0.345).sin() * 9000.0;
    let sound: Vec<u8> = (0..4000)
        .flat_map(|n| (sample(n) as i16).to_le_bytes())
        .collect();
    let mut file = b"RIFF".to_vec();
    file.extend((36 + sound.len() as u32).to_le_bytes());
    file.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
    file.extend(8000u32.to_le_bytes());
    file.extend(16000u32.to_le_bytes());
    file.extend(b"\x02\0\x10\0data");
    file.extend((sound.len() as u32).to_le_bytes());
    file.extend(sound);
    file
}

/// Stickers, the pictures of the server and its owner, and the soundboard in a voice channel.
/// What anything on the network can send to the server.
fn post(method: &str, path: &str, token: &str, body: &str) -> String {
    use std::io::{Read, Write};
    let base = env::var("BRIDGE_G6_URL").unwrap();
    let host = base.trim_start_matches("http://").trim_end_matches('/');
    let mut stream = std::net::TcpStream::connect(host).unwrap();
    let size = body.len();
    let head = format!(
        "{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\
         Authorization: Bot {token}\r\nContent-Type: application/json\r\n\
         Content-Length: {size}\r\n\r\n{body}"
    );
    stream.write_all(head.as_bytes()).unwrap();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).unwrap();
    answer.lines().next().unwrap_or_default().to_string()
}

/// A bot is made and has a command, and a webhook writes into the channel.
fn bots(both: &mut [Client; 2]) {
    use bridge_gpui_client::social::{BotChange, BotWriting};
    for client in both.iter_mut() {
        client.state.toggle_panel(Panel::Bots);
        client.act(|s| s.open_bots(1_000_000));
    }
    let page = |c: &Client| {
        let list = &c.state.social.bots.list;
        list.items.clone().filter(|_| !list.loading)
    };
    wait(both, "the bots are read", |a, b| {
        page(a).is_some() && page(b).is_some()
    });
    let secret = |c: &Client| {
        let secret = c.state.social.bots.secret.as_ref();
        secret.map(|s| s.expose().to_string())
    };
    both[0].state.write_bot(Some(BotWriting::Bot));
    both[0].act(|s| s.submit_bot("Zar botu", "zar atar"));
    wait(both, "a bot is made and has a token", |a, _| {
        secret(a).is_some() && page(a).is_some_and(|p| p.own.len() == 1)
    });
    let token = secret(&both[0]).unwrap();
    let command = r#"{"commands":[{"name":"zar","description":"Zar at","usage":"6"}]}"#;
    let path = "/api/v1/bots/me/slash-commands";
    let answer = post("PATCH", path, &token, command);
    assert!(answer.contains(" 200 "), "{answer}");
    both[0].act(|s| s.open_bots(2_000_000));
    wait(both, "its command is listed", |a, _| {
        page(a).is_some_and(|p| p.commands.len() == 1 && p.commands[0].name == "zar")
    });
    let other = page(&both[1]).unwrap();
    assert!(other.own.is_empty() && other.commands.is_empty(), "no role");

    let id = page(&both[0]).unwrap().own[0].id.clone();
    let renew = BotChange::NewToken(id.clone());
    assert!(both[0].state.change_bots(renew.clone()).is_empty(), "asked");
    both[0].act(|s| s.change_bots(renew));
    wait(both, "it has another token", |a, _| {
        secret(a).is_some_and(|now| now != token)
    });
    let answer = post("PATCH", path, &token, command);
    assert!(answer.contains(" 401 "), "the last one: {answer}");
    let publish = BotChange::Publish {
        id: id.clone(),
        on: true,
    };
    both[0].act(|s| s.change_bots(publish));
    wait(both, "it is public", |a, _| {
        page(a).is_some_and(|p| p.own[0].public)
    });

    both[0].state.write_bot(Some(BotWriting::Hook));
    both[0].act(|s| s.submit_bot("Derleme", ""));
    wait(both, "a webhook is made", |a, _| {
        secret(a).is_some_and(|s| s.contains("/webhooks/"))
            && page(a).is_some_and(|p| p.hooks.len() == 1)
    });
    let address = secret(&both[0]).unwrap();
    let at = address.find("/api/").unwrap();
    let answer = post("POST", &address[at..], "", r#"{"content":"derleme bitti"}"#);
    assert!(answer.contains(" 200 "), "{answer}");
    wait(both, "its message is there for both", |a, b| {
        [a, b].into_iter().all(|c| {
            let row = c.state.current_log().and_then(|log| log.rows.last());
            row.is_some_and(|row| row.content == "derleme bitti" && row.author == "Derleme")
        })
    });
    let hook = page(&both[0]).unwrap().hooks[0].id.clone();

    // Another program is told about events; nothing is sent to it here.
    both[0].state.write_bot(Some(BotWriting::Feed(None)));
    both[0].state.toggle_feed_event("message:new");
    both[0].state.toggle_feed_event("channel:deleted");
    both[0].act(|s| s.submit_feed("CI", "http://127.0.0.1:1/x", ""));
    wait(both, "an inner address is refused", |a, _| {
        a.state.social.bots.refused.is_some() && page(a).is_some()
    });
    both[0].act(|s| s.submit_feed("CI", "https://example.com/gizli", "anahtar"));
    wait(both, "a program is told", |a, _| {
        page(a).is_some_and(|p| p.feeds.len() == 1 && p.feeds[0].enabled)
    });
    let feed = page(&both[0]).unwrap().feeds[0].clone();
    assert_eq!(feed.events, ["channel:deleted"]);
    let off = BotChange::Feed {
        id: Some(feed.id.clone()),
        draft: bridge_net::FeedDraft {
            enabled: Some(false),
            ..Default::default()
        },
    };
    both[0].act(|s| s.change_bots(off));
    wait(both, "it is off", |a, _| {
        page(a).is_some_and(|p| !p.feeds[0].enabled)
    });
    let gone = BotChange::DeleteFeed(feed.id);
    assert!(both[0].state.change_bots(gone.clone()).is_empty(), "asked");
    both[0].act(|s| s.change_bots(gone));
    wait(both, "it is gone", |a, _| {
        page(a).is_some_and(|p| p.feeds.is_empty())
    });
    for gone in [BotChange::DeleteHook(hook), BotChange::Delete(id)] {
        assert!(both[0].state.change_bots(gone.clone()).is_empty(), "asked");
        both[0].act(|s| s.change_bots(gone));
        wait(both, "one is deleted", |a, _| page(a).is_some());
    }
    let left = page(&both[0]).unwrap();
    assert!(left.own.is_empty() && left.hooks.is_empty());
    for client in both.iter_mut() {
        client.state.toggle_panel(Panel::Bots);
    }
}

/// The first one speaks to the second, who listens without a microphone until called up.
fn stage(both: &mut [Client; 2]) {
    use bridge_gpui_client::stage::Act;
    let server = both[0].state.selected_server.clone().unwrap();
    both[0]
        .state
        .write_server(Some(Writing::Channel(ChannelKind::Stage)));
    both[0].act(|s| s.submit_server("panel", ""));
    let room = |c: &Client| {
        let rooms = c.state.voice_channels(&server);
        let stage = rooms.iter().find(|c| c.kind == "stage");
        stage.map(|c| c.id.clone())
    };
    wait(both, "both see the stage", |a, b| {
        room(a).is_some() && room(b).is_some()
    });
    let id = room(&both[0]).unwrap();
    choose(&mut both[0], true, "bridge_mic_a");
    let over = Arc::new(AtomicBool::new(false));
    let speaking = speak("bridge_mic_a", over.clone());
    for client in both.iter_mut() {
        client.act(|s| s.join_voice(&id));
    }
    let connected = |c: &Client, speaks: bool| {
        let voice = c.state.voice.as_ref();
        c.state.speaks_on_stage() == Some(speaks)
            && voice.is_some_and(|v| v.phase == VoicePhase::Connected)
    };
    wait(both, "both listen", |a, b| {
        connected(a, false) && connected(b, false)
    });
    let at = |c: &Client| c.state.stage.clone().unwrap();
    assert!(at(&both[0]).manages && !at(&both[1]).manages);
    both[0].act(|s| s.act_on_stage(Act::Speak(true)));
    wait(both, "the owner speaks, muted", |a, b| {
        let speakers = at(b).room.speakers;
        connected(a, true) && speakers.len() == 1 && speakers[0].muted
    });
    let before = both[1].state.voice.as_ref().unwrap().received_rtp;
    both[0].act(|s| s.toggle_mute());
    wait(both, "the audience hears the speaker", |_, b| {
        let speaker = &at(b).room.speakers[0];
        let voice = b.state.voice.as_ref().unwrap();
        speaker.speaking && !speaker.muted && voice.received_rtp > before + 20
    });
    assert_eq!(both[1].state.voice.as_ref().unwrap().sent_frames, 0);

    both[1].act(|s| s.act_on_stage(Act::Hand(true)));
    wait(both, "a hand is raised", |a, _| {
        at(a).room.listeners.iter().any(|p| p.hand_raised)
    });
    let other = at(&both[0]).room.listeners[0].user_id.clone();
    both[0].act(|s| s.act_on_stage(Act::Promote(other.clone())));
    wait(both, "and that person speaks too", |_, b| {
        connected(b, true)
    });
    both[0].act(|s| s.act_on_stage(Act::Topic("Yeni sürüm".into())));
    wait(both, "the topic is seen", |a, b| {
        !at(a).busy && at(b).room.topic == "Yeni sürüm"
    });
    both[0].act(|s| s.act_on_stage(Act::Live(true)));
    wait(both, "it is live", |a, b| !at(a).busy && at(b).room.live);
    both[0].act(|s| s.act_on_stage(Act::Demote(other)));
    wait(both, "that person listens again", |_, b| {
        connected(b, false)
    });
    both[1].act(|s| s.leave_voice());
    wait(both, "and leaves", |a, _| at(a).room.listeners.is_empty());
    both[0].act(|s| s.leave_voice());
    over.store(true, Ordering::Release);
    speaking.join().unwrap();
}

fn assets(both: &mut [Client; 2]) {
    let folder = env::temp_dir().join(random_id("assets"));
    std::fs::create_dir(&folder).unwrap();
    let (picture, sound) = (folder.join("gülen 花.png"), folder.join("çan.wav"));
    std::fs::write(&picture, PIXEL).unwrap();
    std::fs::write(&sound, wav()).unwrap();

    for client in both.iter_mut() {
        client.state.toggle_panel(Panel::Stickers);
    }
    wait(both, "there are no stickers yet", |a, b| {
        let empty = |c: &Client| {
            let packs = c.state.social.assets.packs.items.as_ref();
            packs.is_some_and(Vec::is_empty)
        };
        empty(a) && empty(b)
    });
    both[0].act(|s| s.create_pack("Yüzler".into(), vec![picture.clone()]));
    wait(both, "a pack is made, called what its file is", |a, _| {
        let packs = a.state.social.assets.packs.items.iter().flatten();
        let named = |p: &bridge_net::StickerPack| p.stickers[0].name == "gülen 花";
        packs.last().is_some_and(named)
    });
    let pack = both[0].state.social.assets.packs.items.as_ref().unwrap()[0].clone();
    let sticker = pack.stickers[0].id.clone();
    both[0].act(|s| {
        s.change_stickers(StickerChange::Rename {
            pack: pack.id.clone(),
            sticker: sticker.clone(),
            name: "gülücük".into(),
        })
    });
    wait(both, "it has another name", |a, _| {
        let packs = a.state.social.assets.packs.items.as_ref().unwrap();
        packs[0].stickers[0].name == "gülücük"
    });
    both[0].act(|s| s.send_sticker(&pack.id, &sticker));
    wait(both, "both have the sticker and its picture", |a, b| {
        let has = |c: &Client| {
            let log = c.state.current_log()?;
            let sticker = log.meta.get(&log.rows.last()?.id)?.sticker.as_ref()?;
            Some(sticker.name == "gülücük" && c.state.has_picture(&sticker.url))
        };
        has(a) == Some(true) && has(b) == Some(true)
    });
    let server = both[1].state.selected_server.clone().unwrap();
    both[0].act(|s| s.change_stickers(StickerChange::Delete(pack.id.clone())));

    both[0].act(|s| s.server_picture(Some(picture.clone())));
    wait(both, "the server has a picture", |a, _| {
        let url = a.state.open_server().and_then(|s| s.icon_url.as_ref());
        url.is_some_and(|url| a.state.has_picture(url))
    });
    both[0].act(|s| s.server_picture(None));
    wait(both, "and no longer", |a, _| {
        a.state.open_server().is_some_and(|s| s.icon_url.is_none())
    });
    both[0].act(|s| s.own_picture(Some(picture)));
    let mine = |c: &Client| c.state.me.as_ref().unwrap().avatar_url.clone();
    wait(both, "a person has a picture", |a, _| {
        mine(a).is_some_and(|url| a.state.has_picture(&url))
    });
    both[0].act(|s| s.own_picture(None));
    wait(both, "and no longer", |a, _| mine(a).is_none());

    let rooms = both[0].state.voice_channels(&server);
    let room = rooms[0].id.clone();
    for client in both.iter_mut() {
        client.state.toggle_panel(Panel::Sounds);
        client.act(|s| s.open_assets(1_000_000));
        client.act(|s| s.join_voice(&room));
    }
    wait(
        both,
        "both are in the voice channel with the sounds",
        |a, b| {
            let there = |c: &Client| {
                let voice = c.state.voice.as_ref();
                voice.is_some_and(|v| v.phase == VoicePhase::Connected)
                    && c.state.social.assets.sounds.items.is_some()
            };
            there(a) && there(b)
        },
    );
    both[0].act(|s| s.change_sounds(SoundChange::Create(sound)));
    let bell = |c: &Client| {
        let mut sounds = c.state.social.assets.sounds.items.iter().flatten();
        sounds.find(|s| s.name == "çan").map(|s| s.id.clone())
    };
    wait(both, "both see the new sound", |a, b| {
        bell(a).is_some() && bell(b).is_some()
    });
    let id = bell(&both[0]).unwrap();
    both[0].act(|s| s.play_sound(&id, 0));
    wait(both, "the other one is told who played it", |_, b| {
        let notice = b.state.inbox.notice.as_deref().unwrap_or_default();
        notice.contains("çan") && b.state.social.assets.players.len() == 1
    });
    both[1].act(|s| {
        s.change_sounds(SoundChange::Favorite {
            id: id.clone(),
            on: true,
        })
    });
    wait(both, "it is a favorite", |_, b| {
        let mut sounds = b.state.social.assets.sounds.items.iter().flatten();
        sounds.any(|s| s.id == id && s.favorite)
    });
    both[0].act(|s| s.change_sounds(SoundChange::Delete(id.clone())));
    wait(both, "it is gone for both", |a, b| {
        bell(a).is_none() && bell(b).is_none()
    });
    for client in both.iter_mut() {
        client.act(|s| s.leave_voice());
    }
    let silent = i18n::t(Msg::SoundSilent);
    let notice = both[1].state.inbox.notice.clone().unwrap_or_default();
    assert!(!notice.contains(silent), "{notice}");
    std::fs::remove_dir_all(folder).unwrap();
}

fn servers(both: &mut [Client; 2]) {
    both[0].state.write_server(Some(Writing::Server));
    both[0].act(|s| s.submit_server("Ev", ""));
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
    both[0].act(|s| s.submit_server("lobi", ""));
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
    both[1].act(|s| s.submit_server(&link, ""));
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

    both[0].act(|s| s.start_call(false));
    wait(both, "it rings on both sides", |a, b| {
        a.phase() == Some(Phase::Ringing) && b.phase() == Some(Phase::Incoming)
    });
    assert_eq!(both[1].state.call.as_ref().unwrap().name, "Arayan");
    both[1].act(|s| s.end_call());
    wait(both, "a declined call is over and said", |a, b| {
        a.phase().is_none() && b.phase().is_none() && a.noticed(Msg::CallDeclined)
    });

    both[0].act(|s| s.start_call(false));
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
    both[0].act(|s| s.start_call(false));
    wait(both, "it rings a third time", |_, b| {
        b.phase() == Some(Phase::Incoming)
    });
    both[0].act(|s| s.end_call());
    wait(both, "the ringing stops", |a, b| {
        a.phase().is_none() && b.phase().is_none()
    });

    over.store(true, Ordering::Release);
    speaking.join().unwrap();
}

fn channel<'a>(client: &'a Client, name: &str) -> Option<&'a Channel> {
    let server = client.state.selected_server.as_ref()?;
    let mut channels = client.state.channels.get(server)?.iter();
    channels.find(|channel| channel.name == name)
}

/// Yes to the question on screen; the password too, when the server asks for it.
fn delete(both: &mut [Client; 2], password: &str, what: &str, gone: impl Fn(&Client) -> bool) {
    both[0].act(|s| s.answer_server());
    let asked = |c: &Client| {
        let moderation = c.state.moderation.as_ref();
        moderation.is_some_and(|m| m.step_up_prompt.is_some())
    };
    wait(both, "the server answered", |a, _| asked(a) || gone(a));
    if asked(&both[0]) {
        println!("PASS the password is asked for: {what}");
        both[0].act(|s| s.submit_step_up(password));
    }
    wait(both, what, |a, _| gone(a) && !asked(a));
}

fn settings(both: &mut [Client; 2], password: &str) {
    let server = both[0].state.selected_server.clone().unwrap();
    let members = both[1].state.channels[&server].clone();
    let first = members.iter().find(|c| c.kind == "text").unwrap();
    assert!(both[1].state.edit_channel(&first.id).is_empty());
    assert!(both[1].state.edited_channel().is_none(), "not for a member");

    both[0].state.rename_server();
    both[0].act(|s| s.submit_server("Yeni ev", ""));
    wait(both, "both see the server's new name", |a, b| {
        [a, b].map(|c| c.state.open_server().is_some_and(|s| s.name == "Yeni ev")) == [true; 2]
    });
    both[0].act(|s| s.edit_channel(&first.id));
    both[0].act(|s| s.set_channel(ChannelSetting::Slow(30)));
    wait(both, "messages are slowed down", |a, _| {
        a.state.slow_mode() == Some(30)
    });
    both[0].act(|s| s.submit_server("sohbet", "her şey"));
    wait(both, "both see the new name and topic", |a, b| {
        let named = |c| channel(c, "sohbet").is_some_and(|c| c.topic.as_deref() == Some("her şey"));
        named(a) && named(b)
    });

    arranged(both, &first.id);

    let lobby = channel(&both[0], "lobi").unwrap().id.clone();
    both[0].state.ask_server(Some(Ask::DeleteChannel(lobby)));
    let gone = |c: &Client| channel(c, "lobi").is_none();
    delete(both, password, "a channel is deleted", gone);
    wait(both, "for the other one too", |_, b| gone(b));

    both[1].state.ask_server(Some(Ask::DeleteServer));
    assert!(
        both[1].state.server_question().is_none(),
        "not for a member"
    );
    both[1].state.ask_server(Some(Ask::Leave));
    both[1].act(|s| s.answer_server());
    wait(both, "the member left", |_, b| b.state.servers.is_empty());
    both[0].state.ask_server(Some(Ask::DeleteServer));
    let gone = |c: &Client| c.state.servers.is_empty();
    delete(both, password, "the server is deleted", gone);
}

/// Categories, order, settings and rules of channels, as the other person sees them.
fn arranged(both: &mut [Client; 2], first: &str) {
    both[0]
        .state
        .write_server(Some(Writing::Channel(ChannelKind::Text)));
    both[0].act(|s| s.submit_server("ikinci", ""));
    wait(both, "a second channel", |_, b| {
        channel(b, "ikinci").is_some()
    });
    for (name, count) in [("oyunlar", 1), ("işler", 2)] {
        both[0].state.write_server(Some(Writing::Category));
        both[0].act(|s| s.submit_server(name, ""));
        wait(both, "a category is made", |a, b| {
            [a, b].map(|c| c.state.open_categories().len()) == [count; 2]
        });
    }
    let games = both[0].state.open_categories()[0].id.clone();
    let id = games.clone();
    both[0].act(|s| s.move_category(&id, false));
    wait(both, "categories change places", |_, b| {
        b.state.open_categories().last().is_some_and(|c| c.id == id)
    });
    let texts = |c: &Client| {
        let server = c.state.selected_server.clone().unwrap();
        let texts = c.state.text_channels(&server).into_iter();
        texts
            .map(|c| (c.name.clone(), c.section.clone()))
            .collect::<Vec<_>>()
    };
    let (none, second) = (String::new, "ikinci".to_string());
    let id = channel(&both[0], &second).unwrap().id.clone();
    both[0].act(|s| s.move_channel(&id, true));
    wait(both, "channels change places", |a, b| {
        // The one who moved it reads the list again as well.
        let places = [(second.clone(), none()), ("sohbet".into(), none())];
        texts(a) == places && texts(b) == places
    });
    both[0].act(|s| s.edit_channel(&id));
    both[0].act(|s| s.set_channel(ChannelSetting::Category(Some(games.clone()))));
    wait(both, "a channel is in a category", |a, b| {
        [a, b].map(|c| texts(c).last().is_some_and(|c| c.1 == "OYUNLAR")) == [true; 2]
    });
    both[0].act(|s| s.set_channel(ChannelSetting::AgeLimit(true)));
    wait(both, "a channel has an age limit", |a, b| {
        [a, b].map(|c| channel(c, &second).is_some_and(|c| c.age_limited())) == [true; 2]
    });

    both[0].act(|s| s.edit_channel(first));
    wait(both, "the rules are read", |a, _| {
        !a.state.channel_rules().is_empty()
    });
    both[0].act(|s| s.set_rule(1, Some(false)));
    wait(both, "the channel is hidden from the other one", |a, b| {
        channel(a, "sohbet").is_some() && channel(b, "sohbet").is_none()
    });
    assert_eq!(both[0].state.channel_rules()[0].2, Some(false));
    both[0].act(|s| s.set_rule(1, None));
    wait(both, "and comes back", |_, b| {
        channel(b, "sohbet").is_some()
    });

    both[0].state.write_server(None);
    both[0].state.ask_server(Some(Ask::DeleteCategory(games)));
    both[0].act(|s| s.answer_server());
    wait(
        both,
        "a category is deleted and its channel stays",
        |_, b| texts(b).iter().all(|(_, section)| section.is_empty()) && texts(b).len() == 2,
    );
}

fn profile(both: &mut [Client; 2]) {
    both[0].act(|s| s.open_profile());
    both[0].act(|s| s.save_profile("Yeni ad", "selam", "o"));
    wait(both, "the name is changed", |a, _| {
        a.state.me.as_ref().unwrap().display_name == "Yeni ad" && !a.state.social.profile.changing()
    });
    both[0].act(|s| s.choose_presence("dnd"));
    wait(both, "do not disturb", |a, _| {
        a.state.own_presence() == "dnd" && !a.state.social.profile.changing()
    });
    both[0].act(|s| s.save_status_text("kahve"));
    wait(both, "with words", |a, _| {
        let me = &a.state.me.as_ref().unwrap().extra;
        me["statusText"] == "kahve" && a.state.own_presence() == "dnd"
    });
    both[0].act(|s| s.choose_dm_from("friends"));
    wait(both, "only friends may write", |a, _| {
        a.state.own_dm_from() == "friends" && !a.state.social.profile.changing()
    });
    both[0].act(|s| s.toggle_presence_hidden());
    wait(both, "hidden", |a, _| a.state.own_presence_hidden());
    assert_eq!(both[0].state.social.profile.refused, None);
}
