//! Two native clients in one voice channel of a REAL Bridge server (mediasoup router) exchanging
//! VIDEO: Alice publishes a camera producer, Bob a screen-share producer (`appData.screen`). Each
//! decodes the other's VP8 and verifies the pictures are the sender's, in order, by reading the
//! frame index the synthetic pattern stamps into every picture. Sources are VIRTUAL (synthetic
//! pattern, no camera or screen capture device); transport, SFU, RTP and the libvpx codec are real.
//!
//! BRIDGE_DEV_URL must identify the isolated real Bridge server.
#![cfg(target_os = "linux")]

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use bridge_net::{Api, Realtime, RealtimeEvent, random_id};
use bridge_voice::{
    MeterSink, ToneSource, VoiceSession,
    video::{I420Frame, PatternSource, VideoKind, VideoSink, VideoSource, read_marker},
};
use serde_json::{Value, json};

const T: Duration = Duration::from_secs(15);

fn base() -> String {
    std::env::var("BRIDGE_DEV_URL")
        .ok()
        .filter(|url| !url.trim().is_empty())
        .expect("BRIDGE_DEV_URL must identify the isolated live server")
}

/// Pattern source that remembers when it produced each frame index (same process as the receiver,
/// so arrival − capture is a real capture-to-decoded latency on one clock).
struct Timed {
    inner: PatternSource,
    sent: Arc<Mutex<HashMap<u32, Instant>>>,
    index: u32,
}

impl VideoSource for Timed {
    fn next_frame(&mut self) -> Option<I420Frame> {
        let f = self.inner.next_frame()?;
        self.sent.lock().unwrap().insert(self.index, f.captured);
        self.index = self.index.wrapping_add(1);
        Some(f)
    }
    fn fps(&self) -> u32 {
        self.inner.fps()
    }
    fn size(&self) -> (u32, u32) {
        self.inner.size()
    }
}

type Frames = Vec<(Option<u32>, Instant, (u32, u32), VideoKind)>;

#[derive(Default)]
struct Received {
    frames: HashMap<String, Frames>,
    ended: HashSet<String>,
}

#[derive(Clone, Default)]
struct Recorder(Arc<Mutex<Received>>);

impl VideoSink for Recorder {
    fn on_video_frame(&self, producer_id: &str, kind: VideoKind, frame: &I420Frame) {
        let marker = read_marker(frame);
        self.0
            .lock()
            .unwrap()
            .frames
            .entry(producer_id.to_string())
            .or_default()
            .push((marker, Instant::now(), (frame.width, frame.height), kind));
    }
    fn on_video_ended(&self, producer_id: &str) {
        self.0.lock().unwrap().ended.insert(producer_id.to_string());
    }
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

struct Expect<'a> {
    pid: &'a str,
    kind: VideoKind,
    size: (u32, u32),
    sent: &'a Mutex<HashMap<u32, Instant>>,
    window: Duration,
    fps: u32,
}

/// Verify what `me` decoded from one producer during the measurement window.
fn check(side: &str, me: &Party, e: Expect) -> Value {
    let frames = me
        .video
        .0
        .lock()
        .unwrap()
        .frames
        .get(e.pid)
        .cloned()
        .unwrap_or_default();
    let stats = me.session.stats();
    let markers: Vec<u32> = frames.iter().filter_map(|f| f.0).collect();
    let unreadable = frames.len() - markers.len();
    let in_order = markers.windows(2).all(|w| w[1] > w[0]);
    let span = markers
        .last()
        .zip(markers.first())
        .map_or(0, |(l, f)| l - f + 1);
    let mut latency_ms: Vec<f64> = {
        let sent = e.sent.lock().unwrap();
        frames
            .iter()
            .filter_map(|(m, at, _, _)| {
                Some(at.duration_since(*sent.get(&(*m)?)?).as_secs_f64() * 1000.0)
            })
            .collect()
    };
    let expected = (e.window.as_secs_f64() * e.fps as f64) as usize;
    let p = |v: &mut Vec<f64>, q| {
        if v.is_empty() {
            Value::Null
        } else {
            json!(percentile(v, q))
        }
    };
    let report = json!({
        "side": side, "producer": e.pid, "kind": e.kind.producer_key(), "decoded": frames.len(),
        "expected_at_fps": expected, "markers_read": markers.len(), "unreadable": unreadable,
        "marker_span": span, "in_order": in_order,
        "sizes": frames.iter().map(|f| f.2).collect::<HashSet<_>>().into_iter().map(|(w, h)| format!("{w}x{h}")).collect::<Vec<_>>(),
        "rtp_total": stats.received_rtp.get(e.pid), "keyframes": stats.video_keyframes_received.get(e.pid),
        "plis_sent": stats.video_plis_sent.get(e.pid), "decode_errors": stats.video_decode_errors.get(e.pid),
        "latency_ms_p50": p(&mut latency_ms, 0.5), "latency_ms_p95": p(&mut latency_ms, 0.95),
    });
    eprintln!("VIDEO_EVIDENCE {report}");
    assert!(
        frames.iter().all(|f| f.3 == e.kind),
        "{side}: producer kind"
    );
    assert!(
        frames.iter().all(|f| f.2 == e.size),
        "{side}: every picture {:?}",
        e.size
    );
    assert!(
        in_order,
        "{side}: decoded pictures out of order or repeated"
    );
    assert_eq!(
        unreadable, 0,
        "{side}: every decoded picture carries an intact marker"
    );
    // At least 80% of the frames the source produced in the window arrived decoded.
    assert!(
        frames.len() * 10 >= expected * 8,
        "{side}: decoded {} of ~{expected}",
        frames.len()
    );
    assert!(
        span as usize <= frames.len() + frames.len() / 5 + 2,
        "{side}: gaps in the marker sequence"
    );
    report
}

#[tokio::test(flavor = "multi_thread")]
async fn camera_and_screen_share_flow_between_two_native_clients_through_the_real_sfu() {
    eprintln!(
        "VIDEO_EVIDENCE {}",
        json!({"libvpx": bridge_voice::video::libvpx_version(), "sources": "VIRTUAL synthetic pattern"})
    );
    let base = base();
    let (api_a, api_b) = (Api::new(&base).unwrap(), Api::new(&base).unwrap());
    let alice = account(&api_a, "video_a").await;
    let bob = account(&api_b, "video_b").await;
    let server = api_a
        .create_server(&alice.token, "GPUI görüntü testi")
        .await
        .expect("server");
    let room = api_a
        .create_channel_of_kind(&alice.token, &server.id, "goruntu-odasi", "voice")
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

    // Alice publishes her camera BEFORE Bob joins: Bob must consume it as an existing producer.
    let a = party(&base, &alice.token, &room.id, &server.id, 440.0).await;
    let cam_sent = Arc::new(Mutex::new(HashMap::new()));
    let cam_pid = a
        .session
        .start_video(
            VideoKind::Camera,
            Box::new(Timed {
                inner: PatternSource::new(640, 360, 30),
                sent: cam_sent.clone(),
                index: 0,
            }),
        )
        .await
        .expect("camera producer");
    let b = party(&base, &bob.token, &room.id, &server.id, 660.0).await;
    // Bob shares his screen AFTER Alice is in: Alice consumes it from sfu:new-producer.
    let screen_sent = Arc::new(Mutex::new(HashMap::new()));
    let screen_pid = b
        .session
        .start_video(
            VideoKind::Screen,
            Box::new(Timed {
                inner: PatternSource::new(1280, 720, 15),
                sent: screen_sent.clone(),
                index: 0,
            }),
        )
        .await
        .expect("screen producer");
    eprintln!(
        "VIDEO_EVIDENCE {}",
        json!({"camera_producer": cam_pid, "screen_producer": screen_pid})
    );

    // Settle (first keyframe), then measure a clean window.
    tokio::time::sleep(Duration::from_secs(2)).await;
    a.video.0.lock().unwrap().frames.clear();
    b.video.0.lock().unwrap().frames.clear();
    let (audio_a, audio_b) = (a.session.stats(), b.session.stats());
    let window = Duration::from_secs(8);
    tokio::time::sleep(window).await;
    let (sa, sb) = (a.session.stats(), b.session.stats());
    eprintln!(
        "VIDEO_EVIDENCE {}",
        json!({"alice_sent": sa.video_frames_sent, "alice_keyframes_sent": sa.video_keyframes_sent, "alice_dropped": sa.video_frames_dropped,
               "bob_sent": sb.video_frames_sent, "bob_keyframes_sent": sb.video_keyframes_sent, "errors": [sa.video_errors, sb.video_errors],
               "receivers": [{"state": sa.recv_state, "consumers": sa.consumers, "packets": sa.received_rtp},
                             {"state": sb.recv_state, "consumers": sb.consumers, "packets": sb.received_rtp}]})
    );
    check(
        "bob<-alice camera",
        &b,
        Expect {
            pid: &cam_pid,
            kind: VideoKind::Camera,
            size: (640, 360),
            sent: &cam_sent,
            window,
            fps: 30,
        },
    );
    check(
        "alice<-bob screen",
        &a,
        Expect {
            pid: &screen_pid,
            kind: VideoKind::Screen,
            size: (1280, 720),
            sent: &screen_sent,
            window,
            fps: 15,
        },
    );
    let received = |stats: &bridge_voice::VoiceStats, producer: &str| {
        stats.received_rtp.get(producer).copied().unwrap_or(0)
    };
    assert!(
        received(&sa, &sb.producer_id) > received(&audio_a, &sb.producer_id),
        "Alice keeps receiving the microphone while decoding the screen"
    );
    assert!(
        received(&sb, &sa.producer_id) > received(&audio_b, &sa.producer_id),
        "Bob keeps receiving the microphone while decoding the camera"
    );
    assert!(
        !a.video.0.lock().unwrap().frames.contains_key(&cam_pid),
        "alice never consumes her own camera"
    );

    // Bob stops sharing: Alice is told the producer ended and no more pictures arrive.
    b.session
        .stop_video(VideoKind::Screen)
        .await
        .expect("stop screen");
    let deadline = Instant::now() + Duration::from_secs(5);
    while !a.video.0.lock().unwrap().ended.contains(&screen_pid) {
        assert!(
            Instant::now() < deadline,
            "alice was not told the screen share ended"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let n = a
        .video
        .0
        .lock()
        .unwrap()
        .frames
        .get(&screen_pid)
        .map_or(0, Vec::len);
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(
        a.video
            .0
            .lock()
            .unwrap()
            .frames
            .get(&screen_pid)
            .map_or(0, Vec::len),
        n,
        "no pictures after stop"
    );

    // Bob shares again: same transceiver, new producer, Alice decodes it from a keyframe.
    let screen_sent2 = Arc::new(Mutex::new(HashMap::new()));
    let screen_pid2 = b
        .session
        .start_video(
            VideoKind::Screen,
            Box::new(Timed {
                inner: PatternSource::new(1280, 720, 15),
                sent: screen_sent2.clone(),
                index: 0,
            }),
        )
        .await
        .expect("screen restart");
    assert_ne!(screen_pid2, screen_pid);
    tokio::time::sleep(Duration::from_secs(2)).await;
    a.video.0.lock().unwrap().frames.clear();
    let window = Duration::from_secs(4);
    tokio::time::sleep(window).await;
    check(
        "alice<-bob screen restarted",
        &a,
        Expect {
            pid: &screen_pid2,
            kind: VideoKind::Screen,
            size: (1280, 720),
            sent: &screen_sent2,
            window,
            fps: 15,
        },
    );

    a.shut_down().await;
    // Bob is told Alice's camera ended when she leaves.
    let deadline = Instant::now() + Duration::from_secs(5);
    while !b.video.0.lock().unwrap().ended.contains(&cam_pid) {
        assert!(
            Instant::now() < deadline,
            "bob was not told the camera ended"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    b.shut_down().await;
    eprintln!(
        "VIDEO_EVIDENCE {}",
        json!({"lifecycle": "camera+screen, stop, restart, leave", "result": "ok"})
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn one_native_peer_sends_camera_and_screen_to_two_receivers() {
    let base = base();
    let api = Api::new(&base).unwrap();
    let owner = account(&api, "dual_owner").await;
    let first = account(&api, "dual_first").await;
    let second = account(&api, "dual_second").await;
    let server = api
        .create_server(&owner.token, "GPUI multi-user video")
        .await
        .unwrap();
    let room = api
        .create_channel_of_kind(&owner.token, &server.id, "video", "voice")
        .await
        .unwrap();
    let invite = api.create_invite(&owner.token, &server.id).await.unwrap();
    api.use_invite(&first.token, &invite).await.unwrap();
    api.use_invite(&second.token, &invite).await.unwrap();
    let sender = party(&base, &owner.token, &room.id, &server.id, 440.0).await;
    let camera = Arc::new(Mutex::new(HashMap::new()));
    let screen = Arc::new(Mutex::new(HashMap::new()));
    let camera_id = sender
        .session
        .start_video(
            VideoKind::Camera,
            Box::new(Timed {
                inner: PatternSource::new(640, 360, 30),
                sent: camera.clone(),
                index: 0,
            }),
        )
        .await
        .unwrap();
    let screen_id = sender
        .session
        .start_video(
            VideoKind::Screen,
            Box::new(Timed {
                inner: PatternSource::new(960, 540, 15),
                sent: screen.clone(),
                index: 0,
            }),
        )
        .await
        .unwrap();
    assert_ne!(
        camera_id, screen_id,
        "camera and screen have separate SFU producer IDs"
    );
    let a = party(&base, &first.token, &room.id, &server.id, 550.0).await;
    let b = party(&base, &second.token, &room.id, &server.id, 660.0).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    for receiver in [&a, &b] {
        receiver.video.0.lock().unwrap().frames.clear();
    }
    let window = Duration::from_secs(5);
    tokio::time::sleep(window).await;
    for (name, receiver) in [("first receiver", &a), ("second receiver", &b)] {
        check(
            name,
            receiver,
            Expect {
                pid: &camera_id,
                kind: VideoKind::Camera,
                size: (640, 360),
                sent: &camera,
                window,
                fps: 30,
            },
        );
        check(
            name,
            receiver,
            Expect {
                pid: &screen_id,
                kind: VideoKind::Screen,
                size: (960, 540),
                sent: &screen,
                window,
                fps: 15,
            },
        );
    }
    sender.shut_down().await;
    let deadline = Instant::now() + Duration::from_secs(5);
    for receiver in [&a, &b] {
        loop {
            let closed = {
                let recorder = receiver.video.0.lock().unwrap();
                recorder.ended.contains(&camera_id) && recorder.ended.contains(&screen_id)
            };
            if closed {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "receiver did not observe both producers closing"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    a.shut_down().await;
    b.shut_down().await;
    eprintln!(
        "VIDEO_EVIDENCE {}",
        json!({"peers": 3, "publishers": 1, "receivers": 2, "sources": ["virtual camera", "virtual screen"], "result": "ok"})
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn native_video_returns_after_a_real_signaling_link_interruption() {
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::watch;

    let base = base();
    let target: std::net::SocketAddr = base.strip_prefix("http://").unwrap().parse().unwrap();
    assert!(target.ip().is_loopback(), "use the isolated test server");
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let through_link = format!("http://{}", listener.local_addr().unwrap());
    let (link, state) = watch::channel(true);
    let relay = tokio::spawn(async move {
        while let Ok((mut client, _)) = listener.accept().await {
            let mut state = state.clone();
            if !*state.borrow_and_update() {
                continue;
            }
            tokio::spawn(async move {
                let Ok(mut server) = TcpStream::connect(target).await else {
                    return;
                };
                tokio::select! {
                    _ = state.changed() => {}
                    _ = tokio::io::copy_bidirectional(&mut client, &mut server) => {}
                }
            });
        }
    });

    let api = Api::new(&base).unwrap();
    let owner = account(&api, "recover_owner").await;
    let guest = account(&api, "recover_guest").await;
    let server = api
        .create_server(&owner.token, "GPUI signaling recovery")
        .await
        .unwrap();
    let room = api
        .create_channel_of_kind(&owner.token, &server.id, "video", "voice")
        .await
        .unwrap();
    let invite = api.create_invite(&owner.token, &server.id).await.unwrap();
    api.use_invite(&guest.token, &invite).await.unwrap();
    let sender = party(&through_link, &owner.token, &room.id, &server.id, 440.0).await;
    let receiver = party(&base, &guest.token, &room.id, &server.id, 660.0).await;
    let frame_count = |id: &str| {
        receiver
            .video
            .0
            .lock()
            .unwrap()
            .frames
            .get(id)
            .map_or(0, Vec::len)
    };
    let previous = sender
        .session
        .start_video(
            VideoKind::Camera,
            Box::new(PatternSource::new(640, 360, 30)),
        )
        .await
        .unwrap();
    tokio::time::timeout(T, async {
        while frame_count(&previous) < 24 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("pre-interruption camera frames");

    let original_generation = sender.realtime.generation();
    let interrupted = Instant::now();
    link.send(false).unwrap();
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(
        sender.realtime.generation(),
        original_generation,
        "the disconnected TCP relay blocks reauthentication"
    );
    sender.session.close_local().await;
    assert!(sender.session.media_closed().await);
    link.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(35), async {
        while sender.realtime.generation() == original_generation {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("same realtime client authenticates on a new socket");
    let recovered = VoiceSession::join(
        sender.realtime.clone(),
        &room.id,
        Some(&server.id),
        Box::new(ToneSource::new(440.0, 6000.0)),
        Arc::new(MeterSink::default()),
    )
    .await
    .expect("rejoin real SFU on recovered signaling socket");
    let next = recovered
        .start_video(
            VideoKind::Camera,
            Box::new(PatternSource::new(640, 360, 30)),
        )
        .await
        .unwrap();
    assert_ne!(
        next, previous,
        "full rejoin creates a fresh authenticated producer"
    );
    tokio::time::timeout(T, async {
        loop {
            let old_ended = receiver.video.0.lock().unwrap().ended.contains(&previous);
            if old_ended && frame_count(&next) >= 24 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("peer closes the old producer and decodes fresh camera frames");
    eprintln!(
        "VIDEO_EVIDENCE {}",
        json!({
            "signalingRecoveryMs": interrupted.elapsed().as_millis(),
            "generations": [original_generation, sender.realtime.generation()],
            "oldProducerClosed": true, "freshDecoded": frame_count(&next), "source": "virtual camera",
        })
    );
    recovered.leave().await;
    assert!(recovered.media_closed().await);
    drop(recovered);
    sender.shut_down().await;
    receiver.shut_down().await;
    relay.abort();
    let _ = relay.await;
}
