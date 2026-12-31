//! Sound files read into 48 kHz mono: the voice messages that browsers and this client record, and the short sounds of
//! a server's soundboard. Kept apart from the devices, so that the phones' core reads them too (feature `decode`).

use std::io::Cursor;

use symphonia::core::{
    audio::sample::Sample,
    codecs::audio::{AudioDecoderOptions, well_known::CODEC_ID_OPUS},
    errors::Error as MediaError,
    formats::{FormatOptions, TrackType, probe::Hint},
    io::MediaSourceStream,
    meta::MetadataOptions,
};

use crate::{
    Result, VoiceError,
    audio::{FRAME, RATE},
};

/// The longest sound that is played; more would fill the memory.
const LONGEST_PLAYED: usize = 15 * 60 * RATE as usize;

fn media(what: &str, e: impl std::fmt::Display) -> VoiceError {
    VoiceError::Protocol(format!("{what}: {e}"))
}

/// Stateful linear resampler for mono f32.
#[derive(Debug)]
pub struct Resampler {
    step: f64,
    pos: f64,
    prev: f32,
}

impl Resampler {
    pub fn new(from_hz: u32, to_hz: u32) -> Self {
        Self {
            step: from_hz as f64 / to_hz as f64,
            pos: 0.0,
            prev: 0.0,
        }
    }
    /// Consume `input`, append resampled output. Index 0 is the last sample of the previous
    /// block, index k ≥ 1 is `input[k - 1]`; output is interpolated between neighbours.
    pub fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        let n = input.len();
        if n == 0 {
            return;
        }
        let prev = self.prev;
        let at = |k: usize| if k == 0 { prev } else { input[k - 1] };
        while self.pos + 1.0 <= n as f64 {
            let i = self.pos.floor() as usize;
            let frac = (self.pos - i as f64) as f32;
            let (a, b) = (at(i), at(i + 1));
            out.push(a + (b - a) * frac);
            self.pos += self.step;
        }
        self.pos -= n as f64;
        self.prev = input[n - 1];
    }
}

/// The sound of a file as 48 kHz mono, whatever its container and codec.
pub fn decode(file: Vec<u8>) -> Result<Vec<i16>> {
    let stream = MediaSourceStream::new(Box::new(Cursor::new(file)), Default::default());
    let mut format = symphonia::default::get_probe()
        .probe(
            &Hint::new(),
            stream,
            FormatOptions::default(),
            MetadataOptions::default(),
        )
        .map_err(|e| media("sound file", e))?;
    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| media("sound file", "no sound in it"))?;
    let (id, time_base) = (track.id, track.time_base);
    let params = track
        .codec_params
        .as_ref()
        .and_then(|params| params.audio())
        .cloned()
        .ok_or_else(|| media("sound file", "unknown codec"))?;
    let mut sound = Vec::new();
    if params.codec == CODEC_ID_OPUS {
        let mut decoder = opus::Decoder::new(RATE, opus::Channels::Mono)?;
        let head = params.extra_data.as_deref().unwrap_or_default();
        let skip = match head {
            [
                b'O',
                b'p',
                b'u',
                b's',
                b'H',
                b'e',
                b'a',
                b'd',
                _,
                _,
                low,
                high,
                ..,
            ] => u16::from_le_bytes([*low, *high]),
            _ => 0,
        };
        let mut pcm = [0i16; FRAME * 6];
        while let Some(packet) = next(format.as_mut())? {
            if packet.track_id != id {
                continue;
            }
            // One packet that cannot be read is not the end of a message.
            let Ok(samples) = decoder.decode(&packet.data, &mut pcm, false) else {
                continue;
            };
            let cut = time_base.map_or(0, |base| {
                packet.trim_end.get() * u64::from(base.numer.get()) * u64::from(RATE)
                    / u64::from(base.denom.get())
            });
            sound.extend_from_slice(&pcm[..samples.saturating_sub(cut as usize)]);
            within(sound.len())?;
        }
        sound.drain(..sound.len().min(skip.into()));
    } else {
        let mut decoder = symphonia::default::get_codecs()
            .make_audio_decoder(&params, &AudioDecoderOptions::default())
            .map_err(|e| media("sound file", e))?;
        let mut resampler: Option<(u32, Resampler)> = None;
        let (mut samples, mut mono, mut out) = (Vec::<f32>::new(), vec![], vec![]);
        while let Some(packet) = next(format.as_mut())? {
            if packet.track_id != id {
                continue;
            }
            let part = match decoder.decode(&packet) {
                Ok(part) => part,
                Err(MediaError::DecodeError(_)) => continue,
                Err(e) => return Err(media("sound file", e)),
            };
            let (rate, channels) = (part.spec().rate(), part.spec().channels().count().max(1));
            samples.resize(part.samples_interleaved(), f32::MID);
            part.copy_to_slice_interleaved(&mut samples);
            mono.clear();
            mono.extend(
                samples
                    .chunks_exact(channels)
                    .map(|frame| frame.iter().sum::<f32>() / channels as f32),
            );
            if resampler.as_ref().is_none_or(|(from, _)| *from != rate) {
                resampler = Some((rate, Resampler::new(rate, RATE)));
            }
            out.clear();
            if let Some((_, resampler)) = &mut resampler {
                resampler.process(&mono, &mut out);
            }
            sound.extend(out.iter().map(|s| (s.clamp(-1.0, 1.0) * 32767.0) as i16));
            within(sound.len())?;
        }
    }
    if sound.is_empty() {
        return Err(media("sound file", "no sound in it"));
    }
    Ok(sound)
}

fn next(
    format: &mut dyn symphonia::core::formats::FormatReader,
) -> Result<Option<symphonia::core::packet::Packet>> {
    match format.next_packet() {
        Ok(packet) => Ok(packet),
        // A recording that was cut off is played as far as it goes.
        Err(MediaError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => Ok(None),
        Err(e) => Err(media("sound file", e)),
    }
}

fn within(samples: usize) -> Result<()> {
    if samples > LONGEST_PLAYED {
        return Err(media("sound file", "too long"));
    }
    Ok(())
}

/// The sounds of the soundboard that every client makes itself (`bridge-sound:…`, server/lib/soundboardCatalog.ts):
/// a few falling notes each, 48 kHz mono. `None` for a name that is not one of them.
pub fn built_in(name: &str) -> Option<Vec<i16>> {
    let tones: &[f64] = match name {
        "chime" => &[523., 659., 784.],
        "pop" => &[740., 420.],
        "drum" => &[150., 90.],
        "notify" => &[660., 880.],
        _ => return None,
    };
    const EACH: usize = RATE as usize * 9 / 100;
    let sample = |at: usize| {
        let fading = 1. - (at % EACH) as f64 / EACH as f64;
        let turns = tones[at / EACH] * at as f64 / f64::from(RATE);
        ((turns * std::f64::consts::TAU).sin() * fading * 0.28 * 32767.).round() as i16
    };
    Some((0..tones.len() * EACH).map(sample).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sounds_every_client_makes_are_its_own_and_others_are_none() {
        let chime = built_in("chime").expect("chime");
        assert_eq!(
            chime.len(),
            3 * RATE as usize * 9 / 100,
            "three notes of 90 ms"
        );
        assert!(
            chime.iter().any(|s| s.unsigned_abs() > 8_000),
            "it can be heard"
        );
        assert!(
            chime.iter().all(|s| s.unsigned_abs() <= 9_200),
            "and it is not loud"
        );
        for name in ["pop", "drum", "notify"] {
            assert_eq!(
                built_in(name).map(|s| s.len()),
                Some(2 * RATE as usize * 9 / 100)
            );
        }
        assert_eq!(built_in("../../etc/passwd"), None);
        assert_eq!(built_in(""), None);
    }

    #[test]
    fn what_is_not_a_sound_file_is_refused_and_a_wave_file_is_read_at_48_khz() {
        assert!(decode(b"no sound here at all".to_vec()).is_err());
        assert!(decode(vec![]).is_err());
        // One second of a 440 Hz tone at 16 kHz, in a plain wave file.
        let rate = 16_000u32;
        let pcm: Vec<i16> = (0..rate)
            .map(|i| {
                ((f64::from(i) * 440. / f64::from(rate) * std::f64::consts::TAU).sin() * 12_000.)
                    as i16
            })
            .collect();
        let mut file = Vec::new();
        let data = (pcm.len() * 2) as u32;
        file.extend_from_slice(b"RIFF");
        file.extend_from_slice(&(36 + data).to_le_bytes());
        file.extend_from_slice(b"WAVEfmt ");
        file.extend_from_slice(&16u32.to_le_bytes());
        file.extend_from_slice(&1u16.to_le_bytes());
        file.extend_from_slice(&1u16.to_le_bytes());
        file.extend_from_slice(&rate.to_le_bytes());
        file.extend_from_slice(&(rate * 2).to_le_bytes());
        file.extend_from_slice(&2u16.to_le_bytes());
        file.extend_from_slice(&16u16.to_le_bytes());
        file.extend_from_slice(b"data");
        file.extend_from_slice(&data.to_le_bytes());
        for s in &pcm {
            file.extend_from_slice(&s.to_le_bytes());
        }
        let sound = decode(file).expect("a wave file");
        assert!(
            sound.len().abs_diff(RATE as usize) < FRAME,
            "one second, now 48 kHz: {}",
            sound.len()
        );
        let crossings = sound
            .windows(2)
            .filter(|w| (w[0] < 0) != (w[1] < 0))
            .count();
        let hertz = crossings as f64 / 2.0;
        assert!((hertz - 440.).abs() < 15., "the same tone: {hertz} Hz");
    }
}
