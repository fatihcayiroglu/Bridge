//! Mini Golf 3D — port of `games/golf.ts` (holes, ball physics, turns, view, scene).
//!
//! Three original holes, rolling-ball physics with friction, wall rebounds, slope
//! zones and cup capture. Turn-based: the server simulates every shot; clients
//! only send an aim angle and power.

use crate::kit::{Box2, Rng, Vec2, js_cos, js_sin, reflect, resolve_circle_box, round4};
use crate::protocol::Intent;
use crate::scene::{Prim, Rgb, Scene, color_for, cube, cylinder, sphere};

/// A slope zone that accelerates the ball by `(ax, az)` while it is inside.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Slope {
    pub area: Box2,
    pub ax: f64,
    pub az: f64,
}

impl Slope {
    fn contains(&self, p: Vec2) -> bool {
        let b = self.area;
        p.x >= b.x && p.x <= b.x + b.w && p.z >= b.z && p.z <= b.z + b.d
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Hole {
    pub name: &'static str,
    pub w: f64,
    pub d: f64,
    pub par: u32,
    pub tee: Vec2,
    pub cup: Vec2,
    pub walls: &'static [Box2],
    pub slopes: &'static [Slope],
}

const fn bx(x: f64, z: f64, w: f64, d: f64) -> Box2 {
    Box2 { x, z, w, d }
}

/// The course, identical to `HOLES` in TypeScript.
pub const HOLES: [Hole; 3] = [
    Hole {
        name: "Lantern Lane",
        w: 24.0,
        d: 10.0,
        par: 2,
        tee: Vec2 { x: 2.0, z: 5.0 },
        cup: Vec2 { x: 21.5, z: 5.0 },
        walls: &[bx(9.0, 0.0, 1.0, 6.0), bx(15.0, 4.0, 1.0, 6.0)],
        slopes: &[],
    },
    Hole {
        name: "Switchback",
        w: 20.0,
        d: 20.0,
        par: 3,
        tee: Vec2 { x: 2.0, z: 2.0 },
        cup: Vec2 { x: 2.5, z: 17.5 },
        walls: &[bx(0.0, 9.0, 15.0, 1.2), bx(8.0, 4.0, 1.0, 5.0)],
        slopes: &[Slope {
            area: bx(15.0, 6.0, 5.0, 8.0),
            ax: 0.0,
            az: 2.2,
        }],
    },
    Hole {
        name: "Windmill Ridge",
        w: 26.0,
        d: 12.0,
        par: 3,
        tee: Vec2 { x: 2.0, z: 6.0 },
        cup: Vec2 { x: 24.0, z: 6.0 },
        walls: &[
            bx(8.0, 0.0, 1.0, 4.5),
            bx(8.0, 7.5, 1.0, 4.5),
            bx(16.0, 3.0, 2.0, 6.0),
        ],
        slopes: &[Slope {
            area: bx(18.0, 0.0, 4.0, 12.0),
            ax: 1.4,
            az: 0.0,
        }],
    },
];

const BALL_R: f64 = 0.22;
const CUP_R: f64 = 0.42;
/// Linear deceleration, units/s².
const FRICTION: f64 = 3.2;
const MAX_SPEED: f64 = 16.0;
/// Faster than this and the ball lips out.
const CAPTURE_SPEED: f64 = 5.5;
const STROKE_LIMIT: u32 = 8;
const SUBSTEPS: u32 = 6;

#[derive(Debug, Clone, PartialEq)]
pub struct Ball {
    pub id: String,
    pub pos: Vec2,
    pub vel: Vec2,
    pub holed: bool,
    /// Strokes per hole played so far.
    pub strokes: Vec<u32>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Golf {
    pub hole: usize,
    /// Shuffled turn order.
    pub order: Vec<String>,
    pub turn: usize,
    /// One ball per player, in the order the players joined.
    pub balls: Vec<Ball>,
    pub moving: Option<String>,
    pub done: bool,
    pub event: String,
}

/// Same shape as `GameResult` in `match.ts`; scores in the players' join order.
pub use crate::protocol::Outcome;

#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(
    feature = "wire",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct ViewBall {
    pub id: String,
    pub x: f64,
    pub z: f64,
    pub holed: bool,
    pub strokes: u32,
}

#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(
    feature = "wire",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct View {
    pub hole: usize,
    pub turn: Option<String>,
    pub moving: Option<String>,
    pub event: String,
    pub order: Vec<String>,
    #[cfg_attr(feature = "wire", serde(deserialize_with = "crate::games::entries"))]
    pub totals: Vec<(String, u32)>,
    pub viewer: String,
    /// In turn order.
    pub balls: Vec<ViewBall>,
}

/// Advances one ball by `dt`; true while it is still rolling. `simulateBall` in TypeScript.
pub fn simulate_ball(b: &mut Ball, hole: &Hole, dt: f64) -> bool {
    let h = dt / f64::from(SUBSTEPS);
    let bounds = [
        bx(-5.0, -5.0, 5.0, hole.d + 10.0),
        bx(hole.w, -5.0, 5.0, hole.d + 10.0),
        bx(0.0, -5.0, hole.w, 5.0),
        bx(0.0, hole.d, hole.w, 5.0),
    ];
    for _ in 0..SUBSTEPS {
        for sl in hole.slopes {
            if sl.contains(b.pos) {
                b.vel.x += sl.ax * h;
                b.vel.z += sl.az * h;
            }
        }
        let speed = b.vel.len();
        if speed > 0.0 {
            let k = (speed - FRICTION * h).max(0.0) / speed;
            b.vel.x *= k;
            b.vel.z *= k;
        }
        b.pos.x += b.vel.x * h;
        b.pos.z += b.vel.z * h;
        for w in bounds.iter().chain(hole.walls) {
            if let Some(n) = resolve_circle_box(&mut b.pos, BALL_R, *w) {
                reflect(&mut b.vel, n, 0.72);
            }
        }
        if b.pos.dist(hole.cup) < CUP_R && b.vel.len() < CAPTURE_SPEED {
            b.pos = hole.cup;
            b.vel = Vec2::ZERO;
            b.holed = true;
            return false;
        }
    }
    let on_slope = hole.slopes.iter().any(|sl| sl.contains(b.pos));
    let resting = b.vel.len() < 0.05 && !on_slope;
    if resting || b.vel.len() < 0.01 {
        b.vel = Vec2::ZERO;
        return false;
    }
    true
}

impl Golf {
    pub fn new(players: &[&str], rng: &mut Rng) -> Self {
        let mut order: Vec<String> = players.iter().map(|s| (*s).to_owned()).collect();
        rng.shuffle(&mut order);
        let tee = HOLES[0].tee;
        let balls = players
            .iter()
            .map(|id| Ball {
                id: (*id).to_owned(),
                pos: tee,
                vel: Vec2::ZERO,
                holed: false,
                strokes: vec![0],
            })
            .collect();
        Self {
            hole: 0,
            order,
            turn: 0,
            balls,
            moving: None,
            done: false,
            event: format!("hole 1: {}", HOLES[0].name),
        }
    }

    /// Whose turn it is.
    pub fn current(&self) -> Option<&str> {
        self.order.get(self.turn).map(String::as_str)
    }

    fn ball(&self, id: &str) -> Option<&Ball> {
        self.balls.iter().find(|b| b.id == id)
    }

    fn ball_mut(&mut self, id: &str) -> Option<&mut Ball> {
        self.balls.iter_mut().find(|b| b.id == id)
    }

    fn holed(&self, id: &str) -> bool {
        self.ball(id).is_some_and(|b| b.holed)
    }

    /// Next player who has not holed out, or the next hole once everyone has.
    fn next_turn(&mut self) {
        if self.order.iter().all(|id| self.holed(id)) {
            if self.hole + 1 >= HOLES.len() {
                self.done = true;
                return;
            }
            self.hole += 1;
            let tee = HOLES[self.hole].tee;
            for b in &mut self.balls {
                b.pos = tee;
                b.vel = Vec2::ZERO;
                b.holed = false;
                b.strokes.push(0);
            }
            self.turn = 0;
            self.event = format!("hole {}: {}", self.hole + 1, HOLES[self.hole].name);
            return;
        }
        let n = self.order.len();
        for i in 1..=n {
            let idx = (self.turn + i) % n;
            if !self.holed(&self.order[idx]) {
                self.turn = idx;
                return;
            }
        }
    }

    /// Takes a shot for the player whose turn it is.
    pub fn apply(&mut self, player: &str, intent: Intent) -> Result<(), &'static str> {
        let Intent::Shot { angle, power } = intent else {
            return Err("invalid_input");
        };
        if self.done {
            return Err("round_finished");
        }
        if self.moving.is_some() {
            return Err("ball_in_motion");
        }
        if self.current() != Some(player) {
            return Err("wrong_turn");
        }
        let hole = self.hole;
        let b = self.ball_mut(player).ok_or("not_in_round")?;
        let speed = power * MAX_SPEED;
        b.vel = Vec2::new(js_cos(angle) * speed, js_sin(angle) * speed);
        b.strokes[hole] += 1;
        self.moving = Some(player.to_owned());
        self.event = format!("{player} shot");
        Ok(())
    }

    pub fn tick(&mut self, dt: f64) {
        let Some(moving) = self.moving.clone() else {
            return;
        };
        let hole = self.hole;
        let Some(b) = self.ball_mut(&moving) else {
            self.moving = None;
            self.next_turn();
            return;
        };
        if simulate_ball(b, &HOLES[hole], dt) {
            return;
        }
        let event = if b.holed {
            Some(format!("{} holed out in {}", b.id, b.strokes[hole]))
        } else if b.strokes[hole] >= STROKE_LIMIT {
            b.holed = true;
            b.strokes[hole] = STROKE_LIMIT + 1;
            Some(format!("{} reached the stroke limit", b.id))
        } else {
            None
        };
        self.moving = None;
        if let Some(e) = event {
            self.event = e;
        }
        self.next_turn();
    }

    /// A player left. Removing someone not in the round changes nothing (TypeScript's
    /// `splice(indexOf(...))` would drop the last player instead; the server never calls it so).
    pub fn remove(&mut self, player: &str) {
        let Some(idx) = self.order.iter().position(|id| id == player) else {
            return;
        };
        let was_turn = self.current() == Some(player);
        self.balls.retain(|b| b.id != player);
        self.order.remove(idx);
        if self.moving.as_deref() == Some(player) {
            self.moving = None;
        }
        if idx < self.turn {
            self.turn -= 1;
        }
        if self.turn >= self.order.len() {
            self.turn = 0;
        }
        if self.order.is_empty() {
            self.done = true;
            return;
        }
        if was_turn && self.holed(&self.order[self.turn]) {
            self.next_turn();
        }
    }

    /// Total strokes per player, in join order.
    pub fn totals(&self) -> Vec<(String, u32)> {
        self.balls
            .iter()
            .map(|b| (b.id.clone(), b.strokes.iter().sum()))
            .collect()
    }

    pub fn result(&self) -> Outcome {
        let totals = self.totals();
        let scores = totals
            .iter()
            .map(|(id, n)| (id.clone(), f64::from(*n)))
            .collect();
        if !self.done {
            return Outcome {
                finished: false,
                winners: Vec::new(),
                scores,
                reason: None,
            };
        }
        let best = totals.iter().map(|(_, n)| *n).min();
        Outcome {
            finished: true,
            winners: totals
                .iter()
                .filter(|(_, n)| Some(*n) == best)
                .map(|(id, _)| id.clone())
                .collect(),
            scores,
            reason: Some("lowest_strokes"),
        }
    }

    pub fn view(&self, viewer: &str) -> View {
        View {
            hole: self.hole,
            turn: self.current().map(str::to_owned),
            moving: self.moving.clone(),
            event: self.event.clone(),
            order: self.order.clone(),
            totals: self.totals(),
            viewer: viewer.to_owned(),
            balls: self
                .order
                .iter()
                .filter_map(|id| self.ball(id))
                .map(|b| ViewBall {
                    id: b.id.clone(),
                    x: round4(b.pos.x),
                    z: round4(b.pos.z),
                    holed: b.holed,
                    strokes: b.strokes.get(self.hole).copied().unwrap_or(0),
                })
                .collect(),
        }
    }
}

const GREEN: Rgb = [0.22, 0.62, 0.3];
const SLOPE: Rgb = [0.3, 0.7, 0.36];
const RAIL: Rgb = [0.55, 0.36, 0.2];
const WALL: Rgb = [0.75, 0.72, 0.68];
const CUP: Rgb = [0.05, 0.05, 0.05];
const POLE: Rgb = [0.9, 0.9, 0.9];
const FLAG: Rgb = [0.95, 0.2, 0.2];

/// Same scene as `golfScene` in TypeScript.
pub fn scene(v: &View) -> Scene {
    let hole = &HOLES[v.hole.min(HOLES.len() - 1)];
    let (w, d) = (hole.w, hole.d);
    let mut prims: Vec<Prim> = vec![cube(w / 2.0, -0.1, d / 2.0, w, 0.2, d, GREEN)];
    for sl in hole.slopes {
        let a = sl.area;
        prims.push(cube(
            a.x + a.w / 2.0,
            0.01,
            a.z + a.d / 2.0,
            a.w,
            0.04,
            a.d,
            SLOPE,
        ));
    }
    prims.extend([
        cube(w / 2.0, 0.2, -0.15, w + 0.6, 0.4, 0.3, RAIL),
        cube(w / 2.0, 0.2, d + 0.15, w + 0.6, 0.4, 0.3, RAIL),
        cube(-0.15, 0.2, d / 2.0, 0.3, 0.4, d, RAIL),
        cube(w + 0.15, 0.2, d / 2.0, 0.3, 0.4, d, RAIL),
    ]);
    for b in hole.walls {
        prims.push(cube(
            b.x + b.w / 2.0,
            0.3,
            b.z + b.d / 2.0,
            b.w,
            0.6,
            b.d,
            WALL,
        ));
    }
    let cup = hole.cup;
    prims.extend([
        cylinder(cup.x, 0.0, cup.z, CUP_R * 2.0, 0.04, CUP),
        cylinder(cup.x, 1.0, cup.z, 0.06, 2.0, POLE),
        cube(cup.x + 0.3, 1.8, cup.z, 0.6, 0.35, 0.04, FLAG),
    ]);
    let mut focus = [w / 2.0, 0.0, d / 2.0];
    let followed = v.moving.as_deref().or(v.turn.as_deref());
    for (i, b) in v.balls.iter().enumerate() {
        if b.holed {
            continue;
        }
        let colour = color_for(v.order.iter().position(|id| *id == b.id).unwrap_or(i));
        prims.push(sphere(b.x, BALL_R, b.z, BALL_R * 2.0, colour));
        if Some(b.id.as_str()) == followed {
            focus = [b.x, 0.0, b.z];
        }
    }
    let my_shot = v.turn.as_deref() == Some(v.viewer.as_str()) && v.moving.is_none();
    Scene {
        prims,
        focus,
        zoom: w.max(d) * 0.75,
        hud: vec![
            format!(
                "Hole {}/{} — {} (par {})",
                v.hole + 1,
                HOLES.len(),
                hole.name,
                hole.par
            ),
            if my_shot {
                "Your shot: aim and release".to_owned()
            } else {
                format!("Turn: {}", v.turn.as_deref().unwrap_or("—"))
            },
            v.event.clone(),
        ],
    }
}
