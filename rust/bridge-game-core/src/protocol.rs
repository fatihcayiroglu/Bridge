//! Platform-independent arcade protocol contract (version 1).
//!
//! Mirrors `/api/arcade/*` in `client/staging/bridge-core/activities/online/arcade/routes.mjs`
//! and the intent parsers in `games/*.ts`. The wire format is JSON; this crate
//! keeps the validated, typed form so native clients and a future Rust server
//! share one definition. See `docs/p7-p10-offline/ARCADE-PROTOCOL.md`.

use crate::kit::Vec2;

pub const PROTOCOL_VERSION: u32 = 1;

/// Lifecycle of a match (same names as the TypeScript `MatchPhase`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatchPhase {
    Lobby,
    Playing,
    Finished,
}

impl MatchPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            MatchPhase::Lobby => "lobby",
            MatchPhase::Playing => "playing",
            MatchPhase::Finished => "finished",
        }
    }
}

/// Validated client intents. A client never sends positions, scores or identities.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Intent {
    /// Real-time movement: direction (length ≤ 1) plus buttons.
    Stick { dir: Vec2, jump: bool, action: bool },
    /// Turn-based strike (golf, pool): angle in radians, power in [0.02, 1].
    Shot { angle: f64, power: f64 },
    /// Pool ball-in-hand proposal; the server validates placement.
    Place { at: Vec2 },
    /// Tower Chaos release.
    Drop,
    /// Escape Room: examine, use the keypad (with a three-digit code) or pull a lever.
    Interact {
        target: Target,
        code: Option<[u8; 3]>,
    },
}

/// Escape Room interactables: the keys of `INTERACTABLES` in `escape.ts`, in its order.
/// `Ord` follows the names' sort order, which is how a player's clues are listed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Target {
    Note1,
    Note2,
    Note3,
    Painting,
    Keypad,
    Lever1,
    Lever2,
    Lever3,
    Lever4,
}

impl Target {
    pub const ALL: [Target; 9] = [
        Target::Note1,
        Target::Note2,
        Target::Note3,
        Target::Painting,
        Target::Keypad,
        Target::Lever1,
        Target::Lever2,
        Target::Lever3,
        Target::Lever4,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Target::Note1 => "note-1",
            Target::Note2 => "note-2",
            Target::Note3 => "note-3",
            Target::Painting => "painting",
            Target::Keypad => "keypad",
            Target::Lever1 => "lever-1",
            Target::Lever2 => "lever-2",
            Target::Lever3 => "lever-3",
            Target::Lever4 => "lever-4",
        }
    }

    pub fn parse(name: &str) -> Option<Target> {
        Target::ALL.into_iter().find(|t| t.as_str() == name)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IntentError {
    OutOfRange,
    NotFinite,
    /// Not one of the game's interactables.
    UnknownTarget,
    /// A keypad code must be exactly three ASCII digits.
    BadCode,
}

fn finite_in(v: f64, lo: f64, hi: f64) -> Result<f64, IntentError> {
    if !v.is_finite() {
        return Err(IntentError::NotFinite);
    }
    if v < lo || v > hi {
        return Err(IntentError::OutOfRange);
    }
    Ok(v)
}

impl Intent {
    /// Same bounds as `parseStick` in kit.ts; the direction is clamped to length 1.
    pub fn stick(x: f64, z: f64, jump: bool, action: bool) -> Result<Intent, IntentError> {
        let dir = Vec2::new(finite_in(x, -1.0, 1.0)?, finite_in(z, -1.0, 1.0)?).clamp_len(1.0);
        Ok(Intent::Stick { dir, jump, action })
    }
    /// Same rules as the `interact` branch of `escapeGame.parseInput`.
    pub fn interact(target: &str, code: Option<&str>) -> Result<Intent, IntentError> {
        let target = Target::parse(target).ok_or(IntentError::UnknownTarget)?;
        let code = match code {
            None => None,
            Some(c) => match c.as_bytes() {
                &[a, b, d] if [a, b, d].iter().all(u8::is_ascii_digit) => Some([a, b, d]),
                _ => return Err(IntentError::BadCode),
            },
        };
        Ok(Intent::Interact { target, code })
    }
    pub fn shot(angle: f64, power: f64) -> Result<Intent, IntentError> {
        let four_pi = std::f64::consts::PI * 4.0;
        Ok(Intent::Shot {
            angle: finite_in(angle, -four_pi, four_pi)?,
            power: finite_in(power, 0.02, 1.0)?,
        })
    }
}

/// A game's result, the same shape as `GameResult` in `match.ts`: whether it
/// finished, the winners, each player's score (in the order the game ranks or
/// lists them) and, once finished, the reason it ended.
#[derive(Debug, Clone, PartialEq)]
pub struct Outcome {
    pub finished: bool,
    pub winners: Vec<String>,
    pub scores: Vec<(String, f64)>,
    pub reason: Option<&'static str>,
}

/// Server-side rejection codes shared by every transport (HTTP status in brackets).
pub const REJECTIONS: &[(&str, u16)] = &[
    ("not_a_member", 403),
    ("host_only", 403),
    ("stale_membership", 409),
    ("replayed_input", 409),
    ("rate_limited", 429),
    ("invalid_input", 400),
    ("match_full", 409),
    ("match_in_progress", 409),
    ("wrong_turn", 409),
];
