//! Does what `Calls` decides: signals, devices, the connection, the ringing.

use std::collections::{HashMap, VecDeque};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

use bridge_net::{Api, Realtime};
use bridge_voice::{
    AudioSink, AudioSource, ToneSource,
    audio::FRAME,
    devices::{SpeakerSink, VoiceControls},
    direct::{CallSignal, DirectCall, IceConfig, IceServer, LocalMedia, Remote},
    video::{VideoKind, VideoSink, VideoSource},
};
use serde_json::json;
use tokio::{
    sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel},
    task::{JoinHandle, JoinSet},
};

use super::{CALL_ATTEMPT, Call, Calls, Do, Event, Input, Media, PEER, Phase};
use crate::backend::TalkControl;
use crate::media::{self, Share};
use crate::state::{AudioLevels, NetEvent};
use crate::video::{Preview, VideoSessionSink, VideoTiles};
use crate::voice::DeviceChoice;

const TICK: Duration = Duration::from_millis(500);
const RING_HZ: f32 = 520.0;
/// Frames of 20 ms: one second on, two off.
const RING_ON: u32 = 50;
const RING_EVERY: u32 = 150;

pub(crate) struct Net {
    pub api: Api,
    pub rt: Arc<Realtime>,
    pub token: String,
    pub controls: Arc<VoiceControls>,
    pub talk: TalkControl,
    pub devices: Arc<Mutex<DeviceChoice>>,
    pub tiles: VideoTiles,
    /// This person.
    pub me: String,
}

/// What a call has open: the devices, and a connection to each of the others.
struct Line {
    local: Arc<LocalMedia>,
    speaker: Arc<SpeakerSink>,
    pictures: Option<Arc<VideoSessionSink>>,
    ice: IceConfig,
    peers: HashMap<String, Arc<DirectCall>>,
    out: UnboundedSender<(String, CallSignal)>,
    signals: UnboundedReceiver<(String, CallSignal)>,
}

impl Line {
    async fn peer(&mut self, peer: &str) -> Result<Arc<DirectCall>, String> {
        if let Some(call) = self.peers.get(peer) {
            return Ok(call.clone());
        }
        let pictures = self.pictures.clone().map(|sink| sink as Arc<dyn VideoSink>);
        let remote = Remote {
            id: peer.into(),
            sound: self.speaker.clone(),
            pictures,
        };
        let call = DirectCall::new(self.ice.clone(), &self.local, remote, self.out.clone()).await;
        let call = call.map_err(|e| e.to_string())?;
        self.peers.insert(peer.into(), call.clone());
        Ok(call)
    }

    fn drop_peer(&mut self, peer: &str) {
        if let Some(call) = self.peers.remove(peer) {
            tokio::spawn(async move { call.close().await });
        }
    }

    async fn close(self) {
        self.local.end();
        if let Some(pictures) = &self.pictures {
            pictures.close();
        }
        let mut closing = JoinSet::new();
        for (_, call) in self.peers {
            closing.spawn(async move { call.close().await });
        }
        closing.join_all().await;
    }
}

type Opening = JoinHandle<Result<Line, String>>;

/// The devices and connections of the call, if any.
enum Connection {
    None,
    Opening(u64, Opening),
    Open(u64, Box<Line>),
}

impl Connection {
    /// What it has to say next. Never, when there is nothing.
    async fn next(&mut self) -> Input {
        let (number, peer, media) = match self {
            Connection::None => std::future::pending().await,
            Connection::Opening(number, opening) => {
                let number = *number;
                let opened = opening.await.map_err(|e| e.to_string()).and_then(|r| r);
                let media = match opened {
                    Ok(line) => {
                        *self = Connection::Open(number, Box::new(line));
                        Ok(())
                    }
                    Err(why) => {
                        *self = Connection::None;
                        Err(why)
                    }
                };
                (number, String::new(), Media::Opened(media))
            }
            Connection::Open(number, line) => match line.signals.recv().await {
                Some((peer, signal)) => {
                    let media = match signal {
                        CallSignal::Candidate(candidate) => Media::Candidate(candidate),
                        CallSignal::Connected => Media::Connected,
                        CallSignal::Failed => Media::Failed,
                    };
                    (*number, peer, media)
                }
                None => std::future::pending().await,
            },
        };
        Input::Media {
            number,
            peer,
            media,
        }
    }

    async fn close(&mut self) {
        match std::mem::replace(self, Connection::None) {
            Connection::None => {}
            // It cannot be stopped while the system opens a device.
            Connection::Opening(_, opening) => {
                tokio::spawn(async move {
                    if let Ok(Ok(line)) = opening.await {
                        line.close().await;
                    }
                });
            }
            Connection::Open(_, line) => line.close().await,
        }
    }
}

/// A camera or a screen that is being opened: the system may ask the person first.
#[derive(Default)]
struct Asking {
    tasks: JoinSet<(u64, Arc<AtomicBool>, VideoKind, Opened)>,
    cancelled: Arc<AtomicBool>,
}

/// With it: whether this person sees themself as in a mirror.
type Opened = Result<(Box<dyn VideoSource>, bool), String>;

impl Asking {
    fn cancel(&mut self) {
        self.cancelled.store(true, Ordering::Release);
        self.cancelled = Arc::default();
    }

    fn open(&mut self, number: u64, share: Share) {
        let (cancelled, kind) = (self.cancelled.clone(), share.target.kind());
        let mirror = share.how.mirror && kind == VideoKind::Camera;
        self.tasks.spawn_blocking(move || {
            let opened = media::open(share, || cancelled.load(Ordering::Acquire))
                .map(|source| (source, mirror));
            (number, cancelled, kind, opened)
        });
    }

    /// The next one that was not cancelled. Never, when nothing is being opened.
    async fn next(&mut self) -> (u64, VideoKind, Opened) {
        while let Some(done) = self.tasks.join_next().await {
            if let Ok((number, cancelled, kind, opened)) = done
                && !cancelled.load(Ordering::Acquire)
            {
                return (number, kind, opened);
            }
        }
        std::future::pending().await
    }
}

/// Rings until it is dropped.
struct Ringing(Arc<AtomicBool>);

impl Ringing {
    fn start(net: &Net) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let over = stop.clone();
        let output = net.devices.lock().unwrap().output.clone();
        let controls = net.controls.clone();
        std::thread::spawn(move || {
            // The call is on screen as well: one that cannot be heard is not lost.
            let Ok(speaker) = SpeakerSink::open(output.as_deref(), controls) else {
                return;
            };
            let mut tone = ToneSource::new(RING_HZ, 5000.0);
            let mut pcm = [0; FRAME];
            let (mut frame, mut next) = (0, Instant::now());
            while !over.load(Ordering::Acquire) {
                if frame % RING_EVERY < RING_ON {
                    tone.next_frame(&mut pcm);
                    speaker.on_frame("ring", &pcm);
                }
                frame += 1;
                next += Duration::from_millis(20);
                std::thread::sleep(next.saturating_duration_since(Instant::now()));
            }
            speaker.close();
        });
        Ringing(stop)
    }
}

impl Drop for Ringing {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}

async fn open(
    api: Api,
    token: String,
    controls: Arc<VoiceControls>,
    choice: DeviceChoice,
    tiles: Option<VideoTiles>,
) -> Result<Line, String> {
    // Without the server's word on relays this computer's address could be told against its rule.
    let ice = api.ice_config(&token).await.map_err(|e| e.to_string())?;
    let (mic, speaker) =
        tokio::task::spawn_blocking(move || crate::voice::open_devices(&choice, controls))
            .await
            .map_err(|e| e.to_string())??;
    let servers = ice.servers.into_iter().map(|server| IceServer {
        urls: server.urls,
        username: server.username,
        credential: server.credential,
    });
    let ice = IceConfig {
        servers: servers.collect(),
        relay_only: ice.relay_only,
    };
    let (out, signals) = unbounded_channel();
    Ok(Line {
        local: LocalMedia::start(Box::new(mic), tiles.is_some()),
        speaker,
        pictures: tiles.map(|tiles| Arc::new(tiles.start_session())),
        ice,
        peers: HashMap::new(),
        out,
        signals,
    })
}

fn levels(controls: &VoiceControls) -> AudioLevels {
    let pct = |x: f32| (x.clamp(0.0, 1.0) * 100.0).round() as u8;
    AudioLevels {
        mic: pct(controls.input_level()),
        speaker: pct(controls.output_level()),
        transmitting: controls.transmitting(),
    }
}

pub(crate) async fn run_calls(
    net: Net,
    mut inputs: UnboundedReceiver<Input>,
    ui: UnboundedSender<NetEvent>,
) {
    let mut calls = Calls::new(true, &net.me);
    let mut line = Connection::None;
    let mut asking = Asking::default();
    let mut ringing = None;
    let mut waits = JoinSet::new();
    let mut active: Option<(u64, Instant)> = None;
    // What the others in a group were told: muted, with pictures, and how many they were.
    let mut told = (false, false, 0);
    let mut tick = tokio::time::interval(TICK);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        let input = tokio::select! {
            biased;
            input = inputs.recv() => input.unwrap_or(Input::Shutdown),
            Some(Ok((number, phase))) = waits.join_next() => Input::Waited { number, phase },
            input = line.next() => input,
            (number, kind, opened) = asking.next() => {
                Input::Shown { number, shown: show(&line, number, kind, opened) }
            }
            _ = tick.tick(), if active.is_some() => {
                if let Some((number, since)) = active {
                    let _ = ui.send(NetEvent::Call(Event::Tick {
                        number,
                        seconds: since.elapsed().as_secs(),
                        levels: levels(&net.controls),
                    }));
                }
                let Connection::Open(number, open) = &line else {
                    continue;
                };
                let shown = open.local.showing();
                if let Some(group) = calls.group() {
                    let now = (net.controls.muted(), shown.is_some(), group.people.len());
                    if told != now {
                        told = now;
                        let state = json!({ "groupId": group.id, "muted": now.0, "video": now.1 });
                        let _ = net.rt.emit("gdm:call:state", state).await;
                    }
                }
                if shown.is_none() {
                    // The camera is gone, or the screen is no longer shared: do not stand still.
                    open.local.hide();
                }
                Input::Shown { number: *number, shown: Ok(shown) }
            }
        };
        let last = input == Input::Shutdown;
        let mut todo = VecDeque::from(calls.step(input));
        while let Some(next) = todo.pop_front() {
            match next {
                Do::Emit(event, payload) => {
                    // A lost connection is told by itself.
                    let _ = net.rt.emit(event, payload).await;
                }
                Do::Open(number, video) => {
                    asking.cancel();
                    line.close().await;
                    told = (false, false, 0);
                    let choice = net.devices.lock().unwrap().clone();
                    let video = video && bridge_voice::video::VIDEO_CODEC_BUILT;
                    let opening = open(
                        net.api.clone(),
                        net.token.clone(),
                        net.controls.clone(),
                        choice,
                        video.then(|| net.tiles.clone()),
                    );
                    line = Connection::Opening(number, tokio::spawn(opening));
                }
                Do::Close => {
                    asking.cancel();
                    line.close().await;
                }
                Do::Ring(on) => ringing = on.then(|| Ringing::start(&net)),
                Do::Wait(number, phase, secs) => {
                    waits.spawn(async move {
                        tokio::time::sleep(Duration::from_secs(secs)).await;
                        (number, phase)
                    });
                }
                Do::Tell(event) => {
                    if let Event::Now(call) = &event {
                        let on = call.as_ref().filter(|c| c.phase == Phase::Active);
                        let on = on.map(|c| c.number);
                        if on != active.map(|(number, _)| number) {
                            active = on.map(|number| (number, Instant::now()));
                            net.talk.set_admission(on.map(|n| CALL_ATTEMPT | n));
                        }
                        if let (Some(call), Connection::Open(_, open)) = (call, &line) {
                            name_pictures(open, call);
                        }
                    }
                    let _ = ui.send(NetEvent::Call(event));
                }
                Do::Show(target) => {
                    asking.cancel();
                    if let Connection::Open(number, open) = &line {
                        match target {
                            Some(target) if open.local.has_pictures() => {
                                asking.open(*number, target);
                            }
                            _ => open.local.hide(),
                        }
                        let shown = Ok(open.local.showing());
                        let number = *number;
                        todo.extend(calls.step(Input::Shown { number, shown }));
                    }
                }
                Do::Drop(peer) => {
                    if let Connection::Open(_, open) = &mut line {
                        open.drop_peer(&peer);
                    }
                }
                Do::Offer(_) | Do::Answer(..) | Do::Answered(..) | Do::Candidate(..) => {
                    if let Connection::Open(number, open) = &mut line
                        && let Some((peer, media)) = negotiate(open, next).await
                    {
                        let number = *number;
                        todo.extend(calls.step(Input::Media {
                            number,
                            peer,
                            media,
                        }));
                    }
                }
            }
        }
        if last {
            drop(ringing);
            return;
        }
    }
}

fn name_pictures(line: &Line, call: &Call) {
    let Some(pictures) = &line.pictures else {
        return;
    };
    match &call.group {
        None => pictures.name(PEER, &call.name),
        Some(group) => {
            for person in &group.people {
                pictures.name(&person.id, &person.name);
            }
        }
    }
}

/// Put what was opened into the call that it was opened for.
fn show(
    line: &Connection,
    number: u64,
    kind: VideoKind,
    opened: Opened,
) -> Result<Option<VideoKind>, String> {
    let (source, mirror) = opened?;
    if let Connection::Open(now, open) = line
        && *now == number
        && let Some(pictures) = &open.pictures
    {
        let source = Box::new(Preview::new(source, pictures.clone(), kind, move || mirror));
        open.local.show(kind, source).map_err(|e| e.to_string())?;
        return Ok(open.local.showing());
    }
    Ok(None)
}

async fn negotiate(line: &mut Line, signal: Do) -> Option<(String, Media)> {
    let (Do::Offer(peer) | Do::Answer(peer, _) | Do::Answered(peer, _) | Do::Candidate(peer, _)) =
        &signal
    else {
        return None;
    };
    let peer = peer.clone();
    let call = match line.peer(&peer).await {
        Ok(call) => call,
        Err(error) => {
            eprintln!("call: {error}");
            return Some((peer, Media::Failed));
        }
    };
    let done = match signal {
        Do::Offer(_) => call.offer().await.map(|offer| Some(Media::Offer(offer))),
        Do::Answer(_, offer) => {
            let answer = call.answer(&offer).await;
            answer.map(|answer| Some(Media::Answer(answer)))
        }
        Do::Answered(_, answer) => call.answered(&answer).await.map(|()| None),
        Do::Candidate(_, candidate) => {
            // One that cannot be used does not spoil the others.
            let _ = call.candidate(&candidate).await;
            Ok(None)
        }
        _ => Ok(None),
    };
    let media = done.unwrap_or_else(|error| {
        eprintln!("call: {error}");
        Some(Media::Failed)
    });
    media.map(|media| (peer, media))
}
