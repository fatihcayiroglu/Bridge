//! Diagnostic: is a slow capture callback work, or lost CPU time? Run inside `scripts/audio-fixture.sh`:
//! `capture_preemption <busy threads> <seconds, at most 40>`
//!
//! Prints the six slowest capture callbacks over 500 µs with the kernel's accounting for the audio thread.
//! Little CPU time with `preemptions` > 0 means another thread ran instead. A virtual machine
//! charges time its virtual CPU was paused as CPU time, so that looks like slow work.
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

use bridge_voice::devices::{MicSource, VoiceControls};

fn main() {
    let args: Vec<u64> = std::env::args()
        .skip(1)
        .map(|a| a.parse().expect("a number"))
        .collect();
    let [busy, seconds] = args[..] else {
        panic!("usage: capture_preemption <busy threads> <seconds>")
    };
    let stop = AtomicBool::new(false);
    std::thread::scope(|scope| {
        for _ in 0..busy {
            scope.spawn(|| {
                while !stop.load(Ordering::Relaxed) {
                    std::hint::spin_loop()
                }
            });
        }
        let controls = VoiceControls::with_callback_trace();
        let mic = MicSource::open(Some("pulseaudio:bridge_mic_a.monitor"), controls.clone())
            .expect("fixture microphone");
        std::thread::sleep(Duration::from_secs(seconds));
        drop(mic);
        stop.store(true, Ordering::Relaxed);
        let (_, rows) = controls.capture_callback_trace().expect("tracing is on");
        let count = |limit: u64| rows.iter().filter(|r| r.elapsed_us >= limit).count();
        println!(
            "CAPTURE busy={busy} realtime_threads={} callbacks={} max_us={} over_500us={} over_2000us={}",
            controls.realtime_threads.load(Ordering::Relaxed),
            rows.len(),
            rows.iter().map(|r| r.elapsed_us).max().unwrap_or(0),
            count(500),
            count(2000),
        );
        let mut slow: Vec<_> = rows.iter().filter(|r| r.elapsed_us >= 500).collect();
        slow.sort_by_key(|r| std::cmp::Reverse(r.elapsed_us));
        for r in slow.iter().take(6) {
            println!(
                "  at_us={} elapsed_us={} cpu_us={} preemptions={} voluntary={} faults={}",
                r.start_us,
                r.elapsed_us,
                r.cpu_us,
                r.preemptions,
                r.voluntary_switches,
                r.page_faults,
            );
        }
    });
}
