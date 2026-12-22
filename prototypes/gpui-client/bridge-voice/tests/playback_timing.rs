//! Diagnostic for the intermittent slow-playback defect seen on Candidates B and C (2026-12-03):
//! a playback stream in the isolated PipeWire fixture intermittently ran ~5-6% below real time
//! (Candidate C: alice playback_ratio 0.946 at startup; Candidate B: a 440 Hz tone measured at
//! 414.375 Hz after unmute, ~47 ms of tone missing from an 800 ms window) although `devices.rs`
//! and `audio.rs` are byte-identical to GREEN Candidate O. Capture ran at real time in the same
//! windows, so the deficit is specific to the playback stream's server-side pull.
//!
//! This reproduces the real test's device topology WITHOUT the SFU or server: two tones into the
//! mic sinks, all four monitors probed, MicSource capture and SpeakerSink playback per client,
//! and local 20 ms "decoder" threads feeding each speaker (the peer's tone; silence while the
//! peer is "muted", exactly as a muted MicSource still sends silent frames). Per 2 s window it
//! records playback/capture ratios, playback callback inter-arrival and size histograms, ring
//! underruns and the probe frequency/RMS — including across a simulated mute/unmute (Candidate
//! B's failure point). All evidence prints BEFORE the final assertions, so a RED is never a
//! dead end. Requires the isolated audio fixture (`scripts/audio-fixture.sh`); no server.
#![cfg(all(feature = "devices", target_os = "linux"))]

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use bridge_voice::{
    AudioSink, AudioSource, ToneSource,
    audio::FRAME,
    devices::{self, MicSource, SpeakerSink, VoiceControls},
};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde_json::json;

/// Windows of `WINDOW` each; the simulated mute starts inside window 4 of 8.
const WINDOW: Duration = Duration::from_secs(2);
const WINDOWS: usize = 8;

fn device(id: &str) -> cpal::Device {
    let host = devices::host();
    assert_eq!(
        host.id(),
        cpal::HostId::PulseAudio,
        "the fixture is reached over the PulseAudio protocol"
    );
    host.device_by_id(&id.parse().unwrap())
        .unwrap_or_else(|| panic!("fixture device {id} missing"))
}

fn tone_into(sink: &str, hz: f32) -> cpal::Stream {
    let dev = device(&format!("pulseaudio:{sink}"));
    let cfg = dev.default_output_config().unwrap().config();
    let (rate, ch) = (cfg.sample_rate as f32, cfg.channels as usize);
    let mut phase = 0f32;
    let s = dev
        .build_output_stream::<f32, _, _>(
            cfg,
            move |out, _| {
                for frame in out.chunks_mut(ch) {
                    phase = (phase + hz / rate).fract();
                    let v = (phase * std::f32::consts::TAU).sin() * 0.4;
                    frame.fill(v);
                }
            },
            |e| eprintln!("tone stream: {e}"),
            None,
        )
        .unwrap();
    s.play().unwrap();
    s
}

struct Probe {
    samples: Arc<Mutex<Vec<f32>>>,
    last_callback: Arc<Mutex<Option<Instant>>>,
    rate: u32,
    _stream: cpal::Stream,
}

impl Probe {
    fn new(sink: &str) -> Self {
        let dev = device(&format!("pulseaudio:{sink}.monitor"));
        let cfg = devices::low_latency_config(&dev.default_input_config().unwrap());
        let (rate, ch) = (cfg.sample_rate, cfg.channels as usize);
        let samples = Arc::new(Mutex::new(Vec::new()));
        let last_callback = Arc::new(Mutex::new(None));
        let (s2, l2) = (samples.clone(), last_callback.clone());
        let stream = dev
            .build_input_stream::<f32, _, _>(
                cfg,
                move |d, _| {
                    let mut v = s2.lock().unwrap();
                    v.extend(d.chunks(ch).map(|f| f[0]));
                    *l2.lock().unwrap() = Some(Instant::now());
                },
                |e| eprintln!("probe stream: {e}"),
                None,
            )
            .unwrap();
        stream.play().unwrap();
        Self {
            samples,
            last_callback,
            rate,
            _stream: stream,
        }
    }

    fn window(&self, secs: f32) -> (f64, f64) {
        let last = *self.last_callback.lock().unwrap();
        assert!(
            last.is_some_and(|t| t.elapsed() < Duration::from_millis(250)),
            "probe is not receiving fresh audio (last callback {:?} ago)",
            last.map(|t| t.elapsed())
        );
        let v = self.samples.lock().unwrap();
        let n = ((self.rate as f32 * secs) as usize).min(v.len());
        let w = &v[v.len() - n..];
        if w.is_empty() {
            return (0.0, 0.0);
        }
        let rms = (w.iter().map(|s| (*s as f64).powi(2)).sum::<f64>() / w.len() as f64).sqrt();
        let zc = w
            .windows(2)
            .filter(|p| (p[0] < 0.0) != (p[1] < 0.0))
            .count();
        (rms, zc as f64 / 2.0 / (w.len() as f64 / self.rate as f64))
    }
}

/// Longest run of exact digital silence in the last `secs` of a probe, in ms.
fn longest_silence_ms(probe: &Probe, secs: f32) -> f64 {
    let v = probe.samples.lock().unwrap();
    let n = ((probe.rate as f32 * secs) as usize).min(v.len());
    let (mut run, mut longest) = (0usize, 0usize);
    for s in &v[v.len() - n..] {
        run = if *s == 0.0 { run + 1 } else { 0 };
        longest = longest.max(run);
    }
    longest as f64 * 1000.0 / probe.rate as f64
}

/// RED/GREEN reproducer for the stall mechanism found on 2026-12-03 (rep logs
/// `evren-takeover/audio-sfu-rep-20261203-*.log`, pipewire-pulse debug log): when a cpal playback
/// write arrives later than the server-side buffer allows, pipewire-pulse plays silence and stops
/// pulling (prebuf), so the stream runs below real time and the listener hears a gap. Here one
/// playback stream with a continuous 660 Hz decoded tone gets a 60 ms stall injected into its
/// callback about every 0.5 s — within the 49–55 ms write delays and 58–82 ms callback gaps
/// measured in the SFU repetitions. The gate's own thresholds apply unchanged: playback 0.95–1.05×
/// real time and the probe tone within 25 Hz; additionally no silence of 2 ms or more.
///
/// Playback ratio: on the PulseAudio-protocol path it is the frames the **server consumed**
/// (sink read index from `GET_PLAYBACK_LATENCY`, sampled with its timestamp at each window edge;
/// see `DeviceClock` for the error bound). Frames *delivered* by the client are logged per window
/// (`delivered_ratio`) but not gated there: with a buffer deep enough to absorb a 60 ms stall the
/// reactor delivers in 1024–6656-frame batches, so whole-callback delivery counting reads up to
/// ≈ 5.8 % off over 2 s while the server pulls exactly (`audio-stall-repro-20261203-4-diag.log`).
/// On cpal hosts the delivered count stays the gated ratio.
#[test]
fn playback_survives_injected_60ms_callback_stalls() {
    let failures = run_injected_stalls(60_000);
    assert!(
        failures.is_empty(),
        "{} failures under injected 60 ms stalls",
        failures.len()
    );
    eprintln!("PLAYBACK_STALL {}", json!({"result": "ok"}));
}

/// NEGATIVE CONTROL — expected RED. Stalls of 250 ms (beyond the ≈ 185 ms the pulse playback
/// buffer tolerates) about every 0.5 s starve the server, which must show in the consumed-frame
/// ratio and/or as silence on the probe: proof that the metric above still detects starvation.
/// Ignored in normal runs; run explicitly with `--ignored --exact` and keep the RED log.
#[test]
#[ignore = "negative control: must fail"]
fn negative_control_250ms_stalls_beyond_tolerance_must_fail() {
    let failures = run_injected_stalls(250_000);
    assert!(
        failures.is_empty(),
        "{} failures under injected 250 ms stalls (negative control: RED expected)",
        failures.len()
    );
}

/// Server quantum in the isolated fixture (each null sink drives itself at 256 frames).
const FIXTURE_QUANTUM_FRAMES: u64 = 256;

/// One speaker with a continuous 660 Hz decoded tone and `stall_us` stalls injected about every
/// 0.5 s; three 2 s windows checked with the gate's thresholds. Returns the failures.
fn run_injected_stalls(stall_us: u64) -> Vec<String> {
    assert_eq!(
        std::env::var("BRIDGE_AUDIO_FIXTURE").as_deref(),
        Ok("1"),
        "run inside scripts/audio-fixture.sh"
    );
    let probe = Probe::new("bridge_spk_a");
    let trace = std::env::var("BRIDGE_AUDIO_TIMING_TRACE").as_deref() == Ok("1");
    let controls = if trace {
        VoiceControls::with_callback_trace()
    } else {
        VoiceControls::new()
    };
    let clock = (Instant::now(), devices::callback_trace_time_us());
    let speaker =
        SpeakerSink::open(Some("pulseaudio:bridge_spk_a"), controls.clone()).expect("open speaker");
    let stop = Arc::new(AtomicBool::new(false));
    let (s2, st2) = (speaker.clone(), stop.clone());
    let feeder = std::thread::spawn(move || {
        let mut tone = ToneSource::new(660.0, 12_000.0);
        let mut frame = [0i16; FRAME];
        let mut next = Instant::now();
        while !st2.load(Ordering::Relaxed) {
            tone.next_frame(&mut frame);
            s2.on_frame("peer", &frame);
            next += Duration::from_millis(20);
            match next.checked_duration_since(Instant::now()) {
                Some(d) => std::thread::sleep(d),
                None => next = Instant::now(),
            }
        }
    });
    let settle_callbacks = controls.playback_callbacks.load(Ordering::Relaxed);
    std::thread::sleep(Duration::from_secs(3));
    // About every 0.5 s of playback, whatever the device request size (measured, not assumed).
    let every =
        ((controls.playback_callbacks.load(Ordering::Relaxed) - settle_callbacks) / 6).max(1);
    let period_frames = controls
        .playback_callback_min_frames
        .load(Ordering::Relaxed);
    controls
        .inject_playback_stall_every
        .store(every, Ordering::Relaxed);
    controls
        .inject_playback_stall_us
        .store(stall_us, Ordering::Relaxed);
    let mut failures = Vec::new();
    for window in 1..=3 {
        let rate = controls.playback_rate.load(Ordering::Relaxed);
        let c0 = speaker.device_clock_bounded(5);
        let (f0, u0, t0) = (
            controls.playback_frames.load(Ordering::Relaxed),
            controls.playback_underruns.load(Ordering::Relaxed),
            Instant::now(),
        );
        std::thread::sleep(WINDOW);
        let secs = t0.elapsed().as_secs_f64();
        let delivered =
            (controls.playback_frames.load(Ordering::Relaxed) - f0) as f64 / secs / rate as f64;
        let c1 = speaker.device_clock_bounded(5);
        let consumed = c0
            .zip(c1)
            .map(|(c0, c1)| c1.ratio_since(&c0, rate, FIXTURE_QUANTUM_FRAMES));
        let (play, metric) = match consumed {
            Some((ratio, _)) => (ratio, "server_consumed"),
            None => (delivered, "client_delivered"),
        };
        let clock_json = |c: Option<devices::DeviceClock>| {
            c.map(|c| json!({"consumed_frames": c.consumed_frames, "written_frames": c.written_frames,
            "round_trip_us": c.round_trip.as_micros() as u64, "sink_latency_us": c.sink_latency_us, "playing": c.playing}))
        };
        let (rms, hz) = probe.window(WINDOW.as_secs_f32());
        let silence_ms = longest_silence_ms(&probe, WINDOW.as_secs_f32());
        eprintln!(
            "PLAYBACK_STALL {}",
            json!({"window": window, "period_frames": period_frames, "stall_us": stall_us,
            "stall_every_callbacks": every, "playback_ratio": play, "ratio_metric": metric, "delivered_ratio": delivered,
            "consumed_ratio_error_bound": consumed.map(|c| c.1), "clock_start": clock_json(c0), "clock_end": clock_json(c1), "probe_hz": hz, "probe_rms": rms,
            "longest_silence_ms": silence_ms,
            "client_ring_underrun_samples": controls.playback_underruns.load(Ordering::Relaxed) - u0,
            "mixer_silence_fill_samples": controls.mixer_silence_fill_samples.load(Ordering::Relaxed),
            "mixer_dropped_samples": controls.mixer_dropped_samples.load(Ordering::Relaxed),
            "playback_callback_max_gap_us": controls.playback_callback_max_gap_us.load(Ordering::Relaxed)})
        );
        // A consumed-frame edge whose timing request took longer than the bound is not a valid
        // measurement: reported as a failure, never passed.
        for c in [c0, c1].into_iter().flatten() {
            if c.round_trip > devices::DEVICE_CLOCK_MAX_ROUND_TRIP {
                failures.push(format!(
                    "window {window}: device clock round trip {:?} above {:?}",
                    c.round_trip,
                    devices::DEVICE_CLOCK_MAX_ROUND_TRIP
                ));
            }
        }
        if !(0.95..1.05).contains(&play) {
            failures.push(format!("window {window}: playback ({metric}) {play:.3}x"));
        }
        if !(rms > 0.05 && (hz - 660.0).abs() < 25.0) {
            failures.push(format!("window {window}: probe {hz:.1} Hz rms {rms:.3}"));
        }
        if silence_ms >= 2.0 {
            failures.push(format!("window {window}: {silence_ms:.1} ms of silence"));
        }
    }
    controls
        .inject_playback_stall_us
        .store(0, Ordering::Relaxed);
    stop.store(true, Ordering::Relaxed);
    let _ = feeder.join();
    speaker.close();
    if trace {
        // Diagnostics: every playback callback and every silent stretch on the probe, on one clock.
        if let Some((dropped, rows)) = controls.playback_callback_trace() {
            let rows: Vec<_> = rows
                .iter()
                .map(|r| {
                    json!([
                        r.start_us,
                        r.elapsed_us,
                        r.frames,
                        r.queued_before,
                        r.missed
                    ])
                })
                .collect();
            eprint!(
                "{}",
                devices::trace_line(
                    "PLAYBACK_STALL_TRACE",
                    &json!({"columns": ["start_us", "elapsed_us", "frames", "queued_before", "missed"], "trace_overflow": dropped, "callbacks": rows})
                )
            );
        }
        let v = probe.samples.lock().unwrap();
        let (mut runs, mut start) = (Vec::new(), None);
        for (i, s) in v.iter().enumerate() {
            match (*s == 0.0, start) {
                (true, None) => start = Some(i),
                (false, Some(s0)) => {
                    if i - s0 >= 96 {
                        runs.push(json!([s0, i - s0]));
                    }
                    start = None;
                }
                _ => {}
            }
        }
        let probe_end_us = clock.1 + clock.0.elapsed().as_micros() as u64;
        eprintln!(
            "PLAYBACK_STALL_PROBE {}",
            json!({"frames": v.len(), "approx_end_us": probe_end_us, "rate": probe.rate, "silent_runs_start_len": runs})
        );
    }
    for f in &failures {
        eprintln!("PLAYBACK_STALL_FAILURE {f}");
    }
    failures
}

struct Side {
    name: &'static str,
    controls: Arc<VoiceControls>,
    probe: Probe,
    /// The tone this side's speaker receives (the peer's voice).
    hears_hz: f64,
}

#[test]
fn playback_streams_run_in_real_time_and_tones_stay_stable() {
    assert_eq!(
        std::env::var("BRIDGE_AUDIO_FIXTURE").as_deref(),
        Ok("1"),
        "run inside scripts/audio-fixture.sh"
    );

    // The real test's stream population: 2 tones + 4 probes + 2 captures + 2 playbacks.
    let _tone_a = tone_into("bridge_mic_a", 440.0);
    let _tone_b = tone_into("bridge_mic_b", 660.0);
    let probe_spk_a = Probe::new("bridge_spk_a");
    let probe_spk_b = Probe::new("bridge_spk_b");
    let _probe_mic_a = Probe::new("bridge_mic_a");
    let _probe_mic_b = Probe::new("bridge_mic_b");

    let open = |mic: &str, spk: &str| {
        let controls = VoiceControls::new();
        let (mic_id, spk_id) = (
            format!("pulseaudio:{mic}.monitor"),
            format!("pulseaudio:{spk}"),
        );
        let c2 = controls.clone();
        let (mic, speaker) = (
            MicSource::open(Some(&mic_id), c2.clone()).expect("open mic"),
            SpeakerSink::open(Some(&spk_id), c2).expect("open speaker"),
        );
        (controls, mic, speaker)
    };
    let (controls_a, mic_a, speaker_a) = open("bridge_mic_a", "bridge_spk_a");
    let (controls_b, mic_b, speaker_b) = open("bridge_mic_b", "bridge_spk_b");

    // Capture polling (the sender thread's job in the real client): 20 ms cadence, output unused.
    let poll = |mut mic: MicSource| {
        std::thread::spawn(move || {
            let mut frame = [0i16; FRAME];
            let mut next = Instant::now();
            loop {
                mic.next_frame(&mut frame);
                next += Duration::from_millis(20);
                match next.checked_duration_since(Instant::now()) {
                    Some(d) => std::thread::sleep(d),
                    None => next = Instant::now(),
                }
            }
        })
    };
    let _poll_a = poll(mic_a);
    let _poll_b = poll(mic_b);

    // Local "decoder" threads: each speaker receives the peer's tone as 20 ms frames; while the
    // peer is muted the frames are silent (a muted MicSource still sends frames).
    let feed = |speaker: Arc<SpeakerSink>, hz: f32, muted: Arc<AtomicBool>| {
        std::thread::spawn(move || {
            let mut tone = ToneSource::new(hz, 12_000.0);
            let mut frame = [0i16; FRAME];
            let mut next = Instant::now();
            loop {
                tone.next_frame(&mut frame);
                let pcm: Vec<i16> = if muted.load(Ordering::Relaxed) {
                    vec![0; FRAME]
                } else {
                    frame.to_vec()
                };
                speaker.on_frame("peer", &pcm);
                next += Duration::from_millis(20);
                match next.checked_duration_since(Instant::now()) {
                    Some(d) => std::thread::sleep(d),
                    None => next = Instant::now(),
                }
            }
        })
    };
    let alice_muted = Arc::new(AtomicBool::new(false));
    let bob_muted = Arc::new(AtomicBool::new(false));
    let _feed_a = feed(speaker_a.clone(), 660.0, bob_muted.clone()); // alice hears bob
    let _feed_b = feed(speaker_b.clone(), 440.0, alice_muted.clone()); // bob hears alice

    let sides = [
        Side {
            name: "alice",
            controls: controls_a,
            probe: probe_spk_a,
            hears_hz: 660.0,
        },
        Side {
            name: "bob",
            controls: controls_b,
            probe: probe_spk_b,
            hears_hz: 440.0,
        },
    ];
    let counters = |s: &Side| {
        (
            s.controls.capture_frames.load(Ordering::Relaxed),
            s.controls.playback_frames.load(Ordering::Relaxed),
        )
    };

    std::thread::sleep(Duration::from_secs(4)); // the real test measures from the same point

    let mut ratios = Vec::new();
    let mut previous: Vec<_> = sides.iter().map(counters).collect();
    let started = Instant::now();
    let mut previous_at = started;
    let mut muted_window = None;
    for window in 1..=WINDOWS {
        // Candidate B's failure point: mute inside window 4, unmute 1.5 s in.
        if window == 4 {
            alice_muted.store(true, Ordering::Relaxed);
            muted_window = Some(window);
            std::thread::sleep(Duration::from_millis(1500));
            alice_muted.store(false, Ordering::Relaxed);
            eprintln!(
                "PLAYBACK_TIMING {} muted-window={} unmute_at_ms={}",
                json!({"step": "unmute"}),
                window,
                started.elapsed().as_millis()
            );
        }
        std::thread::sleep(WINDOW);
        let current: Vec<_> = sides.iter().map(counters).collect();
        let measured_at = Instant::now();
        let secs = measured_at.duration_since(previous_at).as_secs_f64();
        for (i, s) in sides.iter().enumerate() {
            let cap = (current[i].0 - previous[i].0) as f64
                / secs
                / s.controls.capture_rate.load(Ordering::Relaxed) as f64;
            let play = (current[i].1 - previous[i].1) as f64
                / secs
                / s.controls.playback_rate.load(Ordering::Relaxed) as f64;
            let (rms, hz) = s.probe.window(1.0);
            let min_frames = s
                .controls
                .playback_callback_min_frames
                .load(Ordering::Relaxed);
            let min_frames = (min_frames != u64::MAX).then_some(min_frames);
            let peer_muted = if s.name == "bob" {
                alice_muted.load(Ordering::Relaxed)
            } else {
                bob_muted.load(Ordering::Relaxed)
            };
            eprintln!(
                "PLAYBACK_TIMING {}",
                json!({"step": "window", "side": s.name, "window": window, "secs": secs,
                       "capture_ratio": cap, "playback_ratio": play,
                       "playback_callbacks": s.controls.playback_callbacks.load(Ordering::Relaxed),
                       "playback_underrun_samples": s.controls.playback_underruns.load(Ordering::Relaxed),
                       "playback_callback_max_gap_us": s.controls.playback_callback_max_gap_us.load(Ordering::Relaxed),
                       "playback_callback_gaps_over_40ms": s.controls.playback_callback_gaps_over_40ms.load(Ordering::Relaxed),
                       "playback_callback_min_frames": min_frames,
                       "playback_callback_max_frames": s.controls.playback_callback_max_frames.load(Ordering::Relaxed),
                       "max_callback_us": s.controls.max_callback_ns.load(Ordering::Relaxed) / 1000,
                       "peer_muted": peer_muted,
                       "probe_rms": rms, "probe_hz": hz, "hears_hz": s.hears_hz})
            );
            ratios.push((s.name, window, cap, play, hz, s.hears_hz, rms));
        }
        previous = current;
        previous_at = measured_at;
    }
    let mut failures = Vec::new();
    for (side, window, cap, play, hz, expected, rms) in &ratios {
        if !(0.95..1.05).contains(cap) {
            failures.push(format!("{side} window {window}: capture {cap:.3}x"));
        }
        if !(0.95..1.05).contains(play) {
            failures.push(format!("{side} window {window}: playback {play:.3}x"));
        }
        // The probe tone check only applies while the peer was unmuted for the whole window.
        let muted = *window == muted_window.unwrap_or(0);
        if !muted && !(*rms > 0.05 && (hz - expected).abs() < 25.0) {
            failures.push(format!(
                "{side} window {window}: probe {hz:.1} Hz (expected {expected}), rms {rms:.3}"
            ));
        }
    }
    if !failures.is_empty() {
        for f in &failures {
            eprintln!("PLAYBACK_TIMING_FAILURE {f}");
        }
        panic!(
            "{} timing/frequency failures across {} windows",
            failures.len(),
            WINDOWS
        );
    }
    eprintln!("PLAYBACK_TIMING {}", json!({"result": "ok"}));
}
