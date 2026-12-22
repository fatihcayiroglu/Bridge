//! media-join: native (no browser, no Electron) client for Bridge's mediasoup SFU (spike 3).
//!
//! Speaks Bridge's Socket.IO `sfu:*` protocol, maps mediasoup WebRtcTransports onto webrtc-rs
//! PeerConnections exactly the way mediasoup-client's browser handlers do (one PC per transport,
//! SDP synthesised from transport/consumer parameters, ICE-lite server, DTLS role negotiated via
//! `sfu:connect-transport`), sends a 440 Hz Opus tone as an audio producer and consumes it back.
//!
//!   media-join --url http://127.0.0.1:3901 --channel spike-room [--server-id ID] [--token JWT]
//!              [--seconds 8] [--out result.json] [--no-loopback]
//!
//! Against the real Bridge server pass --token (socket handshake auth.token) and a voice
//! channel id the user may join; `harness:stats` is harness-only and simply times out there.

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use anyhow::{Context as _, Result, anyhow, bail};
use bytes::Bytes;
use futures_util::FutureExt;
use rust_socketio::{
    Event, Payload, TransportType,
    asynchronous::{Client, ClientBuilder},
};
use serde_json::{Value, json};
use tokio::sync::oneshot;
use webrtc::{
    api::{
        APIBuilder,
        interceptor_registry::register_default_interceptors,
        media_engine::{MIME_TYPE_OPUS, MediaEngine},
        setting_engine::SettingEngine,
    },
    ice::network_type::NetworkType,
    interceptor::registry::Registry,
    media::Sample,
    peer_connection::{
        RTCPeerConnection, configuration::RTCConfiguration,
        peer_connection_state::RTCPeerConnectionState,
        sdp::session_description::RTCSessionDescription,
    },
    rtp_transceiver::{
        RTCRtpTransceiverInit,
        rtp_codec::{RTCRtpCodecCapability, RTCRtpCodecParameters, RTPCodecType},
        rtp_transceiver_direction::RTCRtpTransceiverDirection,
    },
    track::track_local::{TrackLocal, track_local_static_sample::TrackLocalStaticSample},
};

mod signaling;
use signaling::PendingRequests;

const OPUS_PT: u8 = 111;
const OPUS_FMTP: &str = "minptime=10;useinbandfec=1";
const TONE_HZ: f32 = 440.0;

// ── signalling ──────────────────────────────────────────────────────────────
struct Signal {
    client: Client,
    waiters: Arc<PendingRequests>,
    next_id: AtomicU64,
    events: Arc<Mutex<Vec<(f64, String, Value)>>>,
}

impl Signal {
    async fn connect(url: &str, token: Option<&str>, t0: Instant) -> Result<Self> {
        let waiters = Arc::new(PendingRequests::default());
        let events = Arc::new(Mutex::new(Vec::new()));
        let (w, ev) = (waiters.clone(), events.clone());
        let (open_tx, open_rx) = oneshot::channel::<()>();
        let open_tx = Arc::new(Mutex::new(Some(open_tx)));
        let mut b = ClientBuilder::new(url)
            .transport_type(TransportType::Websocket)
            .on(Event::Connect, move |_, _| {
                let tx = open_tx.lock().unwrap().take();
                async move {
                    if let Some(tx) = tx {
                        let _ = tx.send(());
                    }
                }
                .boxed()
            })
            .on_any(move |event, payload, _c| {
                let (w, ev) = (w.clone(), ev.clone());
                async move {
                    let name = match event {
                        Event::Custom(s) => s,
                        other => format!("{other:?}"),
                    };
                    #[allow(deprecated)]
                    let v = match payload {
                        Payload::Text(mut v) => v.pop().unwrap_or(Value::Null),
                        Payload::String(s) => serde_json::from_str(&s).unwrap_or(Value::String(s)),
                        Payload::Binary(_) => Value::Null,
                    };
                    if let Some(unmatched) = w.dispatch(&name, v) {
                        ev.lock()
                            .unwrap()
                            .push((t0.elapsed().as_secs_f64(), name, unmatched));
                    }
                }
                .boxed()
            });
        if let Some(t) = token {
            b = b.auth(json!({ "token": t }));
        }
        let client = b.connect().await.context("socket.io connect")?;
        tokio::time::timeout(Duration::from_secs(10), open_rx)
            .await
            .context("no socket.io namespace connect within 10s")?
            .ok();
        Ok(Self {
            client,
            waiters,
            next_id: AtomicU64::new(1),
            events,
        })
    }

    /// Emit `event` with a fresh requestId and wait for `response` carrying the same requestId.
    async fn request(
        &self,
        event: &str,
        mut payload: Value,
        response: &str,
        timeout: Duration,
    ) -> Result<Value> {
        let rid = format!("native-{}", self.next_id.fetch_add(1, Ordering::SeqCst));
        payload["requestId"] = json!(&rid);
        self.waiters
            .wait_for_reply(&rid, event, response, timeout, self.emit(event, payload))
            .await
    }

    async fn emit(&self, event: &str, payload: Value) -> Result<()> {
        self.client.emit(event, payload).await.context("emit")
    }
}

// ── SDP helpers ─────────────────────────────────────────────────────────────
fn sdp_attr<'a>(sdp: &'a str, prefix: &str) -> Option<&'a str> {
    sdp.lines().find_map(|l| l.trim_end().strip_prefix(prefix))
}

/// `actpass_role`: what we will be when our SDP says actpass (we are the offerer and the remote
/// answer says passive -> we are the DTLS client, as mediasoup-client's send handler assumes).
fn local_dtls_parameters(sdp: &str, actpass_role: &str) -> Result<Value> {
    let fp = sdp_attr(sdp, "a=fingerprint:").context("no fingerprint in local SDP")?;
    let (alg, value) = fp.split_once(' ').context("bad fingerprint")?;
    let role = match sdp_attr(sdp, "a=setup:") {
        Some("active") => "client",
        Some("passive") => "server",
        _ => actpass_role,
    };
    Ok(json!({ "role": role, "fingerprints": [{ "algorithm": alg, "value": value }] }))
}

fn ice_dtls_block(transport: &Value) -> Result<String> {
    let ice = &transport["iceParameters"];
    let mut s = format!(
        "a=ice-ufrag:{}\r\na=ice-pwd:{}\r\n",
        ice["usernameFragment"].as_str().context("ufrag")?,
        ice["password"].as_str().context("pwd")?
    );
    for c in transport["iceCandidates"]
        .as_array()
        .context("candidates")?
    {
        // Bridge's server announces UDP and TCP; webrtc-rs is given the UDP ones.
        if c["protocol"].as_str() != Some("udp") {
            continue;
        }
        let addr = c["address"]
            .as_str()
            .or(c["ip"].as_str())
            .context("candidate address")?;
        s += &format!(
            "a=candidate:{} 1 udp {} {} {} typ host\r\n",
            c["foundation"].as_str().unwrap_or("1"),
            c["priority"],
            addr,
            c["port"]
        );
    }
    s += "a=end-of-candidates\r\n";
    Ok(s)
}

fn server_fingerprint(transport: &Value) -> Result<String> {
    let fps = transport["dtlsParameters"]["fingerprints"]
        .as_array()
        .context("fingerprints")?;
    let fp = fps
        .iter()
        .find(|f| f["algorithm"] == "sha-256")
        .context("no sha-256 fingerprint")?;
    Ok(format!(
        "a=fingerprint:sha-256 {}\r\n",
        fp["value"].as_str().unwrap()
    ))
}

/// Remote answer for a *send* transport (mediasoup-client: RemoteSdp.getSdp() after send()).
fn send_answer_sdp(transport: &Value, mid: &str, pt: u8) -> Result<String> {
    Ok(format!(
        "v=0\r\no=mediasoup 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\na=ice-lite\r\na=group:BUNDLE {mid}\r\na=msid-semantic: WMS *\r\n{fp}\
m=audio 7 UDP/TLS/RTP/SAVPF {pt}\r\nc=IN IP4 127.0.0.1\r\na=rtcp:9 IN IP4 0.0.0.0\r\n{ice}a=setup:passive\r\na=mid:{mid}\r\n\
a=recvonly\r\na=rtcp-mux\r\na=rtpmap:{pt} opus/48000/2\r\na=fmtp:{pt} {OPUS_FMTP}\r\n",
        fp = server_fingerprint(transport)?,
        ice = ice_dtls_block(transport)?,
    ))
}

/// Remote offer for a *recv* transport carrying one consumer.
fn recv_offer_sdp(transport: &Value, consumed: &Value) -> Result<String> {
    let rtp = &consumed["rtpParameters"];
    let codec = &rtp["codecs"][0];
    let pt = codec["payloadType"].as_u64().context("payloadType")?;
    let mid = rtp["mid"].as_str().unwrap_or("0");
    let ssrc = rtp["encodings"][0]["ssrc"].as_u64().context("ssrc")?;
    let cname = rtp["rtcp"]["cname"].as_str().unwrap_or("bridge");
    let fmtp: Vec<String> = codec["parameters"]
        .as_object()
        .map(|o| {
            o.iter()
                .map(|(k, v)| format!("{k}={}", v.to_string().trim_matches('"')))
                .collect()
        })
        .unwrap_or_default();
    Ok(format!(
        "v=0\r\no=mediasoup 2 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\na=ice-lite\r\na=group:BUNDLE {mid}\r\na=msid-semantic: WMS *\r\n{fp}\
m=audio 7 UDP/TLS/RTP/SAVPF {pt}\r\nc=IN IP4 127.0.0.1\r\na=rtcp:9 IN IP4 0.0.0.0\r\n{ice}a=setup:actpass\r\na=mid:{mid}\r\n\
a=sendonly\r\na=rtcp-mux\r\na=rtpmap:{pt} opus/48000/2\r\na=fmtp:{pt} {fmtp}\r\n\
a=msid:bridge-{pid} {cid}\r\na=ssrc:{ssrc} cname:{cname}\r\na=ssrc:{ssrc} msid:bridge-{pid} {cid}\r\n",
        fp = server_fingerprint(transport)?,
        ice = ice_dtls_block(transport)?,
        fmtp = fmtp.join(";"),
        pid = consumed["producerId"].as_str().unwrap_or("p"),
        cid = consumed["consumerId"].as_str().unwrap_or("c"),
    ))
}

// ── webrtc-rs ───────────────────────────────────────────────────────────────
fn opus_capability() -> RTCRtpCodecCapability {
    RTCRtpCodecCapability {
        mime_type: MIME_TYPE_OPUS.to_owned(),
        clock_rate: 48000,
        channels: 2,
        sdp_fmtp_line: OPUS_FMTP.to_owned(),
        rtcp_feedback: vec![],
    }
}

async fn new_pc() -> Result<Arc<RTCPeerConnection>> {
    let mut m = MediaEngine::default();
    m.register_codec(
        RTCRtpCodecParameters {
            capability: opus_capability(),
            payload_type: OPUS_PT,
            ..Default::default()
        },
        RTPCodecType::Audio,
    )?;
    let registry = register_default_interceptors(Registry::new(), &mut m)?;
    let mut s = SettingEngine::default();
    s.set_include_loopback_candidate(true);
    s.set_network_types(vec![NetworkType::Udp4]);
    let api = APIBuilder::new()
        .with_media_engine(m)
        .with_interceptor_registry(registry)
        .with_setting_engine(s)
        .build();
    Ok(Arc::new(
        api.new_peer_connection(RTCConfiguration::default()).await?,
    ))
}

async fn wait_connected(pc: &Arc<RTCPeerConnection>, timeout: Duration) -> Result<()> {
    let (tx, rx) = tokio::sync::watch::channel(pc.connection_state());
    pc.on_peer_connection_state_change(Box::new(move |s| {
        let _ = tx.send(s);
        Box::pin(async {})
    }));
    let mut rx = rx;
    tokio::time::timeout(timeout, async {
        loop {
            match *rx.borrow() {
                RTCPeerConnectionState::Connected => return Ok(()),
                RTCPeerConnectionState::Failed => bail!("peer connection failed"),
                _ => {}
            }
            if rx.changed().await.is_err() {
                bail!("state channel closed");
            }
        }
    })
    .await
    .map_err(|_| {
        anyhow!(
            "not connected within {timeout:?} (state {:?})",
            pc.connection_state()
        )
    })?
}

fn tone_packets(seconds: u32) -> Result<Vec<Bytes>> {
    let mut enc = opus::Encoder::new(48000, opus::Channels::Mono, opus::Application::Voip)?;
    let mut out = vec![];
    let mut phase = 0f32;
    for _ in 0..seconds * 50 {
        let pcm: Vec<i16> = (0..960)
            .map(|_| {
                phase += TONE_HZ / 48000.0;
                ((phase * std::f32::consts::TAU).sin() * 8000.0) as i16
            })
            .collect();
        let mut buf = vec![0u8; 1500];
        let n = enc.encode(&pcm, &mut buf)?;
        buf.truncate(n);
        out.push(Bytes::from(buf));
    }
    Ok(out)
}

fn analyse(packets: &[Bytes]) -> Value {
    let Ok(mut dec) = opus::Decoder::new(48000, opus::Channels::Mono) else {
        return json!(null);
    };
    let mut pcm_all: Vec<i16> = vec![];
    let mut errors = 0;
    for p in packets {
        let mut pcm = vec![0i16; 5760];
        match dec.decode(p, &mut pcm, false) {
            Ok(n) => pcm_all.extend_from_slice(&pcm[..n]),
            Err(_) => errors += 1,
        }
    }
    // Skip the first 200 ms (decoder warm-up / DTX), then RMS + zero-crossing frequency.
    let s = &pcm_all[pcm_all.len().min(9600)..];
    let rms = if s.is_empty() {
        0.0
    } else {
        (s.iter().map(|&x| (x as f64).powi(2)).sum::<f64>() / s.len() as f64).sqrt()
    };
    let zc = s.windows(2).filter(|w| (w[0] < 0) != (w[1] < 0)).count();
    let secs = s.len() as f64 / 48000.0;
    json!({
        "decoded_samples": pcm_all.len(), "decode_errors": errors, "rms": rms,
        "estimated_frequency_hz": if secs > 0.0 { zc as f64 / 2.0 / secs } else { 0.0 },
    })
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let arg = |n: &str| {
        args.iter()
            .position(|a| a == n)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    let url = arg("--url").unwrap_or("http://127.0.0.1:3901".into());
    let channel = arg("--channel").unwrap_or("spike-room".into());
    let server_id = arg("--server-id");
    let token = arg("--token");
    let seconds: u32 = arg("--seconds").and_then(|s| s.parse().ok()).unwrap_or(8);
    let out = arg("--out");
    let loopback = !args.iter().any(|a| a == "--no-loopback");

    let t0 = Instant::now();
    let mut steps = serde_json::Map::new();
    let mut mark = |name: &str, steps: &mut serde_json::Map<String, Value>| {
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        eprintln!("[{ms:8.1} ms] {name}");
        steps.insert(name.into(), json!(ms));
    };
    let result = run(
        &url,
        &channel,
        server_id,
        token.as_deref(),
        seconds,
        loopback,
        t0,
        &mut mark,
        &mut steps,
    )
    .await;
    let (ok, detail) = match result {
        Ok(v) => (true, v),
        Err(e) => {
            eprintln!("FAILED: {e:#}");
            (false, json!({ "error": format!("{e:#}") }))
        }
    };
    let report =
        json!({ "ok": ok, "url": url, "channel": channel, "steps_ms": steps, "detail": detail });
    let text = serde_json::to_string_pretty(&report)?;
    println!("{text}");
    if let Some(p) = out {
        std::fs::write(p, &text)?;
    }
    std::process::exit(if ok { 0 } else { 1 });
}

#[allow(clippy::too_many_arguments)]
async fn run(
    url: &str,
    channel: &str,
    server_id: Option<String>,
    token: Option<&str>,
    seconds: u32,
    loopback: bool,
    t0: Instant,
    mark: &mut impl FnMut(&str, &mut serde_json::Map<String, Value>),
    steps: &mut serde_json::Map<String, Value>,
) -> Result<Value> {
    let to = Duration::from_secs(10);
    let sig = Signal::connect(url, token, t0).await?;
    mark("socket_connected", steps);

    let caps = sig
        .request(
            "sfu:get-rtp-capabilities",
            json!({ "channelId": channel }),
            "sfu:rtp-capabilities",
            to,
        )
        .await?;
    let router_opus = caps["rtpCapabilities"]["codecs"]
        .as_array()
        .and_then(|c| {
            c.iter().find(|c| {
                c["mimeType"]
                    .as_str()
                    .is_some_and(|m| m.eq_ignore_ascii_case("audio/opus"))
            })
        })
        .cloned()
        .context("router has no opus")?;
    mark("router_rtp_capabilities", steps);

    let my_caps = json!({
        "codecs": [{ "kind": "audio", "mimeType": "audio/opus", "preferredPayloadType": OPUS_PT, "clockRate": 48000,
                     "channels": 2, "parameters": { "minptime": 10, "useinbandfec": 1 }, "rtcpFeedback": [] }],
        "headerExtensions": []
    });
    let joined = sig
        .request(
            "sfu:join",
            json!({ "channelId": channel, "serverId": server_id, "rtpCapabilities": my_caps }),
            "sfu:joined",
            to,
        )
        .await?;
    mark("joined", steps);

    // ── send transport ──
    let st = sig
        .request(
            "sfu:create-transport",
            json!({ "channelId": channel, "direction": "send" }),
            "sfu:transport-created",
            to,
        )
        .await?;
    mark("send_transport_created", steps);
    let send_pc = new_pc().await?;
    let track = Arc::new(TrackLocalStaticSample::new(
        opus_capability(),
        "mic".into(),
        "bridge-native".into(),
    ));
    send_pc
        .add_transceiver_from_track(
            track.clone() as Arc<dyn TrackLocal + Send + Sync>,
            Some(RTCRtpTransceiverInit {
                direction: RTCRtpTransceiverDirection::Sendonly,
                send_encodings: vec![],
            }),
        )
        .await?;
    let offer = send_pc.create_offer(None).await?;
    let mut gather = send_pc.gathering_complete_promise().await;
    send_pc.set_local_description(offer).await?;
    let _ = gather.recv().await;
    let local = send_pc
        .local_description()
        .await
        .context("no local description")?
        .sdp;
    let mid = sdp_attr(&local, "a=mid:").unwrap_or("0").to_string();
    let ssrc: u32 = local
        .lines()
        .find_map(|l| {
            l.strip_prefix("a=ssrc:")
                .and_then(|r| r.split_whitespace().next())
                .and_then(|s| s.parse().ok())
        })
        .context("no ssrc in local offer")?;
    let cname = local
        .lines()
        .find_map(|l| {
            l.strip_prefix("a=ssrc:")
                .and_then(|r| r.split_once(" cname:"))
                .map(|(_, c)| c.trim().to_string())
        })
        .unwrap_or("bridge-native".into());
    sig.request(
        "sfu:connect-transport",
        json!({ "channelId": channel, "direction": "send", "dtlsParameters": local_dtls_parameters(&local, "client")? }),
        "sfu:transport-connected",
        to,
    )
    .await?;
    send_pc
        .set_remote_description(RTCSessionDescription::answer(send_answer_sdp(
            &st, &mid, OPUS_PT,
        )?)?)
        .await?;
    wait_connected(&send_pc, to).await?;
    mark("send_ice_dtls_connected", steps);

    let produced = sig
        .request(
            "sfu:produce",
            json!({ "channelId": channel, "kind": "audio", "appData": { "source": "native-spike" },
                "rtpParameters": {
                    "mid": mid,
                    "codecs": [{ "mimeType": "audio/opus", "payloadType": OPUS_PT, "clockRate": 48000, "channels": 2,
                                 "parameters": { "minptime": 10, "useinbandfec": 1 }, "rtcpFeedback": [] }],
                    "headerExtensions": [],
                    "encodings": [{ "ssrc": ssrc }],
                    "rtcp": { "cname": cname, "reducedSize": true }
                } }),
            "sfu:produced",
            to,
        )
        .await?;
    let producer_id = produced["producerId"]
        .as_str()
        .context("producerId")?
        .to_string();
    mark("produced", steps);

    // Opus tone at real-time pace.
    let packets = tokio::task::spawn_blocking(move || tone_packets(seconds + 2)).await??;
    let sent = Arc::new(AtomicU64::new(0));
    let sender = {
        let (track, sent) = (track.clone(), sent.clone());
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(20));
            for p in packets {
                tick.tick().await;
                if track
                    .write_sample(&Sample {
                        data: p,
                        duration: Duration::from_millis(20),
                        ..Default::default()
                    })
                    .await
                    .is_ok()
                {
                    sent.fetch_add(1, Ordering::SeqCst);
                }
            }
        })
    };

    // ── recv transport: consume our own producer back through the SFU ──
    let mut recv_report = json!(null);
    let received: Arc<Mutex<Vec<Bytes>>> = Arc::new(Mutex::new(vec![]));
    let first_rtp_ms = Arc::new(Mutex::new(None::<f64>));
    let mut recv_pc_keep = None;
    if loopback {
        let rt = sig
            .request(
                "sfu:create-transport",
                json!({ "channelId": channel, "direction": "recv" }),
                "sfu:transport-created",
                to,
            )
            .await?;
        let consumed = sig
            .request(
                "sfu:consume",
                json!({ "channelId": channel, "producerId": producer_id, "rtpCapabilities": my_caps }),
                "sfu:consumed",
                to,
            )
            .await?;
        mark("consumed", steps);
        let recv_pc = new_pc().await?;
        {
            let (received, first) = (received.clone(), first_rtp_ms.clone());
            recv_pc.on_track(Box::new(move |remote, _, _| {
                let (received, first) = (received.clone(), first.clone());
                Box::pin(async move {
                    while let Ok((pkt, _)) = remote.read_rtp().await {
                        first
                            .lock()
                            .unwrap()
                            .get_or_insert(t0.elapsed().as_secs_f64() * 1000.0);
                        received.lock().unwrap().push(pkt.payload.clone());
                    }
                })
            }));
        }
        recv_pc
            .set_remote_description(RTCSessionDescription::offer(recv_offer_sdp(
                &rt, &consumed,
            )?)?)
            .await?;
        let answer = recv_pc.create_answer(None).await?;
        let mut gather = recv_pc.gathering_complete_promise().await;
        recv_pc.set_local_description(answer).await?;
        let _ = gather.recv().await;
        let local = recv_pc
            .local_description()
            .await
            .context("no local answer")?
            .sdp;
        sig.request(
            "sfu:connect-transport",
            json!({ "channelId": channel, "direction": "recv", "dtlsParameters": local_dtls_parameters(&local, "client")? }),
            "sfu:transport-connected",
            to,
        )
        .await?;
        wait_connected(&recv_pc, to).await?;
        mark("recv_ice_dtls_connected", steps);
        sig.emit(
            "sfu:resume-consumer",
            json!({ "producerId": producer_id, "requestId": "native-resume" }),
        )
        .await?;
        recv_report = json!({ "consumer": consumed["consumerId"], "consumer_rtp_parameters": consumed["rtpParameters"] });
        recv_pc_keep = Some(recv_pc);
    }

    tokio::time::sleep(Duration::from_secs(seconds as u64)).await;
    let harness_stats = sig
        .request(
            "harness:stats",
            json!({}),
            "harness:stats",
            Duration::from_secs(3),
        )
        .await
        .unwrap_or_else(|e| json!({ "unavailable": e.to_string() }));
    sender.abort();
    mark("done", steps);

    let rx = received.lock().unwrap().clone();
    let analysis = analyse(&rx);
    let _ = sig.emit("sfu:leave", json!({ "channelId": channel })).await;
    let _ = sig.client.disconnect().await;
    send_pc.close().await.ok();
    if let Some(pc) = recv_pc_keep {
        pc.close().await.ok();
    }
    let events = sig.events.lock().unwrap().clone();
    Ok(json!({
        "router_opus": router_opus,
        "joined": { "existingPeers": joined["existingPeers"], "iceServers": joined["iceServers"] },
        "producer_id": producer_id,
        "send": { "mid": mid, "ssrc": ssrc, "rtp_packets_written": sent.load(Ordering::SeqCst) },
        "recv": recv_report,
        "loopback": { "rtp_packets_received": rx.len(), "first_rtp_ms": *first_rtp_ms.lock().unwrap(), "opus": analysis },
        "server_side_stats": harness_stats,
        "unsolicited_events": events.iter().map(|(t, n, v)| json!({ "t": t, "event": n, "payload": v })).collect::<Vec<_>>(),
    }))
}
