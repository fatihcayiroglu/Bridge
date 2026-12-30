//! Bridge fork: how the windows of this process have drawn lately, for a program that wants to say.
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// A longer pause between two pictures means that nothing was moving, not that it was slow.
const STILL: Duration = Duration::from_millis(100);

/// What was drawn since the last [`take_frame_pulse`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct FramePulse {
    /// Pictures handed to the screen.
    pub presented: u32,
    /// Of those, the ones that were laid out and painted anew.
    pub drawn: u32,
    /// How long that took, together: layout, paint and handing over, on the thread of the window.
    pub worked: Duration,
    /// The longest of them.
    pub longest: Duration,
    /// Pictures that followed another one closely.
    pub moving: u32,
    /// The time between those, together.
    pub moved: Duration,
}

impl FramePulse {
    /// Pictures in a second while something moved.
    pub fn rate(&self) -> Option<f32> {
        (self.moving > 0).then(|| self.moving as f32 / self.moved.as_secs_f32().max(1e-6))
    }

    fn add(&mut self, worked: Option<Duration>, since: Option<Duration>) {
        self.presented += 1;
        if let Some(worked) = worked {
            self.drawn += 1;
            self.worked += worked;
            self.longest = self.longest.max(worked);
        }
        if let Some(since) = since.filter(|since| *since < STILL) {
            self.moving += 1;
            self.moved += since;
        }
    }
}

static NOW: Mutex<(FramePulse, Option<Instant>)> = Mutex::new((
    FramePulse {
        presented: 0,
        drawn: 0,
        worked: Duration::ZERO,
        longest: Duration::ZERO,
        moving: 0,
        moved: Duration::ZERO,
    },
    None,
));

/// A picture was presented; `worked` if it was drawn anew.
pub(crate) fn presented(worked: Option<Duration>) {
    if let Ok(mut now) = NOW.lock() {
        let at = Instant::now();
        let since = now.1.replace(at).map(|last| at - last);
        now.0.add(worked, since);
    }
}

/// What was drawn since this was last asked.
pub fn take_frame_pulse() -> FramePulse {
    NOW.lock()
        .map(|mut now| std::mem::take(&mut now.0))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pause_is_not_a_slow_picture() {
        let ms = Duration::from_millis;
        let mut pulse = FramePulse::default();
        assert_eq!(pulse.rate(), None);
        pulse.add(Some(ms(4)), None);
        pulse.add(Some(ms(6)), Some(ms(10)));
        pulse.add(None, Some(ms(10)));
        pulse.add(Some(ms(2)), Some(ms(5000)));
        assert_eq!((pulse.presented, pulse.drawn, pulse.moving), (4, 3, 2));
        assert_eq!((pulse.worked, pulse.longest), (ms(12), ms(6)));
        assert!((pulse.rate().unwrap() - 100.).abs() < 0.01);
    }
}
