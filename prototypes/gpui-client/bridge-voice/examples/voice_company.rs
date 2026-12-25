//! Company in a voice channel of a loopback lab, for pictures of the client and to try who speaks:
//! `voice_company URL FILE SECONDS [PICTURES]`, with the file of `scripts/look-fixture.mjs`. With a
//! number, everybody shows cameras and then screens until there are that many.
//! One speaks (a tone) and shows a test pattern as a camera, one is silent and shows a pattern as a
//! screen, one is only there, muted, and says how many pictures of whom came and how large they are. Without the video codec of this platform they only talk. Nothing of it is a real microphone, camera or screen.

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use bridge_net::{Api, LoginOutcome, Realtime, RealtimeEvent};
use bridge_voice::{
    AudioSource, MeterSink, ToneSource, VoiceSession,
    video::{I420Frame, PatternSource, VIDEO_CODEC_BUILT, VideoKind, VideoSink},
};
use serde_json::Value;

/// Producer id → what it is, its size, how many came and how bright and dark it was.
type Seen = BTreeMap<String, (VideoKind, (u32, u32), u32, u8)>;

#[derive(Default)]
struct Counts(Mutex<Seen>);

impl VideoSink for Counts {
    fn on_video_frame(&self, producer: &str, kind: VideoKind, frame: &I420Frame) {
        let range = frame.y().iter();
        let (low, high) = range.fold((255, 0), |(l, h), &y| (y.min(l), y.max(h)));
        let mut seen = self.0.lock().unwrap();
        let one = seen.entry(producer.into()).or_insert((kind, (0, 0), 0, 0));
        *one = (kind, (frame.width, frame.height), one.2 + 1, high - low);
    }
    fn on_video_ended(&self, producer: &str) {
        println!("{producer} ended");
    }
}

const T: Duration = Duration::from_secs(15);

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let (url, file, seconds) = (&args[1], &args[2], args[3].parse()?);
    assert!(
        url.starts_with("http://127.0.0.1:") || url.starts_with("http://localhost:"),
        "a lab on this computer only"
    );
    let lab: Value = serde_json::from_slice(&std::fs::read(file)?)?;
    let (server, channel) = (lab["server"].as_str(), lab["voice"].as_str());
    let channel = channel.ok_or("no voice channel in the file")?;
    let mut there = vec![];
    let everybody = lab["people"].as_array().map_or(0, Vec::len);
    let mut missing: Option<usize> = args.get(4).map(|n| n.parse()).transpose()?;
    let company: Vec<_> = match missing {
        None => vec![(1, "speaks"), (3, "shows"), (4, "listens")],
        Some(count) => {
            let some = 1..everybody.min(count + 1);
            some.map(|at| (at, if at == 1 { "speaks" } else { "silent" }))
                .collect()
        }
    };
    let people = company.len();
    for (at, what) in company {
        let one = &lab["people"][at];
        let text = |key: &str| one[key].as_str().unwrap_or_default();
        let api = Api::new(url)?;
        let outcome = api.login(text("username"), text("password")).await?;
        let LoginOutcome::Authenticated(session) = outcome else {
            return Err("the lab asks for more than a password".into());
        };
        let (rt, mut events) = Realtime::connect(url, &session.token, T).await?;
        let source: Box<dyn AudioSource> = match what {
            "speaks" => Box::new(ToneSource::new(330., 5000.)),
            _ => Box::new(bridge_voice::SilenceSource),
        };
        let sound = Arc::new(MeterSink::default());
        let voice = VoiceSession::join(Arc::new(rt), channel, server, source, sound).await?;
        let own = voice.clone();
        tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                if let RealtimeEvent::Other { event, payload } = event {
                    let _ = own.handle_event(&event, &payload).await;
                }
            }
        });
        if let Some(count) = missing {
            let kinds = [VideoKind::Camera, VideoKind::Screen];
            let own = if count > people - there.len() { 2 } else { 1 };
            for kind in kinds.into_iter().take(own.min(count)) {
                let source = Box::new(PatternSource::new(1280, 720, 15));
                if VIDEO_CODEC_BUILT {
                    voice.start_video(kind, source).await?;
                }
            }
            missing = Some(count - own.min(count));
            there.push(voice);
            continue;
        }
        let (kind, wide, high) = match what {
            "speaks" => (VideoKind::Camera, 640, 360),
            "shows" => (VideoKind::Screen, 1280, 720),
            _ => {
                voice.tell_state(true, false).await?;
                if VIDEO_CODEC_BUILT {
                    let counts = Arc::new(Counts::default());
                    voice.attach_video(counts.clone()).await?;
                    tokio::spawn(async move {
                        loop {
                            tokio::time::sleep(Duration::from_secs(5)).await;
                            for (producer, one) in std::mem::take(&mut *counts.0.lock().unwrap()) {
                                let (kind, (wide, high), count, spread) = one;
                                println!(
                                    "{producer} {kind:?} {wide}x{high}, {:.1}/s, brightness spread {spread}",
                                    f64::from(count) / 5.
                                );
                            }
                        }
                    });
                }
                there.push(voice);
                continue;
            }
        };
        let source = Box::new(PatternSource::new(wide, high, 10));
        if VIDEO_CODEC_BUILT {
            voice.start_video(kind, source).await?;
        }
        there.push(voice);
    }
    println!("{} in the channel", there.len());
    tokio::time::sleep(Duration::from_secs(seconds)).await;
    for voice in there {
        voice.leave().await;
    }
    Ok(())
}
