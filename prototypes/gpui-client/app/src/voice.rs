//! Ordered ownership of the one SFU peer allowed per signaling socket.

use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    pin::Pin,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use bridge_net::{Realtime, RealtimeEvent};
use bridge_voice::{
    VoiceSession, VoiceStats,
    devices::{MicSource, SpeakerSink, VoiceControls},
    video::VideoKind,
};
use serde_json::Value;
use tokio::sync::{mpsc, watch};

use crate::{
    backend::TalkControl,
    control::Room,
    media::{self, CaptureAction, CaptureStatus, Real, Running, Share, relay::Relay},
    state::{AudioLevels, MediaFlow, MediaLook, NetEvent, VoicePerson, VoicePhase, VoiceUi},
    video::{Preview, VideoSessionSink, VideoTiles},
};

const STATS_INTERVAL: Duration = Duration::from_millis(500);
/// How often it is looked who speaks.
const LISTEN_EVERY: Duration = Duration::from_millis(150);

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct JoinVoice {
    pub attempt: u64,
    pub server_id: String,
    pub channel_id: String,
    pub bitrate: Option<u32>,
    /// Without a microphone.
    pub listen: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct VoiceControl {
    pub requested: Option<JoinVoice>,
    pub generation: u32,
    pub online: bool,
    pub revoked: bool,
    pub shutdown: bool,
}

#[derive(Debug)]
pub(crate) struct ProducerEvent {
    pub attempt: u64,
    pub generation: u32,
    pub name: String,
    pub payload: Value,
}

#[derive(Debug)]
pub(crate) struct CaptureCommand {
    pub attempt: u64,
    pub generation: u32,
    pub action: CaptureAction,
}

pub(crate) trait VoiceDriver: Send + Sync {
    type Session: Send + Sync;

    fn join(
        &self,
        request: &JoinVoice,
        generation: u32,
        cancelled: impl Future<Output = ()> + Send,
    ) -> impl Future<Output = Result<Self::Session, String>> + Send;
    fn release(
        &self,
        session: Self::Session,
        generation: Option<u32>,
    ) -> impl Future<Output = ()> + Send;
    fn producer(
        &self,
        session: &Self::Session,
        name: &str,
        payload: &Value,
    ) -> impl Future<Output = Result<(), String>> + Send;
    fn start_capture(
        &self,
        _session: &Self::Session,
        _share: Share,
        _cancel: watch::Receiver<bool>,
    ) -> impl Future<Output = Result<(), String>> + Send {
        async { Err("video capture unavailable".into()) }
    }
    fn stop_capture(
        &self,
        _session: &Self::Session,
        _kind: VideoKind,
    ) -> impl Future<Output = Result<(), String>> + Send {
        async { Ok(()) }
    }
    /// Lets go of what is captured, and goes on when it is started again.
    fn pause_capture(&self, _session: &Self::Session, _kind: VideoKind) {}
    /// What is shared, and whether it rests.
    /// How long it takes to the server and back.
    fn round_trip(
        &self,
        _session: &Self::Session,
    ) -> impl Future<Output = Option<Duration>> + Send {
        std::future::ready(None)
    }
    fn shared(&self, _session: &Self::Session) -> Vec<(Share, bool)> {
        vec![]
    }
    fn reap_capture(&self, _session: &Self::Session) -> impl Future<Output = ()> + Send {
        async {}
    }
    /// Tell the others in the room when this person mutes or deafens themself.
    fn tell_state(&self, _session: &Self::Session) -> impl Future<Output = ()> + Send {
        async {}
    }
    fn stats(&self, session: &Self::Session) -> VoiceStats;
    /// The room is gone although the usual connection stands: it has to be entered again.
    fn lost(&self, _session: &Self::Session) -> bool {
        false
    }
    fn set_talk_admission(&self, _attempt: Option<u64>) {}
    /// Who is here and whether this client shares its screen; `None` once the room is left.
    fn set_room(&self, _room: Option<Room>) {}
    /// Live meters while connected (`None`: the driver has no devices).
    fn levels(&self) -> Option<AudioLevels> {
        None
    }
}

/// Selected devices (ids from `bridge_voice::devices`; `None` = system default).
#[derive(Debug, Clone, Default)]
pub(crate) struct DeviceChoice {
    pub input: Option<String>,
    pub output: Option<String>,
}

/// Blocks while the system opens them. Without one of them there is no conversation: nothing stands
/// in for it silently.
pub(crate) fn open_devices(
    choice: &DeviceChoice,
    controls: Arc<VoiceControls>,
) -> Result<(MicSource, Arc<SpeakerSink>), String> {
    let mic = MicSource::open(choice.input.as_deref(), controls.clone())
        .map_err(|e| crate::i18n::labeled(crate::i18n::Msg::InputDevice, &e.to_string()))?;
    Ok((mic, open_speaker(choice, controls)?))
}

fn open_speaker(
    choice: &DeviceChoice,
    controls: Arc<VoiceControls>,
) -> Result<Arc<SpeakerSink>, String> {
    SpeakerSink::open(choice.output.as_deref(), controls)
        .map_err(|e| crate::i18n::labeled(crate::i18n::Msg::OutputDevice, &e.to_string()))
}

/// How often a room may turn out to be somewhere else before the join is given up.
const MOVES: usize = 2;
const NODE_LIMIT: Duration = Duration::from_secs(10);
/// Before a room whose own connection was lost is entered again.
const LOST_PAUSE: Duration = Duration::from_secs(1);

/// The connection a room is negotiated on: the usual one, or one of its own to the server that has
/// the room. Media goes where the room is either way.
#[derive(Clone)]
pub(crate) struct MediaSocket {
    usual: Arc<Realtime>,
    own: Arc<Mutex<Option<Arc<Realtime>>>>,
}

impl MediaSocket {
    pub fn new(usual: Arc<Realtime>) -> Self {
        let own = Arc::default();
        Self { usual, own }
    }

    pub fn now(&self) -> Arc<Realtime> {
        let own = self.own.lock().unwrap().clone();
        own.unwrap_or_else(|| self.usual.clone())
    }
}

/// A connection to the server that has the room. It ends with this.
struct NodeSocket {
    rt: Arc<Realtime>,
    lost: Arc<AtomicBool>,
    tasks: [tokio::task::JoinHandle<()>; 2],
}

impl Drop for NodeSocket {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

/// The real driver: OS microphone and speaker (cpal) on a Bridge SFU session.
pub(crate) struct NativeVoice {
    pub media: MediaSocket,
    /// Hands a connection its next tokens for as long as it runs.
    pub keep: Box<dyn Fn(Arc<Realtime>) -> tokio::task::JoinHandle<()> + Send + Sync>,
    /// Where the events of a room on another server go.
    pub producers: mpsc::Sender<ProducerEvent>,
    pub control: mpsc::UnboundedSender<(String, Value)>,
    pub controls: Arc<VoiceControls>,
    pub talk_control: TalkControl,
    pub devices: Arc<Mutex<DeviceChoice>>,
    pub video_tiles: VideoTiles,
    pub room: watch::Sender<Option<Room>>,
    /// The conversation there is, for who wants to measure it.
    pub measured: Measured,
}

pub(crate) type Measured = Arc<Mutex<Weak<VoiceSession>>>;

/// What the conversation takes and how it arrives. Asked only while somebody looks at it.
pub(crate) async fn measure(measured: &Measured) -> Option<MediaLook> {
    let voice = measured.lock().unwrap().upgrade()?;
    let round_trip = voice.round_trip().await;
    Some(media_look(&voice.stats(), round_trip))
}

fn media_look(stats: &VoiceStats, round_trip: Option<Duration>) -> MediaLook {
    let own_picture = |id: &String| {
        let mut own = stats.video_producers.iter();
        let (key, _) = own.find(|(_, producer)| *producer == id)?;
        VideoKind::from_producer_key(key)
    };
    let flows = stats.flows.iter().filter_map(|(producer, flow)| {
        let user = stats.owners.get(producer);
        let own = own_picture(producer);
        if user.is_none() && own.is_none() && *producer != stats.producer_id {
            return None;
        }
        let count = |of: &HashMap<String, u64>| of.get(producer).copied().unwrap_or(0);
        Some(MediaFlow {
            producer: producer.clone(),
            name: user
                .and_then(|u| stats.people.get(u))
                .cloned()
                .unwrap_or_default(),
            picture: own.or(stats.pictures.get(producer).copied()),
            flow: *flow,
            packets: count(&stats.received_rtp),
            lost: count(&stats.lost_rtp),
        })
    });
    let mut flows: Vec<_> = flows.collect();
    flows.sort_by(|a, b| {
        let key = |f: &MediaFlow| {
            (
                f.name.to_lowercase(),
                f.picture.is_some(),
                f.producer.clone(),
            )
        };
        key(a).cmp(&key(b))
    });
    MediaLook {
        at: Instant::now(),
        round_trip,
        flows,
    }
}

pub(crate) struct NativeSession {
    voice: Arc<VoiceSession>,
    video: Option<Arc<VideoSessionSink>>,
    node: Option<NodeSocket>,
    /// What the others were last told of this person, and to how many it was told.
    told: Mutex<Option<Told>>,
    /// What is sent, to be changed without the others noticing an end.
    relays: Mutex<HashMap<VideoKind, Relay>>,
}

/// Muted, deafened, shares a screen, shows a camera, and how many others there are.
type Told = (bool, bool, bool, bool, usize);

impl NativeVoice {
    /// Connect to the server that has the room, and pass on what it says about it.
    async fn go_to(
        &self,
        node: &str,
        request: &JoinVoice,
        generation: u32,
    ) -> Result<NodeSocket, String> {
        let opened = self.media.usual.to_node(node, NODE_LIMIT).await;
        let (rt, mut events) = opened.map_err(|error| error.to_string())?;
        let rt = Arc::new(rt);
        let lost = Arc::new(AtomicBool::new(false));
        let (attempt, gone) = (request.attempt, lost.clone());
        let (producers, control) = (self.producers.clone(), self.control.clone());
        let pump = tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                match event {
                    RealtimeEvent::Authenticated { generation: 1 } => {}
                    RealtimeEvent::Other { event, payload } if is_room_event(&event) => {
                        let _ = producers.try_send(ProducerEvent {
                            attempt,
                            generation,
                            name: event,
                            payload,
                        });
                    }
                    RealtimeEvent::Other { event, payload }
                        if event.starts_with("controlpass:") =>
                    {
                        let _ = control.send((event, payload));
                    }
                    // A new connection is a stranger to the room.
                    RealtimeEvent::Authenticated { .. }
                    | RealtimeEvent::Disconnected { .. }
                    | RealtimeEvent::SessionEnded => break,
                    _ => {}
                }
            }
            gone.store(true, Ordering::Release);
        });
        let tasks = [pump, (self.keep)(rt.clone())];
        *self.media.own.lock().unwrap() = Some(rt.clone());
        Ok(NodeSocket { rt, lost, tasks })
    }

    async fn leave_node(&self, node: Option<NodeSocket>) {
        if let Some(node) = node {
            *self.media.own.lock().unwrap() = None;
            let _ = tokio::time::timeout(LOST_PAUSE, node.rt.disconnect()).await;
        }
    }
}

/// What a room says about who is there and what they send.
pub(crate) fn is_room_event(event: &str) -> bool {
    matches!(
        event,
        "sfu:new-producer"
            | "sfu:producer-closed"
            | "sfu:peer-joined"
            | "sfu:peer-left"
            | "sfu:video-codecs"
            | "voice:peer-state"
    )
}

struct CaptureCancellation(Arc<AtomicBool>);

impl Drop for CaptureCancellation {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}

impl VoiceDriver for NativeVoice {
    type Session = NativeSession;

    async fn join(
        &self,
        request: &JoinVoice,
        generation: u32,
        cancelled: impl Future<Output = ()> + Send,
    ) -> Result<Self::Session, String> {
        let mut cancelled = std::pin::pin!(cancelled);
        let mut node: Option<NodeSocket> = None;
        let mut moves = 0;
        let joined = loop {
            let choice = self.devices.lock().unwrap().clone();
            let controls = self.controls.clone();
            // Opening devices can block (server round trips): keep it off the async workers. A
            // missing or failing device fails the join visibly; there is no silent stand-in.
            let listen = request.listen;
            let opening = tokio::task::spawn_blocking(move || {
                if listen {
                    return Ok((None, open_speaker(&choice, controls)?));
                }
                open_devices(&choice, controls).map(|(mic, speaker)| (Some(mic), speaker))
            });
            let opened = opening.await.map_err(|e| e.to_string()).flatten();
            let (mic, speaker) = match opened {
                Ok(devices) => devices,
                Err(error) => break Err(error),
            };
            let (rt, at) = match &node {
                Some(node) => (node.rt.clone(), node.rt.generation()),
                None => (self.media.usual.clone(), generation),
            };
            let result = VoiceSession::join_for_generation_until(
                rt,
                at,
                &request.channel_id,
                Some(&request.server_id),
                mic.map(|mic| Box::new(mic) as _),
                speaker,
                cancelled.as_mut(),
            )
            .await;
            let error = match result {
                Ok(voice) => break Ok(voice),
                Err(error) => error,
            };
            let Some(owner) = error.room_is_on().filter(|_| moves < MOVES) else {
                break Err(error.to_string());
            };
            moves += 1;
            self.leave_node(node.take()).await;
            let opened = tokio::select! {
                biased;
                () = &mut cancelled => break Err(error.to_string()),
                opened = self.go_to(owner, request, generation) => opened,
            };
            match opened {
                Ok(opened) => node = Some(opened),
                Err(error) => break Err(error),
            }
        };
        let voice = match joined {
            Ok(voice) => voice,
            Err(error) => {
                self.leave_node(node).await;
                return Err(error);
            }
        };
        if let Some(bits) = request.bitrate {
            voice.set_audio_bitrate(bits);
        }
        let video = if bridge_voice::video::VIDEO_CODEC_BUILT {
            let sink = Arc::new(self.video_tiles.start_session());
            if let Err(error) = voice.attach_video(sink.clone()).await {
                eprintln!("could not attach remote video: {error}");
            }
            Some(sink)
        } else {
            None
        };
        *self.measured.lock().unwrap() = Arc::downgrade(&voice);
        Ok(NativeSession {
            voice,
            video,
            node,
            told: Mutex::default(),
            relays: Mutex::default(),
        })
    }

    fn set_talk_admission(&self, attempt: Option<u64>) {
        self.talk_control.set_admission(attempt);
    }

    fn set_room(&self, room: Option<Room>) {
        self.room.send_if_modified(|current| {
            let changed = *current != room;
            *current = room;
            changed
        });
    }

    fn levels(&self) -> Option<AudioLevels> {
        let pct = |x: f32| (x.clamp(0.0, 1.0) * 100.0).round() as u8;
        Some(AudioLevels {
            mic: pct(self.controls.input_level()),
            speaker: pct(self.controls.output_level()),
            transmitting: self.controls.transmitting(),
        })
    }

    async fn release(&self, session: Self::Session, generation: Option<u32>) {
        if let Some(video) = session.video {
            video.close();
        }
        // A connection of its own does not care what happened to the usual one.
        if session.node.is_some() || generation == Some(self.media.usual.generation()) {
            session.voice.leave().await;
        } else {
            session.voice.close_local().await;
        }
        self.leave_node(session.node).await;
    }

    fn lost(&self, session: &Self::Session) -> bool {
        let node = session.node.as_ref();
        node.is_some_and(|node| node.lost.load(Ordering::Acquire))
    }

    async fn producer(
        &self,
        session: &Self::Session,
        name: &str,
        payload: &Value,
    ) -> Result<(), String> {
        session
            .voice
            .handle_event(name, payload)
            .await
            .map_err(|error| error.to_string())
    }

    async fn start_capture(
        &self,
        session: &Self::Session,
        share: Share,
        mut cancel: watch::Receiver<bool>,
    ) -> Result<(), String> {
        let kind = share.target.kind();
        if *cancel.borrow() {
            return Ok(());
        }
        let sends = || {
            let stats = session.voice.stats();
            let key = kind.producer_key();
            stats.video_producers.contains_key(key)
                && !stats.video_sources_ended.iter().any(|ended| ended == key)
        };
        let before = session.relays.lock().unwrap().get(&kind).cloned();
        let before = before.filter(|_| sends());
        // Not every system gives a camera away twice, not even to the same program.
        if let Some(relay) = &before
            && kind == VideoKind::Camera
            && !cfg!(target_os = "macos")
        {
            relay.pause();
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        let cancel_on_drop = CaptureCancellation(cancelled.clone());
        let wanted = share.clone();
        let source = tokio::select! {
            biased;
            _ = cancel.changed() => return Ok(()),
            result = tokio::task::spawn_blocking(move || {
                media::open(share, || cancelled.load(Ordering::Acquire))
            }) => result.map_err(|error| error.to_string())??,
        };
        drop(cancel_on_drop);
        // The one before stays until the new one is there; without permission nothing is lost.
        if let Some(relay) = before
            && sends()
        {
            relay.change(source, wanted);
            return Ok(());
        }
        self.stop_capture(session, kind).await?;
        let (relay, source) = Relay::new(source, wanted);
        let mirror = relay.clone();
        session.relays.lock().unwrap().insert(kind, relay);
        let source: Box<dyn bridge_voice::video::VideoSource> = match &session.video {
            Some(pictures) => {
                let pictures = pictures.clone();
                Box::new(Preview::new(Box::new(source), pictures, kind, move || {
                    mirror.mirrored()
                }))
            }
            None => Box::new(source),
        };
        // Keep polling once SDP or signaling can change. A late acknowledgement
        // must still be handled so the server's producer can be closed.
        session
            .voice
            .start_video_until(kind, source, || *cancel.borrow())
            .await
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    fn pause_capture(&self, session: &Self::Session, kind: VideoKind) {
        if let Some(relay) = session.relays.lock().unwrap().get(&kind) {
            relay.pause();
        }
    }

    fn shared(&self, session: &Self::Session) -> Vec<(Share, bool)> {
        let relays = session.relays.lock().unwrap();
        relays.values().map(Relay::now).collect()
    }

    async fn stop_capture(&self, session: &Self::Session, kind: VideoKind) -> Result<(), String> {
        session.relays.lock().unwrap().remove(&kind);
        session
            .voice
            .stop_video(kind)
            .await
            .map_err(|error| error.to_string())
    }

    async fn tell_state(&self, session: &Self::Session) {
        let stats = session.voice.stats();
        let sends = |key| stats.video_producers.contains_key(key);
        let (muted, deafened) = (self.controls.muted(), self.controls.deafened());
        // Who enters later has not heard it, so it is said again.
        let now = (
            muted,
            deafened,
            sends("screen"),
            sends("video"),
            stats.people.len(),
        );
        if session.told.lock().unwrap().replace(now) != Some(now) {
            let _ = session.voice.tell_state(muted, deafened).await;
        }
        let wanted = session.video.as_ref().map(|video| video.news());
        for (producer, want) in wanted.into_iter().flatten() {
            let _ = session.voice.want_video(&producer, want).await;
        }
    }

    async fn reap_capture(&self, session: &Self::Session) {
        let stats = session.voice.stats();
        for key in stats
            .video_sources_ended
            .iter()
            .filter(|key| stats.video_producers.contains_key(*key))
        {
            if let Some(kind) = VideoKind::from_producer_key(key) {
                let _ = session.voice.stop_video(kind).await;
            }
        }
        let _ = session.voice.settle_codecs().await;
    }

    async fn round_trip(&self, session: &Self::Session) -> Option<Duration> {
        session.voice.round_trip().await
    }

    fn stats(&self, session: &Self::Session) -> VoiceStats {
        let stats = session.voice.stats();
        self.controls.set_owners(&stats.owners);
        if let Some(video) = &session.video {
            for (producer, user) in &stats.owners {
                if let Some(name) = stats.people.get(user).filter(|name| !name.is_empty()) {
                    video.of(producer, user, name);
                }
            }
        }
        stats
    }
}

/// What was sent of each producer when it was looked at last.
type Sent = HashMap<String, (Instant, u64, u64)>;

fn capture_status(
    stats: &VoiceStats,
    shared: Vec<(Share, bool)>,
    round_trip: Option<Duration>,
    sent: &mut Sent,
) -> CaptureStatus {
    let producer = |kind: VideoKind| stats.video_producers.get(kind.producer_key());
    let now = Instant::now();
    let mut later = Sent::new();
    let running = shared.into_iter().filter_map(|(share, paused)| {
        let id = producer(share.target.kind())?;
        let real = stats.flows.get(id).and_then(|flow| {
            later.insert(id.clone(), (now, flow.frames, flow.bytes));
            let (at, frames, bytes) = sent.get(id)?;
            let took = now.duration_since(*at).as_secs_f64();
            let each = |now: u64, then: u64| now.saturating_sub(then) as f64 / took.max(0.001);
            Some(Real {
                size: flow.size,
                fps: each(flow.frames, *frames).round() as u32,
                kbps: (each(flow.bytes, *bytes) * 8. / 1000.).round() as u32,
                codec: stats
                    .sends_in
                    .get(&share.target.kind())
                    .copied()
                    .unwrap_or_default(),
                round_trip,
            })
        });
        Some(Running {
            share,
            paused,
            real: real.filter(|real| real.size != (0, 0)),
        })
    });
    let mut running: Vec<_> = running.collect();
    running.sort_by_key(|r| r.share.target.kind() == VideoKind::Camera);
    *sent = later;
    CaptureStatus {
        camera: producer(VideoKind::Camera).is_some(),
        screen: producer(VideoKind::Screen).is_some(),
        running,
        most_kbps: stats.limits,
        codec: stats.would_send,
    }
}

pub(crate) fn room_of(request: &JoinVoice, generation: u32, stats: &VoiceStats) -> Room {
    Room {
        attempt: request.attempt,
        generation,
        channel_id: request.channel_id.clone(),
        sharing: stats
            .video_producers
            .contains_key(VideoKind::Screen.producer_key()),
        people: stats.people.clone().into_iter().collect(),
        screens: stats.remote_screens.values().cloned().collect(),
    }
}

/// Somebody is shown as speaking until this long after the last sound: words have gaps.
const SPEAKS: Duration = Duration::from_millis(600);

/// The others in the room by name, and who of them can be heard.
fn people_of(stats: &VoiceStats) -> Vec<VoicePerson> {
    let speaks = |id: &str| {
        let lately = |at: &Instant| at.elapsed() < SPEAKS;
        let mut heard = stats.heard.iter().filter(|(_, at)| lately(at));
        heard.any(|(producer, _)| stats.owners.get(producer).is_some_and(|user| user == id))
    };
    let about = |id: &str| stats.about.get(id);
    let color = |id: &str| {
        let color = about(id)?.color.as_deref()?.strip_prefix('#')?;
        (color.len() == 6).then(|| u32::from_str_radix(color, 16).ok())?
    };
    let sends = |id: &str, kind| {
        let mut sent = stats.pictures.iter().filter(|(_, sent)| **sent == kind);
        sent.any(|(producer, _)| stats.owners.get(producer).is_some_and(|user| user == id))
    };
    let mut people: Vec<_> = (stats.people.iter())
        .map(|(id, name)| VoicePerson {
            id: id.clone(),
            name: name.clone(),
            color: color(id),
            muted: about(id).is_some_and(|about| about.muted),
            deafened: about(id).is_some_and(|about| about.deafened),
            speaking: speaks(id),
            shares: sends(id, VideoKind::Screen),
            camera: sends(id, VideoKind::Camera),
        })
        .collect();
    people.sort_by(|a, b| (a.name.to_lowercase(), &a.id).cmp(&(b.name.to_lowercase(), &b.id)));
    people
}

/// The sound packets come and lost of each person heard, by person: pictures are left out, as they are not what
/// makes somebody hard to understand.
fn hearing_counts(stats: &VoiceStats) -> HashMap<String, (u64, u64)> {
    let mut counts: HashMap<String, (u64, u64)> = HashMap::new();
    for (producer, user) in &stats.owners {
        if stats.pictures.contains_key(producer) || *producer == stats.producer_id {
            continue;
        }
        let of = |all: &HashMap<String, u64>| all.get(producer).copied().unwrap_or(0);
        let count = counts.entry(user.clone()).or_default();
        count.0 += of(&stats.received_rtp);
        count.1 += of(&stats.lost_rtp);
    }
    counts
}

fn publish(
    ui: &mpsc::UnboundedSender<NetEvent>,
    request: &JoinVoice,
    phase: VoicePhase,
    stats: VoiceStats,
) {
    let _ = ui.send(NetEvent::Voice {
        attempt: request.attempt,
        status: VoiceUi {
            channel_id: request.channel_id.clone(),
            phase,
            sent_frames: stats.sent_frames,
            peers: stats.consumers,
            received_rtp: stats.received_rtp.values().sum(),
            lost_rtp: stats.lost_rtp.values().sum(),
        },
    });
}

fn publish_connected(
    ui: &mpsc::UnboundedSender<NetEvent>,
    control: &watch::Receiver<VoiceControl>,
    request: &JoinVoice,
    generation: u32,
    stats: VoiceStats,
    on_connected: impl FnOnce(),
) {
    let current = control.borrow();
    if current.online
        && !current.revoked
        && !current.shutdown
        && current.generation == generation
        && current.requested.as_ref() == Some(request)
    {
        // Serialize publication with transport changes. No network work
        // occurs while observing the control state.
        on_connected();
        publish(ui, request, VoicePhase::Connected, stats);
    }
}

async fn join_intent_changed(control: &mut watch::Receiver<VoiceControl>, joining: &VoiceControl) {
    while *control.borrow_and_update() == *joining {
        if control.changed().await.is_err() {
            return;
        }
    }
}

/// Cancel a stale setup cooperatively, then await cleanup before using the socket again.
/// The server may have admitted the previous peer before acknowledging it.
pub(crate) async fn run_voice<D: VoiceDriver>(
    driver: D,
    mut control: watch::Receiver<VoiceControl>,
    mut signals: mpsc::Receiver<ProducerEvent>,
    mut captures: mpsc::UnboundedReceiver<CaptureCommand>,
    ui: mpsc::UnboundedSender<NetEvent>,
) {
    let mut last_attempt = None;
    loop {
        let current = control.borrow_and_update().clone();
        if current.shutdown || control.has_changed().is_err() {
            return;
        }
        let Some(request) = current.requested.as_ref() else {
            if control.changed().await.is_err() {
                return;
            }
            continue;
        };

        let key = (request.attempt, current.generation);
        if current.revoked {
            publish(
                &ui,
                request,
                VoicePhase::Failed(crate::i18n::t(crate::i18n::Msg::VoiceAccessRemoved).into()),
                VoiceStats::default(),
            );
        } else if !current.online {
            publish(&ui, request, VoicePhase::Joining, VoiceStats::default());
        } else if last_attempt != Some(key) {
            last_attempt = Some(key);
            // Producer notifications from before this join race with Socket.IO
            // room teardown. Existing producers are included in sfu:joined.
            while signals.try_recv().is_ok() {}
            publish(&ui, request, VoicePhase::Joining, VoiceStats::default());
            let result = driver
                .join(
                    request,
                    current.generation,
                    join_intent_changed(&mut control, &current),
                )
                .await;
            let still_current = *control.borrow() == current && control.has_changed().is_ok();
            match result {
                Ok(session) => {
                    let mut lost = false;
                    if still_current {
                        let stats = driver.stats(&session);
                        let room = room_of(request, current.generation, &stats);
                        publish_connected(
                            &ui,
                            &control,
                            request,
                            current.generation,
                            stats,
                            || driver.set_talk_admission(Some(request.attempt)),
                        );
                        // After "connected", or the view would drop what follows from it.
                        driver.set_room(Some(room));
                        lost = poll_session(
                            &driver,
                            &session,
                            request,
                            current.generation,
                            &mut control,
                            &mut signals,
                            &mut captures,
                            &ui,
                        )
                        .await;
                    }
                    driver.set_talk_admission(None);
                    // First of all: control of this computer ends with the room.
                    driver.set_room(None);
                    let next = control.borrow().clone();
                    let generation = (next.online && next.generation == current.generation)
                        .then_some(current.generation);
                    driver.release(session, generation).await;
                    if lost {
                        last_attempt = None;
                        publish(&ui, request, VoicePhase::Joining, VoiceStats::default());
                        tokio::select! {
                            biased;
                            _ = control.changed() => control.mark_changed(),
                            () = tokio::time::sleep(LOST_PAUSE) => {}
                        }
                    }
                }
                Err(error) if still_current => {
                    publish(
                        &ui,
                        request,
                        VoicePhase::Failed(error),
                        VoiceStats::default(),
                    );
                }
                Err(_) => {}
            }
            continue;
        }
        if control.changed().await.is_err() {
            return;
        }
    }
}

struct PendingCapture<'a> {
    done: Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>>,
    cancel_open: Option<watch::Sender<bool>>,
}

/// Until the room is to be left. `true`: it was lost, and is still wanted.
#[allow(clippy::too_many_arguments)]
async fn poll_session<D: VoiceDriver>(
    driver: &D,
    session: &D::Session,
    request: &JoinVoice,
    generation: u32,
    control: &mut watch::Receiver<VoiceControl>,
    signals: &mut mpsc::Receiver<ProducerEvent>,
    captures: &mut mpsc::UnboundedReceiver<CaptureCommand>,
    ui: &mpsc::UnboundedSender<NetEvent>,
) -> bool {
    let mut tick =
        tokio::time::interval_at(tokio::time::Instant::now() + STATS_INTERVAL, STATS_INTERVAL);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut listen = tokio::time::interval(LISTEN_EVERY);
    listen.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut people: Vec<VoicePerson> = vec![];
    let mut capture: Option<PendingCapture<'_>> = None;
    let mut producer: Option<Pin<Box<dyn Future<Output = ()> + Send + '_>>> = None;
    let mut stops = VecDeque::new();
    let (mut looks, mut sent, mut status) = (0u32, Sent::new(), CaptureStatus::default());
    loop {
        if capture.is_none()
            && let Some(kind) = stops.pop_front()
        {
            capture = Some(PendingCapture {
                done: Box::pin(driver.stop_capture(session, kind)),
                cancel_open: None,
            });
        }
        tokio::select! {
            biased;
            _ = control.changed() => return false,
            command = captures.recv() => {
                let Some(command) = command else { return false };
                if command.attempt != request.attempt || command.generation != generation {
                    continue;
                }
                match command.action {
                    CaptureAction::Start(share) if capture.is_none() => {
                        let (cancel, receiver) = watch::channel(false);
                        capture = Some(PendingCapture {
                            done: Box::pin(driver.start_capture(session, share, receiver)),
                            cancel_open: Some(cancel),
                        });
                    }
                    CaptureAction::Start(_) => {
                        let _ = ui.send(NetEvent::CaptureError {
                            attempt: request.attempt,
                            error: crate::i18n::t(crate::i18n::Msg::ShareAlreadyOpen).into(),
                        });
                    }
                    CaptureAction::Pause(kind) => driver.pause_capture(session, kind),
                    CaptureAction::Stop(kind) => {
                        if let Some(cancel) = capture.as_ref().and_then(|pending| pending.cancel_open.as_ref()) {
                            cancel.send_replace(true);
                        }
                        if !stops.contains(&kind) {
                            stops.push_back(kind);
                        }
                    }
                }
            }
            result = async { capture.as_mut().expect("pending capture action").done.as_mut().await }, if capture.is_some() => {
                capture = None;
                // Control must end with the share, not at the next tick.
                driver.set_room(Some(room_of(request, generation, &driver.stats(session))));
                if let Err(error) = result {
                    let _ = ui.send(NetEvent::CaptureError { attempt: request.attempt, error });
                }
            }
            // Said only when it changes: a silent room draws nothing.
            _ = listen.tick() => {
                let now = people_of(&driver.stats(session));
                if people != now {
                    let event = NetEvent::VoicePeople { attempt: request.attempt, people: now.clone() };
                    let _ = ui.send(event);
                    people = now;
                }
                tokio::select! {
                    biased;
                    _ = control.changed() => return false,
                    _ = driver.tell_state(session) => {}
                }
            }
            _ = tick.tick() => {
                if driver.lost(session) {
                    return true;
                }
                if capture.is_none() {
                    tokio::select! {
                        biased;
                        _ = control.changed() => return false,
                        _ = driver.reap_capture(session) => {}
                    }
                }
                let stats = driver.stats(session);
                // Over a second, or the figures jump.
                looks += 1;
                if looks % 2 == 0 {
                    let shared = driver.shared(session);
                    let trip = match shared.is_empty() {
                        true => None,
                        false => driver.round_trip(session).await,
                    };
                    status = capture_status(&stats, shared, trip, &mut sent);
                } else {
                    let real = |kind| status.running(kind).and_then(|r| r.real);
                    let (screen, camera) = (real(VideoKind::Screen), real(VideoKind::Camera));
                    status = capture_status(&stats, driver.shared(session), None, &mut sent.clone());
                    for one in &mut status.running {
                        one.real = match one.share.target.kind() {
                            VideoKind::Screen => screen,
                            VideoKind::Camera => camera,
                        };
                    }
                }
                if looks % 2 == 0 {
                    let _ = ui.send(NetEvent::Hearing(hearing_counts(&stats)));
                }
                let room = room_of(request, generation, &stats);
                publish_connected(ui, control, request, generation, stats, || {});
                driver.set_room(Some(room));
                let _ = ui.send(NetEvent::CaptureStatus { attempt: request.attempt, status: status.clone() });
                if let Some(levels) = driver.levels() {
                    let _ = ui.send(NetEvent::AudioLevels(levels));
                }
            }
            _ = async { producer.as_mut().expect("pending producer event").as_mut().await }, if producer.is_some() => {
                producer = None;
            }
            signal = signals.recv(), if producer.is_none() => {
                let Some(signal) = signal else { return false };
                if signal.attempt != request.attempt || signal.generation != generation {
                    continue;
                }
                producer = Some(Box::pin(async move {
                    if let Err(error) = driver.producer(session, &signal.name, &signal.payload).await {
                        eprintln!("voice event {}: {error}", signal.name);
                    }
                }));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_person_is_counted_by_their_sound_and_not_by_their_pictures_or_this_client() {
        let mut stats = VoiceStats {
            producer_id: "own".into(),
            ..VoiceStats::default()
        };
        for (producer, user) in [
            ("a1", "ada"),
            ("a2", "ada"),
            ("b1", "bob"),
            ("bs", "bob"),
            ("own", "ben"),
        ] {
            stats.owners.insert(producer.into(), user.into());
        }
        stats.pictures.insert("bs".into(), VideoKind::Screen);
        for (producer, came, lost) in [
            ("a1", 100, 1),
            ("a2", 50, 2),
            ("b1", 80, 0),
            ("bs", 900, 90),
            ("own", 5, 5),
        ] {
            stats.received_rtp.insert(producer.into(), came);
            stats.lost_rtp.insert(producer.into(), lost);
        }
        let counts = hearing_counts(&stats);
        assert_eq!(counts.get("ada"), Some(&(150, 3)), "both of her sounds");
        assert_eq!(counts.get("bob"), Some(&(80, 0)), "his screen left out");
        assert_eq!(
            counts.get("ben"),
            None,
            "what this client sends is not heard here"
        );
    }
    use tokio::sync::oneshot;

    #[test]
    fn who_was_heard_lately_speaks() {
        let mut stats = VoiceStats::default();
        for (id, name) in [("u1", "Zoe"), ("u2", "ada"), ("u3", "Bora")] {
            stats.people.insert(id.into(), name.into());
        }
        stats.owners.insert("p1".into(), "u1".into());
        stats.owners.insert("p2".into(), "u2".into());
        stats.heard.insert("p1".into(), Instant::now());
        let long_ago = Instant::now().checked_sub(SPEAKS * 2).unwrap();
        stats.heard.insert("p2".into(), long_ago);
        let silent = bridge_voice::About {
            color: Some("#1ac59e".into()),
            muted: true,
            deafened: false,
        };
        stats.about.insert("u3".into(), silent);
        let people = people_of(&stats);
        assert_eq!((people[1].color, people[1].muted), (Some(0x1ac59e), true));
        let seen: Vec<_> = people.iter().map(|p| (&*p.name, p.speaking)).collect();
        assert_eq!(seen, [("ada", false), ("Bora", false), ("Zoe", true)]);

        stats.pictures.insert("shown".into(), VideoKind::Screen);
        stats.owners.insert("shown".into(), "u3".into());
        let people = people_of(&stats);
        assert!(
            people
                .iter()
                .all(|p| p.shares == (p.id == "u3") && !p.camera)
        );

        // What nobody is known to send is not told of.
        stats.producer_id = "own".into();
        for producer in ["own", "shown", "stranger"] {
            stats
                .flows
                .insert(producer.into(), bridge_voice::Flow::default());
        }
        let look = media_look(&stats, None);
        let told = look.flows.iter().map(|f| (&*f.producer, f.picture));
        let told: Vec<_> = told.collect();
        assert_eq!(told, [("own", None), ("shown", Some(VideoKind::Screen))]);
    }

    type TestResult = Result<u64, String>;
    /// A session whose own connection is gone.
    const LOST_SESSION: u64 = 404;

    enum Call {
        Join(JoinVoice, u32, oneshot::Sender<TestResult>),
        CancelJoin(u64, oneshot::Sender<()>),
        Release(u64, Option<u32>, oneshot::Sender<()>),
        Producer(u64, String),
        #[cfg(target_os = "linux")]
        OpenCapture(oneshot::Sender<()>),
        #[cfg(target_os = "linux")]
        PublishCapture(oneshot::Sender<()>),
        #[cfg(target_os = "linux")]
        StopCapture(VideoKind),
    }

    struct ControlledVoice {
        calls: mpsc::UnboundedSender<Call>,
        honour_cancellation: bool,
        room: watch::Sender<Option<Room>>,
        /// The share as the session's statistics report it.
        sharing: Arc<Mutex<bool>>,
    }

    impl VoiceDriver for ControlledVoice {
        type Session = u64;

        async fn join(
            &self,
            request: &JoinVoice,
            generation: u32,
            cancelled: impl Future<Output = ()> + Send,
        ) -> TestResult {
            let (complete, done) = oneshot::channel();
            assert!(
                self.calls
                    .send(Call::Join(request.clone(), generation, complete))
                    .is_ok()
            );
            if !self.honour_cancellation {
                // Simulate admission succeeding before the cancellation is observed.
                return done.await.unwrap();
            }
            tokio::select! {
                result = done => result.unwrap(),
                () = cancelled => {
                    let (complete, cleanup) = oneshot::channel();
                    assert!(self.calls.send(Call::CancelJoin(request.attempt, complete)).is_ok());
                    cleanup.await.unwrap();
                    Err("cancelled".into())
                }
            }
        }

        async fn release(&self, session: Self::Session, generation: Option<u32>) {
            let (complete, done) = oneshot::channel();
            assert!(
                self.calls
                    .send(Call::Release(session, generation, complete))
                    .is_ok()
            );
            done.await.unwrap();
        }

        async fn producer(
            &self,
            session: &Self::Session,
            _name: &str,
            payload: &Value,
        ) -> Result<(), String> {
            let producer = payload["producerId"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            assert!(self.calls.send(Call::Producer(*session, producer)).is_ok());
            Ok(())
        }

        #[cfg(target_os = "linux")]
        async fn start_capture(
            &self,
            _session: &Self::Session,
            _share: Share,
            mut cancel: watch::Receiver<bool>,
        ) -> Result<(), String> {
            let (opened, wait_open) = oneshot::channel();
            assert!(self.calls.send(Call::OpenCapture(opened)).is_ok());
            tokio::select! {
                biased;
                _ = cancel.changed() => return Ok(()),
                result = wait_open => result.unwrap(),
            }
            let (published, wait_publish) = oneshot::channel();
            assert!(self.calls.send(Call::PublishCapture(published)).is_ok());
            wait_publish.await.unwrap();
            Ok(())
        }

        #[cfg(target_os = "linux")]
        async fn stop_capture(
            &self,
            _session: &Self::Session,
            kind: VideoKind,
        ) -> Result<(), String> {
            assert!(self.calls.send(Call::StopCapture(kind)).is_ok());
            Ok(())
        }

        fn stats(&self, session: &Self::Session) -> VoiceStats {
            let screen = (*self.sharing.lock().unwrap()).then(|| ("screen".into(), "p1".into()));
            VoiceStats {
                sent_frames: *session,
                video_producers: screen.into_iter().collect(),
                ..VoiceStats::default()
            }
        }

        fn set_room(&self, room: Option<Room>) {
            self.room.send_replace(room);
        }

        fn lost(&self, session: &Self::Session) -> bool {
            *session == LOST_SESSION
        }
    }

    struct Scenario {
        control: watch::Sender<VoiceControl>,
        calls: mpsc::UnboundedReceiver<Call>,
        state: mpsc::UnboundedReceiver<NetEvent>,
        runner: tokio::task::JoinHandle<()>,
        signals: mpsc::Sender<ProducerEvent>,
        room: watch::Receiver<Option<Room>>,
        #[cfg(target_os = "linux")]
        sharing: Arc<Mutex<bool>>,
        #[cfg(target_os = "linux")]
        captures: mpsc::UnboundedSender<CaptureCommand>,
        #[cfg(not(target_os = "linux"))]
        _captures: mpsc::UnboundedSender<CaptureCommand>,
    }

    impl Scenario {
        fn new() -> Self {
            Self::with_join_cancellation(false)
        }

        fn with_join_cancellation(honour_cancellation: bool) -> Self {
            let (control, latest) = watch::channel(VoiceControl {
                generation: 1,
                online: true,
                ..VoiceControl::default()
            });
            let (test, calls) = mpsc::unbounded_channel();
            let (ui, state) = mpsc::unbounded_channel();
            let (signals, received) = mpsc::channel(8);
            let (captures, commands) = mpsc::unbounded_channel();
            let (room_sender, room) = watch::channel(None);
            let sharing = Arc::new(Mutex::new(false));
            let driver = ControlledVoice {
                calls: test,
                honour_cancellation,
                room: room_sender,
                sharing: sharing.clone(),
            };
            let runner = tokio::spawn(run_voice(driver, latest, received, commands, ui));
            Self {
                control,
                calls,
                state,
                runner,
                signals,
                room,
                #[cfg(target_os = "linux")]
                sharing,
                #[cfg(target_os = "linux")]
                captures,
                #[cfg(not(target_os = "linux"))]
                _captures: captures,
            }
        }

        fn request(&self, attempt: u64) {
            self.control.send_modify(|control| {
                control.requested = Some(JoinVoice {
                    attempt,
                    server_id: "server".into(),
                    channel_id: format!("channel-{attempt}"),
                    bitrate: None,
                    listen: false,
                });
                control.revoked = false;
            });
        }

        async fn next_call(&mut self) -> Call {
            tokio::time::timeout(Duration::from_secs(2), self.calls.recv())
                .await
                .unwrap()
                .unwrap()
        }

        async fn joining(&mut self, expected: u64) -> oneshot::Sender<TestResult> {
            let Call::Join(request, generation, complete) = self.next_call().await else {
                panic!("expected join");
            };
            assert_eq!(request.attempt, expected);
            assert_eq!(generation, self.control.borrow().generation);
            let status = self.status(expected).await;
            assert_eq!(status.phase, VoicePhase::Joining);
            complete
        }

        async fn release(&mut self, expected: u64, generation: Option<u32>) -> oneshot::Sender<()> {
            let Call::Release(session, release_generation, complete) = self.next_call().await
            else {
                panic!("expected release");
            };
            assert_eq!((session, release_generation), (expected, generation));
            complete
        }

        async fn cancelling(&mut self, expected: u64) -> oneshot::Sender<()> {
            let Call::CancelJoin(attempt, complete) = self.next_call().await else {
                panic!("expected cancelled join");
            };
            assert_eq!(attempt, expected);
            complete
        }

        async fn status(&mut self, expected: u64) -> VoiceUi {
            let event = tokio::time::timeout(Duration::from_secs(2), self.state.recv())
                .await
                .unwrap();
            let Some(NetEvent::Voice { attempt, status }) = event else {
                panic!("expected voice status");
            };
            assert_eq!(attempt, expected);
            status
        }

        fn stop(&self) {
            self.control.send_modify(|control| control.shutdown = true);
        }

        async fn connected(&mut self, attempt: u64, session: u64) {
            self.joining(attempt).await.send(Ok(session)).unwrap();
            let status = self.status(attempt).await;
            assert_eq!(status.phase, VoicePhase::Connected);
            assert_eq!(status.sent_frames, session);
        }

        /// Let the runner make progress without completing anything it waits on.
        async fn settle(&self) {
            for _ in 0..20 {
                tokio::task::yield_now().await;
            }
        }

        fn producer_event(&self, attempt: u64, generation: u32, producer: &str) -> ProducerEvent {
            ProducerEvent {
                attempt,
                generation,
                name: "sfu:new-producer".into(),
                payload: serde_json::json!({"producerId": producer, "kind": "audio"}),
            }
        }

        #[cfg(target_os = "linux")]
        fn capture(&self, action: CaptureAction) {
            self.captures
                .send(CaptureCommand {
                    attempt: 1,
                    generation: 1,
                    action,
                })
                .unwrap();
        }
    }

    #[tokio::test]
    async fn the_room_is_gone_for_controller_pass_before_the_session_is_released() {
        let mut scenario = Scenario::new();
        scenario.request(1);
        scenario.connected(1, 1).await;
        scenario.settle().await;
        let room = scenario.room.borrow().clone().expect("in a room");
        assert_eq!((room.attempt, room.generation), (1, 1));
        assert_eq!(room.channel_id, "channel-1");
        scenario.control.send_modify(|c| c.requested = None);
        // Leaving has only begun: the media connections are still open.
        let released = scenario.release(1, Some(1)).await;
        assert_eq!(*scenario.room.borrow(), None);
        released.send(()).unwrap();
        scenario.stop();
        scenario.runner.await.unwrap();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn the_end_of_a_share_reaches_controller_pass_before_the_next_tick() {
        let mut scenario = Scenario::new();
        *scenario.sharing.lock().unwrap() = true;
        scenario.request(1);
        scenario.connected(1, 1).await;
        scenario.settle().await;
        // The first tick is immediate; the next one is half a second away.
        scenario.status(1).await;
        scenario.settle().await;
        assert!(scenario.room.borrow().as_ref().unwrap().sharing);
        *scenario.sharing.lock().unwrap() = false;
        let start = tokio::time::Instant::now();
        scenario.capture(CaptureAction::Stop(VideoKind::Screen));
        let Call::StopCapture(VideoKind::Screen) = scenario.next_call().await else {
            panic!("expected the share to stop");
        };
        let mut room = scenario.room.clone();
        room.wait_for(|r| r.as_ref().is_some_and(|r| !r.sharing))
            .await
            .unwrap();
        assert!(start.elapsed() < Duration::from_millis(200));
        scenario.stop();
        scenario.release(1, Some(1)).await.send(()).unwrap();
        scenario.runner.await.unwrap();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn stop_cancels_device_open_even_when_producer_notifications_are_full() {
        let mut scenario = Scenario::new();
        scenario.request(1);
        scenario.connected(1, 1).await;
        scenario.capture(CaptureAction::Start(
            crate::media::CaptureTarget::DesktopPortal.into(),
        ));
        let Call::OpenCapture(opened) = scenario.next_call().await else {
            panic!("expected capture device open");
        };
        // Stale messages occupy the same capacity as valid SFU notifications.
        for _ in 0..scenario.signals.max_capacity() {
            scenario
                .signals
                .try_send(scenario.producer_event(0, 1, "stale"))
                .unwrap();
        }
        assert_eq!(scenario.signals.capacity(), 0);
        scenario.capture(CaptureAction::Stop(VideoKind::Screen));
        assert!(matches!(
            scenario.next_call().await,
            Call::StopCapture(VideoKind::Screen)
        ));
        assert!(opened.send(()).is_err(), "device open must be cancelled");
        scenario.stop();
        scenario.release(1, Some(1)).await.send(()).unwrap();
        scenario.runner.await.unwrap();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn stop_waits_for_in_flight_publication_to_finish() {
        let mut scenario = Scenario::new();
        scenario.request(1);
        scenario.connected(1, 1).await;
        scenario.capture(CaptureAction::Start(
            crate::media::CaptureTarget::DesktopPortal.into(),
        ));
        let Call::OpenCapture(opened) = scenario.next_call().await else {
            panic!("expected capture device open");
        };
        opened.send(()).unwrap();
        let Call::PublishCapture(published) = scenario.next_call().await else {
            panic!("expected publication to wait for acknowledgement");
        };
        scenario.capture(CaptureAction::Stop(VideoKind::Screen));
        scenario.settle().await;
        assert!(
            scenario.calls.try_recv().is_err(),
            "close must wait for publication"
        );
        published
            .send(())
            .expect("stop must not drop the publication future");
        assert!(matches!(
            scenario.next_call().await,
            Call::StopCapture(VideoKind::Screen)
        ));
        scenario.stop();
        scenario.release(1, Some(1)).await.send(()).unwrap();
        scenario.runner.await.unwrap();
    }

    #[tokio::test]
    async fn concurrent_join_requests_never_overlap_and_the_latest_wins() {
        let mut scenario = Scenario::new();
        scenario.request(1);
        let first = scenario.joining(1).await;
        for attempt in 2..=6 {
            scenario.request(attempt);
            scenario.settle().await;
            assert!(
                scenario.calls.try_recv().is_err(),
                "a second join started while one was in flight"
            );
        }
        first.send(Ok(1)).unwrap();
        scenario.release(1, Some(1)).await.send(()).unwrap();
        scenario.connected(6, 6).await;
        scenario.settle().await;
        assert!(
            scenario.calls.try_recv().is_err(),
            "intermediate attempts 2..5 never joined"
        );
        scenario.stop();
        scenario.release(6, Some(1)).await.send(()).unwrap();
        scenario.runner.await.unwrap();
    }

    #[tokio::test]
    async fn failed_join_reports_failure_and_a_new_attempt_retries() {
        let mut scenario = Scenario::new();
        scenario.request(1);
        scenario
            .joining(1)
            .await
            .send(Err("ICE/DTLS".into()))
            .unwrap();
        assert_eq!(
            scenario.status(1).await.phase,
            VoicePhase::Failed("ICE/DTLS".into())
        );
        scenario.settle().await;
        assert!(
            scenario.calls.try_recv().is_err(),
            "no automatic retry of a failed attempt"
        );
        scenario.request(2);
        scenario.connected(2, 2).await;
        scenario.stop();
        scenario.release(2, Some(1)).await.send(()).unwrap();
        scenario.runner.await.unwrap();
    }

    #[tokio::test]
    async fn network_loss_while_connected_releases_locally_and_rejoins_on_recovery() {
        let mut scenario = Scenario::new();
        scenario.request(1);
        scenario.connected(1, 1).await;
        scenario
            .control
            .send_modify(|control| control.online = false);
        // The old socket is gone: release without signaling (generation None).
        scenario.release(1, None).await.send(()).unwrap();
        assert_eq!(
            scenario.status(1).await.phase,
            VoicePhase::Joining,
            "shown as reconnecting"
        );
        scenario.settle().await;
        assert!(scenario.calls.try_recv().is_err(), "no join while offline");
        scenario.control.send_modify(|control| {
            control.online = true;
            control.generation = 2;
        });
        scenario.connected(1, 7).await;
        scenario.stop();
        scenario.release(7, Some(2)).await.send(()).unwrap();
        scenario.runner.await.unwrap();
    }

    #[tokio::test]
    async fn producer_events_reach_only_the_session_they_were_sent_for() {
        let mut scenario = Scenario::new();
        scenario.request(1);
        scenario.connected(1, 1).await;
        for stale in [
            scenario.producer_event(0, 1, "old-attempt"),
            scenario.producer_event(1, 9, "old-generation"),
        ] {
            scenario.signals.send(stale).await.unwrap();
        }
        scenario
            .signals
            .send(scenario.producer_event(1, 1, "live"))
            .await
            .unwrap();
        let Call::Producer(session, producer) = scenario.next_call().await else {
            panic!("expected the live producer event");
        };
        assert_eq!((session, producer.as_str()), (1, "live"));
        scenario.settle().await;
        assert!(
            scenario.calls.try_recv().is_err(),
            "stale producer events were delivered"
        );
        scenario.stop();
        scenario.release(1, Some(1)).await.send(()).unwrap();
        scenario.runner.await.unwrap();
    }

    #[tokio::test]
    async fn leave_while_connected_releases_with_signaling_and_publishes_nothing_more() {
        let mut scenario = Scenario::new();
        scenario.request(1);
        scenario.connected(1, 1).await;
        scenario
            .control
            .send_modify(|control| control.requested = None);
        let release = scenario.release(1, Some(1)).await;
        assert!(!scenario.runner.is_finished());
        release.send(()).unwrap();
        scenario.settle().await;
        assert!(scenario.state.try_recv().is_err(), "no status after leave");
        // Producer events after leave have no session to reach.
        scenario
            .signals
            .send(scenario.producer_event(1, 1, "late"))
            .await
            .unwrap();
        scenario.settle().await;
        assert!(scenario.calls.try_recv().is_err());
        scenario.stop();
        scenario.runner.await.unwrap();
    }

    #[tokio::test]
    async fn rapid_switch_waits_for_stale_join_cleanup_and_skips_intermediate_target() {
        let mut scenario = Scenario::new();
        scenario.request(1);
        let first = scenario.joining(1).await;
        scenario.request(2);
        scenario.request(3);
        first.send(Ok(1)).unwrap();
        let release = scenario.release(1, Some(1)).await;
        assert!(scenario.calls.try_recv().is_err());
        assert!(scenario.state.try_recv().is_err());
        release.send(()).unwrap();

        scenario.joining(3).await.send(Ok(3)).unwrap();
        let connected = scenario.status(3).await;
        assert_eq!(connected.phase, VoicePhase::Connected);
        assert_eq!(connected.sent_frames, 3);
        scenario.stop();
        scenario.release(3, Some(1)).await.send(()).unwrap();
        scenario.runner.await.unwrap();
    }

    #[tokio::test]
    async fn leave_during_join_disposes_late_success_without_publishing_connection() {
        let mut scenario = Scenario::new();
        scenario.request(1);
        let first = scenario.joining(1).await;
        scenario
            .control
            .send_modify(|control| control.requested = None);
        first.send(Ok(1)).unwrap();
        scenario.release(1, Some(1)).await.send(()).unwrap();
        scenario.stop();
        scenario.runner.await.unwrap();
        assert!(scenario.state.try_recv().is_err());
    }

    #[tokio::test]
    async fn leave_cancels_join_and_replacement_waits_for_rollback() {
        let mut scenario = Scenario::with_join_cancellation(true);
        scenario.request(1);
        let _first = scenario.joining(1).await;
        scenario
            .control
            .send_modify(|control| control.requested = None);
        let rollback = scenario.cancelling(1).await;
        scenario.request(2);
        scenario.settle().await;
        assert!(
            scenario.calls.try_recv().is_err(),
            "replacement raced rollback"
        );
        assert!(
            scenario.state.try_recv().is_err(),
            "a cancelled join published status"
        );
        rollback.send(()).unwrap();
        scenario.connected(2, 2).await;
        scenario.stop();
        scenario.release(2, Some(1)).await.send(()).unwrap();
        scenario.runner.await.unwrap();
    }

    #[tokio::test]
    async fn revocation_cancels_join_and_never_retries_on_same_intent() {
        let mut scenario = Scenario::with_join_cancellation(true);
        scenario.request(1);
        let _first = scenario.joining(1).await;
        scenario
            .control
            .send_modify(|control| control.revoked = true);
        scenario.cancelling(1).await.send(()).unwrap();
        assert_eq!(
            scenario.status(1).await.phase,
            VoicePhase::Failed(crate::i18n::t(crate::i18n::Msg::VoiceAccessRemoved).into()),
        );
        scenario.settle().await;
        assert!(
            scenario.calls.try_recv().is_err(),
            "revoked admission retried"
        );
        scenario.stop();
        scenario.runner.await.unwrap();
    }

    #[tokio::test]
    async fn shutdown_during_join_waits_for_resources_and_publishes_no_late_status() {
        let mut scenario = Scenario::new();
        scenario.request(1);
        let first = scenario.joining(1).await;
        scenario.stop();
        first.send(Ok(1)).unwrap();
        let release = scenario.release(1, Some(1)).await;
        assert!(!scenario.runner.is_finished());
        release.send(()).unwrap();
        scenario.runner.await.unwrap();
        assert!(scenario.state.try_recv().is_err());
    }

    #[tokio::test]
    async fn reconnect_releases_old_media_locally_before_rejoining_and_revocation_stops_retry() {
        let mut scenario = Scenario::new();
        scenario.request(1);
        let first = scenario.joining(1).await;
        scenario
            .control
            .send_modify(|control| control.generation = 2);
        first.send(Ok(1)).unwrap();
        scenario.release(1, None).await.send(()).unwrap();

        scenario.joining(1).await.send(Ok(2)).unwrap();
        assert_eq!(scenario.status(1).await.sent_frames, 2);
        scenario
            .control
            .send_modify(|control| control.revoked = true);
        scenario.release(2, Some(2)).await.send(()).unwrap();
        assert!(matches!(
            scenario.status(1).await.phase,
            VoicePhase::Failed(_)
        ));
        scenario
            .control
            .send_modify(|control| control.generation = 3);
        assert!(matches!(
            scenario.status(1).await.phase,
            VoicePhase::Failed(_)
        ));
        scenario.stop();
        scenario.runner.await.unwrap();
        assert!(scenario.calls.try_recv().is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn a_room_whose_own_connection_is_gone_is_entered_again() {
        let mut scenario = Scenario::new();
        scenario.request(1);
        scenario.connected(1, LOST_SESSION).await;
        let released = scenario.release(LOST_SESSION, Some(1)).await;
        assert!(scenario.room.borrow().is_none(), "control ends with it");
        released.send(()).unwrap();
        assert_eq!(scenario.status(1).await.phase, VoicePhase::Joining);
        scenario.connected(1, 2).await;
        // Leaving in the pause before the next attempt is not forgotten.
        scenario.request(2);
        scenario.release(2, Some(1)).await.send(()).unwrap();
        scenario.connected(2, LOST_SESSION).await;
        let released = scenario.release(LOST_SESSION, Some(1)).await;
        scenario.control.send_modify(|c| c.requested = None);
        released.send(()).unwrap();
        scenario.settle().await;
        assert!(scenario.calls.try_recv().is_err());
        scenario.stop();
    }
}
