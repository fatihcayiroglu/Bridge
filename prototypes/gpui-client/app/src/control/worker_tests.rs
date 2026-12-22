//! Two workers, a host's and a controller's, joined by a stand-in for the server that answers as
//! `server/socket/handlers/controller-pass.ts` does. The encryption, the permission session and the
//! injection rules are the real ones; the network, the media path and the operating system are not.

use std::sync::{
    Mutex,
    atomic::{AtomicBool, Ordering::SeqCst},
};

use bridge_controller_pass::MouseButton;
use bridge_game_input::Event;
use tokio::sync::Notify;

use super::{super::ViewerUi as V, ControlCommand as C, HostUi as H, *};

const ROOM: &str = "voice_1";
const LIMIT: Duration = Duration::from_secs(8);

#[derive(Default)]
struct Os {
    front: Option<GameTarget>,
    bridge: bool,
    sent: Vec<Event>,
    send_fails: bool,
    no_stop_key: bool,
    no_input: bool,
    on_stop: Option<Box<dyn FnOnce() + Send>>,
}

#[derive(Clone, Default)]
struct Fake(Arc<Mutex<Os>>);

struct Watching(Fake);
impl Drop for Watching {
    fn drop(&mut self) {
        self.0.0.lock().unwrap().on_stop = None;
    }
}

impl Backend for Fake {
    fn foreground(&mut self) -> Result<Option<GameTarget>, String> {
        Ok(self.0.lock().unwrap().front.clone())
    }
    fn bridge_in_front(&mut self) -> Result<bool, String> {
        Ok(self.0.lock().unwrap().bridge)
    }
    fn host_modifier_held(&mut self) -> Result<bool, String> {
        Ok(false)
    }
    fn pointer_on(&mut self, _: i64) -> Result<bool, String> {
        Ok(true)
    }
    fn send(&mut self, event: Event) -> Result<(), String> {
        let mut os = self.0.lock().unwrap();
        if os.send_fails {
            return Err("denied".into());
        }
        os.sent.push(event);
        Ok(())
    }
}

impl Machine for Fake {
    type Backend = Self;
    fn open(&mut self) -> Result<Self, String> {
        if self.0.lock().unwrap().no_input {
            return Err("no input here".into());
        }
        Ok(self.clone())
    }
    fn watch_stop(&mut self, on_stop: Box<dyn FnOnce() + Send>) -> Result<Box<dyn Send>, String> {
        let mut os = self.0.lock().unwrap();
        if os.no_stop_key {
            return Err("no stop key".into());
        }
        os.on_stop = Some(on_stop);
        Ok(Box::new(Watching(self.clone())))
    }
}

type Emitted = (&'static str, Value);

struct Net {
    emitted: mpsc::UnboundedSender<Emitted>,
    /// Network calls hang while set.
    stalled: AtomicBool,
    link_fails: AtomicBool,
    /// The controller's connection to the host's, as the media server would carry it.
    media: Arc<Media>,
}

#[derive(Default)]
struct Media {
    frames: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    attached: Notify,
}

impl ControlNet for Net {
    async fn emit(&self, event: &'static str, payload: Value) {
        if self.stalled.load(SeqCst) {
            pending::<()>().await;
        }
        let _ = self.emitted.send((event, payload));
    }

    async fn run_sender(
        &self,
        _: String,
        _: String,
        mut session: ViewerInput,
        started: Instant,
        ready: oneshot::Sender<()>,
        mut inputs: mpsc::Receiver<GameInput>,
    ) -> Result<(), String> {
        if self.link_fails.load(SeqCst) {
            return Err("refused".into());
        }
        while self.media.frames.lock().unwrap().is_none() {
            self.media.attached.notified().await;
        }
        let _ = ready.send(());
        while let Some(input) = inputs.recv().await {
            let clock = started.elapsed().as_millis() as u64;
            let frame = session.seal(&input, clock).map_err(|e| e.to_string())?;
            let to = self.media.frames.lock().unwrap().clone();
            if let Some(to) = to {
                let _ = to.send(frame).await;
            }
        }
        Ok(())
    }

    async fn run_receiver(
        &self,
        _: String,
        _: String,
        consume: oneshot::Receiver<Value>,
        frames: mpsc::Sender<Vec<u8>>,
    ) -> Result<(), String> {
        if consume.await.is_err() {
            return Ok(());
        }
        *self.media.frames.lock().unwrap() = Some(frames.clone());
        self.media.attached.notify_waiters();
        self.media.attached.notify_one();
        frames.closed().await;
        *self.media.frames.lock().unwrap() = None;
        Ok(())
    }
}

struct Client {
    os: Fake,
    net: Arc<Net>,
    room: watch::Sender<Option<Room>>,
    events: mpsc::UnboundedSender<(String, Value)>,
    commands: mpsc::UnboundedSender<ControlCommand>,
    ui: mpsc::UnboundedReceiver<NetEvent>,
    now: ControlUi,
    worker: tokio::task::JoinHandle<()>,
}

impl Client {
    fn start(me: &str, media: Arc<Media>, room: Room) -> (Self, mpsc::UnboundedReceiver<Emitted>) {
        let (emitted, sent) = mpsc::unbounded_channel();
        let net = Arc::new(Net {
            emitted,
            stalled: AtomicBool::new(false),
            link_fails: AtomicBool::new(false),
            media,
        });
        let os = Fake::default();
        let (room, rooms) = {
            let (tx, rx) = watch::channel(None);
            tx.send_replace(Some(room));
            (tx, rx)
        };
        let (events, event_rx) = mpsc::unbounded_channel();
        let (commands, command_rx) = mpsc::unbounded_channel();
        let (ui_tx, ui) = mpsc::unbounded_channel();
        let inputs = Inputs {
            room: rooms,
            events: event_rx,
            commands: command_rx,
        };
        let worker = tokio::spawn(run_control(
            net.clone(),
            os.clone(),
            me.to_owned(),
            inputs,
            ui_tx,
        ));
        let client = Self {
            os,
            net,
            room,
            events,
            commands,
            ui,
            now: ControlUi::default(),
            worker,
        };
        (client, sent)
    }

    fn send(&self, command: ControlCommand) {
        self.commands.send(command).unwrap();
    }

    fn change_room(&self, change: impl FnOnce(&mut Room)) {
        self.room.send_modify(|r| change(r.as_mut().unwrap()));
    }

    /// Waits until the published screen satisfies `ok`.
    async fn until(&mut self, what: &str, ok: impl Fn(&ControlUi) -> bool) {
        let end = tokio::time::Instant::now() + LIMIT;
        while !ok(&self.now) {
            match tokio::time::timeout_at(end, self.ui.recv()).await {
                Ok(Some(NetEvent::Control { ui, .. })) => self.now = ui,
                Ok(other) => panic!("{what}: {other:?}"),
                Err(_) => panic!("{what}: still {:?}", self.now),
            }
        }
    }

    /// Takes what is published within a moment, for "nothing happened" checks.
    async fn settle(&mut self) {
        tokio::time::sleep(Duration::from_millis(250)).await;
        while let Ok(NetEvent::Control { ui, .. }) = self.ui.try_recv() {
            self.now = ui;
        }
    }
}

fn game() -> GameTarget {
    GameTarget {
        process_id: 7,
        process_started: "100".into(),
        executable_path: "/games/game".into(),
    }
}

fn w_key(pressed: bool) -> GameInput {
    GameInput::Key {
        code: "KeyW".into(),
        pressed,
    }
}

/// What the stand-in server does out of the ordinary.
#[derive(Default)]
struct Faults {
    refuse_grant: AtomicBool,
    lose_key: AtomicBool,
    wrong_key: AtomicBool,
}

struct Rig {
    host: Client,
    viewer: Client,
    faults: Arc<Faults>,
    log: Arc<Mutex<Vec<(&'static str, Emitted)>>>,
}

fn room(other: &str, name: &str, sharing: bool) -> Room {
    Room {
        attempt: 1,
        generation: 1,
        channel_id: ROOM.into(),
        sharing,
        people: [(other.to_owned(), name.to_owned())].into(),
        screens: if sharing {
            [].into()
        } else {
            [other.to_owned()].into()
        },
    }
}

impl Rig {
    async fn new() -> Self {
        let media = Arc::new(Media::default());
        let (host, mut from_host) = Client::start("alice", media.clone(), room("bob", "Bob", true));
        let (viewer, mut from_viewer) = Client::start("bob", media, room("alice", "Alice", false));
        host.os.0.lock().unwrap().front = Some(game());
        let faults = Arc::new(Faults::default());
        let log = Arc::new(Mutex::new(Vec::new()));
        let (to_host, to_viewer) = (host.events.clone(), viewer.events.clone());
        let (f, l) = (faults.clone(), log.clone());
        tokio::spawn(async move {
            let host = |e: &str, v| drop(to_host.send((e.to_owned(), v)));
            let viewer = |e: &str, v| drop(to_viewer.send((e.to_owned(), v)));
            let mut recorded = None::<String>;
            loop {
                let (from, (event, p)) = tokio::select! {
                    Some(m) = from_host.recv() => ("host", m),
                    Some(m) = from_viewer.recv() => ("viewer", m),
                    else => break,
                };
                l.lock().unwrap().push((from, (event, p.clone())));
                assert_eq!(p["channelId"], ROOM);
                let grant = p["grantId"].as_str().map(str::to_owned);
                match event {
                    "controlpass:request" => host(
                        "controlpass:requested",
                        json!({ "channelId": ROOM, "requestId": p["requestId"], "viewerUserId": "bob",
                            "viewerSocketId": "sock_b", "hostSocketId": "sock_a",
                            "keyCommitment": p["keyCommitment"] }),
                    ),
                    "controlpass:reject" => viewer(
                        "controlpass:rejected",
                        json!({ "channelId": ROOM, "requestId": p["requestId"] }),
                    ),
                    "controlpass:grant" if f.refuse_grant.load(SeqCst) => host(
                        "controlpass:refused",
                        json!({ "channelId": ROOM, "requestId": p["requestId"], "code": "HOST_BUSY" }),
                    ),
                    "controlpass:grant" => {
                        recorded = grant;
                        host(
                            "controlpass:recorded",
                            json!({ "channelId": ROOM, "requestId": p["requestId"],
                                "grantId": p["grantId"], "expiresAt": 99 }),
                        );
                        viewer(
                            "controlpass:granted",
                            json!({ "channelId": ROOM, "requestId": p["requestId"],
                                "grantId": p["grantId"], "hostUserId": "alice",
                                "hostSocketId": "sock_a", "viewerSocketId": "sock_b",
                                "ttlMs": p["ttlMs"], "expiresAt": 99, "hostKey": p["hostKey"] }),
                        );
                    }
                    "controlpass:key" if f.lose_key.load(SeqCst) => {}
                    "controlpass:key" if grant == recorded => {
                        let key = if f.wrong_key.load(SeqCst) {
                            json!(ViewerInput::new().commitment())
                        } else {
                            p["viewerKey"].clone()
                        };
                        host(
                            "controlpass:key",
                            json!({ "channelId": ROOM, "grantId": grant, "viewerKey": key,
                                "clockMs": p["clockMs"], "expiresAt": 99 }),
                        );
                        host(
                            "controlpass:input-consume",
                            json!({ "channelId": ROOM, "grantId": grant }),
                        );
                    }
                    // Both are told, the one who ended it too.
                    "controlpass:end" if grant.is_some() && grant == recorded => {
                        recorded = None;
                        let ended =
                            json!({ "channelId": ROOM, "grantId": grant, "reason": "revoked" });
                        host("controlpass:ended", ended.clone());
                        viewer("controlpass:ended", ended);
                    }
                    "controlpass:state" if recorded.is_some() => viewer(
                        "controlpass:state",
                        json!({ "channelId": ROOM, "grantId": recorded, "paused": p["paused"] }),
                    ),
                    _ => {}
                }
            }
        });
        Self {
            host,
            viewer,
            faults,
            log,
        }
    }

    fn count(&self, from: &str, event: &str) -> usize {
        let log = self.log.lock().unwrap();
        log.iter()
            .filter(|(f, (e, _))| *f == from && *e == event)
            .count()
    }

    fn sent(&self) -> Vec<Event> {
        self.host.os.0.lock().unwrap().sent.clone()
    }

    /// How many keys and buttons the host's computer still holds down.
    fn held(&self) -> usize {
        let mut held = Vec::new();
        for event in self.sent() {
            if let Event::Set { control, pressed } = event {
                held.retain(|c| *c != control);
                if pressed {
                    held.push(control);
                }
            }
        }
        held.len()
    }

    async fn ask(&mut self) {
        self.viewer
            .until("can ask", |ui| ui.can_ask.iter().any(|p| p.id == "alice"))
            .await;
        self.viewer.send(C::Ask {
            host_id: "alice".into(),
        });
    }

    async fn asked(&mut self) -> String {
        self.ask().await;
        self.host
            .until("asked with the game", |ui| {
                matches!(&ui.host, H::Asked { games, viewer, .. }
                    if *games == [game()] && viewer.name == "Bob")
            })
            .await;
        match &self.host.now.host {
            H::Asked { request_id, .. } => request_id.clone(),
            other => panic!("{other:?}"),
        }
    }

    async fn approve(&mut self) {
        let request_id = self.asked().await;
        self.host.send(C::Approve {
            request_id,
            game: game(),
            minutes: 1,
        });
    }

    /// Both screens show a code; returns the grant.
    async fn compared(&mut self) -> String {
        self.approve().await;
        self.host
            .until(
                "host code",
                |ui| matches!(&ui.host, H::Compare { pass, .. } if pass.code.is_some()),
            )
            .await;
        self.viewer
            .until("viewer code", |ui| matches!(ui.viewer, V::Compare(_)))
            .await;
        let (H::Compare { pass: a, .. }, V::Compare(b)) =
            (&self.host.now.host, &self.viewer.now.viewer)
        else {
            unreachable!()
        };
        assert_eq!((&a.code, &a.grant_id), (&b.code, &b.grant_id));
        a.grant_id.clone()
    }

    async fn active(&mut self) -> String {
        let grant_id = self.compared().await;
        for client in [&self.host, &self.viewer] {
            client.send(C::CodeMatches {
                grant_id: grant_id.clone(),
            });
        }
        self.host
            .until("host active", |ui| matches!(ui.host, H::Active { .. }))
            .await;
        self.viewer
            .until("viewer active", |ui| matches!(ui.viewer, V::Active(_)))
            .await;
        grant_id
    }

    async fn holding_w(&mut self) -> String {
        let grant_id = self.active().await;
        self.viewer.send(C::Input(w_key(true)));
        self.wait("W held", |rig| rig.held() == 1).await;
        grant_id
    }

    async fn wait(&self, what: &str, ok: impl Fn(&Self) -> bool) {
        let end = Instant::now() + LIMIT;
        while !ok(self) {
            assert!(Instant::now() < end, "{what}");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    async fn host_ends_with(&mut self, why: Notice) {
        self.host
            .until("host ended", |ui| {
                matches!(ui.host, H::Idle | H::Stopped) && ui.notice == Some(why.clone())
            })
            .await;
        assert_eq!(self.held(), 0, "a key stayed pressed");
    }

    async fn viewer_ends_with(&mut self, why: Notice) {
        self.viewer
            .until("viewer ended", |ui| {
                ui.viewer == V::Idle && ui.notice == Some(why.clone())
            })
            .await;
    }

    /// Whatever the controller sends now must not reach the computer.
    async fn nothing_gets_through(&mut self) {
        let before = self.sent().len();
        self.viewer.send(C::Input(w_key(true)));
        self.host.settle().await;
        assert_eq!(self.sent().len(), before);
        assert_eq!(self.held(), 0);
    }
}

#[tokio::test]
async fn input_flows_only_after_both_confirm_and_the_game_is_in_front() {
    let mut rig = Rig::new().await;
    let grant_id = rig.compared().await;
    rig.nothing_gets_through().await;
    let confirm = C::CodeMatches {
        grant_id: grant_id.clone(),
    };
    rig.viewer.send(confirm.clone());
    rig.viewer
        .until("waits for the host", |ui| {
            matches!(ui.viewer, V::Waiting(_))
        })
        .await;
    rig.nothing_gets_through().await;
    {
        let mut os = rig.host.os.0.lock().unwrap();
        (os.front, os.bridge) = (None, true);
    }
    rig.host.settle().await;
    rig.host.send(confirm);
    rig.host
        .until("waits for the game", |ui| {
            matches!(ui.host, H::Waiting { .. })
        })
        .await;
    rig.nothing_gets_through().await;
    {
        let mut os = rig.host.os.0.lock().unwrap();
        (os.front, os.bridge) = (Some(game()), false);
    }
    rig.viewer
        .until("active", |ui| matches!(ui.viewer, V::Active(_)))
        .await;
    rig.viewer.send(C::Input(w_key(true)));
    rig.wait("key", |r| r.held() == 1).await;
    rig.viewer
        .send(C::Input(GameInput::MouseMove { dx: 5, dy: -3 }));
    rig.wait("movement", |r| {
        r.sent().contains(&Event::Move { dx: 5, dy: -3 })
    })
    .await;
    rig.viewer.send(C::Input(w_key(false)));
    rig.wait("key up", |r| r.held() == 0).await;
    rig.viewer.send(C::End { grant_id });
    rig.host_ends_with(Notice::EndedByOther).await;
}

#[tokio::test]
async fn a_held_key_stays_down_and_leaving_the_pad_releases_it() {
    let mut rig = Rig::new().await;
    rig.holding_w().await;
    // Longer than the host keeps a key that is not repeated.
    tokio::time::sleep(Duration::from_millis(1_300)).await;
    assert_eq!(rig.held(), 1);
    rig.viewer.send(C::PadLeft);
    rig.wait("released", |r| r.held() == 0).await;
    assert!(matches!(rig.viewer.now.viewer, V::Active(_)));
}

#[tokio::test]
async fn revoking_releases_held_keys_and_tells_the_other() {
    let mut rig = Rig::new().await;
    let grant_id = rig.holding_w().await;
    rig.host.send(C::End { grant_id });
    rig.host.until("idle", |ui| ui.host == H::Idle).await;
    assert_eq!(rig.held(), 0);
    rig.viewer_ends_with(Notice::EndedByOther).await;
    rig.nothing_gets_through().await;
}

#[tokio::test]
async fn different_codes_end_it_on_either_side() {
    for host_says in [true, false] {
        let mut rig = Rig::new().await;
        let grant_id = rig.compared().await;
        let differs = C::CodeDiffers { grant_id };
        if host_says {
            rig.host.send(differs);
            rig.host_ends_with(Notice::CodeDiffers).await;
            rig.viewer_ends_with(Notice::EndedByOther).await;
        } else {
            rig.viewer.send(differs);
            rig.viewer_ends_with(Notice::CodeDiffers).await;
            rig.host_ends_with(Notice::EndedByOther).await;
        }
    }
}

#[tokio::test]
async fn a_replaced_key_is_noticed_before_any_code_is_shown() {
    let mut rig = Rig::new().await;
    rig.faults.wrong_key.store(true, SeqCst);
    rig.approve().await;
    rig.host_ends_with(Notice::KeysFailed).await;
    rig.viewer_ends_with(Notice::EndedByOther).await;
}

#[tokio::test]
async fn a_key_exchange_that_never_finishes_ends() {
    let mut rig = Rig::new().await;
    rig.faults.lose_key.store(true, SeqCst);
    rig.approve().await;
    rig.host_ends_with(Notice::ConnectionFailed).await;
}

#[tokio::test]
async fn a_grant_the_server_refuses_is_revoked_here() {
    let mut rig = Rig::new().await;
    rig.faults.refuse_grant.store(true, SeqCst);
    rig.approve().await;
    rig.host_ends_with(Notice::Refused("HOST_BUSY".into()))
        .await;
    // And another request can be handled afterwards.
    rig.faults.refuse_grant.store(false, SeqCst);
    rig.viewer.send(C::CancelAsk);
    rig.approve().await;
    rig.host
        .until("code", |ui| matches!(ui.host, H::Compare { .. }))
        .await;
}

#[tokio::test]
async fn a_rejected_person_cannot_ask_again_at_once() {
    let mut rig = Rig::new().await;
    let request_id = rig.asked().await;
    rig.host.send(C::Reject { request_id });
    rig.viewer_ends_with(Notice::Rejected).await;
    rig.host.until("idle", |ui| ui.host == H::Idle).await;
    rig.ask().await;
    rig.wait("second rejection", |r| {
        r.count("host", "controlpass:reject") == 2
    })
    .await;
    rig.host.settle().await;
    assert_eq!(rig.host.now.host, H::Idle, "the host was asked again");
}

#[tokio::test]
async fn a_program_that_was_not_offered_cannot_be_approved() {
    let mut rig = Rig::new().await;
    let request_id = rig.asked().await;
    let other = GameTarget {
        process_id: 8,
        ..game()
    };
    for (game, minutes) in [(other, 1), (game(), 60)] {
        rig.host.send(C::Approve {
            request_id: request_id.clone(),
            game,
            minutes,
        });
    }
    rig.host.settle().await;
    assert!(matches!(rig.host.now.host, H::Asked { .. }));
    assert_eq!(rig.count("host", "controlpass:grant"), 0);
}

#[tokio::test]
async fn the_stop_key_works_while_the_network_hangs() {
    let mut rig = Rig::new().await;
    rig.holding_w().await;
    rig.host.net.stalled.store(true, SeqCst);
    let press = rig.host.os.0.lock().unwrap().on_stop.take();
    press.expect("the stop key is watched")();
    let start = Instant::now();
    rig.host_ends_with(Notice::EmergencyStopped).await;
    assert!(start.elapsed() < Duration::from_millis(500));
    assert_eq!(rig.host.now.host, H::Stopped);
    rig.nothing_gets_through().await;
}

#[tokio::test]
async fn after_an_emergency_stop_requests_are_refused_until_allowed_again() {
    let mut rig = Rig::new().await;
    rig.holding_w().await;
    rig.host.send(C::EmergencyStop);
    rig.host_ends_with(Notice::EmergencyStopped).await;
    rig.viewer_ends_with(Notice::EndedByOther).await;
    rig.ask().await;
    rig.viewer_ends_with(Notice::Rejected).await;
    assert_eq!(rig.host.now.host, H::Stopped);
    rig.host.send(C::AllowAgain);
    rig.host.until("idle", |ui| ui.host == H::Idle).await;
    rig.active().await;
}

#[tokio::test]
async fn without_a_stop_key_nothing_is_granted() {
    let mut rig = Rig::new().await;
    rig.host.os.0.lock().unwrap().no_stop_key = true;
    rig.approve().await;
    rig.host_ends_with(Notice::Unsupported("no stop key".into()))
        .await;
    rig.viewer_ends_with(Notice::Rejected).await;
    assert_eq!(rig.count("host", "controlpass:grant"), 0);
}

#[tokio::test]
async fn a_computer_without_input_support_says_why() {
    let mut rig = Rig::new().await;
    rig.host.os.0.lock().unwrap().no_input = true;
    // Shared anew, so that input is opened anew.
    rig.host.change_room(|r| r.sharing = false);
    rig.host.settle().await;
    rig.host.change_room(|r| r.sharing = true);
    rig.ask().await;
    rig.viewer_ends_with(Notice::Rejected).await;
    rig.host_ends_with(Notice::Unsupported("no input here".into()))
        .await;
}

#[tokio::test]
async fn pause_blocks_input_until_resumed_in_the_game() {
    let mut rig = Rig::new().await;
    let grant_id = rig.holding_w().await;
    rig.host.send(C::Pause {
        grant_id: grant_id.clone(),
    });
    rig.host
        .until("paused", |ui| matches!(ui.host, H::Paused { .. }))
        .await;
    assert_eq!(rig.held(), 0);
    rig.viewer
        .until("told", |ui| matches!(ui.viewer, V::Waiting(_)))
        .await;
    rig.nothing_gets_through().await;
    rig.host.send(C::Resume { grant_id });
    rig.viewer
        .until("again", |ui| matches!(ui.viewer, V::Active(_)))
        .await;
    // Longer than the interval at which held keys are repeated.
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(rig.held(), 0, "an old key press came back");
    rig.viewer.send(C::Input(w_key(true)));
    rig.wait("key", |r| r.held() == 1).await;
}

#[tokio::test]
async fn looking_at_bridge_pauses_and_leaving_for_another_program_ends() {
    let mut rig = Rig::new().await;
    rig.holding_w().await;
    {
        let mut os = rig.host.os.0.lock().unwrap();
        (os.front, os.bridge) = (None, true);
    }
    rig.host
        .until("paused", |ui| matches!(ui.host, H::Paused { .. }))
        .await;
    assert_eq!(rig.held(), 0);

    let mut rig = Rig::new().await;
    rig.holding_w().await;
    rig.host.os.0.lock().unwrap().front = Some(GameTarget {
        process_id: 8,
        ..game()
    });
    rig.host_ends_with(Notice::GameLeft).await;
    rig.viewer_ends_with(Notice::EndedByOther).await;
}

#[tokio::test]
async fn ending_the_share_or_leaving_the_room_ends_control() {
    let mut rig = Rig::new().await;
    rig.holding_w().await;
    rig.host.change_room(|r| r.sharing = false);
    rig.host_ends_with(Notice::ShareEnded).await;
    rig.viewer_ends_with(Notice::EndedByOther).await;

    let mut rig = Rig::new().await;
    rig.holding_w().await;
    rig.host.room.send_replace(None);
    rig.host.until("gone", ControlUi::is_empty).await;
    assert_eq!(rig.held(), 0);
    rig.viewer_ends_with(Notice::EndedByOther).await;

    // The same channel after a reconnect is another room.
    let mut rig = Rig::new().await;
    rig.holding_w().await;
    rig.host.change_room(|r| r.generation = 2);
    rig.host.until("gone", |ui| ui.host == H::Idle).await;
    assert_eq!(rig.held(), 0);
    rig.nothing_gets_through().await;
}

#[tokio::test]
async fn a_failed_connection_ends_it_and_is_not_replaced() {
    let mut rig = Rig::new().await;
    rig.viewer.net.link_fails.store(true, SeqCst);
    let grant_id = rig.compared().await;
    rig.viewer.send(C::CodeMatches { grant_id });
    rig.viewer_ends_with(Notice::ConnectionFailed).await;
    rig.host_ends_with(Notice::EndedByOther).await;
}

#[tokio::test]
async fn input_that_cannot_be_injected_ends_it() {
    let mut rig = Rig::new().await;
    rig.active().await;
    rig.host.os.0.lock().unwrap().send_fails = true;
    rig.viewer.send(C::Input(GameInput::MouseButton {
        button: MouseButton::Left,
        pressed: true,
    }));
    rig.host_ends_with(Notice::InputFailed).await;
}

#[tokio::test]
async fn a_grant_for_a_cancelled_request_is_handed_back() {
    let mut rig = Rig::new().await;
    let request_id = rig.asked().await;
    rig.viewer.send(C::CancelAsk);
    rig.viewer
        .until("cancelled", |ui| ui.viewer == V::Idle)
        .await;
    rig.host.send(C::Approve {
        request_id,
        game: game(),
        minutes: 1,
    });
    rig.host_ends_with(Notice::EndedByOther).await;
    assert_eq!(rig.viewer.now.viewer, V::Idle);
}

#[tokio::test]
async fn commands_and_events_about_an_old_grant_or_another_room_do_nothing() {
    let mut rig = Rig::new().await;
    let grant_id = rig.active().await;
    let old = || "gone".to_owned();
    for command in [
        C::End { grant_id: old() },
        C::Pause { grant_id: old() },
        C::CodeDiffers { grant_id: old() },
    ] {
        rig.host.send(command.clone());
        rig.viewer.send(command);
    }
    for (channel, grant) in [("voice_2", grant_id.as_str()), (ROOM, "gone")] {
        let ended = json!({ "channelId": channel, "grantId": grant, "reason": "revoked" });
        for client in [&rig.host, &rig.viewer] {
            let event = ("controlpass:ended".to_owned(), ended.clone());
            client.events.send(event).unwrap();
        }
    }
    rig.host.settle().await;
    rig.viewer.settle().await;
    assert!(matches!(rig.host.now.host, H::Active { .. }));
    assert!(matches!(rig.viewer.now.viewer, V::Active(_)));
}

#[tokio::test]
async fn closing_the_client_releases_everything_and_does_not_hang() {
    let mut rig = Rig::new().await;
    rig.holding_w().await;
    rig.host.net.stalled.store(true, SeqCst);
    let Rig { host, .. } = rig;
    let Client {
        os,
        commands,
        worker,
        ..
    } = host;
    drop(commands);
    let limit = CLOSE_LIMIT + Duration::from_secs(2);
    tokio::time::timeout(limit, worker).await.unwrap().unwrap();
    let last = os.0.lock().unwrap().sent.last().cloned();
    assert!(matches!(last, Some(Event::Set { pressed: false, .. })));
}
