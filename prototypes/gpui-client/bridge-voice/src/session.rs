use std::{
    collections::{HashMap, HashSet},
    future::{Future, pending},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    time::{Duration, Instant},
};

use bridge_net::{ApiError, Realtime};
use bytes::Bytes;
use serde_json::{Value, json};
use tokio::time::Instant as JoinInstant;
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
        RTCPFeedback, RTCRtpTransceiverInit,
        rtp_codec::{
            RTCRtpCodecCapability, RTCRtpCodecParameters, RTCRtpHeaderExtensionCapability,
            RTPCodecType,
        },
        rtp_transceiver_direction::RTCRtpTransceiverDirection,
    },
    track::{
        track_local::{TrackLocal, track_local_static_sample::TrackLocalStaticSample},
        track_remote::TrackRemote,
    },
};

#[cfg(video_rtp)]
use crate::sdp::SendSection;
#[cfg(vp8_codec)]
use crate::video::rtc::spawn_video_sender;
#[cfg(video_rtp)]
use crate::video::rtc::{Left, receive_video, spawn_rtcp_reader};
#[cfg(feature = "outside-codec")]
use crate::video::{outside, rtc::spawn_written_sender};
use crate::{
    Result, VoiceError,
    audio::{AudioSink, AudioSource, FRAME},
    sdp::{self, ConsumerDesc, H264_FMTP, H264_PT, OPUS_FMTP, OPUS_PT, VP8_PT},
    video::{Codec, VideoKind, VideoSink, VideoSource},
};

/// Producer id → kind for consumers of video producers (filled before consuming).
pub(crate) type VideoKinds = Arc<Mutex<HashMap<String, VideoKind>>>;

const T: Duration = Duration::from_secs(15);
const JOIN_LIMIT: Duration = Duration::from_secs(45);
const GENERATION_CHECK_INTERVAL: Duration = Duration::from_millis(25);
const SIGNAL_CLEANUP_LIMIT: Duration = Duration::from_secs(2);
const LOCAL_CLEANUP_LIMIT: Duration = Duration::from_secs(6);
const AUDIO_QUEUE_FRAMES: usize = 4;

/// Somebody else in the room, as they or the server say.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct About {
    /// `#rrggbb`, behind their initials.
    pub color: Option<String>,
    pub muted: bool,
    pub deafened: bool,
}

/// How much of a picture is needed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Want {
    Nothing,
    Small,
    All,
}

/// What was measured of one sound or picture since it began. Rates are the difference of two of these.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Flow {
    /// Without the headers.
    pub bytes: u64,
    /// How unevenly the packets come (RFC 3550, 6.4.1). Only of what is received.
    pub jitter: Duration,
    /// Pictures decoded or encoded, how long that took in all, and how many were left out because
    /// this computer was not ready for them.
    pub frames: u64,
    pub work: Duration,
    pub skipped: u64,
    pub size: (u32, u32),
    /// What a picture is written in; `None`: sound, or nothing yet.
    pub codec: Option<crate::video::Codec>,
}

/// Media-level counters (no audio content).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct VoiceStats {
    pub producer_id: String,
    pub sent_frames: u64,
    /// producerId → RTP packets received for that producer's consumer.
    pub received_rtp: HashMap<String, u64>,
    /// producerId → packets of it that never came.
    pub lost_rtp: HashMap<String, u64>,
    pub consumers: usize,
    pub send_state: String,
    pub recv_state: String,
    /// Our video producers: server producer key (`video` / `screen`) → producer id.
    pub video_producers: HashMap<String, String>,
    /// Per producer key: encoded frames written to the track, keyframes among them, frames the
    /// encoder thread dropped because the writer was behind.
    pub video_frames_sent: HashMap<String, u64>,
    pub video_keyframes_sent: HashMap<String, u64>,
    pub video_frames_dropped: HashMap<String, u64>,
    /// Per remote producer id: decoded pictures, keyframes, last decoded size, decode errors, PLIs.
    pub video_frames_decoded: HashMap<String, u64>,
    pub video_keyframes_received: HashMap<String, u64>,
    pub video_last_size: HashMap<String, (u32, u32)>,
    pub video_decode_errors: HashMap<String, u64>,
    pub video_plis_sent: HashMap<String, u64>,
    /// Producer keys whose capture source ended (e.g. the user stopped the share in the OS).
    pub video_sources_ended: Vec<String>,
    pub video_errors: Vec<String>,
    /// What the server lets a camera and a screen take, in kilobits a second, where it says so.
    pub limits: Option<(u32, u32)>,
    /// In what pictures would be sent now, and in what those are that are sent.
    pub would_send: Codec,
    pub sends_in: HashMap<VideoKind, Codec>,
    /// The other people in the room: user id → display name.
    pub people: HashMap<String, String>,
    /// What is known of them besides the name.
    pub about: HashMap<String, About>,
    /// Everything the others send, sound and pictures: producer id → user id.
    pub owners: HashMap<String, String>,
    /// Who sends a screen or a camera, known from what they send: producer id → its kind.
    pub pictures: HashMap<String, VideoKind>,
    /// Producer id, also of what this client sends → what was measured of it.
    pub flows: HashMap<String, Flow>,
    /// In how many sizes a picture is sent, where it is more than one: producer id → layers.
    pub layers: HashMap<String, u64>,
    /// When something could last be heard in the sound of a producer.
    pub heard: HashMap<String, Instant>,
    /// Remote screens this client can show: producer id → user id.
    pub remote_screens: HashMap<String, String>,
}

/// The send PeerConnection's negotiated sections (audio first, video transceivers appended).
struct SendSide {
    #[cfg(video_rtp)]
    transport: Value,
    #[cfg(video_rtp)]
    sections: Vec<SendSection>,
    /// One transceiver for each kind and codec, created on first use and reused after stop/start.
    video: HashMap<(VideoKind, Codec), VideoTx>,
    /// What this computer turned out not to write in H.264, until it is shared anew.
    refused: HashSet<VideoKind>,
}

struct VideoTx {
    #[cfg(video_rtp)]
    sender: Arc<webrtc::rtp_transceiver::rtp_sender::RTCRtpSender>,
    #[cfg(video_rtp)]
    track: Arc<TrackLocalStaticSample>,
    #[cfg(video_rtp)]
    mid: String,
    #[cfg(video_rtp)]
    local: sdp::LocalSection,
    running: Option<VideoTransmission>,
}

struct VideoTransmission {
    stop: Arc<AtomicBool>,
    rtcp: tokio::task::JoinHandle<()>,
    #[cfg(video_rtp)]
    left: Arc<Left>,
    /// The system of the phone writes them, not this crate.
    #[cfg(video_rtp)]
    written: bool,
}

/// What is sent: pictures that this crate writes, or that the system of a phone wrote.
#[cfg(video_rtp)]
enum Feed {
    #[cfg(vp8_codec)]
    Raw(Box<dyn VideoSource>),
    #[cfg(feature = "outside-codec")]
    Written(Box<dyn outside::WrittenSource>),
}

impl Drop for VideoTransmission {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        self.rtcp.abort();
    }
}

#[derive(Default)]
struct VideoRecv {
    sink: Option<Arc<dyn VideoSink>>,
    /// Video producers seen before a sink was attached (existing peers at join, or announced).
    pending: Vec<(String, VideoKind)>,
}

struct Recv {
    transport: Value,
    pc: Option<Arc<RTCPeerConnection>>,
    consumers: Vec<ConsumerDesc>,
    connected: bool,
    version: u32,
}

pub struct VoiceSession {
    rt: Arc<Realtime>,
    signaling_generation: u32,
    channel_id: String,
    caps: Value,
    send_pc: Arc<RTCPeerConnection>,
    send: tokio::sync::Mutex<SendSide>,
    recv: tokio::sync::Mutex<Recv>,
    ssrc_to_producer: Arc<Mutex<HashMap<u32, String>>>,
    video_kinds: VideoKinds,
    video_recv: Arc<Mutex<VideoRecv>>,
    sink: Arc<dyn AudioSink>,
    stats: Arc<Mutex<VoiceStats>>,
    /// Bits a second; the encoder's own choice while it is 0.
    audio_bitrate: Arc<AtomicU32>,
    stop: Arc<AtomicBool>,
    /// What everybody in the room can show.
    common: Mutex<Vec<Codec>>,
    /// What is just being sent in another codec, unless somebody stops it meanwhile.
    changing: Mutex<HashSet<VideoKind>>,
}

/// The side of a session that sends: the microphone, and later pictures.
struct Sending {
    pc: Arc<RTCPeerConnection>,
    track: Option<Arc<TrackLocalStaticSample>>,
    producer_id: String,
    #[cfg(video_rtp)]
    transport: Value,
    #[cfg(video_rtp)]
    sections: Vec<SendSection>,
}

struct JoiningVoice {
    /// Nothing is published.
    listen: bool,
    attempted_membership: bool,
    last_settling: Option<ApiError>,
    send_pc: Option<Arc<RTCPeerConnection>>,
    session: Option<Arc<VoiceSession>>,
}

pub(crate) fn opus_capability() -> RTCRtpCodecCapability {
    RTCRtpCodecCapability {
        mime_type: MIME_TYPE_OPUS.to_owned(),
        clock_rate: 48000,
        channels: 2,
        sdp_fmtp_line: OPUS_FMTP.to_owned(),
        rtcp_feedback: vec![],
    }
}

pub(crate) fn video_capability(codec: Codec) -> RTCRtpCodecCapability {
    RTCRtpCodecCapability {
        mime_type: codec.mime().to_owned(),
        clock_rate: 90000,
        channels: 0,
        sdp_fmtp_line: match codec {
            Codec::Vp8 => String::new(),
            Codec::H264 => H264_FMTP.to_owned(),
        },
        rtcp_feedback: sdp::VIDEO_RTCP_FB
            .iter()
            .map(|(typ, parameter)| RTCPFeedback {
                typ: typ.to_string(),
                parameter: parameter.to_string(),
            })
            .collect(),
    }
}

fn payload_type(codec: Codec) -> u8 {
    match codec {
        Codec::Vp8 => VP8_PT,
        Codec::H264 => H264_PT,
    }
}

/// What the server is told of H.264: the kind its router has (config.ts), or it does not match.
fn codec_parameters(codec: Codec) -> Value {
    match codec {
        Codec::Vp8 => json!({}),
        Codec::H264 => json!({ "packetization-mode": 1, "profile-level-id": "42e01f",
            "level-asymmetry-allowed": 1 }),
    }
}

fn video_rtcp_feedback() -> Value {
    Value::Array(
        sdp::VIDEO_RTCP_FB
            .iter()
            .map(|(typ, parameter)| json!({ "type": typ, "parameter": parameter }))
            .collect(),
    )
}

/// What this client can receive (sent with sfu:join / sfu:consume): Opus, VP8, which the web client
/// sends by default, and H.264 where a chip reads it. The SFU never transcodes.
pub fn rtp_capabilities() -> Value {
    let mut codecs = vec![
        json!({ "kind": "audio", "mimeType": "audio/opus", "preferredPayloadType": OPUS_PT, "clockRate": 48000,
            "channels": 2, "parameters": { "minptime": 10, "useinbandfec": 1 }, "rtcpFeedback": [] }),
    ];
    // VP8 is said also where it is not built: a room without it could not be told what is missing.
    let read = Codec::ALL.into_iter();
    codecs.extend(
        read.filter(|codec| *codec == Codec::Vp8 || codec.read())
            .map(|codec| {
                json!({ "kind": "video", "mimeType": codec.mime(), "clockRate": 90000,
                    "preferredPayloadType": payload_type(codec),
                    "parameters": codec_parameters(codec), "rtcpFeedback": video_rtcp_feedback() })
            }),
    );
    json!({ "codecs": codecs, "headerExtensions": [] })
}

/// The list the server gives of what everybody in the room can show. An older one gives none.
fn common_codecs(list: &Value) -> Vec<Codec> {
    let all = list.as_array().into_iter().flatten();
    all.filter_map(|mime| Codec::from_mime(mime.as_str()?))
        .collect()
}

pub(crate) async fn new_pc() -> Result<Arc<RTCPeerConnection>> {
    let mut m = MediaEngine::default();
    m.register_codec(
        RTCRtpCodecParameters {
            capability: opus_capability(),
            payload_type: OPUS_PT,
            ..Default::default()
        },
        RTPCodecType::Audio,
    )?;
    for codec in Codec::ALL {
        m.register_codec(
            RTCRtpCodecParameters {
                capability: video_capability(codec),
                payload_type: payload_type(codec),
                ..Default::default()
            },
            RTPCodecType::Video,
        )?;
    }
    // The server's encoding normalisation drops the SSRC of a single-encoding video producer
    // (encodings.ts), so mediasoup routes our video by the sdes:mid header extension, as it
    // does for the browser's screen share.
    m.register_header_extension(
        RTCRtpHeaderExtensionCapability {
            uri: sdp::MID_EXT_URI.to_owned(),
        },
        RTPCodecType::Video,
        None,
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

pub(crate) async fn wait_connected(pc: &Arc<RTCPeerConnection>) -> Result<()> {
    let (tx, mut rx) = tokio::sync::watch::channel(pc.connection_state());
    pc.on_peer_connection_state_change(Box::new(move |s| {
        let _ = tx.send(s);
        Box::pin(async {})
    }));
    if pc.connection_state() == RTCPeerConnectionState::Connected {
        return Ok(());
    }
    tokio::time::timeout(T, async {
        loop {
            match *rx.borrow() {
                RTCPeerConnectionState::Connected => return Ok(()),
                RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed => {
                    return Err(VoiceError::WebRtc(
                        "peer connection ended during setup".into(),
                    ));
                }
                _ => {}
            }
            if rx.changed().await.is_err() {
                return Err(VoiceError::WebRtc("state channel closed".into()));
            }
        }
    })
    .await
    .map_err(|_| VoiceError::Timeout(format!("ICE/DTLS (state {:?})", pc.connection_state())))?
}

pub(crate) async fn local_sdp(
    pc: &Arc<RTCPeerConnection>,
    desc: RTCSessionDescription,
) -> Result<String> {
    let mut gather = pc.gathering_complete_promise().await;
    pc.set_local_description(desc).await?;
    let _ = tokio::time::timeout(T, gather.recv())
        .await
        .map_err(|_| VoiceError::Timeout("local ICE candidates".into()))?;
    Ok(pc
        .local_description()
        .await
        .ok_or_else(|| VoiceError::Protocol("no local description".into()))?
        .sdp)
}

impl VoiceSession {
    /// Join on a socket with no other active voice session. The caller must await
    /// the result before reusing the socket for a different room.
    pub async fn join(
        rt: Arc<Realtime>,
        channel_id: &str,
        server_id: Option<&str>,
        source: Box<dyn AudioSource>,
        sink: Arc<dyn AudioSink>,
    ) -> Result<Arc<Self>> {
        let generation = rt.generation();
        Self::join_for_generation(rt, generation, channel_id, server_id, source, sink).await
    }

    pub async fn join_for_generation(
        rt: Arc<Realtime>,
        generation: u32,
        channel_id: &str,
        server_id: Option<&str>,
        source: Box<dyn AudioSource>,
        sink: Arc<dyn AudioSink>,
    ) -> Result<Arc<Self>> {
        Self::join_for_generation_until(
            rt,
            generation,
            channel_id,
            server_id,
            Some(source),
            sink,
            pending(),
        )
        .await
    }

    /// Without a source this person only listens (an audience the server lets nothing publish).
    ///
    /// Cancel setup cooperatively, so any attempted membership can be rolled back before this
    /// socket is used again. The caller must await the result and cleanup.
    pub async fn join_for_generation_until(
        rt: Arc<Realtime>,
        generation: u32,
        channel_id: &str,
        server_id: Option<&str>,
        source: Option<Box<dyn AudioSource>>,
        sink: Arc<dyn AudioSink>,
        cancelled: impl Future<Output = ()> + Send,
    ) -> Result<Arc<Self>> {
        check_generation(&rt, generation)?;
        let deadline = JoinInstant::now() + JOIN_LIMIT;
        let mut joining = JoiningVoice {
            listen: source.is_none(),
            attempted_membership: false,
            last_settling: None,
            send_pc: None,
            session: None,
        };
        let result = guarded_setup(
            deadline,
            || rt.generation() == generation,
            cancelled,
            Self::connect_room(
                &rt,
                generation,
                channel_id,
                server_id,
                sink,
                &mut joining,
                deadline,
            ),
        )
        .await
        .unwrap_or_else(|| Err(join_deadline_error(joining.last_settling.take())));
        match result {
            Ok((session, track)) if rt.generation() == generation => {
                let bitrate = session.audio_bitrate.clone();
                let (stats, stop) = (session.stats.clone(), session.stop.clone());
                if let Some((source, track)) = source.zip(track) {
                    spawn_sender(source, track, bitrate, stats, stop);
                }
                Ok(session)
            }
            result => {
                if joining.attempted_membership {
                    leave_signaling(&rt, generation, channel_id).await;
                }
                if let Some(session) = joining.session {
                    session.close_local().await;
                } else if let Some(pc) = joining.send_pc {
                    let _ = tokio::time::timeout(LOCAL_CLEANUP_LIMIT, pc.close()).await;
                }
                match result {
                    Err(error) => Err(error),
                    Ok(_) => Err(stale_setup()),
                }
            }
        }
    }

    async fn connect_room(
        rt: &Arc<Realtime>,
        generation: u32,
        channel_id: &str,
        server_id: Option<&str>,
        sink: Arc<dyn AudioSink>,
        pending: &mut JoiningVoice,
        deadline: JoinInstant,
    ) -> Result<(Arc<Self>, Option<Arc<TrackLocalStaticSample>>)> {
        let request = |event: &'static str, payload, response: &'static str, budget| async move {
            if rt.generation() != generation {
                return Err(ApiError::Socket(
                    "signaling changed during voice setup".into(),
                ));
            }
            rt.request(event, payload, response, budget).await
        };
        let said = request_room(deadline, &mut pending.last_settling, |budget| {
            request(
                "sfu:get-rtp-capabilities",
                json!({ "channelId": channel_id }),
                "sfu:rtp-capabilities",
                budget,
            )
        })
        .await?;
        check_generation(rt, generation)?;
        let caps = rtp_capabilities();
        // Membership may have committed even if the join response never arrives.
        pending.attempted_membership = true;
        let joined = request_room(deadline, &mut pending.last_settling, |budget| {
            request(
                "sfu:join",
                json!({ "channelId": channel_id, "serverId": server_id, "rtpCapabilities": caps }),
                "sfu:joined",
                budget,
            )
        })
        .await?;
        check_generation(rt, generation)?;

        let listen = pending.listen;
        let sending = if listen {
            // Nothing is sent, so the server is not asked for a way to send.
            Sending {
                pc: new_pc().await?,
                track: None,
                producer_id: String::new(),
                #[cfg(video_rtp)]
                transport: Value::Null,
                #[cfg(video_rtp)]
                sections: vec![],
            }
        } else {
            Self::publish_audio(rt, generation, channel_id, pending).await?
        };

        let common = common_codecs(&joined["videoCodecs"]);
        let stats = Arc::new(Mutex::new(VoiceStats {
            would_send: Codec::best(&common),
            limits: limits(&said["limits"]),
            producer_id: sending.producer_id,
            send_state: if listen { "none" } else { "connected" }.into(),
            ..Default::default()
        }));
        let stop = Arc::new(AtomicBool::new(false));
        let rt_ = rt
            .request(
                "sfu:create-transport",
                json!({ "channelId": channel_id, "direction": "recv" }),
                "sfu:transport-created",
                T,
            )
            .await?;
        let session = Arc::new(Self {
            rt: rt.clone(),
            signaling_generation: generation,
            channel_id: channel_id.to_string(),
            caps,
            send_pc: sending.pc,
            send: tokio::sync::Mutex::new(SendSide {
                #[cfg(video_rtp)]
                transport: sending.transport,
                #[cfg(video_rtp)]
                sections: sending.sections,
                video: HashMap::new(),
                refused: HashSet::new(),
            }),
            recv: tokio::sync::Mutex::new(Recv {
                transport: rt_,
                pc: None,
                consumers: vec![],
                connected: false,
                version: 1,
            }),
            ssrc_to_producer: Arc::new(Mutex::new(HashMap::new())),
            video_kinds: Arc::new(Mutex::new(HashMap::new())),
            video_recv: Arc::new(Mutex::new(VideoRecv::default())),
            sink,
            stats,
            audio_bitrate: Arc::default(),
            stop,
            common: Mutex::new(common),
            changing: Mutex::default(),
        });
        pending.session = Some(session.clone());
        for peer in joined["existingPeers"]
            .as_array()
            .cloned()
            .unwrap_or_default()
        {
            session.note_person(&peer);
            for p in peer["producers"].as_array().cloned().unwrap_or_default() {
                let Some(pid) = p["producerId"].as_str() else {
                    continue;
                };
                session.note_screen(pid, &p["kind"], &peer["userId"]);
                match p["kind"].as_str() {
                    Some("audio" | "screen-audio") => session.consume(pid).await?,
                    // Video is consumed once the app attaches a sink (attach_video).
                    Some(key) => {
                        if let Some(kind) = VideoKind::from_producer_key(key) {
                            session
                                .video_recv
                                .lock()
                                .unwrap()
                                .pending
                                .push((pid.to_string(), kind));
                        }
                    }
                    None => {}
                }
            }
        }
        Ok((session, sending.track))
    }

    async fn publish_audio(
        rt: &Arc<Realtime>,
        generation: u32,
        channel_id: &str,
        pending: &mut JoiningVoice,
    ) -> Result<Sending> {
        let st = rt
            .request(
                "sfu:create-transport",
                json!({ "channelId": channel_id, "direction": "send" }),
                "sfu:transport-created",
                T,
            )
            .await?;
        let send_pc = new_pc().await?;
        pending.send_pc = Some(send_pc.clone());
        let track = Arc::new(TrackLocalStaticSample::new(
            opus_capability(),
            "mic".into(),
            "bridge-gpui".into(),
        ));
        let sending_sound = send_pc
            .add_transceiver_from_track(
                track.clone() as Arc<dyn TrackLocal + Send + Sync>,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Sendonly,
                    send_encodings: vec![],
                }),
            )
            .await?;
        // The reports of the server about it are heard only while somebody reads them. It ends with
        // the connection.
        let sender = sending_sound.sender().await;
        tokio::spawn(async move { while sender.read_rtcp().await.is_ok() {} });
        let offer = send_pc.create_offer(None).await?;
        let local = local_sdp(&send_pc, offer).await?;
        let mid = sdp::sdp_attr(&local, "a=mid:").unwrap_or("0").to_string();
        let ssrc: u32 = local
            .lines()
            .find_map(|l| {
                l.strip_prefix("a=ssrc:")
                    .and_then(|r| r.split_whitespace().next())
                    .and_then(|s| s.parse().ok())
            })
            .ok_or_else(|| VoiceError::Protocol("no ssrc in local offer".into()))?;
        let cname = local
            .lines()
            .find_map(|l| {
                l.strip_prefix("a=ssrc:")
                    .and_then(|r| r.split_once(" cname:"))
                    .map(|(_, c)| c.trim().to_string())
            })
            .unwrap_or_else(|| "bridge-gpui".into());
        rt.request(
            "sfu:connect-transport",
            json!({ "channelId": channel_id, "direction": "send", "dtlsParameters": sdp::local_dtls_parameters(&local)? }),
            "sfu:transport-connected",
            T,
        )
        .await?;
        send_pc
            .set_remote_description(RTCSessionDescription::answer(sdp::send_answer(&st, &mid)?)?)
            .await?;
        wait_connected(&send_pc).await?;
        check_generation(rt, generation)?;
        let produced = rt
            .request(
                "sfu:produce",
                json!({ "channelId": channel_id, "kind": "audio", "appData": {},
                    "rtpParameters": { "mid": mid,
                        "codecs": [{ "mimeType": "audio/opus", "payloadType": OPUS_PT, "clockRate": 48000, "channels": 2,
                                     "parameters": { "minptime": 10, "useinbandfec": 1 }, "rtcpFeedback": [] }],
                        "headerExtensions": [], "encodings": [{ "ssrc": ssrc }], "rtcp": { "cname": cname, "reducedSize": true } } }),
                "sfu:produced",
                T,
            )
            .await?;
        let producer_id = produced["producerId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| VoiceError::Protocol("missing producer ID".into()))?
            .to_owned();
        Ok(Sending {
            pc: send_pc,
            track: Some(track),
            producer_id,
            #[cfg(video_rtp)]
            transport: st,
            #[cfg(video_rtp)]
            sections: vec![SendSection::audio(&mid)],
        })
    }

    fn note_person(&self, peer: &Value) {
        if let Some(id) = peer["userId"].as_str() {
            let name = peer["displayName"].as_str().unwrap_or_default();
            let mut stats = self.stats.lock().unwrap();
            stats.people.insert(id.to_owned(), name.to_owned());
            let about = stats.about.entry(id.to_owned()).or_default();
            about.color = peer["avatarColor"].as_str().map(str::to_owned);
            about.hear(peer);
        }
    }

    /// Tells the others whether this person can be heard and hears them.
    pub async fn tell_state(&self, muted: bool, deafened: bool) -> Result<()> {
        if self.stop.load(Ordering::Acquire) || self.rt.generation() != self.signaling_generation {
            return Ok(());
        }
        let sends = |kind: VideoKind| {
            let stats = self.stats.lock().unwrap();
            stats.video_producers.contains_key(kind.producer_key())
        };
        let state = json!({
            "channelId": self.channel_id,
            "muted": muted,
            "deafened": deafened,
            "screensharing": sends(VideoKind::Screen),
            "video": sends(VideoKind::Camera),
        });
        let told = self.rt.emit("voice:state-update", state).await;
        told.map_err(|error| VoiceError::Protocol(error.to_string()))
    }

    /// The server reports the end of a producer only to those who consume it, so a client that cannot
    /// show the screen would never learn of it.
    fn note_screen(&self, producer_id: &str, kind: &Value, user_id: &Value) {
        if let Some(user) = user_id.as_str() {
            let mut stats = self.stats.lock().unwrap();
            stats.owners.insert(producer_id.to_owned(), user.to_owned());
            let kinds = [VideoKind::Screen, VideoKind::Camera];
            let sent = kinds.into_iter().find(|k| kind == k.producer_key());
            if let Some(sent) = sent {
                stats.pictures.insert(producer_id.to_owned(), sent);
            }
        }
        if crate::video::VIDEO_CODEC_BUILT
            && let (Some("screen"), Some(user)) = (kind.as_str(), user_id.as_str())
        {
            let mut stats = self.stats.lock().unwrap();
            let screens = &mut stats.remote_screens;
            screens.insert(producer_id.to_owned(), user.to_owned());
        }
    }

    /// Feed socket events the backend receives (`sfu:new-producer`, `sfu:producer-closed`,
    /// `sfu:peer-joined`, `sfu:peer-left`).
    pub async fn handle_event(&self, event: &str, payload: &Value) -> Result<()> {
        if self.stop.load(Ordering::Acquire) || self.rt.generation() != self.signaling_generation {
            return Ok(());
        }
        if payload["channelId"]
            .as_str()
            .is_some_and(|id| id != self.channel_id)
        {
            return Ok(());
        }
        if event == "voice:peer-state"
            && let Some(user) = payload["userId"].as_str()
            && let Some(about) = self.stats.lock().unwrap().about.get_mut(user)
        {
            about.hear(payload);
        }
        if event == "sfu:video-codecs" {
            let common = common_codecs(&payload["codecs"]);
            self.stats.lock().unwrap().would_send = Codec::best(&common);
            *self.common.lock().unwrap() = common;
        }
        if event == "sfu:peer-joined" {
            self.note_person(payload);
        }
        if event == "sfu:peer-left"
            && let Some(user) = payload["userId"].as_str()
        {
            let mut stats = self.stats.lock().unwrap();
            stats.people.remove(user);
            stats.about.remove(user);
            stats.remote_screens.retain(|_, u| u != user);
            stats.owners.retain(|_, u| u != user);
            let VoiceStats {
                owners,
                heard,
                pictures,
                layers,
                ..
            } = &mut *stats;
            heard.retain(|producer, _| owners.contains_key(producer));
            pictures.retain(|producer, _| owners.contains_key(producer));
            layers.retain(|producer, _| owners.contains_key(producer));
            let VoiceStats {
                owners,
                flows,
                producer_id,
                video_producers,
                ..
            } = &mut *stats;
            let own = |producer: &String| {
                producer_id == producer || video_producers.values().any(|p| p == producer)
            };
            flows.retain(|producer, _| owners.contains_key(producer) || own(producer));
        }
        if event == "sfu:new-producer"
            && let Some(pid) = payload["producerId"].as_str()
        {
            let own = {
                let s = self.stats.lock().unwrap();
                pid == s.producer_id || s.video_producers.values().any(|p| p == pid)
            };
            if own {
                return Ok(());
            }
            self.note_screen(pid, &payload["kind"], &payload["userId"]);
            match payload["kind"].as_str() {
                Some("audio" | "screen-audio") => return self.consume(pid).await,
                Some(key) => {
                    if let Some(kind) = VideoKind::from_producer_key(key) {
                        let attached = {
                            let mut v = self.video_recv.lock().unwrap();
                            if v.sink.is_none() {
                                v.pending.push((pid.to_string(), kind));
                            }
                            v.sink.is_some()
                        };
                        if attached {
                            return self.consume_video(pid, kind).await;
                        }
                    }
                }
                None => {}
            }
        }
        if event == "sfu:producer-closed"
            && let Some(pid) = payload["producerId"].as_str()
        {
            {
                let mut stats = self.stats.lock().unwrap();
                stats.remote_screens.remove(pid);
                stats.owners.remove(pid);
                stats.heard.remove(pid);
                stats.layers.remove(pid);
                stats.pictures.remove(pid);
                stats.flows.remove(pid);
            }
            let sink = {
                let mut v = self.video_recv.lock().unwrap();
                v.pending.retain(|(p, _)| p != pid);
                v.sink.clone()
            };
            if self.video_kinds.lock().unwrap().remove(pid).is_some()
                && let Some(sink) = sink
            {
                sink.on_video_ended(pid);
            }
            return self.producer_closed(pid).await;
        }
        Ok(())
    }

    /// The server closed our consumer of `producer_id` (its producer left). Disable the m-section
    /// so the receiver, its RTP reader and its decoder thread stop.
    async fn producer_closed(&self, producer_id: &str) -> Result<()> {
        let mut recv = self.recv.lock().await;
        if self.stop.load(Ordering::Acquire) {
            return Ok(());
        }
        let Some(c) = recv
            .consumers
            .iter_mut()
            .find(|c| c.producer_id == producer_id && !c.closed)
        else {
            return Ok(());
        };
        c.closed = true;
        let ssrc = c.ssrc as u32;
        self.ssrc_to_producer.lock().unwrap().remove(&ssrc);
        recv.version += 1;
        if let Some(pc) = recv.pc.clone() {
            let offer = sdp::recv_offer(&recv.transport, &recv.consumers, recv.version)?;
            pc.set_remote_description(RTCSessionDescription::offer(offer)?)
                .await?;
            let answer = pc.create_answer(None).await?;
            pc.set_local_description(answer).await?;
        }
        self.stats.lock().unwrap().consumers = active(&recv.consumers);
        Ok(())
    }

    async fn consume(&self, producer_id: &str) -> Result<()> {
        let mut recv = self.recv.lock().await;
        if self.stop.load(Ordering::Acquire)
            || recv.consumers.iter().any(|c| c.producer_id == producer_id)
        {
            return Ok(());
        }
        let consumed = self
            .rt
            .request(
                "sfu:consume",
                json!({ "channelId": self.channel_id, "producerId": producer_id, "rtpCapabilities": self.caps }),
                "sfu:consumed",
                T,
            )
            .await?;
        if self.stop.load(Ordering::Acquire) {
            return Ok(());
        }
        let desc = ConsumerDesc::from_consumed(&consumed, recv.consumers.len())?;
        if consumed["simulcast"] == true
            && let Some(layers) = consumed["spatialLayers"].as_u64()
        {
            let mut stats = self.stats.lock().unwrap();
            stats.layers.insert(producer_id.to_owned(), layers);
        }
        self.ssrc_to_producer
            .lock()
            .unwrap()
            .insert(desc.ssrc as u32, desc.producer_id.clone());
        recv.consumers.push(desc);
        recv.version += 1;
        let pc = match &recv.pc {
            Some(pc) => pc.clone(),
            None => {
                let pc = new_pc().await?;
                self.install_track_handler(&pc);
                recv.pc = Some(pc.clone());
                pc
            }
        };
        let offer = sdp::recv_offer(&recv.transport, &recv.consumers, recv.version)?;
        pc.set_remote_description(RTCSessionDescription::offer(offer)?)
            .await?;
        let answer = pc.create_answer(None).await?;
        let local = local_sdp(&pc, answer).await?;
        if !recv.connected {
            self.rt
                .request(
                    "sfu:connect-transport",
                    json!({ "channelId": self.channel_id, "direction": "recv", "dtlsParameters": sdp::local_dtls_parameters(&local)? }),
                    "sfu:transport-connected",
                    T,
                )
                .await?;
            wait_connected(&pc).await?;
            recv.connected = true;
            self.stats.lock().unwrap().recv_state = "connected".into();
        }
        // Like the server, resume-consumer has no acknowledgement.
        self.rt
            .emit(
                "sfu:resume-consumer",
                json!({ "producerId": producer_id, "requestId": bridge_net::random_id("resume") }),
            )
            .await?;
        self.stats.lock().unwrap().consumers = active(&recv.consumers);
        Ok(())
    }

    /// Whether the pictures of a producer are wanted at all, and if so, whether small ones do. What
    /// is not wanted is not sent; sound cannot be sent away like that. An older server knows nothing
    /// of it and goes on sending.
    pub async fn want_video(&self, producer_id: &str, want: Want) -> Result<()> {
        if self.stop.load(Ordering::Acquire) || self.rt.generation() != self.signaling_generation {
            return Ok(());
        }
        let said = json!({ "producerId": producer_id });
        if want == Want::Nothing {
            self.rt.emit("sfu:pause-consumer", said).await?;
            return Ok(());
        }
        self.rt.emit("sfu:resume-consumer", said).await?;
        let layers = self.stats.lock().unwrap().layers.get(producer_id).copied();
        // Only what is sent in several sizes can be had smaller.
        if let Some(layers) = layers.filter(|n| *n > 1) {
            let spatial = if want == Want::Small { 0 } else { layers - 1 };
            let layer =
                json!({ "producerId": producer_id, "spatialLayer": spatial, "temporalLayer": 2 });
            self.rt.emit("sfu:set-preferred-layer", layer).await?;
        }
        Ok(())
    }

    /// Start receiving remote video into `sink`: consumes every camera/screen producer already in
    /// the room and every one announced later.
    pub async fn attach_video(&self, sink: Arc<dyn VideoSink>) -> Result<()> {
        let pending = {
            let mut v = self.video_recv.lock().unwrap();
            v.sink = Some(sink);
            std::mem::take(&mut v.pending)
        };
        for (pid, kind) in pending {
            self.consume_video(&pid, kind).await?;
        }
        Ok(())
    }

    async fn consume_video(&self, producer_id: &str, kind: VideoKind) -> Result<()> {
        self.video_kinds
            .lock()
            .unwrap()
            .insert(producer_id.to_string(), kind);
        self.consume(producer_id).await
    }

    /// Publish a camera or screen share from `source` on the send transport. Returns the server's
    /// producer id. The first start of each kind and codec adds a transceiver (renegotiated locally:
    /// mediasoup's side is a synthesised answer, DTLS/ICE stay up); later starts reuse it.
    pub async fn start_video(
        &self,
        kind: VideoKind,
        source: Box<dyn VideoSource>,
    ) -> Result<String> {
        self.start_video_until(kind, source, || false)
            .await?
            .ok_or_else(|| VoiceError::Protocol("video publication cancelled".into()))
    }

    /// Finish any in-flight signaling before returning from a cancelled publication.
    pub async fn start_video_until(
        &self,
        kind: VideoKind,
        source: Box<dyn VideoSource>,
        cancelled: impl Fn() -> bool + Send,
    ) -> Result<Option<String>> {
        if cancelled() {
            return Ok(None);
        }
        #[cfg(not(vp8_codec))]
        {
            let _ = (kind, source);
            Err(VoiceError::Video(
                "VP8 codec is not built on this platform yet".into(),
            ))
        }
        #[cfg(vp8_codec)]
        self.publish_video(kind, Feed::Raw(source), cancelled).await
    }

    /// Publish a camera or screen share whose pictures the system of a phone writes, in the codec the source is
    /// told to begin with: one that everybody in the room can show and the system writes. Returns the server's
    /// producer id; `None` when cancelled.
    #[cfg(feature = "outside-codec")]
    pub async fn start_written_video_until(
        &self,
        kind: VideoKind,
        source: Box<dyn outside::WrittenSource>,
        cancelled: impl Fn() -> bool + Send,
    ) -> Result<Option<String>> {
        if cancelled() {
            return Ok(None);
        }
        self.publish_video(kind, Feed::Written(source), cancelled)
            .await
    }

    #[cfg(video_rtp)]
    async fn publish_video(
        &self,
        kind: VideoKind,
        feed: Feed,
        cancelled: impl Fn() -> bool + Send,
    ) -> Result<Option<String>> {
        if self.stop.load(Ordering::Acquire) {
            return Err(VoiceError::Protocol("voice session closed".into()));
        }
        if self.stats.lock().unwrap().producer_id.is_empty() {
            return Err(VoiceError::Protocol("a listener publishes nothing".into()));
        }
        let mut send = self.send.lock().await;
        if cancelled() {
            return Ok(None);
        }
        let refused = send.refused.contains(&kind);
        let codec = match &feed {
            #[cfg(vp8_codec)]
            Feed::Raw(source) => match refused {
                true => Codec::Vp8,
                false => Codec::best(&self.common.lock().unwrap()).for_size(source.size()),
            },
            #[cfg(feature = "outside-codec")]
            Feed::Written(_) => {
                // What the system turned out not to write is its chip's H.264.
                let not = if refused { vec![Codec::H264] } else { vec![] };
                outside::best(&self.common.lock().unwrap(), &not).ok_or_else(|| {
                    VoiceError::Video(
                        "nobody in the room could show what this device writes".into(),
                    )
                })?
            }
        };
        let written = match &feed {
            #[cfg(vp8_codec)]
            Feed::Raw(_) => false,
            #[cfg(feature = "outside-codec")]
            Feed::Written(_) => true,
        };
        let mut all = send.video.iter();
        if all.any(|((k, _), v)| *k == kind && v.running.is_some()) {
            return Err(VoiceError::Protocol(format!(
                "{} already published",
                kind.producer_key()
            )));
        }
        let key = (kind, codec);
        if !send.video.contains_key(&key) {
            let track = Arc::new(TrackLocalStaticSample::new(
                video_capability(codec),
                kind.producer_key().into(),
                "bridge-gpui".into(),
            ));
            let transceiver = self
                .send_pc
                .add_transceiver_from_track(
                    track.clone() as Arc<dyn TrackLocal + Send + Sync>,
                    Some(RTCRtpTransceiverInit {
                        direction: RTCRtpTransceiverDirection::Sendonly,
                        send_encodings: vec![],
                    }),
                )
                .await?;
            let offer = self.send_pc.create_offer(None).await?;
            self.send_pc.set_local_description(offer).await?;
            let local = self
                .send_pc
                .local_description()
                .await
                .ok_or_else(|| VoiceError::Protocol("no local description".into()))?
                .sdp;
            let mid = sdp::last_mid(&local)
                .ok_or_else(|| VoiceError::Protocol("no mid for video".into()))?;
            let info = sdp::local_section(&local, &mid)?;
            send.sections.push(SendSection {
                mid: mid.clone(),
                video: Some((payload_type(codec), info.mid_ext)),
            });
            let answer = sdp::send_answer_sections(&send.transport, &send.sections)?;
            self.send_pc
                .set_remote_description(RTCSessionDescription::answer(answer)?)
                .await?;
            send.video.insert(
                key,
                VideoTx {
                    sender: transceiver.sender().await,
                    track,
                    mid,
                    local: info,
                    running: None,
                },
            );
        }
        let tx = send.video.get_mut(&key).expect("transceiver");
        let Some(mid_ext) = tx.local.mid_ext else {
            return Err(VoiceError::Protocol(
                "video section negotiated without sdes:mid".into(),
            ));
        };
        let mut app_data = json!({});
        if kind == VideoKind::Screen {
            app_data["screen"] = json!(true);
        }
        if cancelled() {
            return Ok(None);
        }
        let produced = self
            .rt
            .request(
                "sfu:produce",
                json!({ "channelId": self.channel_id, "kind": "video", "appData": app_data,
                    "rtpParameters": { "mid": tx.mid,
                        "codecs": [{ "mimeType": codec.mime(), "payloadType": payload_type(codec), "clockRate": 90000,
                                     "parameters": codec_parameters(codec), "rtcpFeedback": video_rtcp_feedback() }],
                        "headerExtensions": [{ "uri": sdp::MID_EXT_URI, "id": mid_ext, "encrypt": false, "parameters": {} }],
                        // One stream. A scalability mode keeps the server from replacing this
                        // encoding with its 3-layer rid simulcast defaults (encodings.ts), which a
                        // single unlabelled stream could never match.
                        "encodings": [{ "ssrc": tx.local.ssrc, "scalabilityMode": "L1T1" }],
                        "rtcp": { "cname": tx.local.cname, "reducedSize": true } } }),
                "sfu:produced",
                T,
            )
            .await;
        if cancelled() {
            self.close_video_producer(kind).await?;
            return Ok(None);
        }
        let produced = produced?;
        let producer_id = produced["producerId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| VoiceError::Protocol("missing video producer ID".into()))?
            .to_owned();
        let stop = Arc::new(AtomicBool::new(false));
        {
            let mut stats = self.stats.lock().unwrap();
            stats
                .video_sources_ended
                .retain(|key| key != kind.producer_key());
            stats
                .video_producers
                .insert(kind.producer_key().into(), producer_id.clone());
            stats.sends_in.insert(kind, codec);
        }
        // Either the session or this producer stopping ends the sender.
        let session_stop = self.stop.clone();
        {
            let stop = stop.clone();
            tokio::spawn(async move {
                while !stop.load(Ordering::Relaxed) && !session_stop.load(Ordering::Relaxed) {
                    tokio::time::sleep(GENERATION_CHECK_INTERVAL).await;
                }
                stop.store(true, Ordering::Release);
            });
        }
        let force_keyframe = Arc::new(AtomicBool::new(true));
        let rtcp = spawn_rtcp_reader(tx.sender.clone(), force_keyframe.clone(), stop.clone());
        let left = Arc::new(Left::default());
        tx.running = Some(VideoTransmission {
            stop: stop.clone(),
            rtcp,
            left: left.clone(),
            written,
        });
        // It ends with `stop`.
        match feed {
            #[cfg(vp8_codec)]
            Feed::Raw(source) => drop(spawn_video_sender(
                key,
                producer_id.clone(),
                (source, left),
                tx.track.clone(),
                force_keyframe,
                self.stats.clone(),
                stop,
            )),
            #[cfg(feature = "outside-codec")]
            Feed::Written(source) => drop(spawn_written_sender(
                key,
                producer_id.clone(),
                (source, left),
                tx.track.clone(),
                force_keyframe,
                self.stats.clone(),
                stop,
            )),
        }
        Ok(Some(producer_id))
    }

    /// Stop publishing `kind`: the encoder stops and the server closes the producer (receivers get
    /// `sfu:producer-closed`). The transceiver stays for a later restart.
    pub async fn stop_video(&self, kind: VideoKind) -> Result<()> {
        // Said before anything is waited for: what is just changing its codec must not come back.
        let changing = self.changing.lock().unwrap().remove(&kind);
        let mut send = self.send.lock().await;
        send.refused.remove(&kind);
        let of = |codec| (kind, codec);
        let mut running = None;
        for key in Codec::ALL.map(of) {
            let one = send.video.get_mut(&key).and_then(|v| v.running.take());
            running = running.or(one);
        }
        if running.is_none() && !changing {
            return Ok(());
        }
        drop(running);
        self.stats
            .lock()
            .unwrap()
            .video_producers
            .remove(kind.producer_key());
        self.close_video_producer(kind).await
    }

    /// Sends on in another codec what somebody in the room cannot show, or what this computer does
    /// not write after all. To be asked now and then. What everybody can show goes on as it is, also
    /// when a better one becomes possible: a change is seen as a short stop.
    #[cfg(video_rtp)]
    pub async fn settle_codecs(&self) -> Result<()> {
        for kind in [VideoKind::Screen, VideoKind::Camera] {
            let left = {
                let mut send = self.send.lock().await;
                let common = self.common.lock().unwrap().clone();
                let running = Codec::ALL.into_iter().find(|codec| {
                    send.video
                        .get(&(kind, *codec))
                        .is_some_and(|tx| tx.running.is_some())
                });
                let Some(codec) = running else {
                    continue;
                };
                let tx = send.video.get_mut(&(kind, codec)).expect("running");
                let running = tx.running.as_ref().expect("running");
                let refused = running.left.refused.load(Ordering::Acquire);
                // This crate writes VP8 for everybody; its chip's H.264 only while all show it. What the system of a
                // phone writes goes on in a codec everybody shows, or none is known.
                let shown = match running.written {
                    false => codec != Codec::H264 || common.contains(&Codec::H264),
                    true => common.is_empty() || common.contains(&codec),
                };
                if !refused && shown {
                    continue;
                }
                self.changing.lock().unwrap().insert(kind);
                let left = running.left.clone();
                // This stops it.
                tx.running = None;
                if refused {
                    send.refused.insert(kind);
                }
                left
            };
            // It may be waiting for a picture of a screen on which nothing moves.
            let until = tokio::time::Instant::now() + T;
            let feed = loop {
                #[cfg(vp8_codec)]
                if let Some(source) = left.source.lock().unwrap().take() {
                    break Some(Feed::Raw(source));
                }
                #[cfg(feature = "outside-codec")]
                if let Some(source) = left.written.lock().unwrap().take() {
                    break Some(Feed::Written(source));
                }
                if tokio::time::Instant::now() > until {
                    break None;
                }
                tokio::time::sleep(GENERATION_CHECK_INTERVAL).await;
            };
            let stopped = || !self.changing.lock().unwrap().contains(&kind);
            if stopped() {
                continue;
            }
            self.close_video_producer(kind).await?;
            let sent = match feed {
                Some(feed) => self.publish_video(kind, feed, stopped).await,
                None => Err(VoiceError::Video("the pictures ended".into())),
            };
            self.changing.lock().unwrap().remove(&kind);
            if let Err(error) = sent {
                let mut stats = self.stats.lock().unwrap();
                stats.video_errors.push(error.to_string());
                // Nothing goes on that nobody receives; and it is told.
                stats.video_sources_ended.push(kind.producer_key().into());
            }
        }
        Ok(())
    }

    #[cfg(not(video_rtp))]
    pub async fn settle_codecs(&self) -> Result<()> {
        Ok(())
    }

    async fn close_video_producer(&self, kind: VideoKind) -> Result<()> {
        if self.rt.generation() != self.signaling_generation {
            return Ok(());
        }
        // Like the web client, close-producer has no acknowledgement.
        self.rt
            .emit("sfu:close-producer", json!({ "kind": kind.producer_key() }))
            .await?;
        Ok(())
    }

    fn install_track_handler(&self, pc: &Arc<RTCPeerConnection>) {
        let (map, stats, sink, stop) = (
            self.ssrc_to_producer.clone(),
            self.stats.clone(),
            self.sink.clone(),
            self.stop.clone(),
        );
        let (kinds, video_recv) = (self.video_kinds.clone(), self.video_recv.clone());
        let weak_pc = Arc::downgrade(pc);
        pc.on_track(Box::new(move |track, _, _| {
            let (map, stats, sink, stop) = (map.clone(), stats.clone(), sink.clone(), stop.clone());
            let (kinds, video_recv, weak_pc) = (kinds.clone(), video_recv.clone(), weak_pc.clone());
            // webrtc-rs holds the callback mutex until the returned future finishes.
            // Read each track in its own task so the microphone cannot block video or other peers.
            tokio::spawn(async move {
                let producer = map
                    .lock()
                    .unwrap()
                    .get(&track.ssrc())
                    .cloned()
                    .unwrap_or_else(|| format!("ssrc-{}", track.ssrc()));
                if track.kind() == RTPCodecType::Video {
                    let kind = kinds.lock().unwrap().get(&producer).copied();
                    let video_sink = video_recv.lock().unwrap().sink.clone();
                    #[cfg(video_rtp)]
                    if let (Some(kind), Some(video_sink)) = (kind, video_sink) {
                        receive_video(track, producer, kind, weak_pc, video_sink, stats, stop)
                            .await;
                    }
                    #[cfg(not(video_rtp))]
                    let _ = (kind, video_sink, weak_pc);
                    return;
                }
                receive_audio(track, producer, sink, stats, stop).await;
            });
            Box::pin(async {})
        }));
    }

    /// How many bits a second the channel gives each speaker.
    pub fn set_audio_bitrate(&self, bits: u32) {
        self.audio_bitrate.store(bits, Ordering::Relaxed);
    }

    /// Whose each producer is: producer id → user id. Cheaper than [`VoiceSession::stats`], for
    /// what asks often.
    pub fn owners(&self) -> HashMap<String, String> {
        self.stats.lock().unwrap().owners.clone()
    }

    pub fn stats(&self) -> VoiceStats {
        self.stats.lock().unwrap().clone()
    }

    /// How long a packet takes to the server and back, as its reports say; `None` before the first of
    /// them, and for who sends nothing.
    pub async fn round_trip(&self) -> Option<Duration> {
        let report = self.send_pc.get_stats().await;
        let samples = report.reports.into_values().filter_map(|one| match one {
            webrtc::stats::StatsReportType::RemoteInboundRTP(one) => one.round_trip_time,
            _ => None,
        });
        shortest_round_trip(samples)
    }

    pub fn channel_id(&self) -> &str {
        &self.channel_id
    }

    /// True once both transports are released: the send PeerConnection is closed and the receive
    /// PeerConnection has been dropped after closing.
    pub async fn media_closed(&self) -> bool {
        self.send_pc.connection_state() == RTCPeerConnectionState::Closed
            && self.recv.lock().await.pc.is_none()
    }

    /// Leave the room and release every media resource.
    pub async fn leave(&self) {
        if !self.stop.swap(true, Ordering::AcqRel) {
            leave_signaling(&self.rt, self.signaling_generation, &self.channel_id).await;
            self.close_transports().await;
        }
    }

    /// Release old local resources without sending leave on a replacement socket.
    pub async fn close_local(&self) {
        if !self.stop.swap(true, Ordering::AcqRel) {
            self.close_transports().await;
        }
    }

    async fn close_transports(&self) {
        let receive = async {
            let pc = self.recv.lock().await.pc.take();
            if let Some(pc) = pc {
                let _ = pc.close().await;
            }
        };
        let _ = tokio::time::timeout(LOCAL_CLEANUP_LIMIT, async {
            let _ = tokio::join!(self.send_pc.close(), receive);
        })
        .await;
    }
}

impl Drop for VoiceSession {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}

fn active(consumers: &[ConsumerDesc]) -> usize {
    consumers.iter().filter(|c| !c.closed).count()
}

fn stale_setup() -> VoiceError {
    VoiceError::Protocol("signaling changed during voice setup".into())
}

fn check_generation(rt: &Realtime, expected: u32) -> Result<()> {
    if expected == 0 || rt.generation() != expected {
        return Err(stale_setup());
    }
    Ok(())
}

async fn guarded_setup<T>(
    deadline: JoinInstant,
    is_current: impl Fn() -> bool,
    cancelled: impl Future<Output = ()>,
    setup: impl Future<Output = Result<T>>,
) -> Option<Result<T>> {
    let generation_changed = async {
        while is_current() {
            tokio::time::sleep(GENERATION_CHECK_INTERVAL).await;
        }
    };
    tokio::select! {
        biased;
        _ = cancelled => Some(Err(VoiceError::Protocol("voice setup cancelled".into()))),
        _ = generation_changed => Some(Err(stale_setup())),
        result = tokio::time::timeout_at(deadline, setup) => match result {
            Ok(_) if !is_current() => Some(Err(stale_setup())),
            Ok(Ok(_)) if JoinInstant::now() >= deadline => None,
            result => result.ok(),
        },
    }
}

/// The registry protects a new epoch for two heartbeats plus two seconds (22 seconds
/// by default). Only its explicit pre-admission refusal is retryable. Malformed hints
/// are reported as refusals rather than causing retry storms or speculative admission.
fn settling_delay(error: &ApiError) -> Option<Duration> {
    let ApiError::Refused { event, payload } = error else {
        return None;
    };
    if event != "sfu:error" || payload["code"].as_str() != Some("SETTLING") {
        return None;
    }
    // The server advertises 1,000 ms. Keep the existing safety bounds and accept only
    // an in-range integer; a malformed or out-of-range value never triggers a retry.
    let delay = payload["retryAfterMs"].as_u64()?;
    (100..=2_000)
        .contains(&delay)
        .then(|| Duration::from_millis(delay))
}

fn join_deadline_error(last_settling: Option<ApiError>) -> VoiceError {
    last_settling.map_or_else(
        || VoiceError::Timeout("voice setup".into()),
        VoiceError::from,
    )
}

/// Older servers do not say it. Nonsense is not believed.
fn limits(said: &Value) -> Option<(u32, u32)> {
    let one = |key: &str| {
        let kbps = u32::try_from(said[key].as_u64()?).ok()?;
        (50..=100_000).contains(&kbps).then_some(kbps)
    };
    Some((one("video")?, one("screen")?))
}

async fn request_room<F>(
    deadline: JoinInstant,
    last_settling: &mut Option<ApiError>,
    mut request: impl FnMut(Duration) -> F,
) -> Result<Value>
where
    F: Future<Output = bridge_net::Result<Value>>,
{
    loop {
        let remaining = deadline.saturating_duration_since(JoinInstant::now());
        if remaining.is_zero() {
            return Err(join_deadline_error(last_settling.take()));
        }
        let result = tokio::time::timeout_at(deadline, request(T.min(remaining))).await;
        match result {
            Ok(Ok(reply)) if JoinInstant::now() < deadline => {
                *last_settling = None;
                return Ok(reply);
            }
            Ok(Err(error)) => {
                let Some(delay) = settling_delay(&error) else {
                    if matches!(error, ApiError::Timeout(_)) && JoinInstant::now() >= deadline {
                        return Err(join_deadline_error(last_settling.take()));
                    }
                    *last_settling = None;
                    return Err(error.into());
                };
                *last_settling = Some(error);
                let retry_at = JoinInstant::now() + delay;
                if retry_at >= deadline {
                    return Err(join_deadline_error(last_settling.take()));
                }
                tokio::time::sleep_until(retry_at).await;
            }
            _ => return Err(join_deadline_error(last_settling.take())),
        }
    }
}

async fn leave_signaling(rt: &Realtime, generation: u32, channel_id: &str) {
    if rt.generation() == generation {
        let _ = tokio::time::timeout(
            SIGNAL_CLEANUP_LIMIT,
            rt.emit("sfu:leave", json!({ "channelId": channel_id })),
        )
        .await;
    }
}

/// Counts the packets of one track that are missing between the ones that came.
#[derive(Debug, Default)]
pub(crate) struct Gaps {
    /// The first and the highest number so far, counted on past 65535.
    span: Option<(i64, i64)>,
    came: u64,
}

impl Gaps {
    /// Returns how many are missing so far. One that comes late is no longer missing.
    pub fn after(&mut self, number: u16) -> u64 {
        self.came += 1;
        let (first, high) = self
            .span
            .get_or_insert((i64::from(number), i64::from(number)));
        let step = number.wrapping_sub(*high as u16) as i16;
        *high = (*high).max(*high + i64::from(step));
        let sent = high.abs_diff(*first) + 1;
        sent.saturating_sub(self.came)
    }
}

impl About {
    /// What is not said stays as it was.
    fn hear(&mut self, said: &Value) {
        self.muted = said["muted"].as_bool().unwrap_or(self.muted);
        self.deafened = said["deafened"].as_bool().unwrap_or(self.deafened);
    }
}

/// How unevenly packets come, in units of the clock of the medium.
pub(crate) struct Jitter {
    clock: f64,
    last: Option<(Instant, u32)>,
    now: f64,
}

impl Jitter {
    pub fn new(clock: u32) -> Self {
        Self {
            clock: f64::from(clock),
            last: None,
            now: 0.,
        }
    }

    pub fn after(&mut self, came: Instant, stamp: u32) -> Duration {
        if let Some((before, last)) = self.last.replace((came, stamp)) {
            let took = came.duration_since(before).as_secs_f64() * self.clock;
            let meant = f64::from(stamp.wrapping_sub(last) as i32);
            self.now += ((took - meant).abs() - self.now) / 16.;
        }
        Duration::from_secs_f64(self.now / self.clock)
    }
}

const HEARD_EVERY: Duration = Duration::from_millis(100);

/// Louder than a quiet room (-42 dB of the loudest there can be).
fn audible(pcm: &[i16]) -> bool {
    const LEAST: f32 = 260.;
    let sum: f32 = pcm.iter().map(|s| f32::from(*s) * f32::from(*s)).sum();
    !pcm.is_empty() && sum / pcm.len() as f32 > LEAST * LEAST
}

/// Decodes what `track` sends into `sink` until `stop`, counted under `producer`.
pub(crate) async fn receive_audio(
    track: Arc<TrackRemote>,
    producer: String,
    sink: Arc<dyn AudioSink>,
    stats: Arc<Mutex<VoiceStats>>,
    stop: Arc<AtomicBool>,
) {
    // Decode on a plain thread: the Opus decoder is not used across await points.
    let (tx, rx) = std::sync::mpsc::sync_channel::<Bytes>(AUDIO_QUEUE_FRAMES);
    let (p2, sink2, heard) = (producer.clone(), sink, stats.clone());
    std::thread::spawn(move || {
        let Ok(mut dec) = opus::Decoder::new(48_000, opus::Channels::Mono) else {
            return;
        };
        let mut pcm = vec![0i16; 5760];
        let mut told: Option<Instant> = None;
        while let Ok(payload) = rx.recv() {
            if let Ok(n) = dec.decode(&payload, &mut pcm, false) {
                sink2.on_frame(&p2, &pcm[..n]);
                // Often enough to see who speaks, and seldom enough not to wait for the lock.
                let due = told.is_none_or(|at| at.elapsed() >= HEARD_EVERY);
                if due && audible(&pcm[..n]) {
                    let now = Instant::now();
                    told = Some(now);
                    heard.lock().unwrap().heard.insert(p2.clone(), now);
                }
            }
        }
    });
    let mut gaps = Gaps::default();
    let mut jitter = Jitter::new(48_000);
    while !stop.load(Ordering::Relaxed) {
        match track.read_rtp().await {
            Ok((pkt, _)) => {
                let lost = gaps.after(pkt.header.sequence_number);
                let jitter = jitter.after(Instant::now(), pkt.header.timestamp);
                {
                    let mut stats = stats.lock().unwrap();
                    let flow = stats.flows.entry(producer.clone()).or_default();
                    flow.bytes += pkt.payload.len() as u64;
                    flow.jitter = jitter;
                    *stats.received_rtp.entry(producer.clone()).or_default() += 1;
                    stats.lost_rtp.insert(producer.clone(), lost);
                }
                if matches!(
                    tx.try_send(pkt.payload),
                    Err(std::sync::mpsc::TrySendError::Disconnected(_))
                ) {
                    break;
                }
            }
            Err(_) => break,
        }
    }
}

/// Real-time Opus sender: a plain thread paces 20 ms frames, a tokio task writes them.
pub(crate) fn spawn_sender(
    mut source: Box<dyn AudioSource>,
    track: Arc<TrackLocalStaticSample>,
    bitrate: Arc<AtomicU32>,
    stats: Arc<Mutex<VoiceStats>>,
    stop: Arc<AtomicBool>,
) {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Bytes>(AUDIO_QUEUE_FRAMES);
    let stop2 = stop.clone();
    std::thread::spawn(move || {
        let Ok(mut enc) = opus::Encoder::new(48_000, opus::Channels::Mono, opus::Application::Voip)
        else {
            return;
        };
        let mut pcm = [0i16; FRAME];
        let mut out = vec![0u8; 1500];
        let mut next = Instant::now();
        let mut bits = 0;
        while !stop2.load(Ordering::Relaxed) {
            let wanted = bitrate.load(Ordering::Relaxed);
            if wanted != bits {
                bits = wanted;
                let _ = enc.set_bitrate(match wanted {
                    0 => opus::Bitrate::Auto,
                    bits => opus::Bitrate::Bits(bits.clamp(8_000, 384_000) as i32),
                });
            }
            source.next_frame(&mut pcm);
            if let Ok(n) = enc.encode(&pcm, &mut out)
                && matches!(
                    tx.try_send(Bytes::copy_from_slice(&out[..n])),
                    Err(tokio::sync::mpsc::error::TrySendError::Closed(_))
                )
            {
                return;
            }
            next += Duration::from_millis(20);
            if let Some(d) = next.checked_duration_since(Instant::now()) {
                std::thread::sleep(d);
            }
        }
    });
    tokio::spawn(async move {
        while let Some(p) = rx.recv().await {
            if stop.load(Ordering::Relaxed) {
                break;
            }
            let bytes = p.len() as u64;
            if track
                .write_sample(&Sample {
                    data: p,
                    duration: Duration::from_millis(20),
                    ..Default::default()
                })
                .await
                .is_ok()
            {
                let mut stats = stats.lock().unwrap();
                stats.sent_frames += 1;
                let own = stats.producer_id.clone();
                stats.flows.entry(own).or_default().bytes += bytes;
            }
        }
    });
}

#[cfg(test)]
mod settling_tests {
    use super::*;
    use std::{cell::Cell, future::ready};

    #[test]
    fn the_limits_of_the_server_are_taken_whole_or_not_at_all() {
        let said = json!({ "video": 3000, "screen": 40_000 });
        assert_eq!(limits(&said), Some((3000, 40_000)));
        let nonsense = json!({ "video": 3000, "screen": 4e12 });
        for said in [Value::Null, json!({ "video": 3000 }), nonsense] {
            assert_eq!(limits(&said), None, "{said}");
        }
    }

    fn refusal(code: &str, hint: Option<Value>) -> ApiError {
        let mut payload = json!({ "code": code });
        if let Some(hint) = hint {
            payload["retryAfterMs"] = hint;
        }
        ApiError::Refused {
            event: "sfu:error".into(),
            payload,
        }
    }

    fn settling() -> ApiError {
        refusal("SETTLING", Some(json!(1_000)))
    }

    #[tokio::test(start_paused = true)]
    async fn real_default_registry_interval_recovers_inside_join_budget() {
        let start = JoinInstant::now();
        let calls = Cell::new(0);
        let mut latest = None;
        let reply = request_room(start + JOIN_LIMIT, &mut latest, |_| {
            let attempt = calls.get() + 1;
            calls.set(attempt);
            ready(if attempt <= 22 {
                Err(settling())
            } else {
                Ok(json!("ready"))
            })
        })
        .await
        .unwrap();

        assert_eq!(start.elapsed(), Duration::from_secs(22));
        assert_eq!(calls.get(), 23);
        assert_eq!(reply, json!("ready"));
        assert!(latest.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn capabilities_and_join_share_one_absolute_deadline() {
        let start = JoinInstant::now();
        let deadline = start + Duration::from_millis(1_500);
        let mut latest = None;
        let first = Cell::new(true);
        request_room(deadline, &mut latest, |_| {
            ready(if first.replace(false) {
                Err(settling())
            } else {
                Ok(Value::Null)
            })
        })
        .await
        .unwrap();

        let attempts = Cell::new(0);
        let error = request_room(deadline, &mut latest, |budget| {
            attempts.set(attempts.get() + 1);
            assert_eq!(budget, Duration::from_millis(500));
            ready(Err(settling()))
        })
        .await
        .unwrap_err();

        assert_eq!(attempts.get(), 1);
        assert_eq!(start.elapsed(), Duration::from_secs(1));
        assert!(
            matches!(error, VoiceError::Api(ApiError::Refused { payload, .. })
            if payload["code"] == "SETTLING")
        );
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_request_is_bounded_and_preserves_the_latest_refusal() {
        let start = JoinInstant::now();
        let deadline = start + Duration::from_secs(2);
        let first = &Cell::new(true);
        let mut latest = None;
        let result = guarded_setup(
            deadline,
            || true,
            pending(),
            request_room(deadline, &mut latest, |_| async move {
                if first.replace(false) {
                    Err(settling())
                } else {
                    pending::<bridge_net::Result<Value>>().await
                }
            }),
        )
        .await
        .unwrap_or_else(|| Err(join_deadline_error(latest.take())));

        assert_eq!(start.elapsed(), Duration::from_secs(2));
        assert!(
            matches!(result, Err(VoiceError::Api(ApiError::Refused { payload, .. }))
            if payload["code"] == "SETTLING")
        );
    }

    #[tokio::test(start_paused = true)]
    async fn permanent_refusals_and_malformed_hints_are_never_retried() {
        let start = JoinInstant::now();
        let malformed = [
            None,
            Some(json!(null)),
            Some(json!("1000")),
            Some(json!(-1)),
            Some(json!(0)),
            Some(json!(1.5)),
            Some(json!(99)),
            Some(json!(2001)),
        ];
        let refusals = malformed
            .into_iter()
            .map(|hint| refusal("SETTLING", hint))
            .chain([
                refusal("FORBIDDEN", Some(json!(1000))),
                refusal("NOT_FOUND", Some(json!(1000))),
                refusal("REGISTRY_UNAVAILABLE", Some(json!(1000))),
                ApiError::Refused {
                    event: "error:message".into(),
                    payload: json!({"code": "SETTLING", "retryAfterMs": 1000}),
                },
            ]);
        for error in refusals {
            let message = error.to_string();
            let mut error = Some(error);
            let mut latest = None;
            let result = request_room(start + JOIN_LIMIT, &mut latest, |_| {
                ready(Err(error.take().expect("terminal refusal retried")))
            })
            .await
            .unwrap_err();
            assert_eq!(result.to_string(), message);
            assert!(latest.is_none());
        }
        assert_eq!(start.elapsed(), Duration::ZERO);
    }

    #[tokio::test(start_paused = true)]
    async fn cancellation_interrupts_backoff_before_the_next_request() {
        let start = JoinInstant::now();
        let calls = Cell::new(0);
        let mut latest = None;
        let result = guarded_setup(
            start + JOIN_LIMIT,
            || true,
            tokio::time::sleep(Duration::from_millis(10)),
            request_room(start + JOIN_LIMIT, &mut latest, |_| {
                calls.set(calls.get() + 1);
                ready(Err(settling()))
            }),
        )
        .await
        .unwrap();

        assert!(
            matches!(result, Err(VoiceError::Protocol(reason)) if reason == "voice setup cancelled")
        );
        assert_eq!(start.elapsed(), Duration::from_millis(10));
        assert_eq!(calls.get(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn stale_generation_drops_a_stalled_request() {
        struct InFlight<'a>(&'a Cell<bool>);
        impl Drop for InFlight<'_> {
            fn drop(&mut self) {
                self.0.set(false);
            }
        }

        let start = JoinInstant::now();
        let current = Cell::new(true);
        let in_flight = &Cell::new(false);
        let mut latest = None;
        let setup = guarded_setup(
            start + JOIN_LIMIT,
            || current.get(),
            pending(),
            request_room(start + JOIN_LIMIT, &mut latest, |_| async move {
                in_flight.set(true);
                let _request = InFlight(in_flight);
                pending::<bridge_net::Result<Value>>().await
            }),
        );
        let replace = async {
            tokio::time::sleep(Duration::from_millis(5)).await;
            assert!(in_flight.get());
            current.set(false);
        };
        let (result, ()) = tokio::join!(setup, replace);

        assert!(
            matches!(result, Some(Err(VoiceError::Protocol(reason))) if reason.contains("signaling changed"))
        );
        assert!(!in_flight.get());
        assert!(start.elapsed() <= GENERATION_CHECK_INTERVAL);
    }
}

#[cfg(test)]
mod gaps_tests {
    use super::{Duration, Gaps, Instant, Jitter};

    #[test]
    fn even_packets_have_no_jitter_and_uneven_ones_do() {
        let start = Instant::now();
        let at = |ms: u64| start + Duration::from_millis(ms);
        let mut jitter = Jitter::new(48_000);
        // The clock of the medium runs over.
        let stamp = |n: u32| (u32::MAX - 2_000).wrapping_add(n * 960);
        for n in 0..20u32 {
            let now = jitter.after(at(u64::from(n) * 20), stamp(n));
            assert!(now < Duration::from_micros(1), "{now:?}");
        }
        let late = jitter.after(at(20 * 20 + 16), stamp(20));
        assert_eq!(late.as_micros(), 1_000, "a sixteenth of the delay");
    }

    fn lost(numbers: &[u16]) -> u64 {
        let mut gaps = Gaps::default();
        numbers.iter().fold(0, |_, number| gaps.after(*number))
    }

    #[test]
    fn only_what_never_came_is_lost() {
        assert_eq!(lost(&[7]), 0);
        assert_eq!(lost(&[7, 8, 11]), 2);
        assert_eq!(lost(&[7, 9, 8]), 0, "late");
        assert_eq!(lost(&[65534, 65535, 1, 2]), 1, "the numbers begin anew");
        assert_eq!(lost(&[7, 7, 8]), 0, "twice");
    }

    #[test]
    fn round_trip_picks_shortest_positive_finite_sample() {
        assert_eq!(super::shortest_round_trip(std::iter::empty()), None);
        assert_eq!(
            super::shortest_round_trip([0.0, -5.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY]),
            None
        );
        let rtt = super::shortest_round_trip([f64::NAN, 42.5, 0.0, 12.25, 88.0]).unwrap();
        assert_eq!(rtt, Duration::from_micros(12_250));
    }
}

fn shortest_round_trip(samples_ms: impl IntoIterator<Item = f64>) -> Option<Duration> {
    samples_ms
        .into_iter()
        .filter(|ms| ms.is_finite() && *ms > 0.)
        .reduce(f64::min)
        .map(|ms| Duration::from_secs_f64(ms / 1000.))
}

#[cfg(test)]
mod heard_tests {
    use super::{About, audible};
    use serde_json::json;

    #[test]
    fn what_is_not_said_stays() {
        let mut about = About::default();
        about.hear(&json!({ "muted": true }));
        about.hear(&json!({ "deafened": true }));
        assert!(about.muted && about.deafened);
        about.hear(&json!({ "muted": false, "deafened": "no" }));
        assert!(!about.muted && about.deafened);
    }

    #[test]
    fn a_quiet_room_is_not_speech() {
        assert!(!audible(&[]));
        assert!(!audible(&[60; 960]));
        assert!(audible(&[2000; 960]));
    }
}
