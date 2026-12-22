//! Two native clients in one voice channel of a REAL Bridge server (mediasoup router), each sending
//! a different tone and each verifying the OTHER's audio: RTP packets received + decoded frequency
//! and level. BRIDGE_DEV_URL must identify the isolated real Bridge server.

use std::{sync::Arc, time::Duration};

use bridge_net::{Api, ApiError, Realtime, RealtimeEvent, random_id};
use bridge_voice::{MeterSink, ToneSource, VoiceSession};
use serde_json::{Value, json};

const T: Duration = Duration::from_secs(15);

fn base() -> String {
    std::env::var("BRIDGE_DEV_URL")
        .ok()
        .filter(|url| !url.trim().is_empty())
        .expect("BRIDGE_DEV_URL must identify the isolated live voice server")
}

struct Party {
    session: Arc<VoiceSession>,
    meter: MeterSink,
    realtime: Arc<Realtime>,
    pump: tokio::task::JoinHandle<()>,
}

impl Party {
    async fn shut_down(self) {
        let Self {
            session,
            realtime,
            pump,
            ..
        } = self;
        session.leave().await;
        assert!(
            session.media_closed().await,
            "both transports released on leave"
        );
        assert_eq!(realtime.pending_requests(), 0);
        pump.abort();
        let _ = pump.await;
        drop(session);
        let realtime =
            Arc::try_unwrap(realtime).unwrap_or_else(|_| panic!("retained signaling owner"));
        realtime.close().await;
    }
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
    let meter = MeterSink::default();
    let session = VoiceSession::join(
        realtime.clone(),
        channel,
        Some(server),
        Box::new(ToneSource::new(hz, 6000.0)),
        Arc::new(meter.clone()),
    )
    .await
    .expect("voice join");
    // Event pump: new producers in the room get consumed (what the app backend does).
    let s = session.clone();
    let pump = tokio::spawn(async move {
        while let Some(ev) = events.recv().await {
            if let RealtimeEvent::Other { event, payload } = ev
                && let Err(e) = s.handle_event(&event, &payload).await
            {
                eprintln!("voice event {event}: {e}");
            }
        }
    });
    Party {
        session,
        meter,
        realtime,
        pump,
    }
}

fn check(side: &str, me: &Party, other: &Party, other_hz: f64) -> Value {
    let stats = me.session.stats();
    let other_pid = other.session.stats().producer_id;
    let rtp = stats.received_rtp.get(&other_pid).copied().unwrap_or(0);
    let level = me
        .meter
        .snapshot()
        .get(&other_pid)
        .cloned()
        .unwrap_or_default();
    let report = serde_json::json!({
        "side": side, "own_producer": stats.producer_id, "sent_frames": stats.sent_frames,
        "consumers": stats.consumers, "rtp_from_other": rtp, "decoded_frames": level.frames,
        "rms": level.rms, "estimated_frequency_hz": level.estimated_frequency_hz, "expected_hz": other_hz,
    });
    eprintln!("VOICE_EVIDENCE {report}");
    assert!(
        !stats.received_rtp.contains_key(&stats.producer_id),
        "{side}: never consumes its own producer"
    );
    assert!(rtp > 200, "{side}: RTP from the other client: {rtp}");
    assert!(
        level.frames > 200,
        "{side}: decoded frames {}",
        level.frames
    );
    assert!(
        level.rms > 1000.0,
        "{side}: audible level, rms {}",
        level.rms
    );
    assert!(
        (level.estimated_frequency_hz - other_hz).abs() < 25.0,
        "{side}: heard {} Hz, expected {other_hz}",
        level.estimated_frequency_hz
    );
    report
}

#[tokio::test(flavor = "multi_thread")]
async fn two_native_clients_hear_each_other_through_the_real_sfu() {
    let base = base();
    let api_a = Api::new(&base).unwrap();
    let api_b = Api::new(&base).unwrap();
    let alice = account(&api_a, "voice_a").await;
    let bob = account(&api_b, "voice_b").await;
    let server = api_a
        .create_server(&alice.token, "GPUI ses testi")
        .await
        .expect("server");
    let voice = api_a
        .create_channel_of_kind(&alice.token, &server.id, "sesli-oda", "voice")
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

    let a = party(&base, &alice.token, &voice.id, &server.id, 440.0).await; // alice first: no producers yet
    let b = party(&base, &bob.token, &voice.id, &server.id, 660.0).await; // bob consumes alice at join
    tokio::time::sleep(Duration::from_secs(8)).await;

    check("alice", &a, &b, 660.0);
    check("bob", &b, &a, 440.0);

    // Duplicate and self producer notifications never create a second consumer locally, and the
    // server refuses a second consumer of the same producer for the same peer.
    let (a_pid, b_pid) = (a.session.stats().producer_id, b.session.stats().producer_id);
    for (party, pid) in [(&a, &b_pid), (&a, &a_pid), (&b, &a_pid), (&b, &b_pid)] {
        party
            .session
            .handle_event(
                "sfu:new-producer",
                &json!({"producerId": pid, "kind": "audio", "channelId": voice.id}),
            )
            .await
            .expect("duplicate notification is a no-op");
        assert_eq!(
            party.session.stats().consumers,
            1,
            "one consumer per remote producer"
        );
    }
    let duplicate = a
        .realtime
        .request(
            "sfu:consume",
            json!({"channelId": voice.id, "producerId": b_pid,
                "rtpCapabilities": bridge_voice::rtp_capabilities()}),
            "sfu:consumed",
            T,
        )
        .await;
    assert!(
        matches!(&duplicate, Err(ApiError::Refused { event, payload })
            if event == "sfu:error" && payload["code"] == "ALREADY_EXISTS"),
        "{duplicate:?}"
    );
    eprintln!(
        "VOICE_EVIDENCE {}",
        json!({"duplicate_consume": "ALREADY_EXISTS", "local_consumers": [1, 1]})
    );

    let outsider = account(&api_b, "outsider").await;
    let foreign = api_b
        .create_server(&outsider.token, "Ayrı ses topluluğu")
        .await
        .unwrap();
    let foreign_voice = api_b
        .create_channel_of_kind(&outsider.token, &foreign.id, "ayri-oda", "voice")
        .await
        .unwrap();
    let unauthorized = party(
        &base,
        &outsider.token,
        &foreign_voice.id,
        &foreign.id,
        880.0,
    )
    .await;
    let request = unauthorized
        .realtime
        .request(
            "sfu:consume",
            json!({"channelId": foreign_voice.id, "producerId": a.session.stats().producer_id,
            "rtpCapabilities": bridge_voice::rtp_capabilities()}),
            "sfu:consumed",
            T,
        )
        .await;
    assert!(
        matches!(&request, Err(ApiError::Refused { event, payload })
        if event == "sfu:error" && payload["code"] == "NOT_FOUND"),
        "{request:?}"
    );
    assert!(unauthorized.session.stats().received_rtp.is_empty());
    unauthorized.shut_down().await;

    a.session.leave().await;
    assert!(
        a.session.media_closed().await,
        "alice released both transports"
    );
    tokio::time::sleep(Duration::from_millis(400)).await;
    let (sent, received) = (
        a.session.stats().sent_frames,
        a.session.stats().received_rtp,
    );
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(a.session.stats().sent_frames, sent, "closed sender stopped");
    assert_eq!(
        a.session.stats().received_rtp,
        received,
        "closed receiver stopped"
    );

    // Bob is told alice's producer closed and disables that consumer: no RTP from it any more.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while b.session.stats().consumers != 0 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "bob kept alice's closed consumer"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let from_alice = b.session.stats().received_rtp.get(&a_pid).copied();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        b.session.stats().received_rtp.get(&a_pid).copied(),
        from_alice,
        "no RTP after producer-closed"
    );
    a.shut_down().await;

    // Alice rejoins on a new socket: bob consumes her new producer on a new m-section of the same
    // receive transport (the closed one stays inactive) and both hear each other again.
    let a2 = party(&base, &alice.token, &voice.id, &server.id, 440.0).await;
    assert_ne!(
        a2.session.stats().producer_id,
        a_pid,
        "a rejoin produces anew"
    );
    tokio::time::sleep(Duration::from_secs(8)).await;
    check("alice-rejoined", &a2, &b, 660.0);
    check("bob-after-rejoin", &b, &a2, 440.0);
    assert_eq!(
        b.session.stats().consumers,
        1,
        "only the live producer is consumed"
    );
    a2.shut_down().await;
    b.shut_down().await;
    eprintln!(
        "VOICE_EVIDENCE {}",
        json!({"lifecycle": "leave-closed-rejoin-cleanup", "result": "ok"})
    );
}
