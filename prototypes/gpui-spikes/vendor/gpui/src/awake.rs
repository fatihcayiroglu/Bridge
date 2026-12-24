//! Bridge fork: letting the clock of the screen rest while there is nothing to draw.
//!
//! Windows has no call back from the screen, so a thread waits for every picture of it and asks each
//! window whether it wants to draw. On a screen of 144 Hz that woke the program 144 times a second for
//! as long as it was open. The thread now stops a moment after the last thing that needs a picture,
//! and is woken by the next one.
use std::sync::{
    Condvar, Mutex, PoisonError,
    atomic::{AtomicBool, AtomicU64, Ordering::SeqCst},
};
use std::time::{Duration, Instant};

/// A window presents its picture again for a second after input (`pace::holds`).
const LINGER: Duration = Duration::from_millis(1_200);
/// Should something need a picture without having said so, it waits this long and not for ever.
const GLANCE: Duration = Duration::from_millis(100);

struct Clock {
    started: Mutex<Option<Instant>>,
    wanted: AtomicU64,
    resting: AtomicBool,
    quiet: Mutex<()>,
    bell: Condvar,
}

impl Clock {
    const fn new() -> Self {
        Self {
            started: Mutex::new(None),
            wanted: AtomicU64::new(0),
            resting: AtomicBool::new(false),
            quiet: Mutex::new(()),
            bell: Condvar::new(),
        }
    }

    fn now(&self) -> u64 {
        let mut started = self.started.lock().unwrap_or_else(PoisonError::into_inner);
        started.get_or_insert_with(Instant::now).elapsed().as_millis() as u64
    }

    fn want(&self) {
        self.wanted.store(self.now(), SeqCst);
        if self.resting.swap(false, SeqCst) {
            let _quiet = self.quiet.lock().unwrap_or_else(PoisonError::into_inner);
            self.bell.notify_all();
        }
    }

    fn is_quiet(&self, linger: Duration) -> bool {
        self.now().saturating_sub(self.wanted.load(SeqCst)) > linger.as_millis() as u64
    }

    fn rest(&self, linger: Duration, glance: Duration) {
        if !self.is_quiet(linger) {
            return;
        }
        let quiet = self.quiet.lock().unwrap_or_else(PoisonError::into_inner);
        self.resting.store(true, SeqCst);
        // Whoever wanted something before the line above did not ring.
        if self.is_quiet(linger) {
            drop(self.bell.wait_timeout(quiet, glance));
        }
        self.resting.store(false, SeqCst);
    }
}

static CLOCK: Clock = Clock::new();

/// A window will need the next picture of the screen.
pub(crate) fn want() {
    if cfg!(target_os = "windows") {
        CLOCK.want();
    }
}

/// Called before waiting for the screen. Returns at once while something moves.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn rest() {
    CLOCK.rest(LINGER, GLANCE);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_rests_only_when_nothing_is_wanted_and_wakes_at_once() {
        const LONG: Duration = Duration::from_secs(20);
        static CLOCK: Clock = Clock::new();
        let started = Instant::now();
        CLOCK.want();
        CLOCK.rest(LONG, LONG);
        assert!(started.elapsed() < Duration::from_secs(5), "something was just wanted");

        std::thread::sleep(Duration::from_millis(30));
        let resting = std::thread::spawn(|| CLOCK.rest(Duration::from_millis(5), LONG));
        while !CLOCK.resting.load(SeqCst) {
            std::thread::yield_now();
        }
        CLOCK.want();
        resting.join().unwrap();
        assert!(started.elapsed() < Duration::from_secs(5), "the wish did not wake it");

        std::thread::sleep(Duration::from_millis(30));
        CLOCK.rest(Duration::from_millis(5), Duration::from_millis(5));
        assert!(!CLOCK.resting.load(SeqCst), "nobody came, and it looked by itself");
    }
}
