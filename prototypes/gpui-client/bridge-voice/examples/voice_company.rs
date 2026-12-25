//! Company in a voice channel of a loopback lab, for pictures of the client and to try who speaks:
//! `voice_company URL FILE SECONDS`, with the file of `scripts/look-fixture.mjs`.
//! One speaks (a tone) and shows a test pattern as a camera, one is silent and shows a pattern as a
//! screen, one is only there, muted. Without the video codec of this platform they only talk. Nothing of it is a real microphone, camera or screen.

use std::{sync::Arc, time::Duration};

use bridge_net::{Api, LoginOutcome, Realtime, RealtimeEvent};
use bridge_voice::{
    AudioSource, MeterSink, ToneSource, VoiceSession,
    video::{PatternSource, VIDEO_CODEC_BUILT, VideoKind},
};
use serde_json::Value;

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
    for (at, what) in [(1, "speaks"), (3, "shows"), (4, "listens")] {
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
        let (kind, wide, high) = match what {
            "speaks" => (VideoKind::Camera, 640, 360),
            "shows" => (VideoKind::Screen, 1280, 720),
            _ => {
                voice.tell_state(true, false).await?;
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
