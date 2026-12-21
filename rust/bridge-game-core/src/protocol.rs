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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IntentError {
    OutOfRange,
    NotFinite,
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
    pub fn shot(angle: f64, power: f64) -> Result<Intent, IntentError> {
        let four_pi = std::f64::consts::PI * 4.0;
        Ok(Intent::Shot {
            angle: finite_in(angle, -four_pi, four_pi)?,
            power: finite_in(power, 0.02, 1.0)?,
        })
    }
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
