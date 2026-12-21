//! Bridge Activities V2 shared game core.
//!
//! Platform-independent rules, physics, protocol and scene contracts, ported
//! module by module from the TypeScript source of truth in
//! `client/staging/bridge-core/activities/games/`. Every port is gated by
//! golden-vector parity tests (`tests/parity.rs`) generated from TypeScript,
//! so the migration is incremental and verifiable rather than a rewrite.
//!
//! Ported so far: kit (math, RNG, collisions), scene contract, protocol
//! intents, Last One Standing (full game), Tower Chaos stability rule and
//! Mini Kart track geometry. See `docs/p7-p10-offline/GAME-CORE-MIGRATION.md`.

pub mod kart;
pub mod kit;
pub mod lastone;
pub mod protocol;
pub mod scene;
pub mod tower;
