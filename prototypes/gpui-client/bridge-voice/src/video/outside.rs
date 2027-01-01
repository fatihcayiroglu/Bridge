//! Pictures written and read by the system of a phone (Android's MediaCodec, iOS's VideoToolbox). This crate has no
//! codec of its own there: it carries over RTP what the system wrote, and gives the system what came, put together
//! from its packets. Which codecs the system reads and writes is told once ([`set_codecs`]), before a call.

use std::{
    sync::{Arc, RwLock, atomic::AtomicBool},
    time::Duration,
};

use super::Codec;

/// What the system of this device reads and writes, in the order it would rather write them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Codecs {
    read: Vec<Codec>,
    write: Vec<Codec>,
}

static CODECS: RwLock<Codecs> = RwLock::new(Codecs {
    read: Vec::new(),
    write: Vec::new(),
});

/// Tells which codecs the system of this device reads and writes. `write` is in the order it would rather write
/// them in: a chip's H.264 first, where it has one.
pub fn set_codecs(read: &[Codec], write: &[Codec]) {
    let mut codecs = CODECS.write().unwrap_or_else(|e| e.into_inner());
    codecs.read = dedup(read);
    codecs.write = dedup(write);
}

fn dedup(list: &[Codec]) -> Vec<Codec> {
    let mut out = Vec::new();
    for one in list {
        if !out.contains(one) {
            out.push(*one);
        }
    }
    out
}

/// Whether the system reads this codec.
pub fn reads(codec: Codec) -> bool {
    CODECS
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .read
        .contains(&codec)
}

/// Whether the system writes this codec.
pub fn writes(codec: Codec) -> bool {
    CODECS
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .write
        .contains(&codec)
}

/// The codec to write in, among those that everybody in the room can show and that the system writes, as the
/// system would rather; `refused`: what it turned out not to write after all. With no list of the room (an older
/// server), VP8, which every client reads, where the system writes it. `None`: nothing would be seen.
pub fn best(common: &[Codec], refused: &[Codec]) -> Option<Codec> {
    let codecs = CODECS.read().unwrap_or_else(|e| e.into_inner());
    let usable = |one: &&Codec| !refused.contains(one);
    if common.is_empty() {
        return codecs
            .write
            .iter()
            .filter(usable)
            .find(|one| **one == Codec::Vp8)
            .copied();
    }
    codecs
        .write
        .iter()
        .filter(usable)
        .find(|one| common.contains(one))
        .copied()
}

/// A picture as the system wrote it: VP8 as libvpx writes it, H.264 in Annex B (start codes), with the parameter
/// sets before a picture that stands for itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Written {
    pub data: Vec<u8>,
    /// It stands for itself.
    pub whole: bool,
    /// Until the one after it.
    pub lasts: Duration,
}

/// Where pictures that the system wrote come from: a camera, or a screen.
pub trait WrittenSource: Send {
    /// The codec to write in from now on, and what asks for a picture that stands for itself (the source clears it
    /// once it wrote one). `false`: the system does not write this codec at this size.
    fn begin(&mut self, codec: Codec, whole: Arc<AtomicBool>) -> bool;
    /// Blocks until the next picture; `None` when the pictures have ended (the camera was stopped or taken).
    fn next_written(&mut self) -> Option<Written>;
    /// Waits for a picture or cancellation of this transport. A source that can wait indefinitely
    /// (a static screen) overrides this so codec renegotiation can retrieve it without a new frame.
    fn next_written_until(&mut self, stop: &AtomicBool) -> Option<Written> {
        if stop.load(std::sync::atomic::Ordering::Acquire) {
            None
        } else {
            self.next_written()
        }
    }
    /// The size of the pictures, in pixels.
    fn size(&self) -> (u32, u32);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One test: the list is the process's own.
    #[test]
    fn the_codec_written_is_one_everybody_reads_as_the_system_would_rather() {
        set_codecs(
            &[Codec::Vp8, Codec::H264, Codec::Vp8],
            &[Codec::H264, Codec::Vp8],
        );
        assert!(reads(Codec::Vp8) && reads(Codec::H264) && writes(Codec::H264));
        assert_eq!(best(&[Codec::Vp8, Codec::H264], &[]), Some(Codec::H264));
        assert_eq!(best(&[Codec::Vp8], &[]), Some(Codec::Vp8));
        assert_eq!(
            best(&[Codec::Vp8, Codec::H264], &[Codec::H264]),
            Some(Codec::Vp8)
        );
        assert_eq!(best(&[], &[]), Some(Codec::Vp8), "an older server: VP8");
        // An iPhone writes H.264 alone.
        set_codecs(&[Codec::H264], &[Codec::H264]);
        assert!(!reads(Codec::Vp8));
        assert_eq!(best(&[Codec::Vp8], &[]), None, "nobody would see it");
        assert_eq!(best(&[], &[]), None);
        assert_eq!(best(&[Codec::H264], &[]), Some(Codec::H264));
        set_codecs(&[], &[]);
        assert_eq!(best(&[Codec::Vp8, Codec::H264], &[]), None);
    }
}
