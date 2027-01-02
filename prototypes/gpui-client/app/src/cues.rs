//! The sounds of the desktop client: a direct message, a mention, a call that rings, the connection
//! that went away and came back, and people in the voice channel (directive 42, D10-42-11 to 16).
//! They are the web's (`client/js/core/cues/cue-tones.ts`), note for note, and are made here from a
//! few tones: there is no recording and nothing whose licence would have to be checked.
//!
//! What sounds follows the web's rules too: nothing for what the person is looking at, nothing in
//! "do not disturb", the same cue not twice within [`SAME_CUE`], no more than [`BURST_SOUNDS`] in
//! [`BURST`], and a call that rings again every two seconds until it is answered or over. Every cue
//! is also said to a screen reader when that is asked for. Kept in `cues.json` on this computer.

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::i18n::{self, Msg};
use crate::state::{AppState, Command};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CueKind {
    Message,
    Mention,
    Call,
    ConnectLost,
    ConnectBack,
    VoiceJoin,
    VoiceLeave,
}

impl CueKind {
    pub const ALL: [CueKind; 7] = [
        CueKind::Message,
        CueKind::Mention,
        CueKind::Call,
        CueKind::ConnectLost,
        CueKind::ConnectBack,
        CueKind::VoiceJoin,
        CueKind::VoiceLeave,
    ];

    /// As the web calls it, in `cues.json` and in the address of its sound.
    pub fn name(self) -> &'static str {
        match self {
            CueKind::Message => "message",
            CueKind::Mention => "mention",
            CueKind::Call => "call",
            CueKind::ConnectLost => "connectLost",
            CueKind::ConnectBack => "connectBack",
            CueKind::VoiceJoin => "voiceJoin",
            CueKind::VoiceLeave => "voiceLeave",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|k| k.name() == name)
    }

    pub fn label(self) -> Msg {
        match self {
            CueKind::Message => Msg::CueKindMessage,
            CueKind::Mention => Msg::CueKindMention,
            CueKind::Call => Msg::CueKindCall,
            CueKind::ConnectLost => Msg::CueKindConnectLost,
            CueKind::ConnectBack => Msg::CueKindConnectBack,
            CueKind::VoiceJoin => Msg::CueKindVoiceJoin,
            CueKind::VoiceLeave => Msg::CueKindVoiceLeave,
        }
    }
}

/// One tone: Hz, start and length in seconds, loudness 0..1, and whether it is a triangle (else a sine).
type Note = (f64, f64, f64, f64, bool);

const G4: f64 = 392.0;
const A4: f64 = 440.0;
const C5: f64 = 523.25;
const D5: f64 = 587.33;
const E5: f64 = 659.25;
const G5: f64 = 783.99;
const A5: f64 = 880.0;
const C6: f64 = 1046.5;

pub fn score(kind: CueKind) -> &'static [Note] {
    match kind {
        CueKind::Message => &[(C5, 0.0, 0.09, 0.32, false), (G5, 0.08, 0.16, 0.28, false)],
        CueKind::Mention => &[
            (E5, 0.0, 0.08, 0.3, true),
            (A5, 0.07, 0.08, 0.3, true),
            (C6, 0.14, 0.2, 0.26, false),
        ],
        CueKind::Call => &[
            (G4, 0.0, 0.16, 0.3, false),
            (C5, 0.18, 0.16, 0.3, false),
            (E5, 0.36, 0.28, 0.3, false),
            (G4, 0.8, 0.16, 0.26, false),
            (C5, 0.98, 0.16, 0.26, false),
            (E5, 1.16, 0.28, 0.26, false),
        ],
        CueKind::ConnectLost => &[(E5, 0.0, 0.14, 0.26, true), (A4, 0.13, 0.26, 0.24, true)],
        CueKind::ConnectBack => &[(A4, 0.0, 0.1, 0.24, true), (E5, 0.09, 0.2, 0.26, true)],
        CueKind::VoiceJoin => &[(D5, 0.0, 0.07, 0.22, false), (A5, 0.06, 0.12, 0.2, false)],
        CueKind::VoiceLeave => &[(A5, 0.0, 0.07, 0.2, false), (D5, 0.06, 0.12, 0.2, false)],
    }
}

const RATE: f64 = 48_000.0;

/// One pass of a cue as 48 kHz mono, at full loudness. The player makes it quieter.
pub fn samples(kind: CueKind) -> Vec<i16> {
    let notes = score(kind);
    let end = notes.iter().map(|n| n.1 + n.2).fold(0.0, f64::max);
    let len = (end * RATE).ceil() as usize + 1;
    let mut mix = vec![0.0f64; len];
    for &(freq, at, dur, gain, triangle) in notes {
        let start = (at * RATE) as usize;
        let count = (dur * RATE) as usize;
        let attack = (0.012f64.min(dur / 4.0) * RATE).max(1.0);
        for i in 0..count {
            let t = i as f64 / RATE;
            let phase = (freq * t).fract();
            let wave = if triangle {
                4.0 * (phase - 0.5).abs() - 1.0
            } else {
                (phase * std::f64::consts::TAU).sin()
            };
            // As the web's player: a short rise to the note's loudness, then an exponential fall to
            // 0.0001 at its end, so there is no click at either end.
            let i = i as f64;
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
    mix.iter()
        .map(|s| (s.clamp(-1.0, 1.0) * 32767.0).round() as i16)
        .collect()
}

/// 0..100 as chosen, to the percent of the player, on the curve the web uses.
pub fn percent_of(volume: u8) -> u8 {
    let v = u32::from(volume.min(100));
    (v * v / 100) as u8
}

pub const SAME_CUE: Duration = Duration::from_millis(1200);
pub const BURST: Duration = Duration::from_secs(10);
pub const BURST_SOUNDS: usize = 4;
pub const RING_EVERY: Duration = Duration::from_secs(2);
/// The server gives up on a call that nobody answers after 30 seconds.
pub const RING_MAX: Duration = Duration::from_secs(32);
/// A short drop is not worth a sound.
pub const LOST_AFTER: Duration = Duration::from_secs(3);
/// How long the words of a cue are offered to a screen reader.
pub const SAID_FOR: Duration = Duration::from_secs(4);

/// What a cue is about, so that it is quiet while the person looks at it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum About {
    Nothing,
    Channel(String),
    Conversation(crate::messaging::ConvKey),
}

#[derive(Debug)]
pub struct Cues {
    file: Option<PathBuf>,
    pub volume: u8,
    sound: HashMap<CueKind, bool>,
    pub announce: bool,
    waiting: Vec<(CueKind, About, String)>,
    last: HashMap<CueKind, Instant>,
    recent: Vec<Instant>,
    /// The call that rings, when it began and when it was last heard.
    ringing: Option<(u64, Instant, Option<Instant>)>,
    lost_since: Option<Instant>,
    lost_said: bool,
    /// What a screen reader is told, and since when.
    pub said: Option<(String, Instant)>,
}

impl Default for Cues {
    fn default() -> Self {
        Cues {
            file: None,
            volume: 60,
            sound: CueKind::ALL.into_iter().map(|k| (k, true)).collect(),
            announce: true,
            waiting: vec![],
            last: HashMap::new(),
            recent: vec![],
            ringing: None,
            lost_since: None,
            lost_said: false,
            said: None,
        }
    }
}

impl Cues {
    /// The choices stay with the computer; what was waiting or ringing goes with the account.
    pub(crate) fn of_another_account(self) -> Self {
        Cues {
            file: self.file,
            volume: self.volume,
            sound: self.sound,
            announce: self.announce,
            ..Cues::default()
        }
    }

    pub fn sounds(&self, kind: CueKind) -> bool {
        self.sound.get(&kind).copied().unwrap_or(true)
    }

    fn from_kept(kept: &Value) -> Self {
        let mut cues = Cues::default();
        if let Some(v) = kept["volume"].as_u64() {
            cues.volume = v.min(100) as u8;
        }
        for kind in CueKind::ALL {
            if let Some(on) = kept["sound"][kind.name()].as_bool() {
                cues.sound.insert(kind, on);
            }
        }
        if let Some(on) = kept["announce"].as_bool() {
            cues.announce = on;
        }
        cues
    }

    fn kept(&self) -> Value {
        let sound: serde_json::Map<String, Value> = CueKind::ALL
            .into_iter()
            .map(|k| (k.name().to_string(), Value::Bool(self.sounds(k))))
            .collect();
        json!({ "volume": self.volume, "sound": sound, "announce": self.announce })
    }

    /// Whether a sound may be heard now; remembers it if so.
    fn may_sound(&mut self, kind: CueKind, now: Instant) -> bool {
        if !self.sounds(kind) || self.volume == 0 {
            return false;
        }
        if kind != CueKind::Call
            && self
                .last
                .get(&kind)
                .is_some_and(|at| now.duration_since(*at) < SAME_CUE)
        {
            return false;
        }
        self.recent.retain(|at| now.duration_since(*at) < BURST);
        if kind != CueKind::Call && self.recent.len() >= BURST_SOUNDS {
            return false;
        }
        self.last.insert(kind, now);
        self.recent.push(now);
        true
    }
}

fn sound(kind: CueKind, volume: u8) -> Command {
    Command::Note(crate::notes::Cmd::Sound {
        url: format!("bridge-cue:{}", kind.name()),
        percent: percent_of(volume),
        mine: false,
    })
}

impl AppState {
    /// Something happened that may be worth a cue; [`AppState::take_cues`] decides.
    pub(crate) fn cue(&mut self, kind: CueKind, about: About, words: String) {
        if self.cues.waiting.len() < 16 {
            self.cues.waiting.push((kind, about, words));
        }
    }

    fn looking_at(&self, about: &About) -> bool {
        match about {
            About::Nothing => false,
            About::Channel(id) => self.selected_channel.as_deref() == Some(id.as_str()),
            About::Conversation(key) => self.inbox.selected.as_ref() == Some(key),
        }
    }

    /// The sounds to play now. `front`: the window is in front and not hidden in the tray.
    pub fn take_cues(&mut self, now: Instant, front: bool) -> Vec<Command> {
        let quiet =
            self.own_presence() == "dnd" || self.alerts.quiet_at(crate::alerts::local_hour());
        let mut cmds = vec![];
        let waiting = std::mem::take(&mut self.cues.waiting);
        for (kind, about, words) in waiting {
            let seen = front
                && matches!(kind, CueKind::Message | CueKind::Mention)
                && self.looking_at(&about);
            if seen {
                continue;
            }
            if self.cues.announce {
                self.cues.said = Some((words, now));
            }
            if !quiet && self.cues.may_sound(kind, now) {
                cmds.push(sound(kind, self.cues.volume));
            }
        }
        if let Some(since) = self.cues.lost_since
            && !self.cues.lost_said
            && now.duration_since(since) >= LOST_AFTER
        {
            self.cues.lost_said = true;
            if self.cues.announce {
                self.cues.said = Some((i18n::t(Msg::CueConnectLost).into(), now));
            }
            if !quiet && self.cues.may_sound(CueKind::ConnectLost, now) {
                cmds.push(sound(CueKind::ConnectLost, self.cues.volume));
            }
        }
        self.ring(now, quiet, &mut cmds);
        if self
            .cues
            .said
            .as_ref()
            .is_some_and(|(_, at)| now.duration_since(*at) >= SAID_FOR)
        {
            self.cues.said = None;
        }
        cmds
    }

    fn ring(&mut self, now: Instant, quiet: bool, cmds: &mut Vec<Command>) {
        use crate::calls::Phase;
        let incoming = self
            .call
            .as_ref()
            .filter(|c| c.phase == Phase::Incoming)
            .map(|c| c.number);
        let Some(number) = incoming else {
            self.cues.ringing = None;
            return;
        };
        let (began, mut heard) = match self.cues.ringing {
            Some((n, began, heard)) if n == number => (began, heard),
            _ => (now, None),
        };
        let due = heard.is_none_or(|at| now.duration_since(at) >= RING_EVERY);
        if due
            && now.duration_since(began) < RING_MAX
            && !quiet
            && self.cues.may_sound(CueKind::Call, now)
        {
            cmds.push(sound(CueKind::Call, self.cues.volume));
            heard = Some(now);
        }
        self.cues.ringing = Some((number, began, heard));
    }

    /// The connection went away (`false`) or is there again (`true`).
    pub(crate) fn cue_connection(&mut self, online: bool, now: Instant) {
        if !online {
            if self.cues.lost_since.is_none() {
                self.cues.lost_since = Some(now);
            }
            return;
        }
        self.cues.lost_since = None;
        if std::mem::take(&mut self.cues.lost_said) {
            self.cue(
                CueKind::ConnectBack,
                About::Nothing,
                i18n::t(Msg::CueConnectBack).into(),
            );
        }
    }

    /// Who came into or left the voice channel since the last list. The first list of a voice
    /// attempt is who was there already: nobody "came".
    pub(crate) fn cue_voice_people(&mut self, attempt: u64, people: &[crate::state::VoicePerson]) {
        if self.cue_people_of != Some(attempt) {
            self.cue_people_of = Some(attempt);
            // The initial roster is a baseline, not a series of new joins.
            self.voice_people = people.to_vec();
            return;
        }
        // Keep the latest roster, including changes to names and mute state.
        // Otherwise every update re-announces the same joins and departures.
        let before = std::mem::replace(&mut self.voice_people, people.to_vec());
        for came in people
            .iter()
            .filter(|p| !before.iter().any(|b| b.id == p.id))
        {
            let words = i18n::tf(Msg::CueVoiceJoin, &[("name", &came.name)]);
            self.cue(CueKind::VoiceJoin, About::Nothing, words);
        }
        for left in before
            .iter()
            .filter(|b| !people.iter().any(|p| p.id == b.id))
        {
            let words = i18n::tf(Msg::CueVoiceLeave, &[("name", &left.name)]);
            self.cue(CueKind::VoiceLeave, About::Nothing, words);
        }
    }

    /// This person is in the voice channel now (`true`), or has left it.
    pub(crate) fn cue_own_voice(&mut self, joined: bool) {
        let (kind, msg) = match joined {
            true => (CueKind::VoiceJoin, Msg::CueVoiceJoinSelf),
            false => (CueKind::VoiceLeave, Msg::CueVoiceLeaveSelf),
        };
        self.cue(kind, About::Nothing, i18n::t(msg).into());
    }

    pub fn keep_cues_in(&mut self, file: PathBuf) {
        let kept = crate::kept::settings(&file).unwrap_or_default();
        self.cues = Cues {
            file: Some(file),
            ..Cues::from_kept(&kept)
        };
    }

    pub fn toggle_cue(&mut self, kind: CueKind) {
        let on = !self.cues.sounds(kind);
        self.cues.sound.insert(kind, on);
        self.keep_cues();
    }

    pub fn toggle_cue_announce(&mut self) {
        self.cues.announce = !self.cues.announce;
        self.keep_cues();
    }

    pub fn set_cue_volume(&mut self, volume: u8) {
        self.cues.volume = volume.min(100);
        self.keep_cues();
    }

    pub fn step_cue_volume(&mut self, delta: i8) {
        let next = (i16::from(self.cues.volume) + i16::from(delta)).clamp(0, 100) as u8;
        self.set_cue_volume(next);
    }

    /// A sample of a cue, at the chosen loudness; a muted device stays silent.
    pub fn try_cue(&self, kind: CueKind) -> Vec<Command> {
        if self.cues.volume == 0 {
            return Vec::new();
        }
        vec![sound(kind, self.cues.volume)]
    }

    fn keep_cues(&mut self) {
        let Some(file) = &self.cues.file else {
            return;
        };
        if let Err(why) =
            bridge_shell::fsutil::write_atomic(file, self.cues.kept().to_string().as_bytes())
        {
            eprintln!("the choices about cues could not be kept: {why}");
            self.inbox.notice = Some(i18n::t(Msg::ActionFailed).into());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The web's file, so that both make the same sounds.
    const WEB: &str = include_str!("../../../../client/js/core/cues/cue-tones.ts");

    fn web_notes(kind: CueKind) -> Vec<(String, f64)> {
        let start = WEB
            .find(&format!("  {}: {{", kind.name()))
            .unwrap_or_else(|| panic!("{} is not in the web's file", kind.name()));
        let rest = &WEB[start..];
        let end = rest[1..].find("\n  // ").map_or(rest.len(), |e| e + 1);
        rest[..end]
            .split("note(N.")
            .skip(1)
            .map(|n| {
                let mut parts = n.split(',').map(str::trim);
                let name = parts.next().unwrap().to_string();
                let at: f64 = parts.next().unwrap().parse().unwrap();
                (name, at)
            })
            .collect()
    }

    #[test]
    fn the_sounds_are_the_webs() {
        let pitch = |name: &str| match name {
            "G4" => G4,
            "A4" => A4,
            "C5" => C5,
            "D5" => D5,
            "E5" => E5,
            "G5" => G5,
            "A5" => A5,
            "C6" => C6,
            other => panic!("{other}"),
        };
        for kind in CueKind::ALL {
            let web = web_notes(kind);
            let here = score(kind);
            assert_eq!(web.len(), here.len(), "{kind:?}");
            for ((name, at), note) in web.iter().zip(here) {
                assert_eq!(pitch(name), note.0, "{kind:?}");
                assert_eq!(*at, note.1, "{kind:?}");
            }
        }
    }

    #[test]
    fn no_sound_clips_or_lasts_long_and_each_is_its_own() {
        let mut seen = vec![];
        for kind in CueKind::ALL {
            let pcm = samples(kind);
            let peak = pcm.iter().map(|s| i32::from(*s).abs()).max().unwrap();
            assert!(peak > 5000 && peak < 32767, "{kind:?} {peak}");
            let seconds = pcm.len() as f64 / RATE;
            assert!(
                seconds <= if kind == CueKind::Call { 1.5 } else { 0.5 },
                "{kind:?}"
            );
            // No click at the end.
            assert!(pcm.last().unwrap().abs() < 200, "{kind:?}");
            assert!(!seen.contains(&pcm), "{kind:?}");
            seen.push(pcm);
            assert_eq!(CueKind::from_name(kind.name()), Some(kind));
        }
        assert_eq!(percent_of(100), 100);
        assert_eq!(percent_of(50), 25);
        assert_eq!(percent_of(0), 0);
    }

    fn sounded(cmds: &[Command]) -> Vec<String> {
        cmds.iter()
            .filter_map(|c| match c {
                Command::Note(crate::notes::Cmd::Sound { url, .. }) => Some(url.clone()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn nothing_sounds_for_what_is_looked_at_and_nothing_twice_at_once() {
        let mut s = AppState::default();
        let t0 = Instant::now();
        s.selected_channel = Some("c1".into());
        s.cue(CueKind::Mention, About::Channel("c1".into()), "Ada".into());
        assert!(sounded(&s.take_cues(t0, true)).is_empty(), "looked at");
        assert!(s.cues.said.is_none());
        s.cue(CueKind::Mention, About::Channel("c1".into()), "Ada".into());
        assert_eq!(
            sounded(&s.take_cues(t0, false)),
            ["bridge-cue:mention"],
            "the window is behind"
        );
        assert_eq!(s.cues.said.as_ref().unwrap().0, "Ada");
        s.cue(CueKind::Mention, About::Channel("c2".into()), "Ada".into());
        assert!(
            sounded(&s.take_cues(t0 + Duration::from_millis(500), true)).is_empty(),
            "too soon"
        );
        s.cue(CueKind::Mention, About::Channel("c2".into()), "Ada".into());
        assert_eq!(sounded(&s.take_cues(t0 + SAME_CUE, true)).len(), 1);
        assert!(s.take_cues(t0 + SAME_CUE + SAID_FOR, true).is_empty());
        assert!(s.cues.said.is_none(), "said for a while only");
    }

    #[test]
    fn a_burst_makes_only_a_few_sounds() {
        let mut s = AppState::default();
        let t0 = Instant::now();
        for kind in [
            CueKind::Message,
            CueKind::Mention,
            CueKind::VoiceJoin,
            CueKind::VoiceLeave,
            CueKind::ConnectBack,
        ] {
            s.cue(kind, About::Nothing, String::new());
        }
        assert_eq!(sounded(&s.take_cues(t0, false)).len(), BURST_SOUNDS);
    }

    #[test]
    fn the_connection_is_lost_only_when_it_stays_away_and_then_it_is_back() {
        let mut s = AppState::default();
        let t0 = Instant::now();
        s.cue_connection(false, t0);
        s.cue_connection(true, t0 + Duration::from_secs(1));
        assert!(sounded(&s.take_cues(t0 + LOST_AFTER * 2, false)).is_empty());
        s.cue_connection(false, t0);
        s.cue_connection(false, t0 + Duration::from_secs(2));
        assert!(sounded(&s.take_cues(t0 + Duration::from_secs(2), false)).is_empty());
        assert_eq!(
            sounded(&s.take_cues(t0 + LOST_AFTER, false)),
            ["bridge-cue:connectLost"]
        );
        assert!(
            sounded(&s.take_cues(t0 + LOST_AFTER * 3, false)).is_empty(),
            "once"
        );
        s.cue_connection(true, t0 + LOST_AFTER * 4);
        assert_eq!(
            sounded(&s.take_cues(t0 + LOST_AFTER * 4, false)),
            ["bridge-cue:connectBack"]
        );
    }

    #[test]
    fn do_not_disturb_and_a_turned_off_cue_are_silent_but_still_said() {
        let mut s = AppState::default();
        s.me = Some(
            serde_json::from_value(
                json!({"_id": "u1", "username": "ben", "presenceStatus": "dnd"}),
            )
            .unwrap(),
        );
        s.cue(CueKind::Message, About::Nothing, "Ada".into());
        assert!(sounded(&s.take_cues(Instant::now(), false)).is_empty());
        assert_eq!(s.cues.said.as_ref().unwrap().0, "Ada");
        let mut s = AppState::default();
        s.toggle_cue(CueKind::Message);
        s.cue(CueKind::Message, About::Nothing, "Ada".into());
        assert!(sounded(&s.take_cues(Instant::now(), false)).is_empty());
        s.toggle_cue_announce();
        s.cues.said = None;
        s.cue(CueKind::Message, About::Nothing, "Ada".into());
        s.take_cues(Instant::now(), false);
        assert!(s.cues.said.is_none());
    }

    fn ringing(number: u64, phase: crate::calls::Phase) -> Option<crate::calls::Call> {
        Some(crate::calls::Call {
            number,
            user_id: "u2".into(),
            name: "Ada".into(),
            incoming: true,
            video: false,
            phase,
            showing: None,
            group: None,
        })
    }

    #[test]
    fn a_call_rings_every_two_seconds_until_it_is_answered_and_never_for_ever() {
        use crate::calls::Phase;
        let mut s = AppState::default();
        let t0 = Instant::now();
        s.call = ringing(3, Phase::Incoming);
        let at = |secs: u64| t0 + Duration::from_secs(secs);
        assert_eq!(sounded(&s.take_cues(t0, true)), ["bridge-cue:call"]);
        assert!(sounded(&s.take_cues(t0 + Duration::from_millis(500), true)).is_empty());
        assert_eq!(sounded(&s.take_cues(at(2), true)).len(), 1);
        // Messages that come meanwhile do not keep it from ringing.
        for kind in [
            CueKind::Message,
            CueKind::Mention,
            CueKind::VoiceJoin,
            CueKind::VoiceLeave,
        ] {
            s.cue(kind, About::Nothing, String::new());
        }
        s.take_cues(at(3), false);
        assert_eq!(sounded(&s.take_cues(at(4), true)), ["bridge-cue:call"]);
        assert!(
            sounded(&s.take_cues(t0 + RING_MAX + Duration::from_secs(1), true)).is_empty(),
            "the server gave up"
        );
        s.call = ringing(3, Phase::Active);
        assert!(sounded(&s.take_cues(at(6), true)).is_empty());
        s.call = ringing(4, Phase::Incoming);
        assert_eq!(
            sounded(&s.take_cues(at(60), true)),
            ["bridge-cue:call"],
            "a new call rings anew"
        );
    }

    #[test]
    fn people_who_were_there_make_no_sound_and_those_who_come_and_go_do() {
        use crate::state::VoicePerson;
        let person = |id: &str, name: &str| VoicePerson {
            id: id.into(),
            name: name.into(),
            color: None,
            muted: false,
            deafened: false,
            speaking: false,
            shares: false,
            camera: false,
        };
        let mut s = AppState::default();
        let t0 = Instant::now();
        let there = vec![person("a", "Ada")];
        s.cue_voice_people(1, &there);
        assert_eq!(s.voice_people, there, "initial list becomes the baseline");
        assert!(s.take_cues(t0, true).is_empty(), "already there");

        let now = vec![person("b", "Ben")];
        s.cue_voice_people(1, &now);
        assert_eq!(s.voice_people, now, "each update stores the current list");
        assert_eq!(
            sounded(&s.take_cues(t0, true)),
            ["bridge-cue:voiceJoin", "bridge-cue:voiceLeave"]
        );
        assert!(
            s.cues.said.as_ref().unwrap().0.contains("Ada"),
            "the last one is said"
        );

        // The same roster again must not re-announce a join or a departure,
        // even after the sound-rate limit has expired.
        s.cue_voice_people(1, &now);
        assert!(
            sounded(&s.take_cues(t0 + SAME_CUE, true)).is_empty(),
            "an unchanged roster has no new events"
        );

        // A new voice session starts with its own roster, without announcing
        // everyone as newly joined or everyone from the old call as gone.
        let another = vec![person("c", "Cem")];
        s.cue_voice_people(2, &another);
        assert_eq!(s.voice_people, another);
        assert!(
            sounded(&s.take_cues(t0 + SAME_CUE * 2, true)).is_empty(),
            "the first roster in a new session is silent"
        );

        s.cue_voice_people(2, &[]);
        assert!(s.voice_people.is_empty());
        assert_eq!(
            sounded(&s.take_cues(t0 + SAME_CUE * 3, true)),
            ["bridge-cue:voiceLeave"],
            "a member leaving the new session is announced once"
        );
        s.cue_own_voice(false);
        assert_eq!(
            sounded(&s.take_cues(t0 + SAME_CUE * 4, true)),
            ["bridge-cue:voiceLeave"]
        );
    }

    #[test]
    fn cue_preview_uses_the_chosen_volume_and_never_unmutes() {
        let mut s = AppState::default();
        s.set_cue_volume(20);
        let commands = s.try_cue(CueKind::Message);
        assert_eq!(commands.len(), 1);
        match &commands[0] {
            Command::Note(crate::notes::Cmd::Sound { url, percent, .. }) => {
                assert_eq!(url, "bridge-cue:message");
                assert_eq!(*percent, percent_of(20), "preview must not boost quiet sound");
            }
            _ => panic!("expected a sound preview"),
        }

        s.set_cue_volume(0);
        assert!(
            s.try_cue(CueKind::Message).is_empty(),
            "preview must not play a sound when the chosen volume is zero"
        );

        s.set_cue_volume(100);
        match &s.try_cue(CueKind::Message)[0] {
            Command::Note(crate::notes::Cmd::Sound { percent, .. }) => {
                assert_eq!(*percent, 100);
            }
            _ => panic!("expected a sound preview"),
        }
    }

    #[test]
    fn choices_are_kept_and_nonsense_is_not() {
        let dir = std::env::temp_dir().join(format!("bridge-cues-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("cues.json");
        let mut s = AppState::default();
        s.keep_cues_in(file.clone());
        s.toggle_cue(CueKind::VoiceJoin);
        s.toggle_cue_announce();
        s.step_cue_volume(15);
        assert_eq!(s.cues.volume, 75);
        s.step_cue_volume(50);
        assert_eq!(s.cues.volume, 100);
        s.set_cue_volume(30);
        let mut later = AppState::default();
        later.keep_cues_in(file.clone());
        assert!(!later.cues.sounds(CueKind::VoiceJoin));
        assert!(later.cues.sounds(CueKind::Call));
        assert!(!later.cues.announce);
        assert_eq!(later.cues.volume, 30);
        later.step_cue_volume(-50);
        assert_eq!(later.cues.volume, 0);
        std::fs::write(&file, r#"{"volume": 900, "sound": {"call": "yes"}}"#).unwrap();
        let mut odd = AppState::default();
        odd.keep_cues_in(file);
        assert_eq!(odd.cues.volume, 100);
        assert!(odd.cues.sounds(CueKind::Call));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
