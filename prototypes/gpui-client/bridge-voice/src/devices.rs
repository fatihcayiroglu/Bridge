//! OS audio devices for voice (feature `devices`): microphone capture into the Opus sender and
//! decoded remote audio out to the speaker, with mute, deafen, push-to-talk and live levels.
//!
//! Real-time rule: the device callbacks never block, lock or allocate. They only move samples
//! through lock-free SPSC rings (`rtrb`) and update atomics. Everything else (resampling, mixing,
//! Opus) runs on ordinary threads:
//!
//! ```text
//! mic callback ──ring──▶ MicSource::next_frame (sender thread: resample → 48 kHz mono, echo and noise, gate)
//! decoder threads ─▶ Mixer queues ─▶ mixer thread (20 ms: sum peers, resample) ──ring──▶ speaker callback
//!                                          └──ring (what is played, 48 kHz mono)──▶ MicSource's echo canceller
//! ```
//!
//! cpal's default host is used: on Linux the PulseAudio protocol (PipeWire's pipewire-pulse,
//! PulseAudio, WSLg) when a server is reachable, else ALSA; WASAPI on Windows.

use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering},
    },
    thread::JoinHandle,
    time::{Duration, Instant},
};

use cpal::{
    SampleFormat, Stream, StreamConfig,
    traits::{DeviceTrait, HostTrait, StreamTrait},
};
use rtrb::{Consumer, Producer, RingBuffer};

use crate::{
    Result, VoiceError,
    audio::{AudioSink, AudioSource, FRAME, RATE},
    keep_time::keep_time,
    processing::{Filters, Processing},
};

/// Ring capacity: 500 ms at the device rate (and channel count) is plenty of slack while the
/// sender and mixer threads run on 20 ms ticks.
const RING_MS: usize = 500;
/// Keep latency bounded: if more than this is queued, the oldest audio is dropped.
const MAX_QUEUED_MS: usize = 120;
/// Device period requested from the audio server. With `BufferSize::Default` PulseAudio (and
/// pipewire-pulse) choose very long fragments, so capture arrives in bursts that the latency
/// bound above would cut into gaps (seen 2026-12-03: tones measured at about half frequency).
const PERIOD_MS: u32 = 10;
/// Playback period. cpal's fixed playback buffer is two periods; at 10 ms that 20 ms target is
/// below a PipeWire quantum (1024 frames ≈ 21.3 ms at 48 kHz), so the server starved and pulled
/// about 30% of real time, filling the rest with silence (seen 2026-12-03, stage taps: sent and
/// decoded audio clean, playback callbacks ~29/s). 25 ms gives a 50 ms target.
const PLAYBACK_PERIOD_MS: u32 = 25;
/// Linux PulseAudio-protocol streams (pipewire-pulse, PulseAudio, WSLg) are opened directly with
/// explicit server-side buffer attributes; see [`pulse`]. Playback keeps this much queued on the
/// server and asks for data in `PULSE_PLAYBACK_MINREQ_MS` requests.
pub const PULSE_PLAYBACK_TLENGTH_MS: u32 = 100;
pub const PULSE_PLAYBACK_MINREQ_MS: u32 = 10;
/// Capture keeps the 10 ms fragment ([`PERIOD_MS`]) but lets the server hold this much before
/// dropping, so a stalled client thread or a frozen VM delays capture instead of losing it.
pub const PULSE_CAPTURE_MAXLENGTH_MS: u32 = 250;
/// Mixer period: one 20 ms frame per peer per tick.
const MIXER_TICK_MS: usize = 20;
/// Speaker ring policy on the Linux PulseAudio-protocol path: the mixer keeps at least
/// `PULSE_RING_RESERVE_MS` queued (padding with silence only when the ring ran that low, e.g. at
/// start), so the catch-up write after a stalled callback is served from audio already mixed, and
/// holds up to `PULSE_RING_MAX_MS` so audio mixed during a stall is not dropped.
pub const PULSE_RING_RESERVE_MS: usize = 10;
pub const PULSE_RING_MAX_MS: usize = 150;
/// After a late wake (thread stall, VM freeze) the mixer runs the missed 20 ms ticks back to back
/// up to this far behind, instead of skipping them.
const MIXER_CATCH_UP_MS: u64 = 150;
/// Sender pre-roll: audio is not sent until this much is queued, and after a capture underrun it
/// is refilled, so scheduling jitter shows up as one counted gap instead of spliced silence.
const PREROLL_MS: usize = 40;

/// Capture: the device's default format and rate with an explicit short period, clamped to what
/// the device supports.
pub fn low_latency_config(supported: &cpal::SupportedStreamConfig) -> StreamConfig {
    config_with_period(supported, PERIOD_MS)
}

/// Playback: as [`low_latency_config`] with a period that keeps the server-side target above
/// one audio-server quantum.
pub fn playback_config(supported: &cpal::SupportedStreamConfig) -> StreamConfig {
    config_with_period(supported, PLAYBACK_PERIOD_MS)
}

fn config_with_period(supported: &cpal::SupportedStreamConfig, period_ms: u32) -> StreamConfig {
    let mut config = supported.config();
    let want = config.sample_rate * period_ms / 1000;
    config.buffer_size = match *supported.buffer_size() {
        cpal::SupportedBufferSize::Range { min, max } => {
            cpal::BufferSize::Fixed(want.clamp(min, max))
        }
        cpal::SupportedBufferSize::Unknown => cpal::BufferSize::Fixed(want),
    };
    config
}

fn dev_err(what: &str, e: impl std::fmt::Display) -> VoiceError {
    VoiceError::Device(format!("{what}: {e}"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceInfo {
    /// Stable identifier (`host:device`) for selection; survives a restart.
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

/// The audio host for this process. Use it instead of `cpal::default_host()`, which silently falls
/// back to ALSA on Linux when the user has no PulseAudio cookie file.
///
/// On Linux all callers share one connection to the audio server. The PulseAudio client library does
/// not close the connection of a client that is dropped while it is idle: its thread goes on waiting
/// for a message that never comes. With a new host for every call, each time somebody joined a voice
/// channel four connections stayed open, and the server has 64 for the whole desktop.
pub fn host() -> Arc<cpal::Host> {
    #[cfg(target_os = "linux")]
    {
        static SHARED: Mutex<Option<Arc<cpal::Host>>> = Mutex::new(None);
        let shared = SHARED.lock().unwrap().clone();
        // The request fails when the server was restarted since.
        if let Some(host) = shared.filter(|host| host.devices().is_ok()) {
            return host;
        }
        let host = Arc::new(connect_host());
        if host.id() == cpal::HostId::PulseAudio {
            *SHARED.lock().unwrap() = Some(host.clone());
        }
        host
    }
    #[cfg(not(target_os = "linux"))]
    Arc::new(connect_host())
}

fn connect_host() -> cpal::Host {
    #[cfg(target_os = "linux")]
    if pulseaudio::socket_path_from_env().is_some()
        && pulseaudio::cookie_path_from_env().is_none()
        && let Some(home) = std::env::home_dir()
    {
        // Best effort, as before: without a cookie cpal chooses ALSA.
        let _ = create_pulse_cookie(&home.join(".config/pulse"));
    }
    cpal::default_host()
}

/// libpulse creates this file when it is missing; the Rust client sends an empty cookie instead,
/// which pipewire-pulse refuses (Ubuntu 24.04, PipeWire 1.0.5, 2026-12-08). An existing file is
/// never changed, and other processes only ever see all 256 bytes.
#[cfg(target_os = "linux")]
fn create_pulse_cookie(dir: &std::path::Path) -> std::io::Result<()> {
    use std::{
        fs,
        io::{Read, Write},
        os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    };
    static ATTEMPT: AtomicU32 = AtomicU32::new(0);
    let mut cookie = [0u8; 256];
    fs::File::open("/dev/urandom")?.read_exact(&mut cookie)?;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    let part = dir.join(format!(
        "cookie.{}.{}",
        std::process::id(),
        ATTEMPT.fetch_add(1, Ordering::Relaxed)
    ));
    let written = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&part)
        .and_then(|mut file| file.write_all(&cookie))
        .and_then(|()| fs::hard_link(&part, dir.join("cookie")));
    let _ = fs::remove_file(&part);
    written
}

pub fn host_name() -> String {
    format!("{:?}", host().id())
}

fn list(input: bool) -> Result<Vec<DeviceInfo>> {
    let host = host();
    let default = if input {
        host.default_input_device()
    } else {
        host.default_output_device()
    }
    .and_then(|d| d.id().ok());
    let devices = if input {
        host.input_devices()
            .map_err(|e| dev_err("input devices", e))?
            .collect::<Vec<_>>()
    } else {
        host.output_devices()
            .map_err(|e| dev_err("output devices", e))?
            .collect::<Vec<_>>()
    };
    Ok(devices
        .into_iter()
        .filter_map(|d| {
            let id = d.id().ok()?;
            let name = d
                .description()
                .map(|x| x.name().to_string())
                .unwrap_or_else(|_| id.to_string());
            Some(DeviceInfo {
                is_default: Some(&id) == default.as_ref(),
                id: id.to_string(),
                name,
            })
        })
        .collect())
}

pub fn input_devices() -> Result<Vec<DeviceInfo>> {
    list(true)
}

pub fn output_devices() -> Result<Vec<DeviceInfo>> {
    list(false)
}

fn pick(input: bool, id: Option<&str>) -> Result<cpal::Device> {
    let host = host();
    match id {
        Some(id) => {
            let parsed: cpal::DeviceId = id.parse().map_err(|e| dev_err("device id", e))?;
            host.device_by_id(&parsed)
                .ok_or_else(|| VoiceError::Device(format!("device {id} not found")))
        }
        None if input => host
            .default_input_device()
            .ok_or_else(|| VoiceError::Device("no input device".into())),
        None => host
            .default_output_device()
            .ok_or_else(|| VoiceError::Device("no output device".into())),
    }
}

/// How loud each person is heard. Only the mixer thread and whoever changes it take the lock, never
/// a callback of a device.
#[derive(Debug, Default)]
struct Volumes {
    of_people: HashMap<String, f32>,
    places: HashMap<String, Place>,
    owners: HashMap<String, String>,
}

impl Volumes {
    fn of(&self, producer: &str) -> f32 {
        let of_person = |user| self.of_people.get(user);
        let volume = self.owners.get(producer).and_then(of_person);
        volume.map_or(1., |v| v.clamp(0., 2.))
    }

    /// The same for the left and the right ear, with the place this person is heard from.
    fn ears(&self, producer: &str) -> [f32; 2] {
        let user = self.owners.get(producer);
        let place = user.and_then(|user| self.places.get(user));
        let [left, right] = place.map_or([1., 1.], |p| p.ears());
        let volume = self.of(producer);
        [volume * left, volume * right]
    }
}

/// Where somebody is heard from.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Place {
    /// 1 is close by, 0 is out of earshot.
    pub gain: f32,
    /// -1 is left, 1 is right.
    pub pan: f32,
}

impl Place {
    /// Straight ahead is as loud as without a place; to a side only the other ear hears less.
    fn ears(self) -> [f32; 2] {
        let (gain, pan) = (self.gain.clamp(0., 1.), self.pan.clamp(-1., 1.));
        [gain * (1. - pan).min(1.), gain * (1. + pan).min(1.)]
    }
}

/// What the ring to the speaker holds: one sound for both ears, or one for each.
#[doc(hidden)]
pub trait Sound: Copy + Send + 'static {
    fn of(ears: [f32; 2]) -> Self;
    fn ears(self) -> [f32; 2];
}

impl Sound for f32 {
    fn of([left, right]: [f32; 2]) -> Self {
        (left + right) / 2.
    }
    fn ears(self) -> [f32; 2] {
        [self; 2]
    }
}

impl Sound for [f32; 2] {
    fn of(ears: [f32; 2]) -> Self {
        ears
    }
    fn ears(self) -> [f32; 2] {
        self
    }
}

/// Voice controls and meters (read by the UI, written by callbacks/threads); lock-free for callbacks.
#[derive(Debug, Default)]
pub struct VoiceControls {
    volumes: Mutex<Volumes>,
    muted: AtomicBool,
    deafened: AtomicBool,
    push_to_talk: AtomicBool,
    talk_key_down: AtomicBool,
    /// f32 bits: peak of the last capture block, 0..1.
    input_level: AtomicU32,
    /// f32 bits: peak of the last playback block, 0..1.
    output_level: AtomicU32,
    pub capture_callbacks: AtomicU64,
    pub playback_callbacks: AtomicU64,
    /// Device frames (per channel) delivered by capture and requested by playback: their rate
    /// against the clock shows whether each device runs in real time.
    pub capture_frames: AtomicU64,
    pub playback_frames: AtomicU64,
    /// Sample rates the devices were opened at (0 until opened).
    pub capture_rate: AtomicU32,
    pub playback_rate: AtomicU32,
    /// Samples a full ring could not take (capture) or an empty ring could not give (playback).
    pub capture_overruns: AtomicU64,
    pub playback_underruns: AtomicU64,
    /// Samples the sender had to fill with silence after pre-roll because capture fell behind.
    pub capture_underruns: AtomicU64,
    /// Longest callback duration seen, in nanoseconds.
    pub max_callback_ns: AtomicU64,
    /// Diagnostics for the intermittent slow-playback defect (2026-12-03, Candidates B and C):
    /// inter-arrival and size of playback callbacks. `playback_last_callback_us` is 0 before the
    /// first callback; `playback_callback_min_frames` is `u64::MAX` until then.
    pub playback_last_callback_us: AtomicU64,
    pub playback_callback_max_gap_us: AtomicU64,
    pub playback_callback_gaps_over_40ms: AtomicU64,
    pub playback_callback_min_frames: AtomicU64,
    pub playback_callback_max_frames: AtomicU64,
    /// Mixer diagnostics: device samples of silence the mixer queued for the speaker on ticks
    /// where no peer frame was waiting (after the first peer frame), samples of mixed audio it
    /// could not queue because the device ring was at its latency bound, and ticks that woke
    /// later than one tick period after their deadline.
    pub mixer_silence_fill_samples: AtomicU64,
    pub mixer_dropped_samples: AtomicU64,
    pub mixer_late_ticks: AtomicU64,
    /// Fault injection for the fixture reproducer only (0 = off, the default): every
    /// `inject_playback_stall_every`-th playback callback first sleeps this many µs, which delays
    /// the stream's write exactly like the scheduling stalls seen in the WSL fixture.
    #[doc(hidden)]
    pub inject_playback_stall_us: AtomicU64,
    #[doc(hidden)]
    pub inject_playback_stall_every: AtomicU64,
    /// Device threads that got real-time scheduling (Linux PulseAudio-protocol streams).
    pub realtime_threads: AtomicU32,
    /// The filters the person turned off (all are on by default, as in browsers).
    echo_off: AtomicBool,
    noise_off: AtomicBool,
    gain_off: AtomicBool,
    /// What the speaker plays, for the microphone's echo canceller: left here by the speaker, taken by the microphone.
    played: Mutex<Option<Consumer<f32>>>,
    /// D15-04-12: what the echo canceller and noise suppressor cost on the sender thread. Frames processed, the time
    /// they took together and the longest one, in nanoseconds.
    pub processed_frames: AtomicU64,
    pub processing_ns: AtomicU64,
    pub max_processing_ns: AtomicU64,
    /// f32 bits: how many dB of echo the canceller takes away (NaN until it has measured it).
    echo_reduction: AtomicU32,
    callback_trace: Option<DeviceCallbackTrace>,
}

/// One complete diagnostic line. Print it with `eprint!("{line}")`: stderr is unbuffered, so
/// formatting a JSON value straight into it makes one system call per JSON token. On a slow log
/// file that took longer than the test itself and ran a failed trial into its timeout
/// (2026-12-08, about 126 s for 335 KB).
pub fn trace_line(label: &str, value: &serde_json::Value) -> String {
    format!("{label} {value}\n")
}

static CALLBACK_EPOCH: LazyLock<Instant> = LazyLock::new(Instant::now);

/// Microseconds on the process-wide clock used by the audio device traces.
pub fn callback_trace_time_us() -> u64 {
    callback_time_us(Instant::now())
}

fn callback_time_us(started: Instant) -> u64 {
    1 + started
        .saturating_duration_since(*CALLBACK_EPOCH)
        .as_micros() as u64
}

#[derive(Debug, Default)]
struct DeviceCallbackTrace {
    capture: CallbackTrace,
    playback: CallbackTrace,
}

#[derive(Debug)]
struct CallbackTrace {
    slots: Box<[CallbackTraceSlot]>,
    written: AtomicUsize,
    dropped: AtomicU64,
}

#[derive(Debug, Default)]
struct CallbackTraceSlot {
    start_us: AtomicU64,
    elapsed_us: AtomicU64,
    frames: AtomicU64,
    queued_before: AtomicU64,
    missed: AtomicU64,
    cpu_us: AtomicU64,
    voluntary_switches: AtomicU64,
    preemptions: AtomicU64,
    page_faults: AtomicU64,
}

/// What the kernel charged the calling thread so far. Two readings around a callback tell work
/// (`cpu_ns` grows with elapsed time) from another thread running instead (it does not, and
/// `preemptions` grows). A virtual machine charges time its virtual CPU was paused as work.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct ThreadUsage {
    cpu_ns: u64,
    voluntary_switches: u64,
    preemptions: u64,
    page_faults: u64,
}

impl ThreadUsage {
    #[cfg(target_os = "linux")]
    fn now() -> Self {
        // SAFETY: both calls only write the plain structs passed to them, which outlive the calls.
        let (cpu, usage) = unsafe {
            let mut cpu: libc::timespec = std::mem::zeroed();
            let mut usage: libc::rusage = std::mem::zeroed();
            libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut cpu);
            libc::getrusage(libc::RUSAGE_THREAD, &mut usage);
            (cpu, usage)
        };
        Self {
            cpu_ns: cpu.tv_sec as u64 * 1_000_000_000 + cpu.tv_nsec as u64,
            voluntary_switches: usage.ru_nvcsw as u64,
            preemptions: usage.ru_nivcsw as u64,
            page_faults: (usage.ru_minflt + usage.ru_majflt) as u64,
        }
    }

    #[cfg(not(target_os = "linux"))]
    fn now() -> Self {
        Self::default()
    }
}

#[derive(Debug)]
pub struct CallbackTraceSample {
    pub start_us: u64,
    pub elapsed_us: u64,
    pub frames: u64,
    pub queued_before: u64,
    pub missed: u64,
    /// Thread CPU time, context switches and page faults around the callback (Linux; else 0).
    pub cpu_us: u64,
    pub voluntary_switches: u64,
    pub preemptions: u64,
    pub page_faults: u64,
}

impl Default for CallbackTrace {
    fn default() -> Self {
        Self {
            slots: (0..4096).map(|_| CallbackTraceSlot::default()).collect(),
            written: AtomicUsize::new(0),
            dropped: AtomicU64::new(0),
        }
    }
}

impl CallbackTrace {
    /// Each trace has one writer. Publishing the written length exposes only complete records.
    fn record(&self, started: Instant, frames: u64, queued_before: usize, missed: u64) {
        let index = self.written.load(Ordering::Relaxed);
        let Some(slot) = self.slots.get(index) else {
            self.dropped.fetch_add(1, Ordering::Relaxed);
            return;
        };
        slot.start_us
            .store(callback_time_us(started), Ordering::Relaxed);
        slot.elapsed_us
            .store(started.elapsed().as_micros() as u64, Ordering::Relaxed);
        slot.frames.store(frames, Ordering::Relaxed);
        slot.queued_before
            .store(queued_before as u64, Ordering::Relaxed);
        slot.missed.store(missed, Ordering::Relaxed);
        self.written.store(index + 1, Ordering::Release);
    }

    /// Adds the thread's usage since `before` to the record just written. Called after the
    /// callback's duration is taken, so these system calls are never part of the measurement.
    /// A snapshot taken in between shows zeros for that newest record only.
    fn record_usage(&self, index: usize, before: ThreadUsage) {
        let Some(slot) = self.slots.get(index) else {
            return;
        };
        let after = ThreadUsage::now();
        slot.cpu_us.store(
            after.cpu_ns.saturating_sub(before.cpu_ns) / 1000,
            Ordering::Relaxed,
        );
        slot.voluntary_switches.store(
            after.voluntary_switches - before.voluntary_switches,
            Ordering::Relaxed,
        );
        slot.preemptions
            .store(after.preemptions - before.preemptions, Ordering::Relaxed);
        slot.page_faults
            .store(after.page_faults - before.page_faults, Ordering::Relaxed);
    }

    fn snapshot(&self) -> (u64, Vec<CallbackTraceSample>) {
        let end = self.written.load(Ordering::Acquire);
        let samples = self.slots[..end]
            .iter()
            .map(|slot| CallbackTraceSample {
                start_us: slot.start_us.load(Ordering::Relaxed),
                elapsed_us: slot.elapsed_us.load(Ordering::Relaxed),
                frames: slot.frames.load(Ordering::Relaxed),
                queued_before: slot.queued_before.load(Ordering::Relaxed),
                missed: slot.missed.load(Ordering::Relaxed),
                cpu_us: slot.cpu_us.load(Ordering::Relaxed),
                voluntary_switches: slot.voluntary_switches.load(Ordering::Relaxed),
                preemptions: slot.preemptions.load(Ordering::Relaxed),
                page_faults: slot.page_faults.load(Ordering::Relaxed),
            })
            .collect();
        (self.dropped.load(Ordering::Relaxed), samples)
    }
}

impl VoiceControls {
    pub fn new() -> Arc<Self> {
        // Initialize the clock before the first real-time callback uses it.
        LazyLock::force(&CALLBACK_EPOCH);
        Arc::new(Self {
            playback_callback_min_frames: AtomicU64::new(u64::MAX),
            echo_reduction: AtomicU32::new(f32::NAN.to_bits()),
            ..Self::default()
        })
    }

    /// Enable bounded per-callback recording for an isolated device diagnostic.
    pub fn with_callback_trace() -> Arc<Self> {
        LazyLock::force(&CALLBACK_EPOCH);
        Arc::new(Self {
            playback_callback_min_frames: AtomicU64::new(u64::MAX),
            echo_reduction: AtomicU32::new(f32::NAN.to_bits()),
            callback_trace: Some(DeviceCallbackTrace::default()),
            ..Self::default()
        })
    }

    pub fn capture_callback_trace(&self) -> Option<(u64, Vec<CallbackTraceSample>)> {
        self.callback_trace
            .as_ref()
            .map(|trace| trace.capture.snapshot())
    }

    pub fn playback_callback_trace(&self) -> Option<(u64, Vec<CallbackTraceSample>)> {
        self.callback_trace
            .as_ref()
            .map(|trace| trace.playback.snapshot())
    }

    /// How loud each person is heard, by user id: 1.0 is as sent. Who is not named is heard as sent.
    pub fn set_volumes(&self, of_people: HashMap<String, f32>) {
        self.volumes.lock().unwrap().of_people = of_people;
    }

    /// Where people are heard from, by user id. Who is not named is heard as if beside one.
    pub fn set_places(&self, places: HashMap<String, Place>) {
        self.volumes.lock().unwrap().places = places;
    }

    /// Who sends which sound: producer id → user id.
    pub fn set_owners(&self, owners: &HashMap<String, String>) {
        let mut volumes = self.volumes.lock().unwrap();
        if volumes.owners != *owners {
            volumes.owners = owners.clone();
        }
    }

    pub fn set_muted(&self, on: bool) {
        self.muted.store(on, Ordering::Relaxed);
    }
    /// Deafen silences playback and, like common voice apps, also stops transmitting.
    pub fn set_deafened(&self, on: bool) {
        self.deafened.store(on, Ordering::Relaxed);
    }
    pub fn set_push_to_talk(&self, on: bool) {
        self.push_to_talk.store(on, Ordering::Relaxed);
    }
    pub fn set_talk_key(&self, down: bool) {
        self.talk_key_down.store(down, Ordering::Relaxed);
    }
    pub fn muted(&self) -> bool {
        self.muted.load(Ordering::Relaxed)
    }
    pub fn deafened(&self) -> bool {
        self.deafened.load(Ordering::Relaxed)
    }
    pub fn push_to_talk(&self) -> bool {
        self.push_to_talk.load(Ordering::Relaxed)
    }
    /// Whether captured audio is sent now.
    pub fn transmitting(&self) -> bool {
        !self.muted()
            && !self.deafened()
            && (!self.push_to_talk() || self.talk_key_down.load(Ordering::Relaxed))
    }
    /// The echo canceller, the noise suppressor and the automatic gain of the microphone; a change applies from the
    /// next frame.
    pub fn set_filters(&self, filters: Filters) {
        self.echo_off.store(!filters.echo, Ordering::Relaxed);
        self.noise_off.store(!filters.noise, Ordering::Relaxed);
        self.gain_off.store(!filters.gain, Ordering::Relaxed);
    }
    pub fn filters(&self) -> Filters {
        Filters {
            echo: !self.echo_off.load(Ordering::Relaxed),
            noise: !self.noise_off.load(Ordering::Relaxed),
            gain: !self.gain_off.load(Ordering::Relaxed),
        }
    }
    /// How many dB of echo the canceller takes away now, once it has measured it.
    pub fn echo_reduction_db(&self) -> Option<f32> {
        let db = f32::from_bits(self.echo_reduction.load(Ordering::Relaxed));
        db.is_finite().then_some(db)
    }
    /// The average time the filters took for a 20 ms frame, once a frame was processed.
    pub fn processing_per_frame(&self) -> Option<Duration> {
        let frames = self.processed_frames.load(Ordering::Relaxed);
        (frames > 0)
            .then(|| Duration::from_nanos(self.processing_ns.load(Ordering::Relaxed) / frames))
    }
    pub fn input_level(&self) -> f32 {
        f32::from_bits(self.input_level.load(Ordering::Relaxed))
    }
    pub fn output_level(&self) -> f32 {
        f32::from_bits(self.output_level.load(Ordering::Relaxed))
    }
    fn note_callback(&self, started: Instant) {
        let ns = started.elapsed().as_nanos().min(u64::MAX as u128) as u64;
        self.max_callback_ns.fetch_max(ns, Ordering::Relaxed);
    }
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

// ── capture ──────────────────────────────────────────────────────────────────────────────────

/// The real-time capture step: down-mix to mono, push without blocking, meter. Pure function of
/// its inputs so the non-blocking contract is unit-tested without a device.
pub fn capture_block<T: Copy>(
    data: &[T],
    channels: usize,
    to_f32: impl Fn(T) -> f32,
    ring: &mut Producer<f32>,
    controls: &VoiceControls,
) {
    let usage = controls.callback_trace.as_ref().map(|trace| {
        (
            &trace.capture,
            trace.capture.written.load(Ordering::Relaxed),
            ThreadUsage::now(),
        )
    });
    let started = Instant::now();
    let trace = controls
        .callback_trace
        .as_ref()
        .map(|trace| (&trace.capture, ring.buffer().capacity() - ring.slots()));
    let mut peak = 0f32;
    let mut dropped = 0u64;
    for frame in data.chunks(channels.max(1)) {
        let s = frame.iter().map(|&x| to_f32(x)).sum::<f32>() / frame.len() as f32;
        peak = peak.max(s.abs());
        if ring.push(s).is_err() {
            dropped += 1;
        }
    }
    controls
        .input_level
        .store(peak.min(1.0).to_bits(), Ordering::Relaxed);
    controls.capture_callbacks.fetch_add(1, Ordering::Relaxed);
    let frames = (data.len() / channels.max(1)) as u64;
    controls.capture_frames.fetch_add(frames, Ordering::Relaxed);
    if dropped > 0 {
        controls
            .capture_overruns
            .fetch_add(dropped, Ordering::Relaxed);
    }
    if let Some((trace, queued)) = trace {
        trace.record(started, frames, queued, dropped);
    }
    controls.note_callback(started);
    if let Some((trace, index, before)) = usage {
        trace.record_usage(index, before);
    }
}

/// Microphone → `AudioSource` for [`crate::VoiceSession::join`]. Holds the capture stream.
pub struct MicSource {
    ring: Consumer<f32>,
    resampler: Resampler,
    pending: VecDeque<f32>,
    scratch: Vec<f32>,
    processing: Processing,
    /// What the speaker played, from [`VoiceControls`]; the newest speaker's.
    played: Option<Consumer<f32>>,
    frame: [f32; FRAME],
    controls: Arc<VoiceControls>,
    max_queued: usize,
    preroll: usize,
    primed: bool,
    _stream: Option<DeviceStream>,
}

/// A running device stream: cpal's, or (Linux, PulseAudio protocol) one opened by [`pulse`].
enum DeviceStream {
    Cpal(#[allow(dead_code)] Stream),
    #[cfg(target_os = "linux")]
    Pulse(#[allow(dead_code)] pulse::PulseStream),
}

impl MicSource {
    /// Open `device` (an id from [`input_devices`], or the default) and start capturing.
    pub fn open(device: Option<&str>, controls: Arc<VoiceControls>) -> Result<Self> {
        let picked = pick(true, device)?;
        let supported = picked
            .default_input_config()
            .map_err(|e| dev_err("input config", e))?;
        let format = supported.sample_format();
        let config: StreamConfig = low_latency_config(&supported);
        let rate = config.sample_rate;
        controls.capture_rate.store(rate, Ordering::Relaxed);
        let channels = config.channels as usize;
        let (producer, consumer) = RingBuffer::new(rate as usize * RING_MS / 1000);
        #[cfg(target_os = "linux")]
        if let Some(target) = pulse::target(device, channels) {
            let stream = pulse::open_record(target, rate, channels, producer, controls.clone())?;
            return Ok(Self::with_stream(
                consumer,
                rate,
                controls,
                Some(DeviceStream::Pulse(stream)),
            ));
        }
        let device = picked;
        let c2 = controls.clone();
        let err = |e: cpal::Error| eprintln!("voice capture stream error: {e}");
        let stream = match format {
            SampleFormat::F32 => {
                let mut ring = producer;
                device.build_input_stream::<f32, _, _>(
                    config,
                    move |d, _| capture_block(d, channels, |x| x, &mut ring, &c2),
                    err,
                    None,
                )
            }
            SampleFormat::I16 => {
                let mut ring = producer;
                device.build_input_stream::<i16, _, _>(
                    config,
                    move |d, _| capture_block(d, channels, |x| x as f32 / 32768.0, &mut ring, &c2),
                    err,
                    None,
                )
            }
            SampleFormat::I32 => {
                let mut ring = producer;
                device.build_input_stream::<i32, _, _>(
                    config,
                    move |d, _| {
                        capture_block(d, channels, |x| x as f32 / 2_147_483_648.0, &mut ring, &c2)
                    },
                    err,
                    None,
                )
            }
            other => {
                return Err(VoiceError::Device(format!(
                    "unsupported input sample format {other:?}"
                )));
            }
        }
        .map_err(|e| dev_err("open input", e))?;
        stream.play().map_err(|e| dev_err("start input", e))?;
        Ok(Self::from_ring(consumer, rate, controls, Some(stream)))
    }

    /// The device-independent part (tests feed the ring directly).
    pub fn from_ring(
        ring: Consumer<f32>,
        device_rate: u32,
        controls: Arc<VoiceControls>,
        stream: Option<Stream>,
    ) -> Self {
        Self::with_stream(ring, device_rate, controls, stream.map(DeviceStream::Cpal))
    }

    fn with_stream(
        ring: Consumer<f32>,
        device_rate: u32,
        controls: Arc<VoiceControls>,
        stream: Option<DeviceStream>,
    ) -> Self {
        Self {
            ring,
            resampler: Resampler::new(device_rate, RATE),
            pending: VecDeque::with_capacity(FRAME * 8),
            scratch: Vec::with_capacity(FRAME * 8),
            processing: Processing::new(controls.filters()),
            played: None,
            frame: [0.0; FRAME],
            controls,
            max_queued: RATE as usize * MAX_QUEUED_MS / 1000,
            preroll: RATE as usize * PREROLL_MS / 1000,
            primed: false,
            _stream: stream,
        }
    }
}

impl MicSource {
    /// Tells the echo canceller what the speaker played since the last frame. A new speaker (another device) leaves a
    /// new ring; the old one is dropped with its speaker.
    fn hear_speaker(&mut self) {
        if let Ok(mut left) = self.controls.played.try_lock()
            && let Some(mut newest) = left.take()
        {
            // What it played before this microphone listened is too old to be the echo of anything now.
            if let Ok(old) = newest.read_chunk(newest.slots()) {
                old.commit_all();
            }
            self.played = Some(newest);
        }
        let Some(played) = &mut self.played else {
            return;
        };
        let waiting = played.slots();
        if let Ok(chunk) = played.read_chunk(waiting) {
            let (first, second) = chunk.as_slices();
            self.processing.render(first);
            self.processing.render(second);
            chunk.commit_all();
        }
    }

    /// The echo canceller and noise suppressor on one frame, with what they cost.
    fn clean(&mut self) {
        if !self.processing.filters().any() {
            return;
        }
        let started = Instant::now();
        self.processing.capture(&mut self.frame);
        let ns = started.elapsed().as_nanos().min(u64::MAX as u128) as u64;
        let c = &self.controls;
        c.processed_frames.fetch_add(1, Ordering::Relaxed);
        c.processing_ns.fetch_add(ns, Ordering::Relaxed);
        c.max_processing_ns.fetch_max(ns, Ordering::Relaxed);
        let reduction = self
            .processing
            .echo_reduction_db()
            .map_or(f32::NAN, |db| db as f32);
        c.echo_reduction
            .store(reduction.to_bits(), Ordering::Relaxed);
    }
}

impl AudioSource for MicSource {
    fn next_frame(&mut self, pcm: &mut [i16; FRAME]) {
        // The filters change between frames; what the speaker played is taken in every frame, so the echo canceller
        // keeps the room's echo path while the pre-roll fills.
        let started = Instant::now();
        self.processing.set(self.controls.filters());
        self.hear_speaker();
        let render_ns = started.elapsed().as_nanos().min(u64::MAX as u128) as u64;
        self.controls
            .processing_ns
            .fetch_add(render_ns, Ordering::Relaxed);
        let mut raw = Vec::with_capacity(self.ring.slots());
        while let Ok(s) = self.ring.pop() {
            raw.push(s);
        }
        self.scratch.clear();
        self.resampler.process(&raw, &mut self.scratch);
        self.pending.extend(self.scratch.iter().copied());
        // Bounded latency: drop the oldest audio beyond the limit.
        while self.pending.len() > self.max_queued + FRAME {
            self.pending.pop_front();
        }
        if !self.primed && self.pending.len() >= FRAME + self.preroll {
            self.primed = true;
        }
        if !self.primed {
            // Still filling the pre-roll: send silence, keep what was captured.
            pcm.fill(0);
            return;
        }
        if self.pending.len() < FRAME {
            // Capture fell behind: count it and refill the pre-roll rather than splicing
            // silence into the middle of the stream on every jittery tick.
            self.controls
                .capture_underruns
                .fetch_add((FRAME - self.pending.len()) as u64, Ordering::Relaxed);
            self.primed = false;
        }
        for s in self.frame.iter_mut() {
            *s = self.pending.pop_front().unwrap_or(0.0);
        }
        // Cleaned even while muted, so the echo canceller has the room when the person speaks again.
        self.clean();
        let transmit = self.controls.transmitting();
        for (out, s) in pcm.iter_mut().zip(self.frame) {
            *out = if transmit {
                (s.clamp(-1.0, 1.0) * 32767.0) as i16
            } else {
                0
            };
        }
    }
}

// ── playback ─────────────────────────────────────────────────────────────────────────────────

/// The real-time playback step: pop without blocking (silence on underrun or deafen), meter.
pub fn playback_block<T: Copy, S: Sound>(
    out: &mut [T],
    channels: usize,
    from_f32: impl Fn(f32) -> T,
    ring: &mut Consumer<S>,
    controls: &VoiceControls,
) {
    let stall = controls.inject_playback_stall_us.load(Ordering::Relaxed);
    if stall > 0 {
        let every = controls
            .inject_playback_stall_every
            .load(Ordering::Relaxed)
            .max(1);
        if controls.playback_callbacks.load(Ordering::Relaxed) % every == every - 1 {
            std::thread::sleep(Duration::from_micros(stall));
        }
    }
    let usage = controls.callback_trace.as_ref().map(|trace| {
        (
            &trace.playback,
            trace.playback.written.load(Ordering::Relaxed),
            ThreadUsage::now(),
        )
    });
    let started = Instant::now();
    let trace = controls
        .callback_trace
        .as_ref()
        .map(|trace| (&trace.playback, ring.slots()));
    let deaf = controls.deafened();
    let mut peak = 0f32;
    let mut missing = 0u64;
    for frame in out.chunks_mut(channels.max(1)) {
        let ears = match ring.pop() {
            Ok(s) => s.ears(),
            Err(_) => {
                missing += 1;
                [0.0; 2]
            }
        };
        let ears = if deaf { [0.0; 2] } else { ears };
        // One loudspeaker plays both.
        let ears = if channels == 1 {
            f32::of(ears).ears()
        } else {
            ears
        };
        peak = peak.max(ears[0].abs()).max(ears[1].abs());
        let sound = ears.map(|s| from_f32(s.clamp(-1.0, 1.0)));
        for (i, slot) in frame.iter_mut().enumerate() {
            *slot = sound[i % 2];
        }
    }
    controls
        .output_level
        .store(peak.min(1.0).to_bits(), Ordering::Relaxed);
    controls.playback_callbacks.fetch_add(1, Ordering::Relaxed);
    let frames = (out.len() / channels.max(1)) as u64;
    controls
        .playback_frames
        .fetch_add(frames, Ordering::Relaxed);
    let now_us = callback_time_us(started);
    let previous = controls
        .playback_last_callback_us
        .swap(now_us, Ordering::Relaxed);
    if previous != 0 {
        let gap = now_us.saturating_sub(previous);
        controls
            .playback_callback_max_gap_us
            .fetch_max(gap, Ordering::Relaxed);
        if gap > 40_000 {
            controls
                .playback_callback_gaps_over_40ms
                .fetch_add(1, Ordering::Relaxed);
        }
    }
    controls
        .playback_callback_min_frames
        .fetch_min(frames, Ordering::Relaxed);
    controls
        .playback_callback_max_frames
        .fetch_max(frames, Ordering::Relaxed);
    if missing > 0 {
        controls
            .playback_underruns
            .fetch_add(missing, Ordering::Relaxed);
    }
    if let Some((trace, queued)) = trace {
        trace.record(started, frames, queued, missing);
    }
    controls.note_callback(started);
    if let Some((trace, index, before)) = usage {
        trace.record_usage(index, before);
    }
}

/// Per-peer queues of decoded 48 kHz frames, mixed every 20 ms by the mixer thread.
#[derive(Default)]
struct MixerQueues {
    peers: HashMap<String, VecDeque<Vec<i16>>>,
}

/// Remote audio → speaker. Implements [`AudioSink`]; decoder threads call `on_frame`.
pub struct SpeakerSink {
    queues: Arc<Mutex<MixerQueues>>,
    stop: Arc<AtomicBool>,
    mixer: Mutex<Option<JoinHandle<()>>>,
    _stream: Mutex<Option<SendStream>>,
}

/// cpal streams are `Send` in 0.18; this wrapper only adds `Sync` by never sharing access
/// (it is held behind a Mutex; only [`SpeakerSink::device_clock`] uses it after construction).
struct SendStream(DeviceStream);

/// The server-side playback position of a PulseAudio-protocol stream (Linux only).
///
/// `consumed_frames` is the sink's read index (`GET_PLAYBACK_LATENCY` `read_offset`): frames the
/// server actually took from the stream, independent of the client's own write accounting. A
/// starved stream (server underrun, waiting for prebuf) stops advancing it. `written_frames` is the
/// server's write index, for comparison only.
///
/// Error bound of a rate computed from two samples `secs` apart: the read index moves in whole
/// graph cycles (one quantum, `q` frames, per edge) and the reply time is only known to within the
/// request round trip (±rtt/2 per edge), so |error| ≤ (2·q/rate + (rtt₀ + rtt₁)/2) / secs.
#[derive(Clone, Copy, Debug)]
pub struct DeviceClock {
    pub consumed_frames: u64,
    pub written_frames: u64,
    /// Midpoint of the timing request.
    pub sampled_at: Instant,
    pub round_trip: Duration,
    pub sink_latency_us: u64,
    pub playing: bool,
}

/// Largest accepted round trip of a [`DeviceClock`] sample: its timestamp (the request's
/// midpoint) is then within ±10 ms of the server's reply, i.e. ≤ 1 % of a 2 s window per pair of
/// edges, on top of the read index's one-quantum granularity.
pub const DEVICE_CLOCK_MAX_ROUND_TRIP: Duration = Duration::from_millis(20);

impl DeviceClock {
    /// Consumed frames per second since `earlier`, relative to `rate`, and the error bound of that
    /// ratio for a server quantum of `quantum_frames` (see the type's documentation).
    pub fn ratio_since(&self, earlier: &DeviceClock, rate: u32, quantum_frames: u64) -> (f64, f64) {
        let secs = self
            .sampled_at
            .duration_since(earlier.sampled_at)
            .as_secs_f64();
        let ratio = self.consumed_frames.saturating_sub(earlier.consumed_frames) as f64
            / secs
            / rate as f64;
        let bound = (2.0 * quantum_frames as f64 / rate as f64
            + (self.round_trip + earlier.round_trip).as_secs_f64() / 2.0)
            / secs;
        (ratio, bound)
    }
}

const MAX_PEER_FRAMES: usize = 6; // 120 ms per peer before the oldest frame is dropped

impl SpeakerSink {
    pub fn open(device: Option<&str>, controls: Arc<VoiceControls>) -> Result<Arc<Self>> {
        let picked = pick(false, device)?;
        let supported = picked
            .default_output_config()
            .map_err(|e| dev_err("output config", e))?;
        let format = supported.sample_format();
        let config: StreamConfig = playback_config(&supported);
        let rate = config.sample_rate;
        controls.playback_rate.store(rate, Ordering::Relaxed);
        let channels = config.channels as usize;
        let (producer, consumer) = RingBuffer::<[f32; 2]>::new(rate as usize * RING_MS / 1000);
        #[cfg(target_os = "linux")]
        if let Some(target) = pulse::target(device, channels) {
            let stream = pulse::open_playback(target, rate, channels, consumer, controls.clone())?;
            return Ok(Self::with_device_ring(
                producer,
                rate,
                controls,
                Some(DeviceStream::Pulse(stream)),
            ));
        }
        let device = picked;
        let c2 = controls.clone();
        let err = |e: cpal::Error| eprintln!("voice playback stream error: {e}");
        let stream = match format {
            SampleFormat::F32 => {
                let mut ring = consumer;
                device.build_output_stream::<f32, _, _>(
                    config,
                    move |d, _| playback_block(d, channels, |x| x, &mut ring, &c2),
                    err,
                    None,
                )
            }
            SampleFormat::I16 => {
                let mut ring = consumer;
                device.build_output_stream::<i16, _, _>(
                    config,
                    move |d, _| {
                        playback_block(d, channels, |x| (x * 32767.0) as i16, &mut ring, &c2)
                    },
                    err,
                    None,
                )
            }
            SampleFormat::I32 => {
                let mut ring = consumer;
                device.build_output_stream::<i32, _, _>(
                    config,
                    move |d, _| {
                        playback_block(
                            d,
                            channels,
                            |x| (x as f64 * 2_147_483_647.0) as i32,
                            &mut ring,
                            &c2,
                        )
                    },
                    err,
                    None,
                )
            }
            other => {
                return Err(VoiceError::Device(format!(
                    "unsupported output sample format {other:?}"
                )));
            }
        }
        .map_err(|e| dev_err("open output", e))?;
        stream.play().map_err(|e| dev_err("start output", e))?;
        Ok(Self::with_ring(producer, rate, controls, Some(stream)))
    }

    /// The device-independent part (tests drain the ring directly).
    pub fn with_ring(
        ring: Producer<impl Sound>,
        device_rate: u32,
        controls: Arc<VoiceControls>,
        stream: Option<Stream>,
    ) -> Arc<Self> {
        Self::with_device_ring(ring, device_rate, controls, stream.map(DeviceStream::Cpal))
    }

    fn with_device_ring(
        ring: Producer<impl Sound>,
        device_rate: u32,
        controls: Arc<VoiceControls>,
        stream: Option<DeviceStream>,
    ) -> Arc<Self> {
        let policy = match stream {
            #[cfg(target_os = "linux")]
            Some(DeviceStream::Pulse(_)) => RingPolicy::pulse(device_rate),
            _ => RingPolicy::cpal(device_rate),
        };
        Self::with_policy(ring, device_rate, controls, stream, policy)
    }

    /// Test seam: a speaker with an explicit ring policy.
    #[doc(hidden)]
    pub fn with_ring_policy(
        ring: Producer<impl Sound>,
        device_rate: u32,
        controls: Arc<VoiceControls>,
        policy: RingPolicy,
    ) -> Arc<Self> {
        Self::with_policy(ring, device_rate, controls, None, policy)
    }

    fn with_policy(
        ring: Producer<impl Sound>,
        device_rate: u32,
        controls: Arc<VoiceControls>,
        stream: Option<DeviceStream>,
        policy: RingPolicy,
    ) -> Arc<Self> {
        let queues = Arc::new(Mutex::new(MixerQueues::default()));
        let stop = Arc::new(AtomicBool::new(false));
        let (q, s) = (queues.clone(), stop.clone());
        let mixer = std::thread::Builder::new()
            .name("bridge-voice-mixer".into())
            .spawn(move || mix_loop(q, s, ring, device_rate, controls, policy))
            .ok();
        Arc::new(Self {
            queues,
            stop,
            mixer: Mutex::new(mixer),
            _stream: Mutex::new(stream.map(SendStream)),
        })
    }

    /// Stop the mixer and release the output stream.
    pub fn close(&self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.mixer.lock().unwrap().take() {
            let _ = h.join();
        }
        self._stream.lock().unwrap().take();
    }

    /// The server's playback position, when the speaker runs on the PulseAudio-protocol path
    /// (`None` on cpal hosts and for ring-only speakers). One request round trip; not for the
    /// audio path.
    pub fn device_clock(&self) -> Option<DeviceClock> {
        match self._stream.lock().unwrap().as_ref().map(|s| &s.0) {
            #[cfg(target_os = "linux")]
            Some(DeviceStream::Pulse(p)) => p.playback_clock(),
            _ => None,
        }
    }

    /// The sample with the shortest round trip out of up to `attempts` (stopping at the first one
    /// within [`DEVICE_CLOCK_MAX_ROUND_TRIP`]). Callers must check `round_trip` against the bound
    /// and treat a longer one as an invalid measurement, never as a pass.
    pub fn device_clock_bounded(&self, attempts: usize) -> Option<DeviceClock> {
        let mut best: Option<DeviceClock> = None;
        for _ in 0..attempts.max(1) {
            let c = self.device_clock()?;
            if best.is_none_or(|b| c.round_trip < b.round_trip) {
                best = Some(c);
            }
            if c.round_trip <= DEVICE_CLOCK_MAX_ROUND_TRIP {
                break;
            }
        }
        best
    }
}

impl Drop for SpeakerSink {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

impl AudioSink for SpeakerSink {
    fn on_frame(&self, peer: &str, pcm: &[i16]) {
        let mut q = self.queues.lock().unwrap();
        let queue = q.peers.entry(peer.to_string()).or_default();
        queue.push_back(pcm.to_vec());
        while queue.len() > MAX_PEER_FRAMES {
            queue.pop_front();
        }
    }
}

/// How the mixer fills the speaker ring (device samples).
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RingPolicy {
    /// Never queue more than this; mixed audio beyond it is dropped (latency bound).
    pub max: usize,
    /// When nothing is queued from peers, fill with silence up to this level.
    pub idle_fill: usize,
    /// Keep at least this much queued even while peers are heard (pad with silence first).
    pub reserve: usize,
    /// Run missed ticks after a late wake of up to this long.
    pub catch_up: Duration,
}

impl RingPolicy {
    /// The cpal path, unchanged since 2026-12-03 morning: 120 ms bound, idle fill to 60 ms.
    pub fn cpal(rate: u32) -> Self {
        let max = rate as usize * MAX_QUEUED_MS / 1000;
        Self {
            max,
            idle_fill: max / 2,
            reserve: 0,
            catch_up: Duration::ZERO,
        }
    }
    /// The Linux PulseAudio-protocol path (see [`PULSE_RING_RESERVE_MS`]).
    pub fn pulse(rate: u32) -> Self {
        let reserve = rate as usize * PULSE_RING_RESERVE_MS / 1000;
        Self {
            max: rate as usize * PULSE_RING_MAX_MS / 1000,
            idle_fill: reserve,
            reserve,
            catch_up: Duration::from_millis(MIXER_CATCH_UP_MS),
        }
    }
}

/// Keeps what the speaker plays from clipping. Where voices together, or one made louder, would go past the ceiling,
/// both ears are turned down at once, so that the picture of where somebody stands is kept, and come back up over
/// about a tenth of a second; anything below the ceiling passes as it is.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Limiter {
    gain: f32,
}

impl Limiter {
    /// Just under full scale (-1 dBFS).
    const CEILING: f32 = 0.891;
    /// How much of the way back to the full sound is gone each sample: a tenth of a second at the mixer's rate.
    const RELEASE: f32 = 1. / (RATE as f32 / 10.);

    fn new() -> Self {
        Self { gain: 1. }
    }

    fn apply(&mut self, [left, right]: &mut [Vec<f32>; 2]) {
        for (l, r) in left.iter_mut().zip(right.iter_mut()) {
            let peak = l.abs().max(r.abs());
            let most = if peak > Self::CEILING {
                Self::CEILING / peak
            } else {
                1.
            };
            self.gain = if most < self.gain {
                most
            } else {
                let back = self.gain + (most - self.gain) * Self::RELEASE;
                // Within a hundredth of a decibel the sound is whole again: in f32 the slope stalls a hair under it.
                if most - back < 1e-3 { most } else { back }
            };
            *l *= self.gain;
            *r *= self.gain;
        }
    }
}

/// Mixer state carried between ticks.
struct MixState {
    /// What is played, for the microphone's echo canceller.
    played: Producer<f32>,
    /// One for each ear.
    resamplers: [Resampler; 2],
    mix: [Vec<f32>; 2],
    out: [Vec<f32>; 2],
    /// How loud each sound was at the end of the last tick, so that nothing jumps.
    last: HashMap<String, [f32; 2]>,
    heard: bool,
    limiter: Limiter,
}

impl MixState {
    fn new(device_rate: u32, played: Producer<f32>) -> Self {
        Self {
            played,
            resamplers: [(); 2].map(|()| Resampler::new(RATE, device_rate)),
            mix: [(); 2].map(|()| vec![0f32; FRAME]),
            out: [(); 2].map(|()| Vec::with_capacity(device_rate as usize / 25)),
            last: HashMap::new(),
            heard: false,
            limiter: Limiter::new(),
        }
    }
}

fn mix_loop<S: Sound>(
    queues: Arc<Mutex<MixerQueues>>,
    stop: Arc<AtomicBool>,
    mut ring: Producer<S>,
    device_rate: u32,
    controls: Arc<VoiceControls>,
    policy: RingPolicy,
) {
    keep_time();
    let (played, heard) = RingBuffer::new(RATE as usize * RING_MS / 1000);
    *controls.played.lock().unwrap() = Some(heard);
    let mut state = MixState::new(device_rate, played);
    let mut next = Instant::now();
    while !stop.load(Ordering::Relaxed) {
        mix_tick(&queues, &mut ring, &mut state, &controls, &policy);
        next += Duration::from_millis(MIXER_TICK_MS as u64);
        match next.checked_duration_since(Instant::now()) {
            Some(d) => std::thread::sleep(d),
            None => {
                let behind = Instant::now().saturating_duration_since(next);
                if behind > Duration::from_millis(MIXER_TICK_MS as u64) {
                    controls.mixer_late_ticks.fetch_add(1, Ordering::Relaxed);
                }
                // Within the catch-up bound, run the missed ticks now; beyond it, resynchronise.
                if behind > policy.catch_up {
                    next = Instant::now()
                }
            }
        }
    }
}

/// One mixer tick: one frame from every peer queue, mixed and pushed into the device ring under
/// `policy`. Separate from the timing loop so the ring policy can be checked on a simulated clock.
fn mix_tick<S: Sound>(
    queues: &Mutex<MixerQueues>,
    ring: &mut Producer<S>,
    state: &mut MixState,
    controls: &VoiceControls,
    policy: &RingPolicy,
) {
    let MixState {
        played,
        resamplers,
        mix,
        out,
        last,
        heard,
        limiter,
    } = state;
    let max_ring = policy.max;
    mix.iter_mut().for_each(|ear| ear.fill(0.0));
    let mut any = false;
    {
        let volumes = controls.volumes.lock().unwrap();
        let mut q = queues.lock().unwrap();
        last.retain(|producer, _| q.peers.contains_key(producer));
        for (producer, frames) in &mut q.peers {
            if let Some(f) = frames.pop_front() {
                any = true;
                let now = volumes.ears(producer);
                let before = match last.get_mut(producer) {
                    Some(last) => std::mem::replace(last, now),
                    None => {
                        last.insert(producer.clone(), now);
                        now
                    }
                };
                for ((mix, now), before) in mix.iter_mut().zip(now).zip(before) {
                    let step = (now - before) / f.len().max(1) as f32;
                    for (i, (m, s)) in mix.iter_mut().zip(f.iter()).enumerate() {
                        *m += *s as f32 / 32768.0 * (before + step * (i + 1) as f32);
                    }
                }
            }
        }
    }
    limiter.apply(mix);
    // What the speaker plays, as one ear hears both, for the echo canceller; silence while deafened, as nothing is
    // played. Every tick, so that its timeline runs with the microphone's. A full ring (no microphone takes it) only
    // drops this tick's.
    let deaf = controls.deafened();
    for (l, r) in mix[0].iter().zip(&mix[1]) {
        let sample = if deaf {
            0.0
        } else {
            ((l + r) * 0.5).clamp(-1.0, 1.0)
        };
        if played.push(sample).is_err() {
            break;
        }
    }
    for ((resampler, mix), out) in resamplers.iter_mut().zip(mix.iter()).zip(out.iter_mut()) {
        out.clear();
        resampler.process(mix, out);
    }
    let length = out[0].len();
    // Skip silence when nothing is queued and the device already has enough buffered.
    *heard |= any;
    if policy.reserve > 0 && !controls.deafened() && capacity_used(ring) < policy.reserve {
        // Bounded prefill: the device would run dry before the next tick; pad once with
        // silence (counted) so a late write's catch-up is served from the ring.
        let pad = (policy.reserve - capacity_used(ring)).min(ring.slots());
        for _ in 0..pad {
            let _ = ring.push(S::of([0.0; 2]));
        }
        if *heard {
            controls
                .mixer_silence_fill_samples
                .fetch_add(pad as u64, Ordering::Relaxed);
        }
    }
    if (any || capacity_used(ring) < policy.idle_fill) && !controls.deafened() {
        let mut pushed = 0;
        for (&left, &right) in out[0].iter().zip(&out[1]) {
            if ring.slots() == 0 || capacity_used(ring) > max_ring {
                break;
            }
            let _ = ring.push(S::of([left, right].map(|s| s.clamp(-1.0, 1.0))));
            pushed += 1;
        }
        if any && pushed < length {
            controls
                .mixer_dropped_samples
                .fetch_add((length - pushed) as u64, Ordering::Relaxed);
        }
        if !any && *heard {
            controls
                .mixer_silence_fill_samples
                .fetch_add(pushed as u64, Ordering::Relaxed);
        }
    }
}

fn capacity_used<S>(ring: &Producer<S>) -> usize {
    ring.buffer().capacity() - ring.slots()
}

// ── PulseAudio-protocol streams with explicit buffer attributes (Linux) ──────────────────────
//
// Why (2026-12-03, WORKSTREAM-D; RED `playback_survives_injected_60ms_callback_stalls`,
// `evren-takeover/audio-sfu-rep-20261203-*.log` with pipewire-pulse debug logs): cpal's
// PulseAudio host requests tlength = 2 × period and minreq = period for playback, and
// maxlength = fragsize = period for capture. A playback write that arrives about one period after
// the server's request therefore underruns the stream: pipewire-pulse plays silence and stops
// pulling until prebuffered again, so the stream runs below real time and listeners hear gaps
// (Candidate C 0.946×, Candidate B 414 Hz). Capture likewise drops everything beyond one 10 ms
// fragment while the client is stalled. Most of the field lateness (writes up to ~55 ms late) was
// the `pulseaudio` crate's reactor running unoptimised in test builds (see the workspace
// Cargo.toml profile); with it optimised, cpal's writes in the SFU test were ≤ 27 ms late
// (`audio-sfu-rep-20261203-11-opt-cpal-only.log`). This path adds tolerance on top: the same
// pure-Rust protocol client cpal uses (`pulseaudio`) with attributes that decouple the tolerance
// from the request size: playback tlength 100 ms in 10 ms requests (tolerates ≈ 85 ms of write
// delay; a 60 ms callback stall leaves a 71 ms gap), capture fragsize 10 ms with maxlength 250 ms.
// The device callbacks are the same lock-free `playback_block` / `capture_block` as on the cpal path.
/// Real-time scheduling for the thread that runs a PulseAudio-protocol stream's callbacks. The
/// `pulseaudio` crate starts it as an ordinary thread, so any busy thread could take its CPU for a
/// time slice (measured 2026-12-08 under load: 5.5 ms callbacks that used 0.1 ms of CPU).
/// Voice works without it: if the system refuses, the thread keeps its normal priority.
#[cfg(target_os = "linux")]
mod realtime {
    use std::sync::mpsc::{Receiver, SyncSender, sync_channel};

    use super::*;

    /// Above ordinary threads, below the audio server (RTKit allows at most 20 by default).
    const PRIORITY: i32 = 10;
    /// RTKit only serves processes with this limit: a real-time thread may not run longer than
    /// this without sleeping.
    const RTTIME_US: libc::rlim_t = 200_000;

    /// Lives in the callback; acts on the first call only.
    pub struct Promotion(Option<SyncSender<libc::pid_t>>);

    impl Promotion {
        pub fn new(controls: &Arc<VoiceControls>) -> Self {
            let (refused, thread) = sync_channel(1);
            let controls = controls.clone();
            // RTKit answers over D-Bus, which must not block the audio thread.
            let helper = std::thread::Builder::new().name("voice-rtkit".into());
            let _ = helper.spawn(move || ask_rtkit(thread, &controls));
            Self(Some(refused))
        }

        pub fn on_callback(&mut self, controls: &VoiceControls) {
            let Some(refused) = self.0.take() else { return };
            if promote_current_thread() {
                controls.realtime_threads.fetch_add(1, Ordering::Relaxed);
            } else {
                // SAFETY: gettid has no arguments and cannot fail.
                let _ = refused.try_send(unsafe { libc::gettid() });
            }
        }
    }

    /// Allowed for root and for users with an `rtprio` limit.
    fn promote_current_thread() -> bool {
        // SAFETY: sched_param is a plain struct that outlives the call; 0 is the calling thread.
        unsafe {
            let mut param: libc::sched_param = std::mem::zeroed();
            param.sched_priority = PRIORITY;
            libc::sched_setscheduler(0, libc::SCHED_RR | libc::SCHED_RESET_ON_FORK, &param) == 0
        }
    }

    fn ask_rtkit(thread: Receiver<libc::pid_t>, controls: &VoiceControls) {
        // Ends without a request when the callback promoted itself or the stream was dropped.
        let Ok(thread) = thread.recv() else { return };
        let limit = libc::rlimit {
            rlim_cur: RTTIME_US,
            rlim_max: RTTIME_US,
        };
        // SAFETY: the struct outlives the call.
        if unsafe { libc::setrlimit(libc::RLIMIT_RTTIME, &limit) } != 0 {
            return;
        }
        let made = dbus::blocking::Connection::new_system().and_then(|bus| {
            bus.with_proxy(
                "org.freedesktop.RealtimeKit1",
                "/org/freedesktop/RealtimeKit1",
                Duration::from_secs(2),
            )
            .method_call::<(), _, _, _>(
                "org.freedesktop.RealtimeKit1",
                "MakeThreadRealtime",
                (thread as u64, PRIORITY as u32),
            )
        });
        if made.is_ok() {
            controls.realtime_threads.fetch_add(1, Ordering::Relaxed);
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn the_callback_thread_is_promoted_once_or_keeps_working() {
            let controls = VoiceControls::new();
            let mut promotion = Promotion::new(&controls);
            let c = controls.clone();
            let policy = std::thread::spawn(move || {
                promotion.on_callback(&c);
                promotion.on_callback(&c);
                // SAFETY: 0 is the calling thread.
                unsafe { libc::sched_getscheduler(0) }
            })
            .join()
            .unwrap();
            // Root (the gate) must get it; an ordinary account may be refused.
            // SAFETY: no arguments, cannot fail.
            if unsafe { libc::geteuid() } == 0 {
                assert_eq!(policy, libc::SCHED_RR | libc::SCHED_RESET_ON_FORK);
                assert_eq!(controls.realtime_threads.load(Ordering::Relaxed), 1);
            }
        }
    }
}

#[cfg(target_os = "linux")]
mod pulse {
    use std::ffi::CString;

    use futures::executor::block_on;
    use pulseaudio::{AsPlaybackSource, protocol};

    use super::*;

    /// A stream and the connection (reactor thread) that drives it; dropping it deletes the stream
    /// on the server and closes the connection.
    pub struct PulseStream {
        stream: Kind,
        _client: pulseaudio::Client,
        frame_bytes: u64,
    }

    enum Kind {
        Playback(pulseaudio::PlaybackStream),
        Record(#[allow(dead_code)] pulseaudio::RecordStream),
    }

    impl PulseStream {
        /// The sink's read/write index for a playback stream (see [`DeviceClock`]).
        pub fn playback_clock(&self) -> Option<DeviceClock> {
            let Kind::Playback(stream) = &self.stream else {
                return None;
            };
            let before = Instant::now();
            let t = block_on(stream.timing_info()).ok()?;
            let round_trip = before.elapsed();
            Some(DeviceClock {
                consumed_frames: t.read_offset.max(0) as u64 / self.frame_bytes,
                written_frames: t.write_offset.max(0) as u64 / self.frame_bytes,
                sampled_at: before + round_trip / 2,
                round_trip,
                sink_latency_us: t.sink_usec,
                playing: t.playing,
            })
        }
    }

    /// The server-side device a PulseAudio-protocol id names (`None` = the server's default).
    pub struct Target(Option<CString>);

    /// Use this path when cpal's default host is the PulseAudio protocol and the device id (if
    /// any) is one of its ids; other hosts (ALSA, WASAPI, CoreAudio) stay on cpal.
    pub fn target(device: Option<&str>, channels: usize) -> Option<Target> {
        if !(1..=2).contains(&channels) || host().id() != cpal::HostId::PulseAudio {
            return None;
        }
        match device {
            None => Some(Target(None)),
            Some(id) => id
                .strip_prefix("pulseaudio:")
                .and_then(|name| CString::new(name).ok())
                .map(|n| Target(Some(n))),
        }
    }

    fn bytes(rate: u32, channels: usize, ms: u32) -> u32 {
        (rate as u64 * ms as u64 / 1000) as u32 * 4 * channels as u32
    }

    /// Playback attributes: `tlength` of buffer, refilled in `minreq` requests, prebuffer chosen by
    /// the server (≈ tlength − minreq).
    pub fn playback_attr(rate: u32, channels: usize) -> protocol::stream::BufferAttr {
        let tlength = bytes(rate, channels, PULSE_PLAYBACK_TLENGTH_MS);
        protocol::stream::BufferAttr {
            max_length: tlength,
            target_length: tlength,
            minimum_request_length: bytes(rate, channels, PULSE_PLAYBACK_MINREQ_MS),
            ..Default::default()
        }
    }

    /// Capture attributes: 10 ms fragments, up to `PULSE_CAPTURE_MAXLENGTH_MS` held by the server.
    pub fn record_attr(rate: u32, channels: usize) -> protocol::stream::BufferAttr {
        protocol::stream::BufferAttr {
            max_length: bytes(rate, channels, PULSE_CAPTURE_MAXLENGTH_MS),
            fragment_size: bytes(rate, channels, PERIOD_MS),
            ..Default::default()
        }
    }

    fn spec(rate: u32, channels: usize) -> (protocol::SampleSpec, protocol::ChannelMap) {
        let spec = protocol::SampleSpec {
            format: protocol::SampleFormat::Float32Le,
            channels: channels as u8,
            sample_rate: rate,
        };
        (
            spec,
            if channels == 1 {
                protocol::ChannelMap::mono()
            } else {
                protocol::ChannelMap::stereo()
            },
        )
    }

    fn client() -> Result<pulseaudio::Client> {
        pulseaudio::Client::from_env(c"bridge-voice").map_err(|e| dev_err("pulse connect", e))
    }

    /// Converts the server's byte request into f32 samples for [`playback_block`] (scratch is
    /// allocated up front for the largest request the attributes allow) and back to bytes.
    pub fn fill_playback(
        buf: &mut [u8],
        scratch: &mut Vec<f32>,
        channels: usize,
        ring: &mut Consumer<impl Sound>,
        controls: &VoiceControls,
    ) -> usize {
        let n = buf.len() / 4 / channels * channels;
        if scratch.len() < n {
            scratch.resize(n, 0.0); // only if the server asks for more than maxlength
        }
        playback_block(&mut scratch[..n], channels, |x| x, ring, controls);
        for (out, s) in buf.as_chunks_mut::<4>().0.iter_mut().zip(&scratch[..n]) {
            *out = s.to_le_bytes();
        }
        buf[n * 4..].fill(0);
        buf.len()
    }

    /// The initial prefill: silence, counted as device frames like any other request.
    pub fn prefill_silence(buf: &mut [u8], channels: usize, controls: &VoiceControls) -> usize {
        buf.fill(0);
        controls.playback_callbacks.fetch_add(1, Ordering::Relaxed);
        controls
            .playback_frames
            .fetch_add((buf.len() / 4 / channels) as u64, Ordering::Relaxed);
        buf.len()
    }

    /// Converts received bytes to f32 samples and runs [`capture_block`].
    pub fn take_record(
        data: &[u8],
        scratch: &mut Vec<f32>,
        channels: usize,
        ring: &mut Producer<f32>,
        controls: &VoiceControls,
    ) {
        let n = data.len() / 4 / channels * channels;
        scratch.clear();
        scratch.extend(
            data[..n * 4]
                .as_chunks::<4>()
                .0
                .iter()
                .map(|b| f32::from_le_bytes(*b)),
        );
        capture_block(scratch, channels, |x| x, ring, controls);
    }

    pub fn open_playback(
        target: Target,
        rate: u32,
        channels: usize,
        mut ring: Consumer<impl Sound>,
        controls: Arc<VoiceControls>,
    ) -> Result<PulseStream> {
        let client = client()?;
        let (sample_spec, channel_map) = spec(rate, channels);
        let buffer_attr = playback_attr(rate, channels);
        let mut scratch = vec![0f32; buffer_attr.max_length as usize / 4];
        let mut prefilled = false;
        let mut promotion = realtime::Promotion::new(&controls);
        let callback = move |buf: &mut [u8]| {
            promotion.on_callback(&controls);
            if !std::mem::replace(&mut prefilled, true) {
                // The server's first request is the whole target: answer it with silence so the
                // mixer's reserve stays in the ring for later catch-up writes.
                return prefill_silence(buf, channels, &controls);
            }
            fill_playback(buf, &mut scratch, channels, &mut ring, &controls)
        };
        let params = protocol::PlaybackStreamParams {
            sample_spec,
            channel_map,
            sink_name: target.0,
            buffer_attr,
            ..Default::default()
        };
        let stream = block_on(client.create_playback_stream(params, callback.as_playback_source()))
            .map_err(|e| dev_err("open output", e))?;
        Ok(PulseStream {
            stream: Kind::Playback(stream),
            _client: client,
            frame_bytes: 4 * channels as u64,
        })
    }

    pub fn open_record(
        target: Target,
        rate: u32,
        channels: usize,
        mut ring: Producer<f32>,
        controls: Arc<VoiceControls>,
    ) -> Result<PulseStream> {
        let client = client()?;
        let (sample_spec, channel_map) = spec(rate, channels);
        let buffer_attr = record_attr(rate, channels);
        let mut scratch = Vec::with_capacity(buffer_attr.max_length as usize / 4);
        let mut promotion = realtime::Promotion::new(&controls);
        let callback = move |data: &[u8]| {
            promotion.on_callback(&controls);
            take_record(data, &mut scratch, channels, &mut ring, &controls);
        };
        let params = protocol::RecordStreamParams {
            sample_spec,
            channel_map,
            source_name: target.0,
            buffer_attr,
            ..Default::default()
        };
        let stream = block_on(client.create_record_stream(params, callback))
            .map_err(|e| dev_err("open input", e))?;
        block_on(stream.started()).map_err(|e| dev_err("start input", e))?;
        Ok(PulseStream {
            stream: Kind::Record(stream),
            _client: client,
            frame_bytes: 4 * channels as u64,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::{MeterSink, ToneSource};
    use crate::host_pause::{HostPauseProbe, Violation, classify};

    fn tone(hz: f32, rate: u32, n: usize) -> Vec<f32> {
        (0..n)
            .map(|i| (std::f32::consts::TAU * hz * i as f32 / rate as f32).sin() * 0.5)
            .collect()
    }

    fn zero_crossing_hz(x: &[f32], rate: u32) -> f64 {
        let zc = x
            .windows(2)
            .filter(|w| (w[0] < 0.0) != (w[1] < 0.0))
            .count();
        zc as f64 / 2.0 / (x.len() as f64 / rate as f64)
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_missing_pulse_cookie_is_created_private_and_an_existing_one_is_kept() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("bridge-cookie-test-{}", std::process::id()));
        let dir = root.join(".config/pulse");
        create_pulse_cookie(&dir).unwrap();
        let cookie = std::fs::read(dir.join("cookie")).unwrap();
        assert_eq!(cookie.len(), 256);
        assert_eq!(
            std::fs::metadata(dir.join("cookie"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert!(create_pulse_cookie(&dir).is_err());
        assert_eq!(std::fs::read(dir.join("cookie")).unwrap(), cookie);
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            1,
            "no temporary file left"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn trace_line_reaches_unbuffered_output_in_one_write() {
        struct Writes(usize);
        impl std::io::Write for Writes {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.0 += 1;
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        use std::io::Write;
        let rows = serde_json::json!({"callbacks": vec![[1, 2, 3]; 100]});
        let (mut direct, mut line) = (Writes(0), Writes(0));
        writeln!(direct, "TRACE {rows}").unwrap();
        let text = trace_line("TRACE", &rows);
        write!(line, "{text}").unwrap();
        assert!(
            direct.0 > 300,
            "the defect this guards against: {} writes",
            direct.0
        );
        assert_eq!(line.0, 1);
        assert_eq!(text, format!("TRACE {rows}\n"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn thread_usage_separates_work_from_waiting() {
        let before = ThreadUsage::now();
        std::thread::sleep(Duration::from_millis(20));
        let slept = ThreadUsage::now();
        assert!(slept.voluntary_switches > before.voluntary_switches);
        assert!(
            slept.cpu_ns - before.cpu_ns < 10_000_000,
            "sleeping is not work"
        );
        while ThreadUsage::now().cpu_ns - slept.cpu_ns < 2_000_000 {}
    }

    #[test]
    fn resampler_keeps_frequency_across_rates() {
        for (from, to) in [
            (44_100, 48_000),
            (48_000, 44_100),
            (16_000, 48_000),
            (48_000, 48_000),
        ] {
            let input = tone(440.0, from, from as usize);
            let mut r = Resampler::new(from, to);
            let mut out = Vec::new();
            for chunk in input.chunks(441) {
                r.process(chunk, &mut out);
            }
            assert!(
                (out.len() as i64 - to as i64).abs() <= 2,
                "{from}->{to}: {} samples",
                out.len()
            );
            let hz = zero_crossing_hz(&out, to);
            assert!((hz - 440.0).abs() < 3.0, "{from}->{to}: {hz} Hz");
        }
    }

    #[test]
    fn capture_callback_never_blocks_on_a_full_ring_and_meters_input() {
        let controls = VoiceControls::new();
        let (mut p, _c) = RingBuffer::<f32>::new(100);
        let stereo: Vec<f32> = tone(440.0, 48_000, 960)
            .into_iter()
            .flat_map(|s| [s, s])
            .collect();
        // Independent host-pause probe (2026-12-09, `host_pause`): labels a failure, never passes one.
        let probe = HostPauseProbe::start();
        std::thread::sleep(Duration::from_millis(2));
        let from_us = callback_trace_time_us();
        let started = Instant::now();
        capture_block(&stereo, 2, |x| x, &mut p, &controls);
        let elapsed = started.elapsed();
        let to_us = callback_trace_time_us();
        let pauses = probe.finish();
        let limit = Duration::from_millis(5);
        // Explained only if the host withheld the CPU for longer than the time over the limit.
        let violations: Vec<Violation> = if elapsed >= limit {
            vec![Violation {
                from_us,
                to_us,
                explained_by_pause_of_us: (elapsed - limit).as_micros() as u64 + 1,
            }]
        } else {
            Vec::new()
        };
        let verdict = classify(&violations, &pauses).marker();
        assert!(
            elapsed < limit,
            "{verdict}: capture_block took {elapsed:?} (limit {limit:?}); host pauses {pauses:?}"
        );
        assert_eq!(
            controls.capture_overruns.load(Ordering::Relaxed),
            860,
            "excess dropped, not waited for"
        );
        assert!(
            (controls.input_level() - 0.5).abs() < 0.01,
            "{}",
            controls.input_level()
        );
    }

    #[test]
    fn the_limiter_keeps_loud_sound_under_the_ceiling_and_quiet_sound_as_it_is() {
        let mut limiter = Limiter::new();
        let mut quiet = [vec![0.5f32; 480], vec![-0.25f32; 480]];
        limiter.apply(&mut quiet);
        assert!(quiet[0].iter().all(|s| *s == 0.5) && quiet[1].iter().all(|s| *s == -0.25));

        // A loud burst: never past the ceiling, both ears turned down alike.
        let mut loud = [vec![1.6f32; 480], vec![0.8f32; 480]];
        limiter.apply(&mut loud);
        assert!(
            loud.iter()
                .flatten()
                .all(|s| s.abs() <= Limiter::CEILING + 1e-6)
        );
        assert!(
            (loud[0][100] / loud[1][100] - 2.).abs() < 1e-4,
            "the place is kept"
        );

        // After it, the sound comes back up slowly, not at once, and then whole.
        let mut after = [vec![0.5f32; 480], vec![0.5f32; 480]];
        limiter.apply(&mut after);
        assert!(after[0][0] < 0.3, "{}", after[0][0]);
        assert!(after[0][479] > after[0][0]);
        let mut later = [vec![0.5f32; 48_000], vec![0.5f32; 48_000]];
        limiter.apply(&mut later);
        assert_eq!(later[0][47_999], 0.5);
    }

    #[test]
    fn two_loud_voices_together_do_not_clip_the_speaker() {
        let controls = VoiceControls::new();
        controls.set_owners(&HashMap::from([
            ("p1".to_string(), "ada".to_string()),
            ("p2".to_string(), "bob".to_string()),
        ]));
        controls.set_volumes([("ada".to_string(), 2.)].into_iter().collect());
        let (mut p, mut c) = RingBuffer::<f32>::new(48_000);
        let queues = Mutex::new(MixerQueues::default());
        let policy = RingPolicy::cpal(48_000);
        let mut state = MixState::new(48_000, RingBuffer::new(FRAME * 4).0);
        // A tone near full scale from each, one of them made twice as loud.
        let tone: Vec<i16> = (0..FRAME)
            .map(|i| ((i as f32 * 0.07).sin() * 26_000.) as i16)
            .collect();
        for _ in 0..3 {
            let mut q = queues.lock().unwrap();
            q.peers
                .entry("p1".into())
                .or_default()
                .push_back(tone.clone());
            q.peers
                .entry("p2".into())
                .or_default()
                .push_back(tone.clone());
            drop(q);
            mix_tick(&queues, &mut p, &mut state, &controls, &policy);
        }
        let mut most = 0f32;
        let mut count = 0;
        while let Ok(s) = c.pop() {
            most = most.max(s.abs());
            count += 1;
        }
        assert!(count > FRAME, "{count}");
        // Without the limiter this would be cut flat at 1.0 for most of every wave.
        assert!(most <= Limiter::CEILING + 0.01, "{most}");
        assert!(most > 0.8, "still loud: {most}");
    }

    #[test]
    fn one_person_can_be_heard_louder_than_the_others() {
        let controls = VoiceControls::new();
        controls.set_owners(&HashMap::from([
            ("p1".to_string(), "ada".to_string()),
            ("p2".to_string(), "bob".to_string()),
        ]));
        let peak = |producer: &str, volumes: &[(&str, f32)]| {
            let volumes = volumes.iter().map(|(user, v)| (user.to_string(), *v));
            controls.set_volumes(volumes.collect());
            let (mut p, mut c) = RingBuffer::<f32>::new(48_000);
            let queues = Mutex::new(MixerQueues::default());
            let frame = vec![8_192i16; FRAME];
            let mut q = queues.lock().unwrap();
            q.peers.entry(producer.into()).or_default().push_back(frame);
            drop(q);
            let policy = RingPolicy::cpal(48_000);
            let mut state = MixState::new(48_000, RingBuffer::new(FRAME * 4).0);
            mix_tick(&queues, &mut p, &mut state, &controls, &policy);
            let mut most = 0f32;
            while let Ok(s) = c.pop() {
                most = most.max(s.abs());
            }
            most
        };
        assert_eq!(peak("p1", &[]), 0.25, "as it was sent");
        assert_eq!(peak("p1", &[("ada", 0.5)]), 0.125);
        assert_eq!(peak("p1", &[("ada", 2.)]), 0.5);
        assert_eq!(peak("p1", &[("ada", 0.)]), 0.);
        assert_eq!(peak("p2", &[("ada", 0.)]), 0.25);
        assert_eq!(peak("unknown", &[("ada", 0.)]), 0.25);
    }

    #[test]
    fn a_voice_comes_from_where_its_owner_stands() {
        let controls = VoiceControls::new();
        controls.set_owners(&HashMap::from([("p1".to_string(), "ada".to_string())]));
        let (mut p, mut c) = RingBuffer::<[f32; 2]>::new(48_000);
        let queues = Mutex::new(MixerQueues::default());
        let policy = RingPolicy::cpal(48_000);
        let mut state = MixState::new(48_000, RingBuffer::new(FRAME * 4).0);
        let mut tick = |place: Option<Place>| {
            let places = place.map(|p| ("ada".to_string(), p));
            controls.set_places(places.into_iter().collect());
            let mut q = queues.lock().unwrap();
            let frame = vec![8_192i16; FRAME];
            q.peers.entry("p1".into()).or_default().push_back(frame);
            drop(q);
            mix_tick(&queues, &mut p, &mut state, &controls, &policy);
            let mut out = vec![0f32; 2 * FRAME];
            playback_block(&mut out, 2, |x| x, &mut c, &controls);
            out.as_chunks::<2>().0.to_vec()
        };
        let place = |gain, pan| Some(Place { gain, pan });
        // The resampler needs a moment at the beginning.
        tick(None);
        let beside = tick(None);
        assert!(beside[9..FRAME - 9].iter().all(|e| *e == [0.25; 2]));
        // Going away is a slope, not a step: a step is heard as a click.
        let going = tick(place(0.5, 0.));
        assert!((going[FRAME - 9][0] - 0.125).abs() < 0.002);
        let jump = going[9..FRAME - 9]
            .windows(2)
            .map(|w| (w[1][0] - w[0][0]).abs());
        assert!(jump.fold(0., f32::max) < 0.001);
        tick(place(1., 0.8));
        let right = tick(place(1., 0.8));
        assert!((right[9][0] - 0.05).abs() < 1e-4 && (right[9][1] - 0.25).abs() < 1e-4);
        tick(place(0., 0.));
        assert!(tick(place(0., 0.))[9..].iter().all(|e| *e == [0.; 2]));
        // How loud somebody was set counts as well, and one loudspeaker plays both sides.
        controls.set_volumes(HashMap::from([("ada".to_string(), 2.)]));
        tick(place(0.5, -1.));
        assert!((tick(place(0.5, -1.))[9][0] - 0.25).abs() < 1e-4);
        let (mut p, mut c) = RingBuffer::<[f32; 2]>::new(4);
        p.push([0.5, 0.1]).unwrap();
        let mut one = [0f32];
        playback_block(&mut one, 1, |x| x, &mut c, &controls);
        assert!((one[0] - 0.3).abs() < 1e-6);
    }

    #[test]
    fn playback_callback_underruns_to_silence_and_deafen_silences() {
        let controls = VoiceControls::new();
        let (mut p, mut c) = RingBuffer::<f32>::new(4096);
        for s in tone(660.0, 48_000, 960) {
            p.push(s).unwrap();
        }
        let mut out = vec![1.0f32; 2 * 1200];
        playback_block(&mut out, 2, |x| x, &mut c, &controls);
        assert_eq!(controls.playback_underruns.load(Ordering::Relaxed), 240);
        assert!(
            out[2 * 960..].iter().all(|&s| s == 0.0),
            "underrun is silence"
        );
        assert!(out[..2 * 960].iter().any(|&s| s.abs() > 0.4));
        assert!((controls.output_level() - 0.5).abs() < 0.01);
        for s in tone(660.0, 48_000, 960) {
            p.push(s).unwrap();
        }
        controls.set_deafened(true);
        let mut out = vec![1.0f32; 960];
        playback_block(&mut out, 1, |x| x, &mut c, &controls);
        assert!(out.iter().all(|&s| s == 0.0), "deafened output is silent");
        assert_eq!(controls.output_level(), 0.0);
    }

    #[test]
    fn mic_source_gates_on_mute_deafen_and_push_to_talk() {
        let controls = VoiceControls::new();
        // The gate alone: a steady tone is just what the noise suppressor is made to lower.
        controls.set_filters(Filters::OFF);
        let (mut p, c) = RingBuffer::<f32>::new(48_000);
        let mut mic = MicSource::from_ring(c, 44_100, controls.clone(), None);
        // Continuous phase across feeds (a restarted tone would add zero crossings every chunk).
        let mut t = 0usize;
        let mut feed = |n: usize| {
            for _ in 0..n {
                let s = (std::f32::consts::TAU * 440.0 * t as f32 / 44_100.0).sin() * 0.5;
                p.push(s).unwrap();
                t += 1;
            }
        };
        let mut frame = [0i16; FRAME];
        let loud = |f: &[i16; FRAME]| f.iter().map(|s| s.unsigned_abs()).max().unwrap() > 10_000;
        feed(4410);
        mic.next_frame(&mut frame);
        assert!(loud(&frame), "open microphone transmits");
        for (setup, expect) in [
            (
                Box::new(|c: &VoiceControls| c.set_muted(true)) as Box<dyn Fn(&VoiceControls)>,
                false,
            ),
            (
                Box::new(|c: &VoiceControls| {
                    c.set_muted(false);
                    c.set_deafened(true)
                }),
                false,
            ),
            (
                Box::new(|c: &VoiceControls| {
                    c.set_deafened(false);
                    c.set_push_to_talk(true)
                }),
                false,
            ),
            (Box::new(|c: &VoiceControls| c.set_talk_key(true)), true),
            (Box::new(|c: &VoiceControls| c.set_talk_key(false)), false),
        ] {
            setup(&controls);
            feed(882);
            mic.next_frame(&mut frame);
            assert_eq!(
                loud(&frame),
                expect,
                "transmitting={}",
                controls.transmitting()
            );
        }
        // The resampled 44.1 kHz tone arrives at 48 kHz with its pitch intact.
        controls.set_push_to_talk(false);
        let meter = MeterSink::default();
        for _ in 0..40 {
            feed(882);
            mic.next_frame(&mut frame);
            meter.on_frame("mic", &frame);
        }
        let hz = meter.snapshot()["mic"].estimated_frequency_hz;
        assert!((hz - 440.0).abs() < 10.0, "{hz}");
    }

    /// The whole path of an echo (D15-04-12): what the far end says goes through the mixer to the speaker, the room
    /// brings it back into the microphone 50 ms later, and the frames sent carry far less of it than the microphone
    /// heard. The speaker and microphone run on a simulated clock: one mixer tick and one sender frame every 20 ms.
    #[test]
    fn the_far_end_is_not_sent_back_as_an_echo() {
        let run = |filters: Filters| {
            let controls = VoiceControls::new();
            controls.set_filters(filters);
            let (mut speaker, mut device) = RingBuffer::<f32>::new(48_000);
            let queues = Mutex::new(MixerQueues::default());
            let policy = RingPolicy::cpal(48_000);
            let (played, heard) = RingBuffer::new(48_000);
            *controls.played.lock().unwrap() = Some(heard);
            let mut state = MixState::new(48_000, played);
            let (mut capture, mic_ring) = RingBuffer::<f32>::new(48_000);
            let mut mic = MicSource::from_ring(mic_ring, 48_000, controls.clone(), None);
            // The room: 50 ms of air and a softer reflection.
            let mut room = VecDeque::from(vec![0f32; 2_400 + 960]);
            let (mut seed, mut t) = (9u32, 0f64);
            let (mut heard_energy, mut sent_energy) = (0f64, 0f64);
            for tick in 0..750 {
                // The far end talks: harmonics in syllables, with a little breath.
                let frame: Vec<i16> = (0..FRAME)
                    .map(|_| {
                        t += 1.0 / 48_000.0;
                        seed ^= seed << 13;
                        seed ^= seed >> 17;
                        seed ^= seed << 5;
                        let syllable =
                            (0.5 + 0.5 * (t * std::f64::consts::TAU * 3.0).sin()).powi(2);
                        let voice: f64 = (1..=5)
                            .map(|h| {
                                (t * 150.0 * h as f64 * std::f64::consts::TAU).sin() / h as f64
                            })
                            .sum();
                        let breath = seed as f64 / u32::MAX as f64 - 0.5;
                        ((voice * 0.3 + breath * 0.02) * syllable * 16_000.0) as i16
                    })
                    .collect();
                queues
                    .lock()
                    .unwrap()
                    .peers
                    .entry("far".into())
                    .or_default()
                    .push_back(frame);
                mix_tick(&queues, &mut speaker, &mut state, &controls, &policy);
                let mut out = vec![0f32; FRAME];
                playback_block(&mut out, 1, |x| x, &mut device, &controls);
                let mut heard = 0f64;
                for s in out {
                    room.push_back(s);
                    let echo = 0.5 * room[room.len() - 1 - 2_400] + 0.15 * room[0];
                    room.pop_front();
                    heard += (echo as f64).powi(2);
                    capture.push(echo).unwrap();
                }
                let mut sent = [0i16; FRAME];
                mic.next_frame(&mut sent);
                // The last 5 seconds, once the echo canceller has learnt the room.
                if tick >= 500 {
                    heard_energy += heard;
                    sent_energy += sent
                        .iter()
                        .map(|s| (*s as f64 / 32_768.0).powi(2))
                        .sum::<f64>();
                }
            }
            (heard_energy, sent_energy, controls)
        };
        let (heard, sent, _) = run(Filters::OFF);
        let unfiltered = 10.0 * (heard / sent).log10();
        assert!(
            unfiltered.abs() < 1.0,
            "without filters the echo is sent as heard ({unfiltered:.1} dB)"
        );
        let (heard, sent, controls) = run(Filters::default());
        let reduction = 10.0 * (heard / sent.max(1e-12)).log10();
        assert!(
            reduction > 20.0,
            "only {reduction:.1} dB of the echo taken out"
        );
        assert!(controls.echo_reduction_db().is_some());
        // Every frame after the pre-roll, which is sent as silence before the microphone has anything.
        let preroll = (PREROLL_MS / MIXER_TICK_MS) as u64;
        assert_eq!(
            controls.processed_frames.load(Ordering::Relaxed),
            750 - preroll
        );
        let per_frame = controls.processing_per_frame().unwrap();
        println!("echo taken out: {reduction:.1} dB; the filters took {per_frame:?} a frame");
        assert!(
            per_frame < Duration::from_millis(5),
            "{per_frame:?} a frame"
        );
    }

    #[test]
    fn mic_source_absorbs_bursty_capture_without_splicing_silence() {
        let controls = VoiceControls::new();
        let (mut p, c) = RingBuffer::<f32>::new(48_000);
        let mut mic = MicSource::from_ring(c, 48_000, controls.clone(), None);
        let mut t = 0usize;
        let mut feed = |n: usize| {
            for _ in 0..n {
                p.push((std::f32::consts::TAU * 440.0 * t as f32 / 48_000.0).sin() * 0.5)
                    .unwrap();
                t += 1;
            }
        };
        let mut frame = [0i16; FRAME];
        // The device delivers 0, 1 or 2 frames' worth per sender tick: jittery, but at the sender's
        // long-run rate. Without pre-roll the third tick already runs dry and splices silence.
        let pattern = [1usize, 1, 0, 2, 1, 0, 2, 1, 1, 0, 1, 2];
        assert_eq!(
            pattern.iter().sum::<usize>(),
            pattern.len(),
            "same long-run rate as the sender"
        );
        let mut quiet_after_preroll = 0;
        let meter = MeterSink::default();
        for (i, frames) in pattern.iter().cycle().take(240).enumerate() {
            feed(frames * FRAME);
            mic.next_frame(&mut frame);
            if i >= pattern.len() {
                meter.on_frame("mic", &frame);
                if frame.iter().all(|s| *s == 0) {
                    quiet_after_preroll += 1;
                }
            }
        }
        assert_eq!(quiet_after_preroll, 0, "silence spliced into a steady tone");
        assert_eq!(controls.capture_underruns.load(Ordering::Relaxed), 0);
        let hz = meter.snapshot()["mic"].estimated_frequency_hz;
        assert!((hz - 440.0).abs() < 5.0, "{hz}");
    }

    #[test]
    fn playback_callback_tracking_measures_sizes_and_gaps() {
        let controls = VoiceControls::new();
        let (mut p, mut c) = RingBuffer::<f32>::new(4800);
        for s in tone(660.0, 48_000, 2880) {
            p.push(s).unwrap();
        }
        let mut out = vec![0f32; 960];
        playback_block(&mut out, 1, |x| x, &mut c, &controls);
        assert_eq!(
            controls
                .playback_callback_min_frames
                .load(Ordering::Relaxed),
            960
        );
        assert_eq!(
            controls
                .playback_callback_max_frames
                .load(Ordering::Relaxed),
            960
        );
        assert_eq!(
            controls
                .playback_callback_gaps_over_40ms
                .load(Ordering::Relaxed),
            0,
            "first callback has no predecessor"
        );
        // A pause longer than the 40 ms threshold must be counted exactly once.
        std::thread::sleep(Duration::from_millis(60));
        playback_block(&mut out, 1, |x| x, &mut c, &controls);
        assert!(
            controls
                .playback_callback_max_gap_us
                .load(Ordering::Relaxed)
                >= 40_000
        );
        assert_eq!(
            controls
                .playback_callback_gaps_over_40ms
                .load(Ordering::Relaxed),
            1
        );
        playback_block(&mut out, 1, |x| x, &mut c, &controls);
        assert_eq!(
            controls
                .playback_callback_gaps_over_40ms
                .load(Ordering::Relaxed),
            1,
            "back-to-back callbacks are not a gap"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn pulse_attributes_tolerate_the_measured_stalls_and_keep_10ms_capture() {
        // Evidence (2026-12-03, optimised reactor): writes ≤ 27 ms late in the SFU test; the
        // reproducer's 60 ms callback stall leaves a 71 ms gap. Playback tolerates
        // ≈ tlength − minreq − one 5.3 ms quantum; the assertion keeps it at least 85 ms.
        let play = pulse::playback_attr(48_000, 1);
        let frame = 4;
        let tolerance_ms =
            (play.target_length - play.minimum_request_length) / frame * 1000 / 48_000;
        assert!(tolerance_ms >= 85, "playback tolerates {tolerance_ms} ms");
        assert_eq!(
            play.minimum_request_length / frame,
            480,
            "10 ms requests keep the pull cadence fine"
        );
        assert_eq!(play.max_length, play.target_length);
        let rec = pulse::record_attr(48_000, 2);
        assert_eq!(rec.fragment_size / 8, 480, "capture period stays 10 ms");
        assert_eq!(
            rec.max_length / 8,
            12_000,
            "250 ms held by the server while the client is stalled"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn pulse_playback_fills_the_whole_request_and_counts_ring_underrun() {
        let controls = VoiceControls::new();
        let (mut p, mut c) = RingBuffer::<f32>::new(4096);
        for s in [0.25f32, -0.5, 1.5] {
            p.push(s).unwrap();
        }
        // Stereo request of 4 frames: 3 from the ring (clamped), 1 underrun, both channels equal.
        let mut buf = vec![0xAAu8; 4 * 2 * 4 + 3];
        let mut scratch = Vec::new();
        assert_eq!(
            pulse::fill_playback(&mut buf, &mut scratch, 2, &mut c, &controls),
            buf.len()
        );
        let got: Vec<f32> = buf[..32]
            .as_chunks::<4>()
            .0
            .iter()
            .map(|b| f32::from_le_bytes(*b))
            .collect();
        assert_eq!(got, [0.25, 0.25, -0.5, -0.5, 1.0, 1.0, 0.0, 0.0]);
        assert!(
            buf[32..].iter().all(|b| *b == 0),
            "a partial trailing frame is silence"
        );
        assert_eq!(controls.playback_underruns.load(Ordering::Relaxed), 1);
        assert_eq!(controls.playback_frames.load(Ordering::Relaxed), 4);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn pulse_record_downmixes_bytes_into_the_capture_ring() {
        let controls = VoiceControls::new();
        let (mut p, mut c) = RingBuffer::<f32>::new(16);
        let data: Vec<u8> = [0.5f32, 0.25, -1.0, 0.0]
            .iter()
            .flat_map(|s| s.to_le_bytes())
            .collect();
        let mut scratch = Vec::new();
        pulse::take_record(&data, &mut scratch, 2, &mut p, &controls);
        assert_eq!((c.pop().unwrap(), c.pop().unwrap()), (0.375, -0.5));
        assert!(c.pop().is_err());
        assert_eq!(controls.capture_frames.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn device_clock_ratio_uses_the_server_read_index_and_states_its_error_bound() {
        let t0 = Instant::now();
        let at = |ms: u64, consumed: u64, written: u64, rtt_us: u64| DeviceClock {
            consumed_frames: consumed,
            written_frames: written,
            sampled_at: t0 + Duration::from_millis(ms),
            round_trip: Duration::from_micros(rtt_us),
            sink_latency_us: 0,
            playing: true,
        };
        // 2 s of real-time consumption, while the client wrote 6656 frames more (one catch-up batch).
        let (ratio, bound) = at(2000, 96_000 + 7_200, 103_856, 400).ratio_since(
            &at(0, 7_200, 7_200, 600),
            48_000,
            256,
        );
        assert!((ratio - 1.0).abs() < 1e-9, "{ratio}");
        // (2 × 256 / 48000 + (0.4 + 0.6) ms / 2) / 2 s
        assert!(
            (bound - (2.0 * 256.0 / 48_000.0 + 0.0005) / 2.0).abs() < 1e-12,
            "{bound}"
        );
        // A starved server (prebuf wait) stops advancing the read index: the ratio drops.
        let (starved, _) = at(2000, 7_200 + 86_400, 103_856, 400).ratio_since(
            &at(0, 7_200, 7_200, 400),
            48_000,
            256,
        );
        assert!(starved < 0.95, "{starved}");
    }

    #[test]
    fn injected_stall_is_off_by_default() {
        let controls = VoiceControls::new();
        let (_p, mut c) = RingBuffer::<f32>::new(16);
        let mut out = [0f32; 8];
        let started = Instant::now();
        for _ in 0..50 {
            playback_block(&mut out, 1, |x| x, &mut c, &controls);
        }
        assert!(
            started.elapsed() < Duration::from_millis(20),
            "no stall unless a test injects one"
        );
    }

    #[test]
    fn pulse_ring_policy_serves_a_catch_up_write_after_a_60ms_stall() {
        // RED on 2026-12-03 (`audio-stall-repro-20261203-2-fix.log`): with the server stall fixed,
        // the catch-up write after a 60 ms callback stall found the ring nearly empty (the first
        // request had drained it), splicing up to 18.6 ms of silence. Model the device: pull 512
        // frames every 10.7 ms, stall 60 ms every 0.5 s, then pull everything the server missed.
        let controls = VoiceControls::new();
        let (p, mut c) = RingBuffer::<f32>::new(48_000);
        // Independent host-pause probe (2026-12-09, `host_pause`): labels a failure, never passes one.
        let probe = HostPauseProbe::start();
        let run_from = callback_trace_time_us();
        let sink =
            SpeakerSink::with_ring_policy(p, 48_000, controls.clone(), RingPolicy::pulse(48_000));
        let stop = Arc::new(AtomicBool::new(false));
        let (s2, st2) = (sink.clone(), stop.clone());
        let feeder = std::thread::spawn(move || {
            keep_time();
            let mut tone = ToneSource::new(660.0, 12_000.0);
            let mut frame = [0i16; FRAME];
            let mut next = Instant::now();
            while !st2.load(Ordering::Relaxed) {
                tone.next_frame(&mut frame);
                s2.on_frame("peer", &frame);
                next += Duration::from_millis(20);
                if let Some(d) = next.checked_duration_since(Instant::now()) {
                    std::thread::sleep(d);
                }
            }
        });
        // This thread stands for the device, which reads on time on every system.
        keep_time();
        std::thread::sleep(Duration::from_millis(40));
        let pull = Duration::from_micros(10_667);
        let (mut out, mut underrun_after_warmup) = (vec![0f32; 8_192], 0u64);
        // A host pause changes the ring level for the rest of the run (this device model restarts its
        // schedule after each stall, the mixer resynchronises beyond its catch-up bound), so a violation
        // is attributed to a pause anywhere from the start of the run up to it, never after it
        // (2026-12-09: per-window attribution mislabelled injected pauses, pause-inject-20261209.log).
        let mut violations = Vec::new();
        let mut dropped_seen = 0u64;
        let mut next = Instant::now();
        for k in 0..280 {
            let mut want = 512;
            if k % 47 == 46 {
                // The callback stalls 60 ms; the server kept playing from its own buffer and now
                // asks for everything it consumed meanwhile in one write.
                std::thread::sleep(Duration::from_millis(60));
                want += 2880;
                next = Instant::now();
            }
            let before = controls.playback_underruns.load(Ordering::Relaxed);
            let read_at = callback_trace_time_us();
            playback_block(&mut out[..want], 1, |x| x, &mut c, &controls);
            if k >= 20 {
                let missing = controls.playback_underruns.load(Ordering::Relaxed) - before;
                underrun_after_warmup += missing;
                if missing > 0 {
                    violations.push(Violation {
                        from_us: run_from,
                        to_us: read_at,
                        explained_by_pause_of_us: missing * 1_000 / 48,
                    });
                }
            }
            // Audio dropped since the previous read (the ring overflowed): explained only by a pause at
            // least as long as the audio dropped in this event.
            let dropped_now = controls.mixer_dropped_samples.load(Ordering::Relaxed);
            if dropped_now > dropped_seen {
                violations.push(Violation {
                    from_us: run_from,
                    to_us: read_at,
                    explained_by_pause_of_us: (dropped_now - dropped_seen) * 1_000 / 48,
                });
                dropped_seen = dropped_now;
            }
            next += pull;
            if let Some(d) = next.checked_duration_since(Instant::now()) {
                std::thread::sleep(d);
            }
        }
        stop.store(true, Ordering::Relaxed);
        let _ = feeder.join();
        sink.close();
        let dropped = controls.mixer_dropped_samples.load(Ordering::Relaxed);
        if dropped > dropped_seen {
            // Dropped after the last read.
            violations.push(Violation {
                from_us: run_from,
                to_us: callback_trace_time_us(),
                explained_by_pause_of_us: (dropped - dropped_seen) * 1_000 / 48,
            });
        }
        let pauses = probe.finish();
        let verdict = classify(&violations, &pauses).marker();
        let raw = format!(
            "underrun_after_warmup={underrun_after_warmup} dropped={dropped} violations={violations:?} host_pauses_over_5ms={:?}",
            pauses
                .iter()
                .filter(|p| p.len_us() >= 5_000)
                .collect::<Vec<_>>()
        );
        assert_eq!(
            underrun_after_warmup, 0,
            "{verdict}: catch-up writes ran the ring dry; {raw}"
        );
        assert_eq!(
            dropped, 0,
            "{verdict}: audio mixed during a stall was dropped; {raw}"
        );
    }

    /// Underrun samples after warm-up for the device model of the wall-clock test above, on a
    /// simulated clock: the device pulls 512 frames every 10.667 ms, after every 47th pull stalls
    /// 60 ms and then asks for everything the server consumed meanwhile; one peer frame arrives
    /// every 20 ms; the mixer ticks every 20 ms. The mixer tick due within 20 ms before each
    /// catch-up read runs `mixer_late_us` late, and the peer frame due in that window arrives
    /// `feeder_late_us` late. At equal times the device reads first and the mixer runs before the
    /// frame arrives, the order least favourable to the ring.
    fn simulated_catch_up_underrun(
        policy: RingPolicy,
        feeder_phase_us: u64,
        mixer_phase_us: u64,
        mixer_late_us: u64,
        feeder_late_us: u64,
    ) -> (u64, u64) {
        const PULL_US: u64 = 10_667;
        const TICK_US: u64 = 20_000;
        let controls = VoiceControls::new();
        let (mut p, mut c) = RingBuffer::<f32>::new(48_000);
        let queues = Mutex::new(MixerQueues::default());
        let mut state = MixState::new(48_000, RingBuffer::new(FRAME * 4).0);
        let mut tone = ToneSource::new(660.0, 12_000.0);
        let mut frame = [0i16; FRAME];
        let mut out = vec![0f32; 8_192];
        // Device reads: (time, frames). A stalled read happens 60 ms late and later reads follow it.
        let mut reads = Vec::new();
        let mut t = 40_000u64;
        for k in 0..280u64 {
            let mut want = 512;
            if k % 47 == 46 {
                t += 60_000;
                want += 2880;
            }
            reads.push((t, want, k));
            t += PULL_US;
        }
        let catch_ups: Vec<u64> = reads.iter().filter(|r| r.1 > 512).map(|r| r.0).collect();
        let delayed = |scheduled: u64, late_us: u64| {
            if catch_ups
                .iter()
                .any(|&r| scheduled <= r && r < scheduled + TICK_US)
            {
                scheduled + late_us
            } else {
                scheduled
            }
        };
        let (mut feed_at, mut tick_at, mut underrun) = (feeder_phase_us, mixer_phase_us, 0u64);
        for &(read_at, want, k) in &reads {
            loop {
                let mix_at = delayed(tick_at, mixer_late_us);
                let frame_at = delayed(feed_at, feeder_late_us);
                if frame_at < mix_at.min(read_at) {
                    tone.next_frame(&mut frame);
                    queues
                        .lock()
                        .unwrap()
                        .peers
                        .entry("peer".into())
                        .or_default()
                        .push_back(frame.to_vec());
                    feed_at += TICK_US;
                } else if mix_at < read_at {
                    mix_tick(&queues, &mut p, &mut state, &controls, &policy);
                    tick_at += TICK_US;
                } else {
                    break;
                }
            }
            let before = controls.playback_underruns.load(Ordering::Relaxed);
            playback_block(&mut out[..want], 1, |x| x, &mut c, &controls);
            if k >= 20 {
                underrun += controls.playback_underruns.load(Ordering::Relaxed) - before;
            }
        }
        (
            underrun,
            controls.mixer_dropped_samples.load(Ordering::Relaxed),
        )
    }

    /// Every phase of the feeder and mixer clocks on a 1 ms grid.
    fn simulated_phases() -> impl Iterator<Item = (u64, u64)> {
        (0..20_000u64).step_by(1_000).flat_map(|feeder| {
            (0..20_000u64)
                .step_by(1_000)
                .map(move |mixer| (feeder, mixer))
        })
    }

    #[test]
    fn pulse_policy_serves_every_catch_up_phase_on_a_simulated_clock() {
        // Deterministic companion (2026-12-09) of the wall-clock test above, whose failures were host
        // pauses of its own threads (`evren-takeover/diag-ring-trace-20261209*.log`). Same device
        // model on a simulated clock: every phase on a 1 ms grid, mixer tick on time and 8.5 ms late
        // (the longest stall measured without audio code on 2026-12-08), frames on time.
        let pulse = RingPolicy::pulse(48_000);
        assert_eq!(pulse.reserve, 48 * PULSE_RING_RESERVE_MS);
        for mixer_late in [0, 8_500] {
            for (feeder, mixer) in simulated_phases() {
                let (underrun, dropped) =
                    simulated_catch_up_underrun(pulse, feeder, mixer, mixer_late, 0);
                assert_eq!(
                    (underrun, dropped),
                    (0, 0),
                    "feeder {feeder} us, mixer {mixer} us, mixer late {mixer_late} us"
                );
            }
        }
    }

    #[test]
    fn the_simulated_clock_detects_a_starved_catch_up() {
        // Negative control: the model must see an underrun when the audio for the catch-up read is
        // missing — the mixer tick before it runs after the read, or the frame before it misses its
        // tick by a whole period. Without this the test above could pass vacuously.
        let pulse = RingPolicy::pulse(48_000);
        let starved = |mixer_late, feeder_late| {
            simulated_phases()
                .filter(|&(f, m)| {
                    simulated_catch_up_underrun(pulse, f, m, mixer_late, feeder_late).0 > 0
                })
                .count()
        };
        assert!(
            starved(25_000, 0) > 0,
            "a mixer tick moved past the catch-up read must starve it at some phase"
        );
        assert!(
            starved(0, 20_000) > 0,
            "a frame a whole tick late must starve the catch-up read at some phase"
        );
    }

    #[test]
    fn speaker_sink_mixes_peers_into_the_device_ring() {
        let controls = VoiceControls::new();
        let (p, mut c) = RingBuffer::<f32>::new(48_000);
        let sink = SpeakerSink::with_ring(p, 48_000, controls, None);
        let (mut a, mut b) = (
            ToneSource::new(440.0, 6000.0),
            ToneSource::new(660.0, 6000.0),
        );
        let mut fa = [0i16; FRAME];
        let mut fb = [0i16; FRAME];
        for _ in 0..5 {
            a.next_frame(&mut fa);
            b.next_frame(&mut fb);
            sink.on_frame("a", &fa);
            sink.on_frame("b", &fb);
        }
        std::thread::sleep(Duration::from_millis(150));
        sink.close();
        let mut got = Vec::new();
        while let Ok(s) = c.pop() {
            got.push(s);
        }
        assert!(got.len() >= FRAME * 4, "{} samples mixed", got.len());
        let peak = got.iter().fold(0f32, |m, s| m.max(s.abs()));
        assert!(
            peak > 6000.0 / 32768.0 * 1.2,
            "both peers summed: peak {peak}"
        );
    }
}
