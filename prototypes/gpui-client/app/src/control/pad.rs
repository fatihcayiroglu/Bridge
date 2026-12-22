//! The controller's keyboard and mouse, paced for the host.
//!
//! The host accepts 90 packets a second and drops the rest, and a dropped release would leave a key
//! down there. So everything is queued here, movement is merged, and room is kept for keys.

use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

use bridge_controller_pass::{GameInput, MAX_MOUSE_STEP, MouseButton, is_game_key};

/// Below the host's 90, whose second does not start when ours does.
const PER_SECOND: usize = 80;
/// Movement leaves this many for keys and buttons.
const KEPT_FOR_KEYS: usize = 25;
const MOVE_EVERY: Duration = Duration::from_millis(18);
/// Less than the 500 ms at which the host expects a held key again.
const REPEAT_EVERY: Duration = Duration::from_millis(400);
/// More than ten fingers. It also bounds the repeats.
const MAX_HELD: usize = 12;

/// What is held or waiting to be sent. No `Debug`, so it cannot end up in a log.
#[derive(Default)]
pub(crate) struct Pad {
    held: Vec<GameInput>,
    queue: VecDeque<GameInput>,
    sent: VecDeque<Instant>,
    last_move: Option<Instant>,
    last_repeat: Option<Instant>,
}

/// The same key or button, whatever its state.
fn same_control(a: &GameInput, b: &GameInput) -> bool {
    match (a, b) {
        (GameInput::Key { code: a, .. }, GameInput::Key { code: b, .. }) => a == b,
        (GameInput::MouseButton { button: a, .. }, GameInput::MouseButton { button: b, .. }) => {
            a == b
        }
        _ => false,
    }
}

fn released(input: &GameInput) -> GameInput {
    let mut input = input.clone();
    if let GameInput::Key { pressed, .. } | GameInput::MouseButton { pressed, .. } = &mut input {
        *pressed = false;
    }
    input
}

impl Pad {
    pub fn input(&mut self, input: GameInput, now: Instant) {
        match &input {
            GameInput::MouseMove { dx, dy } => {
                // Joined with movement that waits, but never moved past a key or a click.
                if let Some(GameInput::MouseMove { dx: x, dy: y }) = self.queue.back_mut() {
                    *x = x.saturating_add(*dx);
                    *y = y.saturating_add(*dy);
                } else {
                    self.queue.push_back(input);
                }
                return;
            }
            GameInput::Key { code, .. } if !is_game_key(code) => return,
            GameInput::Key { pressed, .. } | GameInput::MouseButton { pressed, .. } => {
                let at = self.held.iter().position(|h| same_control(h, &input));
                match (at, pressed) {
                    (None, true) if self.held.len() < MAX_HELD => {
                        if self.held.is_empty() {
                            self.last_repeat = Some(now);
                        }
                        self.held.push(input.clone());
                    }
                    (Some(at), false) => {
                        self.held.remove(at);
                    }
                    // The keyboard's own repeat, or a release of something not sent.
                    _ => return,
                }
            }
        }
        self.queue.push_back(input);
    }

    /// The pad lost the keyboard: everything goes up. Waiting movement and presses are dropped.
    pub fn release_all(&mut self) {
        self.queue.retain(|i| {
            matches!(
                i,
                GameInput::Key { pressed: false, .. }
                    | GameInput::MouseButton { pressed: false, .. }
            )
        });
        self.queue.extend(self.held.drain(..).map(|h| released(&h)));
    }

    /// Control paused or ended: the host already released everything.
    pub fn clear(&mut self) {
        *self = Self {
            sent: std::mem::take(&mut self.sent),
            ..Self::default()
        };
    }

    /// The next event that may go out now.
    pub fn next(&mut self, now: Instant) -> Option<GameInput> {
        while self
            .sent
            .front()
            .is_some_and(|t| now.duration_since(*t) >= Duration::from_secs(1))
        {
            self.sent.pop_front();
        }
        let free = PER_SECOND.saturating_sub(self.sent.len());
        if free == 0 {
            return None;
        }
        let repeat_due = self
            .last_repeat
            .is_none_or(|t| now.duration_since(t) >= REPEAT_EVERY);
        if repeat_due && !self.held.is_empty() && self.queue.len() < MAX_HELD {
            self.last_repeat = Some(now);
            self.queue.extend(self.held.iter().cloned());
        }
        if let Some(GameInput::MouseMove { dx, dy }) = self.queue.front_mut() {
            let early = self
                .last_move
                .is_some_and(|t| now.duration_since(t) < MOVE_EVERY);
            if early || free <= KEPT_FOR_KEYS {
                // A key behind the movement does not wait for it; a click does, to hit its aim.
                let key = self
                    .queue
                    .iter()
                    .position(|i| matches!(i, GameInput::Key { .. }))?;
                self.sent.push_back(now);
                return self.queue.remove(key);
            }
            let step = |v: &mut i64| {
                let part = (*v).clamp(-MAX_MOUSE_STEP, MAX_MOUSE_STEP);
                *v -= part;
                part
            };
            let part = GameInput::MouseMove {
                dx: step(dx),
                dy: step(dy),
            };
            if (*dx, *dy) == (0, 0) {
                self.queue.pop_front();
            }
            self.last_move = Some(now);
            self.sent.push_back(now);
            return Some(part);
        }
        let next = self.queue.pop_front()?;
        self.sent.push_back(now);
        Some(next)
    }
}

/// The physical key that types `key` on a common layout, for the keys a controller may press.
pub fn key_code(key: &str) -> Option<String> {
    let code = match key {
        "up" => "ArrowUp".into(),
        "down" => "ArrowDown".into(),
        "left" => "ArrowLeft".into(),
        "right" => "ArrowRight".into(),
        "space" | " " => "Space".into(),
        "enter" => "Enter".into(),
        "escape" => "Escape".into(),
        "backspace" => "Backspace".into(),
        // The Turkish dotless i sits where other layouts have the I key.
        "ı" | "İ" => "KeyI".into(),
        _ => match key.as_bytes() {
            [c] if c.is_ascii_alphabetic() => format!("Key{}", c.to_ascii_uppercase() as char),
            [d] if d.is_ascii_digit() => format!("Digit{}", *d as char),
            _ => return None,
        },
    };
    is_game_key(&code).then_some(code)
}

pub fn mouse_button(button: gpui::MouseButton) -> Option<MouseButton> {
    match button {
        gpui::MouseButton::Left => Some(MouseButton::Left),
        gpui::MouseButton::Right => Some(MouseButton::Right),
        gpui::MouseButton::Middle => Some(MouseButton::Middle),
        gpui::MouseButton::Navigate(_) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(code: &str, pressed: bool) -> GameInput {
        GameInput::Key {
            code: code.into(),
            pressed,
        }
    }
    fn shift(dx: i64, dy: i64) -> GameInput {
        GameInput::MouseMove { dx, dy }
    }
    fn drain(pad: &mut Pad, now: Instant) -> Vec<GameInput> {
        std::iter::from_fn(|| pad.next(now)).collect()
    }

    #[test]
    fn keys_keep_their_order_and_the_keyboards_own_repeat_is_ignored() {
        let (mut pad, t) = (Pad::default(), Instant::now());
        for input in [
            key("KeyW", true),
            key("KeyW", true),
            key("KeyA", true),
            key("KeyW", false),
            key("KeyW", false),
            key("F5", true),
            key("ControlLeft", true),
        ] {
            pad.input(input, t);
        }
        assert!(drain(&mut pad, t) == [key("KeyW", true), key("KeyA", true), key("KeyW", false)]);
    }

    #[test]
    fn a_held_key_is_repeated_well_within_what_the_host_expects() {
        let (mut pad, start) = (Pad::default(), Instant::now());
        pad.input(key("KeyW", true), start);
        let mut last = start;
        for ms in (0..3_000).step_by(10) {
            let now = start + Duration::from_millis(ms);
            for input in drain(&mut pad, now) {
                assert!(input == key("KeyW", true));
                let gap = now.duration_since(last).as_secs_f64() * 1_000.0;
                assert!(gap < bridge_game_input::HOLD_REPEAT_MS, "{gap}");
                last = now;
            }
        }
        assert!(last > start + Duration::from_millis(2_500));
        pad.input(key("KeyW", false), last);
        assert!(drain(&mut pad, last) == [key("KeyW", false)]);
        assert!(drain(&mut pad, last + Duration::from_secs(5)).is_empty());
    }

    #[test]
    fn movement_is_merged_split_into_allowed_steps_and_loses_nothing() {
        let (mut pad, start) = (Pad::default(), Instant::now());
        for _ in 0..100 {
            pad.input(shift(5, -2), start);
        }
        let (mut x, mut y) = (0, 0);
        for ms in (0..1_000).step_by(10) {
            for input in drain(&mut pad, start + Duration::from_millis(ms)) {
                let GameInput::MouseMove { dx, dy } = input else {
                    panic!("only movement")
                };
                assert!(dx.abs() <= MAX_MOUSE_STEP && dy.abs() <= MAX_MOUSE_STEP);
                (x, y) = (x + dx, y + dy);
            }
        }
        assert_eq!((x, y), (500, -200));
    }

    #[test]
    fn a_busy_mouse_never_exceeds_the_rate_or_delays_a_key() {
        let (mut pad, start) = (Pad::default(), Instant::now());
        let mut sent = Vec::new();
        for ms in 0..3_000u64 {
            let now = start + Duration::from_millis(ms);
            pad.input(shift(3, 1), now);
            if ms % 100 == 0 {
                pad.input(key("Space", ms % 200 == 0), now);
            }
            let out = drain(&mut pad, now);
            if ms % 100 == 0 {
                assert!(out.contains(&key("Space", ms % 200 == 0)), "at {ms}");
            }
            sent.extend(out.iter().map(|_| ms));
        }
        for window in 0..2_000 {
            let n = sent
                .iter()
                .filter(|t| (window..window + 1_000).contains(*t))
                .count();
            assert!(n <= PER_SECOND, "{n} in the second at {window}");
        }
    }

    #[test]
    fn leaving_the_pad_releases_what_is_held_and_drops_what_waits() {
        let (mut pad, t) = (Pad::default(), Instant::now());
        pad.input(key("KeyW", true), t);
        assert!(drain(&mut pad, t) == [key("KeyW", true)]);
        let button = |pressed| GameInput::MouseButton {
            button: MouseButton::Left,
            pressed,
        };
        pad.input(button(true), t);
        pad.input(shift(9, 9), t);
        pad.release_all();
        assert!(drain(&mut pad, t) == [key("KeyW", false), button(false)]);
        assert!(drain(&mut pad, t + Duration::from_secs(2)).is_empty());
    }

    #[test]
    fn clearing_sends_nothing_and_keeps_the_rate() {
        let (mut pad, t) = (Pad::default(), Instant::now());
        for i in 0..200 {
            pad.input(key("KeyW", i % 2 == 0), t);
        }
        assert_eq!(drain(&mut pad, t).len(), PER_SECOND);
        pad.clear();
        pad.input(key("KeyA", true), t);
        assert!(pad.next(t).is_none(), "the second is not over");
        assert!(pad.next(t + Duration::from_secs(1)) == Some(key("KeyA", true)));
    }

    #[test]
    fn typed_keys_map_to_allowed_positions_only() {
        for (key, code) in [
            ("w", "KeyW"),
            ("W", "KeyW"),
            ("7", "Digit7"),
            ("up", "ArrowUp"),
            ("space", "Space"),
            ("ı", "KeyI"),
        ] {
            assert_eq!(key_code(key).as_deref(), Some(code));
        }
        for key in ["tab", "f8", "delete", "ş", "/", "", "control"] {
            assert_eq!(key_code(key), None, "{key}");
        }
    }
}
