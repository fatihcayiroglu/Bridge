//! Mini Kart Racing — port of `games/kart.ts` (track, kart physics, laps, race, scene).
//!
//! An original looping circuit, arcade kart physics (throttle, steering scaled by
//! speed, grip, off-track drag, barrier rebound), kart-to-kart collisions,
//! ordered checkpoints so shortcuts never count, a start countdown, three laps
//! and a finishing order. Clients send only stick input; position and lap state
//! are computed on the server.

use crate::kit::{
    Rng, Vec2, collide_circles, js_atan2, js_cos, js_hypot, js_sign, js_sin, js_to_fixed, round4,
};
use crate::protocol::Intent;
use crate::scene::{Prim, Rgb, Scene, color_for, cube, cylinder};

pub const TRACK: [Vec2; 10] = [
    Vec2 { x: 0.0, z: 0.0 },
    Vec2 { x: 30.0, z: 0.0 },
    Vec2 { x: 44.0, z: 8.0 },
    Vec2 { x: 46.0, z: 24.0 },
    Vec2 { x: 34.0, z: 34.0 },
    Vec2 { x: 18.0, z: 28.0 },
    Vec2 { x: 8.0, z: 38.0 },
    Vec2 { x: -8.0, z: 36.0 },
    Vec2 { x: -14.0, z: 20.0 },
    Vec2 { x: -12.0, z: 6.0 },
];
pub const TRACK_HALF_WIDTH: f64 = 4.0;

/// Distance from `p` to the closed centre line and the index of the nearest segment.
pub fn track_distance(p: Vec2) -> (f64, usize) {
    let mut best = f64::INFINITY;
    let mut seg = 0;
    for i in 0..TRACK.len() {
        let a = TRACK[i];
        let b = TRACK[(i + 1) % TRACK.len()];
        let ab = Vec2::new(b.x - a.x, b.z - a.z);
        let t = (((p.x - a.x) * ab.x + (p.z - a.z) * ab.z) / (ab.x * ab.x + ab.z * ab.z))
            .clamp(0.0, 1.0);
        let d = js_hypot(p.x - (a.x + ab.x * t), p.z - (a.z + ab.z * t));
        if d < best {
            best = d;
            seg = i;
        }
    }
    (best, seg)
}

const BARRIER: f64 = TRACK_HALF_WIDTH + 2.5;
pub const LAPS: u32 = 3;
const KART_R: f64 = 0.9;
const MAX_SPEED: f64 = 16.0;
const OFFROAD_SPEED: f64 = 6.0;
const ACCEL: f64 = 14.0;
const BRAKE: f64 = 22.0;
const DRAG: f64 = 2.5;
const TURN_RATE: f64 = 2.6;
const COUNTDOWN: f64 = 3.0;
const CHECK_RADIUS: f64 = TRACK_HALF_WIDTH + 1.5;
const FINISH_GRACE: f64 = 30.0;
pub const TIME_LIMIT: f64 = 300.0;

#[derive(Debug, Clone, PartialEq)]
pub struct Kart {
    pub id: String,
    pub pos: Vec2,
    pub vel: Vec2,
    pub heading: f64,
    /// Stick: x steers, negative z is throttle; `action` drifts (less grip).
    pub dir: Vec2,
    pub action: bool,
    pub lap: u32,
    /// Index into `TRACK` of the next checkpoint.
    pub next: usize,
    pub finished: Option<f64>,
}

/// The point on segment `seg` nearest to `p`.
fn nearest_on(seg: usize, p: Vec2) -> Vec2 {
    let a = TRACK[seg];
    let b = TRACK[(seg + 1) % TRACK.len()];
    let ab = Vec2::new(b.x - a.x, b.z - a.z);
    let t =
        (((p.x - a.x) * ab.x + (p.z - a.z) * ab.z) / (ab.x * ab.x + ab.z * ab.z)).clamp(0.0, 1.0);
    Vec2::new(a.x + ab.x * t, a.z + ab.z * t)
}

fn progress(k: &Kart) -> f64 {
    let per_lap = u32::try_from(TRACK.len()).map_or(0.0, f64::from);
    let laps = f64::from(k.lap) * per_lap;
    let next = u32::try_from(k.next).map_or(0.0, f64::from);
    laps + next - k.pos.dist(TRACK[k.next]) / 1000.0
}

/// `stepKart` in TypeScript: throttle, steering scaled by speed, grip, off-track
/// speed cap, barrier rebound and checkpoints.
pub fn step_kart(k: &mut Kart, dt: f64) {
    let forward = Vec2::new(js_cos(k.heading), js_sin(k.heading));
    let mut speed = k.vel.x * forward.x + k.vel.z * forward.z;
    let throttle = -k.dir.z; // stick up (negative z) drives forward
    if throttle > 0.0 {
        speed += throttle * ACCEL * dt;
    } else if throttle < 0.0 {
        let rate = if speed > 0.0 { BRAKE } else { ACCEL * 0.5 };
        speed += throttle * rate * dt;
    }
    speed -= js_sign(speed) * speed.abs().min(DRAG * dt);
    let offroad = track_distance(k.pos).0 > TRACK_HALF_WIDTH;
    let cap = if offroad { OFFROAD_SPEED } else { MAX_SPEED };
    speed = speed.clamp(-cap * 0.4, cap);
    k.heading += k.dir.x * TURN_RATE * dt * (speed / 6.0).clamp(-1.0, 1.0);
    let f2 = Vec2::new(js_cos(k.heading), js_sin(k.heading));
    // Grip: blend lateral velocity away so karts slide slightly in corners.
    let grip = if k.action { 0.6 } else { 0.85 };
    k.vel.x = k.vel.x * (1.0 - grip) + f2.x * speed * grip;
    k.vel.z = k.vel.z * (1.0 - grip) + f2.z * speed * grip;
    k.pos.x += k.vel.x * dt;
    k.pos.z += k.vel.z * dt;
    let (d, seg) = track_distance(k.pos);
    if d > BARRIER {
        // Push back toward the centre line and lose speed.
        let c = nearest_on(seg, k.pos);
        let n = Vec2::new((k.pos.x - c.x) / d, (k.pos.z - c.z) / d);
        k.pos.x = c.x + n.x * BARRIER;
        k.pos.z = c.z + n.z * BARRIER;
        let vn = k.vel.x * n.x + k.vel.z * n.z;
        if vn > 0.0 {
            k.vel.x -= 1.5 * vn * n.x;
            k.vel.z -= 1.5 * vn * n.z;
        }
        k.vel.x *= 0.6;
        k.vel.z *= 0.6;
    }
    if k.finished.is_none() && k.pos.dist(TRACK[k.next]) < CHECK_RADIUS {
        k.next = (k.next + 1) % TRACK.len();
        if k.next == 1 {
            k.lap += 1;
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Race {
    pub karts: Vec<Kart>,
    /// Race clock; negative during the start countdown.
    pub time: f64,
    pub finish_order: Vec<String>,
    pub first_finish: Option<f64>,
    pub done: bool,
}

/// Same shape as `GameResult` in `match.ts`; scores in ranking order.
pub use crate::protocol::Outcome;

#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(
    feature = "wire",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct ViewKart {
    pub id: String,
    pub x: f64,
    pub z: f64,
    pub h: f64,
    pub lap: u32,
    pub finished: Option<f64>,
    pub speed: f64,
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
    pub laps: u32,
    pub ranking: Vec<String>,
    pub karts: Vec<ViewKart>,
}

fn by_progress(a: &Kart, b: &Kart) -> std::cmp::Ordering {
    progress(b)
        .partial_cmp(&progress(a))
        .unwrap_or(std::cmp::Ordering::Equal)
}

impl Race {
    pub fn new(players: &[&str], rng: &mut Rng) -> Self {
        let mut grid: Vec<String> = players.iter().map(|s| (*s).to_owned()).collect();
        rng.shuffle(&mut grid);
        let karts = grid
            .into_iter()
            .zip(0u32..)
            .map(|(id, i)| Kart {
                id,
                pos: Vec2::new(
                    -3.0 - f64::from(i / 2) * 3.0,
                    if i % 2 == 0 { -1.6 } else { 1.6 },
                ),
                vel: Vec2::ZERO,
                heading: 0.0,
                dir: Vec2::ZERO,
                action: false,
                lap: 0,
                // Karts start behind checkpoint 0 and must reach checkpoint 1 to begin lap 1.
                next: 1,
                finished: None,
            })
            .collect();
        Self {
            karts,
            time: -COUNTDOWN,
            finish_order: Vec::new(),
            first_finish: None,
            done: false,
        }
    }

    /// Applies a validated intent for an authenticated player.
    pub fn apply(&mut self, player: &str, intent: Intent) -> Result<(), &'static str> {
        let Intent::Stick { dir, action, .. } = intent else {
            return Err("invalid_input");
        };
        let k = self
            .karts
            .iter_mut()
            .find(|k| k.id == player)
            .ok_or("not_in_round")?;
        k.dir = dir;
        k.action = action;
        Ok(())
    }

    pub fn tick(&mut self, dt: f64) {
        self.time += dt;
        if self.time < 0.0 || self.done {
            return;
        }
        for k in self.karts.iter_mut().filter(|k| k.finished.is_none()) {
            step_kart(k, dt);
        }
        let n = self.karts.len();
        for i in 0..n {
            for j in (i + 1)..n {
                let (left, right) = self.karts.split_at_mut(j);
                let (a, b) = (&mut left[i], &mut right[0]);
                collide_circles(
                    &mut a.pos, &mut a.vel, &mut b.pos, &mut b.vel, KART_R, KART_R, 0.4, 1.0, 1.0,
                );
            }
        }
        for k in &mut self.karts {
            if k.finished.is_none() && k.lap >= LAPS {
                k.finished = Some(round4(self.time));
                self.finish_order.push(k.id.clone());
                self.first_finish.get_or_insert(self.time);
            }
        }
        let all_in = self.karts.iter().all(|k| k.finished.is_some());
        let grace_over = self
            .first_finish
            .is_some_and(|f| self.time - f > FINISH_GRACE);
        if all_in || grace_over || self.time > TIME_LIMIT {
            self.done = true;
        }
    }

    /// A driver left: off the track and out of the finishing order.
    pub fn remove(&mut self, player: &str) {
        self.karts.retain(|k| k.id != player);
        self.finish_order.retain(|p| p != player);
    }

    /// The finishing order, then everyone still racing by progress around the lap.
    pub fn ranking(&self) -> Vec<String> {
        let mut racing: Vec<&Kart> = self.karts.iter().filter(|k| k.finished.is_none()).collect();
        racing.sort_by(|a, b| by_progress(a, b));
        self.finish_order
            .iter()
            .cloned()
            .chain(racing.into_iter().map(|k| k.id.clone()))
            .collect()
    }

    pub fn result(&self) -> Outcome {
        let ranking = self.ranking();
        // Last place scores 1, each place above one more.
        let mut scores: Vec<(String, f64)> = ranking
            .iter()
            .rev()
            .zip((1u32..).map(f64::from))
            .map(|(id, points)| (id.clone(), points))
            .collect();
        scores.reverse();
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
            winners: ranking.into_iter().take(1).collect(),
            scores,
            reason: Some("race"),
        }
    }

    pub fn view(&self, viewer: &str) -> View {
        let mut order: Vec<&Kart> = self.karts.iter().collect();
        order.sort_by(|a, b| {
            let fa = a.finished.unwrap_or(1e9);
            let fb = b.finished.unwrap_or(1e9);
            // `fa - fb || …` in TypeScript: only an exact tie falls through to progress.
            let by_finish = fa - fb;
            if by_finish == 0.0 || by_finish.is_nan() {
                by_progress(a, b)
            } else if by_finish < 0.0 {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            }
        });
        View {
            viewer: viewer.to_owned(),
            time: round4(self.time),
            laps: LAPS,
            ranking: order.into_iter().map(|k| k.id.clone()).collect(),
            karts: self
                .karts
                .iter()
                .map(|k| ViewKart {
                    id: k.id.clone(),
                    x: round4(k.pos.x),
                    z: round4(k.pos.z),
                    h: round4(k.heading),
                    lap: k.lap.min(LAPS),
                    finished: k.finished,
                    speed: round4(k.vel.len()),
                })
                .collect(),
        }
    }
}

const GRASS: Rgb = [0.35, 0.6, 0.3];
const ASPHALT: Rgb = [0.28, 0.28, 0.3];
const LINE: Rgb = [0.95, 0.95, 0.95];
const DRIVER: Rgb = [0.95, 0.86, 0.74];

/// Same scene as `kartScene` in TypeScript. Kart colours follow the sorted ids; TypeScript
/// sorts with `localeCompare`, which agrees with byte order for ids like these (`p0`…`p7`).
pub fn scene(v: &View) -> Scene {
    let mut prims: Vec<Prim> = vec![cube(16.0, -0.2, 18.0, 90.0, 0.2, 70.0, GRASS)];
    for i in 0..TRACK.len() {
        let a = TRACK[i];
        let b = TRACK[(i + 1) % TRACK.len()];
        let l = js_hypot(b.x - a.x, b.z - a.z);
        let ang = js_atan2(b.z - a.z, b.x - a.x);
        let road = cube(
            (a.x + b.x) / 2.0,
            -0.05,
            (a.z + b.z) / 2.0,
            l + TRACK_HALF_WIDTH * 2.0,
            0.1,
            TRACK_HALF_WIDTH * 2.0,
            ASPHALT,
        );
        prims.push(Prim { r: -ang, ..road });
        prims.push(cylinder(
            a.x,
            0.02,
            a.z,
            TRACK_HALF_WIDTH * 2.0,
            0.1,
            ASPHALT,
        ));
    }
    prims.push(cube(
        0.0,
        0.02,
        0.0,
        1.0,
        0.06,
        TRACK_HALF_WIDTH * 2.0,
        LINE,
    ));
    let mut ids: Vec<&str> = v.karts.iter().map(|k| k.id.as_str()).collect();
    ids.sort_unstable();
    let mut focus = [0.0, 0.0, 0.0];
    for k in &v.karts {
        let c = color_for(ids.iter().position(|&i| i == k.id).unwrap_or(0));
        let body = cube(k.x, 0.45, k.z, 1.8, 0.5, 1.1, c);
        let head = cube(
            k.x - js_cos(k.h) * 0.2,
            0.9,
            k.z - js_sin(k.h) * 0.2,
            0.6,
            0.5,
            0.6,
            DRIVER,
        );
        prims.push(Prim { r: -k.h, ..body });
        prims.push(Prim { r: -k.h, ..head });
        if k.id == v.viewer {
            focus = [k.x, 0.0, k.z];
        }
    }
    let clock = if v.time < 0.0 {
        format!("Starting in {}…", (-v.time).ceil())
    } else {
        format!("Time {} s", js_to_fixed(v.time, 1))
    };
    let status = match v.karts.iter().find(|k| k.id == v.viewer) {
        Some(me) => {
            let pos = v
                .ranking
                .iter()
                .position(|r| *r == v.viewer)
                .map_or(0, |p| p + 1);
            format!(
                "Lap {}/{} · Position {pos}/{} · {} u/s",
                (me.lap + 1).min(v.laps),
                v.laps,
                v.karts.len(),
                js_to_fixed(me.speed, 1)
            )
        }
        None => "Spectating".to_owned(),
    };
    let leader = v.ranking.first().map_or("—", String::as_str);
    Scene {
        prims,
        focus,
        zoom: 18.0,
        hud: vec![clock, status, format!("Leader: {leader}")],
    }
}
