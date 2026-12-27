//! A gamepad in the world and its games: the left stick or the cross walks and aims, the buttons do
//! what the keys do.
//!
//! It is read only while the world is open, and used only while the window is in front: the same
//! gamepad may be playing something else. What it says is neither kept nor sent; the server hears
//! the same few intents as from the keyboard. Controller Pass has nothing to do with it.

use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};

use bridge_game_core::kit::Vec2;
use gilrs::{Axis, Button, EventType, Gilrs};

use super::{
    controls::{Controls, Does},
    game::{Held, Press},
};

/// A stick at rest is never quite in the middle.
const REST: f64 = 0.2;
/// The thread looks this often whether the world is still open.
const LOOK_EVERY: Duration = Duration::from_millis(250);
/// More than a person presses between two pictures.
const WAITING: usize = 16;

/// One press of a button.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tap {
    Game(Press),
    /// The first thing offered: the game at the portal, or the start of the round.
    Go,
    /// Out of the game.
    Out,
}

/// One gamepad, as far as anything here needs it.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Turn {
    Button(Button, bool),
    Axis(Axis, f32),
}

#[derive(Debug, Clone, Default)]
struct One {
    /// Right and down are positive, as in [`Held`].
    stick: Vec2,
    up: bool,
    down: bool,
    left: bool,
    right: bool,
    /// The other buttons that are down.
    down_now: Vec<Button>,
}

impl One {
    fn dir(&self) -> Vec2 {
        let axis = |plus: bool, minus: bool| f64::from(u8::from(plus)) - f64::from(u8::from(minus));
        let cross = Vec2::new(axis(self.right, self.left), axis(self.down, self.up));
        if cross.len() > 0.0 {
            return cross.clamp_len(1.0);
        }
        let far = self.stick.len();
        if far < REST {
            return Vec2::new(0.0, 0.0);
        }
        // From nothing at the edge of the rest to all of it at the rim.
        let much = ((far - REST) / (1.0 - REST)).min(1.0);
        Vec2::new(self.stick.x / far * much, self.stick.z / far * much)
    }
}

/// All that are connected; whoever holds one of them plays.
#[derive(Debug, Default)]
struct Seen {
    pads: BTreeMap<usize, One>,
    presses: Vec<Button>,
}

impl Seen {
    fn turn(&mut self, id: usize, turn: Turn) {
        let one = self.pads.entry(id).or_default();
        match turn {
            Turn::Axis(Axis::LeftStickX, v) => one.stick.x = f64::from(v),
            // Up is positive there.
            Turn::Axis(Axis::LeftStickY, v) => one.stick.z = -f64::from(v),
            Turn::Axis(..) => {}
            Turn::Button(button, down) => match button {
                Button::DPadUp => one.up = down,
                Button::DPadDown => one.down = down,
                Button::DPadLeft => one.left = down,
                Button::DPadRight => one.right = down,
                other => {
                    one.down_now.retain(|b| *b != other);
                    if down {
                        one.down_now.push(other);
                        if self.presses.len() < WAITING {
                            self.presses.push(other);
                        }
                    }
                }
            },
        }
    }

    fn held(&self, controls: &Controls) -> Held {
        let strongest = self.pads.values().map(One::dir);
        let strongest = strongest.max_by(|a, b| a.len().total_cmp(&b.len()));
        let down = self.pads.values().flat_map(|p| &p.down_now);
        let holds = |does| down.clone().any(|b| controls.button(*b) == Some(does));
        Held {
            dir: strongest.unwrap_or(Vec2::new(0.0, 0.0)),
            jump: holds(Does::Main),
            action: holds(Does::Action),
        }
    }
}

/// Reads until it is dropped.
#[derive(Debug)]
pub struct Pads {
    seen: Arc<Mutex<Seen>>,
    over: Arc<AtomicBool>,
}

impl Pads {
    /// Looks for them on a thread of its own: some systems take a while to answer.
    pub fn open() -> Self {
        let pads = Self {
            seen: Arc::default(),
            over: Arc::default(),
        };
        let (seen, over) = (pads.seen.clone(), pads.over.clone());
        let read = move || {
            // Without support for them on this system there is the keyboard.
            let Ok(mut all) = Gilrs::new() else { return };
            let known = all
                .gamepads()
                .map(|(id, _)| (usize::from(id), One::default()));
            lock(&seen).pads.extend(known);
            while !over.load(Ordering::Relaxed) {
                let Some(event) = all.next_event_blocking(Some(LOOK_EVERY)) else {
                    continue;
                };
                let id = usize::from(event.id);
                let mut seen = lock(&seen);
                match event.event {
                    EventType::ButtonPressed(b, _) => seen.turn(id, Turn::Button(b, true)),
                    EventType::ButtonReleased(b, _) => seen.turn(id, Turn::Button(b, false)),
                    EventType::AxisChanged(a, v, _) => seen.turn(id, Turn::Axis(a, v)),
                    EventType::Connected => {
                        seen.pads.entry(id).or_default();
                    }
                    // Nothing stays held by one that is gone.
                    EventType::Disconnected => {
                        seen.pads.remove(&id);
                    }
                    _ => {}
                }
            }
        };
        let started = thread::Builder::new().name("gamepads".into()).spawn(read);
        if let Err(e) = started {
            eprintln!("gamepads are not read: {e}");
        }
        pads
    }

    pub fn connected(&self) -> bool {
        !lock(&self.seen).pads.is_empty()
    }

    /// What is held now, and the buttons pressed since the last time.
    pub fn read(&self, controls: &Controls) -> (Held, Vec<Button>) {
        let mut seen = lock(&self.seen);
        let presses = std::mem::take(&mut seen.presses);
        (seen.held(controls), presses)
    }
}

impl Drop for Pads {
    fn drop(&mut self) {
        self.over.store(true, Ordering::Relaxed);
    }
}

fn lock(seen: &Mutex<Seen>) -> std::sync::MutexGuard<'_, Seen> {
    seen.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn after(turns: &[(usize, Turn)]) -> Seen {
        let mut seen = Seen::default();
        for (id, turn) in turns {
            seen.turn(*id, *turn);
        }
        seen
    }

    #[test]
    fn the_stick_walks_from_the_edge_of_its_rest() {
        let x = |v| {
            after(&[(0, Turn::Axis(Axis::LeftStickX, v))])
                .held(&Controls::default())
                .dir
                .x
        };
        assert_eq!(x(0.15), 0.0, "at rest");
        assert!(x(0.25) > 0.0 && x(0.25) < 0.1);
        assert_eq!(x(1.0), 1.0);
        assert_eq!(x(-1.0), -1.0);
        let up = after(&[(0, Turn::Axis(Axis::LeftStickY, 1.0))]);
        assert_eq!(
            up.held(&Controls::default()).dir.z,
            -1.0,
            "up is away from the camera"
        );
        let other = after(&[(0, Turn::Axis(Axis::RightStickX, 1.0))]);
        assert_eq!(other.held(&Controls::default()).dir.len(), 0.0);
    }

    #[test]
    fn the_cross_is_no_faster_across_and_lets_go() {
        let both = [
            (0, Turn::Button(Button::DPadUp, true)),
            (0, Turn::Button(Button::DPadRight, true)),
        ];
        let mut seen = after(&both);
        assert!((seen.held(&Controls::default()).dir.len() - 1.0).abs() < 1e-9);
        seen.turn(0, Turn::Button(Button::DPadUp, false));
        assert_eq!(seen.held(&Controls::default()).dir, Vec2::new(1.0, 0.0));
        assert!(seen.presses.is_empty());
    }

    #[test]
    fn a_button_is_one_press_and_is_held_until_it_comes_up() {
        let mut seen = after(&[
            (0, Turn::Button(Button::South, true)),
            (1, Turn::Button(Button::Start, true)),
        ]);
        assert!(seen.held(&Controls::default()).jump);
        assert_eq!(seen.presses, [Button::South, Button::Start]);
        let mut other = Controls::default();
        assert!(other.choose_button(0, Button::East));
        assert!(!seen.held(&other).jump, "another button jumps now");
        seen.turn(0, Turn::Button(Button::South, false));
        assert!(!seen.held(&Controls::default()).jump);
        assert_eq!(seen.presses.len(), 2, "letting go is no press");
        for _ in 0..100 {
            seen.turn(0, Turn::Button(Button::West, true));
        }
        assert_eq!(seen.presses.len(), WAITING);
    }
}
