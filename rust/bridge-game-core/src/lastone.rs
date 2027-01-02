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

/// What a floor built by a community may hold (`FLOOR_LIMITS` in lastone.ts): a square of ten to
/// twenty rows, at least fifty tiles, a name of at most forty UTF-16 units.
pub mod limits {
    pub const TILES: usize = 50;
    pub const NAME: usize = 40;
}

/// A floor a community built (D10-20-02): rows of `#` (a tile) and `.` (a gap from the start).
#[derive(Debug, Clone, PartialEq)]
pub struct Floor {
    name: String,
    rows: Vec<String>,
}

impl Floor {
    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn rows(&self) -> &[String] {
        &self.rows
    }
}

/// A small count as a float; every count here is a few hundred at most.
fn float(n: usize) -> f64 {
    u32::try_from(n).map_or(f64::NAN, f64::from)
}

/// The first thing that keeps rows from being a floor, as `floorProblem` in lastone.ts: `size`,
/// `few` or `apart`.
pub fn floor_problem(rows: &[String]) -> Option<&'static str> {
    let side = rows.len();
    let square = (GRID_MIN..=GRID_MAX).contains(&side)
        && rows
            .iter()
            .all(|r| r.len() == side && r.bytes().all(|b| b == b'#' || b == b'.'));
    if !square {
        return Some("size");
    }
    let solid: Vec<bool> = rows
        .iter()
        .flat_map(|r| r.bytes().map(|b| b == b'#'))
        .collect();
    let count = solid.iter().filter(|s| **s).count();
    if count < limits::TILES {
        return Some("few");
    }
    let mut seen = vec![false; solid.len()];
    let first = solid.iter().position(|s| *s)?;
    let mut todo = vec![first];
    seen[first] = true;
    let mut reached = 0;
    while let Some(k) = todo.pop() {
        reached += 1;
        let (i, j) = (k % side, k / side);
        let near = [
            (i + 1 < side).then(|| k + 1),
            (i > 0).then(|| k - 1),
            (j + 1 < side).then(|| k + side),
            (j > 0).then(|| k - side),
        ];
        for n in near.into_iter().flatten() {
            if solid[n] && !seen[n] {
                seen[n] = true;
                todo.push(n);
            }
        }
    }
    (reached != count).then_some("apart")
}

/// A floor as `parseLastOneFloor` reads it, the rows already strings.
pub fn check_floor(name: &str, rows: Vec<String>) -> Result<Floor, &'static str> {
    let trimmed = name.trim();
    let named = !trimmed.is_empty()
        && name.encode_utf16().count() <= limits::NAME
        && !name.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}');
    if !named || floor_problem(&rows).is_some() {
        return Err("invalid_floor");
    }
    Ok(Floor {
        name: trimmed.to_owned(),
        rows,
    })
}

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
    /// The name of the community's floor; `None` on the square floor every server has.
    pub floor_name: Option<String>,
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
    /// Only a floor of a community's own, by name: its shape is in `tiles`.
    #[cfg_attr(feature = "wire", serde(default))]
    pub course: Option<ViewFloor>,
}

/// A community's floor as a view names it.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "wire", derive(serde::Deserialize))]
pub struct ViewFloor {
    pub name: String,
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
        Self::made(players, rng, None)
    }

    /// Last One Standing on a community's floor, already held to its limits by [`check_floor`]
    /// (`lastOneGame.create(roster, rng, { course })`): each runner starts on the middle of the
    /// free tile nearest their place on the ring.
    pub fn on_floor(players: &[&str], rng: &mut Rng, floor: Floor) -> Self {
        Self::made(players, rng, Some(floor))
    }

    fn made(players: &[&str], rng: &mut Rng, floor: Option<Floor>) -> Self {
        let mut ring: Vec<String> = players.iter().map(|s| (*s).to_owned()).collect();
        rng.shuffle(&mut ring);
        let side = floor
            .as_ref()
            .map_or_else(|| side_for(ring.len()), |f| f.rows.len());
        let tiles: Vec<f64> = match &floor {
            Some(f) => f
                .rows
                .iter()
                .flat_map(|r| r.bytes().map(|b| if b == b'#' { 0.0 } else { -1.0 }))
                .collect(),
            None => vec![0.0; side * side],
        };
        let radius = float(side) * GRID_SIZE * 0.32;
        let half = (float(side) * GRID_SIZE) / 2.0;
        let centre = |k: usize| {
            Vec2::new(
                -half + (float(k % side) + 0.5) * GRID_SIZE,
                -half + (float(k / side) + 0.5) * GRID_SIZE,
            )
        };
        let count = float(ring.len());
        let mut taken = vec![false; tiles.len()];
        let players = ring
            .into_iter()
            .enumerate()
            .map(|(i, id)| {
                let a = (float(i) / count) * PI * 2.0;
                let mut pos = Vec2::new(js_cos(a) * radius, js_sin(a) * radius);
                if floor.is_some() {
                    let mut best: Option<(usize, f64)> = None;
                    for (k, t) in tiles.iter().enumerate() {
                        if *t < 0.0 || taken[k] {
                            continue;
                        }
                        let c = centre(k);
                        let d = (c.x - pos.x) * (c.x - pos.x) + (c.z - pos.z) * (c.z - pos.z);
                        if best.is_none_or(|(_, b)| d < b) {
                            best = Some((k, d));
                        }
                    }
                    if let Some((k, _)) = best {
                        taken[k] = true;
                        pos = centre(k);
                    }
                }
                Player {
                    id,
                    pos,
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
            tiles,
            players,
            time: 0.0,
            done: false,
            event: "keep moving!".to_owned(),
            floor_name: floor.map(|f| f.name),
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
            course: self
                .floor_name
                .as_ref()
                .map(|name| ViewFloor { name: name.clone() }),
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
