//! Native half of the isolated real Bridge and Chromium interoperability fixture.

#[cfg(target_os = "linux")]
mod test_peer {
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex},
        time::Duration,
    };

    use bridge_net::{Realtime, RealtimeEvent};
    use bridge_voice::{
        MeterSink, ToneSource, VoiceSession,
        video::{I420Frame, PatternSource, VideoKind, VideoSink},
    };
    use serde_json::{Value, json};
    use tokio::time::{Instant, sleep, timeout};

    const SIGNAL_TIMEOUT: Duration = Duration::from_secs(15);

    #[derive(Default, Clone, Copy)]
    struct Camera {
        frames: u64,
        green: u64,
        size: (u32, u32),
    }

    #[derive(Default)]
    struct BrowserCamera(Mutex<HashMap<String, Camera>>);

    impl VideoSink for BrowserCamera {
        fn on_video_frame(&self, producer: &str, kind: VideoKind, frame: &I420Frame) {
            if kind != VideoKind::Camera || frame.width < 160 || frame.height < 120 {
                return;
            }
            // The shared media lab's fixture 1 begins with a green identity band.
            // Sample its interior to avoid the colour transitions at the band boundaries.
            let stride = frame.width as usize / 2;
            let row = frame.height as usize / 16;
            let range = row * stride + stride / 4..row * stride + stride * 3 / 4;
            let green = frame.u()[range.clone()]
                .iter()
                .all(|&u| (30..=80).contains(&u))
                && frame.v()[range].iter().all(|&v| (15..=65).contains(&v));
            let mut cameras = self.0.lock().unwrap();
            let camera = cameras.entry(producer.to_owned()).or_default();
            camera.frames += 1;
            camera.green += u64::from(green);
            camera.size = (frame.width, frame.height);
        }

        fn on_video_ended(&self, _: &str) {}
    }

    pub async fn run() {
        let base = std::env::var("BRIDGE_DEV_URL").expect("isolated Bridge server URL");
        let mut line = String::new();
        std::io::stdin()
            .read_line(&mut line)
            .expect("read browser fixture configuration");
        let config: Value = serde_json::from_str(&line).expect("browser fixture JSON");
        let field = |key: &str| {
            config[key]
                .as_str()
                .filter(|s| !s.is_empty())
                .expect("missing fixture field")
        };
        let (rt, mut events) = Realtime::connect(&base, field("token"), SIGNAL_TIMEOUT)
            .await
            .expect("connect native peer to real Bridge");
        let rt = Arc::new(rt);
        let audio = Arc::new(MeterSink::default());
        let session = VoiceSession::join(
            rt.clone(),
            field("channelId"),
            Some(field("serverId")),
            Box::new(ToneSource::new(440.0, 6000.0)),
            audio.clone(),
        )
        .await
        .expect("native peer joins real SFU");
        let camera = Arc::new(BrowserCamera::default());
        session
            .attach_video(camera.clone())
            .await
            .expect("attach video decoder");
        let peer = session.clone();
        let pump = tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                if let RealtimeEvent::Other { event, payload } = event {
                    peer.handle_event(&event, &payload)
                        .await
                        .expect("handle real SFU event");
                }
            }
        });
        let producer = session
            .start_video(
                VideoKind::Camera,
                Box::new(PatternSource::new(640, 360, 30)),
            )
            .await
            .expect("publish native VP8");
        println!("NATIVE_BROWSER_READY {producer}");

        let outcome = timeout(Duration::from_secs(45), async {
            let start = Instant::now();
            loop {
                let stats = session.stats();
                let observation = camera
                    .0
                    .lock()
                    .unwrap()
                    .iter()
                    .find(|(id, video)| {
                        id.as_str() != producer
                            && video.green >= 24
                            && video.green * 10 >= video.frames * 9
                    })
                    .map(|(id, video)| (id.clone(), *video));
                if let Some((id, video)) = observation {
                    let rtp = stats.received_rtp.get(&id).copied().unwrap_or(0);
                    if rtp > 0 && !audio.snapshot().is_empty() {
                        return json!({
                            "producer": id,
                            "videoRtp": rtp,
                            "decoded": video.frames,
                            "greenIdentity": video.green,
                            "width": video.size.0,
                            "height": video.size.1,
                            "nativeVideoSent": stats.video_frames_sent.get("video"),
                            "elapsedMs": start.elapsed().as_millis(),
                        });
                    }
                }
                sleep(Duration::from_millis(120)).await;
            }
        })
        .await;
        if let Ok(evidence) = &outcome {
            println!("NATIVE_BROWSER_MEDIA {evidence}");
            // Keep sending until the browser has measured the opposite direction.
            // Blocking stdin on its own thread lets the RTP tasks continue.
            let control = tokio::task::spawn_blocking(|| {
                let mut command = String::new();
                std::io::stdin()
                    .read_line(&mut command)
                    .expect("read browser completion");
                command.trim() == "done"
            });
            assert!(
                control.await.expect("browser control thread"),
                "browser did not confirm VP8 reception"
            );
        }
        session.leave().await;
        assert!(
            session.media_closed().await,
            "live transports released on leave"
        );
        pump.abort();
        let _ = pump.await;
        drop(session);
        Arc::try_unwrap(rt)
            .unwrap_or_else(|_| panic!("retained signaling owner"))
            .close()
            .await;
        assert!(
            outcome.is_ok(),
            "native peer did not decode Chromium's green camera and audio: {outcome:?}"
        );
        println!("NATIVE_BROWSER_TEARDOWN_PASS");
    }
}

#[cfg(target_os = "linux")]
#[tokio::main]
async fn main() {
    test_peer::run().await;
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("This native VP8 interoperability fixture requires the Linux media engine.");
    std::process::exit(1);
}
