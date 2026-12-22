//! Mini Kart Racing track geometry — port of `TRACK` / `trackDistance` in `games/kart.ts`.

use crate::kit::{Vec2, js_hypot};

pub const TRACK: [Vec2; 10] = [
    Vec2 { x: 0.0, z: 0.0 },
    Vec2 { x: 30.0, z: 0.0 },
    Vec2 { x: 44.0, z: 8.0 },
    Vec2 { x: 46.0, z: 24.0 },
    Vec2 { x: 34.0, z: 34.0 },
    Vec2 { x: 18.0, z: 28.0 },
    Vec2 { x: 8.0, z: 38.0 },
    Vec2 { x: -8.0, z: 36.0 },
    Vec2 { x: -14.0, z: 20.0 },
    Vec2 { x: -12.0, z: 6.0 },
];
pub const TRACK_HALF_WIDTH: f64 = 4.0;

/// Distance from `p` to the closed centre line and the index of the nearest segment.
pub fn track_distance(p: Vec2) -> (f64, usize) {
    let mut best = f64::INFINITY;
    let mut seg = 0;
    for i in 0..TRACK.len() {
        let a = TRACK[i];
        let b = TRACK[(i + 1) % TRACK.len()];
        let ab = Vec2::new(b.x - a.x, b.z - a.z);
        let t = (((p.x - a.x) * ab.x + (p.z - a.z) * ab.z) / (ab.x * ab.x + ab.z * ab.z))
            .clamp(0.0, 1.0);
        let d = js_hypot(p.x - (a.x + ab.x * t), p.z - (a.z + ab.z * t));
        if d < best {
            best = d;
            seg = i;
        }
    }
    (best, seg)
}
