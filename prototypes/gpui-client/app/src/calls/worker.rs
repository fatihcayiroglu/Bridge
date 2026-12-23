//! Does what `Calls` decides: signals, devices, the connection, the ringing.

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

use bridge_net::{Api, Realtime};
use bridge_voice::{
    AudioSink, AudioSource, ToneSource,
    audio::FRAME,
    devices::{MicSource, SpeakerSink, VoiceControls},
    direct::{CallSignal, DirectCall, IceConfig, IceServer},
};
use tokio::{
    sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel},
    task::{JoinHandle, JoinSet},
};

use super::{CALL_ATTEMPT, Calls, Do, Event, Input, Media, Phase};
use crate::backend::TalkControl;
use crate::state::{AudioLevels, NetEvent};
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
}

struct Line {
    call: Arc<DirectCall>,
    signals: UnboundedReceiver<CallSignal>,
}

type Opening = JoinHandle<Result<Line, String>>;

/// The connection of the call, if any.
enum Connection {
    None,
    Opening(u64, Opening),
    Open(u64, Line),
}

impl Connection {
    /// What it has to say next. Never, when there is nothing.
    async fn next(&mut self) -> Input {
        let (number, media) = match self {
            Connection::None => std::future::pending().await,
            Connection::Opening(number, opening) => {
                let number = *number;
                let opened = opening.await.map_err(|e| e.to_string()).and_then(|r| r);
                let media = match opened {
                    Ok(line) => {
                        *self = Connection::Open(number, line);
                        Ok(())
                    }
                    Err(why) => {
                        *self = Connection::None;
                        Err(why)
                    }
                };
                (number, Media::Opened(media))
            }
            Connection::Open(number, line) => match line.signals.recv().await {
                Some(CallSignal::Candidate(candidate)) => (*number, Media::Candidate(candidate)),
                Some(CallSignal::Connected) => (*number, Media::Connected),
                Some(CallSignal::Failed) => (*number, Media::Failed),
                None => std::future::pending().await,
            },
        };
        Input::Media { number, media }
    }

    async fn close(&mut self) {
        match std::mem::replace(self, Connection::None) {
            Connection::None => {}
            // It cannot be stopped while the system opens a device.
            Connection::Opening(_, opening) => {
                tokio::spawn(async move {
                    if let Ok(Ok(line)) = opening.await {
                        line.call.close().await;
                    }
                });
            }
            Connection::Open(_, line) => line.call.close().await,
        }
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
    let (tx, signals) = unbounded_channel();
    let call = DirectCall::new(ice, Box::new(mic) as Box<MicSource>, speaker, tx).await;
    let call = call.map_err(|e| e.to_string())?;
    Ok(Line { call, signals })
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
    let mut calls = Calls::new(true);
    let mut line = Connection::None;
    let mut ringing = None;
    let mut waits = JoinSet::new();
    let mut active: Option<(u64, Instant)> = None;
    let mut tick = tokio::time::interval(TICK);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        let input = tokio::select! {
            biased;
            input = inputs.recv() => input.unwrap_or(Input::Shutdown),
            Some(Ok((number, phase))) = waits.join_next() => Input::Waited { number, phase },
            input = line.next() => input,
            _ = tick.tick(), if active.is_some() => {
                if let Some((number, since)) = active {
                    let _ = ui.send(NetEvent::Call(Event::Tick {
                        number,
                        seconds: since.elapsed().as_secs(),
                        levels: levels(&net.controls),
                    }));
                }
                continue;
            }
        };
        let last = input == Input::Shutdown;
        let mut todo = std::collections::VecDeque::from(calls.step(input));
        while let Some(next) = todo.pop_front() {
            match next {
                Do::Emit(event, payload) => {
                    // A lost connection is told by itself.
                    let _ = net.rt.emit(event, payload).await;
                }
                Do::Open(number) => {
                    line.close().await;
                    let choice = net.devices.lock().unwrap().clone();
                    let opening = open(
                        net.api.clone(),
                        net.token.clone(),
                        net.controls.clone(),
                        choice,
                    );
                    line = Connection::Opening(number, tokio::spawn(opening));
                }
                Do::Close => line.close().await,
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
                    }
                    let _ = ui.send(NetEvent::Call(event));
                }
                signal => {
                    if let Connection::Open(number, line) = &line
                        && let Some(media) = negotiate(&line.call, signal).await
                    {
                        let number = *number;
                        todo.extend(calls.step(Input::Media { number, media }));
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

async fn negotiate(call: &DirectCall, signal: Do) -> Option<Media> {
    let done = match signal {
        Do::Offer => call.offer().await.map(|offer| Some(Media::Offer(offer))),
        Do::Answer(offer) => {
            let answer = call.answer(&offer).await;
            answer.map(|answer| Some(Media::Answer(answer)))
        }
        Do::Answered(answer) => call.answered(&answer).await.map(|()| None),
        Do::Candidate(candidate) => {
            // One that cannot be used does not spoil the others.
            let _ = call.candidate(&candidate).await;
            Ok(None)
        }
        _ => Ok(None),
    };
    done.unwrap_or_else(|error| {
        eprintln!("call: {error}");
        Some(Media::Failed)
    })
}
