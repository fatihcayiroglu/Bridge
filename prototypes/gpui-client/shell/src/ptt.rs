//! Push-to-talk: settings and state machine ported from `client/js/core/voice/ptt-settings.ts`
//! and `client/js/core/VoicePTTController.svelte`.
//!
//! * Settings are fail-safe: `enabled` only on a literal `true`, mode `toggle` only on the literal
//!   string, otherwise defaults. A misconfiguration must never leave the microphone open.
//! * Enabling push-to-talk mutes at once; joining voice with push-to-talk enabled starts muted.
//! * Hold: key down unmutes and cancels a pending release (the release-delay fix); key up mutes
//!   after `release_delay`. Toggle: each press flips. Key repeat is ignored; nothing fires while
//!   a text input has focus. Mute/unmute only act while in voice, as `_mute`/`_unmute` do.
//!
//! The controller is pure: the caller feeds key events and time, and applies returned effects.

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

pub const DEFAULT_RELEASE_DELAY: Duration = Duration::from_millis(200);
/// Upper bound on the release delay (the web client has none; a huge value would keep the
/// microphone open long after release).
pub const MAX_RELEASE_DELAY: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Hold,
    Toggle,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PttKey {
    /// `KeyboardEvent.code`, used for matching.
    pub code: String,
    /// Display label (`Ctrl+V`).
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PttSettings {
    pub enabled: bool,
    pub mode: Mode,
    pub key: Option<PttKey>,
    pub release_delay: Duration,
}

impl Default for PttSettings {
    fn default() -> Self {
        PttSettings {
            enabled: false,
            mode: Mode::Hold,
            key: None,
            release_delay: DEFAULT_RELEASE_DELAY,
        }
    }
}

impl PttSettings {
    /// `loadPttSettings` semantics over the stored JSON (`bridgePTT`).
    pub fn from_json(value: &serde_json::Value) -> PttSettings {
        let key = value.get("key").and_then(|k| {
            Some(PttKey {
                code: k.get("code")?.as_str()?.to_owned(),
                label: k.get("label")?.as_str()?.to_owned(),
            })
        });
        let release_delay = value
            .get("releaseDelay")
            .and_then(serde_json::Value::as_f64)
            .filter(|ms| ms.is_finite())
            .map(|ms| Duration::from_millis(ms.max(0.0) as u64).min(MAX_RELEASE_DELAY))
            .unwrap_or(DEFAULT_RELEASE_DELAY);
        PttSettings {
            enabled: value.get("enabled") == Some(&serde_json::Value::Bool(true)),
            mode: if value.get("mode").and_then(serde_json::Value::as_str) == Some("toggle") {
                Mode::Toggle
            } else {
                Mode::Hold
            },
            key,
            release_delay,
        }
    }

    /// Persisted form (the transient `active` state is never stored).
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "enabled": self.enabled,
            "mode": self.mode,
            "key": self.key,
            "releaseDelay": self.release_delay.as_millis() as u64,
        })
    }

    pub fn usable(&self) -> bool {
        self.enabled && self.key.is_some()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Effect {
    Mute,
    Unmute,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyEvent<'a> {
    pub code: &'a str,
    pub repeat: bool,
    pub in_text_input: bool,
}

#[derive(Debug)]
pub struct PttController {
    settings: PttSettings,
    active: bool,
    release_at: Option<Instant>,
}

impl PttController {
    pub fn new(settings: PttSettings) -> PttController {
        PttController {
            settings,
            active: false,
            release_at: None,
        }
    }

    pub fn settings(&self) -> &PttSettings {
        &self.settings
    }

    pub fn is_active(&self) -> bool {
        self.active
    }

    /// When the caller should call [`PttController::tick`] next.
    pub fn next_deadline(&self) -> Option<Instant> {
        self.release_at
    }

    fn mute(&mut self, in_voice: bool) -> Vec<Effect> {
        if !in_voice {
            return vec![];
        }
        self.active = false;
        vec![Effect::Mute]
    }

    fn unmute(&mut self, in_voice: bool) -> Vec<Effect> {
        if !in_voice {
            return vec![];
        }
        self.active = true;
        vec![Effect::Unmute]
    }

    fn schedule_release(&mut self, delay: Duration, now: Instant, in_voice: bool) -> Vec<Effect> {
        self.release_at = None;
        if delay.is_zero() {
            return self.mute(in_voice);
        }
        self.release_at = Some(now + delay);
        vec![]
    }

    fn matches(&self, code: &str) -> bool {
        self.settings.enabled && self.settings.key.as_ref().is_some_and(|k| k.code == code)
    }

    pub fn key_down(&mut self, event: &KeyEvent<'_>, now: Instant, in_voice: bool) -> Vec<Effect> {
        if !self.matches(event.code) || event.repeat || event.in_text_input {
            return vec![];
        }
        match self.settings.mode {
            Mode::Hold => {
                self.release_at = None;
                if self.active {
                    return vec![];
                }
                self.unmute(in_voice)
            }
            Mode::Toggle => {
                if self.active {
                    self.schedule_release(Duration::ZERO, now, in_voice)
                } else {
                    self.unmute(in_voice)
                }
            }
        }
    }

    pub fn key_up(&mut self, code: &str, now: Instant, in_voice: bool) -> Vec<Effect> {
        if self.settings.mode != Mode::Hold || !self.matches(code) {
            return vec![];
        }
        let delay = self.settings.release_delay;
        self.schedule_release(delay, now, in_voice)
    }

    /// Fire a due release.
    pub fn tick(&mut self, now: Instant, in_voice: bool) -> Vec<Effect> {
        match self.release_at {
            Some(at) if now >= at => {
                self.release_at = None;
                self.mute(in_voice)
            }
            _ => vec![],
        }
    }

    pub fn set_enabled(&mut self, on: bool, in_voice: bool) -> Vec<Effect> {
        let was_active = self.active;
        self.settings.enabled = on;
        self.release_at = None;
        if on || was_active {
            // Enabling mutes at once (privacy fix); disabling while held also mutes.
            return self.mute(in_voice);
        }
        vec![]
    }

    pub fn set_mode(&mut self, mode: Mode, in_voice: bool) -> Vec<Effect> {
        let effects = if self.active && mode == Mode::Hold {
            self.mute(in_voice)
        } else {
            vec![]
        };
        self.settings.mode = mode;
        effects
    }

    pub fn set_key(&mut self, key: Option<PttKey>, in_voice: bool) -> Vec<Effect> {
        let effects = if self.active {
            self.mute(in_voice)
        } else {
            vec![]
        };
        self.release_at = None;
        self.settings.key = key;
        effects
    }

    pub fn set_release_delay(&mut self, delay: Duration) {
        self.settings.release_delay = delay.min(MAX_RELEASE_DELAY);
    }

    /// `bridge:voice-joined`: start muted when push-to-talk is on.
    pub fn voice_joined(&mut self) -> Vec<Effect> {
        if !self.settings.enabled || self.active {
            return vec![];
        }
        self.mute(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn key(code: &str) -> KeyEvent<'_> {
        KeyEvent {
            code,
            repeat: false,
            in_text_input: false,
        }
    }

    fn ctl(mode: Mode) -> PttController {
        PttController::new(PttSettings {
            enabled: true,
            mode,
            key: Some(PttKey {
                code: "KeyV".into(),
                label: "V".into(),
            }),
            release_delay: Duration::from_millis(200),
        })
    }

    #[test]
    fn settings_are_fail_safe() {
        assert_eq!(PttSettings::from_json(&json!({})), PttSettings::default());
        assert_eq!(
            PttSettings::from_json(&json!("garbage")),
            PttSettings::default()
        );
        let s = PttSettings::from_json(
            &json!({"enabled": "true", "mode": "TOGGLE", "key": {"code": 1}, "releaseDelay": "9"}),
        );
        assert_eq!(s, PttSettings::default());
        let s = PttSettings::from_json(
            &json!({"enabled": true, "mode": "toggle", "key": {"code": "KeyV", "label": "V"}, "releaseDelay": 350}),
        );
        assert!(s.usable());
        assert_eq!(s.mode, Mode::Toggle);
        assert_eq!(s.release_delay, Duration::from_millis(350));
        assert_eq!(PttSettings::from_json(&s.to_json()), s);
        let s = PttSettings::from_json(&json!({"releaseDelay": -5}));
        assert_eq!(s.release_delay, Duration::ZERO);
        let s = PttSettings::from_json(&json!({"releaseDelay": 1e12}));
        assert_eq!(s.release_delay, MAX_RELEASE_DELAY);
        assert!(s.to_json().get("active").is_none());
    }

    #[test]
    fn hold_mode_with_release_delay() {
        let t0 = Instant::now();
        let mut c = ctl(Mode::Hold);
        assert_eq!(c.key_down(&key("KeyV"), t0, true), vec![Effect::Unmute]);
        assert_eq!(
            c.key_down(
                &KeyEvent {
                    repeat: true,
                    ..key("KeyV")
                },
                t0,
                true
            ),
            vec![]
        );
        assert_eq!(c.key_up("KeyV", t0, true), vec![]);
        assert_eq!(c.tick(t0 + Duration::from_millis(199), true), vec![]);
        assert_eq!(
            c.tick(t0 + Duration::from_millis(200), true),
            vec![Effect::Mute]
        );
        assert!(!c.is_active());
    }

    #[test]
    fn pressing_again_during_the_release_delay_keeps_the_microphone_open() {
        let t0 = Instant::now();
        let mut c = ctl(Mode::Hold);
        c.key_down(&key("KeyV"), t0, true);
        c.key_up("KeyV", t0, true);
        // Re-press inside the delay: the pending release is cancelled (the web client's fix).
        assert_eq!(
            c.key_down(&key("KeyV"), t0 + Duration::from_millis(50), true),
            vec![]
        );
        assert_eq!(c.tick(t0 + Duration::from_secs(1), true), vec![]);
        assert!(c.is_active());
    }

    #[test]
    fn toggle_mode_flips_and_ignores_repeat_and_key_up() {
        let t0 = Instant::now();
        let mut c = ctl(Mode::Toggle);
        assert_eq!(c.key_down(&key("KeyV"), t0, true), vec![Effect::Unmute]);
        assert_eq!(
            c.key_down(
                &KeyEvent {
                    repeat: true,
                    ..key("KeyV")
                },
                t0,
                true
            ),
            vec![]
        );
        assert_eq!(c.key_up("KeyV", t0, true), vec![]);
        assert_eq!(c.key_down(&key("KeyV"), t0, true), vec![Effect::Mute]);
    }

    #[test]
    fn ignores_other_keys_text_inputs_and_disabled_state() {
        let t0 = Instant::now();
        let mut c = ctl(Mode::Hold);
        assert_eq!(c.key_down(&key("KeyB"), t0, true), vec![]);
        assert_eq!(
            c.key_down(
                &KeyEvent {
                    in_text_input: true,
                    ..key("KeyV")
                },
                t0,
                true
            ),
            vec![]
        );
        c.set_enabled(false, true);
        assert_eq!(c.key_down(&key("KeyV"), t0, true), vec![]);
        let mut no_key = PttController::new(PttSettings {
            enabled: true,
            ..PttSettings::default()
        });
        assert_eq!(no_key.key_down(&key("KeyV"), t0, true), vec![]);
    }

    #[test]
    fn enabling_mutes_immediately_and_joining_starts_muted() {
        let mut c = PttController::new(PttSettings::default());
        assert_eq!(c.set_enabled(true, true), vec![Effect::Mute]);
        assert_eq!(
            c.set_enabled(true, false),
            vec![],
            "outside voice nothing to mute"
        );
        assert_eq!(c.voice_joined(), vec![Effect::Mute]);
        let mut off = PttController::new(PttSettings::default());
        assert_eq!(off.voice_joined(), vec![]);
    }

    #[test]
    fn changing_settings_while_held_mutes() {
        let t0 = Instant::now();
        let mut c = ctl(Mode::Toggle);
        c.key_down(&key("KeyV"), t0, true);
        assert_eq!(c.set_mode(Mode::Hold, true), vec![Effect::Mute]);
        c.key_down(&key("KeyV"), t0, true);
        assert_eq!(c.set_key(None, true), vec![Effect::Mute]);
        let mut c = ctl(Mode::Hold);
        c.key_down(&key("KeyV"), t0, true);
        assert_eq!(c.set_enabled(false, true), vec![Effect::Mute]);
    }

    #[test]
    fn outside_voice_nothing_changes() {
        let t0 = Instant::now();
        let mut c = ctl(Mode::Hold);
        assert_eq!(c.key_down(&key("KeyV"), t0, false), vec![]);
        assert!(!c.is_active());
    }
}
