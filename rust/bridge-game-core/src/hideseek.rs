//! Hide & Seek 3D — port of `games/hideseek.ts` (rules, anti-wallhack view, scene).
//!
//! One random seeker waits frozen while the hiders scatter, then tags hiders by
//! reaching them with line of sight; tagged hiders join the seekers. The view a
//! player receives holds only the players they can actually see (teammates, or
//! line of sight within view range), so hidden positions never leave the server.

use crate::kit::{
    Box2, Rng, Vec2, js_atan2, js_cos, js_round, js_sin, line_of_sight, resolve_circle_box, round4,
    steer,
};
use crate::protocol::Intent;
use crate::scene::{Prim, Rgb, Scene, avatar, cube};

pub const ARENA_W: f64 = 40.0;
pub const ARENA_D: f64 = 40.0;

const fn wall(x: f64, z: f64, w: f64, d: f64) -> Box2 {
    Box2 { x, z, w, d }
}

/// The maze, identical to `WALLS` in TypeScript.
pub const WALLS: [Box2; 15] = [
    wall(6.0, 6.0, 10.0, 1.0),
    wall(24.0, 6.0, 10.0, 1.0),
    wall(6.0, 6.0, 1.0, 10.0),
    wall(33.0, 6.0, 1.0, 10.0),
    wall(12.0, 14.0, 1.0, 12.0),
    wall(27.0, 14.0, 1.0, 12.0),
    wall(16.0, 19.0, 8.0, 1.0),
    wall(6.0, 24.0, 1.0, 10.0),
    wall(33.0, 24.0, 1.0, 10.0),
    wall(6.0, 33.0, 10.0, 1.0),
    wall(24.0, 33.0, 10.0, 1.0),
    wall(18.0, 2.0, 4.0, 3.0),
    wall(18.0, 35.0, 4.0, 3.0),
    wall(1.0, 18.0, 3.0, 4.0),
    wall(36.0, 18.0, 3.0, 4.0),
];

const R: f64 = 0.45;
const HIDER_SPEED: f64 = 6.0;
const SEEKER_SPEED: f64 = 6.6;
pub const HIDE_SECONDS: f64 = 15.0;
pub const SEEK_SECONDS: f64 = 120.0;
const TAG_RANGE: f64 = 1.6;
const VIEW_RANGE: f64 = 14.0;

#[derive(Debug, Clone, PartialEq)]
pub struct Player {
    pub id: String,
    pub seeker: bool,
    pub pos: Vec2,
    pub vel: Vec2,
    pub dir: Vec2,
    pub action: bool,
    pub facing: f64,
    /// Seconds into the seek phase at which this player was found.
    pub tagged_at: Option<f64>,
    pub tags: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct HideSeek {
    pub players: Vec<Player>,
    pub time: f64,
    pub first_seeker: String,
    pub done: bool,
    pub event: String,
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
    pub seeker: bool,
    pub x: f64,
    pub z: f64,
    pub f: f64,
}

/// What one viewer is sent: only the players they can see.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(
    feature = "wire",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct View {
    pub viewer: String,
    pub time: f64,
    pub event: String,
    pub hiders_left: usize,
    pub players: Vec<ViewPlayer>,
}

/// Teammates always see each other; the other side only within view range and line of sight.
pub fn visible_to(viewer: &Player, other: &Player) -> bool {
    if viewer.id == other.id || viewer.seeker == other.seeker {
        return true;
    }
    viewer.pos.dist(other.pos) <= VIEW_RANGE && line_of_sight(viewer.pos, other.pos, &WALLS)
}

fn move_player(p: &mut Player, speed: f64, dt: f64) {
    steer(&mut p.vel, p.dir, speed, 40.0, dt);
    if p.dir.len() > 0.1 {
        p.facing = js_atan2(p.dir.z, p.dir.x);
    }
    p.pos.x += p.vel.x * dt;
    p.pos.z += p.vel.z * dt;
    for w in WALLS {
        let _ = resolve_circle_box(&mut p.pos, R, w);
    }
    p.pos.x = (ARENA_W - R).min(R.max(p.pos.x));
    p.pos.z = (ARENA_D - R).min(R.max(p.pos.z));
}

impl HideSeek {
    pub fn new(players: &[&str], rng: &mut Rng) -> Self {
        let mut order: Vec<String> = players.iter().map(|s| (*s).to_owned()).collect();
        rng.shuffle(&mut order);
        let mut ps: Vec<Player> = order
            .iter()
            .zip((0u32..).map(f64::from))
            .map(|(id, i)| Player {
                id: id.clone(),
                seeker: i == 0.0,
                pos: Vec2::new(20.0 + js_cos(i) * 2.0, 23.0 + js_sin(i) * 2.0),
                vel: Vec2::ZERO,
                dir: Vec2::ZERO,
                action: false,
                facing: 0.0,
                tagged_at: None,
                tags: 0,
            })
            .collect();
        if let Some(first) = ps.first_mut() {
            first.pos = Vec2::new(20.0, 10.0);
        }
        let first_seeker = order.first().cloned().unwrap_or_default();
        Self {
            event: format!("{first_seeker} is seeking — hide!"),
            first_seeker,
            players: ps,
            time: 0.0,
            done: false,
        }
    }

    /// Applies a validated intent for an authenticated player.
    pub fn apply(&mut self, player: &str, intent: Intent) -> Result<(), &'static str> {
        let Intent::Stick { dir, action, .. } = intent else {
            return Err("invalid_input");
        };
        let p = self
            .players
            .iter_mut()
            .find(|p| p.id == player)
            .ok_or("not_in_round")?;
        p.dir = dir;
        p.action = action;
        Ok(())
    }

    pub fn tick(&mut self, dt: f64) {
        if self.done {
            return;
        }
        self.time += dt;
        let seeking = self.time >= HIDE_SECONDS;
        for p in &mut self.players {
            if p.seeker && !seeking {
                p.vel = Vec2::ZERO;
                continue;
            }
            let speed = if p.seeker { SEEKER_SPEED } else { HIDER_SPEED };
            move_player(p, speed, dt);
        }
        if !seeking {
            return;
        }
        // Seekers at the start of the tick; a hider found now starts seeking next tick.
        let seekers: Vec<usize> = (0..self.players.len())
            .filter(|&i| self.players[i].seeker)
            .collect();
        for s in seekers {
            if !self.players[s].action {
                continue;
            }
            let from = self.players[s].pos;
            for h in 0..self.players.len() {
                let hider = &self.players[h];
                if hider.seeker
                    || from.dist(hider.pos) > TAG_RANGE
                    || !line_of_sight(from, hider.pos, &WALLS)
                {
                    continue;
                }
                self.players[h].seeker = true;
                self.players[h].tagged_at = Some(round4(self.time - HIDE_SECONDS));
                self.players[s].tags += 1;
                self.event = format!("{} found {}", self.players[s].id, self.players[h].id);
            }
        }
        if self.players.iter().all(|p| p.seeker) || self.time >= HIDE_SECONDS + SEEK_SECONDS {
            self.done = true;
        }
    }

    /// A player left: the round ends once one side is empty.
    pub fn remove(&mut self, player: &str) {
        self.players.retain(|p| p.id != player);
        if !self.players.iter().any(|p| p.seeker) || self.players.iter().all(|p| p.seeker) {
            self.done = true;
        }
    }

    pub fn result(&self) -> Outcome {
        let scores = self
            .players
            .iter()
            .map(|p| {
                let survived = p
                    .tagged_at
                    .unwrap_or(if p.seeker && p.id == self.first_seeker {
                        0.0
                    } else {
                        (self.time - HIDE_SECONDS).max(0.0)
                    });
                (p.id.clone(), f64::from(p.tags) * 10.0 + js_round(survived))
            })
            .collect();
        if !self.done {
            return Outcome {
                finished: false,
                winners: Vec::new(),
                scores,
                reason: None,
            };
        }
        let hiders: Vec<String> = self
            .players
            .iter()
            .filter(|p| !p.seeker)
            .map(|p| p.id.clone())
            .collect();
        if hiders.is_empty() {
            Outcome {
                finished: true,
                winners: self
                    .players
                    .iter()
                    .filter(|p| p.id == self.first_seeker || p.tags > 0)
                    .map(|p| p.id.clone())
                    .collect(),
                scores,
                reason: Some("all_found"),
            }
        } else {
            Outcome {
                finished: true,
                winners: hiders,
                scores,
                reason: Some("hiders_survived"),
            }
        }
    }

    /// The per-viewer view; a spectator (not in the round) sees nobody.
    pub fn view(&self, viewer: &str) -> View {
        let players = self
            .players
            .iter()
            .find(|p| p.id == viewer)
            .map(|me| {
                self.players
                    .iter()
                    .filter(|o| visible_to(me, o))
                    .map(|p| ViewPlayer {
                        id: p.id.clone(),
                        seeker: p.seeker,
                        x: round4(p.pos.x),
                        z: round4(p.pos.z),
                        f: round4(p.facing),
                    })
                    .collect()
            })
            .unwrap_or_default();
        View {
            viewer: viewer.to_owned(),
            time: round4(self.time),
            event: self.event.clone(),
            hiders_left: self.players.iter().filter(|p| !p.seeker).count(),
            players,
        }
    }
}

const GRASS: Rgb = [0.42, 0.62, 0.35];
const HEDGE: Rgb = [0.25, 0.45, 0.25];
const FENCE: Rgb = [0.5, 0.4, 0.3];
const SEEKER: Rgb = [0.9, 0.25, 0.25];
const HIDER: Rgb = [0.3, 0.6, 0.95];

/// Same scene as `hideSeekScene` in TypeScript, drawn from a view (never the full state).
pub fn scene(v: &View) -> Scene {
    let (w, d) = (ARENA_W, ARENA_D);
    let mut prims: Vec<Prim> = vec![cube(w / 2.0, -0.1, d / 2.0, w, 0.2, d, GRASS)];
    for b in WALLS {
        prims.push(cube(
            b.x + b.w / 2.0,
            1.25,
            b.z + b.d / 2.0,
            b.w,
            2.5,
            b.d,
            HEDGE,
        ));
    }
    prims.extend([
        cube(w / 2.0, 0.75, -0.25, w, 1.5, 0.5, FENCE),
        cube(w / 2.0, 0.75, d + 0.25, w, 1.5, 0.5, FENCE),
        cube(-0.25, 0.75, d / 2.0, 0.5, 1.5, d, FENCE),
        cube(w + 0.25, 0.75, d / 2.0, 0.5, 1.5, d, FENCE),
    ]);
    let mut focus = [w / 2.0, 0.0, d / 2.0];
    for p in &v.players {
        let colour = if p.seeker { SEEKER } else { HIDER };
        prims.extend(avatar(p.x, 0.0, p.z, p.f, colour, false));
        if p.id == v.viewer {
            focus = [p.x, 0.0, p.z];
        }
    }
    let me = v.players.iter().find(|p| p.id == v.viewer);
    let hiding = v.time < HIDE_SECONDS;
    let left = if hiding {
        HIDE_SECONDS - v.time
    } else {
        HIDE_SECONDS + SEEK_SECONDS - v.time
    };
    let role = match me {
        Some(p) if p.seeker => "You are SEEKING: press action next to a hider you can see",
        Some(_) => "You are HIDING: stay out of sight",
        None => "Spectating",
    };
    Scene {
        prims,
        focus,
        zoom: 13.0,
        hud: vec![
            format!(
                "{} phase · {:.0} s",
                if hiding { "Hide" } else { "Seek" },
                js_round(left.max(0.0))
            ),
            role.to_owned(),
            format!("{} hiders left · {}", v.hiders_left, v.event),
        ],
    }
}
