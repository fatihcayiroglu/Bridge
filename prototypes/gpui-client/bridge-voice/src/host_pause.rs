//! Host-pause probe for real-time tests (2026-12-09).
//!
//! Why: traced failures of `pulse_ring_policy_serves_a_catch_up_write_after_a_60ms_stall`
//! (`evren-takeover/diag-ring-trace-20261209*.log`) were 60–85 ms pauses of the test's own threads on
//! a loaded WSL host — the feeder alone, the mixer alone, or every thread at once — not the ring
//! policy. A timing test cannot tell such a pause from a product failure by itself.
//!
//! The probe is an independent thread that does nothing but sleep 1 ms at a time and records every
//! wake that came late. A timing violation is classified as host interference only when the probe
//! itself could not run, inside the violation's window, for at least as long as the violation
//! needs to be explained. Everything else stays a product failure. A classified violation still
//! fails the test (never a pass); the classification only labels the failure so a gate can report
//! it as INCONCLUSIVE instead of as a product defect. Thresholds of the tests are unchanged.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use crate::devices::callback_trace_time_us;

/// The probe's sleep; a wake later than this plus [`RECORD_FLOOR_US`] is recorded as a pause.
const PROBE_SLEEP_US: u64 = 1_000;
/// Lateness below this is ordinary timer slack and is not recorded (it can never explain a
/// violation of a millisecond threshold).
const RECORD_FLOOR_US: u64 = 500;

/// One interval in which the probe thread could not run, on the device trace clock
/// ([`callback_trace_time_us`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostPause {
    pub from_us: u64,
    pub to_us: u64,
}

impl HostPause {
    pub fn len_us(&self) -> u64 {
        self.to_us - self.from_us
    }
}

/// Running probe; [`HostPauseProbe::finish`] stops it and returns what it saw.
pub struct HostPauseProbe {
    stop: Arc<AtomicBool>,
    pauses: Arc<Mutex<Vec<HostPause>>>,
    thread: Option<JoinHandle<()>>,
}

impl HostPauseProbe {
    pub fn start() -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let pauses = Arc::new(Mutex::new(Vec::new()));
        let (st, ps) = (stop.clone(), pauses.clone());
        let thread = std::thread::Builder::new()
            .name("host-pause-probe".into())
            .spawn(move || {
                while !st.load(Ordering::Relaxed) {
                    let before = callback_trace_time_us();
                    std::thread::sleep(Duration::from_micros(PROBE_SLEEP_US));
                    let after = callback_trace_time_us();
                    if after - before > PROBE_SLEEP_US + RECORD_FLOOR_US {
                        // The probe should have been awake from `before + PROBE_SLEEP_US` on.
                        ps.lock().unwrap().push(HostPause {
                            from_us: before + PROBE_SLEEP_US,
                            to_us: after,
                        });
                    }
                }
            })
            .expect("spawn host pause probe");
        Self {
            stop,
            pauses,
            thread: Some(thread),
        }
    }

    pub fn finish(mut self) -> Vec<HostPause> {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
        std::mem::take(&mut *self.pauses.lock().unwrap())
    }
}

impl Drop for HostPauseProbe {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// Longest single pause overlapping `[from_us, to_us]`, clipped to that window.
pub fn longest_pause_in(pauses: &[HostPause], from_us: u64, to_us: u64) -> u64 {
    pauses
        .iter()
        .filter(|p| p.to_us > from_us && p.from_us < to_us)
        .map(|p| p.to_us.min(to_us) - p.from_us.max(from_us))
        .max()
        .unwrap_or(0)
}

/// Verdict of one real-time measurement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimingVerdict {
    Pass,
    /// A violation the probe cannot explain: a product failure.
    ProductFailure,
    /// A violation explained by an independently observed host pause: no verdict (INCONCLUSIVE).
    HostInterference,
}

impl TimingVerdict {
    /// Marker at the start of a failure message, parsed by the gate log classifier.
    pub fn marker(self) -> &'static str {
        match self {
            Self::Pass => "TIMING_PASS",
            Self::ProductFailure => "PRODUCT_TIMING_FAILURE",
            Self::HostInterference => "HOST_INTERFERENCE_INCONCLUSIVE",
        }
    }
}

/// One violation: the window it happened in and how long the host must have withheld the CPU to
/// explain it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Violation {
    pub from_us: u64,
    pub to_us: u64,
    pub explained_by_pause_of_us: u64,
}

/// No violation: pass. Every violation explained by a pause in its window: host interference.
/// Any unexplained violation: product failure.
pub fn classify(violations: &[Violation], pauses: &[HostPause]) -> TimingVerdict {
    if violations.is_empty() {
        return TimingVerdict::Pass;
    }
    let explained = violations.iter().all(|v| {
        v.explained_by_pause_of_us > 0
            && longest_pause_in(pauses, v.from_us, v.to_us) >= v.explained_by_pause_of_us
    });
    if explained {
        TimingVerdict::HostInterference
    } else {
        TimingVerdict::ProductFailure
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const P: fn(u64, u64) -> HostPause = |from_us, to_us| HostPause { from_us, to_us };

    #[test]
    fn no_violation_passes_even_with_pauses() {
        assert_eq!(classify(&[], &[P(0, 90_000)]), TimingVerdict::Pass);
    }

    #[test]
    fn a_violation_without_a_long_enough_pause_in_its_window_is_a_product_failure() {
        let v = Violation {
            from_us: 100_000,
            to_us: 200_000,
            explained_by_pause_of_us: 48_000,
        };
        assert_eq!(classify(&[v], &[]), TimingVerdict::ProductFailure);
        // Too short.
        assert_eq!(
            classify(&[v], &[P(150_000, 197_999)]),
            TimingVerdict::ProductFailure
        );
        // Long enough but outside the window.
        assert_eq!(
            classify(&[v], &[P(10_000, 90_000)]),
            TimingVerdict::ProductFailure
        );
        // Only the part inside the window counts.
        assert_eq!(
            classify(&[v], &[P(60_000, 140_000)]),
            TimingVerdict::ProductFailure
        );
        // A violation that needs no pause cannot be blamed on one.
        let zero = Violation {
            explained_by_pause_of_us: 0,
            ..v
        };
        assert_eq!(
            classify(&[zero], &[P(100_000, 200_000)]),
            TimingVerdict::ProductFailure
        );
    }

    #[test]
    fn host_interference_needs_every_violation_explained() {
        let a = Violation {
            from_us: 100_000,
            to_us: 200_000,
            explained_by_pause_of_us: 48_000,
        };
        let b = Violation {
            from_us: 500_000,
            to_us: 600_000,
            explained_by_pause_of_us: 10_000,
        };
        let pauses = [P(120_000, 190_000)];
        assert_eq!(classify(&[a], &pauses), TimingVerdict::HostInterference);
        assert_eq!(classify(&[a, b], &pauses), TimingVerdict::ProductFailure);
        assert_eq!(
            classify(&[a, b], &[pauses[0], P(550_000, 560_000)]),
            TimingVerdict::HostInterference
        );
    }

    #[test]
    fn the_probe_starts_records_well_formed_pauses_and_stops() {
        // A busy wait here does not pause the probe on a multi-core host, so only the record
        // format and a clean start/stop are checked; the classification is checked above.
        let probe = HostPauseProbe::start();
        std::thread::sleep(Duration::from_millis(20));
        let pauses = probe.finish();
        assert!(
            pauses.iter().all(|p| p.to_us > p.from_us && p.len_us() > 0),
            "{pauses:?}"
        );
    }
}
