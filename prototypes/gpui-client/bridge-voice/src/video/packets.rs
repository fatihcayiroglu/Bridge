//! What the packets of a picture are, without reading the picture: whether it stands for itself, and how its
//! packets are put together. Needed wherever pictures are carried, also where the system of a phone reads them.

use bytes::Bytes;
use webrtc::rtp::{
    codecs::{h264::H264Packet, vp8::Vp8Packet},
    packetizer::Depacketizer,
};

use super::Codec;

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
