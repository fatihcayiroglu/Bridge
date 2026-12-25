//! Native video for Bridge (workstream G3): camera and screen-share producers and video consumers
//! on the same mediasoup transports as voice.
//!
//! Engine (WORKSTREAM-G3.md, "Engine decision"): webrtc-rs 0.17.3 carries RTP (VP8 payloader,
//! depacketizer, NACK/PLI/REMB interceptors); libvpx (system, through `env-libvpx-sys` 5.1.3)
//! encodes and decodes VP8, the codec the web client sends by default and which the SFU never
//! transcodes.

//!
//! The VP8 codec (and so sending/decoding) is built where `cfg(vp8_codec)` is set (see build.rs):
//! always on Linux, on Windows with the `windows-vp8` feature and vcpkg's libvpx, on macOS with
//! `macos-vp8` and a static libvpx. Elsewhere the
//! session's video calls return `VoiceError::Video` (WORKSTREAM-G3.md, request R7 from G4).

#[cfg(vp8_codec)]
pub mod codec;
pub mod frame;
/// Camera (AVFoundation) and screen (ScreenCaptureKit) of a Mac.
#[cfg(all(vp8_codec, target_os = "macos"))]
pub mod macos;
pub mod pattern;
#[cfg(target_os = "linux")]
pub mod pipewire;
#[cfg(target_os = "linux")]
pub mod portal;
#[cfg(vp8_codec)]
pub(crate) mod rtc;
/// H.264 and HEVC of a Mac.
#[cfg(all(vp8_codec, target_os = "macos"))]
pub mod videotoolbox;
/// libvpx bindings for Windows (generated from vcpkg's libvpx headers; Linux uses env-libvpx-sys).
#[cfg(all(vp8_codec, target_os = "windows"))]
mod vpx_ffi_windows;
/// Windows camera (Media Foundation) and screen (Graphics Capture) sources.
#[cfg(target_os = "windows")]
pub mod windows;

/// Whether this build can encode and decode video.
pub const VIDEO_CODEC_BUILT: bool = cfg!(vp8_codec);

#[cfg(vp8_codec)]
pub use codec::{EncodedFrame, EncoderConfig, Vp8Decoder, Vp8Encoder, libvpx_version};
#[cfg(vp8_codec)]
pub use codec::{speed, speed_known};
pub use frame::I420Frame;
#[cfg(not(vp8_codec))]
pub fn speed() -> Option<f64> {
    None
}
#[cfg(not(vp8_codec))]
pub fn speed_known() -> Option<f64> {
    None
}
pub use pattern::{PatternSource, read_marker};

/// A capture source: a camera, a screen, or a synthetic pattern. `next_frame` blocks until the
/// next picture (the source paces itself) and returns `None` when the source has ended (the user
/// stopped sharing, the device went away).
pub trait VideoSource: Send {
    fn next_frame(&mut self) -> Option<I420Frame>;
    fn fps(&self) -> u32;
    /// Size of the pictures this source produces (even dimensions).
    fn size(&self) -> (u32, u32);
    /// How many kilobits a second its pictures may take; `None`: what is usual for its kind.
    fn bitrate_kbps(&self) -> Option<u32> {
        None
    }
}

/// Receives decoded remote video. Called on a decode thread (never the UI thread): implementations
/// keep only the newest picture and wake the view.
pub trait VideoSink: Send + Sync {
    fn on_video_frame(&self, producer_id: &str, kind: VideoKind, frame: &I420Frame);
    /// The remote producer closed (the peer stopped its camera/share or left).
    fn on_video_ended(&self, producer_id: &str) {
        let _ = producer_id;
    }
}

/// What a video producer is to the server: a camera (`kind: video`) or a screen share
/// (`kind: video` with `appData.screen`, which the server keys as `screen`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum VideoKind {
    Camera,
    Screen,
}

impl VideoKind {
    /// The server's producer key (`sfu:new-producer.kind`, `sfu:close-producer.kind`).
    pub fn producer_key(self) -> &'static str {
        match self {
            VideoKind::Camera => "video",
            VideoKind::Screen => "screen",
        }
    }

    pub fn from_producer_key(key: &str) -> Option<Self> {
        match key {
            "video" => Some(VideoKind::Camera),
            "screen" => Some(VideoKind::Screen),
            _ => None,
        }
    }

    /// Default send settings: camera 640x360-class at 30 fps, screen at the server's 15 fps
    /// screenshare cap (SCREENSHARE_ENCODINGS) under its 2.5 Mbps default ceiling.
    pub fn bitrate_kbps(self) -> u32 {
        match self {
            VideoKind::Camera => 800,
            VideoKind::Screen => 1500,
        }
    }
}
