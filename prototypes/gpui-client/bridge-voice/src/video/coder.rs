//! One face for the ways to write and read pictures: libvpx, and the chip where there is one.

use std::time::{Duration, Instant};

use bytes::Bytes;
use webrtc::rtp::{
    codecs::{h264::H264Packet, vp8::Vp8Packet},
    packetizer::Depacketizer,
};

#[cfg(target_os = "macos")]
use super::videotoolbox;
use super::{
    Codec, I420Frame,
    codec::{EncodedFrame, EncoderConfig, Vp8Decoder, Vp8Encoder},
};
use crate::Result;

/// A picture as it is sent.
pub struct Written {
    pub frame: EncodedFrame,
    /// Until the one after it.
    pub lasts: Duration,
    /// How long it took to write.
    pub work: Duration,
}

/// Hears of every picture that was written, perhaps on another thread.
pub type Told = Box<dyn Fn(Written) + Send + Sync>;

pub struct Coder {
    of: Of,
    out: Option<Told>,
}

enum Of {
    Vp8(Vp8Encoder),
    #[cfg(target_os = "macos")]
    Chip(videotoolbox::Encoder),
}

impl Coder {
    /// H.264 only by a chip that is made for it: the processor does VP8 better.
    pub fn new(codec: Codec, config: EncoderConfig, out: Told) -> Result<Self> {
        match codec {
            Codec::Vp8 => Ok(Self {
                of: Of::Vp8(Vp8Encoder::new(config)?),
                out: Some(out),
            }),
            #[cfg(target_os = "macos")]
            Codec::H264 => {
                let format = videotoolbox::Format::H264;
                let mut chip = videotoolbox::Encoder::new(format, config, true)?;
                chip.flow(out);
                Ok(Self {
                    of: Of::Chip(chip),
                    out: None,
                })
            }
            #[cfg(not(target_os = "macos"))]
            Codec::H264 => Err(crate::VoiceError::Video(
                "no chip for H.264 is used here".into(),
            )),
        }
    }

    pub fn config(&self) -> EncoderConfig {
        match &self.of {
            Of::Vp8(one) => one.config(),
            #[cfg(target_os = "macos")]
            Of::Chip(one) => one.config(),
        }
    }

    /// Another rate, without a picture that stands for itself. `false`: that needs another encoder.
    pub fn retune(&mut self, to: EncoderConfig) -> bool {
        let now = self.config();
        if (now.width, now.height) != (to.width, to.height) {
            return false;
        }
        match &mut self.of {
            Of::Vp8(one) => one.retune(to.fps, to.bitrate_kbps).is_ok(),
            #[cfg(target_os = "macos")]
            Of::Chip(one) => {
                one.set_rate(to.fps, to.bitrate_kbps);
                true
            }
        }
    }

    /// Writes a picture and tells of it, now or soon.
    pub fn send(&mut self, frame: &I420Frame, key: bool, lasts: Duration) -> Result<()> {
        match &mut self.of {
            Of::Vp8(one) => {
                let began = Instant::now();
                for frame in one.encode(frame, key)? {
                    let work = began.elapsed();
                    if let Some(out) = &self.out {
                        out(Written { frame, lasts, work });
                    }
                }
                Ok(())
            }
            #[cfg(target_os = "macos")]
            Of::Chip(one) => one.send(frame, key, lasts),
        }
    }
}

pub enum Reader {
    Vp8(Vp8Decoder),
    #[cfg(target_os = "macos")]
    Chip(videotoolbox::Decoder),
}

impl Reader {
    pub fn new(codec: Codec) -> Result<Self> {
        match codec {
            Codec::Vp8 => Vp8Decoder::new().map(Self::Vp8),
            #[cfg(target_os = "macos")]
            Codec::H264 => {
                let format = videotoolbox::Format::H264;
                Ok(Self::Chip(videotoolbox::Decoder::new(format)))
            }
            #[cfg(not(target_os = "macos"))]
            Codec::H264 => Err(crate::VoiceError::Video("H.264 is not read here".into())),
        }
    }

    pub fn decode(&mut self, data: &[u8], arrived: Instant) -> Result<Vec<I420Frame>> {
        match self {
            Self::Vp8(one) => one.decode(data, arrived),
            #[cfg(target_os = "macos")]
            Self::Chip(one) => Ok(one.decode(data, arrived)?.into_iter().collect()),
        }
    }
}

/// Whether a picture stands for itself.
pub fn is_key(codec: Codec, data: &[u8]) -> bool {
    match codec {
        // The first bit of the first byte is clear.
        Codec::Vp8 => data.first().is_some_and(|b| b & 1 == 0),
        // A unit of the kind 5, after its start code. Those before it are short.
        Codec::H264 => data
            .windows(4)
            .any(|w| w[..3] == [0, 0, 1] && w[3] & 31 == 5),
    }
}

/// Puts the packets of either together.
pub enum Unpack {
    Vp8(Vp8Packet),
    H264(H264Packet),
}

impl Unpack {
    pub fn new(codec: Codec) -> Self {
        match codec {
            Codec::Vp8 => Self::Vp8(Vp8Packet::default()),
            Codec::H264 => Self::H264(H264Packet::default()),
        }
    }
}

impl Depacketizer for Unpack {
    fn depacketize(&mut self, b: &Bytes) -> std::result::Result<Bytes, webrtc::rtp::Error> {
        match self {
            Self::Vp8(one) => one.depacketize(b),
            Self::H264(one) => one.depacketize(b),
        }
    }

    fn is_partition_head(&self, b: &Bytes) -> bool {
        match self {
            Self::Vp8(one) => one.is_partition_head(b),
            Self::H264(one) => one.is_partition_head(b),
        }
    }

    fn is_partition_tail(&self, marker: bool, b: &Bytes) -> bool {
        match self {
            Self::Vp8(one) => one.is_partition_tail(marker, b),
            Self::H264(one) => one.is_partition_tail(marker, b),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::video::{PatternSource, read_marker};
    use webrtc::rtp::{codecs::h264::H264Payloader, packetizer::Payloader};

    #[test]
    fn a_picture_that_stands_for_itself_is_known() {
        assert!(is_key(Codec::Vp8, &[0x10, 0, 0]));
        assert!(!is_key(Codec::Vp8, &[0x11, 0, 0]));
        assert!(is_key(
            Codec::H264,
            &[0, 0, 0, 1, 0x67, 9, 0, 0, 0, 1, 0x65, 8]
        ));
        assert!(!is_key(Codec::H264, &[0, 0, 0, 1, 0x41, 9]));
        assert!(!is_key(Codec::H264, &[]));
    }

    /// A share whose quality changes keeps its encoder, and so its stream, for another rate of pictures or of bits;
    /// only another size needs an encoder anew (D17-04-08): what `rtc.rs` asks before it replaces one.
    #[test]
    fn another_quality_keeps_the_vp8_encoder_and_another_size_does_not() {
        let config = EncoderConfig {
            width: 640,
            height: 360,
            fps: 30,
            bitrate_kbps: 1500,
        };
        let out: Told = Box::new(|_| {});
        let mut coder = Coder::new(Codec::Vp8, config, out).unwrap();
        let slower = EncoderConfig {
            fps: 15,
            bitrate_kbps: 600,
            ..config
        };
        assert!(coder.retune(slower), "a lower quality is the same encoder");
        assert_eq!(coder.config(), slower);
        let larger = EncoderConfig {
            width: 1280,
            height: 720,
            ..slower
        };
        assert!(!coder.retune(larger), "another size begins anew");
        assert_eq!(
            coder.config(),
            slower,
            "and the one there is left as it was"
        );
    }

    /// Through the packets of the network and back, by the chip.
    #[test]
    fn h264_survives_the_packets() {
        let config = EncoderConfig {
            width: 640,
            height: 360,
            fps: 30,
            bitrate_kbps: 1500,
        };
        let (tell, told) = std::sync::mpsc::channel();
        let out: Told = Box::new(move |one| tell.send(one).unwrap());
        let Ok(mut coder) = Coder::new(Codec::H264, config, out) else {
            assert!(!Codec::H264.by_chip(), "it was promised");
            return;
        };
        let mut reader = Reader::new(Codec::H264).unwrap();
        let (mut cut, mut join) = (H264Payloader::default(), Unpack::new(Codec::H264));
        let source = PatternSource::new(640, 360, 30);
        for n in 0..8 {
            if n == 4 {
                let to = EncoderConfig {
                    bitrate_kbps: 900,
                    ..config
                };
                assert!(coder.retune(to), "no other encoder for another rate");
                assert_eq!(coder.config(), to);
            }
            let lasts = Duration::from_millis(33);
            coder.send(&source.render(n), n == 6, lasts).unwrap();
            let coded = told.recv_timeout(Duration::from_secs(5)).unwrap();
            assert!(coded.lasts == lasts && !coded.work.is_zero());
            {
                let one = coded.frame;
                assert_eq!(one.keyframe, n == 0 || n == 6);
                assert_eq!(is_key(Codec::H264, &one.data), one.keyframe);
                let packets = cut.payload(1200, &Bytes::from(one.data)).unwrap();
                let parts = packets.iter().map(|p| join.depacketize(p).unwrap());
                let whole: Vec<u8> = parts.flat_map(|part| part.to_vec()).collect();
                let seen = reader.decode(&whole, Instant::now()).unwrap();
                assert_eq!(read_marker(&seen[0]), Some(n));
            }
        }
    }
}
