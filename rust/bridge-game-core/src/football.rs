//! Mini Football — port of `games/football.ts` (rules, physics, view, scene).
//!
//! Two balanced teams, player and ball physics, dribbling by contact, kicks with
//! a cooldown and a reach check, goals, kickoff resets and a match clock.

use crate::kit::{
    Bounds, Rng, Vec2, collide_circles, contain_circle, js_atan2, js_to_fixed, round4, steer,
};
use crate::protocol::Intent;
use crate::scene::{Prim, Rgb, Scene, avatar, cube, sphere};
use std::f64::consts::PI;

pub const HALF_W: f64 = 15.0;
pub const HALF_D: f64 = 9.0;
pub const GOAL_HALF: f64 = 2.5;
pub const GOAL_DEPTH: f64 = 1.6;
const PLAYER_R: f64 = 0.6;
const BALL_R: f64 = 0.35;
const RUN: f64 = 6.5;
const ACCEL: f64 = 30.0;
const BALL_FRICTION: f64 = 4.0;
const KICK_SPEED: f64 = 15.0;
pub const KICK_REACH: f64 = PLAYER_R + BALL_R + 0.45;
const KICK_COOLDOWN: f64 = 0.4;
pub const MATCH_SECONDS: f64 = 180.0;
const KICKOFF_PAUSE: f64 = 2.0;

const TEAM_NAMES: [&str; 2] = ["Blue", "Orange"];

#[derive(Debug, Clone, PartialEq)]
pub struct Player {
    pub id: String,
    /// 0 = Blue (attacks +x), 1 = Orange (attacks -x).
    pub team: usize,
    pub pos: Vec2,
    pub vel: Vec2,
    pub dir: Vec2,
    pub action: bool,
    pub facing: f64,
    pub cooldown: f64,
    pub goals: u32,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Ball {
    pub pos: Vec2,
    pub vel: Vec2,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Football {
    pub players: Vec<Player>,
    pub ball: Ball,
    pub score: [u32; 2],
    pub clock: f64,
    pub pause: f64,
    pub last_touch: Option<String>,
    pub event: String,
    pub done: bool,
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
    pub x: f64,
    pub z: f64,
    pub f: f64,
    pub goals: u32,
}

#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(
    feature = "wire",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct View {
    pub viewer: String,
    pub score: [u32; 2],
    pub clock: f64,
    pub event: String,
    pub pause: f64,
    pub ball: Vec2,
    pub players: Vec<ViewPlayer>,
}

const PLAYER_AREA: Bounds = Bounds {
    min_x: -HALF_W - 1.0,
    min_z: -HALF_D,
    max_x: HALF_W + 1.0,
    max_z: HALF_D,
};
const GOAL_MOUTH: Bounds = Bounds {
    min_x: -HALF_W - GOAL_DEPTH,
    min_z: -HALF_D,
    max_x: HALF_W + GOAL_DEPTH,
    max_z: HALF_D,
};
const PITCH: Bounds = Bounds {
    min_x: -HALF_W,
    min_z: -HALF_D,
    max_x: HALF_W,
    max_z: HALF_D,
};

impl Football {
    pub fn new(players: &[&str], rng: &mut Rng) -> Self {
        let mut order: Vec<String> = players.iter().map(|s| (*s).to_owned()).collect();
        rng.shuffle(&mut order);
        let players = order
            .into_iter()
            .enumerate()
            .map(|(i, id)| Player {
                id,
                team: i % 2,
                pos: Vec2::ZERO,
                vel: Vec2::ZERO,
                dir: Vec2::ZERO,
                action: false,
                facing: 0.0,
                cooldown: 0.0,
                goals: 0,
            })
            .collect();
        let mut s = Self {
            players,
            ball: Ball {
                pos: Vec2::ZERO,
                vel: Vec2::ZERO,
            },
            score: [0, 0],
            clock: 0.0,
            pause: 0.0,
            last_touch: None,
            event: "kick-off".to_owned(),
            done: false,
        };
        s.kickoff();
        s
    }

    /// Ball to the centre spot, each team lined up in its own half, then a short pause.
    fn kickoff(&mut self) {
        self.ball = Ball {
            pos: Vec2::ZERO,
            vel: Vec2::ZERO,
        };
        let mut per_team = [0u32; 2];
        for p in &mut self.players {
            let i = per_team[p.team];
            per_team[p.team] += 1;
            let side = if p.team == 0 { -1.0 } else { 1.0 };
            p.pos = Vec2::new(
                side * (4.0 + f64::from(i / 3) * 4.0),
                (f64::from(i % 3) - 1.0) * 4.0,
            );
            p.vel = Vec2::ZERO;
            p.facing = if p.team == 0 { 0.0 } else { PI };
        }
        self.pause = KICKOFF_PAUSE;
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
        self.step(dt);
        if self.clock >= MATCH_SECONDS {
            self.done = true;
        }
    }

    /// `stepFootball` in TypeScript.
    fn step(&mut self, dt: f64) {
        if self.pause > 0.0 {
            self.pause -= dt;
            return;
        }
        self.clock += dt;
        for p in &mut self.players {
            p.cooldown = (p.cooldown - dt).max(0.0);
            steer(&mut p.vel, p.dir, RUN, ACCEL, dt);
            if p.dir.len() > 0.1 {
                p.facing = js_atan2(p.dir.z, p.dir.x);
            }
            p.pos.x += p.vel.x * dt;
            p.pos.z += p.vel.z * dt;
            contain_circle(&mut p.pos, &mut p.vel, PLAYER_R, PLAYER_AREA, 0.0);
            if p.action && p.cooldown == 0.0 && p.pos.dist(self.ball.pos) <= KICK_REACH {
                let dir = if p.dir.len() > 0.2 {
                    p.dir.norm()
                } else {
                    (self.ball.pos - p.pos).norm()
                };
                self.ball.vel = Vec2::new(dir.x * KICK_SPEED, dir.z * KICK_SPEED);
                p.cooldown = KICK_COOLDOWN;
                self.last_touch = Some(p.id.clone());
            }
        }
        for i in 0..self.players.len() {
            for j in (i + 1)..self.players.len() {
                let (left, right) = self.players.split_at_mut(j);
                let (a, b) = (&mut left[i], &mut right[0]);
                collide_circles(
                    &mut a.pos, &mut a.vel, &mut b.pos, &mut b.vel, PLAYER_R, PLAYER_R, 0.2, 1.0,
                    1.0,
                );
            }
            let p = &mut self.players[i];
            if collide_circles(
                &mut p.pos,
                &mut p.vel,
                &mut self.ball.pos,
                &mut self.ball.vel,
                PLAYER_R,
                BALL_R,
                0.5,
                6.0,
                1.0,
            ) {
                self.last_touch = Some(p.id.clone());
            }
        }
        let b = &mut self.ball;
        let sp = b.vel.len();
        if sp > 0.0 {
            let k = (sp - BALL_FRICTION * dt).max(0.0) / sp;
            b.vel.x *= k;
            b.vel.z *= k;
        }
        b.pos.x += b.vel.x * dt;
        b.pos.z += b.vel.z * dt;
        let in_mouth = b.pos.z.abs() < GOAL_HALF - BALL_R;
        if b.pos.x.abs() > HALF_W + BALL_R && in_mouth {
            let scoring = if b.pos.x > 0.0 { 0 } else { 1 };
            self.score[scoring] += 1;
            let scorer = self
                .players
                .iter_mut()
                .find(|p| self.last_touch.as_deref() == Some(p.id.as_str()));
            let by = match scorer {
                Some(p) => {
                    if p.team == scoring {
                        p.goals += 1;
                    }
                    format!(" ({})", p.id)
                }
                None => String::new(),
            };
            self.event = format!("GOAL for {}{by}", TEAM_NAMES[scoring]);
            self.kickoff();
            return;
        }
        // The goal mouth is open; everywhere else the touchlines and byelines rebound the ball.
        if in_mouth {
            contain_circle(&mut b.pos, &mut b.vel, BALL_R, GOAL_MOUTH, 0.4);
        } else {
            contain_circle(&mut b.pos, &mut b.vel, BALL_R, PITCH, 0.7);
        }
    }

    /// A player left: the match ends early once a whole team has gone.
    pub fn remove(&mut self, player: &str) {
        self.players.retain(|p| p.id != player);
        if !self.team_present(0) || !self.team_present(1) {
            self.done = true;
        }
    }

    fn team_present(&self, team: usize) -> bool {
        self.players.iter().any(|p| p.team == team)
    }

    pub fn result(&self) -> Outcome {
        let scores = self
            .players
            .iter()
            .map(|p| {
                let team_goals = f64::from(self.score[p.team]);
                (p.id.clone(), team_goals * 10.0 + f64::from(p.goals))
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
        let [blue, orange] = self.score;
        let mut win = match blue.cmp(&orange) {
            std::cmp::Ordering::Greater => Some(0),
            std::cmp::Ordering::Less => Some(1),
            std::cmp::Ordering::Equal => None,
        };
        match (self.team_present(0), self.team_present(1)) {
            (false, true) => win = Some(1),
            (true, false) => win = Some(0),
            _ => {}
        }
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
            reason: Some(if win.is_some() { "goals" } else { "draw" }),
        }
    }

    /// Football hides nothing: every viewer gets the whole pitch.
    pub fn view(&self, viewer: &str) -> View {
        View {
            viewer: viewer.to_owned(),
            score: self.score,
            clock: round4(self.clock),
            event: self.event.clone(),
            pause: round4(self.pause.max(0.0)),
            ball: Vec2::new(round4(self.ball.pos.x), round4(self.ball.pos.z)),
            players: self
                .players
                .iter()
                .map(|p| ViewPlayer {
                    id: p.id.clone(),
                    team: p.team,
                    x: round4(p.pos.x),
                    z: round4(p.pos.z),
                    f: round4(p.facing),
                    goals: p.goals,
                })
                .collect(),
        }
    }
}

const GRASS: Rgb = [0.2, 0.55, 0.25];
const LINE: Rgb = [0.95, 0.95, 0.95];
const NET: Rgb = [0.85, 0.85, 0.85];
const BALL: Rgb = [0.97, 0.97, 0.97];
const TEAM_COLOURS: [Rgb; 2] = [[0.25, 0.5, 0.95], [0.98, 0.55, 0.15]];

/// Same scene as `footballScene` in TypeScript.
pub fn scene(v: &View) -> Scene {
    let mut prims: Vec<Prim> = vec![
        cube(
            0.0,
            -0.1,
            0.0,
            HALF_W * 2.0 + 4.0,
            0.2,
            HALF_D * 2.0 + 4.0,
            GRASS,
        ),
        cube(0.0, 0.01, 0.0, 0.15, 0.02, HALF_D * 2.0, LINE),
    ];
    for side in [-1.0, 1.0] {
        let post_x = side * (HALF_W + GOAL_DEPTH / 2.0);
        prims.extend([
            cube(post_x, 1.0, -GOAL_HALF, GOAL_DEPTH, 2.0, 0.15, LINE),
            cube(post_x, 1.0, GOAL_HALF, GOAL_DEPTH, 2.0, 0.15, LINE),
            cube(
                side * (HALF_W + GOAL_DEPTH),
                1.0,
                0.0,
                0.15,
                2.0,
                GOAL_HALF * 2.0,
                NET,
            ),
        ]);
    }
    prims.push(sphere(v.ball.x, BALL_R, v.ball.z, BALL_R * 2.0, BALL));
    let mut focus = [v.ball.x, 0.0, v.ball.z];
    for p in &v.players {
        prims.extend(avatar(p.x, 0.0, p.z, p.f, TEAM_COLOURS[p.team], false));
        if p.id == v.viewer {
            focus = [(p.x + v.ball.x) / 2.0, 0.0, (p.z + v.ball.z) / 2.0];
        }
    }
    let me = v.players.iter().find(|p| p.id == v.viewer);
    let left = (MATCH_SECONDS - v.clock).max(0.0);
    Scene {
        prims,
        focus,
        zoom: 20.0,
        hud: vec![
            format!(
                "Blue {} – {} Orange · {}:{:02}",
                v.score[0],
                v.score[1],
                (left / 60.0).floor(),
                (left % 60.0).floor()
            ),
            me.map_or_else(
                || "Spectating".to_owned(),
                |p| format!("You play for {} · goals {}", TEAM_NAMES[p.team], p.goals),
            ),
            if v.pause > 0.0 {
                format!("{} — restart in {} s", v.event, js_to_fixed(v.pause, 1))
            } else {
                v.event.clone()
            },
        ],
    }
}
