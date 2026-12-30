//! Escape Room 3D — port of `games/escape.ts` (rules, private clues, view, scene).
//!
//! Room 1: three notes each reveal one keypad digit, and a painting shows a lever
//! pattern; a clue is shown only to the player who examined it. Room 2: four
//! levers must match the painting while both pressure plates are held; then the
//! exit unlocks. Wrong codes lock the keypad for everyone for a few seconds, and
//! every interaction is range-checked against the player's server position.

use crate::kit::{
    Box2, Rng, Vec2, js_atan2, js_round, js_to_fixed, resolve_circle_box, round4, steer,
};
use crate::protocol::{Intent, Target};
use crate::scene::{Prim, Rgb, Scene, avatar, color_for, cube, cylinder};
use std::collections::BTreeSet;

const R: f64 = 0.4;
const RUN: f64 = 5.0;
pub const REACH: f64 = 1.8;
pub const TIME_LIMIT: f64 = 600.0;
const WRONG_CODE_COOLDOWN: f64 = 3.0;

/// Where each interactable stands (`INTERACTABLES` in TypeScript).
pub fn position(t: Target) -> Vec2 {
    match t {
        Target::Note1 => Vec2::new(2.0, 2.0),
        Target::Note2 => Vec2::new(12.0, 2.0),
        Target::Note3 => Vec2::new(2.0, 10.0),
        Target::Painting => Vec2::new(7.0, 0.6),
        Target::Keypad => Vec2::new(13.2, 4.2),
        Target::Lever1 => Vec2::new(20.0, 1.0),
        Target::Lever2 => Vec2::new(23.0, 1.0),
        Target::Lever3 => Vec2::new(26.0, 1.0),
        Target::Lever4 => Vec2::new(29.0, 1.0),
    }
}

const LEVERS: [Target; 4] = [
    Target::Lever1,
    Target::Lever2,
    Target::Lever3,
    Target::Lever4,
];
pub const PLATES: [Vec2; 2] = [Vec2 { x: 19.0, z: 10.0 }, Vec2 { x: 28.0, z: 10.0 }];

const fn wall(x: f64, z: f64, w: f64, d: f64) -> Box2 {
    Box2 { x, z, w, d }
}
const OUTER: [Box2; 7] = [
    wall(-1.0, -1.0, 32.0, 1.0),
    wall(-1.0, 12.0, 32.0, 1.0),
    wall(-1.0, -1.0, 1.0, 14.0),
    wall(14.0, -1.0, 2.0, 6.0),
    wall(14.0, 7.0, 2.0, 6.0),
    wall(30.0, -1.0, 1.0, 6.0),
    wall(30.0, 7.0, 1.0, 6.0),
];
const INNER_DOOR: Box2 = wall(14.0, 5.0, 2.0, 2.0);
const EXIT_DOOR: Box2 = wall(30.0, 5.0, 1.0, 2.0);

#[derive(Debug, Clone, PartialEq)]
pub struct Player {
    pub id: String,
    pub pos: Vec2,
    pub vel: Vec2,
    pub dir: Vec2,
    pub facing: f64,
    /// What this player has examined; never shown to anyone else.
    pub clues: BTreeSet<Target>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Escape {
    pub players: Vec<Player>,
    /// Three ASCII digits; never sent to a client.
    pub code: [u8; 3],
    pub pattern: [bool; 4],
    pub levers: [bool; 4],
    pub inner_open: bool,
    pub exit_open: bool,
    pub cooldown: f64,
    pub time: f64,
    pub escaped: bool,
    pub done: bool,
    pub event: String,
    pub attempts: u32,
}

/// Same shape as `GameResult` in `match.ts`; scores keep the players' order.
pub use crate::protocol::Outcome;

#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(
    feature = "wire",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct ViewPlayer {
    pub id: String,
    pub x: f64,
    pub z: f64,
    pub f: f64,
}

#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(
    feature = "wire",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct View {
    pub viewer: String,
    pub time: f64,
    pub inner_open: bool,
    pub exit_open: bool,
    pub levers: [bool; 4],
    pub cooldown: f64,
    pub event: String,
    /// The viewer's own clues, as text, in name order.
    pub clues: Vec<String>,
    pub plates: [bool; 2],
    pub players: Vec<ViewPlayer>,
}

/// The nearest interactable within reach of `(x, z)`; on a tie the later one in
/// `INTERACTABLES` order wins, as in TypeScript.
pub fn nearest_interactable(x: f64, z: f64) -> Option<Target> {
    let mut best = None;
    let mut best_d = REACH;
    for t in Target::ALL {
        let p = position(t);
        let d = crate::kit::js_hypot(p.x - x, p.z - z);
        if d <= best_d {
            best = Some(t);
            best_d = d;
        }
    }
    best
}

const ROMAN: [&str; 3] = ["I", "II", "III"];

impl Escape {
    pub fn new(players: &[&str], rng: &mut Rng) -> Self {
        let mut code = [0u8; 3];
        for c in &mut code {
            *c = b"0123456789"[rng.int(10)];
        }
        let mut pattern = [false; 4];
        for p in &mut pattern {
            *p = rng.next_f64() < 0.5;
        }
        if pattern.iter().all(|b| !b) {
            pattern = [true, false, true, false];
        }
        let players = players
            .iter()
            .zip(0u32..)
            .map(|(id, i)| Player {
                id: (*id).to_owned(),
                pos: Vec2::new(4.0 + f64::from(i % 3) * 2.0, 5.0 + f64::from(i / 3) * 2.0),
                vel: Vec2::ZERO,
                dir: Vec2::ZERO,
                facing: 0.0,
                clues: BTreeSet::new(),
            })
            .collect();
        Self {
            players,
            code,
            pattern,
            levers: [false; 4],
            inner_open: false,
            exit_open: false,
            cooldown: 0.0,
            time: 0.0,
            escaped: false,
            done: false,
            event: "find the way out".to_owned(),
            attempts: 0,
        }
    }

    /// `clueText` in TypeScript.
    pub fn clue_text(&self, clue: Target) -> String {
        let note = match clue {
            Target::Note1 => 0,
            Target::Note2 => 1,
            Target::Note3 => 2,
            Target::Painting => {
                let levers: Vec<&str> = self
                    .pattern
                    .iter()
                    .map(|&up| if up { "UP" } else { "down" })
                    .collect();
                return format!("Painting: levers {}", levers.join(" · "));
            }
            _ => return String::new(),
        };
        format!(
            "Note {0}: position {0} of the keypad code is {1}",
            ROMAN[note],
            char::from(self.code[note])
        )
    }

    /// Applies a validated intent: movement any time, interactions while the round runs.
    pub fn apply(&mut self, player: &str, intent: Intent) -> Result<(), &'static str> {
        let p = self
            .players
            .iter_mut()
            .find(|p| p.id == player)
            .ok_or("not_in_round")?;
        let (target, code) = match intent {
            Intent::Stick { dir, .. } => {
                p.dir = dir;
                return Ok(());
            }
            Intent::Interact { target, code } => (target, code),
            _ => return Err("invalid_input"),
        };
        if self.done {
            return Err("round_finished");
        }
        if p.pos.dist(position(target)) > REACH {
            return Err("too_far");
        }
        match target {
            Target::Note1 | Target::Note2 | Target::Note3 | Target::Painting => {
                p.clues.insert(target);
            }
            Target::Keypad => {
                if self.inner_open {
                    return Ok(());
                }
                let code = code.ok_or("code_required")?;
                if self.cooldown > 0.0 {
                    return Err("keypad_cooldown");
                }
                self.attempts += 1;
                if code == self.code {
                    self.inner_open = true;
                    self.event = format!("{} unlocked the inner door", p.id);
                } else {
                    self.cooldown = WRONG_CODE_COOLDOWN;
                    self.event = format!("{} entered a wrong code", p.id);
                }
            }
            Target::Lever1 | Target::Lever2 | Target::Lever3 | Target::Lever4 => {
                let i = LEVERS.iter().position(|&l| l == target).unwrap_or(0);
                self.levers[i] = !self.levers[i];
                self.event = format!("{} pulled lever {}", p.id, i + 1);
            }
        }
        Ok(())
    }

    fn plate_held(&self, plate: Vec2) -> bool {
        self.players.iter().any(|p| p.pos.dist(plate) < 1.0)
    }

    pub fn tick(&mut self, dt: f64) {
        if self.done {
            return;
        }
        self.time += dt;
        self.cooldown = (self.cooldown - dt).max(0.0);
        let mut walls: Vec<Box2> = OUTER.to_vec();
        if !self.inner_open {
            walls.push(INNER_DOOR);
        }
        if !self.exit_open {
            walls.push(EXIT_DOOR);
        }
        for p in &mut self.players {
            steer(&mut p.vel, p.dir, RUN, 30.0, dt);
            if p.dir.len() > 0.1 {
                p.facing = js_atan2(p.dir.z, p.dir.x);
            }
            p.pos.x += p.vel.x * dt;
            p.pos.z += p.vel.z * dt;
            for b in &walls {
                let _ = resolve_circle_box(&mut p.pos, R, *b);
            }
        }
        let plates_held = PLATES.iter().all(|&pl| self.plate_held(pl));
        if !self.exit_open && plates_held && self.levers == self.pattern {
            self.exit_open = true;
            self.event = "the exit is open!".to_owned();
        }
        if self.exit_open && self.players.iter().any(|p| p.pos.x > 31.0) {
            self.escaped = true;
            self.done = true;
            self.event = "escaped!".to_owned();
        }
        if self.time >= TIME_LIMIT {
            self.done = true;
        }
    }

    /// A player left; the round ends when nobody is left.
    pub fn remove(&mut self, player: &str) {
        self.players.retain(|p| p.id != player);
        if self.players.is_empty() {
            self.done = true;
        }
    }

    pub fn result(&self) -> Outcome {
        let score = if self.escaped {
            js_round(TIME_LIMIT - self.time).max(1.0)
        } else {
            0.0
        };
        let scores = self.players.iter().map(|p| (p.id.clone(), score)).collect();
        if !self.done {
            return Outcome {
                finished: false,
                winners: Vec::new(),
                scores,
                reason: None,
            };
        }
        Outcome {
            finished: true,
            winners: if self.escaped {
                self.players.iter().map(|p| p.id.clone()).collect()
            } else {
                Vec::new()
            },
            scores,
            reason: Some(if self.escaped { "escaped" } else { "time_up" }),
        }
    }

    /// Clues are private to whoever examined them; the code itself is never sent.
    pub fn view(&self, viewer: &str) -> View {
        let clues = self
            .players
            .iter()
            .find(|p| p.id == viewer)
            .map(|me| me.clues.iter().map(|&c| self.clue_text(c)).collect())
            .unwrap_or_default();
        View {
            viewer: viewer.to_owned(),
            time: round4(self.time),
            inner_open: self.inner_open,
            exit_open: self.exit_open,
            levers: self.levers,
            cooldown: round4(self.cooldown),
            event: self.event.clone(),
            clues,
            plates: PLATES.map(|pl| self.plate_held(pl)),
            players: self
                .players
                .iter()
                .map(|p| ViewPlayer {
                    id: p.id.clone(),
                    x: round4(p.pos.x),
                    z: round4(p.pos.z),
                    f: round4(p.facing),
                })
                .collect(),
        }
    }
}

const ROOM_ONE: Rgb = [0.55, 0.45, 0.35];
const ROOM_TWO: Rgb = [0.4, 0.42, 0.5];
const THRESHOLD: Rgb = [0.5, 0.5, 0.5];
const WALL: Rgb = [0.8, 0.78, 0.72];
const INNER: Rgb = [0.5, 0.3, 0.15];
const EXIT: Rgb = [0.35, 0.2, 0.1];
const DAYLIGHT: Rgb = [0.95, 0.9, 0.5];
const STAND: Rgb = [0.6, 0.6, 0.65];
const PAPER: Rgb = [0.98, 0.96, 0.85];
const CANVAS: Rgb = [0.2, 0.35, 0.6];
const KEYPAD: Rgb = [0.15, 0.15, 0.15];
const LEVER_BASE: Rgb = [0.3, 0.3, 0.3];
const LEVER_UP: Rgb = [0.3, 0.85, 0.4];
const LEVER_DOWN: Rgb = [0.85, 0.3, 0.3];
const PLATE_ON: Rgb = [0.3, 0.9, 0.4];
const PLATE_OFF: Rgb = [0.7, 0.7, 0.2];

/// Same scene as `escapeScene` in TypeScript.
pub fn scene(v: &View) -> Scene {
    let mut prims: Vec<Prim> = vec![
        cube(7.0, -0.1, 6.0, 14.0, 0.2, 12.0, ROOM_ONE),
        cube(23.0, -0.1, 6.0, 14.0, 0.2, 12.0, ROOM_TWO),
        cube(15.0, -0.1, 6.0, 2.0, 0.2, 2.0, THRESHOLD),
    ];
    for b in OUTER {
        prims.push(cube(
            b.x + b.w / 2.0,
            1.5,
            b.z + b.d / 2.0,
            b.w,
            3.0,
            b.d,
            WALL,
        ));
    }
    if !v.inner_open {
        prims.push(cube(15.0, 1.25, 6.0, 0.4, 2.5, 2.0, INNER));
    }
    if v.exit_open {
        prims.push(cube(33.0, -0.05, 6.0, 4.0, 0.1, 4.0, DAYLIGHT));
    } else {
        prims.push(cube(30.5, 1.25, 6.0, 0.4, 2.5, 2.0, EXIT));
    }
    for note in [Target::Note1, Target::Note2, Target::Note3] {
        let p = position(note);
        prims.push(cylinder(p.x, 0.5, p.z, 0.6, 1.0, STAND));
        prims.push(cube(p.x, 1.05, p.z, 0.5, 0.05, 0.35, PAPER));
    }
    prims.push(cube(7.0, 1.8, 0.15, 3.0, 2.0, 0.1, CANVAS));
    prims.push(cube(13.6, 1.3, 4.2, 0.15, 0.6, 0.5, KEYPAD));
    for (lever, up) in LEVERS.into_iter().zip(v.levers) {
        let p = position(lever);
        prims.push(cube(p.x, 0.5, p.z, 0.6, 1.0, 0.4, LEVER_BASE));
        prims.push(cube(
            p.x,
            if up { 1.3 } else { 0.9 },
            p.z,
            0.12,
            0.6,
            0.12,
            if up { LEVER_UP } else { LEVER_DOWN },
        ));
    }
    for (pl, held) in PLATES.into_iter().zip(v.plates) {
        prims.push(cylinder(
            pl.x,
            0.03,
            pl.z,
            1.6,
            0.06,
            if held { PLATE_ON } else { PLATE_OFF },
        ));
    }
    let mut focus = [7.0, 0.0, 6.0];
    let mut ids: Vec<&str> = v.players.iter().map(|p| p.id.as_str()).collect();
    ids.sort_unstable();
    for p in &v.players {
        let colour = color_for(ids.iter().position(|&i| i == p.id).unwrap_or(0));
        prims.extend(avatar(p.x, 0.0, p.z, p.f, colour, false));
        if p.id == v.viewer {
            focus = [p.x, 0.0, p.z];
        }
    }
    let left = (TIME_LIMIT - v.time).max(0.0);
    let locked = if v.cooldown > 0.0 {
        format!(" · keypad locked {} s", js_to_fixed(v.cooldown, 1))
    } else {
        String::new()
    };
    Scene {
        prims,
        focus,
        zoom: 12.0,
        hud: vec![
            format!(
                "Time left {}:{:02}{locked}",
                (left / 60.0).floor(),
                (left % 60.0).floor()
            ),
            if !v.players.iter().any(|p| p.id == v.viewer) {
                "Spectating".to_owned()
            } else if v.clues.is_empty() {
                "Examine notes and the painting (action / E)".to_owned()
            } else {
                format!("Your clues: {}", v.clues.join(" | "))
            },
            v.event.clone(),
        ],
    }
}
