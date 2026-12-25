//! What pictures are sent in, on a real server of a loopback lab, and how long they take:
//! `voice_codecs URL FILE [WIDTH HEIGHT FPS KBPS]`, with the file of `scripts/look-fixture.mjs`.
//! One shows a drawn screen, one watches. Then one comes in who can only show VP8: the pictures must
//! come on in VP8. Then the first encoder is asked for more than a chip does at once. Every picture
//! carries its number, so that it is known when it was drawn. All on one computer: the time says
//! nothing of a real network.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use bridge_net::{Api, LoginOutcome, Realtime, RealtimeEvent};
use bridge_voice::{
    MeterSink, SilenceSource, VoiceSession,
    video::{Codec, I420Frame, PatternSource, VideoKind, VideoSink, VideoSource, read_marker},
};
use serde_json::{Value, json};

const T: Duration = Duration::from_secs(15);
type Drawn = Arc<Mutex<HashMap<u32, Instant>>>;

struct Clocked {
    of: PatternSource,
    drawn: Drawn,
    kbps: u32,
}

impl VideoSource for Clocked {
    fn next_frame(&mut self) -> Option<I420Frame> {
        let frame = self.of.next_frame()?;
        if let Some(n) = read_marker(&frame) {
            self.drawn.lock().unwrap().insert(n, Instant::now());
        }
        Some(frame)
    }
    fn fps(&self) -> u32 {
        self.of.fps()
    }
    fn size(&self) -> (u32, u32) {
        self.of.size()
    }
    fn bitrate_kbps(&self, _: Codec) -> Option<u32> {
        Some(self.kbps)
    }
}

#[derive(Default)]
struct Watch {
    drawn: Drawn,
    took: Mutex<Vec<Duration>>,
    last: Mutex<Option<Instant>>,
    longest: Mutex<Duration>,
}

impl VideoSink for Watch {
    fn on_video_frame(&self, _: &str, _: VideoKind, frame: &I420Frame) {
        let now = Instant::now();
        if let Some(before) = self.last.lock().unwrap().replace(now) {
            let mut longest = self.longest.lock().unwrap();
            *longest = longest.max(now - before);
        }
        let at = read_marker(frame).and_then(|n| self.drawn.lock().unwrap().get(&n).copied());
        if let Some(at) = at {
            self.took.lock().unwrap().push(now - at);
        }
    }
}

impl Watch {
    /// What came in this time, in the middle and at worst, and the longest time without a picture.
    async fn report(&self, what: &str, voice: &VoiceSession) -> usize {
        self.took.lock().unwrap().clear();
        *self.longest.lock().unwrap() = Duration::ZERO;
        let bytes = |v: &VoiceSession| v.stats().flows.values().map(|f| f.bytes).sum::<u64>();
        let (before, began) = (bytes(voice), Instant::now());
        tokio::time::sleep(Duration::from_secs(6)).await;
        let mut took = std::mem::take(&mut *self.took.lock().unwrap());
        took.sort();
        let ms = |d: Option<&Duration>| d.map_or(0., |d| d.as_secs_f64() * 1000.);
        let seconds = began.elapsed().as_secs_f64();
        println!(
            "{what}: {:.1} pictures a second, drawn to shown {:.0} ms in the middle, {:.0} ms at worst of 99 in 100, \
             longest without one {:.0} ms, {:.2} Mbit/s",
            took.len() as f64 / seconds,
            ms(took.get(took.len() / 2)),
            ms(took.get(took.len() * 99 / 100)),
            ms(Some(&*self.longest.lock().unwrap())),
            (bytes(voice) - before) as f64 * 8. / seconds / 1e6,
        );
        took.len()
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let (url, file) = (&args[1], &args[2]);
    assert!(
        url.starts_with("http://127.0.0.1:") || url.starts_with("http://localhost:"),
        "a lab on this computer only"
    );
    let number = |at: usize, usual| args.get(at).and_then(|a| a.parse().ok()).unwrap_or(usual);
    let (wide, high, fps) = (number(3, 1920), number(4, 1080), number(5, 30));
    let lab: Value = serde_json::from_slice(&std::fs::read(file)?)?;
    let channel = lab["voice"].as_str().ok_or("no voice channel")?;
    let server = lab["server"].as_str();
    let mut connected = vec![];
    for at in 1..4 {
        let one = &lab["people"][at];
        let text = |key: &str| one[key].as_str().unwrap_or_default();
        let api = Api::new(url)?;
        let outcome = api.login(text("username"), text("password")).await?;
        let LoginOutcome::Authenticated(session) = outcome else {
            return Err("the lab asks for more than a password".into());
        };
        let (rt, events) = Realtime::connect(url, &session.token, T).await?;
        connected.push((Arc::new(rt), events));
    }
    let mut join = async || -> Result<Arc<VoiceSession>, Box<dyn std::error::Error>> {
        let (rt, mut events) = connected.remove(0);
        let sound = Arc::new(MeterSink::default());
        let voice = VoiceSession::join(rt, channel, server, Box::new(SilenceSource), sound).await?;
        let own = voice.clone();
        tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                if let RealtimeEvent::Other { event, payload } = event {
                    let _ = own.handle_event(&event, &payload).await;
                    let _ = own.settle_codecs().await;
                }
            }
        });
        Ok(voice)
    };
    let (shows, sees) = (join().await?, join().await?);
    let watch = Arc::new(Watch::default());
    sees.attach_video(watch.clone()).await?;
    let source = Clocked {
        of: PatternSource::new(wide, high, fps),
        drawn: watch.drawn.clone(),
        kbps: number(6, 2500),
    };
    shows
        .start_video(VideoKind::Screen, Box::new(source))
        .await?;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let codec = |v: &VoiceSession| v.stats().sends_in.get(&VideoKind::Screen).copied();
    let first = codec(&shows);
    let mut seen = watch
        .report(&format!("{wide}x{high} {first:?}"), &sees)
        .await;

    // One who can only show VP8 comes in. It needs to say so, nothing else.
    let (late, _events) = connected.remove(0);
    let only = json!({ "codecs": [{ "kind": "video", "mimeType": "video/VP8", "clockRate": 90000,
        "preferredPayloadType": 96, "parameters": {}, "rtcpFeedback": [] }], "headerExtensions": [] });
    let said = json!({ "channelId": channel });
    late.request("sfu:get-rtp-capabilities", said, "sfu:rtp-capabilities", T)
        .await?;
    let said = json!({ "channelId": channel, "serverId": server, "rtpCapabilities": only });
    *watch.longest.lock().unwrap() = Duration::ZERO;
    let joined = late.request("sfu:join", said, "sfu:joined", T).await?;
    println!("the room can show {}", joined["videoCodecs"]);
    tokio::time::sleep(Duration::from_secs(3)).await;
    println!(
        "the change was {:.0} ms without a picture",
        watch.longest.lock().unwrap().as_secs_f64() * 1000.
    );
    let second = codec(&shows);
    let what = format!("{wide}x{high} {second:?}");
    seen = seen.min(watch.report(&what, &sees).await);
    let errors = (shows.stats().video_errors, sees.stats().video_decode_errors);
    println!("errors {errors:?}");
    late.emit("sfu:leave", json!({ "channelId": channel }))
        .await?;
    shows.stop_video(VideoKind::Screen).await?;
    shows.leave().await;
    sees.leave().await;
    if seen == 0 || format!("{second:?}") != "Some(Vp8)" {
        std::process::exit(1);
    }
    Ok(())
}
