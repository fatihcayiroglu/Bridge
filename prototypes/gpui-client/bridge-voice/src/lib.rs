//! Native voice for Bridge (workstream D, step 5).
//!
//! Signalling is Bridge's own `sfu:*` protocol (server/socket/handlers/mediasoup/index.ts) over the
//! client's existing Socket.IO connection (`bridge_net::Realtime::request`). Media: one webrtc-rs
//! PeerConnection per mediasoup transport, as mediasoup-client does: a send transport producing
//! Opus, and ONE recv transport carrying every consumer (the server refuses a second recv
//! transport), renegotiated when a producer appears.
//!
//! OS audio devices: [`devices`] (feature `devices`). Video (camera and screen producers, video
//! consumers): [`video`] with VP8 through libvpx (WORKSTREAM-G3.md). Echo cancelling and noise
//! suppression of the microphone: [`processing`]. Not yet here: simulcast sending.

pub mod audio;
pub mod control;
#[cfg(feature = "devices")]
pub mod devices;
pub mod direct;
/// Classifies real-time test failures as product failures or independently observed host pauses.
#[cfg(feature = "devices")]
#[doc(hidden)]
pub mod host_pause;
#[cfg(feature = "devices")]
mod keep_time;
#[cfg(feature = "devices")]
pub mod note;
pub mod processing;
pub mod sdp;
mod session;
#[cfg(feature = "decode")]
pub mod sound_file;
pub mod video;

pub use audio::{AudioSink, AudioSource, MeterSink, PeerLevel, SilenceSource, ToneSource};
pub use session::{About, Flow, VoiceSession, VoiceStats, Want, rtp_capabilities};

#[derive(Debug, thiserror::Error)]
pub enum VoiceError {
    #[error(transparent)]
    Api(#[from] bridge_net::ApiError),
    #[error("webrtc: {0}")]
    WebRtc(String),
    #[error("protocol: {0}")]
    Protocol(String),
    #[error("opus: {0}")]
    Opus(String),
    #[error("audio device: {0}")]
    Device(String),
    #[error("timed out: {0}")]
    Timeout(String),
    #[error("video: {0}")]
    Video(String),
}

impl VoiceError {
    /// The system, or the person through it, did not let this program use the camera.
    pub fn camera_not_allowed(&self) -> bool {
        matches!(self, VoiceError::Video(why) if why == video::CAMERA_NOT_ALLOWED)
    }

    /// The server that has the room, when it is not the one that was asked.
    pub fn room_is_on(&self) -> Option<&str> {
        match self {
            VoiceError::Api(bridge_net::ApiError::Refused { event, payload })
                if event == "sfu:redirect" =>
            {
                payload["ownerNodeId"].as_str()
            }
            _ => None,
        }
    }
}

impl From<webrtc::Error> for VoiceError {
    fn from(e: webrtc::Error) -> Self {
        VoiceError::WebRtc(e.to_string())
    }
}

impl From<opus::Error> for VoiceError {
    fn from(e: opus::Error) -> Self {
        VoiceError::Opus(e.to_string())
    }
}

pub type Result<T> = std::result::Result<T, VoiceError>;
