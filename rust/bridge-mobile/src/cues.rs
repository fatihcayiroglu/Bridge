//! The sounds of the phones (directive 42): the web's and the desktop's, note for note
//! (`client/js/core/cues/cue-tones.ts`), made here from a few tones so that both phones play the
//! same thing and nothing has a licence to check. The core says when one is due
//! ([`crate::Changed::Sound`]) with words for the screen reader; the phone plays [`cue_sound`] on the
//! stream of notification sounds, so the ringer switch and "do not disturb" of the system apply.
//!
//! Due: a direct or group message of somebody else while the app is in front and that
//! conversation is not open; the connection away for [`LOST_AFTER`], and back after that. The same
//! cue not twice within [`SAME_CUE`], at most [`BURST_SOUNDS`] within [`BURST`].

use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum Cue {
    Message,
    ConnectLost,
    ConnectBack,
}

impl Cue {
    /// As the web calls it.
    pub fn name(self) -> &'static str {
        match self {
            Cue::Message => "message",
            Cue::ConnectLost => "connectLost",
            Cue::ConnectBack => "connectBack",
        }
    }
}

/// Hz, start and length in seconds, loudness 0..1, and whether it is a triangle (else a sine).
type Note = (f64, f64, f64, f64, bool);

const A4: f64 = 440.0;
const C5: f64 = 523.25;
const E5: f64 = 659.25;
const G5: f64 = 783.99;

fn score(cue: Cue) -> &'static [Note] {
    match cue {
        Cue::Message => &[(C5, 0.0, 0.09, 0.32, false), (G5, 0.08, 0.16, 0.28, false)],
        Cue::ConnectLost => &[(E5, 0.0, 0.14, 0.26, true), (A4, 0.13, 0.26, 0.24, true)],
        Cue::ConnectBack => &[(A4, 0.0, 0.1, 0.24, true), (E5, 0.09, 0.2, 0.26, true)],
    }
}

/// Samples a second of [`cue_sound`].
pub const CUE_RATE: u32 = 48_000;

/// One cue as 16-bit mono at [`CUE_RATE`], at the loudness the web plays it at 60 %.
/// Whether it is quiet now, by the phone's own quiet hours (A10), the same rule as the web's
/// (`notification-device-policy.ts`): minutes of the day, local time; a range past midnight goes on into the next day,
/// and the same start and end is the whole day.
#[uniffi::export]
pub fn quiet_now(from_minute: u32, until_minute: u32, now_minute: u32) -> bool {
    let (from, until, now) = (from_minute % 1440, until_minute % 1440, now_minute % 1440);
    if from == until {
        return true;
    }
    if from < until {
        (from..until).contains(&now)
    } else {
        now >= from || now < until
    }
}

#[uniffi::export]
pub fn cue_sound(cue: Cue) -> Vec<i16> {
    let rate = f64::from(CUE_RATE);
    let notes = score(cue);
    let end = notes.iter().map(|n| n.1 + n.2).fold(0.0, f64::max);
    let mut mix = vec![0.0f64; (end * rate).ceil() as usize + 1];
    for &(freq, at, dur, gain, triangle) in notes {
        let start = (at * rate) as usize;
        let count = (dur * rate) as usize;
        let attack = (0.012f64.min(dur / 4.0) * rate).max(1.0);
        for i in 0..count {
            let phase = (freq * i as f64 / rate).fract();
            let wave = if triangle {
                4.0 * (phase - 0.5).abs() - 1.0
            } else {
                (phase * std::f64::consts::TAU).sin()
            };
            let i = i as f64;
            // A short rise, then an exponential fall to 0.0001: no click at either end.
            let level = if i < attack {
                gain * i / attack
            } else {
                let fall = (i - attack) / (count as f64 - attack).max(1.0);
                gain * ((0.0001 / gain).ln() * fall).exp()
            };
            if let Some(slot) = mix.get_mut(start + i as usize) {
                *slot += wave * level;
            }
        }
    }
    // 60 % on the web's curve.
    let volume = 0.36;
    mix.iter()
        .map(|s| ((s * volume).clamp(-1.0, 1.0) * 32767.0).round() as i16)
        .collect()
}

pub const SAME_CUE: Duration = Duration::from_millis(1200);
pub const BURST: Duration = Duration::from_secs(10);
pub const BURST_SOUNDS: usize = 4;
pub const LOST_AFTER: Duration = Duration::from_secs(3);

/// Remembers what was heard lately, so that a flood of messages is not a flood of sounds.
#[derive(Debug, Default)]
pub(crate) struct Gate {
    last: Vec<(Cue, Instant)>,
    recent: Vec<Instant>,
}

impl Gate {
    pub(crate) fn may(&mut self, cue: Cue, now: Instant) -> bool {
        if self
            .last
            .iter()
            .any(|(c, at)| *c == cue && now.duration_since(*at) < SAME_CUE)
        {
            return false;
        }
        self.recent.retain(|at| now.duration_since(*at) < BURST);
        if self.recent.len() >= BURST_SOUNDS {
            return false;
        }
        self.last.retain(|(c, _)| *c != cue);
        self.last.push((cue, now));
        self.recent.push(now);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quiet_hours_are_read_as_on_the_web() {
        let at = |h: u32, m: u32| h * 60 + m;
        // 22:00 to 08:00 goes past midnight.
        assert!(super::quiet_now(at(22, 0), at(8, 0), at(23, 30)));
        assert!(super::quiet_now(at(22, 0), at(8, 0), at(0, 0)));
        assert!(super::quiet_now(at(22, 0), at(8, 0), at(7, 59)));
        assert!(
            !super::quiet_now(at(22, 0), at(8, 0), at(8, 0)),
            "the end is not quiet any more"
        );
        assert!(!super::quiet_now(at(22, 0), at(8, 0), at(12, 0)));
        assert!(
            super::quiet_now(at(22, 0), at(8, 0), at(22, 0)),
            "the start is quiet"
        );
        // Within one day.
        assert!(super::quiet_now(at(13, 0), at(14, 0), at(13, 30)));
        assert!(!super::quiet_now(at(13, 0), at(14, 0), at(14, 30)));
        // The same start and end is the whole day.
        assert!(super::quiet_now(at(9, 0), at(9, 0), at(17, 0)));
    }

    const WEB: &str = include_str!("../../../client/js/core/cues/cue-tones.ts");

    #[test]
    fn the_sounds_are_the_webs() {
        let pitch = |name: &str| match name {
            "A4" => A4,
            "C5" => C5,
            "E5" => E5,
            "G5" => G5,
            other => panic!("{other}"),
        };
        for cue in [Cue::Message, Cue::ConnectLost, Cue::ConnectBack] {
            let start = WEB
                .find(&format!("  {}: {{", cue.name()))
                .unwrap_or_else(|| panic!("{} is not in the web's file", cue.name()));
            let line = &WEB[start..start + WEB[start..].find('\n').unwrap()];
            let web: Vec<(f64, f64)> = line
                .split("note(N.")
                .skip(1)
                .map(|n| {
                    let mut parts = n.split(',').map(str::trim);
                    let name = parts.next().unwrap();
                    (pitch(name), parts.next().unwrap().parse().unwrap())
                })
                .collect();
            let here: Vec<(f64, f64)> = score(cue).iter().map(|n| (n.0, n.1)).collect();
            assert_eq!(web, here, "{cue:?}");
        }
    }

    #[test]
    fn a_sound_is_short_never_clips_and_ends_in_silence() {
        for cue in [Cue::Message, Cue::ConnectLost, Cue::ConnectBack] {
            let pcm = cue_sound(cue);
            let peak = pcm.iter().map(|s| i32::from(*s).abs()).max().unwrap();
            assert!(peak > 1500 && peak < 32767, "{cue:?} {peak}");
            assert!(pcm.len() as f64 / f64::from(CUE_RATE) <= 0.5, "{cue:?}");
            assert!(pcm.last().unwrap().abs() < 100, "{cue:?}");
        }
        assert_ne!(cue_sound(Cue::ConnectLost), cue_sound(Cue::ConnectBack));
    }

    #[test]
    fn a_flood_is_a_few_sounds() {
        let mut gate = Gate::default();
        let t0 = Instant::now();
        assert!(gate.may(Cue::Message, t0));
        assert!(!gate.may(Cue::Message, t0 + Duration::from_millis(500)));
        assert!(gate.may(Cue::Message, t0 + SAME_CUE));
        assert!(gate.may(Cue::ConnectLost, t0 + SAME_CUE));
        assert!(gate.may(Cue::ConnectBack, t0 + SAME_CUE));
        assert!(
            !gate.may(Cue::Message, t0 + SAME_CUE * 3),
            "four in ten seconds"
        );
        assert!(gate.may(Cue::Message, t0 + BURST + SAME_CUE));
    }
}
