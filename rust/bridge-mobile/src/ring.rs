//! Calls between two people on the phones (`server/socket/handlers/dm.ts`, `dm:call:*`), with sound, and with
//! pictures where the call is a video call. The server rings, says who begins and passes the signals on; the sound
//! and the pictures go straight from one phone to the other (or through the server's relay where it says so), by the
//! desktop's own engine (`bridge_voice::direct`), so what is sent is what a browser on the other side understands.
//! The microphone and the speaker are the same as in a channel's call (`call.rs`); the camera and the others'
//! pictures are those of `video.rs`, which the phone's own system writes and reads.
//!
//! One call at a time: another ring while one goes on is declined at once, so that its caller does not wait.

use std::{
    sync::{Arc, PoisonError, atomic::Ordering},
    time::Duration,
};

use bridge_voice::{
    direct::{CallSignal, DirectCall, IceConfig, IceServer, LocalMedia, Remote},
    video::{Codec, VideoKind, outside},
};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::{
    Bridge, Changed, Trouble,
    bridge::Inner,
    call::{Microphone, Sink, Source, Speaker},
    video::{CallVideo, Camera, CameraFeed, PictureSink, Pictures, VideoCodec},
};

/// How long the server may take to say that a call it was asked for rings.
const START_WAIT: Duration = Duration::from_secs(10);

/// Where a call between two people stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum RingPhase {
    /// This phone calls; the other has not answered yet.
    Calling,
    /// The other calls this phone.
    Ringing,
    /// Answered; the two phones find each other.
    Connecting,
    Talking,
}

/// Why a call between two people ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum RingEnd {
    /// The other said no.
    Declined,
    /// Nobody answered this phone's call.
    NoAnswer,
    /// This phone rang and was not answered.
    Missed,
    /// The other hung up.
    Ended,
    /// Answered on another device of this account.
    Elsewhere,
    /// The connection to the other went.
    Lost,
    /// The call could not be set up, or the server did not ring.
    Failed,
}

/// A call between two people, as a screen shows it.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct RingView {
    pub user_id: String,
    pub name: String,
    pub phase: RingPhase,
    pub incoming: bool,
    pub muted: bool,
    /// A video call: pictures go both ways once the camera is on.
    pub video: bool,
    /// This phone's camera is on in it.
    pub camera: bool,
    /// The other's pictures, once they come; taken with [`Bridge::call_pictures`].
    pub videos: Vec<CallVideo>,
}

struct Line {
    local: Arc<LocalMedia>,
    call: Arc<DirectCall>,
}

pub(crate) struct Ring {
    /// The server's name for the call; empty until it says that it rings.
    id: String,
    user_id: String,
    name: String,
    incoming: bool,
    phase: RingPhase,
    microphone: Arc<Microphone>,
    speaker: Arc<Speaker>,
    /// A video call.
    video: bool,
    pictures: Arc<Pictures>,
    camera: Option<Arc<Camera>>,
    line: Option<Arc<Line>>,
    /// The caller's offer, when it came before this phone was ready for it.
    offer: Option<Value>,
    /// Whether this phone is getting its side of the connection ready.
    opening: bool,
    turn: u64,
}

impl std::fmt::Debug for Ring {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Ring")
            .field("phase", &self.phase)
            .field("incoming", &self.incoming)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Default)]
pub(crate) struct Rings {
    now: Option<Ring>,
    ended: Option<RingEnd>,
    turns: u64,
}

fn text<'a>(payload: &'a Value, key: &str) -> &'a str {
    payload.get(key).and_then(Value::as_str).unwrap_or_default()
}

impl Inner {
    fn rings(&self) -> std::sync::MutexGuard<'_, Rings> {
        self.rings.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Whether a call between two people goes on (the connection is kept for it behind other apps).
    pub(crate) fn ringing(&self) -> bool {
        self.rings().now.is_some()
    }

    /// The microphone and the speaker of a call between two people once it is answered.
    pub(crate) fn ring_audio(&self) -> Option<(Arc<Microphone>, Arc<Speaker>)> {
        let rings = self.rings();
        let ring = rings.now.as_ref()?;
        (ring.phase == RingPhase::Connecting || ring.phase == RingPhase::Talking)
            .then(|| (ring.microphone.clone(), ring.speaker.clone()))
    }

    fn emit(&self, event: &'static str, payload: Value) {
        if let Ok(rt) = self.live() {
            crate::spawn(async move {
                let _ = rt.emit(event, payload).await;
            });
        }
    }

    /// Ends the call here, telling the server where it should know, and keeps why for the screen.
    fn end_ring(&self, why: Option<RingEnd>, tell: Option<&'static str>) {
        let ring = {
            let mut rings = self.rings();
            let ring = rings.now.take();
            if ring.is_some() && why.is_some() {
                rings.ended = why;
            }
            ring
        };
        let Some(ring) = ring else { return };
        if let Some(camera) = &ring.camera {
            camera.end();
        }
        if let (Some(event), false) = (tell, ring.id.is_empty()) {
            self.emit(event, json!({ "callId": ring.id }));
        }
        if let Some(line) = ring.line {
            crate::spawn(async move {
                line.call.close().await;
                line.local.end();
            });
        }
        self.kept_up();
        self.tell(Changed::Ring);
    }

    /// Signed out: the call goes here; the server ends it with the socket.
    pub(crate) fn ring_gone(&self) {
        let ring = self.rings().now.take();
        if let Some(camera) = ring.as_ref().and_then(|ring| ring.camera.as_ref()) {
            camera.end();
        }
        if let Some(line) = ring.and_then(|ring| ring.line) {
            crate::spawn(async move {
                line.call.close().await;
                line.local.end();
            });
        }
        self.kept_up();
    }

    /// The connection went: the server ended the call with the old socket.
    pub(crate) fn ring_lost(&self) {
        self.end_ring(Some(RingEnd::Lost), None);
    }

    /// What the server says about calls between two people.
    pub(crate) fn ring_event(self: &Arc<Self>, event: &str, payload: &Value) {
        if !event.starts_with("dm:call:") {
            return;
        }
        let id = text(payload, "callId");
        if id.is_empty() {
            return;
        }
        if event == "dm:call:incoming" {
            self.rang(id, payload);
            return;
        }
        let mut rings = self.rings();
        if event == "dm:call:outgoing" {
            let to = text(payload, "toUserId");
            if let Some(ring) = rings
                .now
                .as_mut()
                .filter(|r| !r.incoming && r.id.is_empty() && r.user_id == to)
            {
                ring.id = id.to_owned();
            }
            return;
        }
        let Some(ring) = rings.now.as_mut().filter(|r| r.id == id) else {
            return;
        };
        let (incoming, turn) = (ring.incoming, ring.turn);
        match event {
            "dm:call:accepted" if !incoming => {
                ring.phase = RingPhase::Connecting;
                drop(rings);
                self.tell(Changed::Ring);
            }
            "dm:call:ready" if !incoming => {
                ring.phase = RingPhase::Connecting;
                let opening = std::mem::replace(&mut ring.opening, true);
                drop(rings);
                self.tell(Changed::Ring);
                if !opening {
                    crate::spawn(self.clone().open(turn, None));
                }
            }
            "dm:call:offer" if incoming => {
                let offer = payload.get("offer").cloned().filter(|o| !o.is_null());
                let line = ring.line.clone();
                match (offer, line) {
                    (Some(offer), Some(line)) => {
                        drop(rings);
                        crate::spawn(self.clone().answer(turn, line, offer));
                    }
                    (Some(offer), None) => ring.offer = Some(offer),
                    (None, _) => {}
                }
            }
            "dm:call:answer" if !incoming => {
                let (answer, line) = (payload.get("answer").cloned(), ring.line.clone());
                drop(rings);
                if let (Some(answer), Some(line)) = (answer, line) {
                    let this = self.clone();
                    crate::spawn(async move {
                        if line.call.answered(&answer).await.is_err() {
                            this.end_turn(turn, RingEnd::Failed);
                        }
                    });
                }
            }
            "dm:call:ice" => {
                let (candidate, line) = (payload.get("candidate").cloned(), ring.line.clone());
                drop(rings);
                if let (Some(candidate), Some(line)) = (candidate.filter(|c| !c.is_null()), line) {
                    crate::spawn(async move {
                        // One that cannot be used does not spoil the others.
                        let _ = line.call.candidate(&candidate).await;
                    });
                }
            }
            "dm:call:declined" => {
                drop(rings);
                self.end_ring(Some(RingEnd::Declined), None);
            }
            "dm:call:missed" => {
                drop(rings);
                let why = if incoming {
                    RingEnd::Missed
                } else {
                    RingEnd::NoAnswer
                };
                self.end_ring(Some(why), None);
            }
            "dm:call:ended" => {
                drop(rings);
                let why = match text(payload, "reason") {
                    "answered_elsewhere" | "declined_elsewhere" => RingEnd::Elsewhere,
                    "disconnect" => RingEnd::Lost,
                    _ => RingEnd::Ended,
                };
                self.end_ring(Some(why), None);
            }
            _ => {}
        }
    }

    fn rang(&self, id: &str, payload: &Value) {
        let mut rings = self.rings();
        if let Some(now) = &rings.now {
            if now.id != id {
                // Busy: the caller should not wait.
                drop(rings);
                self.emit("dm:call:decline", json!({ "callId": id }));
            }
            return;
        }
        let user_id = text(payload, "callerId");
        if user_id.is_empty() {
            return;
        }
        let name = Some(text(payload, "callerDisplayName"))
            .filter(|n| !n.is_empty())
            .unwrap_or(user_id);
        let video = text(payload, "type") == "video";
        rings.turns += 1;
        rings.ended = None;
        rings.now = Some(Ring {
            id: id.to_owned(),
            user_id: user_id.to_owned(),
            name: name.to_owned(),
            incoming: true,
            phase: RingPhase::Ringing,
            microphone: Arc::default(),
            speaker: Arc::default(),
            video,
            pictures: Arc::default(),
            camera: None,
            line: None,
            offer: None,
            opening: false,
            turn: rings.turns,
        });
        drop(rings);
        self.kept_up();
        self.tell(Changed::Ring);
    }

    /// Ends the call `turn`, if it is still the one.
    fn end_turn(&self, turn: u64, why: RingEnd) {
        let ours = self.rings().now.as_ref().is_some_and(|r| r.turn == turn);
        if ours {
            self.end_ring(Some(why), Some("dm:call:end"));
        }
    }

    /// This phone's side of the connection: the server's word on relays first, so that no address is told against it.
    async fn open(self: Arc<Self>, turn: u64, offer: Option<Value>) {
        let Ok(token) = self.session() else { return };
        let ice = match self.api.ice_config(&token).await {
            Ok(ice) => ice,
            Err(_) => return self.end_turn(turn, RingEnd::Failed),
        };
        let ice = IceConfig {
            servers: ice
                .servers
                .into_iter()
                .map(|s| IceServer {
                    urls: s.urls,
                    username: s.username,
                    credential: s.credential,
                })
                .collect(),
            relay_only: ice.relay_only,
        };
        let parts = {
            let rings = self.rings();
            rings.now.as_ref().filter(|r| r.turn == turn).map(|r| {
                (
                    (r.microphone.clone(), r.speaker.clone()),
                    r.id.clone(),
                    r.user_id.clone(),
                    r.video.then(|| r.pictures.clone()),
                )
            })
        };
        let Some(((microphone, speaker), id, other, pictures)) = parts else {
            return;
        };
        // The pictures that the system of this phone writes, where it writes any: VP8 where it can, which every
        // client reads, the desktop's too; else H.264, which browsers read.
        let codec = pictures.as_ref().and_then(|_| written_codec());
        let local = LocalMedia::start_written(Box::new(Source(microphone)), codec);
        let remote = Remote {
            id: other.clone(),
            sound: Arc::new(Sink(speaker)),
            pictures: pictures.map(|pictures| {
                Arc::new(PictureSink::new(&self, pictures, Changed::Ring))
                    as Arc<dyn bridge_voice::video::VideoSink>
            }),
        };
        let (signals, mut heard) = mpsc::unbounded_channel();
        let call = match DirectCall::new(ice, &local, remote, signals).await {
            Ok(call) => call,
            Err(_) => {
                local.end();
                return self.end_turn(turn, RingEnd::Failed);
            }
        };
        let line = Arc::new(Line { local, call });
        let kept = {
            let mut rings = self.rings();
            rings.now.as_mut().filter(|r| r.turn == turn).map(|ring| {
                ring.line = Some(line.clone());
                (ring.incoming, offer.or_else(|| ring.offer.take()))
            })
        };
        let Some((incoming, offer)) = kept else {
            // Hung up meanwhile.
            line.call.close().await;
            line.local.end();
            return;
        };
        // What the connection says: candidates go to the other side, its state to the screen.
        let this = Arc::downgrade(&self);
        let (to, about) = (other.clone(), id.clone());
        crate::spawn(async move {
            while let Some((_, signal)) = heard.recv().await {
                let Some(this) = this.upgrade() else { return };
                match signal {
                    CallSignal::Candidate(candidate) => this.emit(
                        "dm:call:ice",
                        json!({ "callId": about, "targetUserId": to, "candidate": candidate }),
                    ),
                    CallSignal::Connected => {
                        let mut rings = this.rings();
                        if let Some(ring) = rings.now.as_mut().filter(|r| r.turn == turn) {
                            ring.phase = RingPhase::Talking;
                            drop(rings);
                            this.tell(Changed::Ring);
                        }
                    }
                    CallSignal::Failed => return this.end_turn(turn, RingEnd::Lost),
                }
            }
        });
        match (incoming, offer) {
            (false, _) => match line.call.offer().await {
                Ok(offer) => self.emit(
                    "dm:call:offer",
                    json!({ "callId": id, "targetUserId": other, "offer": offer }),
                ),
                Err(_) => self.end_turn(turn, RingEnd::Failed),
            },
            (true, Some(offer)) => self.answer(turn, line, offer).await,
            (true, None) => {}
        }
    }

    async fn answer(self: Arc<Self>, turn: u64, line: Arc<Line>, offer: Value) {
        let (id, other) = {
            let rings = self.rings();
            let Some(ring) = rings.now.as_ref().filter(|r| r.turn == turn) else {
                return;
            };
            (ring.id.clone(), ring.user_id.clone())
        };
        match line.call.answer(&offer).await {
            Ok(answer) => self.emit(
                "dm:call:answer",
                json!({ "callId": id, "targetUserId": other, "answer": answer }),
            ),
            Err(_) => self.end_turn(turn, RingEnd::Failed),
        }
    }
}

/// The codec this phone's system writes a call's pictures in: VP8 where it can, which the desktop reads too, else
/// H.264; `None` where it writes neither, and the call goes on with sound.
fn written_codec() -> Option<Codec> {
    [Codec::Vp8, Codec::H264]
        .into_iter()
        .find(|codec| outside::writes(*codec))
}

impl Inner {
    /// The camera of the call between two people, if it is on.
    pub(crate) fn ring_camera(&self) -> Option<Arc<Camera>> {
        self.rings().now.as_ref()?.camera.clone()
    }

    /// The other's pictures in a video call between two people.
    pub(crate) fn ring_pictures(&self) -> Option<Arc<Pictures>> {
        let rings = self.rings();
        let ring = rings.now.as_ref().filter(|ring| ring.video)?;
        Some(ring.pictures.clone())
    }

    /// Turns the camera on in the video call between two people, once its connection is there. Gives the codec to
    /// begin writing in; `None` when there is no such call or the system writes no codec.
    pub(crate) async fn start_ring_camera(&self, camera: Arc<Camera>) -> Option<VideoCodec> {
        let line = {
            let mut rings = self.rings();
            let ring = rings.now.as_mut().filter(|ring| ring.video)?;
            let line = ring.line.clone()?;
            if let Some(old) = ring.camera.replace(camera.clone()) {
                old.end();
            }
            line
        };
        let shown = line
            .local
            .show_written(VideoKind::Camera, Box::new(CameraFeed(camera.clone())));
        self.tell(Changed::Ring);
        if shown.is_err() {
            self.forget_ring_camera(&camera);
            return None;
        }
        // The sender begins on its own thread, just after.
        let until = std::time::Instant::now() + Duration::from_secs(2);
        loop {
            if let Some(ask) = camera.ask() {
                return Some(ask.codec);
            }
            if std::time::Instant::now() > until {
                self.forget_ring_camera(&camera);
                return None;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    fn forget_ring_camera(&self, camera: &Arc<Camera>) {
        camera.end();
        let mut rings = self.rings();
        if let Some(ring) = rings.now.as_mut()
            && ring
                .camera
                .as_ref()
                .is_some_and(|now| Arc::ptr_eq(now, camera))
        {
            ring.camera = None;
            if let Some(line) = &ring.line {
                line.local.hide();
            }
        }
    }

    /// Turns the camera off in the call between two people.
    pub(crate) fn stop_ring_camera(&self) {
        let camera = {
            let mut rings = self.rings();
            let Some(ring) = rings.now.as_mut() else {
                return;
            };
            if let Some(line) = &ring.line {
                line.local.hide();
            }
            ring.camera.take()
        };
        if let Some(camera) = camera {
            camera.end();
        }
        self.tell(Changed::Ring);
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// Calls somebody, with sound, and with pictures when `video`. A call in a voice channel is left first: one call at
    /// a time.
    pub async fn ring_person(
        &self,
        user_id: String,
        name: String,
        video: bool,
    ) -> Result<(), Trouble> {
        let inner = self.inner_arc().clone();
        let rt = inner.live()?;
        if inner.ringing() {
            return Err(Trouble::NotAllowed);
        }
        inner.end_call(None);
        let turn = {
            let mut rings = inner.rings();
            rings.turns += 1;
            rings.ended = None;
            rings.now = Some(Ring {
                id: String::new(),
                user_id: user_id.clone(),
                name,
                incoming: false,
                phase: RingPhase::Calling,
                microphone: Arc::default(),
                speaker: Arc::default(),
                video,
                pictures: Arc::default(),
                camera: None,
                line: None,
                offer: None,
                opening: false,
                turn: rings.turns,
            });
            rings.turns
        };
        inner.kept_up();
        inner.tell(Changed::Ring);
        let asked = rt
            .emit(
                "dm:call:start",
                json!({ "toUserId": user_id, "type": if video { "video" } else { "voice" } }),
            )
            .await;
        if let Err(error) = asked {
            inner.end_turn(turn, RingEnd::Failed);
            return Err(inner.heard::<()>(Err(error)).unwrap_err());
        }
        // The server says nothing where it does not ring (a blocked person, a closed door).
        let weak = Arc::downgrade(&inner);
        crate::spawn(async move {
            tokio::time::sleep(START_WAIT).await;
            let Some(inner) = weak.upgrade() else { return };
            let silent = inner
                .rings()
                .now
                .as_ref()
                .is_some_and(|r| r.turn == turn && r.id.is_empty());
            if silent {
                inner.end_ring(Some(RingEnd::Failed), None);
            }
        });
        Ok(())
    }

    /// Answers the call that rings; a call in a voice channel is left first.
    pub async fn answer_ring(&self) {
        let inner = self.inner_arc().clone();
        let answered = {
            let mut rings = inner.rings();
            rings
                .now
                .as_mut()
                .filter(|r| r.incoming && r.phase == RingPhase::Ringing)
                .map(|ring| {
                    ring.phase = RingPhase::Connecting;
                    ring.opening = true;
                    (ring.id.clone(), ring.turn)
                })
        };
        let Some((id, turn)) = answered else { return };
        inner.end_call(None);
        inner.tell(Changed::Ring);
        inner.emit("dm:call:accept", json!({ "callId": id }));
        inner.open(turn, None).await;
    }

    /// Declines the call that rings, gives up calling, or hangs up.
    pub async fn hang_up(&self) {
        let inner = self.inner_arc();
        let ringing = inner
            .rings()
            .now
            .as_ref()
            .map(|r| r.incoming && r.phase == RingPhase::Ringing);
        match ringing {
            Some(true) => inner.end_ring(None, Some("dm:call:decline")),
            Some(false) => inner.end_ring(None, Some("dm:call:end")),
            None => {}
        }
    }

    /// The call between two people, if there is one.
    pub fn ring(&self) -> Option<RingView> {
        let rings = self.inner_arc().rings();
        rings.now.as_ref().map(|r| RingView {
            user_id: r.user_id.clone(),
            name: r.name.clone(),
            phase: r.phase,
            incoming: r.incoming,
            muted: r.microphone.muted.load(Ordering::Relaxed),
            video: r.video,
            camera: r
                .camera
                .as_ref()
                .is_some_and(|camera| camera.ask().is_some()),
            videos: r
                .pictures
                .seen()
                .into_iter()
                .map(|(producer, kind, codec)| CallVideo {
                    user_id: r.user_id.clone(),
                    producer_id: producer,
                    screen: kind == VideoKind::Screen,
                    unreadable: !outside::reads(codec),
                })
                .collect(),
        })
    }

    /// Why the last call between two people ended, when it was not hung up here; read once.
    pub fn ring_ended(&self) -> Option<RingEnd> {
        self.inner_arc().rings().ended.take()
    }

    /// Mutes the microphone in a call between two people.
    pub fn set_ring_muted(&self, muted: bool) {
        let inner = self.inner_arc();
        if let Some(ring) = inner.rings().now.as_ref() {
            ring.microphone.muted.store(muted, Ordering::Relaxed);
        }
        inner.tell(Changed::Ring);
    }
}
