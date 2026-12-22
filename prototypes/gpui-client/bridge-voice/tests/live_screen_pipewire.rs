//! Screen share captured through PipeWire, sent through the REAL Bridge SFU, decoded by a second
//! native client. Runs inside `tests/fixtures/video-fixture.sh`, which publishes a VIRTUAL screen
//! (GStreamer videotestsrc SMPTE bars as a PipeWire `Video/Source` node) on a private PipeWire.
//! PipeWire negotiation, buffer mapping, BGRx→I420, VP8, RTP, mediasoup and decode are real; the
//! pixels do not come from a compositor and the portal dialog is not exercised (WSL has no
//! ScreenCast backend: the test records that the portal is refused cleanly instead of hanging).
//!
//! Requires BRIDGE_DEV_URL (isolated server) and BRIDGE_VIDEO_NODE (set by the fixture).
#![cfg(target_os = "linux")]

use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use bridge_net::{Api, Realtime, RealtimeEvent, random_id};
use bridge_voice::{
    MeterSink, ToneSource, VoiceSession,
    video::{
        I420Frame, VideoKind, VideoSink, VideoSource,
        pipewire::{PipeWireSource, Target},
        portal::{PortalSession, SourceTypes},
    },
};
use serde_json::json;

const T: Duration = Duration::from_secs(15);

fn env(name: &str) -> String {
    std::env::var(name)
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| panic!("{name} must be set (run inside tests/fixtures/video-fixture.sh with the dev server)"))
}

/// Remembers the last picture the capture produced (for the content comparison).
struct Tap {
    inner: PipeWireSource,
    last: Arc<Mutex<Option<I420Frame>>>,
    produced: Arc<Mutex<u64>>,
}

impl VideoSource for Tap {
    fn next_frame(&mut self) -> Option<I420Frame> {
        let f = self.inner.next_frame()?;
        *self.last.lock().unwrap() = Some(f.clone());
        *self.produced.lock().unwrap() += 1;
        Some(f)
    }
    fn fps(&self) -> u32 {
        self.inner.fps()
    }
    fn size(&self) -> (u32, u32) {
        self.inner.size()
    }
}

/// Frames seen so far, the latest frame and its kind.
type LatestState = (u64, Option<I420Frame>, Option<VideoKind>);

#[derive(Clone, Default)]
struct Latest(Arc<Mutex<LatestState>>);

impl VideoSink for Latest {
    fn on_video_frame(&self, _producer: &str, kind: VideoKind, frame: &I420Frame) {
        let mut l = self.0.lock().unwrap();
        l.0 += 1;
        l.1 = Some(frame.clone());
        l.2 = Some(kind);
    }
}

fn psnr_y(a: &I420Frame, b: &I420Frame) -> f64 {
    assert_eq!((a.width, a.height), (b.width, b.height));
    let mse = a
        .y()
        .iter()
        .zip(b.y())
        .map(|(x, y)| (*x as f64 - *y as f64).powi(2))
        .sum::<f64>()
        / a.y().len() as f64;
    if mse == 0.0 {
        99.0
    } else {
        10.0 * (255.0f64 * 255.0 / mse).log10()
    }
}

async fn join(
    base: &str,
    token: &str,
    channel: &str,
    server: &str,
) -> (
    Arc<VoiceSession>,
    Arc<Realtime>,
    tokio::task::JoinHandle<()>,
) {
    let (rt, mut events) = Realtime::connect(base, token, T).await.expect("socket");
    let rt = Arc::new(rt);
    let session = VoiceSession::join(
        rt.clone(),
        channel,
        Some(server),
        Box::new(ToneSource::new(440.0, 6000.0)),
        Arc::new(MeterSink::default()),
    )
    .await
    .expect("voice join");
    let s = session.clone();
    let pump = tokio::spawn(async move {
        while let Some(ev) = events.recv().await {
            if let RealtimeEvent::Other { event, payload } = ev {
                let _ = s.handle_event(&event, &payload).await;
            }
        }
    });
    (session, rt, pump)
}

#[tokio::test(flavor = "multi_thread")]
async fn pipewire_screen_share_reaches_a_second_native_client_through_the_real_sfu() {
    let base = env("BRIDGE_DEV_URL");
    let node: u32 = env("BRIDGE_VIDEO_NODE").parse().expect("node id");

    // The portal is absent in the lab: it must fail promptly with an error, never hang the caller.
    let t0 = Instant::now();
    let portal =
        tokio::task::spawn_blocking(|| PortalSession::start(SourceTypes::Monitor).map(|p| p.node))
            .await
            .unwrap();
    eprintln!(
        "SCREEN_EVIDENCE {}",
        json!({"portal_in_lab": format!("{portal:?}"), "portal_ms": t0.elapsed().as_millis()})
    );
    assert!(
        portal.is_err() && t0.elapsed() < Duration::from_secs(15),
        "portal without a backend must be refused"
    );

    let api = Api::new(&base).unwrap();
    let user = |tag: &str| format!("gpui_{tag}_{}", &random_id("x")[2..12]);
    let alice = api
        .register(
            &user("scr_a"),
            &format!("Gv-{}!", &random_id("p")[2..18]),
            "a",
        )
        .await
        .unwrap();
    let bob = api
        .register(
            &user("scr_b"),
            &format!("Gv-{}!", &random_id("p")[2..18]),
            "b",
        )
        .await
        .unwrap();
    let server = api
        .create_server(&alice.token, "GPUI ekran testi")
        .await
        .unwrap();
    let room = api
        .create_channel_of_kind(&alice.token, &server.id, "ekran", "voice")
        .await
        .unwrap();
    let code = api.create_invite(&alice.token, &server.id).await.unwrap();
    api.use_invite(&bob.token, &code).await.unwrap();

    let (a, a_rt, a_pump) = join(&base, &alice.token, &room.id, &server.id).await;
    let (b, b_rt, b_pump) = join(&base, &bob.token, &room.id, &server.id).await;
    let seen = Latest::default();
    b.attach_video(Arc::new(seen.clone())).await.unwrap();

    let capture =
        tokio::task::spawn_blocking(move || PipeWireSource::open(Target::Node(node), 15, "Screen"))
            .await
            .unwrap()
            .expect("pipewire capture");
    let (format, captured_before) = capture.info();
    eprintln!(
        "SCREEN_EVIDENCE {}",
        json!({"pipewire_format": format, "pictures_at_open": captured_before, "size": capture.size()})
    );
    let last_sent = Arc::new(Mutex::new(None));
    let produced = Arc::new(Mutex::new(0u64));
    let pid = a
        .start_video(
            VideoKind::Screen,
            Box::new(Tap {
                inner: capture,
                last: last_sent.clone(),
                produced: produced.clone(),
            }),
        )
        .await
        .expect("screen producer");

    tokio::time::sleep(Duration::from_secs(2)).await;
    let start = seen.0.lock().unwrap().0;
    let window = Duration::from_secs(8);
    tokio::time::sleep(window).await;
    let (decoded, last, kind) = {
        let l = seen.0.lock().unwrap();
        (l.0 - start, l.1.clone().expect("a decoded picture"), l.2)
    };
    let sent = last_sent
        .lock()
        .unwrap()
        .clone()
        .expect("a captured picture");
    let psnr = psnr_y(&sent, &last);
    let stats = b.stats();
    eprintln!(
        "SCREEN_EVIDENCE {}",
        json!({
            "producer": pid, "kind": kind.map(|k| k.producer_key()), "decoded_in_window": decoded, "expected_at_15fps": 15 * window.as_secs(),
            "size": [last.width, last.height], "psnr_y_db_vs_captured": psnr, "captured_total": *produced.lock().unwrap(),
            "keyframes": stats.video_keyframes_received.get(&pid), "decode_errors": stats.video_decode_errors.get(&pid),
            "sender": a.stats().video_frames_sent,
        })
    );
    assert_eq!(kind, Some(VideoKind::Screen));
    assert_eq!((last.width, last.height), (1280, 720));
    assert!(
        decoded * 10 >= 15 * window.as_secs() * 8,
        "decoded {decoded} in {window:?} at 15 fps"
    );
    assert!(
        psnr > 30.0,
        "decoded picture matches the captured screen: {psnr:.1} dB"
    );

    a.stop_video(VideoKind::Screen).await.unwrap();
    for (s, rt, pump) in [(a, a_rt, a_pump), (b, b_rt, b_pump)] {
        s.leave().await;
        pump.abort();
        let _ = pump.await;
        drop(s);
        Arc::try_unwrap(rt)
            .unwrap_or_else(|_| panic!("retained signaling owner"))
            .close()
            .await;
    }
    eprintln!(
        "SCREEN_EVIDENCE {}",
        json!({"result": "ok", "source": "VIRTUAL PipeWire Video/Source (videotestsrc)"})
    );
}
