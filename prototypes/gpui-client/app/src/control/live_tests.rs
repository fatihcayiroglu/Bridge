//! The whole of Controller Pass over a REAL Bridge server and mediasoup into a REAL X11 window of
//! another process: both workers as the client runs them, a shared screen, encrypted input through
//! the media server. Ignored by default. It needs `BRIDGE_DEV_URL` (an isolated server started with
//! `CONTROLLER_PASS_ENABLED=true`), `DISPLAY` (a private Xvfb, never a desktop
//! in use, and no `WAYLAND_DISPLAY` or `XDG_SESSION_TYPE`), `xdotool`,
//! and `BRIDGE_CTL_GAME`: the `x11` test program of `bridge-game-input`, whose window is the game.

use std::{
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use bridge_controller_pass::GameInput;
use bridge_net::{Api, Realtime, RealtimeEvent, Session, random_id};
use bridge_voice::{
    MeterSink, SilenceSource, VoiceSession,
    video::{I420Frame, VideoKind, VideoSink, pattern::PatternSource},
};
use tokio::sync::{mpsc, watch};

use super::{
    ControlCommand as C, ControlUi, HostUi as H, Notice, ViewerUi as V,
    net::SfuNet,
    worker::{Inputs, ThisMachine, run_control},
};
use crate::{
    state::NetEvent,
    voice::{JoinVoice, room_of},
};

const T: Duration = Duration::from_secs(20);

struct Game {
    process: Child,
    input: ChildStdin,
    lines: Arc<Mutex<Vec<String>>>,
}

impl Game {
    fn start() -> Self {
        let program = std::env::var("BRIDGE_CTL_GAME").expect("BRIDGE_CTL_GAME");
        let mut process = Command::new(program)
            .args(["--exact", "window_process", "--nocapture"])
            .env("GAME_INPUT_WINDOW", "100,100")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let lines = Arc::new(Mutex::new(Vec::new()));
        let (out, seen) = (process.stdout.take().unwrap(), lines.clone());
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if let Some(event) = line.strip_prefix("@ ") {
                    seen.lock().unwrap().push(event.to_owned());
                }
            }
        });
        Self {
            input: process.stdin.take().unwrap(),
            process,
            lines,
        }
    }

    fn count(&self, line: &str) -> usize {
        let lines = self.lines.lock().unwrap();
        lines.iter().filter(|l| *l == line).count()
    }

    async fn wait(&self, line: &str, times: usize) {
        let end = Instant::now() + T;
        while self.count(line) < times {
            let lines = self.lines.lock().unwrap().clone();
            assert!(Instant::now() < end, "{line} x{times} in {lines:?}");
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }
}

impl Drop for Game {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

/// The client always watches; the server tells only those who do when a share ends.
struct Watching;
impl VideoSink for Watching {
    fn on_video_frame(&self, _: &str, _: VideoKind, _: &I420Frame) {}
}

struct Party {
    id: String,
    voice: Arc<VoiceSession>,
    commands: mpsc::UnboundedSender<C>,
    ui: mpsc::UnboundedReceiver<NetEvent>,
    now: ControlUi,
}

impl Party {
    async fn new(base: &str, account: &Session, channel: &str, server: &str) -> Self {
        let (rt, mut events) = Realtime::connect(base, &account.token, T).await.unwrap();
        let rt = Arc::new(rt);
        let voice = VoiceSession::join(
            rt.clone(),
            channel,
            Some(server),
            Box::new(SilenceSource),
            Arc::new(MeterSink::default()),
        )
        .await
        .unwrap();
        voice.attach_video(Arc::new(Watching)).await.unwrap();
        let (room, rooms) = watch::channel(None);
        let (control, control_events) = mpsc::unbounded_channel();
        let (commands, requests) = mpsc::unbounded_channel();
        let (ui_tx, ui) = mpsc::unbounded_channel();
        let session = voice.clone();
        tokio::spawn(async move {
            while let Some(ev) = events.recv().await {
                if let RealtimeEvent::Other { event, payload } = ev {
                    if event.starts_with("controlpass:") {
                        let _ = control.send((event, payload));
                    } else {
                        let _ = session.handle_event(&event, &payload).await;
                    }
                }
            }
        });
        let request = JoinVoice {
            attempt: 1,
            server_id: server.to_owned(),
            channel_id: channel.to_owned(),
            bitrate: None,
            listen: false,
        };
        let session = Arc::downgrade(&voice);
        tokio::spawn(async move {
            while let Some(session) = session.upgrade() {
                let now = Some(room_of(&request, 1, &session.stats()));
                room.send_if_modified(|r| std::mem::replace(r, now.clone()) != now);
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        });
        let inputs = Inputs {
            room: rooms,
            events: control_events,
            commands: requests,
        };
        let id = account.user.id.clone();
        let net = Arc::new(SfuNet(crate::voice::MediaSocket::new(rt)));
        tokio::spawn(run_control(net, ThisMachine, id.clone(), inputs, ui_tx));
        Self {
            id,
            voice,
            commands,
            ui,
            now: ControlUi::default(),
        }
    }

    fn send(&self, command: C) {
        self.commands.send(command).unwrap();
    }

    async fn until(&mut self, what: &str, ok: impl Fn(&ControlUi) -> bool) {
        let end = tokio::time::Instant::now() + T;
        while !ok(&self.now) {
            match tokio::time::timeout_at(end, self.ui.recv()).await {
                Ok(Some(NetEvent::Control { ui, .. })) => self.now = ui,
                other => panic!("{what}: {other:?}, last {:?}", self.now),
            }
        }
    }
}

/// From the request to running control. Returns the grant.
async fn control(alice: &mut Party, bob: &mut Party) -> String {
    let host_id = alice.id.clone();
    bob.until("Alice shares", |ui| {
        ui.can_ask
            .iter()
            .any(|p| p.id == host_id && p.name == "Alice Live")
    })
    .await;
    bob.send(C::Ask { host_id });
    alice
        .until("asked", |ui| {
            matches!(&ui.host, H::Asked { games, viewer, .. }
                if !games.is_empty() && viewer.name == "Bob Live")
        })
        .await;
    let H::Asked {
        request_id, games, ..
    } = &alice.now.host
    else {
        unreachable!()
    };
    assert_eq!(games.len(), 1);
    alice.send(C::Approve {
        request_id: request_id.clone(),
        game: games[0].clone(),
        minutes: 1,
    });
    bob.until("code", |ui| matches!(ui.viewer, V::Compare(_)))
        .await;
    alice
        .until(
            "code",
            |ui| matches!(&ui.host, H::Compare { pass, .. } if pass.code.is_some()),
        )
        .await;
    let (H::Compare { pass: a, .. }, V::Compare(b)) = (&alice.now.host, &bob.now.viewer) else {
        unreachable!()
    };
    assert_eq!(a.code, b.code);
    let grant_id = a.grant_id.clone();
    for party in [&*alice, &*bob] {
        party.send(C::CodeMatches {
            grant_id: grant_id.clone(),
        });
    }
    alice
        .until("active", |ui| matches!(ui.host, H::Active { .. }))
        .await;
    bob.until("active", |ui| matches!(ui.viewer, V::Active(_)))
        .await;
    grant_id
}

fn w(pressed: bool) -> C {
    C::Input(GameInput::Key {
        code: "KeyW".into(),
        pressed,
    })
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real server and a private X display; see the module documentation"]
async fn a_friend_plays_in_a_real_window_until_stopped() {
    let base = std::env::var("BRIDGE_DEV_URL").expect("BRIDGE_DEV_URL");
    let api = Api::new(&base).unwrap();
    let mut accounts = Vec::new();
    for display in ["Alice Live", "Bob Live"] {
        let user = format!("gpui_ctl_{}", &random_id("x")[2..12]);
        let password = format!("Gv-{}!", &random_id("p")[2..18]);
        let session = api.register(&user, &password, display).await;
        accounts.push(session.expect("register"));
    }
    let [a, b] = &accounts[..] else {
        unreachable!()
    };
    let server = api.create_server(&a.token, "Control live").await.unwrap();
    let channel = api
        .create_channel_of_kind(&a.token, &server.id, "voice", "voice")
        .await
        .unwrap()
        .id;
    let code = api.create_invite(&a.token, &server.id).await.unwrap();
    api.use_invite(&b.token, &code).await.unwrap();
    let mut game = Game::start();
    game.wait("ready", 1).await;
    writeln!(game.input, "focus").unwrap();
    game.wait("focus", 1).await;

    let mut alice = Party::new(&base, a, &channel, &server.id).await;
    let mut bob = Party::new(&base, b, &channel, &server.id).await;
    alice
        .voice
        .start_video(
            VideoKind::Screen,
            Box::new(PatternSource::new(320, 180, 10)),
        )
        .await
        .expect("share the screen");

    // X11 key code of W.
    const DOWN: &str = "+key 25";
    const UP: &str = "-key 25";
    let grant_id = control(&mut alice, &mut bob).await;
    let mut ms = Vec::new();
    for i in 1..=20 {
        for (command, line) in [(w(true), DOWN), (w(false), UP)] {
            let at = Instant::now();
            bob.send(command);
            game.wait(line, i).await;
            ms.push(at.elapsed().as_secs_f64() * 1_000.0);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    ms.sort_by(f64::total_cmp);
    eprintln!(
        "CONTROL_UI_EVIDENCE events=40 key_to_window_ms p50={:.1} max={:.1}",
        ms[20], ms[39]
    );

    // Revoked while a key is held: the window sees it released.
    bob.send(w(true));
    game.wait(DOWN, 21).await;
    alice.send(C::End { grant_id });
    game.wait(UP, 21).await;
    bob.until("told", |ui| ui.notice == Some(Notice::EndedByOther))
        .await;

    // The person at the computer presses the real stop key.
    control(&mut alice, &mut bob).await;
    bob.send(w(true));
    game.wait(DOWN, 22).await;
    let at = Instant::now();
    let keys = Command::new("xdotool")
        .args(["keydown", "ctrl", "keydown", "alt", "keydown", "s"])
        .status()
        .unwrap();
    assert!(keys.success());
    game.wait(UP, 22).await;
    eprintln!(
        "CONTROL_UI_EVIDENCE stop_key_to_release_ms={:.1} (with starting xdotool)",
        at.elapsed().as_secs_f64() * 1_000.0
    );
    let keys = Command::new("xdotool")
        .args(["keyup", "s", "keyup", "alt", "keyup", "ctrl"])
        .status()
        .unwrap();
    assert!(keys.success());
    alice.until("stopped", |ui| ui.host == H::Stopped).await;
    bob.until("ended", |ui| ui.viewer == V::Idle).await;
    bob.send(w(true));
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(game.count(DOWN), 22, "input after the stop");

    // Ending the share ends it as well.
    alice.send(C::AllowAgain);
    alice.until("idle", |ui| ui.host == H::Idle).await;
    control(&mut alice, &mut bob).await;
    alice.voice.stop_video(VideoKind::Screen).await.unwrap();
    alice
        .until("ended", |ui| ui.notice == Some(Notice::ShareEnded))
        .await;
    bob.until("ended", |ui| ui.viewer == V::Idle && ui.can_ask.is_empty())
        .await;
    bob.voice.leave().await;
    alice.voice.leave().await;
}
