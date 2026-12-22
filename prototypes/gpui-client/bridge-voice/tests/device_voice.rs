//! Two native clients through REAL OS audio devices (cpal, PulseAudio protocol) and the real Bridge
//! SFU: microphone capture → Opus → mediasoup → Opus → speaker playback, plus mute, deafen,
//! push-to-talk, levels and device enumeration/selection.
//!
//! Runs inside the ISOLATED audio fixture (`scripts/audio-fixture.sh`): a private PipeWire +
//! pipewire-pulse + WirePlumber with four null sinks. That is a real audio server and real device
//! streams, but virtual devices — reported separately from physical hardware:
//!
//! ```text
//! tone 440 Hz ─▶ bridge_mic_a ─(monitor)─▶ Alice MicSource ─▶ SFU ─▶ Bob SpeakerSink ─▶ bridge_spk_b ─(monitor)─▶ probe B
//! tone 660 Hz ─▶ bridge_mic_b ─(monitor)─▶ Bob MicSource   ─▶ SFU ─▶ Alice SpeakerSink ─▶ bridge_spk_a ─(monitor)─▶ probe A
//! ```
//!
//! Requires BRIDGE_DEV_URL (isolated server) and BRIDGE_AUDIO_FIXTURE=1.
#![cfg(all(feature = "devices", target_os = "linux"))]

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use bridge_net::{Api, Realtime, RealtimeEvent, random_id};
use bridge_voice::{
    AudioSink, AudioSource, MeterSink, VoiceSession,
    audio::FRAME,
    devices::{self, MicSource, SpeakerSink, VoiceControls},
};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde_json::json;

const T: Duration = Duration::from_secs(15);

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

/// Plays a continuous tone into a fixture sink (stands in for the person speaking).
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

/// Server quantum in the isolated fixture (each null sink drives itself at 256 frames); used only
/// for the consumed-ratio error bound in the evidence.
const FIXTURE_QUANTUM_FRAMES: u64 = 256;

/// Records a fixture sink's monitor (what the client played to that "speaker").
struct Probe {
    name: String,
    samples: Arc<Mutex<Vec<f32>>>,
    last_callback: Arc<Mutex<Option<Instant>>>,
    /// Diagnostics (trace mode): (callback start µs, first frame index) per probe callback, so a
    /// silent stretch in `samples` can be placed on the device trace clock.
    callbacks: Arc<Mutex<Vec<(u64, usize)>>>,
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
        let callbacks = Arc::new(Mutex::new(Vec::new()));
        let (s2, l2, c2) = (samples.clone(), last_callback.clone(), callbacks.clone());
        let trace = tracing_callbacks();
        let stream = dev
            .build_input_stream::<f32, _, _>(
                cfg,
                move |d, _| {
                    let at = devices::callback_trace_time_us();
                    let mut v = s2.lock().unwrap();
                    if trace {
                        c2.lock().unwrap().push((at, v.len()));
                    }
                    v.extend(d.chunks(ch).map(|f| f[0]));
                    *l2.lock().unwrap() = Some(Instant::now());
                },
                |e| eprintln!("probe stream: {e}"),
                None,
            )
            .unwrap();
        stream.play().unwrap();
        Self {
            name: sink.to_string(),
            samples,
            last_callback,
            callbacks,
            rate,
            _stream: stream,
        }
    }

    /// Diagnostics: stretches of exact digital silence (≥ 2 ms) inside otherwise audible audio,
    /// as [start µs on the trace clock (interpolated within the probe callback), length µs].
    fn silent_runs(&self) -> serde_json::Value {
        let v = self.samples.lock().unwrap();
        let calls = self.callbacks.lock().unwrap();
        let min = self.rate as usize / 500;
        let at = |frame: usize| {
            let k = calls
                .partition_point(|&(_, first)| first <= frame)
                .saturating_sub(1);
            calls
                .get(k)
                .map(|&(us, first)| us + ((frame - first) as u64 * 1_000_000 / self.rate as u64))
        };
        let (mut runs, mut start, mut audible_before) = (Vec::new(), None, false);
        for (i, s) in v.iter().enumerate() {
            if *s == 0.0 {
                start.get_or_insert(i);
            } else {
                if let Some(s0) = start.take() {
                    if audible_before && i - s0 >= min {
                        runs.push(json!([
                            at(s0),
                            (i - s0) as u64 * 1_000_000 / self.rate as u64
                        ]));
                    }
                }
                audible_before = true;
            }
        }
        json!({"probe": self.name, "frames": v.len(), "runs": runs})
    }

    /// RMS (0..1) and zero-crossing frequency of the last `secs` seconds. The probe must still be
    /// receiving: an idle (suspended) sink would otherwise leave stale samples to be measured.
    fn window(&self, secs: f32) -> (f64, f64) {
        self.measure_window(secs).0
    }

    fn measure_window(&self, secs: f32) -> ((f64, f64), f64) {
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
            return ((0.0, 0.0), 0.0);
        }
        let rms = (w.iter().map(|s| (*s as f64).powi(2)).sum::<f64>() / w.len() as f64).sqrt();
        let zc = w
            .windows(2)
            .filter(|p| (p[0] < 0.0) != (p[1] < 0.0))
            .count();
        let mut current = 0;
        let mut longest = 0;
        for &sample in w {
            current = if sample == 0.0 { current + 1 } else { 0 };
            longest = longest.max(current);
        }
        let hz = zc as f64 / 2.0 / (w.len() as f64 / self.rate as f64);
        ((rms, hz), longest as f64 * 1000.0 / self.rate as f64)
    }

    fn alignment(&self, seconds: f32) -> serde_json::Value {
        let elapsed = self
            .last_callback
            .lock()
            .unwrap()
            .map(|at| at.elapsed().as_micros());
        let recorded = self.samples.lock().unwrap().len();
        let window_frames = ((self.rate as f32 * seconds) as usize).min(recorded);
        json!({
            "observed_us": devices::callback_trace_time_us(),
            "last_probe_callback_age_us": elapsed,
            "probe_rate_hz": self.rate,
            "first_frame": recorded - window_frames,
            "past_last_frame": recorded,
        })
    }
}

/// Stage tap: what a client actually encodes (after capture, resampling, pre-roll and gating) and
/// what it actually decodes (before the mixer), so a gap can be placed at one stage.
#[derive(Default)]
struct Tap {
    meter: MeterSink,
    silent_frames: AtomicU64,
    frames: AtomicU64,
    /// Decoded-frame inter-arrival: largest gap and gaps over 40 ms (two frame periods).
    last_arrival: Mutex<Option<Instant>>,
    max_gap_us: AtomicU64,
    late_gaps: AtomicU64,
}

impl Tap {
    fn record(&self, key: &str, pcm: &[i16], timing: bool) {
        self.meter.on_frame(key, pcm);
        self.frames.fetch_add(1, Ordering::Relaxed);
        if pcm.iter().all(|s| *s == 0) {
            self.silent_frames.fetch_add(1, Ordering::Relaxed);
        }
        if timing {
            let now = Instant::now();
            if let Some(prev) = self.last_arrival.lock().unwrap().replace(now) {
                let gap = now.duration_since(prev).as_micros() as u64;
                self.max_gap_us.fetch_max(gap, Ordering::Relaxed);
                if gap > 40_000 {
                    self.late_gaps.fetch_add(1, Ordering::Relaxed);
                }
            }
        }
    }
    fn report(&self, key: &str) -> serde_json::Value {
        let level = self.meter.snapshot().remove(key).unwrap_or_default();
        json!({"frames": self.frames.load(Ordering::Relaxed), "silent_frames": self.silent_frames.load(Ordering::Relaxed),
               "rms": level.rms, "hz": level.estimated_frequency_hz,
               "max_gap_us": self.max_gap_us.load(Ordering::Relaxed), "gaps_over_40ms": self.late_gaps.load(Ordering::Relaxed)})
    }
}

struct TapSource(MicSource, Arc<Tap>);
impl AudioSource for TapSource {
    fn next_frame(&mut self, pcm: &mut [i16; FRAME]) {
        self.0.next_frame(pcm);
        self.1.record("sent", pcm, true);
    }
}

struct TapSink(Arc<SpeakerSink>, Arc<Tap>);
impl AudioSink for TapSink {
    fn on_frame(&self, peer: &str, pcm: &[i16]) {
        self.1.record("decoded", pcm, true);
        self.0.on_frame(peer, pcm);
    }
}

struct Client {
    session: Arc<VoiceSession>,
    controls: Arc<VoiceControls>,
    speaker: Arc<SpeakerSink>,
    sent: Arc<Tap>,
    decoded: Arc<Tap>,
    realtime: Arc<Realtime>,
    pump: tokio::task::JoinHandle<()>,
}

type DeviceCounters = [(&'static str, u64); 11];

impl Client {
    fn counters(&self) -> DeviceCounters {
        let c = &self.controls;
        let stats = self.session.stats();
        [
            ("capture_frames", c.capture_frames.load(Ordering::Relaxed)),
            (
                "capture_underrun_samples",
                c.capture_underruns.load(Ordering::Relaxed),
            ),
            ("sent_frames", self.sent.frames.load(Ordering::Relaxed)),
            (
                "sent_silent_frames",
                self.sent.silent_frames.load(Ordering::Relaxed),
            ),
            (
                "decoded_frames",
                self.decoded.frames.load(Ordering::Relaxed),
            ),
            (
                "decoded_silent_frames",
                self.decoded.silent_frames.load(Ordering::Relaxed),
            ),
            (
                "decoded_gaps_over_40ms",
                self.decoded.late_gaps.load(Ordering::Relaxed),
            ),
            ("playback_frames", c.playback_frames.load(Ordering::Relaxed)),
            (
                "playback_underrun_samples",
                c.playback_underruns.load(Ordering::Relaxed),
            ),
            ("rtp_sent", stats.sent_frames),
            ("rtp_received", stats.received_rtp.values().sum()),
        ]
    }

    fn stages(&self) -> serde_json::Value {
        let c = &self.controls;
        json!({"sent": self.sent.report("sent"), "decoded": self.decoded.report("decoded"),
               "capture_callbacks": c.capture_callbacks.load(Ordering::Relaxed),
               "capture_overruns": c.capture_overruns.load(Ordering::Relaxed),
               "capture_underrun_samples": c.capture_underruns.load(Ordering::Relaxed),
               "playback_callbacks": c.playback_callbacks.load(Ordering::Relaxed),
               "playback_underrun_samples": c.playback_underruns.load(Ordering::Relaxed),
               "mixer_silence_fill_samples": c.mixer_silence_fill_samples.load(Ordering::Relaxed),
               "mixer_dropped_samples": c.mixer_dropped_samples.load(Ordering::Relaxed),
               "mixer_late_ticks": c.mixer_late_ticks.load(Ordering::Relaxed),
               "max_callback_us": c.max_callback_ns.load(Ordering::Relaxed) / 1000})
    }
}

fn counter_deltas(before: DeviceCounters, after: DeviceCounters) -> serde_json::Value {
    let entries = after
        .into_iter()
        .zip(before)
        .map(|((name, current), (_, previous))| {
            (name.to_string(), json!(current.saturating_sub(previous)))
        });
    serde_json::Value::Object(entries.collect())
}

struct DeviceTraceLog([(&'static str, Arc<VoiceControls>); 2], Vec<Arc<Probe>>);

impl Drop for DeviceTraceLog {
    fn drop(&mut self) {
        for probe in &self.1 {
            eprintln!("DEVICE_PROBE_SILENCE {}", probe.silent_runs());
        }
        // The guard also runs on a failed assertion, so the failed window retains its callbacks.
        for (side, controls) in &self.0 {
            for (direction, rate, trace) in [
                (
                    "capture",
                    controls.capture_rate.load(Ordering::Relaxed),
                    controls.capture_callback_trace(),
                ),
                (
                    "playback",
                    controls.playback_rate.load(Ordering::Relaxed),
                    controls.playback_callback_trace(),
                ),
            ] {
                let Some((dropped, trace)) = trace else {
                    continue;
                };
                let mut previous = None;
                let rows: Vec<_> = trace
                    .into_iter()
                    .map(|sample| {
                        let interval = previous
                            .replace(sample.start_us)
                            .map(|start| sample.start_us.saturating_sub(start));
                        json!([
                            sample.start_us,
                            interval,
                            sample.elapsed_us,
                            sample.frames,
                            sample.queued_before,
                            sample.missed,
                            sample.cpu_us,
                            sample.voluntary_switches,
                            sample.preemptions,
                            sample.page_faults
                        ])
                    })
                    .collect();
                eprint!(
                    "{}",
                    devices::trace_line(
                        "DEVICE_CALLBACK_TRACE",
                        &json!({
                            "side": side, "direction": direction, "rate_hz": rate, "trace_overflow": dropped,
                            "columns": ["monotonic_start_us", "interval_us", "elapsed_us", "frames", "queued_before", "missed",
                                "cpu_us", "voluntary_switches", "preemptions", "page_faults"],
                            "callbacks": rows,
                        })
                    )
                );
            }
        }
    }
}

fn tracing_callbacks() -> bool {
    std::env::var("BRIDGE_AUDIO_TIMING_TRACE").as_deref() == Ok("1")
}

async fn client(
    base: &str,
    token: &str,
    channel: &str,
    server: &str,
    mic: &str,
    spk: &str,
) -> Client {
    let (rt, mut events) = Realtime::connect(base, token, T).await.expect("socket");
    let realtime = Arc::new(rt);
    let controls = if tracing_callbacks() {
        VoiceControls::with_callback_trace()
    } else {
        VoiceControls::new()
    };
    let (mic_id, spk_id) = (
        format!("pulseaudio:{mic}.monitor"),
        format!("pulseaudio:{spk}"),
    );
    let c2 = controls.clone();
    let (mic, speaker) = tokio::task::spawn_blocking(move || {
        (
            MicSource::open(Some(&mic_id), c2.clone()).expect("open mic"),
            SpeakerSink::open(Some(&spk_id), c2).expect("open speaker"),
        )
    })
    .await
    .unwrap();
    let (sent, decoded) = (Arc::new(Tap::default()), Arc::new(Tap::default()));
    let session = VoiceSession::join(
        realtime.clone(),
        channel,
        Some(server),
        Box::new(TapSource(mic, sent.clone())),
        Arc::new(TapSink(speaker.clone(), decoded.clone())),
    )
    .await
    .expect("voice join");
    let s = session.clone();
    let pump = tokio::spawn(async move {
        while let Some(ev) = events.recv().await {
            if let RealtimeEvent::Other { event, payload } = ev {
                let _ = s.handle_event(&event, &payload).await;
            }
        }
    });
    Client {
        session,
        controls,
        speaker,
        sent,
        decoded,
        realtime,
        pump,
    }
}

async fn settle() {
    tokio::time::sleep(Duration::from_millis(1500)).await;
}

fn evidence(step: &str, probe: &str, (rms, hz): (f64, f64), extra: serde_json::Value) {
    eprintln!(
        "DEVICE_EVIDENCE {}",
        json!({"step": step, "probe": probe, "rms": rms, "hz": hz, "extra": extra})
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn two_clients_talk_through_real_audio_devices() {
    assert_eq!(
        std::env::var("BRIDGE_AUDIO_FIXTURE").as_deref(),
        Ok("1"),
        "run inside scripts/audio-fixture.sh"
    );
    let base = std::env::var("BRIDGE_DEV_URL").expect("BRIDGE_DEV_URL");
    if tracing_callbacks() {
        eprintln!(
            "DEVICE_TRACE_CLOCK {}",
            json!({
                "wall_unix_us": SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_micros(),
                "monotonic_us": devices::callback_trace_time_us(),
            })
        );
    }

    // Enumeration and selection by stable id.
    let inputs = devices::input_devices().unwrap();
    let outputs = devices::output_devices().unwrap();
    eprintln!(
        "DEVICE_EVIDENCE {}",
        json!({"host": devices::host_name(), "inputs": inputs.iter().map(|d| &d.id).collect::<Vec<_>>(),
               "outputs": outputs.iter().map(|d| &d.id).collect::<Vec<_>>()})
    );
    for name in [
        "bridge_mic_a",
        "bridge_mic_b",
        "bridge_spk_a",
        "bridge_spk_b",
    ] {
        assert!(
            outputs.iter().any(|d| d.id == format!("pulseaudio:{name}")),
            "output {name} listed"
        );
        assert!(
            inputs
                .iter()
                .any(|d| d.id == format!("pulseaudio:{name}.monitor")),
            "input {name}.monitor listed"
        );
    }
    assert!(
        MicSource::open(Some("pulseaudio:no_such_device"), VoiceControls::new()).is_err(),
        "unknown device refused"
    );

    let api = Api::new(&base).unwrap();
    let mk = |tag: &str| {
        (
            format!("gpui_{tag}_{}", &random_id("x")[2..12]),
            format!("Gv-{}!", &random_id("p")[2..18]),
        )
    };
    let (ua, pa) = mk("dev_a");
    let (ub, pb) = mk("dev_b");
    let alice = api.register(&ua, &pa, "dev_a").await.unwrap();
    let bob = api.register(&ub, &pb, "dev_b").await.unwrap();
    let server = api
        .create_server(&alice.token, "GPUI aygıt testi")
        .await
        .unwrap();
    let voice = api
        .create_channel_of_kind(&alice.token, &server.id, "aygit-odasi", "voice")
        .await
        .unwrap();
    let code = api.create_invite(&alice.token, &server.id).await.unwrap();
    api.use_invite(&bob.token, &code).await.unwrap();

    let _tone_a = tone_into("bridge_mic_a", 440.0);
    let _tone_b = tone_into("bridge_mic_b", 660.0);
    let probe_a = Arc::new(Probe::new("bridge_spk_a")); // what Alice's speaker plays
    let probe_b = Arc::new(Probe::new("bridge_spk_b")); // what Bob's speaker plays
    let mic_probe_a = Arc::new(Probe::new("bridge_mic_a")); // the tone itself, before any client code
    let mic_probe_b = Arc::new(Probe::new("bridge_mic_b"));

    let a = client(
        &base,
        &alice.token,
        &voice.id,
        &server.id,
        "bridge_mic_a",
        "bridge_spk_a",
    )
    .await;
    let b = client(
        &base,
        &bob.token,
        &voice.id,
        &server.id,
        "bridge_mic_b",
        "bridge_spk_b",
    )
    .await;
    let _trace = tracing_callbacks().then(|| {
        DeviceTraceLog(
            [("alice", a.controls.clone()), ("bob", b.controls.clone())],
            vec![
                probe_a.clone(),
                probe_b.clone(),
                mic_probe_a.clone(),
                mic_probe_b.clone(),
            ],
        )
    });
    tokio::time::sleep(Duration::from_secs(4)).await;

    // 0. Every device stream runs in real time over a 2 s window (a starved playback stream
    //    plays mostly server-inserted silence while all client-side counters look healthy).
    let frames = |c: &Client| {
        (
            c.controls.capture_frames.load(Ordering::Relaxed),
            c.controls.playback_frames.load(Ordering::Relaxed),
        )
    };
    let media_before_window = tracing_callbacks().then(|| (a.counters(), b.counters()));
    // Pulse path: the gated playback ratio is the frames the server consumed (sink read index,
    // `DeviceClock`); delivered frames stay in the evidence. cpal hosts: delivered frames, as before.
    let clocks0 = [
        a.speaker.device_clock_bounded(5),
        b.speaker.device_clock_bounded(5),
    ];
    let (fa0, fb0, t0) = (frames(&a), frames(&b), Instant::now());
    let window_start_us = devices::callback_trace_time_us();
    tokio::time::sleep(Duration::from_secs(2)).await;
    let (fa1, fb1, secs) = (frames(&a), frames(&b), t0.elapsed().as_secs_f64());
    let clocks1 = [
        a.speaker.device_clock_bounded(5),
        b.speaker.device_clock_bounded(5),
    ];
    let window_end_us = devices::callback_trace_time_us();
    if let Some((alice_before, bob_before)) = media_before_window {
        eprintln!(
            "DEVICE_REALTIME_WINDOW {}",
            json!({
                "start_us": window_start_us, "end_us": window_end_us, "seconds": secs,
                "alice": counter_deltas(alice_before, a.counters()), "alice_probe": probe_a.alignment(2.0),
                "bob": counter_deltas(bob_before, b.counters()), "bob_probe": probe_b.alignment(2.0),
            })
        );
    }
    let ratios = [("alice", &a, fa0, fa1, 0), ("bob", &b, fb0, fb1, 1)].map(|(side, c, f0, f1, i)| {
        let cap = (f1.0 - f0.0) as f64 / secs / c.controls.capture_rate.load(Ordering::Relaxed) as f64;
        let rate = c.controls.playback_rate.load(Ordering::Relaxed);
        let delivered = (f1.1 - f0.1) as f64 / secs / rate as f64;
        let consumed = clocks0[i].zip(clocks1[i]).map(|(c0, c1)| c1.ratio_since(&c0, rate, FIXTURE_QUANTUM_FRAMES));
        let (play, metric) = consumed.map_or((delivered, "client_delivered"), |(r, _)| (r, "server_consumed"));
        let rtt_us = |c: &Option<devices::DeviceClock>| c.map(|c| c.round_trip.as_micros() as u64);
        // Steady-state playback latency held on the server (written − consumed) plus the sink's.
        let held = |c: &Option<devices::DeviceClock>| c.map(|c| c.written_frames.saturating_sub(c.consumed_frames) as f64 * 1000.0 / rate as f64 + c.sink_latency_us as f64 / 1000.0);
        let buffered = [held(&clocks0[i]), held(&clocks1[i])];
        eprintln!("DEVICE_EVIDENCE {}", json!({"step": "realtime", "side": side, "capture_ratio": cap, "playback_ratio": play,
            "playback_ratio_metric": metric, "delivered_playback_ratio": delivered, "consumed_ratio_error_bound": consumed.map(|c| c.1),
            "clock_round_trip_us": [rtt_us(&clocks0[i]), rtt_us(&clocks1[i])],
            "server_buffered_ms": buffered}));
        (side, cap, play)
    });
    for (side, cap, play) in ratios {
        assert!(
            (0.95..1.05).contains(&cap),
            "{side}: capture runs at {cap:.3}× real time"
        );
        assert!(
            (0.95..1.05).contains(&play),
            "{side}: playback runs at {play:.3}× real time"
        );
    }
    // A consumed-frame edge whose timing request exceeded the bound is not a valid measurement.
    for c in clocks0.iter().chain(&clocks1).flatten() {
        assert!(
            c.round_trip <= devices::DEVICE_CLOCK_MAX_ROUND_TRIP,
            "device clock round trip {:?} above {:?}",
            c.round_trip,
            devices::DEVICE_CLOCK_MAX_ROUND_TRIP
        );
    }

    // 1. Each speaker plays the other's microphone.
    let (heard_a, silence_a) = probe_a.measure_window(2.0);
    let (heard_b, silence_b) = probe_b.measure_window(2.0);
    evidence(
        "open",
        "alice-speaker",
        heard_a,
        json!({"mic_level": a.controls.input_level(), "speaker_level": a.controls.output_level(), "stats": format!("{:?}", a.session.stats()), "longest_silence_ms": silence_a}),
    );
    evidence(
        "open",
        "bob-speaker",
        heard_b,
        json!({"mic_level": b.controls.input_level(), "speaker_level": b.controls.output_level(), "stats": format!("{:?}", b.session.stats()), "longest_silence_ms": silence_b}),
    );
    evidence("open", "alice-mic-sink", mic_probe_a.window(2.0), json!({}));
    evidence("open", "bob-mic-sink", mic_probe_b.window(2.0), json!({}));
    eprintln!(
        "DEVICE_EVIDENCE {}",
        json!({"step": "open-stages", "alice": a.stages(), "bob": b.stages()})
    );
    assert!(
        heard_a.0 > 0.05 && (heard_a.1 - 660.0).abs() < 25.0,
        "alice's speaker: {heard_a:?}"
    );
    assert!(
        heard_b.0 > 0.05 && (heard_b.1 - 440.0).abs() < 25.0,
        "bob's speaker: {heard_b:?}"
    );
    assert!(
        silence_a < 2.0 && silence_b < 2.0,
        "steady speakers lost {silence_a:.2} / {silence_b:.2} ms of tone"
    );
    for c in [&a, &b] {
        assert!(c.controls.input_level() > 0.2, "mic level metered");
        assert!(c.controls.output_level() > 0.05, "speaker level metered");
        assert!(c.controls.capture_callbacks.load(Ordering::Relaxed) > 100);
        assert!(c.controls.playback_callbacks.load(Ordering::Relaxed) > 100);
    }

    // 2. Mute: Bob's speaker goes silent; unmute restores the tone.
    let mute_us = devices::callback_trace_time_us();
    a.controls.set_muted(true);
    settle().await;
    let muted = probe_b.window(0.8);
    evidence(
        "alice-muted",
        "bob-speaker",
        muted,
        json!({
            "mute_us": mute_us,
            "transmitting": a.controls.transmitting(),
            "probe": probe_b.alignment(0.8),
        }),
    );
    assert!(muted.0 < 0.01, "muted microphone still heard: {muted:?}");
    // Unmute-to-ear latency: microphone gate opens → tone audible at Bob's speaker monitor.
    // Upper bound of the real path (capture period + pre-roll + Opus + SFU + jitter + mixer +
    // playback target), at 5 ms polling resolution on a 10 ms probe window.
    let (capture_before_unmute, playback_before_unmute) = (a.counters(), b.counters());
    a.controls.set_muted(false);
    let opened = Instant::now();
    let unmute_us = devices::callback_trace_time_us();
    let latency_ms = loop {
        tokio::time::sleep(Duration::from_millis(5)).await;
        if probe_b.window(0.01).0 > 0.05 {
            break opened.elapsed().as_millis();
        }
        assert!(
            opened.elapsed() < Duration::from_secs(3),
            "unmuted tone never reached Bob's speaker"
        );
    };
    settle().await;
    let (unmuted, unmuted_silence) = probe_b.measure_window(0.8);
    let unmute_measurement_us = devices::callback_trace_time_us();
    let (capture_after_unmute, playback_after_unmute) = (a.counters(), b.counters());
    evidence(
        "alice-unmuted",
        "bob-speaker",
        unmuted,
        json!({
            "unmute_to_ear_ms": latency_ms,
            "unmute_us": unmute_us,
            "measurement_us": unmute_measurement_us,
            "probe": probe_b.alignment(0.8),
            "longest_silence_ms": unmuted_silence,
            "alice_counter_deltas": counter_deltas(capture_before_unmute, capture_after_unmute),
            "bob_counter_deltas": counter_deltas(playback_before_unmute, playback_after_unmute),
        }),
    );
    evidence(
        "alice-unmuted-reference",
        "alice-mic-sink",
        mic_probe_a.window(0.8),
        json!({}),
    );
    assert!(latency_ms < 400, "unmute-to-ear latency {latency_ms} ms");
    assert!(
        unmuted.0 > 0.05 && (unmuted.1 - 440.0).abs() < 25.0,
        "{unmuted:?}"
    );
    assert!(
        unmuted_silence < 2.0,
        "speaker lost {unmuted_silence:.2} ms of tone after unmute"
    );

    // 3. Push-to-talk: silent until the key is held, silent again after release.
    a.controls.set_push_to_talk(true);
    settle().await;
    let released = probe_b.window(0.8);
    a.controls.set_talk_key(true);
    settle().await;
    let held = probe_b.window(0.8);
    a.controls.set_talk_key(false);
    settle().await;
    let released_again = probe_b.window(0.8);
    evidence("ptt-released", "bob-speaker", released, json!({}));
    evidence("ptt-held", "bob-speaker", held, json!({}));
    evidence(
        "ptt-released-again",
        "bob-speaker",
        released_again,
        json!({}),
    );
    assert!(
        released.0 < 0.01 && released_again.0 < 0.01,
        "{released:?} {released_again:?}"
    );
    assert!(held.0 > 0.05 && (held.1 - 440.0).abs() < 25.0, "{held:?}");
    a.controls.set_push_to_talk(false);

    // 4. Deafen Bob: his speaker is silent although RTP keeps arriving; he stops transmitting.
    b.controls.set_deafened(true);
    settle().await;
    let rtp_before = b.session.stats().received_rtp.values().sum::<u64>();
    tokio::time::sleep(Duration::from_millis(800)).await;
    let rtp_after = b.session.stats().received_rtp.values().sum::<u64>();
    let deaf_speaker = probe_b.window(0.8);
    let alice_hears_deaf_bob = probe_a.window(0.8);
    evidence(
        "bob-deafened",
        "bob-speaker",
        deaf_speaker,
        json!({"rtp_delta": rtp_after - rtp_before}),
    );
    evidence(
        "bob-deafened",
        "alice-speaker",
        alice_hears_deaf_bob,
        json!({}),
    );
    assert!(rtp_after > rtp_before, "media still flows while deafened");
    assert!(deaf_speaker.0 < 0.01, "{deaf_speaker:?}");
    assert!(
        alice_hears_deaf_bob.0 < 0.01,
        "deafen also mutes: {alice_hears_deaf_bob:?}"
    );
    b.controls.set_deafened(false);
    settle().await;
    let back = probe_b.window(0.8);
    evidence("bob-undeafened", "bob-speaker", back, json!({}));
    assert!(back.0 > 0.05 && (back.1 - 440.0).abs() < 25.0, "{back:?}");

    // 5. Real-time callbacks stayed short (they only touch lock-free rings and atomics).
    for (side, c) in [("alice", &a), ("bob", &b)] {
        let max_us = c.controls.max_callback_ns.load(Ordering::Relaxed) / 1000;
        eprintln!(
            "DEVICE_EVIDENCE {}",
            json!({"side": side, "max_callback_us": max_us,
                   "capture_callbacks": c.controls.capture_callbacks.load(Ordering::Relaxed),
                   "playback_callbacks": c.controls.playback_callbacks.load(Ordering::Relaxed),
                   "capture_overruns": c.controls.capture_overruns.load(Ordering::Relaxed),
                   "capture_underrun_samples": c.controls.capture_underruns.load(Ordering::Relaxed),
                   "playback_underrun_samples": c.controls.playback_underruns.load(Ordering::Relaxed)})
        );
        assert!(max_us < 2_000, "{side}: a device callback took {max_us} µs");
        // Stated bound: over the whole session the sender may fill at most one 20 ms frame with
        // silence because capture fell behind (pre-roll absorbs scheduling jitter).
        let under = c.controls.capture_underruns.load(Ordering::Relaxed);
        assert!(
            under <= FRAME as u64,
            "{side}: {under} capture underrun samples"
        );
    }
    eprintln!(
        "DEVICE_EVIDENCE {}",
        json!({"step": "final-stages", "alice": a.stages(), "bob": b.stages()})
    );

    // 6. Leave and release devices.
    for (side, c) in [("alice", a), ("bob", b)] {
        let started = Instant::now();
        c.session.leave().await;
        assert!(c.session.media_closed().await);
        let media_closed_ms = started.elapsed().as_millis();
        c.speaker.close();
        let speaker_closed_ms = started.elapsed().as_millis();
        c.pump.abort();
        let _ = c.pump.await;
        drop(c.session);
        Arc::try_unwrap(c.realtime)
            .unwrap_or_else(|_| panic!("retained signaling owner"))
            .close()
            .await;
        eprintln!(
            "DEVICE_TEARDOWN {}",
            json!({
                "side": side, "media_closed_ms": media_closed_ms, "speaker_closed_ms": speaker_closed_ms,
                "signaling_closed_ms": started.elapsed().as_millis(),
            })
        );
    }
    let quiet = Instant::now();
    tokio::time::sleep(Duration::from_millis(800)).await;
    let after = probe_a.window(0.5);
    evidence(
        "after-leave",
        "alice-speaker",
        after,
        json!({"waited_ms": quiet.elapsed().as_millis()}),
    );
    assert!(after.0 < 0.01, "speaker silent after leave: {after:?}");
    let started = Instant::now();
    drop((probe_a, probe_b, mic_probe_a, mic_probe_b, _tone_a, _tone_b));
    eprintln!(
        "DEVICE_TEARDOWN {}",
        json!({"phase": "fixture_streams_closed", "elapsed_ms": started.elapsed().as_millis()})
    );
    eprintln!("DEVICE_EVIDENCE {}", json!({"result": "ok"}));
}
