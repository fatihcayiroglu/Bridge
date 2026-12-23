//! Two ends of a call in one process: real ICE, DTLS, SRTP and Opus over the network of this
//! computer. A browser on the other side is `fixtures/call-browser.mjs`.

use std::{sync::Arc, time::Duration};

use bridge_voice::{
    MeterSink, ToneSource,
    direct::{CallSignal, DirectCall, IceConfig},
};
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};

const LIMIT: Duration = Duration::from_secs(20);

struct End {
    call: Arc<DirectCall>,
    signals: UnboundedReceiver<CallSignal>,
    heard: MeterSink,
}

async fn end(tone: f32, ice: IceConfig) -> End {
    let (tx, signals) = unbounded_channel();
    let heard = MeterSink::default();
    let source = Box::new(ToneSource::new(tone, 6000.0));
    let call = DirectCall::new(ice, source, Arc::new(heard.clone()), tx);
    End {
        call: call.await.unwrap(),
        signals,
        heard,
    }
}

async fn connect(a: &mut End, b: &mut End) {
    let (mut one, mut two) = (false, false);
    while !(one && two) {
        tokio::select! {
            signal = a.signals.recv() => match signal.unwrap() {
                CallSignal::Candidate(c) => b.call.candidate(&c).await.unwrap(),
                signal => { assert_eq!(signal, CallSignal::Connected); one = true }
            },
            signal = b.signals.recv() => match signal.unwrap() {
                CallSignal::Candidate(c) => a.call.candidate(&c).await.unwrap(),
                signal => { assert_eq!(signal, CallSignal::Connected); two = true }
            },
        }
    }
}

async fn hears(end: &End, tone: f64) {
    loop {
        let heard = end.heard.snapshot();
        if let Some(level) = heard.get("peer").filter(|level| level.frames > 60) {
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
        let CallSignal::Candidate(first) = a.signals.recv().await.unwrap() else {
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
        hears(&a, 880.0).await;
        hears(&b, 440.0).await;
        assert!(a.call.stats().sent_frames > 0);
        a.call.close().await;
        b.call.close().await;
        let sent = a.call.stats().sent_frames;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(a.call.stats().sent_frames, sent, "nothing after the end");
    })
    .await
    .expect("within the limit");
}

/// What a browser offers in a video call: the pictures are declined, the sound is taken.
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
