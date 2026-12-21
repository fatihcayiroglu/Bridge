//! Audio endpoints. Frames are 20 ms of 48 kHz mono i16 (960 samples), Opus's native frame.
//! The production path will be OS devices (cpal: PipeWire/ALSA, WASAPI) with echo cancellation;
//! `ToneSource` and `MeterSink` are the verification endpoints used by the two-client evidence.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

pub const RATE: u32 = 48_000;
pub const FRAME: usize = 960;

pub trait AudioSource: Send + 'static {
    /// Fill one 20 ms frame.
    fn next_frame(&mut self, pcm: &mut [i16; FRAME]);
}

pub trait AudioSink: Send + Sync + 'static {
    /// One decoded frame from remote producer `peer`.
    fn on_frame(&self, peer: &str, pcm: &[i16]);
}

pub struct SilenceSource;

impl AudioSource for SilenceSource {
    fn next_frame(&mut self, pcm: &mut [i16; FRAME]) {
        pcm.fill(0);
    }
}

pub struct ToneSource {
    freq: f32,
    amplitude: f32,
    phase: f32,
}

impl ToneSource {
    pub fn new(freq_hz: f32, amplitude: f32) -> Self {
        Self {
            freq: freq_hz,
            amplitude,
            phase: 0.0,
        }
    }
}

impl AudioSource for ToneSource {
    fn next_frame(&mut self, pcm: &mut [i16; FRAME]) {
        for s in pcm.iter_mut() {
            self.phase = (self.phase + self.freq / RATE as f32).fract();
            *s = ((self.phase * std::f32::consts::TAU).sin() * self.amplitude) as i16;
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct PeerLevel {
    pub frames: u64,
    pub samples: u64,
    pub rms: f64,
    pub peak: i16,
    pub estimated_frequency_hz: f64,
    sum_sq: f64,
    zero_crossings: u64,
    last: i16,
}

/// Per-peer level meter with a zero-crossing frequency estimate (ignores the first 10 frames:
/// decoder warm-up and DTX).
#[derive(Default, Clone)]
pub struct MeterSink {
    peers: Arc<Mutex<HashMap<String, PeerLevel>>>,
}

impl MeterSink {
    pub fn snapshot(&self) -> HashMap<String, PeerLevel> {
        self.peers.lock().unwrap().clone()
    }
}

impl AudioSink for MeterSink {
    fn on_frame(&self, peer: &str, pcm: &[i16]) {
        let mut map = self.peers.lock().unwrap();
        let p = map.entry(peer.to_string()).or_default();
        p.frames += 1;
        if p.frames <= 10 {
            return;
        }
        for &s in pcm {
            p.samples += 1;
            p.sum_sq += (s as f64) * (s as f64);
            p.peak = p.peak.max(s.saturating_abs());
            if (s < 0) != (p.last < 0) {
                p.zero_crossings += 1;
            }
            p.last = s;
        }
        if p.samples > 0 {
            p.rms = (p.sum_sq / p.samples as f64).sqrt();
            p.estimated_frequency_hz =
                p.zero_crossings as f64 / 2.0 / (p.samples as f64 / RATE as f64);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn meter_measures_a_tone() {
        let mut src = ToneSource::new(660.0, 6000.0);
        let meter = MeterSink::default();
        let mut buf = [0i16; FRAME];
        for _ in 0..100 {
            src.next_frame(&mut buf);
            meter.on_frame("p1", &buf);
        }
        let p = &meter.snapshot()["p1"];
        assert_eq!(p.frames, 100);
        assert!(
            (p.estimated_frequency_hz - 660.0).abs() < 5.0,
            "{}",
            p.estimated_frequency_hz
        );
        assert!((p.rms - 6000.0 / 2f64.sqrt()).abs() < 50.0, "{}", p.rms);
        let mut silent = SilenceSource;
        silent.next_frame(&mut buf);
        assert!(buf.iter().all(|s| *s == 0));
    }
}
