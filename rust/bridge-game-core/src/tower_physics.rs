//! Tower Chaos with rigid bodies (ADR-0019, feature `rapier`).
//!
//! The rules of [`Tower`] — turns, the swinging crane, widths, lives, winning height — with one
//! difference: a block is not judged by a static centre-of-mass check when it lands. It falls
//! as a body under gravity onto bodies, may slide, tip, or knock the tower down, and is judged
//! once everything has come to rest. A block that ends on the floor beside the base missed; if
//! any block that stood before falls, the tower collapsed, as in the TypeScript rules (a life
//! is lost and the tower is back to its base).
//!
//! Rapier runs with `enhanced-determinism` in f64: the same inputs give the same bits on every
//! processor and in WebAssembly. `tests/tower_physics.rs` and the server's engine test hold the
//! same recorded match to that.

use rapier2d_f64::prelude::*;

use crate::kit::{js_cos, js_sin, round4};
use crate::protocol::Intent;
use crate::tower::{
    BASE_W, BLOCK_H, DROP_HEIGHT, GRAVITY, Outcome, Placed, TURN_SECONDS, Tower, View, ViewFalling,
    WIN_HEIGHT,
};

/// Physics steps in one tick of the match (50 ms): 12.5 ms each.
const SUBSTEPS: u32 = 4;
/// Everything has to be this calm (m/s, rad/s) for this long before a drop is judged…
const CALM_SPEED: f64 = 0.05;
const CALM_SECONDS: f64 = 0.4;
/// …or a drop is judged after this long in any case.
const MAX_SETTLE_SECONDS: f64 = 6.0;
const FRICTION: f64 = 0.9;
/// A body whose lowest corner is this low touches the floor: it is not on the tower, however it leans.
const ON_FLOOR: f64 = BLOCK_H / 2.0;

#[derive(Debug, Clone, Copy, PartialEq)]
struct Pose {
    x: f64,
    y: f64,
    a: f64,
    vx: f64,
    vy: f64,
    w: f64,
}

/// One block in the world: its body and what it is.
#[derive(Debug, Clone)]
struct Body {
    handle: RigidBodyHandle,
    width: f64,
    owner: String,
}

pub struct TowerPhysics {
    /// Turns, crane, lives and blocks placed. Its `stack` holds the base and every block that
    /// stood when its drop was judged, for the levels the crane and the widths depend on.
    pub rules: Tower,
    world: PhysicsWorld,
    standing: Vec<Body>,
    falling: Option<Body>,
    settling: f64,
    calm: f64,
}

impl std::fmt::Debug for TowerPhysics {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TowerPhysics")
            .field("rules", &self.rules)
            .field("standing", &self.standing)
            .field("falling", &self.falling)
            .finish_non_exhaustive()
    }
}

impl Clone for TowerPhysics {
    /// A copy rebuilt from where every body is and how it moves. Contact memory and sleep are
    /// not copied, so a copy that is stepped on may part from the original by tiny amounts; the
    /// server never copies a match.
    fn clone(&self) -> Self {
        let mut copy = TowerPhysics::empty(self.rules.clone());
        let pose = |b: &Body| self.pose(b.handle);
        copy.standing = self
            .standing
            .iter()
            .map(|b| copy.add(pose(b), b.width, b.owner.clone()))
            .collect();
        copy.falling = self
            .falling
            .as_ref()
            .map(|b| copy.add(pose(b), b.width, b.owner.clone()));
        copy.settling = self.settling;
        copy.calm = self.calm;
        copy
    }
}

impl TowerPhysics {
    fn empty(rules: Tower) -> Self {
        let mut world = PhysicsWorld {
            gravity: Vector::new(0.0, -GRAVITY),
            ..PhysicsWorld::default()
        };
        world.integration_parameters.dt = 0.05 / f64::from(SUBSTEPS);
        // The floor, wide enough that nothing falls past it, and the base the tower stands on.
        world.insert(
            RigidBodyBuilder::fixed().translation(Vector::new(0.0, -0.5)),
            ColliderBuilder::cuboid(40.0, 0.5).friction(FRICTION),
        );
        world.insert(
            RigidBodyBuilder::fixed().translation(Vector::new(0.0, BLOCK_H / 2.0)),
            ColliderBuilder::cuboid(BASE_W / 2.0, BLOCK_H / 2.0).friction(FRICTION),
        );
        Self {
            rules,
            world,
            standing: Vec::new(),
            falling: None,
            settling: 0.0,
            calm: 0.0,
        }
    }

    /// Same start as [`Tower::new`]: the same order and widths from the same seed.
    pub fn new(rules: Tower) -> Self {
        Self::empty(rules)
    }

    fn add(&mut self, p: Pose, width: f64, owner: String) -> Body {
        let (handle, _) = self.world.insert(
            RigidBodyBuilder::dynamic()
                .translation(Vector::new(p.x, p.y))
                .rotation(p.a)
                .linvel(Vector::new(p.vx, p.vy))
                .angvel(p.w),
            ColliderBuilder::cuboid(width / 2.0, BLOCK_H / 2.0)
                .friction(FRICTION)
                .restitution(0.0)
                .density(1.0),
        );
        Body {
            handle,
            width,
            owner,
        }
    }

    fn pose(&self, handle: RigidBodyHandle) -> Pose {
        let b = &self.world.bodies[handle];
        let t = b.translation();
        let v = b.linvel();
        Pose {
            x: t.x,
            y: t.y,
            a: b.rotation().angle(),
            vx: v.x,
            vy: v.y,
            w: b.angvel(),
        }
    }

    fn level(&self) -> f64 {
        f64::from(u32::try_from(self.rules.stack.len()).unwrap_or(u32::MAX))
    }

    fn drop_block(&mut self, owner: String) {
        let at = Pose {
            x: self.rules.crane_x(),
            y: self.level() * BLOCK_H + DROP_HEIGHT + BLOCK_H / 2.0,
            a: 0.0,
            vx: 0.0,
            vy: 0.0,
            w: 0.0,
        };
        let width = self.rules.next_width;
        self.falling = Some(self.add(at, width, owner));
        self.settling = 0.0;
        self.calm = 0.0;
    }

    pub fn apply(&mut self, player: &str, intent: Intent) -> Result<(), &'static str> {
        if !matches!(intent, Intent::Drop) {
            return Err("invalid_input");
        }
        if self.rules.done {
            return Err("round_finished");
        }
        if self.falling.is_some() {
            return Err("block_in_motion");
        }
        if self.rules.order[self.rules.turn] != player {
            return Err("wrong_turn");
        }
        self.drop_block(player.to_owned());
        Ok(())
    }

    pub fn tick(&mut self, dt: f64) {
        if self.rules.done {
            return;
        }
        self.rules.time += dt;
        if self.falling.is_none() {
            self.rules.turn_time += dt;
            // Stalling is not allowed: the crane releases automatically.
            if self.rules.turn_time >= TURN_SECONDS {
                let owner = self.rules.order[self.rules.turn].clone();
                self.drop_block(owner);
            }
            return;
        }
        let substeps = SUBSTEPS.max(1);
        self.world.integration_parameters.dt = dt / f64::from(substeps);
        for _ in 0..substeps {
            self.world.step();
        }
        self.settling += dt;
        let moving = self.standing.iter().chain(&self.falling).any(|b| {
            let p = self.pose(b.handle);
            p.vx * p.vx + p.vy * p.vy > CALM_SPEED * CALM_SPEED || p.w.abs() > CALM_SPEED
        });
        self.calm = if moving { 0.0 } else { self.calm + dt };
        if self.calm >= CALM_SECONDS || self.settling >= MAX_SETTLE_SECONDS {
            self.judge();
        }
    }

    fn on_floor(&self, b: &Body) -> bool {
        let p = self.pose(b.handle);
        // The crate's own sine and cosine: the platform's may differ in the last bit.
        let reach = js_sin(p.a).abs() * b.width / 2.0 + js_cos(p.a).abs() * BLOCK_H / 2.0;
        p.y - reach < ON_FLOOR
    }

    /// Everything is at rest (or has had time enough): did the block stay, miss, or bring the tower down?
    fn judge(&mut self) {
        let Some(dropped) = self.falling.take() else {
            return;
        };
        let owner = self.rules.index_of(&dropped.owner);
        let toppled = self.standing.iter().any(|b| self.on_floor(b));
        let missed = self.on_floor(&dropped);
        if !toppled && !missed {
            let p = self.pose(dropped.handle);
            self.rules.stack.push(Placed {
                x: p.x,
                w: dropped.width,
                owner: dropped.owner.clone(),
                y: Some(p.y),
                a: Some(p.a),
            });
            if let Some(i) = owner {
                self.rules.placed[i] += 1;
            }
            self.rules.event = format!(
                "{} placed block {}",
                dropped.owner,
                self.rules.stack.len() - 1
            );
            self.standing.push(dropped);
        } else {
            if let Some(i) = owner {
                self.rules.lives[i] -= 1;
            }
            self.world.remove_body(dropped.handle);
            if toppled {
                self.rules.event = format!("{} toppled the tower!", dropped.owner);
                for b in std::mem::take(&mut self.standing) {
                    self.world.remove_body(b.handle);
                }
                self.rules.stack.truncate(1);
            } else {
                self.rules.event = format!("{} missed the tower", dropped.owner);
            }
        }
        if self.rules.alive() <= 1 || self.rules.stack.len() > WIN_HEIGHT {
            self.rules.done = true;
            return;
        }
        self.rules.advance_turn();
    }

    /// A player left: out of lives; their falling block is taken away; the turn moves on.
    pub fn remove(&mut self, player: &str) {
        if self.falling.as_ref().is_some_and(|b| b.owner == player)
            && let Some(b) = self.falling.take()
        {
            self.world.remove_body(b.handle);
        }
        self.rules.remove(player);
    }

    pub fn result(&self) -> Outcome {
        self.rules.result()
    }

    /// The view of [`Tower::view`], with where each block is and how far it leans.
    pub fn view(&self, viewer: &str) -> View {
        let mut v = self.rules.view(viewer);
        if let Some(base) = v.stack.first_mut() {
            base.y = Some(round4(BLOCK_H / 2.0));
            base.a = Some(0.0);
        }
        for (shown, b) in v.stack.iter_mut().skip(1).zip(&self.standing) {
            let p = self.pose(b.handle);
            shown.x = round4(p.x);
            shown.y = Some(round4(p.y));
            shown.a = Some(round4(p.a));
        }
        v.falling = self.falling.as_ref().map(|b| {
            let p = self.pose(b.handle);
            ViewFalling {
                x: round4(p.x),
                // As without bodies: the height of the block's underside.
                y: round4(p.y - BLOCK_H / 2.0),
                w: round4(b.width),
                owner: b.owner.clone(),
                a: Some(round4(p.a)),
            }
        });
        v
    }
}
