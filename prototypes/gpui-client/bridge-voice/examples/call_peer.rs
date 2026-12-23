//! The native end of a call for `tests/fixtures/call-browser.mjs`: signals go over stdin and stdout,
//! one JSON object in a line, as the server would pass them on.
//! `call_peer caller|callee [video]`: with `video` it shows a test pattern after two seconds.

use std::{sync::Arc, time::Duration};

use bridge_voice::{
    MeterSink, ToneSource,
    direct::{CallSignal, DirectCall, IceConfig, LocalMedia, Remote},
    video::{I420Frame, PatternSource, VideoKind, VideoSink},
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    sync::mpsc::unbounded_channel,
    time::{Instant, interval},
};

const TONE: f32 = 440.0;
const LIMIT: Duration = Duration::from_secs(40);

/// Says how large and how bright the middle of each picture is.
struct Watching;

impl VideoSink for Watching {
    fn on_video_frame(&self, _: &str, _: VideoKind, frame: &I420Frame) {
        let middle = (frame.width * frame.height / 2 + frame.width / 2) as usize;
        let seen = json!({ "width": frame.width, "light": frame.y()[middle] });
        tell("seen", seen);
    }
}

fn tell(key: &str, value: Value) {
    println!("{}", json!({ key: value }));
}

#[tokio::main]
async fn main() -> bridge_voice::Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let caller = args[1] == "caller";
    let video = args.get(2).is_some_and(|a| a == "video");
    let (tx, mut signals) = unbounded_channel();
    let heard = MeterSink::default();
    let source = Box::new(ToneSource::new(TONE, 8000.0));
    let local = LocalMedia::start(source, video);
    let remote = Remote {
        id: "peer".into(),
        sound: Arc::new(heard.clone()),
        pictures: Some(Arc::new(Watching)),
    };
    let call = DirectCall::new(IceConfig::default(), &local, remote, tx).await?;
    let mut camera = video.then(|| Instant::now() + Duration::from_secs(2));
    if caller {
        tell("offer", call.offer().await?);
    }
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut tick = interval(Duration::from_millis(250));
    let end = Instant::now() + LIMIT;
    while Instant::now() < end {
        tokio::select! {
            line = lines.next_line() => {
                let Ok(Some(line)) = line else { break };
                let signal: Value = serde_json::from_str(&line).expect("a JSON line");
                if signal["offer"].is_object() {
                    tell("answer", call.answer(&signal["offer"]).await?);
                } else if signal["answer"].is_object() {
                    call.answered(&signal["answer"]).await?;
                } else if signal["candidate"].is_object() {
                    call.candidate(&signal["candidate"]).await?;
                }
            }
            Some((_, signal)) = signals.recv() => match signal {
                CallSignal::Candidate(candidate) => tell("candidate", candidate),
                CallSignal::Connected => tell("connected", json!(true)),
                CallSignal::Failed => tell("failed", json!(true)),
            },
            _ = tick.tick() => {
                if camera.is_some_and(|at| Instant::now() >= at) {
                    camera = None;
                    local.show(VideoKind::Camera, Box::new(PatternSource::new(640, 360, 30)))?;
                }
                if let Some(level) = heard.snapshot().get("peer") {
                    let hz = level.estimated_frequency_hz;
                    tell("heard", json!({ "frames": level.frames, "hz": hz }));
                }
            }
        }
    }
    call.close().await;
    Ok(())
}
