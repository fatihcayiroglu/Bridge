//! Bridge Activities V2 shared game core.
//!
//! Platform-independent rules, physics, protocol and scene contracts, ported
//! module by module from the TypeScript source of truth in
//! `client/staging/bridge-core/activities/games/`. Every port is gated by
//! golden-vector parity tests (`tests/parity.rs`) generated from TypeScript,
//! so the migration is incremental and verifiable rather than a rewrite.
//!
//! Ported so far: kit (math, RNG, collisions), scene contract, protocol
//! intents, Last One Standing, Hide & Seek, Mini Football, Dodgeball Arena,
//! Escape Room, Mini Golf, Parkour Party, 8-Ball Pool, Tower Chaos and Mini Kart Racing
//! (full games), and `games`: one catalog and dispatch over all ten.
//! `world` is the four-district social world and `avatar` what people look like in it. Status per game: `docs/p7-p10-offline/GPUI-ROADMAP-AUDIT-20261222.md`.

pub mod avatar;
pub mod dodgeball;
pub mod escape;
pub mod football;
pub mod games;
pub mod golf;
pub mod hideseek;
pub mod kart;
pub mod kit;
pub mod lastone;
pub mod parkour;
pub mod pool;
pub mod protocol;
pub mod room;
pub mod scene;
pub mod tower;
#[cfg(feature = "rapier")]
pub mod tower_physics;
pub mod world;
