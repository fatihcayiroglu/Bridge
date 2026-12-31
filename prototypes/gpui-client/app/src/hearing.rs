//! How well each person in the voice room comes through (D13-03-06): from the sound packets that came and those
//! that never did, counted since the last judgement, never from one moment alone. A person who is silent sends
//! little, and is judged again only once enough has come; a count that goes back, as when their sound is taken
//! anew, starts again from there.

use std::collections::HashMap;

/// Of what should have come, how much did not.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Hearing {
    Good,
    /// Words may drop now and then.
    Weak,
    /// Their sound breaks up.
    Poor,
}

/// About half a second of speech: fewer packets say too little.
const ENOUGH: u64 = 25;
/// Under this share lost the sound is whole to the ear.
const WEAK: f64 = 0.02;
/// From this share lost, words go missing.
const POOR: f64 = 0.08;

/// Packets come and lost of each person, and how each is heard.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Hearings {
    since: HashMap<String, (u64, u64)>,
    judged: HashMap<String, Hearing>,
}

impl Hearings {
    pub fn of(&self, user: &str) -> Option<Hearing> {
        self.judged.get(user).copied()
    }

    /// The counts of now, by person: (came, lost) since their sound was first taken.
    pub fn counted(&mut self, now: HashMap<String, (u64, u64)>) {
        self.judged.retain(|user, _| now.contains_key(user));
        self.since.retain(|user, _| now.contains_key(user));
        for (user, (came, lost)) in now {
            let Some(&(came_then, lost_then)) = self.since.get(&user) else {
                self.since.insert(user, (came, lost));
                continue;
            };
            if came < came_then || lost < lost_then {
                self.since.insert(user, (came, lost));
                continue;
            }
            let (came_since, lost_since) = (came - came_then, lost - lost_then);
            let all = came_since + lost_since;
            if all < ENOUGH {
                continue;
            }
            let share = lost_since as f64 / all as f64;
            let hearing = if share < WEAK {
                Hearing::Good
            } else if share < POOR {
                Hearing::Weak
            } else {
                Hearing::Poor
            };
            self.judged.insert(user.clone(), hearing);
            self.since.insert(user, (came, lost));
        }
    }

    pub fn clear(&mut self) {
        *self = Self::default();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn counts(of: &[(&str, u64, u64)]) -> HashMap<String, (u64, u64)> {
        of.iter()
            .map(|(user, came, lost)| (user.to_string(), (*came, *lost)))
            .collect()
    }

    #[test]
    fn what_did_not_come_since_the_last_judgement_says_how_somebody_is_heard() {
        let mut h = Hearings::default();
        h.counted(counts(&[("ada", 100, 0), ("bob", 100, 0), ("cem", 100, 0)]));
        assert_eq!(h.of("ada"), None, "the first count is only where it starts");
        h.counted(counts(&[
            ("ada", 150, 0),
            ("bob", 147, 3),
            ("cem", 140, 10),
        ]));
        assert_eq!(h.of("ada"), Some(Hearing::Good));
        assert_eq!(h.of("bob"), Some(Hearing::Weak), "3 of 50");
        assert_eq!(h.of("cem"), Some(Hearing::Poor), "10 of 50");
        // The losses before do not weigh on what comes now.
        h.counted(counts(&[
            ("ada", 200, 0),
            ("bob", 197, 3),
            ("cem", 190, 10),
        ]));
        assert_eq!(
            (h.of("bob"), h.of("cem")),
            (Some(Hearing::Good), Some(Hearing::Good))
        );
    }

    #[test]
    fn silence_is_not_judged_a_new_count_starts_again_and_who_left_is_forgotten() {
        let mut h = Hearings::default();
        h.counted(counts(&[("ada", 100, 0), ("bob", 100, 0)]));
        h.counted(counts(&[("ada", 150, 0), ("bob", 150, 0)]));
        // Ada is quiet: a few packets, one lost, say nothing yet, and are kept for the next look.
        h.counted(counts(&[("ada", 160, 1), ("bob", 200, 0)]));
        assert_eq!(h.of("ada"), Some(Hearing::Good), "as it was");
        h.counted(counts(&[("ada", 180, 6), ("bob", 250, 0)]));
        assert_eq!(
            h.of("ada"),
            Some(Hearing::Poor),
            "6 of 36 since the last judgement"
        );
        // Bob's sound is taken anew: his counts begin at nothing again.
        h.counted(counts(&[("ada", 230, 6), ("bob", 5, 0)]));
        h.counted(counts(&[("ada", 280, 6), ("bob", 55, 0)]));
        assert_eq!(h.of("bob"), Some(Hearing::Good));
        h.counted(counts(&[("bob", 105, 0)]));
        assert_eq!(h.of("ada"), None, "she left");
        h.clear();
        assert_eq!(h.of("bob"), None);
    }

    #[test]
    fn the_room_takes_counts_only_while_in_it_and_forgets_them_on_leaving() {
        use crate::state::{AppState, NetEvent, VoicePhase, VoiceUi};
        let mut s = AppState::default();
        s.apply(NetEvent::Hearing(counts(&[("ada", 100, 0)])));
        s.apply(NetEvent::Hearing(counts(&[("ada", 140, 10)])));
        assert_eq!(s.hearing.of("ada"), None, "not in a room");
        s.voice = Some(VoiceUi {
            channel_id: "v1".into(),
            phase: VoicePhase::Connected,
            sent_frames: 0,
            peers: 1,
            received_rtp: 0,
            lost_rtp: 0,
        });
        s.apply(NetEvent::Hearing(counts(&[("ada", 100, 0)])));
        s.apply(NetEvent::Hearing(counts(&[("ada", 140, 10)])));
        assert_eq!(s.hearing.of("ada"), Some(Hearing::Poor));
        s.leave_voice();
        assert_eq!(s.hearing.of("ada"), None);
    }
}
