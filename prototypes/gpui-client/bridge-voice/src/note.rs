//! Voice messages: recorded from a microphone into Ogg Opus, and played from whatever a browser or
//! this client recorded. The same reader opens the short sounds of a server's soundboard.

use std::{
    io::Cursor,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering},
    },
    thread::JoinHandle,
    time::{Duration, Instant},
};

use symphonia::core::{
    audio::sample::Sample,
    codecs::audio::{AudioDecoderOptions, well_known::CODEC_ID_OPUS},
    errors::Error as MediaError,
    formats::{FormatOptions, TrackType, probe::Hint},
    io::MediaSourceStream,
    meta::MetadataOptions,
};

use crate::{
    AudioSink, AudioSource, Result, VoiceError,
    audio::{FRAME, RATE},
    devices::Resampler,
    keep_time::keep_time,
};

/// The longest message that is recorded, as in the browser.
pub const LONGEST: Duration = Duration::from_secs(5 * 60);
/// The longest one that is played; more would fill the memory.
const LONGEST_PLAYED: usize = 15 * 60 * RATE as usize;
/// Bars of a waveform (`WAVEFORM_MAX_BARS` of the server).
pub const BARS: usize = 64;
const TICK: Duration = Duration::from_millis(20);
const BITRATE: i32 = 32_000;
/// One page of the file holds a second of sound.
const PACKETS_A_PAGE: usize = 50;

fn media(what: &str, e: impl std::fmt::Display) -> VoiceError {
    VoiceError::Protocol(format!("{what}: {e}"))
}

// ── the file ─────────────────────────────────────────────────────────────────────────────────

/// A finished message, ready to be sent.
#[derive(Debug, Clone, PartialEq)]
pub struct Recording {
    /// Ogg Opus (RFC 7845).
    pub file: Vec<u8>,
    pub length: Duration,
    /// The loudest sample of each part, 0 to 255.
    pub bars: Vec<u8>,
}

/// Pages of one Ogg stream (RFC 3533).
struct Ogg {
    file: Vec<u8>,
    pages: u32,
    lacing: Vec<u8>,
    body: Vec<u8>,
    packets: usize,
}

/// The only stream of its file.
const STREAM: u32 = 1;
const FIRST_PAGE: u8 = 2;
const LAST_PAGE: u8 = 4;

impl Ogg {
    fn put(&mut self, packet: &[u8], position: u64) {
        let lacing = packet.len() / 255 + 1;
        if self.packets == PACKETS_A_PAGE || self.lacing.len() + lacing > 255 {
            self.page(position, 0);
        }
        self.lacing.extend(std::iter::repeat_n(255, lacing - 1));
        self.lacing.push((packet.len() % 255) as u8);
        self.body.extend_from_slice(packet);
        self.packets += 1;
    }

    /// Writes what is waiting. `position` is where its last packet ends.
    fn page(&mut self, position: u64, kind: u8) {
        let start = self.file.len();
        self.file.extend_from_slice(b"OggS\0");
        self.file.push(kind);
        self.file.extend_from_slice(&position.to_le_bytes());
        self.file.extend_from_slice(&STREAM.to_le_bytes());
        self.file.extend_from_slice(&self.pages.to_le_bytes());
        self.file.extend_from_slice(&[0; 4]);
        self.file.push(self.lacing.len() as u8);
        self.file.append(&mut self.lacing);
        self.file.append(&mut self.body);
        let sum = checksum(&self.file[start..]);
        self.file[start + 22..start + 26].copy_from_slice(&sum.to_le_bytes());
        self.pages += 1;
        self.packets = 0;
    }
}

/// CRC-32 of an Ogg page: polynomial 04c11db7, nothing reflected.
fn checksum(page: &[u8]) -> u32 {
    page.iter().fold(0, |sum, byte| {
        (0..8).fold(sum ^ u32::from(*byte) << 24, |sum, _| {
            sum << 1 ^ if sum >> 31 == 1 { 0x04c1_1db7 } else { 0 }
        })
    })
}

struct Writer {
    encoder: opus::Encoder,
    ogg: Ogg,
    /// Samples the decoder has to drop at the start.
    skip: u64,
    levels: Vec<i16>,
}

impl Writer {
    fn new() -> Result<Self> {
        let mut encoder = opus::Encoder::new(RATE, opus::Channels::Mono, opus::Application::Voip)?;
        encoder.set_bitrate(opus::Bitrate::Bits(BITRATE))?;
        let skip = encoder.get_lookahead()?.max(0) as u16;
        let mut ogg = Ogg {
            file: vec![],
            pages: 0,
            lacing: vec![],
            body: vec![],
            packets: 0,
        };
        let mut head = b"OpusHead\x01\x01".to_vec();
        head.extend_from_slice(&skip.to_le_bytes());
        head.extend_from_slice(&RATE.to_le_bytes());
        head.extend_from_slice(&[0; 3]);
        ogg.put(&head, 0);
        ogg.page(0, FIRST_PAGE);
        let mut tags = b"OpusTags".to_vec();
        tags.extend_from_slice(&6u32.to_le_bytes());
        tags.extend_from_slice(b"bridge");
        tags.extend_from_slice(&0u32.to_le_bytes());
        ogg.put(&tags, 0);
        ogg.page(0, 0);
        Ok(Self {
            encoder,
            ogg,
            skip: skip.into(),
            levels: vec![],
        })
    }

    fn encode(&mut self, pcm: &[i16; FRAME], position: u64) -> Result<()> {
        let packet = self.encoder.encode_vec(pcm, 1275)?;
        self.ogg.put(&packet, position);
        Ok(())
    }

    fn push(&mut self, pcm: &[i16; FRAME]) -> Result<()> {
        let before = (self.levels.len() * FRAME) as u64;
        self.encode(pcm, before)?;
        let peak = pcm.iter().map(|s| s.saturating_abs()).max();
        self.levels.push(peak.unwrap_or(0));
        Ok(())
    }

    fn finish(mut self) -> Result<Recording> {
        // The encoder is late by `skip` samples; one more frame brings out the last of them.
        let samples = (self.levels.len() * FRAME) as u64;
        self.encode(&[0; FRAME], samples)?;
        self.ogg.page(self.skip + samples, LAST_PAGE);
        Ok(Recording {
            file: self.ogg.file,
            length: TICK * self.levels.len() as u32,
            bars: bars(&self.levels),
        })
    }
}

fn bars(levels: &[i16]) -> Vec<u8> {
    let count = levels.len().min(BARS);
    (0..count)
        .map(|bar| {
            let part = &levels[bar * levels.len() / count..(bar + 1) * levels.len() / count];
            let peak = part.iter().max().copied().unwrap_or(0);
            (i32::from(peak) * 255 / i32::from(i16::MAX)) as u8
        })
        .collect()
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

// ── recording ────────────────────────────────────────────────────────────────────────────────

#[derive(Default)]
struct Heard {
    frames: AtomicU32,
    peak: AtomicU32,
}

/// Records until it is finished, dropped, or [`LONGEST`] is reached.
pub struct Recorder {
    stop: Arc<AtomicBool>,
    heard: Arc<Heard>,
    thread: Option<JoinHandle<Result<Recording>>>,
}

impl Recorder {
    pub fn start(mut source: impl AudioSource) -> Result<Self> {
        let mut writer = Writer::new()?;
        let stop = Arc::new(AtomicBool::new(false));
        let heard = Arc::new(Heard::default());
        let (stopped, progress) = (stop.clone(), heard.clone());
        let thread = std::thread::Builder::new()
            .name("bridge-voice-note".into())
            .spawn(move || {
                keep_time();
                let mut pcm = [0i16; FRAME];
                let mut due = Instant::now();
                let most = (LONGEST.as_millis() / TICK.as_millis()) as usize;
                while !stopped.load(Ordering::Relaxed) && writer.levels.len() < most {
                    source.next_frame(&mut pcm);
                    writer.push(&pcm)?;
                    let peak = writer.levels.last().copied().unwrap_or(0);
                    progress.peak.store(peak as u32, Ordering::Relaxed);
                    progress.frames.fetch_add(1, Ordering::Relaxed);
                    due += TICK;
                    std::thread::sleep(due.saturating_duration_since(Instant::now()));
                }
                // The microphone is closed before the file is written.
                drop(source);
                writer.finish()
            })
            .map_err(|e| VoiceError::Device(e.to_string()))?;
        Ok(Self {
            stop,
            heard,
            thread: Some(thread),
        })
    }

    pub fn length(&self) -> Duration {
        TICK * self.heard.frames.load(Ordering::Relaxed)
    }

    /// How loud it is now, 0 to 1.
    pub fn level(&self) -> f32 {
        self.heard.peak.load(Ordering::Relaxed) as f32 / f32::from(i16::MAX)
    }

    /// Nothing more is recorded: [`LONGEST`] is reached, or it failed.
    pub fn full(&self) -> bool {
        self.thread.as_ref().is_none_or(JoinHandle::is_finished)
    }

    /// Blocks for a moment.
    pub fn finish(mut self) -> Result<Recording> {
        self.stop.store(true, Ordering::Relaxed);
        let thread = self.thread.take();
        let ended = thread.and_then(|thread| thread.join().ok());
        ended.unwrap_or_else(|| Err(VoiceError::Device("recording ended early".into())))
    }
}

impl Drop for Recorder {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

// ── playing ──────────────────────────────────────────────────────────────────────────────────

/// Plays a decoded sound; dropping it ends the sound.
pub struct Player {
    stop: Arc<AtomicBool>,
    at: Arc<AtomicUsize>,
    thread: JoinHandle<()>,
}

/// What the speaker has ready before it is heard, so that a late wake is not.
const AHEAD: u32 = 3;

impl Player {
    pub fn start(
        sound: Arc<Vec<i16>>,
        from: Duration,
        speaker: Arc<dyn AudioSink>,
    ) -> Result<Self> {
        let start = (from.as_millis() as usize * RATE as usize / 1000).min(sound.len());
        let stop = Arc::new(AtomicBool::new(false));
        let at = Arc::new(AtomicUsize::new(start));
        let (stopped, position) = (stop.clone(), at.clone());
        let thread = std::thread::Builder::new()
            .name("bridge-voice-play".into())
            .spawn(move || {
                keep_time();
                let mut due = Instant::now();
                for (frame, pcm) in sound[start..].chunks(FRAME).enumerate() {
                    if stopped.load(Ordering::Relaxed) {
                        return;
                    }
                    let mut full = [0i16; FRAME];
                    full[..pcm.len()].copy_from_slice(pcm);
                    speaker.on_frame("note", &full);
                    position.fetch_add(pcm.len(), Ordering::Relaxed);
                    if frame as u32 >= AHEAD {
                        due += TICK;
                        std::thread::sleep(due.saturating_duration_since(Instant::now()));
                    }
                }
                // The speaker still has the last frames.
                std::thread::sleep(TICK * (AHEAD + 7));
            })
            .map_err(|e| VoiceError::Device(e.to_string()))?;
        Ok(Self { stop, at, thread })
    }

    pub fn position(&self) -> Duration {
        length(self.at.load(Ordering::Relaxed))
    }

    pub fn ended(&self) -> bool {
        self.thread.is_finished()
    }
}

impl Drop for Player {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

pub fn length(samples: usize) -> Duration {
    Duration::from_millis(samples as u64 * 1000 / u64::from(RATE))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{MeterSink, ToneSource};

    fn tone(frames: usize) -> Recording {
        let mut writer = Writer::new().unwrap();
        let mut source = ToneSource::new(440.0, 8000.0);
        let mut pcm = [0; FRAME];
        for _ in 0..frames {
            source.next_frame(&mut pcm);
            writer.push(&pcm).unwrap();
        }
        writer.finish().unwrap()
    }

    fn hertz(sound: &[i16]) -> f64 {
        let crossings = sound
            .windows(2)
            .filter(|w| (w[0] < 0) != (w[1] < 0))
            .count();
        crossings as f64 / 2.0 / (sound.len() as f64 / f64::from(RATE))
    }

    #[test]
    fn what_was_recorded_is_what_is_heard() {
        let note = tone(173);
        assert_eq!(note.length, Duration::from_millis(3460));
        assert_eq!(note.bars.len(), BARS);
        assert!(note.bars.iter().all(|bar| (55..70).contains(bar)));
        let sound = decode(note.file).unwrap();
        assert_eq!(sound.len(), 173 * FRAME);
        assert!((hertz(&sound) - 440.0).abs() < 3.0, "{}", hertz(&sound));
    }

    #[test]
    fn a_recording_without_a_second_of_sound_is_whole_too() {
        for frames in [1, 49, 50, 51] {
            let note = tone(frames);
            assert_eq!(note.bars.len(), frames.min(BARS));
            assert_eq!(decode(note.file).unwrap().len(), frames * FRAME);
        }
    }

    #[test]
    fn every_page_has_its_checksum() {
        let note = tone(60);
        let mut rest = note.file.as_slice();
        let mut pages = 0;
        while !rest.is_empty() {
            assert_eq!(&rest[..4], b"OggS");
            let lacing = usize::from(rest[26]);
            let body: usize = rest[27..27 + lacing].iter().map(|b| usize::from(*b)).sum();
            let (page, after) = rest.split_at(27 + lacing + body);
            let mut page = page.to_vec();
            let sum = u32::from_le_bytes(page[22..26].try_into().unwrap());
            page[22..26].fill(0);
            assert_eq!(checksum(&page), sum);
            rest = after;
            pages += 1;
        }
        assert_eq!(pages, 4);
    }

    #[test]
    fn what_is_no_sound_is_refused() {
        assert!(decode(vec![]).is_err());
        assert!(decode(b"<!doctype html>".repeat(40)).is_err());
        let cut = tone(120).file;
        let half = decode(cut[..cut.len() / 2].to_vec()).unwrap();
        assert!(half.len() < 120 * FRAME);
    }

    #[test]
    fn another_rate_and_two_channels_are_heard_alike() {
        let mut wav = b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x02\0".to_vec();
        wav.extend_from_slice(&44_100u32.to_le_bytes());
        wav.extend_from_slice(&(44_100u32 * 4).to_le_bytes());
        wav.extend_from_slice(&[4, 0, 16, 0]);
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&(44_100u32 * 4).to_le_bytes());
        for n in 0..44_100 {
            let s = (f64::from(n) * 330.0 * std::f64::consts::TAU / 44_100.0).sin() * 9000.0;
            wav.extend_from_slice(&(s as i16).to_le_bytes());
            wav.extend_from_slice(&(s as i16).to_le_bytes());
        }
        let size = wav.len() as u32 - 8;
        wav[4..8].copy_from_slice(&size.to_le_bytes());
        let sound = decode(wav).unwrap();
        assert!((47_900..=48_000).contains(&sound.len()), "{}", sound.len());
        assert!((hertz(&sound) - 330.0).abs() < 3.0);
    }

    #[test]
    fn what_a_browser_recorded_is_heard() {
        // 1.5 s of 440 Hz from the MediaRecorder of Chromium.
        let webm = include_bytes!("../tests/fixtures/browser-note.webm");
        let mp4 = include_bytes!("../tests/fixtures/browser-note.m4a");
        for file in [webm.as_slice(), mp4.as_slice()] {
            let sound = decode(file.to_vec()).unwrap();
            let long = length(sound.len()).as_millis();
            assert!((1300..=1700).contains(&long), "{long}");
            // What the encoder makes of the abrupt start is no tone yet.
            let tone = hertz(&sound[RATE as usize / 5..]);
            assert!((tone - 440.0).abs() < 3.0, "{tone}");
        }
    }

    #[test]
    fn a_recorder_and_a_player_keep_the_time_of_the_wall() {
        let recorder = Recorder::start(ToneSource::new(440.0, 8000.0)).unwrap();
        std::thread::sleep(Duration::from_millis(400));
        assert!(!recorder.full());
        assert!((0.2..0.3).contains(&recorder.level()));
        let note = recorder.finish().unwrap();
        let long = note.length.as_millis();
        assert!((300..=700).contains(&long), "{long}");

        let meter = MeterSink::default();
        let sound = Arc::new(decode(note.file).unwrap());
        let half = note.length / 2;
        let player = Player::start(sound.clone(), half, Arc::new(meter.clone())).unwrap();
        assert!(player.position() >= half);
        let begun = Instant::now();
        while !player.ended() && begun.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(TICK);
        }
        assert!(player.ended());
        assert_eq!(player.position(), length(sound.len()));
        let frames = meter.snapshot()["note"].frames as usize;
        assert!((frames * FRAME).abs_diff(sound.len() / 2) <= 2 * FRAME);
    }
}
