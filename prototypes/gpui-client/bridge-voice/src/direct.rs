//! The media of a call between two people: one peer connection straight to the other one, or
//! through a TURN server. The server only passes the signals on (`dm:call:offer`, `answer`, `ice`),
//! so what is sent here is what a browser on the other side understands.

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
    /// `source` is read from now on; it is heard once the call is connected.
    pub async fn new(
        ice: IceConfig,
        source: Box<dyn AudioSource>,
        sink: Arc<dyn AudioSink>,
        signals: UnboundedSender<CallSignal>,
    ) -> Result<Arc<Self>> {
        let mut m = MediaEngine::default();
        // Opus alone: pictures that the other side offers are declined in the answer.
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
        let track = Arc::new(TrackLocalStaticSample::new(
            opus_capability(),
            "mic".into(),
            "bridge-gpui".into(),
        ));
        let local = track.clone() as Arc<dyn TrackLocal + Send + Sync>;
        if let Err(error) = call.pc.add_track(local).await {
            call.close().await;
            return Err(error.into());
        }
        call.listen(sink, signals);
        spawn_sender(source, track, call.stats.clone(), call.stop.clone());
        Ok(call)
    }

    fn listen(&self, sink: Arc<dyn AudioSink>, signals: UnboundedSender<CallSignal>) {
        let (stats, stop) = (self.stats.clone(), self.stop.clone());
        self.pc.on_track(Box::new(move |track, _, _| {
            if track.kind() == RTPCodecType::Audio {
                let (sink, stats, stop) = (sink.clone(), stats.clone(), stop.clone());
                tokio::spawn(receive_audio(track, "peer".into(), sink, stats, stop));
            }
            Box::pin(async {})
        }));
        let candidates = signals.clone();
        self.pc.on_ice_candidate(Box::new(move |candidate| {
            if let Some(Ok(mut candidate)) = candidate.map(|c| c.to_json()) {
                // webrtc-rs names no section: "" would be one that a browser cannot find.
                candidate.sdp_mid = candidate.sdp_mid.filter(|mid| !mid.is_empty());
                let candidate = serde_json::to_value(candidate).unwrap_or_default();
                let _ = candidates.send(CallSignal::Candidate(candidate));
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
                    let _ = signals.send(signal);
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

    /// Let go of the microphone and the connection.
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
