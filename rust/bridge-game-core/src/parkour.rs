//! Parkour Party — port of `games/parkour.ts` (course, runner physics, podium, scene).
//!
//! An obstacle course with gravity, jumping, moving platforms that carry the
//! runner, checkpoints, fall respawns and a podium. The server integrates every
//! runner; clients send only stick and jump.

use crate::kit::{
    Rng, Vec2, collide_circles, js_atan2, js_sign, js_sin, js_to_fixed, round4, steer,
};
use crate::protocol::Intent;
use crate::scene::{Prim, Rgb, Scene, avatar, color_for, cube};
use std::borrow::Cow;
use std::f64::consts::PI;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Axis {
    X,
    Z,
}

/// A platform sliding along an axis: `sin(t / period · 2π) · amp`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Motion {
    pub axis: Axis,
    pub amp: f64,
    pub period: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Platform {
    pub x: f64,
    pub z: f64,
    pub w: f64,
    pub d: f64,
    pub top: f64,
    pub motion: Option<Motion>,
    pub checkpoint: bool,
    pub finish: bool,
}

const fn plat(x: f64, z: f64, w: f64, d: f64, top: f64) -> Platform {
    Platform {
        x,
        z,
        w,
        d,
        top,
        motion: None,
        checkpoint: false,
        finish: false,
    }
}
const fn checkpoint(p: Platform) -> Platform {
    Platform {
        checkpoint: true,
        ..p
    }
}
const fn moving(p: Platform, axis: Axis, amp: f64, period: f64) -> Platform {
    Platform {
        motion: Some(Motion { axis, amp, period }),
        ..p
    }
}

/// The course, identical to `COURSE` in TypeScript.
pub const COURSE: [Platform; 14] = [
    checkpoint(plat(-4.0, -4.0, 8.0, 8.0, 0.0)),
    plat(6.0, -2.0, 3.0, 4.0, 0.6),
    plat(11.0, -2.0, 3.0, 4.0, 1.4),
    moving(plat(16.0, -1.5, 3.0, 3.0, 2.2), Axis::Z, 3.0, 4.0),
    checkpoint(plat(22.0, -3.0, 6.0, 6.0, 2.2)),
    plat(30.0, -1.0, 2.0, 2.0, 3.0),
    plat(34.0, 1.0, 2.0, 2.0, 3.8),
    plat(38.0, -1.0, 2.0, 2.0, 4.6),
    moving(plat(42.0, -2.0, 3.0, 4.0, 4.6), Axis::X, 2.5, 3.5),
    checkpoint(plat(50.0, -3.0, 6.0, 6.0, 4.0)),
    plat(58.0, -6.0, 10.0, 1.5, 4.0),
    plat(58.0, 4.5, 10.0, 1.5, 4.0),
    moving(plat(70.0, -2.0, 3.0, 4.0, 5.0), Axis::Z, 4.0, 5.0),
    Platform {
        finish: true,
        ..plat(76.0, -4.0, 8.0, 8.0, 5.5)
    },
];

/// What a course built by a community may hold (`COURSE_LIMITS` in TypeScript).
pub mod limits {
    pub const PLATFORMS: usize = 40;
    pub const NAME: usize = 40;
    pub const MIN_X: f64 = -40.0;
    pub const MAX_X: f64 = 240.0;
    pub const MIN_Z: f64 = -80.0;
    pub const MAX_Z: f64 = 80.0;
    pub const MIN_SIDE: f64 = 1.0;
    pub const MAX_SIDE: f64 = 24.0;
    pub const MIN_TOP: f64 = -4.0;
    pub const MAX_TOP: f64 = 24.0;
    pub const MIN_AMP: f64 = 0.5;
    pub const MAX_AMP: f64 = 6.0;
    pub const MIN_PERIOD: f64 = 2.0;
    pub const MAX_PERIOD: f64 = 12.0;
    /// The highest a runner can climb in one jump from standing on a platform, with room to spare.
    pub const RISE: f64 = 1.6;
    /// Of the farthest a jump carries at full run, what is counted on.
    pub const CARRY: f64 = 0.85;
}

/// A course a community built: its first platform is the start.
#[derive(Debug, Clone, PartialEq)]
pub struct Course {
    name: String,
    platforms: Vec<Platform>,
}

impl Course {
    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn platforms(&self) -> &[Platform] {
        &self.platforms
    }
}

/// The nearest two platforms come over the floor, wherever a moving one is on its way: squared, as in TypeScript.
fn gap_squared(a: &Platform, b: &Platform) -> f64 {
    let span = |p: &Platform, axis: Axis| {
        let (lo, side) = match axis {
            Axis::X => (p.x, p.w),
            Axis::Z => (p.z, p.d),
        };
        let amp = p.motion.filter(|m| m.axis == axis).map_or(0.0, |m| m.amp);
        (lo - amp, lo + side + amp)
    };
    let ((ax0, ax1), (az0, az1)) = (span(a, Axis::X), span(a, Axis::Z));
    let ((bx0, bx1), (bz0, bz1)) = (span(b, Axis::X), span(b, Axis::Z));
    let dx = 0f64.max(bx0 - ax1).max(ax0 - bx1);
    let dz = 0f64.max(bz0 - az1).max(az0 - bz1);
    dx * dx + dz * dz
}

/// Whether a runner standing on `a` can land on `b` with one jump.
pub fn jumpable(a: &Platform, b: &Platform) -> bool {
    let dh = b.top - a.top;
    if dh > limits::RISE {
        return false;
    }
    let t = (JUMP_V + (JUMP_V * JUMP_V - 2.0 * GRAVITY * dh).sqrt()) / GRAVITY;
    let carry = RUN_SPEED * t * limits::CARRY;
    gap_squared(a, b) <= carry * carry
}

/// Which platforms can be reached from the first one, jump after jump.
pub fn reached(platforms: &[Platform]) -> Vec<bool> {
    let mut seen: Vec<bool> = (0..platforms.len()).map(|i| i == 0).collect();
    let mut queue = vec![0];
    let mut at = 0;
    while let Some(&from) = queue.get(at) {
        at += 1;
        for (i, to) in platforms.iter().enumerate() {
            if !seen[i] && jumpable(&platforms[from], to) {
                seen[i] = true;
                queue.push(i);
            }
        }
    }
    seen
}

fn in_range(v: f64, lo: f64, hi: f64) -> bool {
    v.is_finite() && v >= lo && v <= hi
}

/// The limits of one platform, as `parsePlatform` in TypeScript checks them.
pub fn check_platform(p: &Platform) -> bool {
    use limits::*;
    let sides = in_range(p.w, MIN_SIDE, MAX_SIDE) && in_range(p.d, MIN_SIDE, MAX_SIDE);
    let place = sides && in_range(p.x, MIN_X, MAX_X - p.w) && in_range(p.z, MIN_Z, MAX_Z - p.d);
    let motion = p.motion.is_none_or(|m| {
        in_range(m.amp, MIN_AMP, MAX_AMP) && in_range(m.period, MIN_PERIOD, MAX_PERIOD)
    });
    place && in_range(p.top, MIN_TOP, MAX_TOP) && motion && !(p.checkpoint && p.finish)
}

/// A course as `parseParkourCourse` reads it: a name, two to forty platforms, the first a checkpoint that stays still,
/// a finish, and every checkpoint and finish within jumps of the start.
pub fn check_course(name: &str, platforms: Vec<Platform>) -> Result<Course, &'static str> {
    let trimmed = name.trim();
    let named = !trimmed.is_empty()
        && name.encode_utf16().count() <= limits::NAME
        && !name.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}');
    if !named || platforms.len() < 2 || platforms.len() > limits::PLATFORMS {
        return Err("invalid_course");
    }
    if !platforms.iter().all(check_platform) {
        return Err("invalid_platform");
    }
    let start = &platforms[0];
    if !start.checkpoint || start.motion.is_some() || !platforms.iter().any(|p| p.finish) {
        return Err("invalid_course");
    }
    let seen = reached(&platforms);
    let unreachable = platforms
        .iter()
        .zip(&seen)
        .any(|(p, seen)| (p.checkpoint || p.finish) && !seen);
    if unreachable {
        return Err("unreachable_finish");
    }
    Ok(Course {
        name: trimmed.to_owned(),
        platforms,
    })
}

/// A platform as it goes with a view (`wirePlatform` in TypeScript).
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "wire", derive(serde::Deserialize))]
pub struct WirePlatform {
    pub x: f64,
    pub z: f64,
    pub w: f64,
    pub d: f64,
    pub top: f64,
    #[cfg_attr(feature = "wire", serde(rename = "move"))]
    pub motion: Option<WireMotion>,
    pub kind: String,
}

#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "wire", derive(serde::Deserialize))]
pub struct WireMotion {
    pub axis: String,
    pub amp: f64,
    pub period: f64,
}

impl WirePlatform {
    pub fn of(p: &Platform) -> Self {
        Self {
            x: p.x,
            z: p.z,
            w: p.w,
            d: p.d,
            top: p.top,
            motion: p.motion.map(|m| WireMotion {
                axis: match m.axis {
                    Axis::X => "x",
                    Axis::Z => "z",
                }
                .to_owned(),
                amp: m.amp,
                period: m.period,
            }),
            kind: if p.finish {
                "finish"
            } else if p.checkpoint {
                "checkpoint"
            } else {
                "plain"
            }
            .to_owned(),
        }
    }

    /// The platform it says; `None` where its kind or axis is no known one.
    pub fn platform(&self) -> Option<Platform> {
        let motion = match &self.motion {
            None => None,
            Some(m) => Some(Motion {
                axis: match m.axis.as_str() {
                    "x" => Axis::X,
                    "z" => Axis::Z,
                    _ => return None,
                },
                amp: m.amp,
                period: m.period,
            }),
        };
        let (checkpoint, finish) = match self.kind.as_str() {
            "plain" => (false, false),
            "checkpoint" => (true, false),
            "finish" => (false, true),
            _ => return None,
        };
        Some(Platform {
            x: self.x,
            z: self.z,
            w: self.w,
            d: self.d,
            top: self.top,
            motion,
            checkpoint,
            finish,
        })
    }
}

/// A course of a community's own, as it goes with every view.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "wire", derive(serde::Deserialize))]
pub struct ViewCourse {
    pub name: String,
    pub platforms: Vec<WirePlatform>,
}

const GRAVITY: f64 = 26.0;
const JUMP_V: f64 = 10.0;
const RUN_SPEED: f64 = 7.5;
const ACCEL: f64 = 40.0;
const AIR_ACCEL: f64 = 18.0;
const R: f64 = 0.4;
const FALL_Y: f64 = -10.0;
const FINISH_GRACE: f64 = 25.0;
pub const TIME_LIMIT: f64 = 240.0;

/// Where a moving platform has slid to at time `t`.
pub fn platform_offset(p: &Platform, t: f64) -> Vec2 {
    let Some(m) = p.motion else {
        return Vec2::ZERO;
    };
    let o = js_sin((t / m.period) * PI * 2.0) * m.amp;
    match m.axis {
        Axis::X => Vec2::new(o, 0.0),
        Axis::Z => Vec2::new(0.0, o),
    }
}

fn on_platform(pos: Vec2, p: &Platform, t: f64, pad: f64) -> bool {
    let o = platform_offset(p, t);
    pos.x >= p.x + o.x - pad
        && pos.x <= p.x + p.w + o.x + pad
        && pos.z >= p.z + o.z - pad
        && pos.z <= p.z + p.d + o.z + pad
}

#[derive(Debug, Clone, PartialEq)]
pub struct Runner {
    pub id: String,
    pub pos: Vec2,
    pub y: f64,
    pub vy: f64,
    pub vel: Vec2,
    /// The platform (index into `COURSE`) the runner stands on.
    pub ground: Option<usize>,
    pub dir: Vec2,
    pub jump: bool,
    /// Index into `COURSE` of the last checkpoint reached.
    pub checkpoint: usize,
    pub facing: f64,
    pub finished: Option<f64>,
    pub falls: u32,
    pub jump_held: bool,
}

/// Puts the runner in the middle of platform `idx`.
pub fn spawn(r: &mut Runner, course: &[Platform], idx: usize, t: f64) {
    let p = &course[idx];
    let o = platform_offset(p, t);
    r.pos = Vec2::new(p.x + o.x + p.w / 2.0, p.z + o.z + p.d / 2.0);
    r.y = p.top;
    r.vy = 0.0;
    r.vel = Vec2::ZERO;
    r.ground = Some(idx);
}

/// `stepRunner` in TypeScript; `t` is the time after this step.
pub fn step_runner(r: &mut Runner, course: &[Platform], t: f64, dt: f64) {
    if r.finished.is_some() {
        return;
    }
    // Moving platforms carry a grounded runner.
    if let Some(g) = r.ground {
        let p = &course[g];
        let (before, after) = (platform_offset(p, t - dt), platform_offset(p, t));
        r.pos.x += after.x - before.x;
        r.pos.z += after.z - before.z;
    }
    let accel = if r.ground.is_some() { ACCEL } else { AIR_ACCEL };
    steer(&mut r.vel, r.dir, RUN_SPEED, accel, dt);
    if r.dir.len() > 0.1 {
        r.facing = js_atan2(r.dir.z, r.dir.x);
    }
    if r.jump && !r.jump_held && r.ground.is_some() {
        r.vy = JUMP_V;
        r.ground = None;
    }
    r.jump_held = r.jump;
    r.pos.x += r.vel.x * dt;
    r.pos.z += r.vel.z * dt;
    let prev_y = r.y;
    r.vy -= GRAVITY * dt;
    r.y += r.vy * dt;
    if r.ground
        .is_some_and(|g| !on_platform(r.pos, &course[g], t, R * 0.5))
    {
        r.ground = None;
    }
    if let Some(g) = r.ground {
        r.y = course[g].top;
        r.vy = 0.0;
    } else if r.vy <= 0.0 {
        // Land on the highest platform whose top was crossed this step.
        let mut best: Option<usize> = None;
        for (i, p) in course.iter().enumerate() {
            if on_platform(r.pos, p, t, R * 0.5)
                && prev_y >= p.top - 0.05
                && r.y <= p.top
                && best.is_none_or(|b| p.top > course[b].top)
            {
                best = Some(i);
            }
        }
        if let Some(b) = best {
            let p = &course[b];
            r.y = p.top;
            r.vy = 0.0;
            r.ground = Some(b);
            if p.checkpoint && b > r.checkpoint {
                r.checkpoint = b;
            }
        }
    }
    // Platform side walls: running into a higher platform's side stops you.
    for p in course {
        if p.top > r.y + 0.3 && on_platform(r.pos, p, t, 0.0) && r.y > p.top - 3.0 {
            let o = platform_offset(p, t);
            let (cx, cz) = (p.x + o.x + p.w / 2.0, p.z + o.z + p.d / 2.0);
            let (dx, dz) = (r.pos.x - cx, r.pos.z - cz);
            if dx.abs() / p.w > dz.abs() / p.d {
                r.pos.x = cx + js_sign(dx) * (p.w / 2.0 + 0.01);
                r.vel.x = 0.0;
            } else {
                r.pos.z = cz + js_sign(dz) * (p.d / 2.0 + 0.01);
                r.vel.z = 0.0;
            }
        }
    }
    if r.y < FALL_Y {
        r.falls += 1;
        let at = r.checkpoint;
        spawn(r, course, at, t);
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Parkour {
    pub runners: Vec<Runner>,
    pub time: f64,
    pub podium: Vec<String>,
    pub first_finish: Option<f64>,
    pub done: bool,
    /// The course: the one every server has, or a community's own.
    pub platforms: Cow<'static, [Platform]>,
    /// The name of a community's course.
    pub course: Option<String>,
}

/// Same shape as `GameResult` in `match.ts`; scores in ranking order.
pub use crate::protocol::Outcome;

#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(
    feature = "wire",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct ViewRunner {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub z: f64,
    pub f: f64,
    pub cp: usize,
    pub falls: u32,
    pub finished: Option<f64>,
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
    pub podium: Vec<String>,
    pub runners: Vec<ViewRunner>,
    /// Only a course of a community's own; the one every server has is known to every client.
    #[cfg_attr(feature = "wire", serde(default))]
    pub course: Option<ViewCourse>,
}

impl Parkour {
    pub fn new(players: &[&str], rng: &mut Rng) -> Self {
        Self::made(players, rng, Cow::Borrowed(&COURSE[..]), None)
    }

    /// A round on a course a community built.
    pub fn on_course(players: &[&str], rng: &mut Rng, course: Course) -> Self {
        Self::made(
            players,
            rng,
            Cow::Owned(course.platforms),
            Some(course.name),
        )
    }

    fn made(
        players: &[&str],
        rng: &mut Rng,
        platforms: Cow<'static, [Platform]>,
        course: Option<String>,
    ) -> Self {
        let mut order: Vec<String> = players.iter().map(|s| (*s).to_owned()).collect();
        rng.shuffle(&mut order);
        let runners = order
            .into_iter()
            .zip(0u32..)
            .map(|(id, i)| {
                let mut r = Runner {
                    id,
                    pos: Vec2::ZERO,
                    y: 0.0,
                    vy: 0.0,
                    vel: Vec2::ZERO,
                    ground: Some(0),
                    dir: Vec2::ZERO,
                    jump: false,
                    checkpoint: 0,
                    facing: 0.0,
                    finished: None,
                    falls: 0,
                    jump_held: false,
                };
                spawn(&mut r, &platforms, 0, 0.0);
                r.pos.x += f64::from(i % 4) * 1.2 - 1.8;
                r.pos.z += f64::from(i / 4) * 1.2 - 1.2;
                r
            })
            .collect();
        Self {
            runners,
            time: 0.0,
            podium: Vec::new(),
            first_finish: None,
            done: false,
            platforms,
            course,
        }
    }

    /// Applies a validated intent for an authenticated player.
    pub fn apply(&mut self, player: &str, intent: Intent) -> Result<(), &'static str> {
        let Intent::Stick { dir, jump, .. } = intent else {
            return Err("invalid_input");
        };
        let r = self
            .runners
            .iter_mut()
            .find(|r| r.id == player)
            .ok_or("not_in_round")?;
        r.dir = dir;
        r.jump = jump;
        Ok(())
    }

    pub fn tick(&mut self, dt: f64) {
        if self.done {
            return;
        }
        self.time += dt;
        for r in &mut self.runners {
            step_runner(r, &self.platforms, self.time, dt);
        }
        let n = self.runners.len();
        for i in 0..n {
            for j in (i + 1)..n {
                let (left, right) = self.runners.split_at_mut(j);
                let (a, b) = (&mut left[i], &mut right[0]);
                if (a.y - b.y).abs() < 1.0 && a.finished.is_none() && b.finished.is_none() {
                    collide_circles(
                        &mut a.pos, &mut a.vel, &mut b.pos, &mut b.vel, R, R, 0.2, 1.0, 1.0,
                    );
                }
            }
        }
        for r in &mut self.runners {
            if r.finished.is_none() && r.ground.is_some_and(|g| self.platforms[g].finish) {
                r.finished = Some(round4(self.time));
                self.podium.push(r.id.clone());
                self.first_finish.get_or_insert(self.time);
            }
        }
        let grace_over = self
            .first_finish
            .is_some_and(|f| self.time - f > FINISH_GRACE);
        if self.runners.iter().all(|r| r.finished.is_some()) || grace_over || self.time > TIME_LIMIT
        {
            self.done = true;
        }
    }

    /// A runner left: off the course and off the podium.
    pub fn remove(&mut self, player: &str) {
        self.runners.retain(|r| r.id != player);
        self.podium.retain(|p| p != player);
    }

    /// The podium, then everyone else by checkpoint and then distance along the course.
    pub fn ranking(&self) -> Vec<String> {
        let mut rest: Vec<&Runner> = self
            .runners
            .iter()
            .filter(|r| r.finished.is_none())
            .collect();
        rest.sort_by(|a, b| {
            b.checkpoint.cmp(&a.checkpoint).then_with(|| {
                b.pos
                    .x
                    .partial_cmp(&a.pos.x)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
        });
        self.podium
            .iter()
            .cloned()
            .chain(rest.into_iter().map(|r| r.id.clone()))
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
        let first = if self.podium.is_empty() {
            &ranking
        } else {
            &self.podium
        };
        Outcome {
            finished: true,
            winners: first.iter().take(1).cloned().collect(),
            scores,
            reason: Some("course"),
        }
    }

    pub fn view(&self, viewer: &str) -> View {
        View {
            viewer: viewer.to_owned(),
            time: round4(self.time),
            podium: self.podium.clone(),
            runners: self
                .runners
                .iter()
                .map(|r| ViewRunner {
                    id: r.id.clone(),
                    x: round4(r.pos.x),
                    y: round4(r.y),
                    z: round4(r.pos.z),
                    f: round4(r.facing),
                    cp: r.checkpoint,
                    falls: r.falls,
                    finished: r.finished,
                })
                .collect(),
            course: self.course.as_ref().map(|name| ViewCourse {
                name: name.clone(),
                platforms: self.platforms.iter().map(WirePlatform::of).collect(),
            }),
        }
    }
}

const WATER: Rgb = [0.25, 0.45, 0.75];
const FINISH: Rgb = [0.95, 0.8, 0.2];
const CHECKPOINT: Rgb = [0.3, 0.8, 0.5];
const MOVING: Rgb = [0.9, 0.5, 0.3];
const STONE: Rgb = [0.75, 0.75, 0.8];

/// Same scene as `parkourScene` in TypeScript.
pub fn scene(v: &View) -> Scene {
    let course: Cow<'_, [Platform]> = match &v.course {
        Some(c) => c
            .platforms
            .iter()
            .filter_map(WirePlatform::platform)
            .filter(check_platform)
            .collect(),
        None => Cow::Borrowed(&COURSE[..]),
    };
    let mut prims: Vec<Prim> = vec![cube(40.0, -10.5, 0.0, 140.0, 0.4, 60.0, WATER)];
    if v.course.is_some() {
        // The water under a course of its own, as wide as the course.
        let along =
            |p: &Platform, axis: Axis| p.motion.filter(|m| m.axis == axis).map_or(0.0, |m| m.amp);
        let x0 = course
            .iter()
            .map(|p| p.x - along(p, Axis::X))
            .fold(f64::INFINITY, f64::min)
            - 10.0;
        let x1 = course
            .iter()
            .map(|p| p.x + p.w + along(p, Axis::X))
            .fold(f64::NEG_INFINITY, f64::max)
            + 10.0;
        let z0 = course
            .iter()
            .map(|p| p.z - along(p, Axis::Z))
            .fold(f64::INFINITY, f64::min)
            - 10.0;
        let z1 = course
            .iter()
            .map(|p| p.z + p.d + along(p, Axis::Z))
            .fold(f64::NEG_INFINITY, f64::max)
            + 10.0;
        prims[0] = cube(
            (x0 + x1) / 2.0,
            -10.5,
            (z0 + z1) / 2.0,
            x1 - x0,
            0.4,
            z1 - z0,
            WATER,
        );
    }
    for p in course.iter() {
        let o = platform_offset(p, v.time);
        let colour = if p.finish {
            FINISH
        } else if p.checkpoint {
            CHECKPOINT
        } else if p.motion.is_some() {
            MOVING
        } else {
            STONE
        };
        let h = p.top + 1.5;
        prims.push(cube(
            p.x + o.x + p.w / 2.0,
            p.top - h / 2.0,
            p.z + o.z + p.d / 2.0,
            p.w,
            h,
            p.d,
            colour,
        ));
    }
    let mut ids: Vec<&str> = v.runners.iter().map(|r| r.id.as_str()).collect();
    ids.sort_unstable();
    let mut focus = [0.0, 0.0, 0.0];
    for r in &v.runners {
        let colour = color_for(ids.iter().position(|&i| i == r.id).unwrap_or(0));
        prims.extend(avatar(r.x, r.y, r.z, r.f, colour, r.finished.is_some()));
        if r.id == v.viewer {
            focus = [r.x, r.y, r.z];
        }
    }
    let status = match v.runners.iter().find(|r| r.id == v.viewer) {
        Some(ViewRunner {
            finished: Some(t), ..
        }) => format!("Finished in {} s", js_to_fixed(*t, 1)),
        Some(me) => {
            let reached = course[..=me.cp.min(course.len().saturating_sub(1))]
                .iter()
                .filter(|p| p.checkpoint)
                .count();
            format!("Checkpoint {reached} · falls {}", me.falls)
        }
        None => "Spectating".to_owned(),
    };
    let podium = if v.podium.is_empty() {
        "—".to_owned()
    } else {
        v.podium.join(", ")
    };
    Scene {
        prims,
        focus,
        zoom: 14.0,
        hud: vec![
            format!("Time {} s", js_to_fixed(v.time, 1)),
            status,
            format!("Podium: {podium}"),
        ],
    }
}
