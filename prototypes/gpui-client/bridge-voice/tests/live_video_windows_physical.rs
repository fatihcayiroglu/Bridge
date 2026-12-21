//! PHYSICAL Windows sources through a REAL Bridge server (mediasoup router): Alice publishes the
//! machine's real camera (Media Foundation) and real primary monitor (Windows Graphics Capture) at
//! the same time, while both peers also send microphone RTP; Bob consumes and decodes both with
//! libvpx (vcpkg, feature `windows-vp8`).
//!
//! Real pictures carry no frame marker, so "Bob shows Alice's picture" is checked by content: the
//! sender keeps an 8x8 grid of mean luma for every captured frame (in memory only), and every
//! frame Bob decodes must match one of the frames Alice sent within a small error, while a
//! different picture would not. No picture or fingerprint is written to disk or to the log; only
//! counts, sizes, match errors and timings are reported.
//!
//! BRIDGE_DEV_URL must identify the isolated real Bridge server. BRIDGE_CAMERA_INDEX picks the camera
//! (default 0). The camera light turns on while the test runs.
#![cfg(all(windows, feature = "windows-vp8"))]

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use bridge_net::{Api, Realtime, RealtimeEvent, random_id};
use bridge_voice::{
    MeterSink, ToneSource, VoiceSession,
    video::{
        I420Frame, VideoKind, VideoSink, VideoSource,
        windows::{MfCameraSource, WgcSource},
    },
};
use serde_json::{Value, json};

const T: Duration = Duration::from_secs(15);
const GRID: usize = 8;

fn base() -> String {
    std::env::var("BRIDGE_DEV_URL")
        .ok()
        .filter(|url| !url.trim().is_empty())
        .expect("BRIDGE_DEV_URL must identify the isolated live server")
}

/// Mean luma of each cell of an 8x8 grid over the Y plane.
fn fingerprint(f: &I420Frame) -> [f32; GRID * GRID] {
    let (w, h) = (f.width as usize, f.height as usize);
    let y = f.y();
    let mut sum = [0f64; GRID * GRID];
    let mut n = [0u32; GRID * GRID];
    // Every 4th pixel each way is plenty for a cell mean and keeps 1080p cheap.
    for row in (0..h).step_by(4) {
        let gy = row * GRID / h;
        for col in (0..w).step_by(4) {
            let i = gy * GRID + col * GRID / w;
            sum[i] += y[row * w + col] as f64;
            n[i] += 1;
        }
    }
    let mut out = [0f32; GRID * GRID];
    for i in 0..out.len() {
        out[i] = (sum[i] / n[i].max(1) as f64) as f32;
    }
    out
}

fn distance(a: &[f32; GRID * GRID], b: &[f32; GRID * GRID]) -> f32 {
    a.iter().zip(b).map(|(x, y)| (x - y).abs()).sum::<f32>() / a.len() as f32
}

/// What a source produced: (capture time, fingerprint) per frame, in order.
type Sent = Arc<Mutex<Vec<(Instant, [f32; GRID * GRID])>>>;

struct Fingerprinted<S: VideoSource> {
    inner: S,
    sent: Sent,
}

impl<S: VideoSource> VideoSource for Fingerprinted<S> {
    fn next_frame(&mut self) -> Option<I420Frame> {
        let f = self.inner.next_frame()?;
        self.sent
            .lock()
            .unwrap()
            .push((f.captured, fingerprint(&f)));
        Some(f)
    }
    fn fps(&self) -> u32 {
        self.inner.fps()
    }
    fn size(&self) -> (u32, u32) {
        self.inner.size()
    }
}

#[derive(Default)]
struct Received {
    frames: HashMap<String, Vec<(Instant, (u32, u32), VideoKind, [f32; GRID * GRID])>>,
}

#[derive(Clone, Default)]
struct Recorder(Arc<Mutex<Received>>);

impl VideoSink for Recorder {
    fn on_video_frame(&self, producer_id: &str, kind: VideoKind, frame: &I420Frame) {
        let fp = fingerprint(frame);
        self.0
            .lock()
            .unwrap()
            .frames
            .entry(producer_id.to_string())
            .or_default()
            .push((Instant::now(), (frame.width, frame.height), kind, fp));
    }
    fn on_video_ended(&self, _producer_id: &str) {}
}

struct Party {
    session: Arc<VoiceSession>,
    video: Recorder,
    realtime: Arc<Realtime>,
    pump: tokio::task::JoinHandle<()>,
}

async fn account(api: &Api, tag: &str) -> bridge_net::Session {
    let user = format!("gpui_{tag}_{}", &random_id("x")[2..12]);
    api.register(&user, &format!("Gv-{}!", &random_id("p")[2..18]), tag)
        .await
        .expect("register")
}

async fn party(base: &str, token: &str, channel: &str, server: &str, hz: f32) -> Party {
    let (rt, mut events) = Realtime::connect(base, token, T).await.expect("socket");
    let realtime = Arc::new(rt);
    let session = VoiceSession::join(
        realtime.clone(),
        channel,
        Some(server),
        Box::new(ToneSource::new(hz, 6000.0)),
        Arc::new(MeterSink::default()),
    )
    .await
    .expect("voice join");
    let s = session.clone();
    let pump = tokio::spawn(async move {
        while let Some(ev) = events.recv().await {
            if let RealtimeEvent::Other { event, payload } = ev {
                if let Err(e) = s.handle_event(&event, &payload).await {
                    eprintln!("event {event}: {e}");
                }
            }
        }
    });
    let video = Recorder::default();
    session
        .attach_video(Arc::new(video.clone()))
        .await
        .expect("attach video");
    Party {
        session,
        video,
        realtime,
        pump,
    }
}

impl Party {
    async fn shut_down(self) {
        self.session.leave().await;
        assert!(
            self.session.media_closed().await,
            "transports released on leave"
        );
        self.pump.abort();
        let _ = self.pump.await;
        drop(self.session);
        let realtime =
            Arc::try_unwrap(self.realtime).unwrap_or_else(|_| panic!("retained signaling owner"));
        realtime.close().await;
    }
}

fn percentile(v: &mut [f64], p: f64) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[((v.len() - 1) as f64 * p).round() as usize]
}

/// Largest mean per-cell luma error (0–255 scale) a decoded picture may have against the sent
/// frame it best matches. VP8 at these bitrates stays well under it; another picture does not.
const MAX_MATCH_ERROR: f32 = 8.0;

/// Verify what Bob decoded from one physical producer during `[from, to)`.
fn check(
    side: &str,
    me: &Party,
    pid: &str,
    kind: VideoKind,
    size: (u32, u32),
    sent: &Sent,
    from: Instant,
    to: Instant,
) -> Value {
    let frames: Vec<_> = me
        .video
        .0
        .lock()
        .unwrap()
        .frames
        .get(pid)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|f| f.0 >= from && f.0 < to)
        .collect();
    let sent: Vec<_> = sent.lock().unwrap().clone();
    let produced = sent.iter().filter(|s| s.0 >= from && s.0 < to).count();
    let mut errors = Vec::new();
    let mut latency_ms = Vec::new();
    let mut grey_distance = Vec::new();
    for (at, _, _, fp) in &frames {
        // Best match among frames captured before this one was decoded.
        let best = sent
            .iter()
            .filter(|s| s.0 <= *at)
            .map(|s| (distance(&s.1, fp), s.0))
            .min_by(|a, b| a.0.partial_cmp(&b.0).unwrap());
        if let Some((err, captured)) = best {
            errors.push(err as f64);
            latency_ms.push(at.duration_since(captured).as_secs_f64() * 1000.0);
        }
        // Control: the same picture against a constant mid-grey frame, which must not match.
        grey_distance.push(distance(fp, &[128.0; GRID * GRID]) as f64);
    }
    let unmatched = errors
        .iter()
        .filter(|e| **e > MAX_MATCH_ERROR as f64)
        .count();
    let stats = me.session.stats();
    let p = |v: &mut Vec<f64>, q| {
        if v.is_empty() {
            Value::Null
        } else {
            json!(percentile(v, q))
        }
    };
    let report = json!({
        "side": side, "producer": pid, "kind": kind.producer_key(), "source": "PHYSICAL",
        "decoded": frames.len(), "produced_by_source_in_window": produced,
        "sizes": frames.iter().map(|f| format!("{}x{}", f.1.0, f.1.1)).collect::<std::collections::BTreeSet<_>>(),
        "match_error_p50": p(&mut errors.clone(), 0.5), "match_error_max": errors.iter().cloned().fold(0.0, f64::max),
        "unmatched": unmatched, "grey_control_distance_p50": p(&mut grey_distance, 0.5),
        "rtp_total": stats.received_rtp.get(pid), "keyframes": stats.video_keyframes_received.get(pid),
        "plis_sent": stats.video_plis_sent.get(pid), "decode_errors": stats.video_decode_errors.get(pid),
        "capture_to_decode_ms_p50": p(&mut latency_ms.clone(), 0.5), "capture_to_decode_ms_p95": p(&mut latency_ms, 0.95),
    });
    eprintln!("VIDEO_EVIDENCE {report}");
    assert!(
        produced > 0,
        "{side}: the physical source produced no frames in the window"
    );
    assert!(frames.iter().all(|f| f.2 == kind), "{side}: producer kind");
    assert!(
        frames.iter().all(|f| f.1 == size),
        "{side}: every picture {size:?}"
    );
    assert_eq!(
        unmatched, 0,
        "{side}: every decoded picture matches a frame the sender captured"
    );
    // At least 80% of the frames the physical source produced in the window arrived decoded.
    assert!(
        frames.len() * 10 >= produced * 8,
        "{side}: decoded {} of {produced} produced",
        frames.len()
    );
    report
}

#[tokio::test(flavor = "multi_thread")]
async fn physical_camera_and_screen_from_windows_flow_through_the_real_sfu() {
    let cam_index: usize = std::env::var("BRIDGE_CAMERA_INDEX")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let camera = MfCameraSource::open(cam_index, 30).expect("open the physical camera");
    let screen = WgcSource::primary_monitor(15).expect("capture the physical primary monitor");
    let (cam_size, screen_size) = (camera.size(), screen.size());
    eprintln!(
        "VIDEO_EVIDENCE {}",
        json!({"libvpx": bridge_voice::video::libvpx_version(), "sources": "PHYSICAL", "camera_index": cam_index,
               "camera_mode": camera.mode(), "camera_size": format!("{}x{}", cam_size.0, cam_size.1),
               "screen_size": format!("{}x{}", screen_size.0, screen_size.1), "microphone": "synthetic tone (both peers)"})
    );

    let base = base();
    let (api_a, api_b) = (Api::new(&base).unwrap(), Api::new(&base).unwrap());
    let alice = account(&api_a, "wincap_a").await;
    let bob = account(&api_b, "wincap_b").await;
    let server = api_a
        .create_server(&alice.token, "GPUI Windows fiziksel")
        .await
        .expect("server");
    let room = api_a
        .create_channel_of_kind(&alice.token, &server.id, "fiziksel-oda", "voice")
        .await
        .expect("voice channel");
    let code = api_a
        .create_invite(&alice.token, &server.id)
        .await
        .expect("invite");
    api_b
        .use_invite(&bob.token, &code)
        .await
        .expect("join server");

    let a = party(&base, &alice.token, &room.id, &server.id, 440.0).await;
    let b = party(&base, &bob.token, &room.id, &server.id, 660.0).await;
    let cam_sent: Sent = Arc::default();
    let screen_sent: Sent = Arc::default();
    let cam_pid = a
        .session
        .start_video(
            VideoKind::Camera,
            Box::new(Fingerprinted {
                inner: camera,
                sent: cam_sent.clone(),
            }),
        )
        .await
        .expect("camera producer");
    let screen_pid = a
        .session
        .start_video(
            VideoKind::Screen,
            Box::new(Fingerprinted {
                inner: screen,
                sent: screen_sent.clone(),
            }),
        )
        .await
        .expect("screen producer");
    eprintln!(
        "VIDEO_EVIDENCE {}",
        json!({"camera_producer": cam_pid, "screen_producer": screen_pid})
    );

    // Settle (first keyframes), then measure a clean window.
    tokio::time::sleep(Duration::from_secs(3)).await;
    let audio_before = b.session.stats();
    let from = Instant::now();
    tokio::time::sleep(Duration::from_secs(10)).await;
    let to = Instant::now();
    let (sa, sb) = (a.session.stats(), b.session.stats());
    eprintln!(
        "VIDEO_EVIDENCE {}",
        json!({"alice_sent": sa.video_frames_sent, "alice_keyframes_sent": sa.video_keyframes_sent,
               "alice_dropped": sa.video_frames_dropped, "errors": [sa.video_errors, sb.video_errors],
               "bob": {"state": sb.recv_state, "consumers": sb.consumers, "packets": sb.received_rtp}})
    );
    check(
        "bob<-alice physical camera",
        &b,
        &cam_pid,
        VideoKind::Camera,
        cam_size,
        &cam_sent,
        from,
        to,
    );
    check(
        "bob<-alice physical screen",
        &b,
        &screen_pid,
        VideoKind::Screen,
        screen_size,
        &screen_sent,
        from,
        to,
    );
    let received = |stats: &bridge_voice::VoiceStats| {
        stats
            .received_rtp
            .get(&sa.producer_id)
            .copied()
            .unwrap_or(0)
    };
    assert!(
        received(&sb) > received(&audio_before),
        "Bob keeps receiving Alice's microphone while decoding camera and screen"
    );

    a.session
        .stop_video(VideoKind::Screen)
        .await
        .expect("stop screen");
    a.session
        .stop_video(VideoKind::Camera)
        .await
        .expect("stop camera");
    a.shut_down().await;
    b.shut_down().await;
    eprintln!(
        "VIDEO_EVIDENCE {}",
        json!({"lifecycle": "physical camera+screen, microphone both ways, stop, leave", "result": "ok"})
    );
}
