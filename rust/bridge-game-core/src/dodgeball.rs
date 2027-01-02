//! Dodgeball Arena — port of `games/dodgeball.ts` (rules, ball flight, view, scene).
//!
//! Two teams on a split court; nobody crosses the centre line. Players pick up
//! free balls and throw them (server-computed flight); a live ball that reaches
//! an opponent knocks them out. A player bracing to catch (action without a
//! ball) catches a live ball instead, which puts the thrower out. Last team
//! standing wins.

use crate::kit::{
    Bounds, Rng, Vec2, contain_circle, js_atan2, js_cos, js_sin, js_to_fixed, round4, steer,
};
use crate::protocol::Intent;
use crate::scene::{Prim, Rgb, Scene, avatar, cube, sphere};
use std::f64::consts::PI;

pub const HALF_W: f64 = 12.0;
pub const HALF_D: f64 = 6.0;
const R: f64 = 0.5;
const BALL_R: f64 = 0.3;
const RUN: f64 = 6.0;
const THROW_SPEED: f64 = 18.0;
const LIVE_TIME: f64 = 0.9;
const PICK_RANGE: f64 = R + BALL_R + 0.4;
const CATCH_WINDOW: f64 = 0.35;
const BALL_SUBSTEPS: u32 = 4;
pub const BALL_COUNT: u32 = 5;
pub const TIME_LIMIT: f64 = 150.0;

/// How far apart the balls lie along the centre line at the start.
const BALL_GAP: f64 = 2.2;

/// Half the length and half the width of a court (`Court` in dodgeball.ts).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Court {
    pub hw: f64,
    pub hd: f64,
}

impl Court {
    /// The court every server has.
    pub const USUAL: Court = Court {
        hw: HALF_W,
        hd: HALF_D,
    };

    fn of(built: &BuiltCourt) -> Court {
        Court {
            hw: built.measures[0] / 2.0,
            hd: built.measures[1] / 2.0,
        }
    }

    fn whole(self) -> Bounds {
        Bounds {
            min_x: -self.hw,
            min_z: -self.hd,
            max_x: self.hw,
            max_z: self.hd,
        }
    }

    /// A team's half of the court.
    fn side(self, team: usize) -> Bounds {
        let (min_x, max_x) = if team == 0 {
            (-self.hw, 0.0)
        } else {
            (0.0, self.hw)
        };
        Bounds {
            min_x,
            min_z: -self.hd,
            max_x,
            max_z: self.hd,
        }
    }
}

/// What a court built by a community may be (`COURT_LIMITS` in dodgeball.ts).
pub mod limits {
    pub const NAME: usize = 40;
    pub const LENGTH: (f64, f64) = (16.0, 40.0);
    pub const WIDTH: (f64, f64) = (12.0, 24.0);
    pub const BALLS: (u32, u32) = (1, 9);
}

/// A court a community built (D10-20-02): its name and its length, width and number of balls.
#[derive(Debug, Clone, PartialEq)]
pub struct BuiltCourt {
    name: String,
    measures: [f64; 3],
    balls: u32,
}

impl BuiltCourt {
    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn measures(&self) -> [f64; 3] {
        self.measures
    }
}

/// The whole number of balls, when it is one the limits allow.
fn balls_of(balls: f64) -> Option<u32> {
    (limits::BALLS.0..=limits::BALLS.1).find(|&k| f64::from(k) == balls)
}

/// The first measure out of bounds, as `courtProblem` in dodgeball.ts: `length`, `width` or `balls`.
pub fn court_problem(length: f64, width: f64, balls: f64) -> Option<&'static str> {
    let within = |v: f64, (lo, hi): (f64, f64)| v.is_finite() && v >= lo && v <= hi;
    if !within(length, limits::LENGTH) {
        return Some("length");
    }
    if !within(width, limits::WIDTH) {
        return Some("width");
    }
    match balls_of(balls) {
        Some(n) if (f64::from(n) - 1.0) / 2.0 * BALL_GAP <= width / 2.0 - 1.0 => None,
        _ => Some("balls"),
    }
}

/// A court as `parseDodgeCourt` reads it.
pub fn check_court(name: &str, measures: [f64; 3]) -> Result<BuiltCourt, &'static str> {
    let trimmed = name.trim();
    let named = !trimmed.is_empty()
        && name.encode_utf16().count() <= limits::NAME
        && !name.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}');
    let [length, width, balls] = measures;
    if !named || court_problem(length, width, balls).is_some() {
        return Err("invalid_court");
    }
    Ok(BuiltCourt {
        name: trimmed.to_owned(),
        measures,
        balls: balls_of(balls).ok_or("invalid_court")?,
    })
}

#[derive(Debug, Clone, PartialEq)]
pub struct Player {
    pub id: String,
    /// 0 = Blue (left half), 1 = Orange (right half).
    pub team: usize,
    pub pos: Vec2,
    pub vel: Vec2,
    pub dir: Vec2,
    pub action: bool,
    pub facing: f64,
    pub out: bool,
    /// Index into `Dodgeball::balls`.
    pub holding: Option<usize>,
    pub action_held: bool,
    pub hits: u32,
    /// Seconds left in the catch brace.
    pub catching: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Ball {
    pub pos: Vec2,
    pub vel: Vec2,
    pub holder: Option<String>,
    pub thrower: Option<String>,
    /// Seconds the throw can still knock someone out.
    pub live: f64,
    pub team: Option<usize>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Dodgeball {
    pub players: Vec<Player>,
    pub balls: Vec<Ball>,
    pub time: f64,
    pub event: String,
    pub done: bool,
    /// The measures played on: a community's, or [`Court::USUAL`].
    pub court: Court,
    /// The community's court, by name and as it was built; `None` on the court every server has.
    pub built: Option<BuiltCourt>,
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
    pub team: usize,
    pub out: bool,
    pub x: f64,
    pub z: f64,
    pub f: f64,
    pub holding: bool,
}

#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(
    feature = "wire",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct ViewBall {
    pub x: f64,
    pub z: f64,
    pub live: bool,
    pub held: bool,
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
    pub alive: [usize; 2],
    pub players: Vec<ViewPlayer>,
    pub balls: Vec<ViewBall>,
    /// Only a court of a community's own; the court every server has is known to every client.
    #[cfg_attr(feature = "wire", serde(default))]
    pub court: Option<ViewCourt>,
}

/// A community's court as a view carries it: its name, and its length, width and number of balls.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "wire", derive(serde::Deserialize))]
pub struct ViewCourt {
    pub name: String,
    pub court: Vec<f64>,
}

impl Dodgeball {
    pub fn new(players: &[&str], rng: &mut Rng) -> Self {
        Self::made(players, rng, None)
    }

    /// Dodgeball Arena on a community's court, already held to its limits by [`check_court`]
    /// (`dodgeballGame.create(roster, rng, { course })`).
    pub fn on_court(players: &[&str], rng: &mut Rng, built: BuiltCourt) -> Self {
        Self::made(players, rng, Some(built))
    }

    fn made(players: &[&str], rng: &mut Rng, built: Option<BuiltCourt>) -> Self {
        let court = built.as_ref().map_or(Court::USUAL, Court::of);
        let n = built.as_ref().map_or(BALL_COUNT, |b| b.balls);
        let mut order: Vec<String> = players.iter().map(|s| (*s).to_owned()).collect();
        rng.shuffle(&mut order);
        let mut count = [0u32; 2];
        let players = order
            .into_iter()
            .enumerate()
            .map(|(i, id)| {
                let team = i % 2;
                let k = f64::from(count[team]);
                count[team] += 1;
                let sign = if team == 0 { -1.0 } else { 1.0 };
                Player {
                    id,
                    team,
                    pos: Vec2::new(sign * (court.hw - 2.0), (k - 2.5) * 2.0),
                    vel: Vec2::ZERO,
                    dir: Vec2::ZERO,
                    action: false,
                    facing: if team == 0 { 0.0 } else { PI },
                    out: false,
                    holding: None,
                    action_held: false,
                    hits: 0,
                    catching: 0.0,
                }
            })
            .collect();
        let middle = (f64::from(n) - 1.0) / 2.0;
        let balls = (0..n)
            .map(|i| Ball {
                pos: Vec2::new(
                    if i % 2 == 0 { -0.8 } else { 0.8 },
                    (f64::from(i) - middle) * BALL_GAP,
                ),
                vel: Vec2::ZERO,
                holder: None,
                thrower: None,
                live: 0.0,
                team: None,
            })
            .collect();
        Self {
            players,
            balls,
            time: 0.0,
            event: "rush for the balls!".to_owned(),
            done: false,
            court,
            built,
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

    pub fn team_alive(&self, team: usize) -> usize {
        self.players
            .iter()
            .filter(|p| p.team == team && !p.out)
            .count()
    }

    pub fn tick(&mut self, dt: f64) {
        if self.done {
            return;
        }
        self.step(dt);
        if self.team_alive(0) == 0 || self.team_alive(1) == 0 || self.time >= TIME_LIMIT {
            self.done = true;
        }
    }

    /// The player's ball goes free where it is.
    fn drop_ball(&mut self, player: usize) {
        if let Some(i) = self.players[player].holding.take() {
            let b = &mut self.balls[i];
            b.holder = None;
            b.vel = Vec2::ZERO;
            b.live = 0.0;
        }
    }

    /// `stepDodge` in TypeScript.
    fn step(&mut self, dt: f64) {
        let court = self.court;
        self.time += dt;
        for pi in 0..self.players.len() {
            let p = &mut self.players[pi];
            if p.out {
                continue;
            }
            p.catching = (p.catching - dt).max(0.0);
            let speed = if p.holding.is_some() { RUN * 0.85 } else { RUN };
            steer(&mut p.vel, p.dir, speed, 40.0, dt);
            if p.dir.len() > 0.1 {
                p.facing = js_atan2(p.dir.z, p.dir.x);
            }
            p.pos.x += p.vel.x * dt;
            p.pos.z += p.vel.z * dt;
            contain_circle(&mut p.pos, &mut p.vel, R, court.side(p.team), 0.0);
            let pressed = p.action && !p.action_held;
            p.action_held = p.action;
            if !pressed {
                continue;
            }
            if let Some(held) = p.holding.take() {
                // Throw toward the stick direction, or straight at the other half.
                let dir = if p.dir.len() > 0.2 {
                    p.dir.norm()
                } else {
                    Vec2::new(if p.team == 0 { 1.0 } else { -1.0 }, 0.0)
                };
                let reach = R + BALL_R + 0.05;
                let b = &mut self.balls[held];
                b.holder = None;
                b.thrower = Some(p.id.clone());
                b.team = Some(p.team);
                b.live = LIVE_TIME;
                b.pos = Vec2::new(p.pos.x + dir.x * reach, p.pos.z + dir.z * reach);
                b.vel = Vec2::new(dir.x * THROW_SPEED, dir.z * THROW_SPEED);
                continue;
            }
            // Pick up a free ball in reach; otherwise brace to catch for a short window.
            let at = p.pos;
            let free = self.balls.iter().position(|b| {
                b.holder.is_none()
                    && b.live <= 0.0
                    && b.vel.len() < 4.0
                    && b.pos.dist(at) <= PICK_RANGE
            });
            let p = &mut self.players[pi];
            match free {
                Some(i) => {
                    let b = &mut self.balls[i];
                    b.holder = Some(p.id.clone());
                    b.vel = Vec2::ZERO;
                    p.holding = Some(i);
                }
                None => p.catching = CATCH_WINDOW,
            }
        }
        for bi in 0..self.balls.len() {
            if self.balls[bi].holder.is_some() {
                let holder = self.balls[bi].holder.as_deref();
                let carried = self
                    .players
                    .iter()
                    .find(|p| Some(p.id.as_str()) == holder)
                    .map(|h| {
                        Vec2::new(
                            h.pos.x + js_cos(h.facing) * 0.6,
                            h.pos.z + js_sin(h.facing) * 0.6,
                        )
                    });
                if let Some(at) = carried {
                    self.balls[bi].pos = at;
                }
                continue;
            }
            // Sub-stepped flight so a fast throw cannot tunnel through a player.
            let h = dt / f64::from(BALL_SUBSTEPS);
            for _ in 0..BALL_SUBSTEPS {
                let b = &mut self.balls[bi];
                b.pos.x += b.vel.x * h;
                b.pos.z += b.vel.z * h;
                if contain_circle(&mut b.pos, &mut b.vel, BALL_R, court.whole(), 0.5) {
                    b.live = 0.0;
                }
                if b.live <= 0.0 {
                    continue;
                }
                let (at, team) = (b.pos, b.team);
                let Some(victim) = self
                    .players
                    .iter()
                    .position(|p| !p.out && team != Some(p.team) && p.pos.dist(at) < R + BALL_R)
                else {
                    continue;
                };
                let thrower_id = self.balls[bi].thrower.clone();
                let thrower = self
                    .players
                    .iter()
                    .position(|p| Some(&p.id) == thrower_id.as_ref());
                let named = thrower_id.as_deref().unwrap_or("null").to_owned();
                if self.players[victim].catching > 0.0 && self.players[victim].holding.is_none() {
                    // Clean catch: the thrower is out and the catcher keeps the ball.
                    if let Some(t) = thrower.filter(|&t| !self.players[t].out) {
                        self.players[t].out = true;
                        self.drop_ball(t);
                    }
                    let v = &mut self.players[victim];
                    v.holding = Some(bi);
                    v.catching = 0.0;
                    self.event = format!("{} caught {named}'s throw!", v.id);
                    let b = &mut self.balls[bi];
                    b.holder = Some(v.id.clone());
                    b.live = 0.0;
                    b.team = None;
                    b.vel = Vec2::ZERO;
                    break;
                }
                self.players[victim].out = true;
                self.drop_ball(victim);
                if let Some(t) = thrower {
                    self.players[t].hits += 1;
                }
                self.event = format!("{named} hit {}", self.players[victim].id);
                let b = &mut self.balls[bi];
                b.live = 0.0;
                b.vel = Vec2::new(-b.vel.x * 0.2, -b.vel.z * 0.2);
                break;
            }
            let b = &mut self.balls[bi];
            if b.holder.is_some() {
                continue;
            }
            let sp = b.vel.len();
            if sp > 0.0 {
                let drag = if b.live > 0.0 { 1.0 } else { 9.0 };
                let k = (sp - drag * dt).max(0.0) / sp;
                b.vel.x *= k;
                b.vel.z *= k;
            }
            if b.live > 0.0 {
                b.live -= dt;
            }
        }
    }

    /// A player left: their ball goes free; the game ends once a team has nobody standing.
    pub fn remove(&mut self, player: &str) {
        if let Some(i) = self.players.iter().position(|p| p.id == player) {
            self.drop_ball(i);
            self.players.remove(i);
        }
        for b in &mut self.balls {
            if b.holder.as_deref() == Some(player) {
                b.holder = None;
            }
        }
        if self.team_alive(0) == 0 || self.team_alive(1) == 0 {
            self.done = true;
        }
    }

    pub fn result(&self) -> Outcome {
        let scores = self
            .players
            .iter()
            .map(|p| {
                let standing = if p.out { 0.0 } else { 5.0 };
                (p.id.clone(), f64::from(p.hits) * 10.0 + standing)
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
        let win = match self.team_alive(0).cmp(&self.team_alive(1)) {
            std::cmp::Ordering::Greater => Some(0),
            std::cmp::Ordering::Less => Some(1),
            std::cmp::Ordering::Equal => None,
        };
        Outcome {
            finished: true,
            winners: win.map_or_else(Vec::new, |w| {
                self.players
                    .iter()
                    .filter(|p| p.team == w)
                    .map(|p| p.id.clone())
                    .collect()
            }),
            scores,
            reason: Some(if win.is_some() { "last_team" } else { "draw" }),
        }
    }

    /// Dodgeball hides nothing: every viewer gets the whole court.
    pub fn view(&self, viewer: &str) -> View {
        View {
            viewer: viewer.to_owned(),
            time: round4(self.time),
            event: self.event.clone(),
            alive: [self.team_alive(0), self.team_alive(1)],
            players: self
                .players
                .iter()
                .map(|p| ViewPlayer {
                    id: p.id.clone(),
                    team: p.team,
                    out: p.out,
                    x: round4(p.pos.x),
                    z: round4(p.pos.z),
                    f: round4(p.facing),
                    holding: p.holding.is_some(),
                })
                .collect(),
            balls: self
                .balls
                .iter()
                .map(|b| ViewBall {
                    x: round4(b.pos.x),
                    z: round4(b.pos.z),
                    live: b.live > 0.0,
                    held: b.holder.is_some(),
                })
                .collect(),
            court: self.built.as_ref().map(|b| ViewCourt {
                name: b.name.clone(),
                court: b.measures.to_vec(),
            }),
        }
    }
}

const BLUE_FLOOR: Rgb = [0.35, 0.45, 0.75];
const ORANGE_FLOOR: Rgb = [0.75, 0.45, 0.35];
const LINE: Rgb = [0.95, 0.95, 0.95];
const WALL: Rgb = [0.3, 0.3, 0.35];
const BENCH: Rgb = [0.4, 0.4, 0.4];
const TEAM_COLOURS: [Rgb; 2] = [[0.25, 0.45, 0.95], [0.95, 0.45, 0.25]];
const LIVE_BALL: Rgb = [0.98, 0.9, 0.2];
const DEAD_BALL: Rgb = [0.85, 0.2, 0.25];

/// Same scene as `dodgeScene` in TypeScript.
pub fn scene(v: &View) -> Scene {
    // A community's court is drawn as it was built; one that is not a court is drawn as the usual one.
    let built = v.court.as_ref().and_then(|c| match c.court[..] {
        [length, width, balls] => check_court(&c.name, [length, width, balls]).ok(),
        _ => None,
    });
    let court = built.as_ref().map_or(Court::USUAL, Court::of);
    let (w, d) = (court.hw, court.hd);
    let mut prims: Vec<Prim> = vec![
        cube(-w / 2.0, -0.1, 0.0, w, 0.2, d * 2.0, BLUE_FLOOR),
        cube(w / 2.0, -0.1, 0.0, w, 0.2, d * 2.0, ORANGE_FLOOR),
        cube(0.0, 0.02, 0.0, 0.2, 0.04, d * 2.0, LINE),
    ];
    for z in [-d - 0.25, d + 0.25] {
        prims.push(cube(0.0, 0.5, z, w * 2.0 + 1.0, 1.0, 0.5, WALL));
    }
    for x in [-w - 0.25, w + 0.25] {
        prims.push(cube(x, 0.5, 0.0, 0.5, 1.0, d * 2.0 + 1.0, WALL));
    }
    let mut focus = [0.0, 0.0, 0.0];
    for p in &v.players {
        if p.out {
            let bench_x = if p.team == 0 { -w - 1.5 } else { w + 1.5 };
            prims.extend(avatar(bench_x, 0.0, p.z, p.f, BENCH, true));
        } else {
            prims.extend(avatar(p.x, 0.0, p.z, p.f, TEAM_COLOURS[p.team], false));
        }
        if p.id == v.viewer {
            focus = if p.out {
                [0.0, 0.0, 0.0]
            } else {
                [p.x * 0.6, 0.0, p.z * 0.6]
            };
        }
    }
    for b in &v.balls {
        let y = if b.held {
            1.1
        } else if b.live {
            0.9
        } else {
            BALL_R
        };
        let colour = if b.live { LIVE_BALL } else { DEAD_BALL };
        prims.push(sphere(b.x, y, b.z, BALL_R * 2.0, colour));
    }
    let role = match v.players.iter().find(|p| p.id == v.viewer) {
        Some(p) if p.out => "You are out — cheer your team",
        Some(p) if p.holding => "Holding a ball: action throws",
        Some(_) => "Action: pick up / catch",
        None => "Spectating",
    };
    Scene {
        prims,
        focus,
        zoom: 17.0,
        hud: vec![
            format!(
                "Blue {} vs Orange {} · {} s",
                v.alive[0],
                v.alive[1],
                js_to_fixed((TIME_LIMIT - v.time).max(0.0), 0)
            ),
            role.to_owned(),
            v.event.clone(),
        ],
    }
}
