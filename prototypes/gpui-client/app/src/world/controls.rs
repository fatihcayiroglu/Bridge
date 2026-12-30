//! Which key and which button of a gamepad does what in the world and its games.
//!
//! The arrow keys, the digits, and the stick and cross of a gamepad always do what they say, so
//! that nobody can lock themselves out. The choice stays on this computer.

use gilrs::Button;
use serde_json::{Map, Value, json};

use super::{
    game::{Held, Press},
    pad::Tap,
};
use crate::i18n::Msg;
use bridge_game_core::kit::Vec2;

/// What a key or a button is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Does {
    Up,
    Down,
    Left,
    Right,
    /// Play, jump, shoot or drop, depending on the game.
    Main,
    Action,
    Place,
    NextDigit,
    RaiseDigit,
    /// The first thing offered.
    Go,
    /// Out of the game.
    Out,
}

/// What a key can be chosen for, how it is kept, and the key before anybody chose.
const KEYS: [(Does, &str, &str); 7] = [
    (Does::Up, "up", "w"),
    (Does::Left, "left", "a"),
    (Does::Down, "down", "s"),
    (Does::Right, "right", "d"),
    (Does::Main, "main", "space"),
    (Does::Action, "action", "e"),
    (Does::Place, "place", "p"),
];

const PADS: [(Does, &str, Button); 7] = [
    (Does::Main, "main", Button::South),
    (Does::Action, "action", Button::West),
    (Does::Place, "place", Button::North),
    (Does::Go, "go", Button::Start),
    (Does::Out, "out", Button::Select),
    (Does::NextDigit, "next", Button::LeftTrigger),
    (Does::RaiseDigit, "raise", Button::RightTrigger),
];

/// The buttons that can be chosen: how they are kept, and what is printed on the usual gamepads.
const BUTTONS: [(Button, &str, &str); 12] = [
    (Button::South, "south", "A / ✕"),
    (Button::East, "east", "B / ○"),
    (Button::West, "west", "X / □"),
    (Button::North, "north", "Y / △"),
    (Button::LeftTrigger, "l1", "LB / L1"),
    (Button::RightTrigger, "r1", "RB / R1"),
    (Button::LeftTrigger2, "l2", "LT / L2"),
    (Button::RightTrigger2, "r2", "RT / R2"),
    (Button::LeftThumb, "l3", "L3"),
    (Button::RightThumb, "r3", "R3"),
    (Button::Start, "start", "Start"),
    (Button::Select, "select", "Select"),
];

/// Keys that always mean the same here, or belong to the whole window.
const TAKEN: [&str; 6] = ["up", "down", "left", "right", "tab", "escape"];
/// Names of keys are short; anything longer in the file is not one.
const LONGEST: usize = 16;

/// A key or button that is being chosen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ask {
    Key(usize),
    Pad(usize),
}

impl Ask {
    pub const COUNT: usize = KEYS.len() + PADS.len();

    pub fn all() -> impl Iterator<Item = Self> {
        let keys = (0..KEYS.len()).map(Self::Key);
        keys.chain((0..PADS.len()).map(Self::Pad))
    }

    pub fn does(self) -> Does {
        match self {
            Self::Key(i) => KEYS[i].0,
            Self::Pad(i) => PADS[i].0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Controls {
    keys: [String; KEYS.len()],
    pads: [Button; PADS.len()],
}

impl Default for Controls {
    fn default() -> Self {
        Self {
            keys: KEYS.map(|(_, _, key)| key.to_owned()),
            pads: PADS.map(|(_, _, button)| button),
        }
    }
}

fn usable(key: &str) -> bool {
    let digit = key.len() == 1 && key.as_bytes()[0].is_ascii_digit();
    let length = key.chars().count();
    (1..=LONGEST).contains(&length)
        && !key.chars().any(char::is_control)
        && !digit
        && !TAKEN.contains(&key)
}

/// `new` at `at`; whatever had it gets what was there.
fn trade<T: PartialEq>(all: &mut [T], at: usize, new: T) {
    match all.iter().position(|one| *one == new) {
        Some(had) => all.swap(had, at),
        None => all[at] = new,
    }
}

impl Controls {
    /// What `key` does: chosen, or one of the arrows.
    pub fn key(&self, key: &str) -> Option<Does> {
        let key = key.to_lowercase();
        match key.as_str() {
            "up" => return Some(Does::Up),
            "down" => return Some(Does::Down),
            "left" => return Some(Does::Left),
            "right" => return Some(Does::Right),
            _ => {}
        }
        let at = self.keys.iter().position(|k| *k == key)?;
        Some(KEYS[at].0)
    }

    /// What one press of a key does in a game.
    pub fn press(&self, key: &str) -> Option<Press> {
        if let Some(digit) = key.parse().ok().filter(|d| *d < 10) {
            return Some(Press::Digit(digit));
        }
        match self.key(key)? {
            Does::Main => Some(Press::Main),
            Does::Action => Some(Press::Action),
            Does::Place => Some(Press::Place),
            _ => None,
        }
    }

    /// What the held keys say.
    pub fn held(&self, keys: &[String]) -> Held {
        let held = |does| keys.iter().any(|k| self.key(k) == Some(does));
        let axis = |plus, minus| f64::from(u8::from(held(plus))) - f64::from(u8::from(held(minus)));
        Held {
            // The camera looks towards -z.
            dir: Vec2::new(axis(Does::Right, Does::Left), axis(Does::Down, Does::Up)),
            jump: held(Does::Main),
            action: held(Does::Action),
        }
    }

    pub fn button(&self, button: Button) -> Option<Does> {
        let at = self.pads.iter().position(|b| *b == button)?;
        Some(PADS[at].0)
    }

    pub fn tap(&self, button: Button) -> Option<Tap> {
        Some(match self.button(button)? {
            Does::Main => Tap::Game(Press::Main),
            Does::Action => Tap::Game(Press::Action),
            Does::Place => Tap::Game(Press::Place),
            Does::NextDigit => Tap::Game(Press::NextDigit),
            Does::RaiseDigit => Tap::Game(Press::RaiseDigit),
            Does::Go => Tap::Go,
            Does::Out => Tap::Out,
            Does::Up | Does::Down | Does::Left | Does::Right => return None,
        })
    }

    /// `false` if this key cannot be chosen.
    pub fn choose_key(&mut self, at: usize, key: &str) -> bool {
        let key = key.to_lowercase();
        if !usable(&key) {
            return false;
        }
        trade(&mut self.keys, at, key);
        true
    }

    /// `false` if this button cannot be chosen: the cross walks, and the system has its own.
    pub fn choose_button(&mut self, at: usize, button: Button) -> bool {
        if !BUTTONS.iter().any(|(b, ..)| *b == button) {
            return false;
        }
        trade(&mut self.pads, at, button);
        true
    }

    /// What is chosen now, as it is written on the key or button; `space` is that key's name.
    pub fn name(&self, ask: Ask, space: &str) -> String {
        match ask {
            Ask::Key(i) => match self.keys[i].as_str() {
                "space" => space.to_owned(),
                key => {
                    let mut letters = key.chars();
                    let first = letters.next().into_iter().flat_map(char::to_uppercase);
                    first.chain(letters).collect()
                }
            },
            Ask::Pad(i) => BUTTONS
                .iter()
                .find(|(b, ..)| *b == self.pads[i])
                .map_or_else(String::new, |(_, _, name)| (*name).to_owned()),
        }
    }

    /// The name of the key for `does`; keys only.
    pub fn key_name(&self, does: Does, space: &str) -> String {
        let at = KEYS.iter().position(|(d, ..)| *d == does);
        at.map_or_else(String::new, |i| self.name(Ask::Key(i), space))
    }

    /// The four keys that walk: "WASD", or their names if one of them is longer.
    pub fn ways(&self, space: &str) -> String {
        let names: Vec<_> = (0..4).map(|i| self.name(Ask::Key(i), space)).collect();
        let short = names.iter().all(|n| n.chars().count() == 1);
        names.join(if short { "" } else { " " })
    }

    pub fn to_json(&self) -> Value {
        let keys = KEYS.iter().zip(&self.keys);
        let keys: Map<_, _> = keys
            .map(|((_, id, _), key)| ((*id).to_owned(), json!(key)))
            .collect();
        let pads = PADS.iter().zip(&self.pads);
        let pads: Map<_, _> = pads
            .filter_map(|((_, id, _), button)| {
                let (_, name, _) = BUTTONS.iter().find(|(b, ..)| b == button)?;
                Some(((*id).to_owned(), json!(name)))
            })
            .collect();
        json!({ "keys": keys, "pad": pads })
    }

    /// Nothing unless all of it makes sense: two things on one key would leave one without any.
    pub fn from_json(v: &Value) -> Option<Self> {
        let mut read = Self::default();
        for (i, (_, id, _)) in KEYS.iter().enumerate() {
            let key = v["keys"][*id].as_str()?;
            let good = usable(key) && !read.keys[..i].iter().any(|k| k == key);
            read.keys[i] = good.then(|| key.to_owned())?;
        }
        for (i, (_, id, _)) in PADS.iter().enumerate() {
            let name = v["pad"][*id].as_str()?;
            let (button, ..) = BUTTONS.iter().find(|(_, n, _)| *n == name)?;
            read.pads[i] = (!read.pads[..i].contains(button)).then_some(*button)?;
        }
        Some(read)
    }
}

/// What this does, in words.
pub fn words(does: Does) -> Msg {
    match does {
        Does::Up => Msg::DoesUp,
        Does::Down => Msg::DoesDown,
        Does::Left => Msg::DoesLeft,
        Does::Right => Msg::DoesRight,
        Does::Main => Msg::DoesMain,
        Does::Action => Msg::DoesAction,
        Does::Place => Msg::DoesPlace,
        Does::NextDigit => Msg::DoesNextDigit,
        Does::RaiseDigit => Msg::DoesRaiseDigit,
        Does::Go => Msg::DoesGo,
        Does::Out => Msg::DoesOut,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chosen_key_trades_places_with_the_one_that_had_it() {
        let mut c = Controls::default();
        assert_eq!(c.ways("Space"), "WASD");
        // A French keyboard: Z Q S D.
        assert!(c.choose_key(0, "Z") && c.choose_key(1, "q"));
        assert_eq!(c.ways("Space"), "ZQSD");
        assert_eq!((c.key("z"), c.key("w")), (Some(Does::Up), None));
        // S was "back"; that is on D now, where S went from.
        assert!(c.choose_key(3, "s"));
        assert_eq!(
            (c.key("s"), c.key("d")),
            (Some(Does::Right), Some(Does::Down))
        );
        assert!(c.choose_key(4, "enter"));
        assert_eq!(c.name(Ask::Key(4), "Space"), "Enter");
        assert_eq!(c.press("enter"), Some(Press::Main));
        assert_eq!(c.press("space"), None);
        assert!(c.choose_key(0, "space"));
        assert_eq!(c.ways("Space"), "Space Q D S");
    }

    #[test]
    fn nobody_locks_themselves_out() {
        let mut c = Controls::default();
        for key in ["tab", "escape", "up", "left", "7", "", "\u{1b}"] {
            assert!(!c.choose_key(0, key), "{key:?}");
        }
        for button in [Button::DPadUp, Button::Mode, Button::Unknown] {
            assert!(!c.choose_button(0, button), "{button:?}");
        }
        assert_eq!(c, Controls::default());
        c.choose_key(0, "i");
        let both = c.held(&["up".into(), "right".into()]);
        assert_eq!((both.dir.x, both.dir.z), (1.0, -1.0), "the arrows stay");
        assert_eq!(c.press("7"), Some(Press::Digit(7)));
    }

    #[test]
    fn buttons_trade_places_too() {
        let mut c = Controls::default();
        assert!(c.choose_button(0, Button::East) && c.choose_button(1, Button::Start));
        assert_eq!(c.tap(Button::East), Some(Tap::Game(Press::Main)));
        assert_eq!(c.tap(Button::South), None);
        assert_eq!(c.tap(Button::Start), Some(Tap::Game(Press::Action)));
        assert_eq!(c.tap(Button::West), Some(Tap::Go), "traded");
        assert_eq!(c.name(Ask::Pad(0), ""), "B / ○");
    }

    #[test]
    fn the_choice_is_kept_and_nonsense_is_not_read() {
        let mut c = Controls::default();
        c.choose_key(2, "ü");
        c.choose_button(6, Button::RightThumb);
        assert_eq!(Controls::from_json(&c.to_json()), Some(c.clone()));
        let with = |part: &str, id: &str, value: &str| {
            let mut v = c.to_json();
            v[part][id] = json!(value);
            Controls::from_json(&v)
        };
        assert!(with("keys", "up", "i").is_some());
        for (part, id, value) in [
            ("keys", "up", "a"),
            ("keys", "up", "tab"),
            ("keys", "main", "a very long name of a key"),
            ("pad", "main", "west"),
            ("pad", "main", "nose"),
        ] {
            assert_eq!(with(part, id, value), None, "{part} {id} {value}");
        }
        assert_eq!(Controls::from_json(&json!({ "keys": {} })), None);
    }
}
