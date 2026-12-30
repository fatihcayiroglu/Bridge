//! The four-district social world: port of `world-map.ts` (geography, collisions, portals) and of
//! the scenery in `online/social/renderer.mjs`.
//!
//! The server decides where people are. A client uses [`walkable`] to predict its own steps and
//! [`scene`] to draw what the server told it.

use crate::avatar::{self, Appearance, Pose};
use crate::kit::{Vec2, js_hypot};
use crate::scene::{Prim, Rgb, Scene, cube, cylinder};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Bounds {
    pub min_x: f64,
    pub max_x: f64,
    pub min_z: f64,
    pub max_z: f64,
}

pub const WORLD: Bounds = Bounds {
    min_x: -16.0,
    max_x: 48.0,
    min_z: -16.0,
    max_z: 48.0,
};
pub const AVATAR_RADIUS: f64 = 0.45;
/// Longest single step and top speed the server accepts, in metres and metres per second.
pub const MAX_STEP: f64 = 1.0;
pub const MAX_SPEED: f64 = 4.0;
/// Scenery further than this from the viewer is not drawn.
const PROP_RANGE: f64 = 27.0;
const VIEW_RANGE: f64 = 29.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum District {
    Plaza,
    Park,
    Arcade,
    Festival,
}

impl District {
    pub const ALL: [Self; 4] = [Self::Plaza, Self::Park, Self::Arcade, Self::Festival];

    pub const fn id(self) -> &'static str {
        match self {
            Self::Plaza => "plaza",
            Self::Park => "park",
            Self::Arcade => "arcade",
            Self::Festival => "festival",
        }
    }

    pub const fn bounds(self) -> Bounds {
        let (right, lower) = match self {
            Self::Plaza => (false, false),
            Self::Park => (true, false),
            Self::Arcade => (false, true),
            Self::Festival => (true, true),
        };
        Bounds {
            min_x: if right { 16.0 } else { -16.0 },
            max_x: if right { 48.0 } else { 16.0 },
            min_z: if lower { 16.0 } else { -16.0 },
            max_z: if lower { 48.0 } else { 16.0 },
        }
    }

    /// The district a position is in; `None` outside the world.
    pub fn at(p: Vec2) -> Option<Self> {
        in_world(p).then_some(match (p.x >= 16.0, p.z >= 16.0) {
            (false, false) => Self::Plaza,
            (true, false) => Self::Park,
            (false, true) => Self::Arcade,
            (true, true) => Self::Festival,
        })
    }

    /// The districts within `radius` of a position.
    pub fn visible(p: Vec2, radius: f64) -> Vec<Self> {
        if !in_world(p) || !(0.0..=128.0).contains(&radius) {
            return vec![];
        }
        let near = |d: &Self| {
            let b = d.bounds();
            let dx = (b.min_x - p.x).max(0.0).max(p.x - b.max_x);
            let dz = (b.min_z - p.z).max(0.0).max(p.z - b.max_z);
            dx * dx + dz * dz <= radius * radius
        };
        Self::ALL.into_iter().filter(near).collect()
    }
}

pub fn in_world(p: Vec2) -> bool {
    (WORLD.min_x..=WORLD.max_x).contains(&p.x) && (WORLD.min_z..=WORLD.max_z).contains(&p.z)
}

/// Solid props as centre x, centre z, width, depth.
const OBSTACLES: [[f64; 4]; 29] = [
    [0.0, -11.0, 8.0, 3.0], // plaza stage
    [0.0, 8.0, 6.0, 6.0],   // plaza fountain
    [-12.0, -12.0, 0.85, 0.85],
    [-12.0, 12.0, 0.85, 0.85],
    [12.0, -12.0, 0.85, 0.85],
    [12.0, 12.0, 0.85, 0.85],
    [20.0, -12.0, 0.85, 0.85], // park trees
    [20.0, 12.0, 0.85, 0.85],
    [28.0, -12.0, 0.85, 0.85],
    [28.0, 12.0, 0.85, 0.85],
    [36.0, -12.0, 0.85, 0.85],
    [36.0, 12.0, 0.85, 0.85],
    [44.0, -12.0, 0.85, 0.85],
    [44.0, 12.0, 0.85, 0.85],
    [32.0, -7.0, 4.0, 0.8], // park benches
    [32.0, 7.0, 4.0, 0.8],
    [-11.0, 36.0, 3.0, 4.0], // arcade booths
    [-5.0, 36.0, 3.0, 4.0],
    [5.0, 36.0, 3.0, 4.0],
    [11.0, 36.0, 3.0, 4.0],
    [0.0, 46.0, 6.0, 1.1],   // arcade back wall
    [32.0, 43.0, 17.0, 5.0], // festival stage
    [21.0, 22.0, 2.0, 2.0],  // festival lights
    [21.0, 30.0, 2.0, 2.0],
    [27.0, 22.0, 2.0, 2.0],
    [27.0, 30.0, 2.0, 2.0],
    [37.0, 22.0, 2.0, 2.0],
    [37.0, 30.0, 2.0, 2.0],
    [43.0, 22.0, 2.0, 2.0],
];
const LAST_LIGHT: [f64; 4] = [43.0, 30.0, 2.0, 2.0];

/// Whether an avatar can go straight from `from` to `to`: its circle, swept along the way, stays in
/// the world and touches no prop.
pub fn walkable(from: Vec2, to: Vec2) -> bool {
    let r = AVATAR_RADIUS;
    if !in_world(from)
        || !(WORLD.min_x + r..=WORLD.max_x - r).contains(&to.x)
        || !(WORLD.min_z + r..=WORLD.max_z - r).contains(&to.z)
    {
        return false;
    }
    let (dx, dz) = (to.x - from.x, to.z - from.z);
    !OBSTACLES.iter().chain([&LAST_LIGHT]).any(|[x, z, w, d]| {
        let (mut enter, mut leave) = (0.0_f64, 1.0_f64);
        for (p, delta, low, high) in [
            (from.x, dx, x - w / 2.0 - r, x + w / 2.0 + r),
            (from.z, dz, z - d / 2.0 - r, z + d / 2.0 + r),
        ] {
            if delta.abs() < 1e-12 {
                if p < low || p > high {
                    return false;
                }
            } else {
                let (a, b) = ((low - p) / delta, (high - p) / delta);
                enter = enter.max(a.min(b));
                leave = leave.min(a.max(b));
                if enter > leave {
                    return false;
                }
            }
        }
        true
    })
}

/// The step from `from` towards `dir` (any length) of `distance` metres, sliding along a prop or the
/// edge instead of stopping dead. `None` when there is nowhere to go.
pub fn step(from: Vec2, dir: Vec2, distance: f64) -> Option<Vec2> {
    step_with(from, dir, distance, &walkable)
}

/// [`step`] where `ok` says what may be walked, such as the world with the things of a room.
pub fn step_with(
    from: Vec2,
    dir: Vec2,
    distance: f64,
    ok: &dyn Fn(Vec2, Vec2) -> bool,
) -> Option<Vec2> {
    let len = js_hypot(dir.x, dir.z);
    if len < 1e-9 || distance <= 0.0 {
        return None;
    }
    let (dx, dz) = (dir.x / len * distance, dir.z / len * distance);
    [(dx, dz), (dx, 0.0), (0.0, dz)]
        .into_iter()
        .filter(|(x, z)| x.abs() + z.abs() > 1e-9)
        .map(|(x, z)| Vec2::new(from.x + x, from.z + z))
        .find(|to| ok(from, *to))
}

/// The corners of a way from `from` to `to` around the props, `to` or the reachable place nearest to
/// it last. Empty when `from` is shut in.
pub fn route(from: Vec2, to: Vec2) -> Vec<Vec2> {
    route_with(from, to, &walkable)
}

/// [`route`] where `walkable` says what may be walked, such as the world with the things of a room.
pub fn route_with(from: Vec2, to: Vec2, walkable: &dyn Fn(Vec2, Vec2) -> bool) -> Vec<Vec2> {
    // A place in each square metre; the outermost metre is too narrow for an avatar.
    const SIDE: usize = 63;
    let place = |i: usize| {
        Vec2::new(
            WORLD.min_x + 1.0 + (i % SIDE) as f64,
            WORLD.min_z + 1.0 + (i / SIDE) as f64,
        )
    };
    let far = |a: Vec2, b: Vec2| js_hypot(a.x - b.x, a.z - b.z);
    if walkable(from, to) {
        return vec![to];
    }
    let mut cost = vec![f64::INFINITY; SIDE * SIDE];
    let mut before = vec![usize::MAX; SIDE * SIDE];
    let mut open: Vec<usize> = Vec::new();
    for (i, cost) in cost.iter_mut().enumerate() {
        if far(from, place(i)) <= 1.5 && walkable(from, place(i)) {
            *cost = far(from, place(i));
            open.push(i);
        }
    }
    // The cheapest place that is still open, until none is.
    while let Some(k) = (0..open.len()).min_by(|a, b| cost[open[*a]].total_cmp(&cost[open[*b]])) {
        let i = open.swap_remove(k);
        let (x, z) = (i % SIDE, i / SIDE);
        for nz in z.saturating_sub(1)..=(z + 1).min(SIDE - 1) {
            for nx in x.saturating_sub(1)..=(x + 1).min(SIDE - 1) {
                let n = nz * SIDE + nx;
                let there = cost[i] + far(place(i), place(n));
                if there + 1e-9 < cost[n] && walkable(place(i), place(n)) {
                    if cost[n].is_infinite() {
                        open.push(n);
                    }
                    (cost[n], before[n]) = (there, i);
                }
            }
        }
    }
    let reached = (0..SIDE * SIDE).filter(|i| cost[*i].is_finite());
    let nearest = reached.min_by(|a, b| {
        let away = |i: usize| far(place(i), to);
        (away(*a).total_cmp(&away(*b))).then(cost[*a].total_cmp(&cost[*b]))
    });
    let Some(mut i) = nearest else {
        return vec![];
    };
    let mut all = vec![];
    if walkable(place(i), to) {
        all.push(to);
    }
    while i != usize::MAX {
        all.push(place(i));
        i = before[i];
    }
    all.reverse();
    // Straight on as far as nothing is in between.
    let (mut corners, mut here, mut next) = (vec![], from, 0);
    while next < all.len() {
        let seen = (next..all.len()).rev().find(|k| walkable(here, all[*k]));
        next = seen.unwrap_or(next);
        here = all[next];
        corners.push(here);
        next += 1;
    }
    corners
}

/// A door to one of the ten games.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Portal {
    /// Id in [`crate::games::CATALOG`].
    pub game: &'static str,
    pub x: f64,
    pub z: f64,
}

pub const PORTAL_RADIUS: f64 = 2.0;

const fn portal(game: &'static str, x: f64, z: f64) -> Portal {
    Portal { game, x, z }
}

pub const PORTALS: [Portal; 10] = [
    portal("mini-golf", -12.0, 23.0),
    portal("eight-ball-pool", -6.0, 23.0),
    portal("tower-chaos", 0.0, 23.0),
    portal("mini-kart-racing", 6.0, 23.0),
    portal("parkour-party", 12.0, 23.0),
    portal("mini-football", -12.0, 42.0),
    portal("hide-and-seek", -6.0, 42.0),
    portal("dodgeball-arena", 0.0, 42.0),
    portal("escape-room", 6.0, 42.0),
    portal("last-one-standing", 12.0, 42.0),
];

/// The portal an avatar stands close enough to use.
pub fn portal_near(p: Vec2) -> Option<&'static Portal> {
    PORTALS
        .iter()
        .find(|portal| js_hypot(p.x - portal.x, p.z - portal.z) <= PORTAL_RADIUS)
}

/// Floor, paths and props of one district, as seen from `p`.
pub fn district_prims(district: District, p: Vec2) -> Vec<Prim> {
    district_prims_in(district, p, crate::room::Theme::Classic)
}

/// [`district_prims`] with the square in the colours of `theme`.
pub fn district_prims_in(district: District, p: Vec2, theme: crate::room::Theme) -> Vec<Prim> {
    let b = district.bounds();
    let (cx, cz) = ((b.min_x + b.max_x) / 2.0, (b.min_z + b.max_z) / 2.0);
    let ground = match district {
        District::Plaza => theme.ground(),
        District::Park => [0.14, 0.36, 0.24],
        District::Arcade => [0.24, 0.17, 0.37],
        District::Festival => [0.32, 0.25, 0.21],
    };
    const PATH: Rgb = [0.36, 0.45, 0.48];
    let mut out = vec![
        cube(cx, -0.28, cz, 32.0, 0.5, 32.0, ground),
        cube(cx, 0.01, cz, 32.0, 0.04, 2.0, PATH),
        cube(cx, 0.02, cz, 2.0, 0.04, 32.0, PATH),
    ];
    // Position and size as in the web renderer.
    let mut prop = |x: f64, y: f64, z: f64, w: f64, h: f64, d: f64, c: Rgb| {
        if js_hypot(x - p.x, z - p.z) <= PROP_RANGE {
            out.push(cube(x, y, z, w, h, d, c));
        }
    };
    match district {
        District::Plaza => {
            prop(0.0, 0.38, -11.0, 8.0, 0.65, 3.0, [0.21, 0.50, 0.57]);
            prop(0.0, 0.48, 8.0, 6.0, 0.65, 6.0, [0.19, 0.48, 0.62]);
            prop(0.0, 1.3, 8.0, 1.2, 1.25, 1.2, [0.40, 0.78, 0.96]);
            for x in [-12.0, 12.0] {
                for z in [-12.0, 12.0] {
                    prop(x, 0.85, z, 0.85, 1.8, 0.85, [0.25, 0.58, 0.60]);
                    prop(x, 1.85, z, 1.3, 0.25, 1.3, theme.light());
                }
            }
        }
        District::Park => {
            for x in [20.0, 28.0, 36.0, 44.0] {
                for z in [-12.0, 12.0] {
                    prop(x, 0.75, z, 0.85, 1.5, 0.85, [0.43, 0.34, 0.24]);
                    prop(x, 2.2, z, 3.0, 2.0, 3.0, [0.23, 0.70, 0.44]);
                    prop(x, 3.4, z, 2.1, 1.3, 2.1, [0.43, 0.82, 0.52]);
                }
            }
            for z in [-7.0, 7.0] {
                prop(32.0, 0.65, z, 4.0, 0.6, 0.8, [0.47, 0.32, 0.21]);
                prop(32.0, 0.42, z, 3.7, 0.7, 0.5, [0.29, 0.48, 0.52]);
            }
        }
        District::Arcade => {
            for x in [-11.0, -5.0, 5.0, 11.0] {
                prop(x, 1.2, 36.0, 3.0, 2.4, 4.0, [0.29, 0.33, 0.64]);
                prop(x, 1.8, 33.8, 2.2, 1.0, 0.3, [0.28, 0.91, 0.91]);
                prop(x, 0.4, 33.5, 2.1, 0.7, 0.7, [0.85, 0.46, 0.64]);
            }
            for Portal { x, z, .. } in PORTALS {
                let edge = [0.24, 0.95, 0.69];
                prop(x - 1.0, 1.3, z, 0.35, 2.6, 0.35, edge);
                prop(x + 1.0, 1.3, z, 0.35, 2.6, 0.35, edge);
                prop(x, 2.65, z, 2.4, 0.40, 0.5, edge);
                prop(x, 1.2, z, 1.4, 2.0, 0.12, [0.22, 0.88, 0.71]);
                prop(x, 0.14, z, 2.5, 0.22, 1.3, [0.42, 0.66, 0.48]);
            }
            prop(0.0, 2.2, 46.0, 6.0, 4.4, 1.1, [0.77, 0.39, 0.83]);
            prop(0.0, 2.2, 45.1, 4.2, 3.4, 0.4, [0.20, 0.12, 0.33]);
        }
        District::Festival => {
            prop(32.0, 0.6, 43.0, 17.0, 1.1, 5.0, [0.57, 0.36, 0.27]);
            prop(32.0, 3.0, 46.0, 17.0, 1.0, 2.0, [0.91, 0.57, 0.27]);
            for x in [21.0, 27.0, 37.0, 43.0] {
                for z in [22.0, 30.0] {
                    prop(x, 0.4, z, 2.0, 0.65, 2.0, [0.80, 0.57, 0.40]);
                    prop(x, 1.0, z, 0.4, 1.2, 0.4, [0.99, 0.82, 0.50]);
                }
            }
        }
    }
    out
}

/// The world around `centre` with everyone in sight; `own` is marked with a ring.
pub fn scene(centre: Vec2, people: &[(Pose, Appearance, bool)]) -> Scene {
    scene_in(centre, people, &crate::room::Room::default())
}

/// [`scene`] with the square of `room`: its colours and the things put in it.
pub fn scene_in(
    centre: Vec2,
    people: &[(Pose, Appearance, bool)],
    room: &crate::room::Room,
) -> Scene {
    let mut prims: Vec<Prim> = District::visible(centre, VIEW_RANGE)
        .into_iter()
        .flat_map(|d| district_prims_in(d, centre, room.theme))
        .collect();
    prims.extend(room.prims(centre, PROP_RANGE));
    for (pose, look, own) in people {
        if js_hypot(pose.x - centre.x, pose.z - centre.z) > VIEW_RANGE {
            continue;
        }
        if *own {
            prims.push(cylinder(
                pose.x,
                0.06,
                pose.z,
                1.3,
                0.04,
                [0.27, 0.90, 0.75],
            ));
        }
        prims.extend(avatar::prims(pose, look));
    }
    Scene {
        prims,
        focus: [centre.x, 1.0, centre.z],
        zoom: 17.0,
        hud: vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_way_leads_around_every_prop() {
        let middle = |d: District| {
            let b = d.bounds();
            Vec2::new((b.min_x + b.max_x) / 2.0, (b.min_z + b.max_z) / 2.0)
        };
        let places = District::ALL.map(middle).into_iter();
        let places: Vec<Vec2> = places
            .chain(PORTALS.iter().map(|p| Vec2::new(p.x, p.z)))
            .collect();
        for from in &places {
            for to in &places {
                let way = route(*from, *to);
                assert_eq!(way.last(), Some(to), "{from:?} to {to:?}");
                let mut here = *from;
                for corner in way {
                    assert!(walkable(here, corner), "{from:?} to {to:?}");
                    here = corner;
                }
            }
        }
        // Into the fountain: beside it. From inside of a prop: nowhere.
        let fountain = Vec2::new(0.0, 8.0);
        let beside = *route(Vec2::new(0.0, 0.0), fountain).last().unwrap();
        assert!(js_hypot(beside.x, beside.z - 8.0) < 5.0);
        assert!(route(fountain, Vec2::new(0.0, 0.0)).is_empty());
    }

    #[test]
    fn a_step_slides_along_a_wall_and_never_enters_one() {
        // Left edge of the plaza stage, walking down and into it.
        let from = Vec2::new(-4.6, -11.0);
        let to = step(from, Vec2::new(1.0, 1.0), 0.5).expect("slides");
        assert_eq!(to.x, from.x);
        assert!(to.z > from.z);
        assert_eq!(step(from, Vec2::new(1.0, 0.0), 0.5), None);
        assert_eq!(step(from, Vec2::new(0.0, 0.0), 0.5), None);
    }

    #[test]
    fn walking_anywhere_for_long_stays_in_the_world_and_reaches_every_district() {
        let mut rng = crate::kit::Rng::new(7);
        let mut p = Vec2::new(0.0, 0.0);
        let mut seen = std::collections::BTreeSet::new();
        let mut dir = Vec2::new(1.0, 0.0);
        for i in 0..60_000 {
            if i % 40 == 0 {
                dir = Vec2::new(rng.next_f64() - 0.5, rng.next_f64() - 0.5);
            }
            if let Some(to) = step(p, dir, 0.6) {
                assert!(walkable(p, to));
                p = to;
            }
            seen.insert(District::at(p).expect("inside").id());
        }
        assert_eq!(seen.len(), 4);
    }

    #[test]
    fn portals_open_only_up_close_and_name_real_games() {
        for p in PORTALS {
            assert!(crate::games::lookup(p.game).is_some(), "{}", p.game);
            let near = Vec2::new(p.x, p.z + 1.9);
            assert_eq!(portal_near(near), Some(&p));
            assert!(portal_near(Vec2::new(p.x, p.z + 2.1)).is_none());
        }
    }

    #[test]
    fn only_people_in_sight_are_drawn() {
        let person = |x| {
            let pose = Pose {
                x,
                ..Pose::default()
            };
            (pose, Appearance::default(), false)
        };
        let count = |people: &[_]| scene(Vec2::new(0.0, 0.0), people).prims.len();
        let empty = count(&[]);
        assert!(count(&[person(5.0)]) > empty);
        assert_eq!(count(&[person(40.0)]), empty);
    }
}
