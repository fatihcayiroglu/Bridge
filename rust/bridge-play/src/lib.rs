//! The client side of the social world and its ten games, for every native client.
//!
//! The rules run on the server (and in `bridge-game-core`, which draws them). What a client must
//! decide itself is here, once: how to read what the server says about the world and a match, how to
//! walk ahead of its answers, which intent a held stick or a press becomes and when it is sent, how
//! to draw smoothly between two views, and the games' own lines in the reader's language. The
//! phones (`bridge-mobile`) use it; the desktop client's copy of the same code stays until it does.

pub mod game;
pub mod hud;
mod hud_texts;
pub mod world;

pub use game::{GameState, GameUi, Held, Phase, Player, Press};
pub use hud::{Locale, hud_line};
pub use world::{AvatarState, Outcome, WorldCommand, WorldEvent, WorldNotice, WorldUi};
