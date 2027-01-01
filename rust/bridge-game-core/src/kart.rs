//! Mini Kart Racing — port of `games/kart.ts` (track, kart physics, laps, race, scene).
//!
//! An original looping circuit, arcade kart physics (throttle, steering scaled by
//! speed, grip, off-track drag, barrier rebound), kart-to-kart collisions,
//! ordered checkpoints so shortcuts never count, a start countdown, three laps
//! and a finishing order. Clients send only stick input; position and lap state
//! are computed on the server.

use std::borrow::Cow;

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

/// Distance from `p` to the closed centre line of the circuit every server has, and the index of the nearest segment.
pub fn track_distance(p: Vec2) -> (f64, usize) {
    track_distance_on(p, &TRACK)
}

/// Distance from `p` to the closed centre line of `track` and the index of the nearest segment.
pub fn track_distance_on(p: Vec2, track: &[Vec2]) -> (f64, usize) {
    let mut best = f64::INFINITY;
    let mut seg = 0;
    for i in 0..track.len() {
        let a = track[i];
        let b = track[(i + 1) % track.len()];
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

pub(crate) const BARRIER: f64 = TRACK_HALF_WIDTH + 2.5;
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

/// What a track built by a community may hold (`TRACK_LIMITS` in TypeScript).
pub mod limits {
    use super::{BARRIER, TRACK_HALF_WIDTH};
    pub const MIN_POINTS: usize = 4;
    pub const POINTS: usize = 24;
    pub const NAME: usize = 40;
    pub const MIN: f64 = -120.0;
    pub const MAX: f64 = 120.0;
    pub const MIN_SEGMENT: f64 = TRACK_HALF_WIDTH * 2.0;
    pub const MAX_SEGMENT: f64 = 80.0;
    pub const START_STRAIGHT: f64 = 13.0;
    pub const GAP: f64 = BARRIER * 2.0;
}

/// A track a community built: the corners of its closed centre line, the first where the race starts.
#[derive(Debug, Clone, PartialEq)]
pub struct Track {
    name: String,
    points: Vec<Vec2>,
}

impl Track {
    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn points(&self) -> &[Vec2] {
        &self.points
    }
}

/// Squared distance from `p` to the segment `a`–`b`, as `pointSegmentSquared` in TypeScript.
fn point_segment_squared(p: Vec2, a: Vec2, b: Vec2) -> f64 {
    let abx = b.x - a.x;
    let abz = b.z - a.z;
    let t = (((p.x - a.x) * abx + (p.z - a.z) * abz) / (abx * abx + abz * abz)).clamp(0.0, 1.0);
    let dx = p.x - (a.x + abx * t);
    let dz = p.z - (a.z + abz * t);
    dx * dx + dz * dz
}

fn cross(a: Vec2, b: Vec2, c: Vec2) -> f64 {
    (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x)
}

/// How near two stretches come, squared; 0 where they cross (`segmentsSquared` in TypeScript).
pub fn segments_squared(a: Vec2, b: Vec2, c: Vec2, d: Vec2) -> f64 {
    let (o1, o2, o3, o4) = (
        cross(a, b, c),
        cross(a, b, d),
        cross(c, d, a),
        cross(c, d, b),
    );
    let apart = |x: f64, y: f64| (x > 0.0 && y < 0.0) || (x < 0.0 && y > 0.0);
    if apart(o1, o2) && apart(o3, o4) {
        return 0.0;
    }
    point_segment_squared(c, a, b)
        .min(point_segment_squared(d, a, b))
        .min(point_segment_squared(a, c, d))
        .min(point_segment_squared(b, c, d))
}

/// The first thing that keeps `points` from being a track (`trackProblem` in TypeScript), or `None`.
pub fn track_problem(points: &[Vec2]) -> Option<&'static str> {
    let n = points.len();
    if !(limits::MIN_POINTS..=limits::POINTS).contains(&n) {
        return Some("points");
    }
    let sq = |i: usize| {
        let a = points[i];
        let b = points[(i + 1) % n];
        (b.x - a.x) * (b.x - a.x) + (b.z - a.z) * (b.z - a.z)
    };
    for i in 0..n {
        if sq(i) < limits::MIN_SEGMENT * limits::MIN_SEGMENT {
            return Some("short");
        }
        if sq(i) > limits::MAX_SEGMENT * limits::MAX_SEGMENT {
            return Some("long");
        }
    }
    if sq(n - 1) < limits::START_STRAIGHT * limits::START_STRAIGHT {
        return Some("start");
    }
    for i in 0..n {
        let (a, b, c) = (points[(i + n - 1) % n], points[i], points[(i + 1) % n]);
        let dot = (b.x - a.x) * (c.x - b.x) + (b.z - a.z) * (c.z - b.z);
        // The cosine of the turn below -1/2: sharper than 120 degrees.
        if dot < 0.0 && dot * dot * 4.0 > sq((i + n - 1) % n) * sq(i) {
            return Some("sharp");
        }
    }
    for i in 0..n {
        for j in (i + 2)..n {
            if i == 0 && j == n - 1 {
                continue;
            }
            let d = segments_squared(
                points[i],
                points[(i + 1) % n],
                points[j],
                points[(j + 1) % n],
            );
            if d < limits::GAP * limits::GAP {
                return Some("close");
            }
        }
    }
    None
}

/// A track as `parseKartTrack` reads it, the corners already each within the limits.
pub fn check_track(name: &str, points: Vec<Vec2>) -> Result<Track, &'static str> {
    let trimmed = name.trim();
    let named = !trimmed.is_empty()
        && name.encode_utf16().count() <= limits::NAME
        && !name.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}');
    let inside = |v: f64| v.is_finite() && (limits::MIN..=limits::MAX).contains(&v);
    if !named || !points.iter().all(|p| inside(p.x) && inside(p.z)) {
        return Err("invalid_track");
    }
    if track_problem(&points).is_some() {
        return Err("invalid_track");
    }
    Ok(Track {
        name: trimmed.to_owned(),
        points,
    })
}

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

/// The point on segment `seg` of `track` nearest to `p`.
fn nearest_on(track: &[Vec2], seg: usize, p: Vec2) -> Vec2 {
    let a = track[seg];
    let b = track[(seg + 1) % track.len()];
    let ab = Vec2::new(b.x - a.x, b.z - a.z);
    let t =
        (((p.x - a.x) * ab.x + (p.z - a.z) * ab.z) / (ab.x * ab.x + ab.z * ab.z)).clamp(0.0, 1.0);
    Vec2::new(a.x + ab.x * t, a.z + ab.z * t)
}

fn progress(k: &Kart, track: &[Vec2]) -> f64 {
    let per_lap = u32::try_from(track.len()).map_or(0.0, f64::from);
    let laps = f64::from(k.lap) * per_lap;
    let next = u32::try_from(k.next).map_or(0.0, f64::from);
    laps + next - k.pos.dist(track[k.next]) / 1000.0
}

/// `stepKart` in TypeScript: throttle, steering scaled by speed, grip, off-track
/// speed cap, barrier rebound and checkpoints.
pub fn step_kart(k: &mut Kart, dt: f64) {
    step_kart_on(k, dt, &TRACK);
}

/// [`step_kart`] on `track`.
pub fn step_kart_on(k: &mut Kart, dt: f64, track: &[Vec2]) {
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
    let offroad = track_distance_on(k.pos, track).0 > TRACK_HALF_WIDTH;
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
    let (d, seg) = track_distance_on(k.pos, track);
    if d > BARRIER {
        // Push back toward the centre line and lose speed.
        let c = nearest_on(track, seg, k.pos);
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
    if k.finished.is_none() && k.pos.dist(track[k.next]) < CHECK_RADIUS {
        k.next = (k.next + 1) % track.len();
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
    /// The track: the circuit every server has, or a community's own.
    pub track: Cow<'static, [Vec2]>,
    /// The name of a community's track.
    pub track_name: Option<String>,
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
    /// Only a track of a community's own; the circuit every server has is known to every client.
    #[cfg_attr(feature = "wire", serde(default))]
    pub course: Option<ViewTrack>,
}

/// A community's track as a view carries it.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "wire", derive(serde::Deserialize))]
pub struct ViewTrack {
    pub name: String,
    pub points: Vec<ViewPoint>,
}

/// One corner of a track as it is sent.
#[derive(Debug, Clone, Copy, PartialEq)]
#[cfg_attr(feature = "wire", derive(serde::Deserialize))]
pub struct ViewPoint {
    pub x: f64,
    pub z: f64,
}

fn by_progress(track: &[Vec2], a: &Kart, b: &Kart) -> std::cmp::Ordering {
    progress(b, track)
        .partial_cmp(&progress(a, track))
        .unwrap_or(std::cmp::Ordering::Equal)
}

impl Race {
    pub fn new(players: &[&str], rng: &mut Rng) -> Self {
        Self::made(players, rng, None)
    }

    /// A race on a track a community built.
    pub fn on_track(players: &[&str], rng: &mut Rng, track: Track) -> Self {
        Self::made(players, rng, Some(track))
    }

    fn made(players: &[&str], rng: &mut Rng, built: Option<Track>) -> Self {
        let mut grid: Vec<String> = players.iter().map(|s| (*s).to_owned()).collect();
        rng.shuffle(&mut grid);
        let karts = grid
            .into_iter()
            .zip(0u32..)
            .map(|(id, i)| {
                let back = 3.0 + f64::from(i / 2) * 3.0;
                let side = if i % 2 == 0 { -1.6 } else { 1.6 };
                let (pos, heading) = match &built {
                    None => (Vec2::new(-back, side), 0.0),
                    // On a community's track the grid stands on its last stretch, two abreast, facing the first corner.
                    Some(t) => {
                        let p0 = t.points[0];
                        let last = t.points[t.points.len() - 1];
                        let heading = js_atan2(p0.z - last.z, p0.x - last.x);
                        let (c, sn) = (js_cos(heading), js_sin(heading));
                        (
                            Vec2::new(p0.x - back * c - side * sn, p0.z - back * sn + side * c),
                            heading,
                        )
                    }
                };
                Kart {
                    id,
                    pos,
                    vel: Vec2::ZERO,
                    heading,
                    dir: Vec2::ZERO,
                    action: false,
                    lap: 0,
                    // Karts start behind checkpoint 0 and must reach checkpoint 1 to begin lap 1.
                    next: 1,
                    finished: None,
                }
            })
            .collect();
        let (track, track_name) = match built {
            None => (Cow::Borrowed(&TRACK[..]), None),
            Some(t) => (Cow::Owned(t.points), Some(t.name)),
        };
        Self {
            karts,
            time: -COUNTDOWN,
            finish_order: Vec::new(),
            first_finish: None,
            done: false,
            track,
            track_name,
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
        let track = &self.track;
        for k in self.karts.iter_mut().filter(|k| k.finished.is_none()) {
            step_kart_on(k, dt, track);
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
        racing.sort_by(|a, b| by_progress(&self.track, a, b));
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
                by_progress(&self.track, a, b)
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
            course: self.track_name.as_ref().map(|name| ViewTrack {
                name: name.clone(),
                points: self
                    .track
                    .iter()
                    .map(|p| ViewPoint { x: p.x, z: p.z })
                    .collect(),
            }),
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
    let built = v.course.as_ref().and_then(|c| {
        let points = c.points.iter().map(|p| Vec2::new(p.x, p.z)).collect();
        check_track(&c.name, points).ok()
    });
    let track: &[Vec2] = built.as_ref().map_or(&TRACK[..], |t| t.points());
    let ground = if built.is_some() {
        let fold = |f: fn(f64, f64) -> f64, start: f64, get: fn(&Vec2) -> f64| {
            track.iter().map(get).fold(start, f)
        };
        let (min_x, max_x) = (
            fold(f64::min, f64::INFINITY, |p| p.x),
            fold(f64::max, f64::NEG_INFINITY, |p| p.x),
        );
        let (min_z, max_z) = (
            fold(f64::min, f64::INFINITY, |p| p.z),
            fold(f64::max, f64::NEG_INFINITY, |p| p.z),
        );
        cube(
            (min_x + max_x) / 2.0,
            -0.2,
            (min_z + max_z) / 2.0,
            max_x - min_x + 24.0,
            0.2,
            max_z - min_z + 24.0,
            GRASS,
        )
    } else {
        cube(16.0, -0.2, 18.0, 90.0, 0.2, 70.0, GRASS)
    };
    let mut prims: Vec<Prim> = vec![ground];
    for i in 0..track.len() {
        let a = track[i];
        let b = track[(i + 1) % track.len()];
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
    if built.is_some() {
        // The start line across the last stretch, where it meets the first corner.
        let p0 = track[0];
        let last = track[track.len() - 1];
        let line = cube(p0.x, 0.02, p0.z, 1.0, 0.06, TRACK_HALF_WIDTH * 2.0, LINE);
        prims.push(Prim {
            r: -js_atan2(p0.z - last.z, p0.x - last.x),
            ..line
        });
    } else {
        prims.push(cube(
            0.0,
            0.02,
            0.0,
            1.0,
            0.06,
            TRACK_HALF_WIDTH * 2.0,
            LINE,
        ));
    }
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
