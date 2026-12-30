//! Last One Standing — port of `games/lastone.ts` (rules, physics, scene).

use crate::kit::{
    Rng, Vec2, collide_circles, js_atan2, js_cos, js_round, js_sin, js_to_fixed, round4, steer,
};
use crate::protocol::{Intent, Outcome};
use crate::scene::{Prim, Scene, avatar, color_for, cube};
use std::f64::consts::PI;

/// Tiles along one side: at least `GRID_MIN`, and room for `GRID_EACH` tiles per player up to
/// `GRID_MAX`. Sixteen runners used up the hundred tiles of a small match in under three seconds.
pub const GRID_MIN: usize = 10;
pub const GRID_MAX: usize = 20;
pub const GRID_EACH: usize = 25;
pub const GRID_SIZE: f64 = 2.0;
const R: f64 = 0.45;
const RUN: f64 = 6.0;
const CRACK_DELAY: f64 = 0.25;
const FALL_DELAY: f64 = 0.8;
const JUMP_TIME: f64 = 0.55;
const JUMP_COOLDOWN: f64 = 1.2;
const SHOVE_RANGE: f64 = 1.5;
const SHOVE_SPEED: f64 = 9.0;
const SHOVE_COOLDOWN: f64 = 1.0;
pub const TIME_LIMIT: f64 = 180.0;
/// Out of sight below the board. Falling on for a whole round led to heights no client draws.
const GONE_BELOW: f64 = -40.0;

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct StickState {
    pub dir: Vec2,
    pub jump: bool,
    pub action: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Player {
    pub id: String,
    pub pos: Vec2,
    pub vel: Vec2,
    pub input: StickState,
    pub facing: f64,
    pub air: f64,
    pub jump_cd: f64,
    pub shove_cd: f64,
    pub y: f64,
    pub vy: f64,
    pub out_at: Option<f64>,
    jump_held: bool,
    action_held: bool,
}

/// `0` solid, `>0` seconds since stepped on (cracking), `-1` gone.
#[derive(Debug, Clone, PartialEq)]
pub struct LastOne {
    pub tiles: Vec<f64>,
    pub players: Vec<Player>,
    pub time: f64,
    pub done: bool,
    /// The latest notable thing that happened (a shove, a fall), shown in the HUD.
    pub event: String,
}

#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(
    feature = "wire",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct ViewPlayer {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub z: f64,
    pub f: f64,
    pub out: bool,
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
    pub event: String,
    /// Below zero: gone; above: cracking.
    pub tiles: Vec<f64>,
    pub players: Vec<ViewPlayer>,
}

pub fn side_for(players: usize) -> usize {
    let wanted = players * GRID_EACH;
    let side = (GRID_MIN..GRID_MAX).find(|side| side * side >= wanted);
    side.unwrap_or(GRID_MAX)
}

/// The floor is square, so its tiles say how long a side is.
pub fn side_of(tiles: &[f64]) -> usize {
    tiles.len().isqrt()
}

pub fn tile_at(p: Vec2, side: usize) -> Option<usize> {
    #[allow(clippy::cast_precision_loss)]
    let half = (side as f64 * GRID_SIZE) / 2.0;
    let i = ((p.x + half) / GRID_SIZE).floor();
    let j = ((p.z + half) / GRID_SIZE).floor();
    #[allow(clippy::cast_precision_loss)]
    let n = side as f64;
    if i < 0.0 || j < 0.0 || i >= n || j >= n {
        return None;
    }
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    Some(j as usize * side + i as usize)
}

impl LastOne {
    pub fn new(players: &[&str], rng: &mut Rng) -> Self {
        let mut ring: Vec<String> = players.iter().map(|s| (*s).to_owned()).collect();
        rng.shuffle(&mut ring);
        let side = side_for(ring.len());
        #[allow(clippy::cast_precision_loss)]
        let radius = side as f64 * GRID_SIZE * 0.32;
        #[allow(clippy::cast_precision_loss)]
        let count = ring.len() as f64;
        let players = ring
            .into_iter()
            .enumerate()
            .map(|(i, id)| {
                #[allow(clippy::cast_precision_loss)]
                let a = (i as f64 / count) * PI * 2.0;
                Player {
                    id,
                    pos: Vec2::new(js_cos(a) * radius, js_sin(a) * radius),
                    vel: Vec2::ZERO,
                    input: StickState::default(),
                    facing: a + PI,
                    air: 0.0,
                    jump_cd: 0.0,
                    shove_cd: 0.0,
                    y: 0.0,
                    vy: 0.0,
                    out_at: None,
                    jump_held: false,
                    action_held: false,
                }
            })
            .collect();
        Self {
            tiles: vec![0.0; side * side],
            players,
            time: 0.0,
            done: false,
            event: "keep moving!".to_owned(),
        }
    }

    /// Applies a validated intent for an authenticated player.
    pub fn apply(&mut self, player: &str, intent: Intent) -> Result<(), &'static str> {
        let Intent::Stick { dir, jump, action } = intent else {
            return Err("invalid_input");
        };
        let p = self
            .players
            .iter_mut()
            .find(|p| p.id == player)
            .ok_or("not_in_round")?;
        p.input = StickState { dir, jump, action };
        Ok(())
    }

    fn alive_count(&self) -> usize {
        self.players.iter().filter(|p| p.out_at.is_none()).count()
    }

    pub fn tick(&mut self, dt: f64) {
        if self.done {
            return;
        }
        self.step(dt);
        if self.alive_count() <= 1 || self.time >= TIME_LIMIT {
            self.done = true;
        }
    }

    fn step(&mut self, dt: f64) {
        self.time += dt;
        let side = side_of(&self.tiles);
        for t in &mut self.tiles {
            if *t > 0.0 {
                *t += dt;
                if *t >= CRACK_DELAY + FALL_DELAY {
                    *t = -1.0;
                }
            }
        }
        for k in 0..self.players.len() {
            if self.players[k].out_at.is_some() {
                let p = &mut self.players[k];
                p.vy -= 20.0 * dt;
                p.y = (p.y + p.vy * dt).max(GONE_BELOW);
                continue;
            }
            let shove;
            {
                let p = &mut self.players[k];
                p.jump_cd = (p.jump_cd - dt).max(0.0);
                p.shove_cd = (p.shove_cd - dt).max(0.0);
                let accel = if p.air > 0.0 { 10.0 } else { 35.0 };
                steer(&mut p.vel, p.input.dir, RUN, accel, dt);
                if p.input.dir.len() > 0.1 {
                    p.facing = js_atan2(p.input.dir.z, p.input.dir.x);
                }
                if p.input.jump && !p.jump_held && p.air <= 0.0 && p.jump_cd == 0.0 {
                    p.air = JUMP_TIME;
                    p.jump_cd = JUMP_COOLDOWN;
                }
                p.jump_held = p.input.jump;
                shove = p.input.action && !p.action_held && p.shove_cd == 0.0;
                p.action_held = p.input.action;
                if shove {
                    p.shove_cd = SHOVE_COOLDOWN;
                }
            }
            if shove {
                let origin = self.players[k].pos;
                let shover = self.players[k].id.clone();
                for (o_idx, o) in self.players.iter_mut().enumerate() {
                    if o_idx == k || o.out_at.is_some() || o.pos.dist(origin) > SHOVE_RANGE {
                        continue;
                    }
                    let n = (o.pos - origin).norm();
                    o.vel.x += n.x * SHOVE_SPEED;
                    o.vel.z += n.z * SHOVE_SPEED;
                    self.event = format!("{shover} shoved {}", o.id);
                }
            }
            let time = self.time;
            let p = &mut self.players[k];
            p.pos.x += p.vel.x * dt;
            p.pos.z += p.vel.z * dt;
            if p.air > 0.0 {
                p.air -= dt;
                p.y = js_sin(p.air.max(0.0) / JUMP_TIME * PI) * 1.2;
                continue;
            }
            p.y = 0.0;
            match tile_at(p.pos, side) {
                Some(t) if self.tiles[t] >= 0.0 => {
                    if self.tiles[t] == 0.0 {
                        self.tiles[t] = 1e-6;
                    }
                }
                _ => {
                    p.out_at = Some(round4(time));
                    p.vy = 0.0;
                    self.event = format!("{} fell!", p.id);
                }
            }
        }
        let alive: Vec<usize> = (0..self.players.len())
            .filter(|&i| self.players[i].out_at.is_none())
            .collect();
        for a in 0..alive.len() {
            for b in (a + 1)..alive.len() {
                let (i, j) = (alive[a], alive[b]);
                let (left, right) = self.players.split_at_mut(j);
                let (pi, pj) = (&mut left[i], &mut right[0]);
                collide_circles(
                    &mut pi.pos,
                    &mut pi.vel,
                    &mut pj.pos,
                    &mut pj.vel,
                    R,
                    R,
                    0.6,
                    1.0,
                    1.0,
                );
            }
        }
    }

    /// A player left the round.
    pub fn remove(&mut self, player: &str) {
        self.players.retain(|p| p.id != player);
        if self.alive_count() <= 1 {
            self.done = true;
        }
    }

    /// Same as `lastOneGame.result`: seconds survived (rounded) per player, and
    /// [`winners`](Self::winners) once the round is over.
    pub fn result(&self) -> Outcome {
        let scores = self
            .players
            .iter()
            .map(|p| (p.id.clone(), js_round(p.out_at.unwrap_or(self.time))))
            .collect();
        let winners = self
            .winners()
            .map(|w| w.into_iter().map(str::to_owned).collect());
        Outcome {
            finished: self.done,
            winners: winners.unwrap_or_default(),
            scores,
            reason: self.done.then_some("survival"),
        }
    }

    /// Winners once finished: everyone still standing, or, if the last ones went down in the same
    /// step, those.
    pub fn winners(&self) -> Option<Vec<&str>> {
        let fell = |p: &Player| p.out_at.unwrap_or(f64::INFINITY);
        let last = self.players.iter().map(fell).fold(0.0, f64::max);
        self.done.then(|| {
            let last = self.players.iter().filter(|p| fell(p) >= last);
            last.map(|p| p.id.as_str()).collect()
        })
    }

    /// Last One Standing hides nothing: every viewer gets the whole field.
    pub fn view(&self, viewer: &str) -> View {
        View {
            viewer: viewer.to_owned(),
            time: round4(self.time),
            event: self.event.clone(),
            tiles: self
                .tiles
                .iter()
                .map(|t| match t {
                    t if *t < 0.0 => -1.0,
                    t if *t > 0.0 => 1.0,
                    _ => 0.0,
                })
                .collect(),
            players: self
                .players
                .iter()
                .map(|p| ViewPlayer {
                    id: p.id.clone(),
                    x: round4(p.pos.x),
                    y: round4(p.y),
                    z: round4(p.pos.z),
                    f: round4(p.facing),
                    out: p.out_at.is_some(),
                })
                .collect(),
        }
    }
}

/// Same scene as `lastOneScene` in TypeScript (viewer-centred camera).
pub fn scene(v: &View) -> Scene {
    let mut prims: Vec<Prim> = vec![cube(0.0, -14.0, 0.0, 80.0, 0.5, 80.0, [0.15, 0.2, 0.4])];
    let side = side_of(&v.tiles);
    #[allow(clippy::cast_precision_loss)]
    let half = (side as f64 * GRID_SIZE) / 2.0;
    for (k, t) in v.tiles.iter().enumerate() {
        if *t < 0.0 {
            continue;
        }
        #[allow(clippy::cast_precision_loss)]
        let (i, j) = ((k % side) as f64, (k / side) as f64);
        let c = if *t > 0.0 {
            [0.85, 0.45, 0.2]
        } else {
            [0.85, 0.85, 0.9]
        };
        prims.push(cube(
            -half + (i + 0.5) * GRID_SIZE,
            -0.25,
            -half + (j + 0.5) * GRID_SIZE,
            GRID_SIZE - 0.08,
            0.5,
            GRID_SIZE - 0.08,
            c,
        ));
    }
    let mut ids: Vec<&str> = v.players.iter().map(|p| p.id.as_str()).collect();
    ids.sort_unstable();
    let mut focus = [0.0, 0.0, 0.0];
    for p in &v.players {
        let idx = ids.iter().position(|id| *id == p.id).unwrap_or(0);
        prims.extend(avatar(p.x, p.y, p.z, p.f, color_for(idx), p.out));
        if p.id == v.viewer && !p.out {
            focus = [p.x * 0.5, 0.0, p.z * 0.5];
        }
    }
    let standing = v.players.iter().filter(|p| !p.out).count();
    let me = v.players.iter().find(|p| p.id == v.viewer);
    // The view rounds the clock first; `toFixed(0)` rounds ties away from zero.
    let left = (TIME_LIMIT - v.time).max(0.0);
    let hud = vec![
        format!("{standing} standing · {} s", js_to_fixed(left, 0)),
        match me {
            Some(p) if p.out => "You fell — spectating".to_owned(),
            Some(_) => "Space: jump · action: shove".to_owned(),
            None => "Spectating".to_owned(),
        },
        v.event.clone(),
    ];
    Scene {
        prims,
        focus,
        zoom: 20.0,
        hud,
    }
}
