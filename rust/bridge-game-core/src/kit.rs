//! Deterministic math, seeded randomness and collision helpers.
//!
//! A line-by-line port of `client/staging/bridge-core/activities/games/kit.ts`.
//! Operation order deliberately mirrors the TypeScript so results agree with
//! the golden vectors to within floating-point library differences
//! (`hypot`/`sin`/`cos` may differ by an ulp between V8 and Rust's libm).

/// A point or vector on the floor plane.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Vec2 {
    pub x: f64,
    pub z: f64,
}

impl Vec2 {
    pub const ZERO: Vec2 = Vec2 { x: 0.0, z: 0.0 };
    pub fn new(x: f64, z: f64) -> Self {
        Self { x, z }
    }
    pub fn len(self) -> f64 {
        self.x.hypot(self.z)
    }
    pub fn scale(self, s: f64) -> Vec2 {
        Vec2::new(self.x * s, self.z * s)
    }
    pub fn dist(self, o: Vec2) -> f64 {
        (self.x - o.x).hypot(self.z - o.z)
    }
    pub fn norm(self) -> Vec2 {
        let l = self.len();
        if l > 1e-9 {
            Vec2::new(self.x / l, self.z / l)
        } else {
            Vec2::ZERO
        }
    }
    pub fn clamp_len(self, max: f64) -> Vec2 {
        let l = self.len();
        if l > max { self.scale(max / l) } else { self }
    }
}

impl std::ops::Sub for Vec2 {
    type Output = Vec2;
    fn sub(self, o: Vec2) -> Vec2 {
        Vec2::new(self.x - o.x, self.z - o.z)
    }
}

/// JavaScript `Math.round`: halves round toward +∞, and a value in [-0.5, 0) rounds to -0
/// (the sign reaches `atan2`, so it matters). `v - v.floor()` is exact, unlike `v + 0.5`,
/// which rounds 0.49999999999999994 up to 1.
pub fn js_round(v: f64) -> f64 {
    if !v.is_finite() {
        return v;
    }
    let down = v.floor();
    let r = if v - down >= 0.5 { down + 1.0 } else { down };
    if r == 0.0 && v.is_sign_negative() {
        -0.0
    } else {
        r
    }
}

/// `round4` from kit.ts: 4 decimal places.
pub fn round4(v: f64) -> f64 {
    js_round(v * 10_000.0) / 10_000.0
}

/// Mulberry32, bit-identical to the TypeScript `Rng`.
#[derive(Debug, Clone)]
pub struct Rng {
    s: u32,
}

impl Rng {
    pub fn new(seed: u32) -> Self {
        Self {
            s: if seed == 0 { 0x9e37_79b9 } else { seed },
        }
    }
    pub fn next_f64(&mut self) -> f64 {
        self.s = self.s.wrapping_add(0x6d2b_79f5);
        let mut t = self.s;
        t = (t ^ (t >> 15)).wrapping_mul(t | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        f64::from(t ^ (t >> 14)) / 4_294_967_296.0
    }
    /// Uniform integer in `0..max_exclusive` (as `Math.floor(next * max)`).
    pub fn int(&mut self, max_exclusive: usize) -> usize {
        // next_f64() < 1, so the product is < max_exclusive and fits.
        #[allow(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            clippy::cast_precision_loss
        )]
        let v = (self.next_f64() * max_exclusive as f64).floor() as usize;
        v
    }
    pub fn range(&mut self, lo: f64, hi: f64) -> f64 {
        lo + (hi - lo) * self.next_f64()
    }
    pub fn shuffle<T>(&mut self, items: &mut [T]) {
        for i in (1..items.len()).rev() {
            let j = self.int(i + 1);
            items.swap(i, j);
        }
    }
}

/// Axis-aligned box on the floor plane.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Box2 {
    pub x: f64,
    pub z: f64,
    pub w: f64,
    pub d: f64,
}

pub fn closest_on_box(p: Vec2, b: Box2) -> Vec2 {
    Vec2::new(p.x.clamp(b.x, b.x + b.w), p.z.clamp(b.z, b.z + b.d))
}

/// Pushes a circle out of a box; returns the outward contact normal.
pub fn resolve_circle_box(pos: &mut Vec2, radius: f64, b: Box2) -> Option<Vec2> {
    let c = closest_on_box(*pos, b);
    let d = *pos - c;
    let l = d.len();
    if l > 1e-9 {
        if l >= radius {
            return None;
        }
        let n = d.scale(1.0 / l);
        pos.x = c.x + n.x * radius;
        pos.z = c.z + n.z * radius;
        return Some(n);
    }
    let left = pos.x - b.x;
    let right = b.x + b.w - pos.x;
    let top = pos.z - b.z;
    let bottom = b.z + b.d - pos.z;
    let m = left.min(right).min(top).min(bottom);
    if m == left {
        pos.x = b.x - radius;
        return Some(Vec2::new(-1.0, 0.0));
    }
    if m == right {
        pos.x = b.x + b.w + radius;
        return Some(Vec2::new(1.0, 0.0));
    }
    if m == top {
        pos.z = b.z - radius;
        return Some(Vec2::new(0.0, -1.0));
    }
    pos.z = b.z + b.d + radius;
    Some(Vec2::new(0.0, 1.0))
}

/// Elastic circle collision with masses; returns true when bodies touched.
#[allow(clippy::too_many_arguments)]
pub fn collide_circles(
    pa: &mut Vec2,
    va: &mut Vec2,
    pb: &mut Vec2,
    vb: &mut Vec2,
    ra: f64,
    rb: f64,
    restitution: f64,
    mass_a: f64,
    mass_b: f64,
) -> bool {
    let d = *pb - *pa;
    let l = d.len();
    let min = ra + rb;
    if l >= min || l < 1e-9 {
        return false;
    }
    let n = d.scale(1.0 / l);
    let overlap = min - l;
    let total = mass_a + mass_b;
    pa.x -= n.x * overlap * (mass_b / total);
    pa.z -= n.z * overlap * (mass_b / total);
    pb.x += n.x * overlap * (mass_a / total);
    pb.z += n.z * overlap * (mass_a / total);
    let rel = (vb.x - va.x) * n.x + (vb.z - va.z) * n.z;
    if rel < 0.0 {
        let j = -(1.0 + restitution) * rel / (1.0 / mass_a + 1.0 / mass_b);
        va.x -= (j / mass_a) * n.x;
        va.z -= (j / mass_a) * n.z;
        vb.x += (j / mass_b) * n.x;
        vb.z += (j / mass_b) * n.z;
    }
    true
}

/// Segment vs box intersection (Liang–Barsky).
pub fn segment_hits_box(a: Vec2, b: Vec2, bx: Box2) -> bool {
    let (mut t0, mut t1) = (0.0_f64, 1.0_f64);
    let dx = b.x - a.x;
    let dz = b.z - a.z;
    let checks = [
        (-dx, a.x - bx.x),
        (dx, bx.x + bx.w - a.x),
        (-dz, a.z - bx.z),
        (dz, bx.z + bx.d - a.z),
    ];
    for (p, q) in checks {
        if p.abs() < 1e-12 {
            if q < 0.0 {
                return false;
            }
            continue;
        }
        let r = q / p;
        if p < 0.0 {
            if r > t1 {
                return false;
            }
            if r > t0 {
                t0 = r;
            }
        } else {
            if r < t0 {
                return false;
            }
            if r < t1 {
                t1 = r;
            }
        }
    }
    true
}

pub fn line_of_sight(a: Vec2, b: Vec2, walls: &[Box2]) -> bool {
    !walls.iter().any(|w| segment_hits_box(a, b, *w))
}

/// Accelerates a velocity toward a target with a bounded rate.
pub fn steer(vel: &mut Vec2, wish: Vec2, max_speed: f64, accel: f64, dt: f64) {
    let target = wish.clamp_len(1.0).scale(max_speed);
    let delta = target - *vel;
    let step = delta.clamp_len(accel * dt);
    vel.x += step.x;
    vel.z += step.z;
}
