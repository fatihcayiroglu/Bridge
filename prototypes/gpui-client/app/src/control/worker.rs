//! The one task that holds Controller Pass state for the current voice room.
//!
//! Host: request → approval of one program → key exchange → code confirmed → input goes into that
//! program. Controller: request → key exchange → code confirmed → input is sealed and sent. Leaving
//! the room, losing the connection, ending the share and the emergency stop all end it here first
//! and tell the server afterwards. Network calls are never awaited by this task, so a stalled
//! connection cannot delay a stop.

use std::{
    collections::HashMap,
    future::pending,
    sync::Arc,
    time::{Duration, Instant},
};

use bridge_controller_pass::{
    GameInput, GameTarget, MAX_GRANT_MS, REQUEST_TTL_MS, Status,
    e2e::{SessionBinding, ViewerInput},
};
use bridge_game_input::{Backend, GameHost, stop::StopKey};
use serde_json::{Value, json};
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::JoinSet,
};

use super::{
    ControlCommand, ControlUi, HostUi, MINUTES, Notice, Pass, Person, Room, ViewerUi,
    net::ControlNet, pad::Pad,
};
use crate::state::NetEvent;

/// The host's checks must run at least every 100 ms.
const TICK: Duration = Duration::from_millis(50);
/// While sending input.
const PAD_TICK: Duration = Duration::from_millis(8);
const LOOK_FOR_GAMES_EVERY: Duration = Duration::from_millis(500);
/// The key exchange is automatic and must be done within three seconds of the approval.
const KEY_LIMIT: Duration = Duration::from_secs(5);
/// A rejected person cannot ask again at once.
const REJECTED_FOR: Duration = Duration::from_secs(30);
const MAX_GAMES: usize = 4;
const FRAME_QUEUE: usize = 256;
const CLOSE_LIMIT: Duration = Duration::from_secs(3);

/// The computer, as the host's side needs it.
pub trait Machine: Send + 'static {
    type Backend: Backend + Send + 'static;
    fn open(&mut self) -> Result<Self::Backend, String>;
    /// Watches the emergency stop key until the result is dropped.
    fn watch_stop(&mut self, on_stop: Box<dyn FnOnce() + Send>) -> Result<Box<dyn Send>, String>;
}

#[derive(Debug)]
pub struct ThisMachine;

impl Machine for ThisMachine {
    type Backend = bridge_game_input::NativeBackend;
    fn open(&mut self) -> Result<Self::Backend, String> {
        bridge_game_input::open_backend()
    }
    fn watch_stop(&mut self, on_stop: Box<dyn FnOnce() + Send>) -> Result<Box<dyn Send>, String> {
        Ok(Box::new(StopKey::watch(on_stop)?))
    }
}

pub(crate) struct Inputs {
    pub room: watch::Receiver<Option<Room>>,
    /// `controlpass:*` events of this connection.
    pub events: mpsc::UnboundedReceiver<(String, Value)>,
    pub commands: mpsc::UnboundedReceiver<ControlCommand>,
}

/// A request shown to the host.
struct Asked {
    request_id: String,
    viewer_id: String,
    viewer_socket: String,
}

/// A grant this host issued.
struct Hosting {
    grant_id: String,
    request_id: String,
    viewer_id: String,
    game: GameTarget,
    since: Instant,
    ends: Instant,
    code: Option<String>,
    /// Hands the server's subscription to the receiving task; dropping it stops the task.
    consume: Option<oneshot::Sender<Value>>,
    /// What the controller was last told: paused or not.
    told_paused: bool,
    _stop_key: Box<dyn Send>,
}

struct Asking {
    request_id: String,
    host_id: String,
    session: ViewerInput,
    since: Instant,
}

/// A grant this client holds.
struct Controlling {
    grant_id: String,
    host_id: String,
    code: String,
    started: Instant,
    ends: Instant,
    /// Until the code is confirmed; then the sending task owns it.
    session: Option<ViewerInput>,
    ready: Option<oneshot::Receiver<()>>,
    inputs: Option<mpsc::Sender<GameInput>>,
    open: bool,
    host_ready: bool,
    pad: Pad,
}

impl Controlling {
    fn active(&self) -> bool {
        self.open && self.host_ready
    }
}

struct Worker<M: Machine, N> {
    machine: M,
    net: Arc<N>,
    me: String,
    room: Option<Room>,
    out: mpsc::UnboundedSender<(&'static str, Value)>,
    stop_pressed: mpsc::UnboundedSender<()>,
    links: JoinSet<(String, Result<(), String>)>,

    /// Exists while sharing, unless stopped or unsupported.
    host: Option<GameHost<M::Backend>>,
    unsupported: Option<String>,
    stopped: bool,
    games: Vec<GameTarget>,
    looked: Option<Instant>,
    rejected: HashMap<String, Instant>,
    asked: Option<Asked>,
    hosting: Option<Hosting>,
    frames: Option<mpsc::Receiver<Vec<u8>>>,

    asking: Option<Asking>,
    controlling: Option<Controlling>,

    notice: Option<Notice>,
}

async fn next_frame(frames: &mut Option<mpsc::Receiver<Vec<u8>>>) -> Vec<u8> {
    if let Some(open) = frames {
        if let Some(frame) = open.recv().await {
            return frame;
        }
        *frames = None;
    }
    pending().await
}

fn text<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload.get(key)?.as_str()
}

/// Runs until `commands` closes, then ends everything and waits for the connections to close.
pub(crate) async fn run_control<M: Machine, N: ControlNet>(
    net: Arc<N>,
    machine: M,
    me: String,
    mut inputs: Inputs,
    ui: mpsc::UnboundedSender<NetEvent>,
) {
    let (out, mut outgoing) = mpsc::unbounded_channel::<(&'static str, Value)>();
    let emitter = net.clone();
    // Its own task keeps the order and keeps the network away from the decisions below.
    let mut emitting = tokio::spawn(async move {
        while let Some((event, payload)) = outgoing.recv().await {
            emitter.emit(event, payload).await;
        }
    });
    let (stop_pressed, mut stops) = mpsc::unbounded_channel();
    let mut w = Worker {
        machine,
        net,
        me,
        room: None,
        out,
        stop_pressed,
        links: JoinSet::new(),
        host: None,
        unsupported: None,
        stopped: false,
        games: Vec::new(),
        looked: None,
        rejected: HashMap::new(),
        asked: None,
        hosting: None,
        frames: None,
        asking: None,
        controlling: None,
        notice: None,
    };
    let mut shown = ControlUi::default();
    let mut next_tick = Instant::now();
    loop {
        tokio::select! {
            biased;
            _ = stops.recv() => w.emergency_stop(),
            changed = inputs.room.changed() => {
                if changed.is_err() {
                    break;
                }
                let room = inputs.room.borrow_and_update().clone();
                w.enter(room);
            }
            command = inputs.commands.recv() => {
                let Some(command) = command else { break };
                w.command(command);
            }
            // Before frames, so that a flood of them cannot hold up the checks.
            () = tokio::time::sleep_until(next_tick.into()), if w.room.is_some() => {
                w.tick();
                let sending = w.controlling.as_ref().is_some_and(Controlling::active);
                next_tick = Instant::now() + if sending { PAD_TICK } else { TICK };
            }
            Some((event, payload)) = inputs.events.recv() => w.event(&event, &payload),
            Some(done) = w.links.join_next(), if !w.links.is_empty() => {
                if let Ok((grant_id, result)) = done {
                    w.link_closed(&grant_id, &result);
                }
            }
            frame = next_frame(&mut w.frames) => w.frame(&frame),
        }
        let now = w.view();
        if now != shown {
            shown = now.clone();
            let attempt = w.room.as_ref().map(|r| r.attempt);
            if ui.send(NetEvent::Control { attempt, ui: now }).is_err() {
                break;
            }
        }
    }
    w.enter(None);
    let Worker { out, mut links, .. } = w;
    drop(out);
    let close = async {
        while links.join_next().await.is_some() {}
        let _ = (&mut emitting).await;
    };
    if tokio::time::timeout(CLOSE_LIMIT, close).await.is_err() {
        emitting.abort();
        links.shutdown().await;
    }
}

impl<M: Machine, N: ControlNet> Worker<M, N> {
    fn emit(&self, event: &'static str, mut payload: Value) {
        if let Some(room) = &self.room {
            payload["channelId"] = json!(room.channel_id);
            let _ = self.out.send((event, payload));
        }
    }

    fn sharing(&self) -> bool {
        self.room.as_ref().is_some_and(|r| r.sharing)
    }

    fn hosts(&self, grant_id: &str) -> bool {
        self.hosting
            .as_ref()
            .is_some_and(|h| h.grant_id == grant_id)
    }

    fn controls(&self, grant_id: &str) -> bool {
        self.controlling
            .as_ref()
            .is_some_and(|c| c.grant_id == grant_id)
    }

    /// The room changed; `None` means there is none any more.
    fn enter(&mut self, next: Option<Room>) {
        let key = |r: &Option<Room>| {
            r.as_ref()
                .map(|r| (r.attempt, r.generation, r.channel_id.clone()))
        };
        if key(&self.room) != key(&next) {
            // The server ends everything of a room that this connection leaves, but say so while
            // the old channel is still known.
            self.end_hosting(None, true);
            self.end_controlling(None, true);
            self.asking = None;
            self.asked = None;
            self.host = None;
            self.unsupported = None;
            self.stopped = false;
            self.games.clear();
            self.rejected.clear();
            self.notice = None;
        }
        self.room = next;
        if !self.sharing() {
            self.end_hosting(Some(Notice::ShareEnded), true);
            self.reject_asked();
            // Releases anything still held.
            self.host = None;
            self.unsupported = None;
            self.games.clear();
        }
        self.open_host();
    }

    fn open_host(&mut self) {
        if self.host.is_some() || self.stopped || self.unsupported.is_some() || !self.sharing() {
            return;
        }
        let Some(room) = &self.room else { return };
        let opened = self.machine.open().and_then(|backend| {
            GameHost::new(&room.channel_id, &self.me, backend).map_err(|e| e.to_string())
        });
        match opened {
            Ok(host) => self.host = Some(host),
            // Shown when somebody asks.
            Err(why) => self.unsupported = Some(why),
        }
    }

    fn command(&mut self, command: ControlCommand) {
        use ControlCommand as C;
        match command {
            C::Ask { host_id } => self.ask(host_id),
            C::CancelAsk => self.asking = None,
            C::Approve {
                request_id,
                game,
                minutes,
            } => self.approve(&request_id, game, minutes),
            C::Reject { request_id } => {
                if let Some(asked) = &self.asked
                    && asked.request_id == request_id
                {
                    self.rejected
                        .insert(asked.viewer_id.clone(), Instant::now() + REJECTED_FOR);
                    self.reject_asked();
                }
            }
            C::CodeMatches { grant_id } if self.hosts(&grant_id) => {
                if let Some(host) = &mut self.host
                    && host.session_mut().confirm_code(&self.me).is_err()
                {
                    self.end_hosting(Some(Notice::KeysFailed), true);
                }
            }
            C::CodeMatches { grant_id } if self.controls(&grant_id) => self.start_sending(),
            C::CodeDiffers { grant_id } if self.hosts(&grant_id) => {
                self.end_hosting(Some(Notice::CodeDiffers), true);
            }
            C::CodeDiffers { grant_id } if self.controls(&grant_id) => {
                self.end_controlling(Some(Notice::CodeDiffers), true);
            }
            C::Pause { grant_id } if self.hosts(&grant_id) => {
                if let Some(host) = &mut self.host
                    && host.session_mut().pause(&self.me).is_err()
                {
                    // Paused all the same; `tick` retries the release.
                    self.notice = Some(Notice::InputFailed);
                }
            }
            C::Resume { grant_id } if self.hosts(&grant_id) => {
                if let Some(host) = &mut self.host {
                    let _ = host.resume(&self.me);
                }
                self.notice_ended_grant();
            }
            C::End { grant_id } if self.hosts(&grant_id) => self.end_hosting(None, true),
            C::End { grant_id } if self.controls(&grant_id) => self.end_controlling(None, true),
            C::EmergencyStop => self.emergency_stop(),
            C::AllowAgain => {
                if self.stopped {
                    self.stopped = false;
                    self.notice = None;
                    self.host = None;
                    self.open_host();
                }
            }
            C::Input(input) => {
                if let Some(c) = self.controlling.as_mut().filter(|c| c.active()) {
                    c.pad.input(input, Instant::now());
                    self.send_pad();
                }
            }
            C::PadLeft => {
                if let Some(c) = &mut self.controlling {
                    c.pad.release_all();
                    self.send_pad();
                }
            }
            C::DismissNotice => self.notice = None,
            // About a grant that is gone.
            C::CodeMatches { .. }
            | C::CodeDiffers { .. }
            | C::Pause { .. }
            | C::Resume { .. }
            | C::End { .. } => {}
        }
    }

    fn event(&mut self, event: &str, payload: &Value) {
        let here = self.room.as_ref().map(|r| r.channel_id.as_str());
        if here.is_none() || text(payload, "channelId") != here {
            return;
        }
        let grant = text(payload, "grantId").unwrap_or_default().to_owned();
        let request = text(payload, "requestId").unwrap_or_default().to_owned();
        let asked_here = self
            .asking
            .as_ref()
            .is_some_and(|a| a.request_id == request);
        match event {
            "controlpass:requested" => self.requested(payload),
            "controlpass:recorded" if self.hosts(&grant) => self.start_receiving(),
            "controlpass:key" if self.hosts(&grant) => self.viewer_key(&grant, payload),
            "controlpass:input-consume" if self.hosts(&grant) => {
                if let Some(tell) = self.hosting.as_mut().and_then(|h| h.consume.take()) {
                    let _ = tell.send(payload.clone());
                }
            }
            "controlpass:granted" => self.granted(&request, &grant, payload),
            "controlpass:rejected" if asked_here => {
                self.asking = None;
                self.notice = Some(Notice::Rejected);
            }
            "controlpass:refused" => {
                let why = Notice::Refused(text(payload, "code").unwrap_or_default().to_owned());
                if asked_here {
                    self.asking = None;
                    self.notice = Some(why);
                } else if self
                    .hosting
                    .as_ref()
                    .is_some_and(|h| h.request_id == request)
                {
                    // Only a grant that the server recorded is valid.
                    self.end_hosting(Some(why), false);
                }
            }
            "controlpass:ended" => {
                let why = match text(payload, "reason") {
                    Some("left") => Notice::OtherLeft,
                    _ => Notice::EndedByOther,
                };
                if self.hosts(&grant) {
                    self.end_hosting(Some(why), false);
                } else if self.controls(&grant) {
                    self.end_controlling(Some(why), false);
                }
            }
            "controlpass:state" if self.controls(&grant) => {
                if let (Some(c), Some(paused)) =
                    (&mut self.controlling, payload["paused"].as_bool())
                {
                    c.host_ready = !paused;
                    // The host released everything, and what waits here is out of date.
                    c.pad.clear();
                }
            }
            _ => {}
        }
    }

    // ── Host ────────────────────────────────────────────────────────────────

    fn requested(&mut self, payload: &Value) {
        let field = |key| text(payload, key).map(str::to_owned);
        let (Some(request_id), Some(viewer_id), Some(viewer_socket), Some(socket), Some(key)) = (
            field("requestId"),
            field("viewerUserId"),
            field("viewerSocketId"),
            field("hostSocketId"),
            field("keyCommitment"),
        ) else {
            return;
        };
        if self.sharing()
            && !self.stopped
            && let Some(why) = &self.unsupported
        {
            self.notice = Some(Notice::Unsupported(why.clone()));
        }
        let now = Instant::now();
        self.rejected.retain(|_, until| *until > now);
        // The same person asking again replaces the first request, as it does on the server.
        let again = self
            .asked
            .as_ref()
            .filter(|a| a.viewer_id == viewer_id)
            .map(|a| a.request_id.clone());
        let free = !self.stopped
            && self.hosting.is_none()
            && self.asking.is_none()
            && self.controlling.is_none()
            && !self.rejected.contains_key(&viewer_id)
            && (self.asked.is_none() || again.is_some());
        let mut taken = false;
        if let Some(host) = self.host.as_mut().filter(|_| free) {
            if let Some(old) = again {
                let _ = host.session_mut().reject(&self.me, &old);
                self.asked = None;
            }
            taken = host
                .session_mut()
                .requested(&request_id, &viewer_id, &viewer_socket, &socket, &key)
                .is_ok();
        }
        if taken {
            self.notice = None;
            self.asked = Some(Asked {
                request_id,
                viewer_id,
                viewer_socket,
            });
        } else {
            self.emit(
                "controlpass:reject",
                json!({ "requestId": request_id, "viewerSocketId": viewer_socket }),
            );
        }
    }

    fn reject_asked(&mut self) {
        let Some(asked) = self.asked.take() else {
            return;
        };
        if let Some(host) = &mut self.host {
            let _ = host.session_mut().reject(&self.me, &asked.request_id);
        }
        self.emit(
            "controlpass:reject",
            json!({ "requestId": asked.request_id, "viewerSocketId": asked.viewer_socket }),
        );
    }

    fn approve(&mut self, request_id: &str, game: GameTarget, minutes: u8) {
        if self
            .asked
            .as_ref()
            .is_none_or(|a| a.request_id != request_id)
            || !self.games.contains(&game)
            || !MINUTES.contains(&minutes)
        {
            return;
        }
        // No control without a working emergency stop.
        let pressed = self.stop_pressed.clone();
        let stop_key = match self.machine.watch_stop(Box::new(move || {
            let _ = pressed.send(());
        })) {
            Ok(watch) => watch,
            Err(why) => {
                self.reject_asked();
                self.notice = Some(Notice::Unsupported(why));
                return;
            }
        };
        let ttl_ms = u32::from(minutes) * 60_000;
        let approved = self.host.as_mut().and_then(|host| {
            host.session_mut()
                .approve(&self.me, request_id, &game, f64::from(ttl_ms))
                .ok()
        });
        let Some((grant, host_key)) = approved else {
            self.reject_asked();
            self.notice = Some(Notice::Expired);
            return;
        };
        let Some(asked) = self.asked.take() else {
            return;
        };
        let now = Instant::now();
        self.notice = None;
        self.emit(
            "controlpass:grant",
            json!({ "requestId": request_id, "viewerSocketId": asked.viewer_socket,
                "grantId": grant.id, "ttlMs": ttl_ms, "hostKey": host_key }),
        );
        self.hosting = Some(Hosting {
            grant_id: grant.id,
            request_id: asked.request_id,
            viewer_id: asked.viewer_id,
            game,
            since: now,
            ends: now + Duration::from_millis(ttl_ms.into()),
            code: None,
            consume: None,
            // The controller waits until it hears otherwise.
            told_paused: true,
            _stop_key: stop_key,
        });
    }

    fn start_receiving(&mut self) {
        let (Some(room), Some(hosting)) = (&self.room, &mut self.hosting) else {
            return;
        };
        if self.frames.is_some() {
            return;
        }
        let (consume, consumed) = oneshot::channel();
        let (frames, receiver) = mpsc::channel(FRAME_QUEUE);
        hosting.consume = Some(consume);
        self.frames = Some(receiver);
        let (net, channel, grant) = (
            self.net.clone(),
            room.channel_id.clone(),
            hosting.grant_id.clone(),
        );
        self.links.spawn(async move {
            let done = net
                .run_receiver(channel, grant.clone(), consumed, frames)
                .await;
            (grant, done)
        });
    }

    fn viewer_key(&mut self, grant_id: &str, payload: &Value) {
        let (Some(host), Some(hosting)) = (&mut self.host, &mut self.hosting) else {
            return;
        };
        let parts = (
            text(payload, "viewerKey"),
            payload["clockMs"].as_u64(),
            payload["expiresAt"].as_u64(),
        );
        if hosting.code.is_none()
            && let (Some(key), Some(clock), Some(expires)) = parts
            && let Ok(code) = host.session_mut().viewer_key(grant_id, key, clock, expires)
        {
            hosting.code = Some(code);
            return;
        }
        self.end_hosting(Some(Notice::KeysFailed), true);
    }

    fn frame(&mut self, frame: &[u8]) {
        let live = self.sharing();
        let was_hosting = self.hosting.is_some();
        let Some(host) = &mut self.host else { return };
        let failed = host.receive(frame, live).is_err();
        self.notice_ended_grant();
        if failed && was_hosting {
            self.notice = Some(Notice::InputFailed);
        }
    }

    /// Ends the host's grant. `tell` unless the server already knows.
    fn end_hosting(&mut self, why: Option<Notice>, tell: bool) {
        self.frames = None;
        let Some(hosting) = self.hosting.take() else {
            return;
        };
        let released = self
            .host
            .as_mut()
            .is_none_or(|h| h.session_mut().end_control().is_ok());
        self.notice = if released {
            why
        } else {
            Some(Notice::InputFailed)
        };
        if tell {
            self.emit("controlpass:end", json!({ "grantId": hosting.grant_id }));
        }
    }

    /// The permission session ends a grant by itself: time, or the game.
    fn notice_ended_grant(&mut self) {
        let (Some(host), Some(hosting)) = (&self.host, &self.hosting) else {
            return;
        };
        if host.session().session().grant().is_some() {
            return;
        }
        let why = if Instant::now() + TICK >= hosting.ends {
            Notice::Expired
        } else {
            Notice::GameLeft
        };
        self.end_hosting(Some(why), true);
    }

    /// Local first, and without asking anyone.
    fn emergency_stop(&mut self) {
        let Some(host) = &mut self.host else { return };
        let released = host.session_mut().emergency_stop().is_ok();
        self.stopped = true;
        self.reject_asked();
        self.end_hosting(None, true);
        self.notice = Some(if released {
            Notice::EmergencyStopped
        } else {
            Notice::InputFailed
        });
    }

    // ── Controller ──────────────────────────────────────────────────────────

    fn ask(&mut self, host_id: String) {
        if !self.can_ask().iter().any(|p| p.id == host_id) {
            return;
        }
        let session = ViewerInput::new();
        let request_id = bridge_net::random_id("cr");
        self.notice = None;
        self.emit(
            "controlpass:request",
            json!({ "hostUserId": host_id, "requestId": request_id,
                "keyCommitment": session.commitment() }),
        );
        self.asking = Some(Asking {
            request_id,
            host_id,
            session,
            since: Instant::now(),
        });
    }

    fn granted(&mut self, request_id: &str, grant_id: &str, payload: &Value) {
        let from = text(payload, "hostUserId");
        let asked = self
            .asking
            .take_if(|a| a.request_id == request_id && from == Some(&a.host_id));
        let Some(mut asking) = asked else {
            // Cancelled here in the meantime: hand it back.
            self.emit("controlpass:end", json!({ "grantId": grant_id }));
            return;
        };
        let started = Instant::now();
        let reveal = (|| {
            let ttl_ms = payload["ttlMs"].as_u64()?.min(MAX_GRANT_MS as u64);
            let binding = SessionBinding {
                channel_id: self.room.as_ref()?.channel_id.clone(),
                host_user_id: asking.host_id.clone(),
                host_socket_id: text(payload, "hostSocketId")?.to_owned(),
                viewer_user_id: self.me.clone(),
                viewer_socket_id: text(payload, "viewerSocketId")?.to_owned(),
                request_id: request_id.to_owned(),
                grant_id: grant_id.to_owned(),
                expires_at_ms: payload["expiresAt"].as_u64()?,
            };
            let host_key = text(payload, "hostKey")?;
            let reveal = asking.session.granted(&binding, host_key, ttl_ms, 0);
            Some((reveal.ok()?, ttl_ms))
        })();
        let Some((reveal, ttl_ms)) = reveal else {
            self.emit("controlpass:end", json!({ "grantId": grant_id }));
            self.notice = Some(Notice::KeysFailed);
            return;
        };
        self.emit(
            "controlpass:key",
            json!({ "grantId": grant_id, "viewerKey": reveal.viewer_key, "clockMs": 0 }),
        );
        self.controlling = Some(Controlling {
            grant_id: grant_id.to_owned(),
            host_id: asking.host_id,
            code: reveal.code,
            started,
            ends: started + Duration::from_millis(ttl_ms),
            session: Some(asking.session),
            ready: None,
            inputs: None,
            open: false,
            host_ready: false,
            pad: Pad::default(),
        });
    }

    /// The person here confirmed the code.
    fn start_sending(&mut self) {
        let (Some(room), Some(c)) = (&self.room, &mut self.controlling) else {
            return;
        };
        let Some(mut session) = c.session.take() else {
            return;
        };
        if session.confirm_code().is_err() {
            self.end_controlling(Some(Notice::KeysFailed), true);
            return;
        }
        let (ready, is_ready) = oneshot::channel();
        let (inputs, receiver) = mpsc::channel(FRAME_QUEUE);
        c.ready = Some(is_ready);
        c.inputs = Some(inputs);
        let (net, channel, grant, started) = (
            self.net.clone(),
            room.channel_id.clone(),
            c.grant_id.clone(),
            c.started,
        );
        self.links.spawn(async move {
            let done = net
                .run_sender(channel, grant.clone(), session, started, ready, receiver)
                .await;
            (grant, done)
        });
    }

    fn send_pad(&mut self) {
        let now = Instant::now();
        if let Some(c) = &mut self.controlling
            && let Some(inputs) = &c.inputs
        {
            while let Some(input) = c.pad.next(now) {
                // Full only if the connection hangs; the host then releases what it holds.
                if inputs.try_send(input).is_err() {
                    break;
                }
            }
        }
    }

    fn end_controlling(&mut self, why: Option<Notice>, tell: bool) {
        if let Some(c) = self.controlling.take() {
            self.notice = why;
            if tell {
                self.emit("controlpass:end", json!({ "grantId": c.grant_id }));
            }
        }
    }

    // ── Both ────────────────────────────────────────────────────────────────

    /// A connection that fails before its grant ends takes the grant with it.
    fn link_closed(&mut self, grant_id: &str, result: &Result<(), String>) {
        if result.is_ok() {
            return;
        }
        if self.hosts(grant_id) {
            self.end_hosting(Some(Notice::ConnectionFailed), true);
        } else if self.controls(grant_id) {
            self.end_controlling(Some(Notice::ConnectionFailed), true);
        }
    }

    fn tick(&mut self) {
        let now = Instant::now();
        self.tick_host(now);
        self.tick_viewer(now);
    }

    fn tick_host(&mut self, now: Instant) {
        let live = self.sharing();
        let Some(host) = &mut self.host else { return };
        let failed = host.tick(live).is_err();
        if self
            .looked
            .is_none_or(|t| now.duration_since(t) >= LOOK_FOR_GAMES_EVERY)
        {
            self.looked = Some(now);
            if let Ok(Some(game)) = host.foreground()
                && self.games.first() != Some(&game)
            {
                self.games.retain(|g| *g != game);
                self.games.insert(0, game);
                self.games.truncate(MAX_GAMES);
            }
        }
        // The request ran out.
        if host.session().session().pending().is_none() {
            self.asked = None;
        }
        self.notice_ended_grant();
        if failed {
            self.notice = Some(Notice::InputFailed);
        }
        let (Some(host), Some(h)) = (&self.host, &mut self.hosting) else {
            return;
        };
        if h.code.is_none() && now.duration_since(h.since) > KEY_LIMIT {
            self.end_hosting(Some(Notice::ConnectionFailed), true);
            return;
        }
        let paused = !(host.session().is_ready() && host.in_game());
        if h.told_paused != paused {
            h.told_paused = paused;
            self.emit("controlpass:state", json!({ "paused": paused }));
        }
    }

    fn tick_viewer(&mut self, now: Instant) {
        let ttl = Duration::from_secs_f64(REQUEST_TTL_MS / 1_000.0);
        if self
            .asking
            .as_ref()
            .is_some_and(|a| now.duration_since(a.since) >= ttl)
        {
            self.asking = None;
            self.notice = Some(Notice::NoAnswer);
        }
        let Some(c) = &mut self.controlling else {
            return;
        };
        if now >= c.ends {
            self.end_controlling(Some(Notice::Expired), true);
            return;
        }
        if c.ready.as_mut().is_some_and(|r| r.try_recv().is_ok()) {
            c.ready = None;
            c.open = true;
        }
        self.send_pad();
    }

    fn person(&self, id: &str) -> Person {
        let name = self
            .room
            .as_ref()
            .and_then(|r| r.people.get(id))
            .filter(|name| !name.trim().is_empty());
        Person {
            id: id.to_owned(),
            name: name.map_or(id, String::as_str).to_owned(),
        }
    }

    fn can_ask(&self) -> Vec<Person> {
        let busy = self.asking.is_some()
            || self.controlling.is_some()
            || self.asked.is_some()
            || self.hosting.is_some();
        let Some(room) = self.room.as_ref().filter(|_| !busy) else {
            return Vec::new();
        };
        room.screens
            .iter()
            .filter(|id| **id != self.me)
            .map(|id| self.person(id))
            .collect()
    }

    fn view(&self) -> ControlUi {
        ControlUi {
            host: self.host_view(),
            viewer: self.viewer_view(),
            can_ask: self.can_ask(),
            notice: self.notice.clone(),
        }
    }

    fn host_view(&self) -> HostUi {
        if let (Some(h), Some(host)) = (&self.hosting, &self.host) {
            let pass = Pass {
                grant_id: h.grant_id.clone(),
                with: self.person(&h.viewer_id),
                code: h.code.clone(),
                seconds_left: seconds_until(h.ends),
            };
            let game = h.game.clone();
            let session = host.session();
            if session.status() == Status::Paused {
                HostUi::Paused { pass, game }
            } else if !session.is_ready() {
                HostUi::Compare { pass, game }
            } else if !host.in_game() {
                HostUi::Waiting { pass, game }
            } else {
                HostUi::Active { pass, game }
            }
        } else if let Some(asked) = &self.asked {
            HostUi::Asked {
                request_id: asked.request_id.clone(),
                viewer: self.person(&asked.viewer_id),
                games: self.games.clone(),
            }
        } else if self.stopped {
            HostUi::Stopped
        } else {
            HostUi::Idle
        }
    }

    fn viewer_view(&self) -> ViewerUi {
        if let Some(c) = &self.controlling {
            let pass = Pass {
                grant_id: c.grant_id.clone(),
                with: self.person(&c.host_id),
                code: Some(c.code.clone()),
                seconds_left: seconds_until(c.ends),
            };
            if c.session.is_some() {
                ViewerUi::Compare(pass)
            } else if c.active() {
                ViewerUi::Active(pass)
            } else {
                ViewerUi::Waiting(pass)
            }
        } else if let Some(asking) = &self.asking {
            ViewerUi::Asking(self.person(&asking.host_id))
        } else {
            ViewerUi::Idle
        }
    }
}

/// Rounded up, so that a running grant never shows zero.
fn seconds_until(end: Instant) -> u64 {
    let left = end.saturating_duration_since(Instant::now());
    left.as_secs() + u64::from(left.subsec_nanos() > 0)
}

#[cfg(test)]
#[path = "worker_tests.rs"]
mod tests;
