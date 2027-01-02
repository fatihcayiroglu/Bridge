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

pub mod background;
#[cfg(vp8_codec)]
pub mod codec;
#[cfg(vp8_codec)]
pub mod coder;
pub mod frame;
#[cfg(video_rtp)]
mod frames;
/// Camera (AVFoundation) and screen (ScreenCaptureKit) of a Mac.
#[cfg(all(vp8_codec, target_os = "macos"))]
pub mod macos;
/// Pictures written and read by the system of a phone; this crate carries them.
#[cfg(feature = "outside-codec")]
pub mod outside;
#[cfg(video_rtp)]
mod packets;
pub mod pattern;
#[cfg(all(target_os = "linux", feature = "linux-capture"))]
pub mod pipewire;
#[cfg(all(target_os = "linux", feature = "linux-capture"))]
pub mod portal;
pub mod processing;
#[cfg(video_rtp)]
pub(crate) mod rtc;
mod speeds;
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

/// Whether pictures are carried at all: by the VP8 codec of this crate, or written by the system of a phone.
pub const VIDEO_CARRIED: bool = cfg!(video_rtp);

/// What a camera says where the system, or the person through it, does not let this program use it. Each system's
/// own words for where it is allowed are the program's to give.
pub const CAMERA_NOT_ALLOWED: &str = "the system does not let this program use the camera";

#[cfg(vp8_codec)]
pub use codec::{EncodedFrame, EncoderConfig, Vp8Decoder, Vp8Encoder, libvpx_version};
pub use frame::I420Frame;
pub use pattern::{PatternSource, read_marker};
pub use processing::Processing;
pub use speeds::Speeds;

/// A way to write pictures that the server passes on and this client knows.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum Codec {
    #[default]
    Vp8,
    /// Written by a chip or not at all.
    H264,
}

impl Codec {
    pub const ALL: [Codec; 2] = [Codec::Vp8, Codec::H264];

    pub fn mime(self) -> &'static str {
        match self {
            Codec::Vp8 => "video/VP8",
            Codec::H264 => "video/H264",
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Codec::Vp8 => "VP8",
            Codec::H264 => "H.264",
        }
    }

    pub fn from_mime(mime: &str) -> Option<Self> {
        let same = |one: &Codec| one.mime().eq_ignore_ascii_case(mime);
        Codec::ALL.into_iter().find(same)
    }

    /// Whether it is written and read by a chip here, and not by the processor: H.264 is only ever
    /// done by VideoToolbox, VP8 only by libvpx.
    pub fn on_chip(self) -> bool {
        self == Codec::H264
    }

    /// Whether this client can show it: H.264 only by a chip, and not where the person chose the
    /// processor (D15-05-10).
    pub fn read(self) -> bool {
        #[cfg(feature = "outside-codec")]
        if outside::reads(self) {
            return true;
        }
        match self {
            Codec::Vp8 => VIDEO_CODEC_BUILT,
            Codec::H264 => {
                cfg!(all(vp8_codec, target_os = "macos"))
                    && Processing::chosen() != Processing::Processor
            }
        }
    }

    /// Whether a chip of this computer writes it. Asked once.
    pub fn by_chip(self) -> bool {
        #[cfg(all(vp8_codec, target_os = "macos"))]
        {
            static CHIP: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
            let usual = EncoderConfig {
                width: 1280,
                height: 720,
                fps: 30,
                bitrate_kbps: 2500,
            };
            let ask = || {
                let format = videotoolbox::Format::H264;
                videotoolbox::Encoder::new(format, usual, true).is_ok()
            };
            self == Codec::H264 && *CHIP.get_or_init(ask)
        }
        #[cfg(not(all(vp8_codec, target_os = "macos")))]
        false
    }

    /// This one, or VP8 where a picture is larger than a chip writes: none we know goes beyond 4K.
    pub fn for_size(self, (wide, high): (u32, u32)) -> Self {
        match self {
            Codec::H264 if wide.max(high) > 4096 || wide.min(high) > 2304 => Codec::Vp8,
            other => other,
        }
    }

    /// Kilobits that look as good as 100 of VP8: measured on real screens and drawn pictures of 720p
    /// to 4K, H.264 of an M2 came out at 30 to 60 (examples/codec_probe.rs).
    pub fn needs(self) -> u32 {
        match self {
            Codec::Vp8 => 100,
            Codec::H264 => 60,
        }
    }

    /// The one to send with, among those that everybody in the room can show, as the person chose
    /// who writes them (D15-05-10).
    pub fn best(common: &[Codec]) -> Self {
        let chip = common.contains(&Codec::H264) && Codec::H264.by_chip();
        match chip && Processing::chosen().uses_chip(Speeds::processor_faster()) {
            true => Codec::H264,
            false => Codec::Vp8,
        }
    }
}

/// A capture source: a camera, a screen, or a synthetic pattern. `next_frame` blocks until the
/// next picture (the source paces itself) and returns `None` when the source has ended (the user
/// stopped sharing, the device went away).
pub trait VideoSource: Send {
    fn next_frame(&mut self) -> Option<I420Frame>;
    fn fps(&self) -> u32;
    /// Size of the pictures this source produces (even dimensions).
    fn size(&self) -> (u32, u32);
    /// How many kilobits a second its pictures may take; `None`: what is usual for its kind.
    fn bitrate_kbps(&self, codec: Codec) -> Option<u32> {
        let _ = codec;
        None
    }
}

/// Receives decoded remote video. Called on a decode thread (never the UI thread): implementations
/// keep only the newest picture and wake the view.
pub trait VideoSink: Send + Sync {
    fn on_video_frame(&self, producer_id: &str, kind: VideoKind, frame: &I420Frame);
    /// Whether this sink reads the pictures itself, as the system of a phone does: it is then given them as they
    /// were written ([`VideoSink::on_written`]) and never a decoded one.
    fn reads_itself(&self) -> bool {
        false
    }
    /// A picture as it was written, put together from its packets, for a sink that reads it itself. `false`: it
    /// could not take it, and a picture that stands for itself is asked for.
    fn on_written(
        &self,
        producer_id: &str,
        kind: VideoKind,
        codec: Codec,
        data: &[u8],
        whole: bool,
    ) -> bool {
        let _ = (producer_id, kind, codec, data, whole);
        false
    }
    /// Whether anybody looks at these pictures now. What nobody sees is not decoded; in a call of two the
    /// other side cannot be told to stop sending it.
    fn wants(&self, producer_id: &str) -> bool {
        let _ = producer_id;
        true
    }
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
