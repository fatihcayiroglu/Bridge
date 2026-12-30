//! The media of a call without a media server: one peer connection straight to the other person, or
//! through a TURN server; in a call of a group, one to each of the others. The server only passes
//! the signals on (`dm:call:offer`, `answer`, `ice`), so what is sent here is what a browser on the
//! other side understands.
//!
//! [`LocalMedia`] is what this person sends: recorded and encoded once, whoever many there are.

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;

use serde_json::Value;
use tokio::sync::mpsc::UnboundedSender;
use webrtc::{
    api::{
        APIBuilder, interceptor_registry::register_default_interceptors, media_engine::MediaEngine,
        setting_engine::SettingEngine,
    },
    ice::network_type::NetworkType,
    ice_transport::{ice_candidate::RTCIceCandidateInit, ice_server::RTCIceServer},
    interceptor::registry::Registry,
    peer_connection::{
        RTCPeerConnection, configuration::RTCConfiguration,
        peer_connection_state::RTCPeerConnectionState,
        policy::ice_transport_policy::RTCIceTransportPolicy,
        sdp::session_description::RTCSessionDescription,
    },
    rtp_transceiver::rtp_codec::{RTCRtpCodecParameters, RTPCodecType},
    track::track_local::{TrackLocal, track_local_static_sample::TrackLocalStaticSample},
};

use crate::{
    Result, VoiceError,
    audio::{AudioSink, AudioSource},
    sdp::OPUS_PT,
    session::{VoiceStats, opus_capability, receive_audio, spawn_sender},
    video::{VideoKind, VideoSink, VideoSource},
};

const CLOSE_LIMIT: Duration = Duration::from_secs(6);
/// Candidates kept until the description of the other side is there.
const EARLY_CANDIDATES: usize = 64;

/// How the two sides may find each other, as the server says it.
#[derive(Debug, Clone, Default)]
pub struct IceConfig {
    pub servers: Vec<IceServer>,
    /// Only through a TURN server: neither side learns the address of the other.
    pub relay_only: bool,
}

#[derive(Clone, Default)]
pub struct IceServer {
    pub urls: Vec<String>,
    pub username: String,
    pub credential: String,
}

/// Without the credentials, which would end up in a log.
impl std::fmt::Debug for IceServer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IceServer")
            .field("urls", &self.urls)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum CallSignal {
    /// For the other side.
    Candidate(Value),
    Connected,
    /// The connection is lost for good.
    Failed,
}

/// What this person sends in a call.
pub struct LocalMedia {
    audio: Arc<TrackLocalStaticSample>,
    #[cfg(vp8_codec)]
    pictures: Option<Pictures>,
    stats: Arc<Mutex<VoiceStats>>,
    stop: Arc<AtomicBool>,
}

/// The pictures of a call with pictures: one line that is there from the beginning, so that nothing
/// is negotiated when the camera is turned on. While it is off, black is sent, as a browser does.
#[cfg(vp8_codec)]
struct Pictures {
    track: Arc<TrackLocalStaticSample>,
    keyframe: Arc<AtomicBool>,
    now: Mutex<Option<Showing>>,
}

#[cfg(vp8_codec)]
struct Showing {
    kind: Option<VideoKind>,
    stop: Arc<AtomicBool>,
    writer: tokio::task::JoinHandle<()>,
}

#[cfg(vp8_codec)]
impl Showing {
    /// Nothing of it is sent after this, even if the camera still has to give its last picture.
    fn end(self) {
        self.stop.store(true, Ordering::Release);
        self.writer.abort();
    }
}

#[cfg(vp8_codec)]
struct Black;

#[cfg(vp8_codec)]
impl VideoSource for Black {
    fn next_frame(&mut self) -> Option<crate::video::I420Frame> {
        std::thread::sleep(Duration::from_millis(500));
        let (width, height) = self.size();
        Some(crate::video::I420Frame::blank(width, height))
    }
    fn fps(&self) -> u32 {
        2
    }
    fn size(&self) -> (u32, u32) {
        (320, 180)
    }
}

impl LocalMedia {
    /// `source` is read from now on. `pictures`: a call with pictures, where the build has them.
    pub fn start(source: Box<dyn AudioSource>, pictures: bool) -> Arc<Self> {
        let track = |capability, id: &str| {
            let stream = "bridge-gpui".into();
            Arc::new(TrackLocalStaticSample::new(capability, id.into(), stream))
        };
        let media = Self {
            audio: track(opus_capability(), "mic"),
            #[cfg(vp8_codec)]
            pictures: pictures.then(|| Pictures {
                track: track(
                    crate::session::video_capability(crate::video::Codec::Vp8),
                    "camera",
                ),
                keyframe: Arc::default(),
                now: Mutex::default(),
            }),
            stats: Arc::default(),
            stop: Arc::default(),
        };
        #[cfg(not(vp8_codec))]
        let _ = pictures;
        spawn_sender(
            source,
            media.audio.clone(),
            Arc::default(),
            media.stats.clone(),
            media.stop.clone(),
        );
        media.hide();
        Arc::new(media)
    }

    /// Whether pictures can be sent and received.
    pub fn has_pictures(&self) -> bool {
        #[cfg(vp8_codec)]
        return self.pictures.is_some();
        #[cfg(not(vp8_codec))]
        false
    }

    /// Show the camera or a screen, in place of what was shown before.
    pub fn show(&self, kind: VideoKind, source: Box<dyn VideoSource>) -> Result<()> {
        if !self.has_pictures() {
            return Err(VoiceError::Video("this call has no pictures".into()));
        }
        self.put(Some(kind), source);
        Ok(())
    }

    /// Show nothing.
    pub fn hide(&self) {
        #[cfg(vp8_codec)]
        self.put(None, Box::new(Black));
    }

    /// What is shown. `None` as well once the camera is gone or the screen is no longer shared.
    pub fn showing(&self) -> Option<VideoKind> {
        #[cfg(vp8_codec)]
        {
            let pictures = self.pictures.as_ref()?;
            let kind = pictures.now.lock().unwrap().as_ref()?.kind?;
            let stats = self.stats.lock().unwrap();
            let ended = stats.video_sources_ended.iter();
            (!ended.into_iter().any(|key| key == kind.producer_key())).then_some(kind)
        }
        #[cfg(not(vp8_codec))]
        None
    }

    #[cfg(not(vp8_codec))]
    fn put(&self, _: Option<VideoKind>, _: Box<dyn VideoSource>) {}

    #[cfg(vp8_codec)]
    fn put(&self, kind: Option<VideoKind>, source: Box<dyn VideoSource>) {
        let Some(pictures) = &self.pictures else {
            return;
        };
        let mut now = pictures.now.lock().unwrap();
        if let Some(before) = now.take() {
            before.end();
        }
        if self.stop.load(Ordering::Acquire) {
            return;
        }
        let as_kind = kind.unwrap_or(VideoKind::Camera);
        let key = as_kind.producer_key();
        {
            let mut stats = self.stats.lock().unwrap();
            stats.video_sources_ended.retain(|ended| ended != key);
            stats.video_producers.clear();
            stats.video_producers.insert(key.into(), key.into());
        }
        pictures.keyframe.store(true, Ordering::Release);
        let stop = Arc::new(AtomicBool::new(false));
        let writer = crate::video::rtc::spawn_video_sender(
            (as_kind, crate::video::Codec::Vp8),
            key.into(),
            (source, Arc::default()),
            pictures.track.clone(),
            pictures.keyframe.clone(),
            self.stats.clone(),
            stop.clone(),
        );
        *now = Some(Showing { kind, stop, writer });
    }

    pub fn stats(&self) -> VoiceStats {
        self.stats.lock().unwrap().clone()
    }

    /// Let go of the microphone and the camera.
    pub fn end(&self) {
        self.stop.store(true, Ordering::Release);
        #[cfg(vp8_codec)]
        if let Some(pictures) = &self.pictures
            && let Some(now) = pictures.now.lock().unwrap().take()
        {
            now.end();
        }
    }
}

impl Drop for LocalMedia {
    fn drop(&mut self) {
        self.end();
    }
}

/// Where what the other person sends goes to.
#[derive(Clone)]
pub struct Remote {
    /// Their name for the sinks.
    pub id: String,
    pub sound: Arc<dyn AudioSink>,
    pub pictures: Option<Arc<dyn VideoSink>>,
}

pub struct DirectCall {
    pc: Arc<RTCPeerConnection>,
    stats: Arc<Mutex<VoiceStats>>,
    stop: Arc<AtomicBool>,
    early: tokio::sync::Mutex<Vec<RTCIceCandidateInit>>,
}

fn protocol(error: impl std::fmt::Display) -> VoiceError {
    VoiceError::Protocol(error.to_string())
}

impl DirectCall {
    /// `signals` come with the name of `remote`.
    pub async fn new(
        ice: IceConfig,
        local: &LocalMedia,
        remote: Remote,
        signals: UnboundedSender<(String, CallSignal)>,
    ) -> Result<Arc<Self>> {
        let mut m = MediaEngine::default();
        // In a call without pictures, those that the other side offers are declined in the answer.
        #[cfg(vp8_codec)]
        if local.has_pictures() {
            m.register_codec(
                RTCRtpCodecParameters {
                    capability: crate::session::video_capability(crate::video::Codec::Vp8),
                    payload_type: crate::sdp::VP8_PT,
                    ..Default::default()
                },
                RTPCodecType::Video,
            )?;
        }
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
        s.set_network_types(vec![NetworkType::Udp4, NetworkType::Udp6]);
        let api = APIBuilder::new()
            .with_media_engine(m)
            .with_interceptor_registry(registry)
            .with_setting_engine(s)
            .build();
        let servers = ice.servers.into_iter().map(|server| RTCIceServer {
            urls: server.urls,
            username: server.username,
            credential: server.credential,
        });
        let pc = api
            .new_peer_connection(RTCConfiguration {
                ice_servers: servers.collect(),
                ice_transport_policy: if ice.relay_only {
                    RTCIceTransportPolicy::Relay
                } else {
                    RTCIceTransportPolicy::All
                },
                ..Default::default()
            })
            .await?;
        let call = Arc::new(Self {
            pc: Arc::new(pc),
            stats: Arc::default(),
            stop: Arc::default(),
            early: tokio::sync::Mutex::default(),
        });
        if let Err(error) = call.send(local).await {
            call.close().await;
            return Err(error);
        }
        call.listen(remote, signals);
        Ok(call)
    }

    async fn send(&self, local: &LocalMedia) -> Result<()> {
        let audio = local.audio.clone() as Arc<dyn TrackLocal + Send + Sync>;
        self.pc.add_track(audio).await?;
        #[cfg(vp8_codec)]
        if let Some(pictures) = &local.pictures {
            let track = pictures.track.clone() as Arc<dyn TrackLocal + Send + Sync>;
            let sender = self.pc.add_track(track).await?;
            // It ends with the connection.
            drop(crate::video::rtc::spawn_rtcp_reader(
                sender,
                pictures.keyframe.clone(),
                self.stop.clone(),
            ));
        }
        Ok(())
    }

    fn listen(&self, remote: Remote, signals: UnboundedSender<(String, CallSignal)>) {
        let (candidate_of, state_of) = (remote.id.clone(), remote.id.clone());
        let (stats, stop) = (self.stats.clone(), self.stop.clone());
        #[cfg(vp8_codec)]
        let pc = Arc::downgrade(&self.pc);
        self.pc.on_track(Box::new(move |track, _, _| {
            let (stats, stop) = (stats.clone(), stop.clone());
            let id = remote.id.clone();
            if track.kind() == RTPCodecType::Audio {
                let sink = remote.sound.clone();
                tokio::spawn(receive_audio(track, id, sink, stats, stop));
                return Box::pin(async {});
            }
            #[cfg(vp8_codec)]
            if let Some(sink) = remote.pictures.clone() {
                let (pc, kind) = (pc.clone(), VideoKind::Camera);
                tokio::spawn(async move {
                    let to = sink.clone();
                    crate::video::rtc::receive_video(track, id.clone(), kind, pc, to, stats, stop)
                        .await;
                    sink.on_video_ended(&id);
                });
            }
            Box::pin(async {})
        }));
        let candidates = signals.clone();
        self.pc.on_ice_candidate(Box::new(move |candidate| {
            if let Some(Ok(mut candidate)) = candidate.map(|c| c.to_json()) {
                // webrtc-rs names no section: "" would be one that a browser cannot find.
                candidate.sdp_mid = candidate.sdp_mid.filter(|mid| !mid.is_empty());
                let candidate = serde_json::to_value(candidate).unwrap_or_default();
                let _ = candidates.send((candidate_of.clone(), CallSignal::Candidate(candidate)));
            }
            Box::pin(async {})
        }));
        self.pc
            .on_peer_connection_state_change(Box::new(move |state| {
                let signal = match state {
                    RTCPeerConnectionState::Connected => Some(CallSignal::Connected),
                    RTCPeerConnectionState::Failed => Some(CallSignal::Failed),
                    _ => None,
                };
                if let Some(signal) = signal {
                    let _ = signals.send((state_of.clone(), signal));
                }
                Box::pin(async {})
            }));
    }

    /// What the caller sends first.
    pub async fn offer(&self) -> Result<Value> {
        let offer = self.pc.create_offer(None).await?;
        self.describe(offer).await
    }

    /// The answer to the caller's offer.
    pub async fn answer(&self, offer: &Value) -> Result<Value> {
        self.set_remote(offer).await?;
        let answer = self.pc.create_answer(None).await?;
        self.describe(answer).await
    }

    pub async fn answered(&self, answer: &Value) -> Result<()> {
        self.set_remote(answer).await
    }

    /// A candidate of the other side. It may come before the description it belongs to.
    pub async fn candidate(&self, candidate: &Value) -> Result<()> {
        let candidate = serde_json::from_value(candidate.clone()).map_err(protocol)?;
        let mut early = self.early.lock().await;
        if self.pc.remote_description().await.is_none() {
            if early.len() < EARLY_CANDIDATES {
                early.push(candidate);
            }
            return Ok(());
        }
        Ok(self.pc.add_ice_candidate(candidate).await?)
    }

    async fn describe(&self, description: RTCSessionDescription) -> Result<Value> {
        let sent = serde_json::to_value(&description).map_err(protocol)?;
        self.pc.set_local_description(description).await?;
        Ok(sent)
    }

    async fn set_remote(&self, description: &Value) -> Result<()> {
        let description: RTCSessionDescription =
            serde_json::from_value(description.clone()).map_err(protocol)?;
        let mut early = self.early.lock().await;
        self.pc.set_remote_description(description).await?;
        for candidate in early.drain(..) {
            // One that cannot be used does not spoil the others.
            let _ = self.pc.add_ice_candidate(candidate).await;
        }
        Ok(())
    }

    pub fn stats(&self) -> VoiceStats {
        self.stats.lock().unwrap().clone()
    }

    /// Let go of the connection. `LocalMedia` ends by itself.
    pub async fn close(&self) {
        self.stop.store(true, Ordering::Release);
        let _ = tokio::time::timeout(CLOSE_LIMIT, self.pc.close()).await;
    }
}

impl Drop for DirectCall {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}
