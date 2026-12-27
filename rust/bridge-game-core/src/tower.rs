//! Tower Chaos 3D — port of `games/tower.ts` (crane, falling blocks, stability, turns, scene).
//!
//! Players take turns dropping blocks from a swinging crane. The crane position
//! comes from the server clock (clients only press "drop"), blocks fall under
//! gravity, and every landing runs a static-stability check: the centre of mass
//! of everything above a block must lie over that block. A miss or a collapse
//! costs a life; the last player with lives wins.

use crate::kit::{Rng, js_sin, js_to_fixed, round4};
use crate::protocol::Intent;
use crate::scene::{Prim, Rgb, Scene, color_for, cube, cylinder};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Block {
    pub x: f64,
    pub w: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Landing {
    Ok,
    Miss,
    Collapse,
}

impl Landing {
    pub fn as_str(self) -> &'static str {
        match self {
            Landing::Ok => "ok",
            Landing::Miss => "miss",
            Landing::Collapse => "collapse",
        }
    }
}

/// `Miss` if the block does not rest on the top, `Collapse` if the stack topples.
/// `stack` must be non-empty (it always holds the base).
pub fn land_block(stack: &[Block], block: Block) -> Landing {
    let Some(top) = stack.last() else {
        return Landing::Miss;
    };
    let overlap = (top.x + top.w / 2.0).min(block.x + block.w / 2.0)
        - (top.x - top.w / 2.0).max(block.x - block.w / 2.0);
    if overlap <= 0.05 {
        return Landing::Miss;
    }
    let mut all = stack.to_vec();
    all.push(block);
    for k in (1..all.len()).rev() {
        let (mut mass, mut moment) = (0.0, 0.0);
        for b in &all[k..] {
            mass += b.w;
            moment += b.w * b.x;
        }
        let com = moment / mass;
        let support = all[k - 1];
        if com < support.x - support.w / 2.0 || com > support.x + support.w / 2.0 {
            return Landing::Collapse;
        }
    }
    Landing::Ok
}

pub const BLOCK_H: f64 = 0.8;
pub const BASE_W: f64 = 4.0;
pub const GRAVITY: f64 = 20.0;
pub const DROP_HEIGHT: f64 = 6.0;
pub const TURN_SECONDS: f64 = 8.0;
const LIVES: i32 = 3;
pub const WIN_HEIGHT: usize = 30;

/// A block in the stack (or the base, whose owner is empty).
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(
    feature = "wire",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct Placed {
    pub x: f64,
    pub w: f64,
    pub owner: String,
    /// With rigid bodies (`tower_physics`): the centre's height, and the tilt in radians. Without them
    /// a block sits upright at its level, and neither is sent.
    pub y: Option<f64>,
    pub a: Option<f64>,
}

impl Placed {
    fn block(&self) -> Block {
        Block {
            x: self.x,
            w: self.w,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Falling {
    pub x: f64,
    pub w: f64,
    pub y: f64,
    pub vy: f64,
    pub owner: String,
}

#[derive(Debug, Clone)]
pub struct Tower {
    /// Turn order (shuffled at the start).
    pub order: Vec<String>,
    pub turn: usize,
    /// Lives and blocks placed, by index into `order`.
    pub lives: Vec<i32>,
    pub placed: Vec<u32>,
    pub stack: Vec<Placed>,
    pub time: f64,
    pub turn_time: f64,
    pub falling: Option<Falling>,
    pub next_width: f64,
    pub event: String,
    pub done: bool,
    /// The match's random stream: block widths keep drawing from it.
    pub rng: Rng,
}

/// Same shape as `GameResult` in `match.ts`; scores in `order`.
pub use crate::protocol::Outcome;

#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(
    feature = "wire",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct ViewFalling {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub owner: String,
    /// The tilt in radians, with rigid bodies only.
    pub a: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "wire", derive(serde::Deserialize), serde(from = "WireView"))]
pub struct View {
    pub order: Vec<String>,
    pub turn: String,
    pub lives: Vec<i32>,
    pub placed: Vec<u32>,
    pub viewer: String,
    pub event: String,
    pub crane: f64,
    pub next_width: f64,
    pub time_left: f64,
    pub stack: Vec<Placed>,
    pub falling: Option<ViewFalling>,
}

/// A count as a float (stack heights are tiny; exact in f64).
fn count(n: usize) -> f64 {
    u32::try_from(n).map_or(f64::MAX, f64::from)
}

impl Tower {
    /// Takes the match RNG by value: the game keeps drawing block widths from it.
    pub fn new(players: &[&str], mut rng: Rng) -> Self {
        let mut order: Vec<String> = players.iter().map(|s| (*s).to_owned()).collect();
        rng.shuffle(&mut order);
        let n = order.len();
        Self {
            order,
            turn: 0,
            lives: vec![LIVES; n],
            placed: vec![0; n],
            stack: vec![Placed {
                x: 0.0,
                w: BASE_W,
                owner: String::new(),
                y: None,
                a: None,
            }],
            time: 0.0,
            turn_time: 0.0,
            falling: None,
            next_width: 3.2,
            event: "build!".to_owned(),
            done: false,
            rng,
        }
    }

    /// Where the crane hangs now: it swings faster and wider as the tower grows.
    pub fn crane_x(&self) -> f64 {
        let level = count(self.stack.len());
        let speed = 1.1 + level * 0.07;
        let amp = 3.5 + (level * 0.08).min(2.0);
        js_sin(self.time * speed) * amp
    }

    pub(crate) fn index_of(&self, player: &str) -> Option<usize> {
        self.order.iter().position(|p| p == player)
    }

    pub(crate) fn alive(&self) -> usize {
        self.lives.iter().filter(|&&l| l > 0).count()
    }

    pub(crate) fn advance_turn(&mut self) {
        let n = self.order.len();
        for i in 1..=n {
            let idx = (self.turn + i) % n;
            if self.lives[idx] > 0 {
                self.turn = idx;
                break;
            }
        }
        self.turn_time = 0.0;
        let width = 3.2 - count(self.stack.len()) * 0.04 + self.rng.range(-0.3, 0.3);
        self.next_width = width.max(1.4);
    }

    fn drop_block(&mut self, owner: String) {
        self.falling = Some(Falling {
            x: self.crane_x(),
            w: self.next_width,
            y: count(self.stack.len()) * BLOCK_H + DROP_HEIGHT,
            vy: 0.0,
            owner,
        });
    }

    /// Applies a validated intent for an authenticated player.
    pub fn apply(&mut self, player: &str, intent: Intent) -> Result<(), &'static str> {
        if !matches!(intent, Intent::Drop) {
            return Err("invalid_input");
        }
        if self.done {
            return Err("round_finished");
        }
        if self.falling.is_some() {
            return Err("block_in_motion");
        }
        if self.order[self.turn] != player {
            return Err("wrong_turn");
        }
        self.drop_block(player.to_owned());
        Ok(())
    }

    pub fn tick(&mut self, dt: f64) {
        if self.done {
            return;
        }
        self.time += dt;
        let landing_y = count(self.stack.len()) * BLOCK_H;
        let Some(f) = self.falling.as_mut() else {
            self.turn_time += dt;
            // Stalling is not allowed: the crane releases automatically.
            if self.turn_time >= TURN_SECONDS {
                let owner = self.order[self.turn].clone();
                self.drop_block(owner);
            }
            return;
        };
        f.vy += GRAVITY * dt;
        f.y -= f.vy * dt;
        if f.y > landing_y {
            return;
        }
        let Some(f) = self.falling.take() else {
            return;
        };
        let stack: Vec<Block> = self.stack.iter().map(Placed::block).collect();
        let outcome = land_block(&stack, Block { x: f.x, w: f.w });
        let owner = self.index_of(&f.owner);
        if outcome == Landing::Ok {
            self.stack.push(Placed {
                x: f.x,
                w: f.w,
                owner: f.owner.clone(),
                y: None,
                a: None,
            });
            if let Some(i) = owner {
                self.placed[i] += 1;
            }
            self.event = format!("{} placed block {}", f.owner, self.stack.len() - 1);
        } else {
            if let Some(i) = owner {
                self.lives[i] -= 1;
            }
            self.event = if outcome == Landing::Miss {
                format!("{} missed the tower", f.owner)
            } else {
                format!("{} toppled the tower!", f.owner)
            };
            if outcome == Landing::Collapse {
                self.stack.truncate(1);
            }
        }
        if self.alive() <= 1 || self.stack.len() > WIN_HEIGHT {
            self.done = true;
            return;
        }
        self.advance_turn();
    }

    /// A player left: out of lives; their falling block vanishes; the turn moves on.
    pub fn remove(&mut self, player: &str) {
        if let Some(i) = self.index_of(player) {
            self.lives[i] = 0;
        }
        if self.falling.as_ref().is_some_and(|f| f.owner == player) {
            self.falling = None;
        }
        if self.order[self.turn] == player && !self.done {
            self.advance_turn();
        }
        if self.alive() <= 1 {
            self.done = true;
        }
    }

    pub fn result(&self) -> Outcome {
        let scores = self
            .order
            .iter()
            .zip(&self.placed)
            .map(|(p, &n)| (p.clone(), f64::from(n)))
            .collect();
        if !self.done {
            return Outcome {
                finished: false,
                winners: Vec::new(),
                scores,
                reason: None,
            };
        }
        let survivors: Vec<usize> = (0..self.order.len())
            .filter(|&i| self.lives[i] > 0)
            .collect();
        let pool: Vec<usize> = if survivors.is_empty() {
            (0..self.order.len()).collect()
        } else {
            survivors.clone()
        };
        let best = pool.iter().map(|&i| self.placed[i]).max().unwrap_or(0);
        let winners = if survivors.len() == 1 {
            survivors
        } else {
            pool.into_iter()
                .filter(|&i| self.placed[i] == best)
                .collect()
        };
        Outcome {
            finished: true,
            winners: winners.into_iter().map(|i| self.order[i].clone()).collect(),
            scores,
            reason: Some("last_builder"),
        }
    }

    pub fn view(&self, viewer: &str) -> View {
        View {
            order: self.order.clone(),
            turn: self.order[self.turn].clone(),
            lives: self.lives.clone(),
            placed: self.placed.clone(),
            viewer: viewer.to_owned(),
            event: self.event.clone(),
            crane: round4(self.crane_x()),
            next_width: round4(self.next_width),
            time_left: round4((TURN_SECONDS - self.turn_time).max(0.0)),
            stack: self
                .stack
                .iter()
                .map(|b| Placed {
                    x: round4(b.x),
                    w: round4(b.w),
                    owner: b.owner.clone(),
                    y: b.y.map(round4),
                    a: b.a.map(round4),
                })
                .collect(),
            falling: self.falling.as_ref().map(|f| ViewFalling {
                x: round4(f.x),
                y: round4(f.y),
                w: round4(f.w),
                owner: f.owner.clone(),
                a: None,
            }),
        }
    }
}

const GROUND: Rgb = [0.35, 0.4, 0.5];
const BASE: Rgb = [0.4, 0.4, 0.45];
const BEAM: Rgb = [0.95, 0.75, 0.1];
const CABLE: Rgb = [0.2, 0.2, 0.2];

/// A view as TypeScript sends it: lives and blocks by player.
#[cfg(feature = "wire")]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireView {
    order: Vec<String>,
    turn: String,
    lives: std::collections::BTreeMap<String, i32>,
    placed: std::collections::BTreeMap<String, u32>,
    viewer: String,
    event: String,
    crane: f64,
    next_width: f64,
    time_left: f64,
    stack: Vec<Placed>,
    falling: Option<ViewFalling>,
}

#[cfg(feature = "wire")]
impl From<WireView> for View {
    fn from(v: WireView) -> Self {
        let lives = v.order.iter();
        let lives = lives.map(|p| v.lives.get(p).copied().unwrap_or(0).min(LIVES));
        let placed = v.order.iter();
        let placed = placed.map(|p| v.placed.get(p).copied().unwrap_or(0));
        Self {
            lives: lives.collect(),
            placed: placed.collect(),
            order: v.order,
            turn: v.turn,
            viewer: v.viewer,
            event: v.event,
            crane: v.crane,
            next_width: v.next_width,
            time_left: v.time_left,
            stack: v.stack,
            falling: v.falling,
        }
    }
}

/// Same scene as `towerScene` in TypeScript.
pub fn scene(v: &View) -> Scene {
    let colour_of = |owner: &str| color_for(v.order.iter().position(|p| p == owner).unwrap_or(0));
    let mut prims: Vec<Prim> = vec![cube(0.0, -0.25, 0.0, 16.0, 0.5, 8.0, GROUND)];
    for (i, b) in v.stack.iter().enumerate() {
        let c = if i == 0 { BASE } else { colour_of(&b.owner) };
        let y = b.y.unwrap_or(count(i) * BLOCK_H + BLOCK_H / 2.0);
        let mut block = cube(b.x, y, 0.0, b.w, BLOCK_H, 2.4, c);
        block.t = b.a.unwrap_or(0.0);
        prims.push(block);
    }
    let top = count(v.stack.len()) * BLOCK_H;
    let crane_y = top + DROP_HEIGHT + 1.2;
    prims.push(cube(0.0, crane_y + 0.6, 0.0, 12.0, 0.25, 0.4, BEAM));
    prims.push(cylinder(v.crane, crane_y, 0.0, 0.12, 1.2, CABLE));
    prims.push(match &v.falling {
        Some(f) => Prim {
            t: f.a.unwrap_or(0.0),
            ..cube(
                f.x,
                f.y + BLOCK_H / 2.0,
                0.0,
                f.w,
                BLOCK_H,
                2.4,
                colour_of(&f.owner),
            )
        },
        None => cube(
            v.crane,
            crane_y - 1.0,
            0.0,
            v.next_width,
            BLOCK_H,
            2.4,
            colour_of(&v.turn),
        ),
    });
    let lives = v
        .order
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let you = if *p == v.viewer { " (you)" } else { "" };
            let hearts = "♥".repeat(usize::try_from(v.lives[i].max(0)).unwrap_or(0));
            format!("{p}{you}: {hearts} {}", v.placed[i])
        })
        .collect::<Vec<_>>()
        .join(" · ");
    let who = if v.turn == v.viewer {
        format!("your drop ({} s)", js_to_fixed(v.time_left, 1))
    } else {
        format!("{} is dropping", v.turn)
    };
    Scene {
        prims,
        focus: [0.0, top * 0.8, 0.0],
        zoom: 16.0 + top * 0.3,
        hud: vec![
            format!("Height {} — {who}", v.stack.len() - 1),
            lives,
            v.event.clone(),
        ],
    }
}
