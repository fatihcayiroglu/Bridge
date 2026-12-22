//! How a person's avatar looks and moves in the social world.
//!
//! An [`Appearance`] is six small indexes into the fixed palettes and shapes below, so it can be
//! stored and relayed without anybody uploading an image. The limits are the server's
//! (`server/lib/social-world/avatar.ts`); `vectors/avatar.json` keeps both sides equal.

use crate::kit::{js_cos, js_sin};
use crate::scene::{PALETTE, Prim, Rgb, cube, cylinder, sphere};

pub const SKINS: [Rgb; 8] = [
    [0.98, 0.86, 0.75],
    [0.94, 0.78, 0.64],
    [0.87, 0.68, 0.52],
    [0.76, 0.56, 0.40],
    [0.62, 0.43, 0.29],
    [0.47, 0.32, 0.21],
    [0.33, 0.22, 0.15],
    [0.55, 0.75, 0.62],
];
pub const HAIR_COLORS: [Rgb; 8] = [
    [0.10, 0.09, 0.09],
    [0.30, 0.19, 0.12],
    [0.52, 0.33, 0.18],
    [0.88, 0.72, 0.40],
    [0.72, 0.28, 0.14],
    [0.75, 0.75, 0.78],
    [0.30, 0.45, 0.90],
    [0.90, 0.40, 0.70],
];
pub const HAIR_STYLES: u8 = 6;
pub const HATS: u8 = 6;

/// One thing a person can choose.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Part {
    Skin,
    Hair,
    HairColor,
    Top,
    Bottom,
    Hat,
}

impl Part {
    pub const ALL: [Self; 6] = [
        Self::Skin,
        Self::Hair,
        Self::HairColor,
        Self::Top,
        Self::Bottom,
        Self::Hat,
    ];

    /// Name of the field on the wire.
    pub const fn key(self) -> &'static str {
        match self {
            Self::Skin => "skin",
            Self::Hair => "hair",
            Self::HairColor => "hairColor",
            Self::Top => "top",
            Self::Bottom => "bottom",
            Self::Hat => "hat",
        }
    }

    /// How many choices there are; an index is always below it.
    pub const fn choices(self) -> u8 {
        match self {
            Self::Skin => SKINS.len() as u8,
            Self::Hair => HAIR_STYLES,
            Self::HairColor => HAIR_COLORS.len() as u8,
            Self::Top | Self::Bottom => PALETTE.len() as u8,
            Self::Hat => HATS,
        }
    }

    /// The colour of a choice, for a swatch; shapes have none.
    pub fn color(self, choice: u8) -> Option<Rgb> {
        let table: &[Rgb] = match self {
            Self::Skin => &SKINS,
            Self::HairColor => &HAIR_COLORS,
            Self::Top | Self::Bottom => &PALETTE,
            Self::Hair | Self::Hat => return None,
        };
        table.get(usize::from(choice)).copied()
    }
}

/// Always in range: the only ways in are [`Appearance::set`] and [`Appearance::random`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Appearance([u8; 6]);

impl Default for Appearance {
    fn default() -> Self {
        Self([1, 1, 1, 1, 9, 0])
    }
}

impl Appearance {
    pub fn get(&self, part: Part) -> u8 {
        self.0[part as usize]
    }

    /// Changes one part; `false`, and no change, when there is no such choice.
    pub fn set(&mut self, part: Part, choice: u8) -> bool {
        let known = choice < part.choices();
        if known {
            self.0[part as usize] = choice;
        }
        known
    }

    /// The next or previous choice, going round.
    pub fn cycle(&mut self, part: Part, forward: bool) {
        let n = part.choices();
        self.0[part as usize] = (self.get(part) + if forward { 1 } else { n - 1 }) % n;
    }

    /// A look picked by `seed`, so newcomers do not all look the same.
    pub fn random(seed: u32) -> Self {
        let mut rng = crate::kit::Rng::new(seed);
        let mut look = Self::default();
        for part in Part::ALL {
            // `next_f64` is below 1, so the index stays below `choices`.
            look.set(part, (rng.next_f64() * f64::from(part.choices())) as u8);
        }
        look
    }

    fn color(&self, part: Part) -> Rgb {
        part.color(self.get(part)).unwrap_or([0.5; 3])
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Emote {
    #[default]
    None,
    Wave,
    Cheer,
    Dance,
    Sit,
}

impl Emote {
    pub const ALL: [Self; 5] = [Self::None, Self::Wave, Self::Cheer, Self::Dance, Self::Sit];

    /// Name on the wire.
    pub const fn key(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Wave => "wave",
            Self::Cheer => "cheer",
            Self::Dance => "dance",
            Self::Sit => "sit",
        }
    }

    pub fn from_key(key: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|e| e.key() == key)
    }
}

/// Where and how an avatar stands at one moment.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Pose {
    pub x: f64,
    pub z: f64,
    /// Direction on the floor plane: forward is `(cos, sin)`.
    pub facing: f64,
    /// Walk cycle in radians.
    pub phase: f64,
    /// 0 standing, 1 walking.
    pub stride: f64,
    pub emote: Emote,
    /// Seconds on any steady clock; drives the emotes.
    pub time: f64,
}

/// The avatar as scene primitives, feet on the floor.
pub fn prims(pose: &Pose, look: &Appearance) -> Vec<Prim> {
    let t = pose.time;
    let mut facing = pose.facing;
    let lift = match pose.emote {
        Emote::Cheer => js_sin(t * 6.0).abs() * 0.18,
        Emote::Dance => {
            facing += js_sin(t * 3.0) * 0.6;
            js_sin(t * 6.0).abs() * 0.1
        }
        Emote::Sit => -0.5,
        Emote::None | Emote::Wave => js_sin(pose.phase * 2.0).abs() * 0.05 * pose.stride,
    };
    let (fx, fz) = (js_cos(facing), js_sin(facing));
    // Local frame: `f` forward, `s` to the avatar's right, `y` up.
    let at = |f: f64, y: f64, s: f64| (pose.x + fx * f - fz * s, y, pose.z + fz * f + fx * s);
    // Size as depth, height, width.
    let part = |f: f64, y: f64, s: f64, size: [f64; 3], c: Rgb| {
        let (x, y, z) = at(f, y, s);
        let mut prim = cube(x, y, z, size[0], size[1], size[2], c);
        prim.r = -facing;
        prim
    };
    let ball = |f: f64, y: f64, s: f64, d: f64, c: Rgb| {
        let (x, y, z) = at(f, y, s);
        sphere(x, y, z, d, c)
    };
    let disc = |y: f64, d: f64, h: f64, c: Rgb| cylinder(pose.x, y, pose.z, d, h, c);

    let (skin, top, bottom) = (
        look.color(Part::Skin),
        look.color(Part::Top),
        look.color(Part::Bottom),
    );
    let sleeve = top.map(|v| v * 0.82);
    let shoe = [0.16, 0.16, 0.20];
    let swing = js_sin(pose.phase) * 0.24 * pose.stride;
    let mut out = Vec::with_capacity(20);

    // Legs.
    for (side, step) in [(-0.17, swing), (0.17, -swing)] {
        if pose.emote == Emote::Sit {
            out.push(part(0.34, 0.30, side, [0.70, 0.24, 0.26], bottom));
            out.push(part(0.72, 0.22, side, [0.18, 0.34, 0.26], shoe));
        } else {
            let foot = lift.max(0.0);
            out.push(part(step, 0.45 + foot, side, [0.26, 0.66, 0.26], bottom));
            out.push(part(
                step + 0.06,
                0.07 + foot,
                side,
                [0.38, 0.14, 0.27],
                shoe,
            ));
        }
    }
    // Body and arms.
    out.push(part(0.0, 1.10 + lift, 0.0, [0.42, 0.72, 0.68], top));
    let beat = js_sin(t * 6.0);
    // Height and forward offset of each arm: (right, left).
    let arms = match pose.emote {
        Emote::Wave => [(1.72, 0.0, js_sin(t * 9.0) * 0.12), (1.08, 0.0, 0.0)],
        Emote::Cheer => [(1.72, 0.0, 0.0), (1.72, 0.0, 0.0)],
        Emote::Dance => [
            (1.30 + beat * 0.25, 0.12, 0.0),
            (1.30 - beat * 0.25, 0.12, 0.0),
        ],
        Emote::Sit => [(1.05, 0.14, 0.0), (1.05, 0.14, 0.0)],
        Emote::None => [(1.08, swing, 0.0), (1.08, -swing, 0.0)],
    };
    for (side, (y, forward, sway)) in [1.0, -1.0].into_iter().zip(arms) {
        let (y, s) = (y + lift, side * 0.45 + sway);
        let up = if y - lift > 1.5 { 1.0 } else { -1.0 };
        out.push(part(forward, y, s, [0.20, 0.56, 0.20], sleeve));
        out.push(ball(forward, y + up * 0.33, s, 0.22, skin));
    }
    // Head, with two eyes that show where it looks.
    let head = 1.80 + lift;
    out.push(ball(0.0, head, 0.0, 0.62, skin));
    for side in [-0.12, 0.12] {
        out.push(part(
            0.27,
            head + 0.05,
            side,
            [0.08, 0.10, 0.07],
            [0.08, 0.08, 0.10],
        ));
    }
    // Hair; a hat covers what is on top.
    let hair = look.color(Part::HairColor);
    let hat = look.get(Part::Hat);
    let crown = head + 0.27;
    match look.get(Part::Hair) {
        1 => out.push(ball(-0.05, head + 0.09, 0.0, 0.64, hair)),
        2 => {
            out.push(ball(-0.05, head + 0.09, 0.0, 0.64, hair));
            out.push(part(-0.25, head - 0.22, 0.0, [0.16, 0.66, 0.52], hair));
        }
        3 => {
            out.push(ball(-0.05, head + 0.09, 0.0, 0.64, hair));
            out.push(ball(-0.30, head + 0.24, 0.0, 0.28, hair));
        }
        4 if hat == 0 => out.push(part(-0.05, crown + 0.06, 0.0, [0.56, 0.26, 0.10], hair)),
        5 => out.push(ball(
            -0.08,
            head + if hat == 0 { 0.16 } else { 0.04 },
            0.0,
            0.86,
            hair,
        )),
        _ => {}
    }
    match hat {
        1 => {
            out.push(disc(crown + 0.03, 0.60, 0.18, bottom));
            out.push(part(0.34, crown - 0.03, 0.0, [0.32, 0.05, 0.44], bottom));
        }
        2 => {
            out.push(disc(crown, 0.92, 0.05, shoe));
            out.push(disc(crown + 0.24, 0.56, 0.46, shoe));
        }
        3 => {
            out.push(ball(0.0, head + 0.15, 0.0, 0.66, sleeve));
            out.push(ball(0.0, crown + 0.24, 0.0, 0.18, [0.95, 0.95, 0.95]));
        }
        4 => {
            let gold = [0.96, 0.78, 0.22];
            out.push(disc(crown + 0.02, 0.58, 0.16, gold));
            for i in 0..5 {
                let a = f64::from(i) * std::f64::consts::TAU / 5.0;
                let (f, s) = (js_cos(a) * 0.25, js_sin(a) * 0.25);
                out.push(part(f, crown + 0.16, s, [0.09, 0.16, 0.09], gold));
            }
        }
        5 => {
            for (i, d) in [0.50, 0.36, 0.22, 0.10].into_iter().enumerate() {
                let c = if i % 2 == 0 { top } else { [0.98, 0.95, 0.55] };
                out.push(disc(crown + 0.06 + i as f64 * 0.14, d, 0.14, c));
            }
        }
        _ => {}
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn looks() -> impl Iterator<Item = Appearance> {
        (0..500).map(Appearance::random)
    }

    #[test]
    fn a_choice_out_of_range_changes_nothing_and_cycling_goes_round() {
        let mut look = Appearance::default();
        for part in Part::ALL {
            let before = look;
            assert!(!look.set(part, part.choices()));
            assert_eq!(look, before);
            for _ in 0..part.choices() {
                look.cycle(part, true);
                assert!(look.get(part) < part.choices());
            }
            assert_eq!(look, before);
            look.cycle(part, false);
            look.cycle(part, true);
            assert_eq!(look, before);
        }
    }

    #[test]
    fn random_looks_cover_every_choice() {
        for part in Part::ALL {
            let mut seen = vec![false; usize::from(part.choices())];
            looks().for_each(|l| seen[usize::from(l.get(part))] = true);
            assert!(seen.iter().all(|s| *s), "{part:?}");
        }
    }

    #[test]
    fn every_choice_changes_what_is_drawn() {
        let base = Appearance::default();
        for part in Part::ALL {
            let mut drawn: Vec<Vec<Prim>> = Vec::new();
            for choice in 0..part.choices() {
                let mut look = base;
                // A colour shows only where something wears it.
                assert!(look.set(part, choice));
                let prims = prims(&Pose::default(), &look);
                assert!(!drawn.contains(&prims), "{part:?} {choice}");
                drawn.push(prims);
            }
        }
    }

    #[test]
    fn every_pose_stays_near_its_spot_and_above_the_floor() {
        for (i, look) in looks().enumerate() {
            for emote in Emote::ALL {
                let time = i as f64 * 0.13;
                let pose = Pose {
                    x: 5.0,
                    z: -3.0,
                    facing: time,
                    phase: time * 2.0,
                    stride: 1.0,
                    emote,
                    time,
                };
                for p in prims(&pose, &look) {
                    assert!((p.p[0] - 5.0).hypot(p.p[2] + 3.0) < 1.2, "{emote:?} {p:?}");
                    assert!(p.p[1] - p.d[1] / 2.0 > -0.01, "{emote:?} {p:?}");
                    assert!(p.p[1] + p.d[1] / 2.0 < 3.2, "{emote:?} {p:?}");
                }
            }
        }
    }

    #[test]
    fn it_faces_where_it_walks() {
        for facing in [0.0, 1.0, 2.5, -2.0] {
            let pose = Pose {
                facing,
                ..Pose::default()
            };
            let mut bald = Appearance::default();
            bald.set(Part::Hair, 0);
            let all = prims(&pose, &bald);
            // The eyes are the last two primitives of a bald, bare head.
            let eyes = &all[all.len() - 2..];
            let (x, z) = (eyes[0].p[0] + eyes[1].p[0], eyes[0].p[2] + eyes[1].p[2]);
            assert!((z.atan2(x) - facing).abs() < 1e-9);
        }
    }

    #[test]
    fn limits_and_emotes_are_the_servers() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/vectors/avatar.json");
        let want: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let limits = want["limits"].as_object().unwrap();
        assert_eq!(limits.len(), Part::ALL.len());
        for part in Part::ALL {
            assert_eq!(limits[part.key()], part.choices(), "{part:?}");
        }
        let emotes: Vec<_> = Emote::ALL.iter().map(|e| e.key()).collect();
        assert_eq!(want["emotes"], serde_json::json!(emotes));
        assert_eq!(Emote::from_key("dance"), Some(Emote::Dance));
        assert_eq!(Emote::from_key("Dance"), None);
    }
}
