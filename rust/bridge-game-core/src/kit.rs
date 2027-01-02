//! Deterministic math, seeded randomness and collision helpers.
//!
//! A line-by-line port of `client/staging/bridge-core/activities/games/kit.ts`.
//! Operation order deliberately mirrors the TypeScript so results agree with
//! the golden vectors to within floating-point library differences.
//! `hypot` is V8's own algorithm ([`js_hypot`]) and `sin`/`cos`/`atan2` are the fdlibm
//! routines V8 uses ([`js_sin`], [`js_cos`], [`js_atan2`]), so results are bit-identical;
//! the platform libm differs from V8 in the last bit for a few percent of inputs.

/// `Math.hypot(a, b)` exactly as V8 computes it (`src/builtins/math.tq`): scale by the
/// larger magnitude, sum the squares with Kahan compensation, `sqrt(sum) * max`.
/// libm's `hypot` is correctly rounded and so differs in the last bit now and then,
/// which repeated collisions amplify into visible drift.
pub fn js_hypot(a: f64, b: f64) -> f64 {
    let (a, b) = (a.abs(), b.abs());
    if a.is_infinite() || b.is_infinite() {
        return f64::INFINITY;
    }
    if a.is_nan() || b.is_nan() {
        return f64::NAN;
    }
    let max = a.max(b);
    if max == 0.0 {
        return 0.0;
    }
    let (mut sum, mut compensation) = (0.0_f64, 0.0_f64);
    for x in [a, b] {
        let n = x / max;
        let summand = n * n - compensation;
        let preliminary = sum + summand;
        compensation = (preliminary - sum) - summand;
        sum = preliminary;
    }
    sum.sqrt() * max
}

/// A point or vector on the floor plane.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
#[cfg_attr(feature = "wire", derive(serde::Deserialize))]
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
        js_hypot(self.x, self.z)
    }
    pub fn scale(self, s: f64) -> Vec2 {
        Vec2::new(self.x * s, self.z * s)
    }
    pub fn dist(self, o: Vec2) -> f64 {
        js_hypot(self.x - o.x, self.z - o.z)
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
#[cfg_attr(feature = "wire", derive(serde::Deserialize))]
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

/// An axis-aligned rectangle on the floor plane, by its edges.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Bounds {
    pub min_x: f64,
    pub min_z: f64,
    pub max_x: f64,
    pub max_z: f64,
}

/// `containCircle` from kit.ts: keeps a circle inside `b`, reflecting the velocity
/// component that points out with `restitution`; true when it touched an edge.
pub fn contain_circle(pos: &mut Vec2, vel: &mut Vec2, r: f64, b: Bounds, restitution: f64) -> bool {
    let mut hit = false;
    if pos.x < b.min_x + r {
        pos.x = b.min_x + r;
        if vel.x < 0.0 {
            vel.x = -vel.x * restitution;
        }
        hit = true;
    }
    if pos.x > b.max_x - r {
        pos.x = b.max_x - r;
        if vel.x > 0.0 {
            vel.x = -vel.x * restitution;
        }
        hit = true;
    }
    if pos.z < b.min_z + r {
        pos.z = b.min_z + r;
        if vel.z < 0.0 {
            vel.z = -vel.z * restitution;
        }
        hit = true;
    }
    if pos.z > b.max_z - r {
        pos.z = b.max_z - r;
        if vel.z > 0.0 {
            vel.z = -vel.z * restitution;
        }
        hit = true;
    }
    hit
}

/// JavaScript `Number.prototype.toFixed` for HUD text (`digits` <= 20, |v| < 1e21).
/// The decimal value of a double is exact, so the formats differ only on an exact tie,
/// which JavaScript rounds away from zero and Rust to even; and `-0` prints as `0`.
/// A tie at `digits` places is exactly an odd multiple of 2^-(digits+1).
pub fn js_to_fixed(v: f64, digits: u32) -> String {
    let v = if v == 0.0 { 0.0 } else { v };
    let scaled = v * f64::from(2u32.pow(digits + 1));
    let tie = scaled.fract() == 0.0 && (scaled % 2.0).abs() == 1.0;
    let v = match (tie, v > 0.0) {
        (true, true) => v.next_up(),
        (true, false) => v.next_down(),
        (false, _) => v,
    };
    format!("{v:.prec$}", prec = digits as usize)
}

/// `reflect` from kit.ts: bounces `vel` off a surface with unit normal `n` when it moves
/// into it, keeping `restitution` of the normal speed.
pub fn reflect(vel: &mut Vec2, n: Vec2, restitution: f64) {
    let vn = vel.x * n.x + vel.z * n.z;
    if vn >= 0.0 {
        return;
    }
    vel.x -= (1.0 + restitution) * vn * n.x;
    vel.z -= (1.0 + restitution) * vn * n.z;
}

/// JavaScript `Math.sign`: unlike `f64::signum`, zero keeps its (signed) zero and NaN stays NaN.
pub fn js_sign(v: f64) -> f64 {
    if v > 0.0 {
        1.0
    } else if v < 0.0 {
        -1.0
    } else {
        v
    }
}

// ---- fdlibm trigonometry, as V8 computes `Math.sin`, `Math.cos`, `Math.atan2` ----
// Ported from fdlibm 5.3 (k_sin.c, k_cos.c, e_rem_pio2.c, s_atan.c, e_atan2.c) as
// V8 carries it in src/base/ieee754.cc. Checked bit for bit against Node on 200k
// random inputs each (vectors/trig.json keeps a seeded subset).

fn hi_word(x: f64) -> u32 {
    (x.to_bits() >> 32) as u32
}

fn kernel_sin(x: f64, y: f64, has_tail: bool) -> f64 {
    const S1: f64 = -0.16666666666666632;
    const S2: f64 = 0.00833333333332249;
    const S3: f64 = -0.0001984126982985795;
    const S4: f64 = 2.7557313707070068e-06;
    const S5: f64 = -2.5050760253406863e-08;
    const S6: f64 = 1.58969099521155e-10;
    if hi_word(x) & 0x7fff_ffff < 0x3e40_0000 {
        return x; // |x| < 2^-27
    }
    let z = x * x;
    let v = z * x;
    let r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
    if has_tail {
        x - ((z * (0.5 * y - v * r) - y) - v * S1)
    } else {
        x + v * (S1 + z * r)
    }
}

fn kernel_cos(x: f64, y: f64) -> f64 {
    const C1: f64 = 0.0416666666666666;
    const C2: f64 = -0.001388888888887411;
    const C3: f64 = 2.480158728947673e-05;
    const C4: f64 = -2.7557314351390663e-07;
    const C5: f64 = 2.087572321298175e-09;
    const C6: f64 = -1.1359647557788195e-11;
    let ix = hi_word(x) & 0x7fff_ffff;
    if ix < 0x3e40_0000 {
        return 1.0; // |x| < 2^-27
    }
    let z = x * x;
    let r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))));
    if ix < 0x3fd3_3333 {
        return 1.0 - (0.5 * z - (z * r - x * y)); // |x| < 0.3
    }
    let qx = if ix > 0x3fe9_0000 {
        0.28125
    } else {
        f64::from_bits(u64::from(ix - 0x0020_0000) << 32) // x/4, high word only
    };
    let hz = 0.5 * z - qx;
    let a = 1.0 - qx;
    a - (hz - (z * r - x * y))
}

/// High words of n·π/2 for n = 1..32: where cancellation needs a second step.
const NPIO2_HW: [u32; 32] = [
    0x3ff9_21fb,
    0x4009_21fb,
    0x4012_d97c,
    0x4019_21fb,
    0x401f_6a7a,
    0x4022_d97c,
    0x4025_fdbb,
    0x4029_21fb,
    0x402c_463a,
    0x402f_6a7a,
    0x4031_475c,
    0x4032_d97c,
    0x4034_6b9c,
    0x4035_fdbb,
    0x4037_8fdb,
    0x4039_21fb,
    0x403a_b41b,
    0x403c_463a,
    0x403d_d85a,
    0x403f_6a7a,
    0x4040_7e4c,
    0x4041_475c,
    0x4042_106c,
    0x4042_d97c,
    0x4043_a28c,
    0x4044_6b9c,
    0x4045_34ac,
    0x4045_fdbb,
    0x4046_c6cb,
    0x4047_8fdb,
    0x4048_58eb,
    0x4049_21fb,
];

/// Reduces x to y0 + y1 in [-π/4, π/4] and returns the quadrant, for
/// |x| ≤ 2^19·π/2; `None` beyond that (fdlibm's large-argument path is not ported).
fn rem_pio2(x: f64) -> Option<(i32, f64, f64)> {
    const INV_PIO2: f64 = std::f64::consts::FRAC_2_PI;
    const PIO2_1: f64 = 1.5707963267341256;
    const PIO2_1T: f64 = 6.077100506506192e-11;
    const PIO2_2: f64 = 6.077100506303966e-11;
    const PIO2_2T: f64 = 2.0222662487959506e-21;
    const PIO2_3: f64 = 2.0222662487111665e-21;
    const PIO2_3T: f64 = 8.4784276603689e-32;
    let negative = x.is_sign_negative();
    let ix = hi_word(x) & 0x7fff_ffff;
    if ix < 0x4002_d97c {
        // |x| < 3π/4: n = ±1 with a two- or three-part π/2.
        let (z, n) = if negative {
            (x + PIO2_1, -1)
        } else {
            (x - PIO2_1, 1)
        };
        let sign = if negative { -1.0 } else { 1.0 };
        let (z, tail) = if ix == 0x3ff9_21fb {
            (z - sign * PIO2_2, PIO2_2T)
        } else {
            (z, PIO2_1T)
        };
        let y0 = z - sign * tail;
        return Some((n, y0, (z - y0) - sign * tail));
    }
    if ix > 0x4139_21fb {
        return None;
    }
    let t = x.abs();
    // fdlibm truncates t·(2/π) + 1/2 to an int: t is at most 2^19·π/2 here.
    let n = (t * INV_PIO2 + 0.5).trunc();
    let mut r = t - n * PIO2_1;
    let mut w = n * PIO2_1T;
    let quadrant = n as i32;
    let y0 = if quadrant < 32 && ix != NPIO2_HW[(quadrant - 1) as usize] {
        r - w
    } else {
        let exponent = |v: f64| ((hi_word(v) >> 20) & 0x7ff) as i32;
        let j = (ix >> 20) as i32;
        let mut y = r - w;
        if j - exponent(y) > 16 {
            let t = r;
            w = n * PIO2_2;
            r = t - w;
            w = n * PIO2_2T - ((t - r) - w);
            y = r - w;
            if j - exponent(y) > 49 {
                let t = r;
                w = n * PIO2_3;
                r = t - w;
                w = n * PIO2_3T - ((t - r) - w);
                y = r - w;
            }
        }
        y
    };
    let y1 = (r - y0) - w;
    Some(if negative {
        (-quadrant, -y0, -y1)
    } else {
        (quadrant, y0, y1)
    })
}

/// `Math.sin` exactly as V8 computes it, for |x| ≤ 2^19·π/2 (about 823 550); every
/// game input is far below that. Beyond it this falls back to the platform `sin`.
pub fn js_sin(x: f64) -> f64 {
    if !x.is_finite() {
        return f64::NAN; // sin/cos of ±Infinity and NaN
    }
    if hi_word(x) & 0x7fff_ffff <= 0x3fe9_21fb {
        return kernel_sin(x, 0.0, false);
    }
    match rem_pio2(x) {
        None => x.sin(),
        Some((n, a, b)) => match n & 3 {
            0 => kernel_sin(a, b, true),
            1 => kernel_cos(a, b),
            2 => -kernel_sin(a, b, true),
            _ => -kernel_cos(a, b),
        },
    }
}

/// `Math.cos` exactly as V8 computes it; same range as [`js_sin`].
pub fn js_cos(x: f64) -> f64 {
    if !x.is_finite() {
        return f64::NAN; // sin/cos of ±Infinity and NaN
    }
    if hi_word(x) & 0x7fff_ffff <= 0x3fe9_21fb {
        return kernel_cos(x, 0.0);
    }
    match rem_pio2(x) {
        None => x.cos(),
        Some((n, a, b)) => match n & 3 {
            0 => kernel_cos(a, b),
            1 => -kernel_sin(a, b, true),
            2 => -kernel_cos(a, b),
            _ => kernel_sin(a, b, true),
        },
    }
}

const ATAN_HI: [f64; 4] = [
    0.4636476090008061, // atan(1/2)
    std::f64::consts::FRAC_PI_4,
    0.982793723247329, // atan(3/2)
    std::f64::consts::FRAC_PI_2,
];
const ATAN_LO: [f64; 4] = [
    2.2698777452961687e-17,
    3.061616997868383e-17,
    1.3903311031230998e-17,
    6.123233995736766e-17,
];
const AT: [f64; 11] = [
    0.3333333333333293,
    -0.19999999999876483,
    0.14285714272503466,
    -0.11111110405462356,
    0.09090887133436507,
    -0.0769187620504483,
    0.06661073137387531,
    -0.058335701337905735,
    0.049768779946159324,
    -0.036531572744216916,
    0.016285820115365782,
];

/// `Math.atan` exactly as V8 computes it.
pub fn js_atan(x: f64) -> f64 {
    let ix = hi_word(x) & 0x7fff_ffff;
    if ix >= 0x4410_0000 {
        // |x| ≥ 2^66, or NaN
        if x.is_nan() {
            return x + x;
        }
        let v = ATAN_HI[3] + ATAN_LO[3];
        return if x.is_sign_negative() { -v } else { v };
    }
    let (id, t) = if ix < 0x3fdc_0000 {
        if ix < 0x3e40_0000 {
            return x; // |x| < 2^-27
        }
        (None, x)
    } else {
        let a = x.abs();
        if ix < 0x3ff3_0000 {
            if ix < 0x3fe6_0000 {
                (Some(0), (2.0 * a - 1.0) / (2.0 + a))
            } else {
                (Some(1), (a - 1.0) / (a + 1.0))
            }
        } else if ix < 0x4003_8000 {
            (Some(2), (a - 1.5) / (1.0 + 1.5 * a))
        } else {
            (Some(3), -1.0 / a)
        }
    };
    let z = t * t;
    let w = z * z;
    let s1 = z * (AT[0] + w * (AT[2] + w * (AT[4] + w * (AT[6] + w * (AT[8] + w * AT[10])))));
    let s2 = w * (AT[1] + w * (AT[3] + w * (AT[5] + w * (AT[7] + w * AT[9]))));
    match id {
        None => t - t * (s1 + s2),
        Some(i) => {
            let z = ATAN_HI[i] - ((t * (s1 + s2) - ATAN_LO[i]) - t);
            if x.is_sign_negative() { -z } else { z }
        }
    }
}

/// `Math.atan2(y, x)` exactly as V8 computes it, signed zeros and infinities included.
pub fn js_atan2(y: f64, x: f64) -> f64 {
    use std::f64::consts::{FRAC_PI_2, FRAC_PI_4, PI};
    const PI_LO: f64 = 1.2246467991473532e-16;
    if x.is_nan() || y.is_nan() {
        return x + y;
    }
    if x == 1.0 {
        return js_atan(y);
    }
    let m = u8::from(y.is_sign_negative()) | (u8::from(x.is_sign_negative()) << 1);
    if y == 0.0 {
        return match m {
            0 | 1 => y,
            2 => PI,
            _ => -PI,
        };
    }
    if x == 0.0 {
        return if y < 0.0 { -FRAC_PI_2 } else { FRAC_PI_2 };
    }
    if x.is_infinite() {
        return match (y.is_infinite(), m) {
            (true, 0) => FRAC_PI_4,
            (true, 1) => -FRAC_PI_4,
            (true, 2) => 3.0 * FRAC_PI_4,
            (true, _) => -3.0 * FRAC_PI_4,
            (false, 0) => 0.0,
            (false, 1) => -0.0,
            (false, 2) => PI,
            (false, _) => -PI,
        };
    }
    if y.is_infinite() {
        return if y < 0.0 { -FRAC_PI_2 } else { FRAC_PI_2 };
    }
    let ix = (hi_word(x) & 0x7fff_ffff) as i32;
    let iy = (hi_word(y) & 0x7fff_ffff) as i32;
    let k = (iy - ix) >> 20;
    let (z, m) = if k > 60 {
        (FRAC_PI_2 + 0.5 * PI_LO, m & 1) // |y/x| > 2^60
    } else if x < 0.0 && k < -60 {
        (0.0, m) // 0 > |y|/x > -2^-60
    } else {
        (js_atan((y / x).abs()), m)
    };
    match m {
        0 => z,
        1 => -z,
        2 => PI - (z - PI_LO),
        _ => (z - PI_LO) - PI,
    }
}
