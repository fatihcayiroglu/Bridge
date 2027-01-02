//! How much this computer encodes, measured once in a few hundredths of a second.

use std::sync::OnceLock;

use super::Codec;

/// Points a second, for each way to encode; `None`: not known, or not possible.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Speeds {
    pub vp8: Option<f64>,
    /// H.264, where there is a chip for it and everybody can show it.
    pub chip: Option<f64>,
}

static KNOWN: OnceLock<Speeds> = OnceLock::new();

impl Speeds {
    /// What was measured, without waiting for it, for a room in which this can be sent.
    pub fn known(would_send: Codec) -> Self {
        let mut known = KNOWN.get().copied().unwrap_or_default();
        known.chip = known.chip.filter(|_| would_send == Codec::H264);
        known
    }

    /// Whether the processor was measured faster here than the chip, for the same pictures.
    pub fn processor_faster() -> bool {
        matches!(KNOWN.get(), Some(Speeds { vp8: Some(vp8), chip: Some(chip) }) if vp8 > chip)
    }

    pub fn measure() {
        #[cfg(vp8_codec)]
        KNOWN.get_or_init(|| Self {
            vp8: vp8(),
            chip: chip(),
        });
    }

    /// What pictures of this size are written in.
    pub fn codec(&self, size: (u32, u32)) -> Codec {
        match self.chip {
            Some(_) => Codec::H264.for_size(size),
            None => Codec::Vp8,
        }
    }

    pub fn at(&self, size: (u32, u32)) -> Option<f64> {
        match self.codec(size) {
            Codec::Vp8 => self.vp8,
            Codec::H264 => self.chip,
        }
    }
}

/// The time grows with the points, from 720p to 8K (examples/codec_probe.rs).
#[cfg(vp8_codec)]
fn vp8() -> Option<f64> {
    let config = super::EncoderConfig {
        width: 1280,
        height: 720,
        fps: 30,
        bitrate_kbps: 2500,
    };
    let source = super::PatternSource::new(config.width, config.height, config.fps);
    let pictures = [0, 1, 2].map(|n| source.render(n));
    let mut encoder = super::Vp8Encoder::new(config).ok()?;
    let mut took = vec![];
    for picture in pictures.iter().cycle().take(13) {
        let began = std::time::Instant::now();
        encoder.encode(picture, false).ok()?;
        took.push(began.elapsed());
    }
    // The first one stands for itself and takes longer; and something else may have come between.
    took.remove(0);
    took.sort();
    let middle = took[took.len() / 2].as_secs_f64().max(1e-6);
    Some(f64::from(config.width * config.height) / middle)
}

/// As it is used: several pictures on their way. Smaller ones are slower for their size than these.
#[cfg(vp8_codec)]
fn chip() -> Option<f64> {
    use super::coder::{Coder, Written};
    use std::time::{Duration, Instant};
    if !Codec::H264.by_chip() {
        return None;
    }
    let config = super::EncoderConfig {
        width: 1920,
        height: 1080,
        fps: 60,
        bitrate_kbps: 4000,
    };
    let source = super::PatternSource::new(config.width, config.height, config.fps);
    let pictures = [0, 1, 2].map(|n| source.render(n));
    let (tell, told) = std::sync::mpsc::channel();
    let out = Box::new(move |_: Written| {
        let _ = tell.send(Instant::now());
    });
    let mut coder = Coder::new(Codec::H264, config, out).ok()?;
    let lasts = Duration::from_millis(16);
    for picture in pictures.iter().cycle().take(16) {
        coder.send(picture, false, lasts).ok()?;
    }
    drop(coder);
    let mut at: Vec<_> = told.try_iter().collect();
    // The first ones wait for the chip to wake up.
    let at = at.split_off(4.min(at.len()));
    let took = at.last()?.duration_since(*at.first()?).as_secs_f64();
    let points = f64::from(config.width * config.height) * (at.len() - 1) as f64;
    (took > 0.).then(|| points / took)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn without_a_chip_pictures_are_written_in_vp8_by_the_processor() {
        let soft = Speeds {
            vp8: Some(30e6),
            chip: None,
        };
        assert_eq!(soft.codec((1920, 1080)), Codec::Vp8);
        assert_eq!(soft.at((1920, 1080)), Some(30e6));
        // Nothing measured at all is still VP8, with no speed claimed.
        assert_eq!(Speeds::default().codec((1280, 720)), Codec::Vp8);
        assert_eq!(Speeds::default().at((1280, 720)), None);
    }

    #[test]
    fn a_chip_writes_h264_up_to_what_it_takes_and_vp8_beyond() {
        let chip = Speeds {
            vp8: Some(30e6),
            chip: Some(400e6),
        };
        assert_eq!(chip.codec((3840, 2160)), Codec::H264);
        assert_eq!(chip.at((3840, 2160)), Some(400e6));
        // 8K is more than H.264 levels allow: the processor's VP8 takes it.
        assert_eq!(chip.codec((7680, 4320)), Codec::Vp8);
        assert_eq!(chip.at((7680, 4320)), Some(30e6));
    }

    #[test]
    fn a_room_that_cannot_show_h264_gets_no_chip() {
        // What was measured here is not known in a test, so only the rule is: the chip is never offered for VP8.
        assert_eq!(Speeds::known(Codec::Vp8).chip, None);
    }
}
