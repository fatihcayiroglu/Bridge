//! The 3D social world of the voice channel this client is in.
//!
//! What every native client decides alike, reading the server, walking ahead of its answers and
//! drawing the others smoothly between updates, is `bridge_play`'s, the phones' too. Here is only
//! what this window adds: whose buttons are shown, the map, the list of keys and buttons, how the
//! games ended, and the voices heard from where people stand.

pub mod controls;
pub mod pad;
pub(crate) mod render;

use std::{
    collections::BTreeMap,
    ops::{Deref, DerefMut},
};

use bridge_game_core::{kit::Vec2, room::Room};

pub use bridge_play::game;
pub use bridge_play::world::{
    AvatarState, Outcome, Person, Reason, WorldCommand, WorldEvent, WorldNotice, look_from_json,
    look_json, room_from_json,
};

/// Where people are heard from, by their id.
pub type Voices = BTreeMap<String, bridge_voice::devices::Place>;
/// As in the voice rooms of the browser (`proximity-audio.ts`): as sent up to here, in metres …
const NEAR: f64 = 2.0;
/// … and not at all from here on.
const OUT_OF_EARSHOT: f64 = 40.0;
/// A voice from the side is still heard a little on the other one.
const MOST_PAN: f64 = 0.8;

fn heard_from(me: Vec2, at: Vec2) -> bridge_voice::devices::Place {
    let (dx, dz) = (at.x - me.x, at.z - me.z);
    let far = dx.hypot(dz);
    let gain = if far >= OUT_OF_EARSHOT {
        0.0
    } else {
        NEAR / far.max(NEAR)
    };
    // The camera looks towards -z: what is right in the picture is heard on the right. Close by
    // there is no side, or stepping past somebody would throw their voice across.
    let pan = dx / far.max(NEAR) * MOST_PAN;
    bridge_voice::devices::Place {
        gain: gain as f32,
        pan: pan as f32,
    }
}

/// The Mini Golf courses of the community, while the host chooses one (D10-20-02).
#[derive(Debug, Clone, PartialEq)]
pub struct Courses {
    pub generation: u64,
    pub failed: bool,
    pub list: Option<Vec<bridge_net::GameCourse>>,
}

/// How the games ended, while it is looked at.
#[derive(Debug, Clone, PartialEq)]
pub struct Results {
    pub generation: u64,
    pub failed: bool,
    pub shown: Option<bridge_net::GameResults>,
}

/// The world as this client shows it: the shared one, and what this window keeps beside it.
#[derive(Debug, Clone, PartialEq)]
pub struct WorldUi {
    shared: bridge_play::WorldUi,
    /// Whose buttons are shown.
    pub selected: Option<String>,
    pub editing: bool,
    pub results: Option<Results>,
    pub courses: Option<Courses>,
    /// The map is open.
    pub map: bool,
    /// The list of keys and buttons is open.
    pub controls: bool,
    /// The next key or button that is pressed becomes this one.
    pub asks: Option<controls::Ask>,
    /// A gamepad is connected.
    pub padded: bool,
}

impl Deref for WorldUi {
    type Target = bridge_play::WorldUi;

    fn deref(&self) -> &Self::Target {
        &self.shared
    }
}

impl DerefMut for WorldUi {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.shared
    }
}

impl WorldUi {
    /// `None` when the state does not contain this person.
    pub fn new(
        channel_id: String,
        you: String,
        revision: u64,
        can_remove: bool,
        avatars: Vec<AvatarState>,
        room: Room,
    ) -> Option<Self> {
        let shared =
            bridge_play::WorldUi::new(channel_id, you, revision, can_remove, avatars, room)?;
        Some(Self {
            shared,
            selected: None,
            editing: false,
            results: None,
            courses: None,
            map: false,
            controls: false,
            asks: None,
            padded: false,
        })
    }

    /// What the server said; whoever left has no buttons shown any more.
    pub fn apply(&mut self, event: WorldEvent) -> Outcome {
        let outcome = self.shared.apply(event);
        if let Some(chosen) = &self.selected
            && !self.shared.others().any(|a| a.user_id == *chosen)
        {
            self.selected = None;
        }
        outcome
    }

    /// Everybody else here. Who is only in the voice room is not in it, and is heard as always.
    pub fn voices(&self) -> Voices {
        let me = self.position();
        let others = self.shared.drawn_others();
        others
            .map(|(id, at)| (id.to_string(), heard_from(me, at)))
            .collect()
    }
}

#[cfg(test)]
mod tests;
