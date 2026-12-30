//! 8-Ball Pool 3D — port of `games/pool.ts` (rack, physics, rules, scene).
//!
//! Two players, sixteen balls with elastic collisions, cushion rebounds, six
//! pockets and the standard group / foul / eight-ball rules. The server
//! simulates every shot; clients send only aim and power and, with ball in
//! hand, a proposed cue-ball position that the server validates.

use crate::kit::{Rng, Vec2, collide_circles, js_cos, js_sin, round4};
use crate::protocol::{Intent, IntentError};
use crate::scene::{Prim, Rgb, Scene, cube, cylinder, sphere};
use std::f64::consts::PI;

/// Table size, ball radius and pocket radius, as `TABLE` in TypeScript.
pub const TABLE_W: f64 = 20.0;
pub const TABLE_D: f64 = 10.0;
pub const BALL_R: f64 = 0.26;
pub const POCKET_R: f64 = 0.55;
pub const POCKETS: [Vec2; 6] = [
    Vec2 { x: 0.0, z: 0.0 },
    Vec2 { x: 10.0, z: -0.1 },
    Vec2 { x: 20.0, z: 0.0 },
    Vec2 { x: 0.0, z: 10.0 },
    Vec2 { x: 10.0, z: 10.1 },
    Vec2 { x: 20.0, z: 10.0 },
];
/// Cloth rolling resistance; a full-power break settles in about 5 s.
const FRICTION: f64 = 4.5;
const MAX_SPEED: f64 = 22.0;
const SUBSTEPS: u32 = 8;
const HEAD: Vec2 = Vec2 { x: 5.0, z: 5.0 };
const RAIL_RESTITUTION: f64 = 0.8;
const BALL_RESTITUTION: f64 = 0.96;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(
    feature = "wire",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub enum Group {
    Solids,
    Stripes,
}

impl Group {
    pub fn as_str(self) -> &'static str {
        match self {
            Group::Solids => "solids",
            Group::Stripes => "stripes",
        }
    }
    fn other(self) -> Group {
        match self {
            Group::Solids => Group::Stripes,
            Group::Stripes => Group::Solids,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Cue,
    Eight,
    Object(Group),
}

fn kind_of(n: u8) -> Kind {
    match n {
        0 => Kind::Cue,
        8 => Kind::Eight,
        1..=7 => Kind::Object(Group::Solids),
        _ => Kind::Object(Group::Stripes),
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Ball {
    pub n: u8,
    pub pos: Vec2,
    pub vel: Vec2,
    pub potted: bool,
}

impl Ball {
    fn at(n: u8, pos: Vec2) -> Self {
        Self {
            n,
            pos,
            vel: Vec2::ZERO,
            potted: false,
        }
    }
}

/// The opening rack: cue ball at the head spot, the eight in the middle of the
/// triangle, one solid and one stripe in the back corners.
pub fn rack(rng: &mut Rng) -> Vec<Ball> {
    let mut balls = vec![Ball::at(0, HEAD)];
    let mut others: Vec<u8> = vec![1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15];
    rng.shuffle(&mut others);
    let spacing = BALL_R * 2.02;
    let mut slots = Vec::with_capacity(15);
    for row in 0..5u32 {
        for k in 0..=row {
            let (row, k) = (f64::from(row), f64::from(k));
            slots.push(Vec2::new(
                14.0 + row * spacing * js_cos(PI / 6.0),
                5.0 + (k - row / 2.0) * spacing,
            ));
        }
    }
    let mut rest = others.into_iter();
    let mut order: Vec<u8> = (0..15)
        .map(|i| if i == 4 { 8 } else { rest.next().unwrap_or(8) })
        .collect();
    // Ensure the back corners (slots 10 and 14) hold one of each group.
    let a = order[10];
    if kind_of(a) == kind_of(order[14]) {
        let swap = order
            .iter()
            .enumerate()
            .position(|(i, &n)| i != 10 && i != 14 && n != 8 && kind_of(n) != kind_of(a));
        if let Some(swap) = swap {
            order.swap(14, swap);
        }
    }
    balls.extend(order.into_iter().zip(slots).map(|(n, p)| Ball::at(n, p)));
    balls
}

/// The `place` branch of `poolGame.parseInput`: on the cloth, finite.
pub fn place_intent(x: f64, z: f64) -> Result<Intent, IntentError> {
    let bound = |v: f64, hi: f64| {
        if !v.is_finite() {
            Err(IntentError::NotFinite)
        } else if !(0.0..=hi).contains(&v) {
            Err(IntentError::OutOfRange)
        } else {
            Ok(v)
        }
    };
    Ok(Intent::Place {
        at: Vec2::new(bound(x, TABLE_W)?, bound(z, TABLE_D)?),
    })
}

#[derive(Debug, Clone, PartialEq)]
pub struct Pool {
    /// Shooting order (shuffled at the start).
    pub players: Vec<String>,
    pub turn: usize,
    pub balls: Vec<Ball>,
    /// Each player's group, by index into `players`; `None` while the table is open.
    pub groups: [Option<Group>; 2],
    pub ball_in_hand: bool,
    pub moving: bool,
    pub first_contact: Option<u8>,
    pub potted_this_shot: Vec<u8>,
    pub rail_after_contact: bool,
    pub winner: Option<String>,
    pub done: bool,
    pub event: String,
    pub break_shot: bool,
}

/// Same shape as `GameResult` in `match.ts`; scores in `players` order.
pub use crate::protocol::Outcome;

#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(
    feature = "wire",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct ViewBall {
    pub n: u8,
    pub x: f64,
    pub z: f64,
}

#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(
    feature = "wire",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct View {
    pub players: Vec<String>,
    pub shooter: String,
    #[cfg_attr(feature = "wire", serde(deserialize_with = "crate::games::entries"))]
    pub groups: Vec<(String, Option<Group>)>,
    pub ball_in_hand: bool,
    pub moving: bool,
    pub event: String,
    pub viewer: String,
    pub balls: Vec<ViewBall>,
}

impl Pool {
    /// Exactly two players; the shooting order is shuffled before racking.
    pub fn new(players: [&str; 2], rng: &mut Rng) -> Self {
        let mut order: Vec<String> = players.iter().map(|s| (*s).to_owned()).collect();
        rng.shuffle(&mut order);
        let balls = rack(rng);
        Self {
            players: order,
            turn: 0,
            balls,
            groups: [None, None],
            ball_in_hand: false,
            moving: false,
            first_contact: None,
            potted_this_shot: Vec::new(),
            rail_after_contact: false,
            winner: None,
            done: false,
            event: "break".to_owned(),
            break_shot: true,
        }
    }

    pub fn shooter(&self) -> &str {
        &self.players[self.turn]
    }
    fn opponent(&self) -> &str {
        &self.players[1 - self.turn]
    }
    fn remaining(&self, g: Group) -> usize {
        self.balls
            .iter()
            .filter(|b| !b.potted && kind_of(b.n) == Kind::Object(g))
            .count()
    }
    /// A player's group, by name; `None` for an open table or a non-player.
    pub fn group_of(&self, player: &str) -> Option<Group> {
        let i = self.players.iter().position(|p| p == player)?;
        self.groups[i]
    }

    /// Applies a validated intent for an authenticated player.
    pub fn apply(&mut self, player: &str, intent: Intent) -> Result<(), &'static str> {
        if self.done {
            return Err("round_finished");
        }
        if self.moving {
            return Err("ball_in_motion");
        }
        if self.shooter() != player {
            return Err("wrong_turn");
        }
        match intent {
            Intent::Place { at } => {
                if !self.ball_in_hand {
                    return Err("no_ball_in_hand");
                }
                let off_cloth = at.x < BALL_R
                    || at.x > TABLE_W - BALL_R
                    || at.z < BALL_R
                    || at.z > TABLE_D - BALL_R;
                let on_ball = self
                    .balls
                    .iter()
                    .any(|b| b.n != 0 && !b.potted && b.pos.dist(at) < BALL_R * 2.05);
                let in_pocket = POCKETS.iter().any(|k| k.dist(at) < POCKET_R + BALL_R);
                if off_cloth || on_ball || in_pocket {
                    return Err("illegal_placement");
                }
                self.balls[0].pos = at;
                Ok(())
            }
            Intent::Shot { angle, power } => {
                let speed = power * MAX_SPEED;
                self.balls[0].vel = Vec2::new(js_cos(angle) * speed, js_sin(angle) * speed);
                self.ball_in_hand = false;
                self.moving = true;
                self.first_contact = None;
                self.potted_this_shot.clear();
                self.rail_after_contact = false;
                Ok(())
            }
            _ => Err("invalid_input"),
        }
    }

    /// One frame of physics in `SUBSTEPS` sub-steps; true while anything rolls.
    fn step(&mut self, dt: f64) -> bool {
        let h = dt / f64::from(SUBSTEPS);
        let live: Vec<usize> = (0..self.balls.len())
            .filter(|&i| !self.balls[i].potted)
            .collect();
        for _ in 0..SUBSTEPS {
            for &i in &live {
                let b = &mut self.balls[i];
                if b.potted {
                    continue;
                }
                let sp = b.vel.len();
                if sp > 0.0 {
                    let ns = (sp - FRICTION * h).max(0.0);
                    b.vel.x *= ns / sp;
                    b.vel.z *= ns / sp;
                }
                b.pos.x += b.vel.x * h;
                b.pos.z += b.vel.z * h;
            }
            for (k, &i) in live.iter().enumerate() {
                for &j in &live[k + 1..] {
                    let (left, right) = self.balls.split_at_mut(j);
                    let (a, c) = (&mut left[i], &mut right[0]);
                    if a.potted || c.potted {
                        continue;
                    }
                    let touched = collide_circles(
                        &mut a.pos,
                        &mut a.vel,
                        &mut c.pos,
                        &mut c.vel,
                        BALL_R,
                        BALL_R,
                        BALL_RESTITUTION,
                        1.0,
                        1.0,
                    );
                    if touched && self.first_contact.is_none() && (a.n == 0 || c.n == 0) {
                        self.first_contact = Some(if a.n == 0 { c.n } else { a.n });
                    }
                }
            }
            for &i in &live {
                let b = &mut self.balls[i];
                if b.potted {
                    continue;
                }
                if POCKETS.iter().any(|p| p.dist(b.pos) < POCKET_R) {
                    b.potted = true;
                    b.vel = Vec2::ZERO;
                    self.potted_this_shot.push(b.n);
                    continue;
                }
                let mut rail = false;
                if b.pos.x < BALL_R {
                    b.pos.x = BALL_R;
                    b.vel.x = b.vel.x.abs() * RAIL_RESTITUTION;
                    rail = true;
                }
                if b.pos.x > TABLE_W - BALL_R {
                    b.pos.x = TABLE_W - BALL_R;
                    b.vel.x = -b.vel.x.abs() * RAIL_RESTITUTION;
                    rail = true;
                }
                if b.pos.z < BALL_R {
                    b.pos.z = BALL_R;
                    b.vel.z = b.vel.z.abs() * RAIL_RESTITUTION;
                    rail = true;
                }
                if b.pos.z > TABLE_D - BALL_R {
                    b.pos.z = TABLE_D - BALL_R;
                    b.vel.z = -b.vel.z.abs() * RAIL_RESTITUTION;
                    rail = true;
                }
                if rail && self.first_contact.is_some() {
                    self.rail_after_contact = true;
                }
            }
        }
        let mut moving = false;
        for &i in &live {
            let b = &mut self.balls[i];
            if b.vel.len() < 0.03 {
                b.vel = Vec2::ZERO;
            } else {
                moving = true;
            }
        }
        moving
    }

    /// Applies the rules once every ball has stopped (`resolveShot` in TypeScript).
    pub fn resolve_shot(&mut self) {
        let me = self.shooter().to_owned();
        let mine = self.groups[self.turn];
        let potted = self.potted_this_shot.clone();
        let cue_potted = potted.contains(&0);
        let eight_potted = potted.contains(&8);
        let mut foul = cue_potted;
        match (self.first_contact, mine) {
            (None, _) => foul = true,
            (Some(fc), Some(g)) => {
                let legal_eight = kind_of(fc) == Kind::Eight && self.remaining(g) == 0;
                if kind_of(fc) != Kind::Object(g) && !legal_eight {
                    foul = true;
                }
            }
            (Some(fc), None) => {
                if fc == 8 {
                    foul = true;
                }
            }
        }
        if !foul && potted.is_empty() && !self.rail_after_contact && !self.break_shot {
            foul = true;
        }

        if eight_potted {
            let cleared = mine.is_some_and(|g| self.remaining(g) == 0);
            if self.break_shot && !foul {
                // Eight on the break: re-spot it instead of ending the frame.
                if let Some(eight) = self.balls.iter_mut().find(|b| b.n == 8) {
                    eight.potted = false;
                    eight.pos = Vec2::new(15.0, 5.0);
                }
                self.winner = None;
            } else {
                // Potting the eight early, or with a foul, loses the frame.
                let winner = if cleared && !foul && !self.break_shot {
                    me
                } else {
                    self.opponent().to_owned()
                };
                self.done = true;
                self.event = format!("{winner} wins");
                self.winner = Some(winner);
                return;
            }
        }
        let object_pots: Vec<u8> = potted
            .iter()
            .copied()
            .filter(|&n| n != 0 && n != 8)
            .collect();
        if mine.is_none()
            && !foul
            && !self.break_shot
            && let Some(Kind::Object(g)) = object_pots.first().map(|&n| kind_of(n))
        {
            self.groups[self.turn] = Some(g);
            self.groups[1 - self.turn] = Some(g.other());
        }
        let now_mine = self.groups[self.turn];
        let own_potted = object_pots
            .iter()
            .any(|&n| now_mine.is_none_or(|g| kind_of(n) == Kind::Object(g)));
        if cue_potted {
            let cue = &mut self.balls[0];
            cue.potted = false;
            cue.pos = HEAD;
            cue.vel = Vec2::ZERO;
        }
        if foul {
            self.turn = 1 - self.turn;
            self.ball_in_hand = true;
            // After the swap the shooter is the opponent of the player who fouled.
            self.event = format!("foul by {me}: {} has ball in hand", self.shooter());
        } else if own_potted {
            self.event = format!("{me} continues");
        } else {
            self.turn = 1 - self.turn;
            self.event = format!("{} to shoot", self.shooter());
        }
        self.break_shot = false;
    }

    pub fn tick(&mut self, dt: f64) {
        if !self.moving {
            return;
        }
        if self.step(dt) {
            return;
        }
        self.moving = false;
        self.resolve_shot();
    }

    /// A player left: the frame ends and the other player wins.
    pub fn remove(&mut self, player: &str) {
        if self.done {
            return;
        }
        self.done = true;
        self.winner = self.players.iter().find(|p| *p != player).cloned();
        self.event = format!("{player} left");
    }

    pub fn result(&self) -> Outcome {
        let scores = self
            .players
            .iter()
            .zip(self.groups)
            .map(|(p, g)| {
                let cleared = g.map_or(0, |g| 7 - self.remaining(g));
                let cleared = u32::try_from(cleared).map_or(0.0, f64::from);
                (p.clone(), cleared)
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
        Outcome {
            finished: true,
            winners: self.winner.iter().cloned().collect(),
            scores,
            reason: Some("eight_ball"),
        }
    }

    pub fn view(&self, viewer: &str) -> View {
        View {
            players: self.players.clone(),
            shooter: self.shooter().to_owned(),
            groups: self.players.iter().cloned().zip(self.groups).collect(),
            ball_in_hand: self.ball_in_hand,
            moving: self.moving,
            event: self.event.clone(),
            viewer: viewer.to_owned(),
            balls: self
                .balls
                .iter()
                .filter(|b| !b.potted)
                .map(|b| ViewBall {
                    n: b.n,
                    x: round4(b.pos.x),
                    z: round4(b.pos.z),
                })
                .collect(),
        }
    }
}

const BALL_COLORS: [Rgb; 9] = [
    [0.98, 0.95, 0.85],
    [0.95, 0.8, 0.1],
    [0.1, 0.3, 0.85],
    [0.85, 0.15, 0.1],
    [0.4, 0.15, 0.6],
    [0.95, 0.45, 0.1],
    [0.1, 0.55, 0.25],
    [0.5, 0.1, 0.1],
    [0.05, 0.05, 0.05],
];
const CLOTH: Rgb = [0.1, 0.45, 0.28];
const WOOD: Rgb = [0.4, 0.22, 0.1];
const HOLE: Rgb = [0.02, 0.02, 0.02];
const STRIPE: Rgb = [0.98, 0.95, 0.88];

/// Ball `n`'s colour; a stripe shares its colour with the solid eight below it.
pub fn ball_color(n: u8) -> Rgb {
    let i = usize::from(if n <= 8 { n } else { n - 8 });
    BALL_COLORS[i.min(BALL_COLORS.len() - 1)]
}

/// Where the viewer may put the cue ball: the head spot, or the nearest free place in front of the
/// racked balls. `None` without ball in hand.
pub fn free_spot(v: &View) -> Option<Vec2> {
    if !v.ball_in_hand || v.moving || v.shooter != v.viewer {
        return None;
    }
    let free = |at: &Vec2| {
        let mut others = v.balls.iter().filter(|b| b.n != 0);
        others.all(|b| Vec2::new(b.x, b.z).dist(*at) >= BALL_R * 2.1)
    };
    let steps = (0..8).flat_map(|i| [f64::from(i), -f64::from(i)]);
    let column = |x: f64| steps.clone().map(move |i| Vec2::new(x, HEAD.z + i * 0.6));
    [HEAD.x, 3.0, 7.0, 12.0, 17.0]
        .into_iter()
        .flat_map(column)
        .find(free)
}

/// Same scene as `poolScene` in TypeScript.
pub fn scene(v: &View) -> Scene {
    let mut prims: Vec<Prim> = vec![
        cube(10.0, -0.6, 5.0, 20.0, 1.0, 10.0, CLOTH),
        cube(10.0, -0.3, -0.5, 21.4, 0.6, 1.0, WOOD),
        cube(10.0, -0.3, 10.5, 21.4, 0.6, 1.0, WOOD),
        cube(-0.5, -0.3, 5.0, 1.0, 0.6, 10.0, WOOD),
        cube(20.5, -0.3, 5.0, 1.0, 0.6, 10.0, WOOD),
    ];
    for p in &POCKETS {
        prims.push(cylinder(p.x, -0.08, p.z, POCKET_R * 2.0, 0.04, HOLE));
    }
    for b in &v.balls {
        prims.push(sphere(b.x, BALL_R, b.z, BALL_R * 2.0, ball_color(b.n)));
        if b.n > 8 {
            prims.push(cube(
                b.x,
                BALL_R,
                b.z,
                BALL_R * 2.05,
                BALL_R * 0.7,
                BALL_R * 0.9,
                STRIPE,
            ));
        }
    }
    let focus = v
        .balls
        .iter()
        .find(|b| b.n == 0)
        .map_or([10.0, 0.0, 5.0], |c| [c.x, 0.0, c.z]);
    let you = if v.shooter == v.viewer { " (you)" } else { "" };
    let group = v
        .groups
        .iter()
        .find(|(p, _)| *p == v.viewer)
        .and_then(|(_, g)| *g)
        .map_or("open table", Group::as_str);
    let status = if v.ball_in_hand && v.shooter == v.viewer {
        "Ball in hand: click the cloth to place, then shoot".to_owned()
    } else {
        v.event.clone()
    };
    Scene {
        prims,
        focus,
        zoom: 15.0,
        hud: vec![
            format!("Shooter: {}{you}", v.shooter),
            if v.players.contains(&v.viewer) {
                format!("Your group: {group}")
            } else {
                "Spectating".to_owned()
            },
            status,
        ],
    }
}
