//! Two ends of a call in one process: real ICE, DTLS, SRTP and Opus over the network of this
//! computer. A browser on the other side is `fixtures/call-browser.mjs`.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use bridge_voice::{
    MeterSink, ToneSource,
    direct::{CallSignal, DirectCall, IceConfig, IceServer, LocalMedia, Remote},
    video::{I420Frame, PatternSource, VIDEO_CODEC_BUILT, VideoKind, VideoSink, read_marker},
};
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};

const LIMIT: Duration = Duration::from_secs(20);

struct End {
    local: Arc<LocalMedia>,
    call: Arc<DirectCall>,
    signals: UnboundedReceiver<(String, CallSignal)>,
    heard: MeterSink,
    seen: Seen,
}

/// The last picture of each person: size and whether it is the test pattern (else black).
#[derive(Clone, Default)]
struct Seen(Arc<Mutex<HashMap<String, (u32, bool)>>>);

impl VideoSink for Seen {
    fn on_video_frame(&self, who: &str, _: VideoKind, frame: &I420Frame) {
        let bright = frame.y().iter().any(|y| *y > 60) && read_marker(frame).is_some();
        let mut seen = self.0.lock().unwrap();
        seen.insert(who.into(), (frame.width, bright));
    }
}

fn local(tone: f32, pictures: bool) -> Arc<LocalMedia> {
    LocalMedia::start(Box::new(ToneSource::new(tone, 6000.0)), pictures)
}

async fn to(local: &Arc<LocalMedia>, who: &str, ice: IceConfig) -> End {
    let (tx, signals) = unbounded_channel();
    let (heard, seen) = (MeterSink::default(), Seen::default());
    let remote = Remote {
        id: who.into(),
        sound: Arc::new(heard.clone()),
        pictures: Some(Arc::new(seen.clone())),
    };
    let call = DirectCall::new(ice, local, remote, tx).await.unwrap();
    End {
        local: local.clone(),
        call,
        signals,
        heard,
        seen,
    }
}

async fn end(tone: f32, ice: IceConfig) -> End {
    to(&local(tone, false), "peer", ice).await
}

async fn meet(a: &mut End, b: &mut End) {
    let offer = a.call.offer().await.unwrap();
    let answer = b.call.answer(&offer).await.unwrap();
    a.call.answered(&answer).await.unwrap();
    connect(a, b).await;
}

/// Without a codec no picture may arrive, and turning one on says so.
async fn sees(end: &End, who: &str, wanted: (u32, bool)) {
    if !VIDEO_CODEC_BUILT {
        assert!(end.seen.0.lock().unwrap().is_empty());
        return;
    }
    while end.seen.0.lock().unwrap().get(who) != Some(&wanted) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn show(local: &LocalMedia, kind: VideoKind, width: u32) {
    let picture = Box::new(PatternSource::new(width, 360, 30));
    assert_eq!(local.show(kind, picture).is_ok(), VIDEO_CODEC_BUILT);
    assert_eq!(local.showing(), VIDEO_CODEC_BUILT.then_some(kind));
}

async fn connect(a: &mut End, b: &mut End) {
    let (mut one, mut two) = (false, false);
    while !(one && two) {
        tokio::select! {
            signal = a.signals.recv() => match signal.unwrap().1 {
                CallSignal::Candidate(c) => b.call.candidate(&c).await.unwrap(),
                signal => { assert_eq!(signal, CallSignal::Connected); one = true }
            },
            signal = b.signals.recv() => match signal.unwrap().1 {
                CallSignal::Candidate(c) => a.call.candidate(&c).await.unwrap(),
                signal => { assert_eq!(signal, CallSignal::Connected); two = true }
            },
        }
    }
}

async fn hears(end: &End, who: &str, tone: f64) {
    loop {
        let heard = end.heard.snapshot();
        if let Some(level) = heard.get(who).filter(|level| level.frames > 60) {
            let off = (level.estimated_frequency_hz - tone).abs();
            assert!(off < 15.0, "{level:?}");
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn both_sides_hear_each_other() {
    tokio::time::timeout(LIMIT, async {
        let mut a = end(440.0, IceConfig::default()).await;
        let mut b = end(880.0, IceConfig::default()).await;
        let offer = a.call.offer().await.unwrap();
        assert_eq!(offer["type"], "offer");
        // A candidate that overtakes the offer is kept.
        let CallSignal::Candidate(first) = a.signals.recv().await.unwrap().1 else {
            panic!("a candidate comes first")
        };
        assert!(
            first["sdpMid"].is_null() && first["sdpMLineIndex"] == 0,
            "{first}"
        );
        b.call.candidate(&first).await.unwrap();
        let answer = b.call.answer(&offer).await.unwrap();
        a.call.answered(&answer).await.unwrap();
        connect(&mut a, &mut b).await;
        hears(&a, "peer", 880.0).await;
        hears(&b, "peer", 440.0).await;
        assert!(a.local.stats().sent_frames > 0);
        a.call.close().await;
        b.call.close().await;
        a.local.end();
        tokio::time::sleep(Duration::from_millis(100)).await;
        let sent = a.local.stats().sent_frames;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(a.local.stats().sent_frames, sent, "nothing after the end");
    })
    .await
    .expect("within the limit");
}

/// Pictures that this side did not agree to are declined, the sound is taken.
#[tokio::test(flavor = "multi_thread")]
async fn a_video_offer_is_answered_with_sound() {
    let b = end(880.0, IceConfig::default()).await;
    let offer = serde_json::json!({ "type": "offer", "sdp": include_str!("video-offer.sdp") });
    let answer = b.call.answer(&offer).await.unwrap();
    let sdp = answer["sdp"].as_str().unwrap();
    let media: Vec<&str> = sdp.lines().filter(|l| l.starts_with("m=")).collect();
    assert_eq!(media.len(), 2, "one for each that was offered: {sdp}");
    assert!(
        media[0].starts_with("m=audio 9 ") && media[0].ends_with(" 111"),
        "{media:?}"
    );
    assert!(media[1].starts_with("m=video 0 "), "{media:?}");
    let audio = sdp.split("m=video").next().unwrap();
    assert!(audio.contains("a=sendrecv"), "{audio}");
    b.call.close().await;
}

/// Without a relay nothing of this computer's addresses may be told.
#[tokio::test(flavor = "multi_thread")]
async fn relay_only_offers_no_address_of_this_computer() {
    let mut a = end(
        440.0,
        IceConfig {
            relay_only: true,
            ..IceConfig::default()
        },
    )
    .await;
    let offer = a.call.offer().await.unwrap();
    assert!(!offer["sdp"].as_str().unwrap().contains("a=candidate"));
    let next = tokio::time::timeout(Duration::from_secs(3), a.signals.recv()).await;
    assert!(next.is_err(), "{next:?}");
    a.call.close().await;
}

/// The camera is turned on, exchanged for a screen and turned off without a new negotiation.
#[tokio::test(flavor = "multi_thread")]
async fn pictures_come_and_go_during_a_call() {
    tokio::time::timeout(LIMIT, async {
        let mut a = to(&local(440.0, true), "b", IceConfig::default()).await;
        let mut b = to(&local(880.0, true), "a", IceConfig::default()).await;
        meet(&mut a, &mut b).await;
        sees(&a, "b", (320, false)).await;
        assert_eq!(a.local.showing(), None);
        show(&a.local, VideoKind::Camera, 640);
        sees(&b, "a", (640, true)).await;
        show(&a.local, VideoKind::Screen, 480);
        sees(&b, "a", (480, true)).await;
        a.local.hide();
        sees(&b, "a", (320, false)).await;
        show(&a.local, VideoKind::Camera, 640);
        sees(&b, "a", (640, true)).await;
        hears(&b, "a", 440.0).await;
        for end in [a, b] {
            end.call.close().await;
        }
    })
    .await
    .expect("within the limit");
}

/// A call of a group: what this person sends is encoded once, for each of the others.
#[tokio::test(flavor = "multi_thread")]
async fn one_microphone_and_camera_serve_two_connections() {
    tokio::time::timeout(LIMIT, async {
        let shared = local(440.0, true);
        show(&shared, VideoKind::Camera, 640);
        let mut kept = vec![];
        for tone in [700.0, 880.0] {
            let mut here = to(&shared, "other", IceConfig::default()).await;
            let mut other = to(&local(tone, true), "shared", IceConfig::default()).await;
            meet(&mut here, &mut other).await;
            sees(&other, "shared", (640, true)).await;
            hears(&other, "shared", 440.0).await;
            hears(&here, "other", f64::from(tone)).await;
            // The first one stays while the second one is connected.
            kept.extend([here, other]);
        }
        for end in kept {
            end.call.close().await;
        }
    })
    .await
    .expect("within the limit");
}

/// Everything goes through a TURN server: that is how people behind strict networks, and those who
/// hide their address from each other, are connected.
#[tokio::test(flavor = "multi_thread")]
async fn a_call_goes_through_a_relay_alone() {
    use webrtc::turn::{
        Error,
        auth::{AuthHandler, generate_auth_key},
        relay::relay_static::RelayAddressGeneratorStatic,
        server::{
            Server,
            config::{ConnConfig, ServerConfig},
        },
    };
    use webrtc::util::vnet::net::Net;

    struct One;
    impl AuthHandler for One {
        fn auth_handle(
            &self,
            user: &str,
            realm: &str,
            _: std::net::SocketAddr,
        ) -> Result<Vec<u8>, Error> {
            let known = (user == "ben").then(|| generate_auth_key(user, realm, "gizli"));
            known.ok_or(Error::ErrFakeErr)
        }
    }
    let conn = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let port = conn.local_addr().unwrap().port();
    let relay = RelayAddressGeneratorStatic {
        relay_address: "127.0.0.1".parse().unwrap(),
        address: "127.0.0.1".into(),
        net: Arc::new(Net::new(None)),
    };
    let server = Server::new(ServerConfig {
        conn_configs: vec![ConnConfig {
            conn: Arc::new(conn),
            relay_addr_generator: Box::new(relay),
        }],
        realm: "bridge.test".into(),
        auth_handler: Arc::new(One),
        channel_bind_timeout: Duration::ZERO,
        alloc_close_notify: None,
    });
    let server = server.await.unwrap();
    let ice = |password: &str| IceConfig {
        servers: vec![IceServer {
            urls: vec![format!("turn:127.0.0.1:{port}?transport=udp")],
            username: "ben".into(),
            credential: password.into(),
        }],
        relay_only: true,
    };
    tokio::time::timeout(LIMIT, async {
        let mut a = end(440.0, ice("gizli")).await;
        let mut b = end(880.0, ice("gizli")).await;
        meet(&mut a, &mut b).await;
        hears(&a, "peer", 880.0).await;
        hears(&b, "peer", 440.0).await;
        for end in [a, b] {
            end.call.close().await;
        }
        // The relay does not serve somebody without the password, and nothing else is tried.
        let mut stranger = end(440.0, ice("yanlış")).await;
        stranger.call.offer().await.unwrap();
        let next = tokio::time::timeout(Duration::from_secs(3), stranger.signals.recv()).await;
        assert!(next.is_err(), "{next:?}");
        stranger.call.close().await;
    })
    .await
    .expect("within the limit");
    server.close().await.unwrap();
}
