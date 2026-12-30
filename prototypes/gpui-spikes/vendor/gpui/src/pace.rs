//! Bridge fork: how often the windows of this process draw.
//!
//! Without a limit a window draws what changed at the refresh rate of its screen, and not at all
//! while nothing changes. A program can ask for less, to spare the battery or a slow processor.
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering::Relaxed};
use std::time::Duration;

static LEAST_MICROS: AtomicU32 = AtomicU32::new(0);
static HOLD: AtomicBool = AtomicBool::new(true);

/// At most `rate` pictures in a second (`None`: as many as the screen shows). With `hold`, the
/// picture is presented again and again for a second after every input, which keeps a screen with
/// a variable rate from slowing down.
pub fn set_frame_pace(rate: Option<u32>, hold: bool) {
    let least = rate.map_or(0, |rate| 1_000_000 / rate.max(1));
    LEAST_MICROS.store(least, Relaxed);
    HOLD.store(hold, Relaxed);
}

pub(crate) fn holds() -> bool {
    HOLD.load(Relaxed)
}

/// Whether the next picture has to wait, `since` the last one.
pub(crate) fn too_soon(since: Duration) -> bool {
    waits(since, LEAST_MICROS.load(Relaxed))
}

fn waits(since: Duration, least: u32) -> bool {
    // The clock of a screen is not exact: 60 in a second on a screen of 60 must not become 30.
    since.as_micros() * 10 < u128::from(least) * 9
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_limit_of_the_rate_of_the_screen_drops_nothing() {
        let after = |micros| Duration::from_micros(micros);
        assert!(!waits(after(0), 0));
        assert!(!waits(after(16_400), 1_000_000 / 60));
        assert!(waits(after(8_333), 1_000_000 / 60));
        assert!(!waits(after(33_000), 1_000_000 / 30));
        assert!(waits(after(16_667), 1_000_000 / 30));
    }
}
