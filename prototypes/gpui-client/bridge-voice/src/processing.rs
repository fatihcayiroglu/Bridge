//! Echo cancelling, noise suppression and automatic gain of the microphone (D15-04-12, D14-03-03).
//!
//! The algorithms are WebRTC's own (AEC3, its noise suppressor, the high-pass filter AEC3 needs and its gain controller
//! AGC2), as browsers run them under `echoCancellation`, `noiseSuppression` and `autoGainControl`, through `sonora`, a port of them to Rust (BSD-3-Clause, like
//! WebRTC). Nothing here is tuned by us: the defaults are WebRTC's.
//!
//! The echo canceller is told what the speaker played ([`Processing::render`]) and then cleans each 20 ms frame of the
//! microphone ([`Processing::capture`]) in place. Both run on the thread that encodes the microphone, never in a device
//! callback: a frame is worked through in two blocks of 10 ms, as WebRTC does, so nothing waits for more sound. What is
//! sent comes out later than without the filters, by 7 ms with the noise suppressor, 9 ms with the echo canceller and
//! 15 ms with both, as measured by `processing_adds_a_few_milliseconds_of_delay`; with both off nothing is delayed.
//! Both together take about 0.35 ms of a 20 ms frame on one core (`processing_costs_a_small_part_of_each_frame`).
//!
//! The gain controller brings a quiet or a loud voice to the same level and stops it at a limiter, in the digital
//! signal only: the volume of the system's microphone is never changed.

use sonora::config::{
    AdaptiveDigital, EchoCanceller, GainController2, NoiseSuppression, NoiseSuppressionLevel,
};
use sonora::{AudioProcessing, Config, StreamConfig};

use crate::audio::{FRAME, RATE};

/// 10 ms at 48 kHz: the block WebRTC's processing works on.
pub const BLOCK: usize = RATE as usize / 100;

/// Which filters clean the microphone. All are on unless the person turns them off, as in browsers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Filters {
    pub echo: bool,
    pub noise: bool,
    /// The automatic gain: the same level for a quiet and a loud voice.
    pub gain: bool,
}

impl Default for Filters {
    fn default() -> Self {
        Self {
            echo: true,
            noise: true,
            gain: true,
        }
    }
}

impl Filters {
    pub const OFF: Self = Self {
        echo: false,
        noise: false,
        gain: false,
    };

    pub fn any(self) -> bool {
        self.echo || self.noise || self.gain
    }
}

fn config(filters: Filters) -> Config {
    Config {
        echo_canceller: filters.echo.then(EchoCanceller::default),
        noise_suppression: filters.noise.then_some(NoiseSuppression {
            level: NoiseSuppressionLevel::Moderate,
            analyze_linear_aec_output_when_available: true,
        }),
        // WebRTC's own adaptive digital gain and limiter, as browsers run them; the input volume controller would
        // change the system's microphone volume, which is the person's.
        gain_controller2: filters.gain.then(|| GainController2 {
            input_volume_controller: false,
            adaptive_digital: Some(AdaptiveDigital::default()),
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// The processing of one microphone: one 48 kHz mono stream in, the speaker's sound as the echo's reference.
pub struct Processing {
    apm: AudioProcessing,
    filters: Filters,
    /// What the speaker played that does not fill a block yet.
    played: Vec<f32>,
    block: [f32; BLOCK],
    unused: [f32; BLOCK],
}

impl Processing {
    pub fn new(filters: Filters) -> Self {
        let stream = StreamConfig::new(RATE, 1);
        Self {
            apm: AudioProcessing::builder()
                .config(config(filters))
                .capture_config(stream)
                .render_config(stream)
                .build(),
            filters,
            played: Vec::with_capacity(BLOCK),
            block: [0.0; BLOCK],
            unused: [0.0; BLOCK],
        }
    }

    pub fn filters(&self) -> Filters {
        self.filters
    }

    /// Changes the filters between two frames. What the echo canceller learnt of the room is kept for as long as it
    /// stays on.
    pub fn set(&mut self, filters: Filters) {
        if filters != self.filters {
            self.apm.apply_config(config(filters));
            self.filters = filters;
            if !filters.echo {
                self.played.clear();
            }
        }
    }

    /// What the speaker played, 48 kHz mono, in the order it was played. Without the echo canceller it is not needed.
    pub fn render(&mut self, played: &[f32]) {
        if !self.filters.echo {
            return;
        }
        for &sample in played {
            self.played.push(sample);
            if self.played.len() == BLOCK {
                let _ = self
                    .apm
                    .process_render_f32(&[&self.played[..]], &mut [&mut self.unused[..]]);
                self.played.clear();
            }
        }
    }

    /// Cleans one 20 ms frame of the microphone in place (samples in -1..1).
    pub fn capture(&mut self, frame: &mut [f32; FRAME]) {
        if !self.filters.any() {
            return;
        }
        for chunk in frame.as_chunks_mut::<BLOCK>().0 {
            self.block.copy_from_slice(chunk);
            // The formats are fixed and valid, so this cannot fail; were it to, the frame is sent as it was captured.
            let _ = self
                .apm
                .process_capture_f32(&[&self.block[..]], &mut [&mut chunk[..]]);
        }
    }

    /// How much of the echo the canceller takes away, in dB, once it has measured it.
    pub fn echo_reduction_db(&self) -> Option<f64> {
        self.apm.statistics().echo_return_loss_enhancement
    }

    /// The delay between the speaker and the microphone that the echo canceller found, in milliseconds.
    pub fn echo_delay_ms(&self) -> Option<i32> {
        self.apm.statistics().delay_ms
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    /// A voice-like signal: a few harmonics whose pitch and loudness move, as a talker's do (deterministic).
    struct Talker {
        t: f64,
        pitch: f64,
        seed: u32,
    }

    impl Talker {
        fn new(pitch: f64, seed: u32) -> Self {
            Self {
                t: 0.0,
                pitch,
                seed,
            }
        }

        fn noise(&mut self) -> f32 {
            self.seed ^= self.seed << 13;
            self.seed ^= self.seed >> 17;
            self.seed ^= self.seed << 5;
            (self.seed as f32 / u32::MAX as f32) * 2.0 - 1.0
        }

        fn next(&mut self) -> f32 {
            self.t += 1.0 / RATE as f64;
            let f = self.pitch * (1.0 + 0.15 * (self.t * 2.3).sin());
            // Syllables: loud for a while, then a pause.
            let envelope = (0.5 + 0.5 * (self.t * 2.0 * std::f64::consts::PI * 3.0).sin()).powi(2);
            let mut s = 0.0;
            for h in 1..=6 {
                s += (self.t * f * h as f64 * std::f64::consts::TAU).sin() / h as f64;
            }
            (s * 0.25 * envelope) as f32 + self.noise() * 0.01 * envelope as f32
        }
    }

    fn energy(s: &[f32]) -> f64 {
        s.iter().map(|x| (*x as f64).powi(2)).sum::<f64>() / s.len().max(1) as f64
    }

    fn db(ratio: f64) -> f64 {
        10.0 * ratio.log10()
    }

    /// The room: what the microphone hears of the speaker, later and softer, with a short reverberation.
    struct Room {
        line: Vec<f32>,
        at: usize,
    }

    impl Room {
        const DELAY: usize = RATE as usize * 60 / 1000;

        fn new() -> Self {
            Self {
                line: vec![0.0; Self::DELAY + 2_400],
                at: 0,
            }
        }

        fn echo_of(&mut self, played: f32) -> f32 {
            let n = self.line.len();
            self.line[self.at] = played;
            let tap = |d: usize| self.line[(self.at + n - d) % n];
            let echo = 0.5 * tap(Self::DELAY)
                + 0.2 * tap(Self::DELAY + 480)
                + 0.08 * tap(Self::DELAY + 2_000);
            self.at = (self.at + 1) % n;
            echo
        }
    }

    /// Runs `seconds` of a call where only the far end talks; returns the energy of the frames sent, before and
    /// after processing, over the last `measured` seconds.
    fn far_end_talks(filters: Filters, seconds: usize, measured: usize) -> (f64, f64, Processing) {
        let mut p = Processing::new(filters);
        let mut far = Talker::new(140.0, 7);
        let mut room = Room::new();
        let frames = seconds * 50;
        let (mut before, mut after) = (Vec::new(), Vec::new());
        for i in 0..frames {
            let mut played = [0f32; FRAME];
            played.iter_mut().for_each(|s| *s = far.next());
            p.render(&played);
            let mut mic = [0f32; FRAME];
            for (m, s) in mic.iter_mut().zip(played) {
                *m = room.echo_of(s);
            }
            let heard = mic;
            p.capture(&mut mic);
            if i >= frames - measured * 50 {
                before.extend_from_slice(&heard);
                after.extend_from_slice(&mic);
            }
        }
        (energy(&before), energy(&after), p)
    }

    #[test]
    fn the_echo_of_the_speaker_is_taken_out_of_the_microphone() {
        let (heard, sent, p) = far_end_talks(
            Filters {
                echo: true,
                noise: false,
                gain: false,
            },
            12,
            4,
        );
        let reduction = db(heard / sent.max(1e-12));
        // WebRTC's AEC3 is expected to take well over 20 dB off a plain linear echo once it has converged.
        assert!(reduction > 20.0, "only {reduction:.1} dB of echo taken out");
        assert!(p.echo_reduction_db().is_some());
        let found = p
            .echo_delay_ms()
            .expect("the echo canceller found the delay");
        assert!(
            (found - 60).abs() <= 12,
            "delay found {found} ms, the room has 60 ms"
        );
    }

    #[test]
    fn without_the_echo_canceller_the_echo_is_sent_as_heard() {
        let (heard, sent, _) = far_end_talks(Filters::OFF, 4, 2);
        assert_eq!(heard, sent);
    }

    #[test]
    fn the_near_talker_is_kept_while_the_far_end_is_silent() {
        // The level is the gain controller's to change (`a_quiet_voice_is_raised_and_a_loud_one_is_limited`).
        let mut p = Processing::new(Filters {
            gain: false,
            ..Filters::default()
        });
        let mut near = Talker::new(210.0, 11);
        let (mut heard, mut sent) = (Vec::new(), Vec::new());
        for i in 0..500 {
            p.render(&[0.0; FRAME]);
            let mut mic = [0f32; FRAME];
            mic.iter_mut().for_each(|s| *s = near.next());
            let raw = mic;
            p.capture(&mut mic);
            if i >= 300 {
                heard.extend_from_slice(&raw);
                sent.extend_from_slice(&mic);
            }
        }
        let loss = db(energy(&heard) / energy(&sent));
        // Some of the voice's own hiss is taken as noise; the voice itself stays.
        assert!(loss.abs() < 3.0, "the near talker lost {loss:.1} dB");
    }

    /// A voice of `scale` through the gain controller alone for `seconds`; the energy before and after it, and the
    /// loudest sample sent, over the last three seconds.
    fn through_the_gain(scale: f32, seconds: usize) -> (f64, f64, f32) {
        let mut p = Processing::new(Filters {
            echo: false,
            noise: false,
            gain: true,
        });
        let mut voice = Talker::new(180.0, 5);
        let frames = seconds * 50;
        let (mut heard, mut sent) = (Vec::new(), Vec::new());
        for i in 0..frames {
            let mut mic = [0f32; FRAME];
            mic.iter_mut().for_each(|s| *s = voice.next() * scale);
            let raw = mic;
            p.capture(&mut mic);
            if i >= frames - 150 {
                heard.extend_from_slice(&raw);
                sent.extend_from_slice(&mic);
            }
        }
        let loudest = sent.iter().fold(0f32, |m, s| m.max(s.abs()));
        (energy(&heard), energy(&sent), loudest)
    }

    #[test]
    fn a_quiet_voice_is_raised_and_a_loud_one_is_limited() {
        // A voice far from the microphone, some 30 dB below a near one: raised by WebRTC's adaptive gain, which moves
        // at most 6 dB a second.
        let (heard, sent, _) = through_the_gain(0.03, 12);
        let raised = db(sent / heard.max(1e-12));
        assert!(raised > 10.0, "a quiet voice raised by only {raised:.1} dB");
        // A voice that comes in near full scale is never sent beyond it.
        let (_, _, loudest) = through_the_gain(1.6, 6);
        assert!(loudest <= 1.0, "a loud voice was sent at {loudest}");
        // Without the gain controller the level is as captured.
        let mut p = Processing::new(Filters::OFF);
        let mut frame = [0.02f32; FRAME];
        p.capture(&mut frame);
        assert!(frame.iter().all(|s| *s == 0.02));
    }

    #[test]
    fn steady_noise_is_lowered_and_the_voice_is_kept() {
        let mut p = Processing::new(Filters {
            echo: false,
            noise: true,
            gain: false,
        });
        let mut hiss = Talker::new(0.0, 3);
        let mut noise_in = Vec::new();
        let mut noise_out = Vec::new();
        for i in 0..400 {
            let mut mic = [0f32; FRAME];
            mic.iter_mut().for_each(|s| *s = hiss.noise() * 0.05);
            let raw = mic;
            p.capture(&mut mic);
            if i >= 200 {
                noise_in.extend_from_slice(&raw);
                noise_out.extend_from_slice(&mic);
            }
        }
        let lowered = db(energy(&noise_in) / energy(&noise_out));
        // "Moderate" is WebRTC's ~12 dB setting.
        assert!(
            lowered > 6.0,
            "steady noise lowered by only {lowered:.1} dB"
        );
    }

    /// Broadband bursts that come and go like syllables: no two stretches are alike, so the lag at which input and
    /// output match best is the delay and nothing else, and the noise suppressor does not take them for steady noise.
    fn bursts(n: usize) -> Vec<f32> {
        let mut source = Talker::new(0.0, 99);
        (0..n)
            .map(|i| {
                let t = i as f64 / RATE as f64;
                let envelope = (0.5 + 0.5 * (t * std::f64::consts::TAU * 3.0).sin()).powi(3) as f32;
                source.noise() * 0.3 * envelope
            })
            .collect()
    }

    /// The lag, in samples, at which `output` matches `input` best (positive: the output is later).
    fn lag(input: &[f32], output: &[f32], within: i64) -> i64 {
        let n = input.len() as i64;
        (-within..=within)
            .map(|lag| {
                let c: f64 = (within..n - within)
                    .map(|i| input[i as usize] as f64 * output[(i + lag) as usize] as f64)
                    .sum();
                (lag, c)
            })
            .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap())
            .unwrap()
            .0
    }

    /// D15-04-12: what the processing adds to the delay of what is sent, measured: two seconds of bursts go through,
    /// and the lag where input and output match best is the delay.
    fn added_delay(filters: Filters) -> i64 {
        let mut p = Processing::new(filters);
        let input = bursts(RATE as usize * 2);
        let mut output = Vec::with_capacity(input.len());
        for chunk in input.as_chunks::<FRAME>().0 {
            let mut frame = *chunk;
            p.render(&[0.0; FRAME]);
            p.capture(&mut frame);
            output.extend_from_slice(&frame);
        }
        // The second half: the filters have settled.
        let half = input.len() / 2;
        lag(&input[half..], &output[half..], 960)
    }

    #[test]
    fn processing_adds_a_few_milliseconds_of_delay() {
        for filters in [
            Filters {
                echo: false,
                noise: true,
                gain: false,
            },
            Filters {
                echo: true,
                noise: false,
                gain: false,
            },
            Filters {
                echo: false,
                noise: false,
                gain: true,
            },
            Filters::default(),
        ] {
            let delay = added_delay(filters);
            println!(
                "{filters:?}: the sound comes out {delay} samples ({:.1} ms) later",
                delay as f64 * 1000.0 / RATE as f64
            );
            // Measured (2026-12-30): 7.0 ms with the noise suppressor, 9.0 ms with the echo canceller, 15.0 ms with
            // both: the split of 48 kHz sound into the three bands WebRTC works on and back, and each filter's own
            // window. Nothing waits for more sound; a frame goes out as soon as it is cleaned. More than one frame
            // would mean a block waits for the next one.
            assert!(
                (0..=FRAME as i64).contains(&delay),
                "{filters:?}: the sound came out {delay} samples late"
            );
        }
        assert_eq!(
            added_delay(Filters::OFF),
            0,
            "with every filter off nothing is delayed"
        );
    }

    /// D15-04-12: what the processing costs. Both filters on a 20 ms frame must take a small part of the frame, or
    /// the encoder thread would fall behind; the measured cost is printed for the record.
    #[test]
    fn processing_costs_a_small_part_of_each_frame() {
        let mut p = Processing::new(Filters::default());
        let mut far = Talker::new(140.0, 7);
        let mut room = Room::new();
        let frames = 500;
        let mut spent = Vec::with_capacity(frames);
        for _ in 0..frames {
            let mut played = [0f32; FRAME];
            played.iter_mut().for_each(|s| *s = far.next());
            let mut mic = [0f32; FRAME];
            for (m, s) in mic.iter_mut().zip(played) {
                *m = room.echo_of(s);
            }
            let started = Instant::now();
            p.render(&played);
            p.capture(&mut mic);
            spent.push(started.elapsed());
        }
        spent.sort();
        let median = spent[frames / 2];
        let worst = spent[frames * 99 / 100];
        println!("processing of a 20 ms frame: median {median:?}, 99th percentile {worst:?}");
        // A tenth of the frame. The processing crates are optimised in test builds too (Cargo.toml), as in a
        // release: unoptimised, they would take most of the frame.
        assert!(
            median.as_secs_f64() * 1000.0 < 2.0,
            "a 20 ms frame took {median:?} to process"
        );
    }

    #[test]
    fn filters_change_between_frames() {
        let mut p = Processing::new(Filters::OFF);
        let mut frame = [0.1f32; FRAME];
        p.capture(&mut frame);
        assert!(
            frame.iter().all(|s| *s == 0.1),
            "nothing changes with every filter off"
        );
        p.set(Filters {
            echo: false,
            noise: true,
            gain: false,
        });
        assert_eq!(
            p.filters(),
            Filters {
                echo: false,
                noise: true,
                gain: false,
            }
        );
        p.render(&[0.5; FRAME]);
        assert!(
            p.played.is_empty(),
            "without the echo canceller the speaker's sound is not kept"
        );
        p.set(Filters::default());
        p.render(&[0.5; BLOCK + 10]);
        assert_eq!(p.played.len(), 10);
    }
}
