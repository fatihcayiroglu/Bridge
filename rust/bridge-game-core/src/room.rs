//! The room of a voice channel's world: a look for the central square and things put in it
//! (port of `server/lib/social-world/room-decor.ts`, whose catalogue, sizes and limits are the same;
//! `server/tests/world-room-decor.test.ts` holds the two together).
//!
//! The server checks a room before it is kept and decides where people may walk. A client draws the
//! room and leaves its things out of the steps it predicts, so that it does not walk into them.

use crate::kit::{Vec2, js_hypot};
use crate::scene::{Prim, Rgb, cube, cylinder};
use crate::world::{self, AVATAR_RADIUS};

/// The most things in one room.
pub const MAX_ITEMS: usize = 24;

/// The colours of the square.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Theme {
    #[default]
    Classic,
    Night,
    Garden,
    Festival,
    Winter,
}

impl Theme {
    pub const ALL: [Self; 5] = [
        Self::Classic,
        Self::Night,
        Self::Garden,
        Self::Festival,
        Self::Winter,
    ];

    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "classic" => Some(Self::Classic),
            "night" => Some(Self::Night),
            "garden" => Some(Self::Garden),
            "festival" => Some(Self::Festival),
            "winter" => Some(Self::Winter),
            _ => None,
        }
    }

    pub const fn name(self) -> &'static str {
        match self {
            Self::Classic => "classic",
            Self::Night => "night",
            Self::Garden => "garden",
            Self::Festival => "festival",
            Self::Winter => "winter",
        }
    }

    /// The floor of the square.
    pub const fn ground(self) -> Rgb {
        match self {
            Self::Classic => [0.10, 0.26, 0.33],
            Self::Night => [0.06, 0.08, 0.20],
            Self::Garden => [0.16, 0.34, 0.20],
            Self::Festival => [0.36, 0.18, 0.24],
            Self::Winter => [0.78, 0.84, 0.90],
        }
    }

    /// The tops of the square's lamps.
    pub const fn light(self) -> Rgb {
        match self {
            Self::Classic => [0.85, 0.78, 0.41],
            Self::Night => [0.55, 0.70, 1.00],
            Self::Garden => [0.70, 0.92, 0.50],
            Self::Festival => [1.00, 0.50, 0.70],
            Self::Winter => [0.90, 0.95, 1.00],
        }
    }
}

/// One kind of thing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Bench,
    Table,
    Plant,
    Lamp,
    Crate,
    Tree,
    Rug,
    Flowers,
}

impl Kind {
    pub const ALL: [Self; 8] = [
        Self::Bench,
        Self::Table,
        Self::Plant,
        Self::Lamp,
        Self::Crate,
        Self::Tree,
        Self::Rug,
        Self::Flowers,
    ];

    /// The kind, its width and depth in metres, and whether one bumps into it.
    fn of(name: &str) -> Option<(Self, f64, f64, bool)> {
        match name {
            "bench" => Some((Self::Bench, 2.4, 0.7, true)),
            "table" => Some((Self::Table, 1.6, 1.6, true)),
            "plant" => Some((Self::Plant, 0.8, 0.8, true)),
            "lamp" => Some((Self::Lamp, 0.6, 0.6, true)),
            "crate" => Some((Self::Crate, 1.0, 1.0, true)),
            "tree" => Some((Self::Tree, 1.2, 1.2, true)),
            "rug" => Some((Self::Rug, 3.0, 2.0, false)),
            "flowers" => Some((Self::Flowers, 1.2, 1.2, false)),
            _ => None,
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        Self::of(name).map(|(kind, ..)| kind)
    }

    pub const fn name(self) -> &'static str {
        match self {
            Self::Bench => "bench",
            Self::Table => "table",
            Self::Plant => "plant",
            Self::Lamp => "lamp",
            Self::Crate => "crate",
            Self::Tree => "tree",
            Self::Rug => "rug",
            Self::Flowers => "flowers",
        }
    }

    fn size(self) -> (f64, f64, bool) {
        let (_, w, d, solid) = Self::of(self.name()).unwrap_or((self, 1.0, 1.0, true));
        (w, d, solid)
    }

    pub fn solid(self) -> bool {
        self.size().2
    }
}

/// One thing, by its centre; `turned` is a quarter turn, which swaps its width and depth.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Item {
    pub kind: Kind,
    pub x: f64,
    pub z: f64,
    pub turned: bool,
}

impl Item {
    /// Half its width across and along, as it stands.
    fn half(&self) -> (f64, f64) {
        let (w, d, _) = self.kind.size();
        if self.turned {
            (d / 2.0, w / 2.0)
        } else {
            (w / 2.0, d / 2.0)
        }
    }
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Room {
    pub theme: Theme,
    pub items: Vec<Item>,
    /// 0 for a square nobody changed.
    pub version: u64,
}

impl Room {
    /// Whether the avatar's circle, swept from `from` to `to`, misses every solid thing of the room.
    pub fn allows(&self, from: Vec2, to: Vec2) -> bool {
        let r = AVATAR_RADIUS;
        let (dx, dz) = (to.x - from.x, to.z - from.z);
        self.items.iter().filter(|i| i.kind.solid()).all(|item| {
            let (hw, hd) = item.half();
            let (mut enter, mut leave) = (0.0_f64, 1.0_f64);
            for (p, delta, low, high) in [
                (from.x, dx, item.x - hw - r, item.x + hw + r),
                (from.z, dz, item.z - hd - r, item.z + hd + r),
            ] {
                if delta.abs() < 1e-12 {
                    if p < low || p > high {
                        return true;
                    }
                } else {
                    let (a, b) = ((low - p) / delta, (high - p) / delta);
                    enter = enter.max(a.min(b));
                    leave = leave.min(a.max(b));
                    if enter > leave {
                        return true;
                    }
                }
            }
            false
        })
    }

    /// The world's own [`world::walkable`] and the things of this room.
    pub fn walkable(&self, from: Vec2, to: Vec2) -> bool {
        world::walkable(from, to) && self.allows(from, to)
    }

    pub fn step(&self, from: Vec2, dir: Vec2, distance: f64) -> Option<Vec2> {
        world::step_with(from, dir, distance, &|a, b| self.walkable(a, b))
    }

    pub fn route(&self, from: Vec2, to: Vec2) -> Vec<Vec2> {
        if self.items.is_empty() {
            return world::route(from, to);
        }
        world::route_with(from, to, &|a, b| self.walkable(a, b))
    }

    /// The things within `range` of `centre`.
    pub fn prims(&self, centre: Vec2, range: f64) -> Vec<Prim> {
        let mut out = vec![];
        for item in &self.items {
            if js_hypot(item.x - centre.x, item.z - centre.z) > range {
                continue;
            }
            let (hw, hd) = item.half();
            let (x, z, w, d) = (item.x, item.z, hw * 2.0, hd * 2.0);
            match item.kind {
                Kind::Bench => {
                    out.push(cube(x, 0.45, z, w, 0.12, d, [0.55, 0.38, 0.24]));
                    let (bw, bd) = if item.turned { (0.12, d) } else { (w, 0.12) };
                    let (bx, bz) = if item.turned {
                        (x + hw - 0.06, z)
                    } else {
                        (x, z + hd - 0.06)
                    };
                    out.push(cube(bx, 0.75, bz, bw, 0.6, bd, [0.47, 0.32, 0.21]));
                    for (lx, lz) in [(-1.0, -1.0), (1.0, -1.0), (-1.0, 1.0), (1.0, 1.0)] {
                        out.push(cube(
                            x + lx * (hw - 0.1),
                            0.2,
                            z + lz * (hd - 0.1),
                            0.1,
                            0.4,
                            0.1,
                            [0.25, 0.25, 0.28],
                        ));
                    }
                }
                Kind::Table => {
                    out.push(cube(x, 0.75, z, w, 0.1, d, [0.62, 0.44, 0.28]));
                    out.push(cube(x, 0.36, z, 0.25, 0.72, 0.25, [0.40, 0.28, 0.18]));
                }
                Kind::Plant => {
                    out.push(cube(x, 0.25, z, w * 0.7, 0.5, d * 0.7, [0.60, 0.36, 0.26]));
                    out.push(cylinder(x, 0.85, z, w, 0.7, [0.26, 0.62, 0.36]));
                }
                Kind::Lamp => {
                    out.push(cylinder(x, 1.2, z, 0.18, 2.4, [0.25, 0.27, 0.30]));
                    out.push(cube(x, 2.5, z, w, 0.3, d, [0.98, 0.88, 0.55]));
                }
                Kind::Crate => out.push(cube(x, 0.5, z, w, 1.0, d, [0.66, 0.50, 0.30])),
                Kind::Tree => {
                    out.push(cube(x, 0.75, z, 0.45, 1.5, 0.45, [0.43, 0.34, 0.24]));
                    out.push(cube(x, 2.1, z, w + 1.0, 1.6, d + 1.0, [0.23, 0.66, 0.40]));
                }
                Kind::Rug => out.push(cube(x, 0.03, z, w, 0.03, d, [0.62, 0.24, 0.30])),
                Kind::Flowers => {
                    out.push(cube(x, 0.05, z, w, 0.05, d, [0.24, 0.50, 0.28]));
                    for (fx, fz, c) in [
                        (-0.3, -0.3, [0.95, 0.40, 0.55]),
                        (0.3, 0.2, [0.98, 0.85, 0.35]),
                        (-0.1, 0.35, [0.70, 0.55, 0.95]),
                    ] {
                        out.push(cube(x + fx, 0.25, z + fz, 0.2, 0.3, 0.2, c));
                    }
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(kind: Kind, x: f64, z: f64) -> Item {
        Item {
            kind,
            x,
            z,
            turned: false,
        }
    }

    #[test]
    fn names_go_both_ways() {
        for kind in Kind::ALL {
            assert_eq!(Kind::from_name(kind.name()), Some(kind));
        }
        for theme in Theme::ALL {
            assert_eq!(Theme::from_name(theme.name()), Some(theme));
        }
        assert_eq!(Kind::from_name("sofa"), None);
        assert_eq!(Theme::from_name("pink"), None);
    }

    #[test]
    fn solid_things_stop_steps_and_ways_lead_around_them() {
        let room = Room {
            items: vec![item(Kind::Table, 8.0, -6.0), item(Kind::Rug, -5.0, -6.0)],
            ..Room::default()
        };
        assert!(room.walkable(Vec2::new(5.0, -6.0), Vec2::new(6.5, -6.0)));
        assert!(!room.walkable(Vec2::new(6.5, -6.0), Vec2::new(7.0, -6.0)));
        // A rug is walked on.
        assert!(room.walkable(Vec2::new(-7.0, -6.0), Vec2::new(-3.0, -6.0)));
        // Into the table: a slide along it, never into it.
        let from = Vec2::new(6.7, -7.0);
        let to = room.step(from, Vec2::new(1.0, 1.0), 0.5).expect("slides");
        assert!(room.walkable(from, to));
        let (start, end) = (Vec2::new(5.0, -6.0), Vec2::new(11.0, -6.0));
        let way = room.route(start, end);
        assert_eq!(way.last(), Some(&end));
        let mut here = start;
        for corner in way {
            assert!(room.walkable(here, corner));
            here = corner;
        }
    }

    #[test]
    fn the_square_is_drawn_in_its_theme_with_its_things() {
        let plain = world::scene(Vec2::new(0.0, 0.0), &[]);
        let room = Room {
            theme: Theme::Winter,
            items: Kind::ALL
                .iter()
                .enumerate()
                .map(|(i, k)| item(*k, -10.0 + 3.0 * i as f64, -2.0))
                .collect(),
            version: 1,
        };
        let decorated = world::scene_in(Vec2::new(0.0, 0.0), &[], &room);
        assert!(decorated.prims.len() > plain.prims.len() + Kind::ALL.len());
        assert_ne!(plain.prims[0].c, decorated.prims[0].c);
        assert_eq!(decorated.prims[0].c, Theme::Winter.ground());
        // Things out of sight are not drawn.
        assert!(room.prims(Vec2::new(200.0, 200.0), 27.0).is_empty());
    }
}
