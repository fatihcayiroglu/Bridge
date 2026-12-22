//! Controller Pass over a REAL Bridge server and mediasoup: two native clients log in, join a voice
//! channel, exchange keys, and the host receives the controller's encrypted input through the SFU.
//! Then revocation, expiry and leaving must stop delivery at the media server itself.
//! BRIDGE_DEV_URL must identify the isolated real server, started with CONTROLLER_PASS_ENABLED=true.

use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use bridge_controller_pass::{
    GameInput, GameTarget, Host, HostEnvironment, Status,
    e2e::{HostInput, Received, SessionBinding, ViewerInput},
};
use bridge_net::{Api, Realtime, RealtimeEvent, Session, random_id};
use bridge_voice::{
    MeterSink, SilenceSource, VoiceSession,
    control::{ControlReceiver, ControlSender},
};
use serde_json::{Value, json};
use tokio::sync::mpsc;

const T: Duration = Duration::from_secs(15);

struct LiveHost {
    clock: Instant,
    released: u32,
}

impl Host for LiveHost {
    fn now_ms(&self) -> f64 {
        self.clock.elapsed().as_secs_f64() * 1000.0
    }
    fn new_grant_id(&mut self) -> String {
        random_id("grant")
    }
    fn release_all_input(&mut self) -> Result<(), String> {
        self.released += 1;
        Ok(())
    }
}

struct Party {
    user_id: String,
    rt: Arc<Realtime>,
    voice: Arc<VoiceSession>,
    control: mpsc::UnboundedReceiver<(String, Value)>,
}

impl Party {
    async fn new(base: &str, account: &Session, channel: &str, server: &str) -> Self {
        let (rt, mut events) = Realtime::connect(base, &account.token, T)
            .await
            .expect("socket");
        let rt = Arc::new(rt);
        let voice = VoiceSession::join(
            rt.clone(),
            channel,
            Some(server),
            Box::new(SilenceSource),
            Arc::new(MeterSink::default()),
        )
        .await
        .expect("voice join");
        let (tx, control) = mpsc::unbounded_channel();
        let session = voice.clone();
        tokio::spawn(async move {
            while let Some(ev) = events.recv().await {
                if let RealtimeEvent::Other { event, payload } = ev {
                    if event.starts_with("controlpass:") {
                        let _ = tx.send((event, payload));
                    } else {
                        let _ = session.handle_event(&event, &payload).await;
                    }
                }
            }
        });
        Self {
            user_id: account.user.id.clone(),
            rt,
            voice,
            control,
        }
    }

    /// The next Controller Pass event, which must be this one.
    async fn expect(&mut self, name: &str) -> Value {
        let (event, payload) = tokio::time::timeout(T, self.control.recv())
            .await
            .unwrap_or_else(|_| panic!("no {name}"))
            .expect("socket open");
        assert_eq!(event, name, "{payload}");
        payload
    }

    async fn emit(&self, event: &str, payload: Value) {
        self.rt.emit(event, payload).await.expect("emit");
    }
}

fn text(v: &Value, key: &str) -> String {
    v[key]
        .as_str()
        .unwrap_or_else(|| panic!("{key}: {v}"))
        .to_owned()
}

struct Control {
    grant_id: String,
    host: HostInput<LiveHost>,
    viewer: ViewerInput,
    sender: ControlSender,
    receiver: ControlReceiver,
    started: Instant,
    env: HostEnvironment,
}

fn key(pressed: bool) -> GameInput {
    GameInput::Key {
        code: "KeyW".into(),
        pressed,
    }
}

impl Control {
    /// Request, approval, key exchange, code confirmation and both transports.
    async fn start(alice: &mut Party, bob: &mut Party, channel: &str, ttl_ms: u64) -> Self {
        let target = GameTarget {
            process_id: 1,
            process_started: "test".into(),
            executable_path: "/test/game".into(),
        };
        let live = LiveHost {
            clock: Instant::now(),
            released: 0,
        };
        let mut host = HostInput::new(channel, &alice.user_id, live).unwrap();
        let mut viewer = ViewerInput::new();
        bob.emit(
            "controlpass:request",
            json!({ "channelId": channel, "hostUserId": alice.user_id, "requestId": random_id("cr"),
                "keyCommitment": viewer.commitment() }),
        )
        .await;
        let r = alice.expect("controlpass:requested").await;
        assert_eq!(r["viewerUserId"], bob.user_id.as_str());
        let request_id = text(&r, "requestId");
        host.requested(
            &request_id,
            &text(&r, "viewerUserId"),
            &text(&r, "viewerSocketId"),
            &text(&r, "hostSocketId"),
            &text(&r, "keyCommitment"),
        )
        .unwrap();
        let (grant, host_key) = host
            .approve(&alice.user_id, &request_id, &target, ttl_ms as f64)
            .unwrap();
        alice
            .emit(
                "controlpass:grant",
                json!({ "channelId": channel, "requestId": request_id, "viewerSocketId": r["viewerSocketId"],
                    "grantId": grant.id, "ttlMs": ttl_ms, "hostKey": host_key }),
            )
            .await;
        alice.expect("controlpass:recorded").await;
        let g = bob.expect("controlpass:granted").await;
        let started = Instant::now();
        let reveal = viewer
            .granted(
                &SessionBinding {
                    channel_id: channel.to_owned(),
                    host_user_id: text(&g, "hostUserId"),
                    host_socket_id: text(&g, "hostSocketId"),
                    viewer_user_id: bob.user_id.clone(),
                    viewer_socket_id: text(&g, "viewerSocketId"),
                    request_id: text(&g, "requestId"),
                    grant_id: text(&g, "grantId"),
                    expires_at_ms: g["expiresAt"].as_u64().unwrap(),
                },
                &text(&g, "hostKey"),
                ttl_ms,
                0,
            )
            .unwrap();
        bob.emit(
            "controlpass:key",
            json!({ "channelId": channel, "grantId": grant.id, "viewerKey": reveal.viewer_key, "clockMs": 0 }),
        )
        .await;
        let k = alice.expect("controlpass:key").await;
        let code = host
            .viewer_key(
                &grant.id,
                &text(&k, "viewerKey"),
                k["clockMs"].as_u64().unwrap(),
                k["expiresAt"].as_u64().unwrap(),
            )
            .unwrap();
        assert_eq!(code, reveal.code, "both users see the same code");
        host.confirm_code(&alice.user_id).unwrap();
        viewer.confirm_code().unwrap();
        let (receiver, sender) = tokio::join!(
            ControlReceiver::open(alice.rt.clone(), channel, &grant.id),
            ControlSender::open(bob.rt.clone(), channel, &grant.id),
        );
        let mut receiver = receiver.expect("host transport");
        let sender = sender.expect("controller transport");
        let consume = alice.expect("controlpass:input-consume").await;
        receiver.attach(&consume).await.expect("attach");
        Self {
            grant_id: grant.id,
            host,
            viewer,
            sender,
            receiver,
            started,
            env: HostEnvironment {
                stream_live: true,
                foreground_target: Some(target),
            },
        }
    }

    async fn send(&mut self, input: &GameInput) -> bridge_voice::Result<()> {
        let clock = self.started.elapsed().as_millis() as u64;
        self.sender.send(&mut self.viewer, input, clock).await
    }

    async fn frame_within(&mut self, limit: Duration) -> Option<Vec<u8>> {
        tokio::time::timeout(limit, self.receiver.frame())
            .await
            .ok()
            .flatten()
    }

    /// Sends one event and returns what the host decided.
    async fn round(&mut self, input: &GameInput) -> Received {
        self.send(input).await.expect("send");
        let frame = self.frame_within(T).await.expect("frame delivered");
        assert!(
            !frame.windows(4).any(|w| w == b"KeyW"),
            "plaintext on the wire"
        );
        self.host.receive(&frame, Some(&self.env)).unwrap()
    }

    /// The controller keeps sending (a modified client would); nothing may arrive any more.
    async fn assert_cut_off(&mut self, why: &str) {
        for _ in 0..20 {
            let _ = self.send(&key(true)).await;
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(
            self.frame_within(Duration::from_millis(500))
                .await
                .is_none(),
            "{why}: a frame still crossed the media server"
        );
    }

    async fn close(self) {
        self.sender.close().await;
        self.receiver.close().await;
    }
}

async fn account(api: &Api, tag: &str) -> Session {
    let user = format!("gpui_{tag}_{}", &random_id("x")[2..12]);
    api.register(&user, &format!("Gv-{}!", &random_id("p")[2..18]), tag)
        .await
        .expect("register")
}

#[tokio::test(flavor = "multi_thread")]
async fn encrypted_input_crosses_the_real_sfu_and_stops_with_the_grant() {
    let base = std::env::var("BRIDGE_DEV_URL").expect("BRIDGE_DEV_URL must identify a live server");
    let api = Api::new(&base).unwrap();
    let (a, b) = (account(&api, "ctl_a").await, account(&api, "ctl_b").await);
    let server = api.create_server(&a.token, "Control test").await.unwrap();
    let channel = api
        .create_channel_of_kind(&a.token, &server.id, "voice", "voice")
        .await
        .unwrap()
        .id;
    let code = api.create_invite(&a.token, &server.id).await.unwrap();
    api.use_invite(&b.token, &code).await.unwrap();
    let mut alice = Party::new(&base, &a, &channel, &server.id).await;
    let mut bob = Party::new(&base, &b, &channel, &server.id).await;

    // Delivery, in order, through mediasoup.
    let mut c = Control::start(&mut alice, &mut bob, &channel, 60_000).await;
    let mut round_ms = Vec::new();
    for i in 0..100 {
        let at = Instant::now();
        let input = key(i % 2 == 0);
        assert_eq!(c.round(&input).await, Received::Input(input), "event {i}");
        round_ms.push(at.elapsed().as_secs_f64() * 1000.0);
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    round_ms.sort_by(f64::total_cmp);
    eprintln!(
        "CONTROL_EVIDENCE delivered=100 seal_to_accept_ms p50={:.2} p95={:.2} max={:.2}",
        round_ms[50], round_ms[95], round_ms[99]
    );

    // The controller has no way to receive, and the host none to send: a second open is refused.
    assert!(
        ControlReceiver::open(bob.rt.clone(), &channel, &c.grant_id)
            .await
            .is_err()
    );
    // A paused host refuses authentic input that still arrives.
    c.host.pause(&alice.user_id).unwrap();
    assert!(matches!(c.round(&key(true)).await, Received::Refused(_)));
    c.host.resume(&alice.user_id).unwrap();

    // Revocation: the host's gate shuts at once, then the media server cuts the path.
    let in_flight = {
        c.send(&key(true)).await.unwrap();
        c.frame_within(T).await.unwrap()
    };
    c.host.revoke(&alice.user_id).unwrap();
    assert_eq!(
        c.host.session().host().released,
        2,
        "pause and revoke released input"
    );
    assert!(matches!(
        c.host.receive(&in_flight, Some(&c.env)).unwrap(),
        Received::Refused(_)
    ));
    alice
        .emit(
            "controlpass:end",
            json!({ "channelId": channel, "grantId": c.grant_id }),
        )
        .await;
    assert_eq!(bob.expect("controlpass:ended").await["reason"], "revoked");
    alice.expect("controlpass:ended").await;
    c.assert_cut_off("revoked").await;
    let refused = ControlSender::open(bob.rt.clone(), &channel, &c.grant_id).await;
    assert!(refused.is_err(), "no new transport for an ended grant");
    c.close().await;

    // Expiry: nobody says anything, and the media server still closes the path.
    let mut c = Control::start(&mut alice, &mut bob, &channel, 5_000).await;
    let input = key(true);
    assert_eq!(c.round(&input).await, Received::Input(input));
    let left = Duration::from_millis(5_300).saturating_sub(c.started.elapsed());
    tokio::time::sleep(left).await;
    // The honest client refuses to seal after the end; pretend its clock stopped.
    c.started = Instant::now();
    c.assert_cut_off("expired").await;
    c.host.sweep().unwrap();
    assert_eq!(c.host.status(), Status::Idle);
    c.close().await;

    // The host leaves the call.
    let mut c = Control::start(&mut alice, &mut bob, &channel, 60_000).await;
    let input = key(true);
    assert_eq!(c.round(&input).await, Received::Input(input));
    alice.voice.leave().await;
    assert_eq!(bob.expect("controlpass:ended").await["reason"], "left");
    c.assert_cut_off("host left").await;
    c.close().await;
    bob.voice.leave().await;
    eprintln!("CONTROL_EVIDENCE revoked, expired and left: no frame crossed the media server");
}
