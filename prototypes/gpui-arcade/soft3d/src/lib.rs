//! CPU reference renderer for the `bridge-game-core` scene contract.
//!
//! Mirrors `client/staging/bridge-core/activities/online/arcade/renderer.mjs`:
//! the same unit meshes, orbit camera (`cameraEye`), `perspective(0.9)`,
//! `translate · rotateY · rotateZ · scale` model matrix and Lambert term
//! `c * (0.38 + 0.62 * max(n·l, 0))`. It adds near-plane clipping and a
//! depth buffer. Output is tightly packed RGBA8.
//!
//! It is the reference the GPU renderer (`bridge-gpu3d`, wgpu) is tested
//! against, and the arcade's fallback when no GPU adapter exists. Both hand
//! GPUI 0.2.2 finished frames as `RenderImage`s.

use bridge_game_core::scene::{Prim, Scene, Shape};
use std::f32::consts::PI;

pub type V3 = [f32; 3];
type V4 = [f32; 4];
/// Column-major 4×4 matrix, like WebGL.
pub type M4 = [f32; 16];

/// Background colour (the WebGL renderer's clear colour).
pub const SKY: [u8; 4] = [158, 199, 235, 255];
const NEAR: f32 = 0.1;
const FAR: f32 = 400.0;

/// One triangle vertex: position and normal in unit-mesh space.
#[derive(Debug, Clone, Copy)]
pub struct Vert {
    pub p: V3,
    pub n: V3,
}

#[derive(Debug, Clone)]
pub struct Meshes {
    cube: Vec<Vert>,
    sphere: Vec<Vert>,
    cylinder: Vec<Vert>,
}

impl Default for Meshes {
    fn default() -> Self {
        Self::new(12, 16)
    }
}

impl Meshes {
    pub fn new(sphere_segments: u32, cylinder_segments: u32) -> Self {
        Self {
            cube: unit_cube(),
            sphere: unit_sphere(sphere_segments),
            cylinder: unit_cylinder(cylinder_segments),
        }
    }
    /// The unit mesh for a shape, as a triangle list.
    pub fn get(&self, shape: Shape) -> &[Vert] {
        match shape {
            Shape::Box => &self.cube,
            Shape::Ball => &self.sphere,
            Shape::Cyl => &self.cylinder,
        }
    }
}

fn unit_cube() -> Vec<Vert> {
    let faces: [(V3, [V3; 4]); 6] = [
        (
            [0., 0., 1.],
            [[-1., -1., 1.], [1., -1., 1.], [1., 1., 1.], [-1., 1., 1.]],
        ),
        (
            [0., 0., -1.],
            [
                [1., -1., -1.],
                [-1., -1., -1.],
                [-1., 1., -1.],
                [1., 1., -1.],
            ],
        ),
        (
            [1., 0., 0.],
            [[1., -1., 1.], [1., -1., -1.], [1., 1., -1.], [1., 1., 1.]],
        ),
        (
            [-1., 0., 0.],
            [
                [-1., -1., -1.],
                [-1., -1., 1.],
                [-1., 1., 1.],
                [-1., 1., -1.],
            ],
        ),
        (
            [0., 1., 0.],
            [[-1., 1., 1.], [1., 1., 1.], [1., 1., -1.], [-1., 1., -1.]],
        ),
        (
            [0., -1., 0.],
            [
                [-1., -1., -1.],
                [1., -1., -1.],
                [1., -1., 1.],
                [-1., -1., 1.],
            ],
        ),
    ];
    let mut v = Vec::with_capacity(36);
    for (n, q) in faces {
        for i in [0, 1, 2, 0, 2, 3] {
            v.push(Vert {
                p: [q[i][0] * 0.5, q[i][1] * 0.5, q[i][2] * 0.5],
                n,
            });
        }
    }
    v
}

fn unit_sphere(seg: u32) -> Vec<Vert> {
    let pt = |i: u32, j: u32| -> V3 {
        let th = i as f32 / seg as f32 * PI;
        let ph = j as f32 / seg as f32 * 2.0 * PI;
        [th.sin() * ph.cos(), th.cos(), th.sin() * ph.sin()]
    };
    let mut v = Vec::new();
    for i in 0..seg {
        for j in 0..seg {
            let (a, b, c, d) = (pt(i, j), pt(i + 1, j), pt(i + 1, j + 1), pt(i, j + 1));
            for p in [a, b, c, a, c, d] {
                v.push(Vert {
                    p: [p[0] * 0.5, p[1] * 0.5, p[2] * 0.5],
                    n: p,
                });
            }
        }
    }
    v
}

fn unit_cylinder(seg: u32) -> Vec<Vert> {
    let mut v = Vec::new();
    for j in 0..seg {
        let a0 = j as f32 / seg as f32 * 2.0 * PI;
        let a1 = (j + 1) as f32 / seg as f32 * 2.0 * PI;
        let (x0, z0, x1, z1) = (
            a0.cos() * 0.5,
            a0.sin() * 0.5,
            a1.cos() * 0.5,
            a1.sin() * 0.5,
        );
        let (n0, n1) = ([a0.cos(), 0., a0.sin()], [a1.cos(), 0., a1.sin()]);
        for (p, n) in [
            ([x0, -0.5, z0], n0),
            ([x1, -0.5, z1], n1),
            ([x1, 0.5, z1], n1),
            ([x0, -0.5, z0], n0),
            ([x1, 0.5, z1], n1),
            ([x0, 0.5, z0], n0),
            ([0., 0.5, 0.], [0., 1., 0.]),
            ([x1, 0.5, z1], [0., 1., 0.]),
            ([x0, 0.5, z0], [0., 1., 0.]),
            ([0., -0.5, 0.], [0., -1., 0.]),
            ([x0, -0.5, z0], [0., -1., 0.]),
            ([x1, -0.5, z1], [0., -1., 0.]),
        ] {
            v.push(Vert { p, n });
        }
    }
    v
}

fn mul(a: &M4, b: &M4) -> M4 {
    let mut o = [0.0; 16];
    for c in 0..4 {
        for r in 0..4 {
            o[c * 4 + r] = (0..4).map(|k| a[k * 4 + r] * b[c * 4 + k]).sum();
        }
    }
    o
}

fn perspective(fov: f32, aspect: f32) -> M4 {
    let f = 1.0 / (fov / 2.0).tan();
    let nf = 1.0 / (NEAR - FAR);
    [
        f / aspect,
        0.,
        0.,
        0.,
        0.,
        f,
        0.,
        0.,
        0.,
        0.,
        (FAR + NEAR) * nf,
        -1.,
        0.,
        0.,
        2. * FAR * NEAR * nf,
        0.,
    ]
}

fn normalize(a: V3) -> V3 {
    let l = (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]).sqrt();
    if l > 0.0 {
        [a[0] / l, a[1] / l, a[2] / l]
    } else {
        a
    }
}
fn cross(a: V3, b: V3) -> V3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn dot(a: V3, b: V3) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn look_at(eye: V3, target: V3) -> M4 {
    let z = normalize([eye[0] - target[0], eye[1] - target[1], eye[2] - target[2]]);
    let x = normalize(cross([0., 1., 0.], z));
    let y = cross(z, x);
    [
        x[0],
        y[0],
        z[0],
        0.,
        x[1],
        y[1],
        z[1],
        0.,
        x[2],
        y[2],
        z[2],
        0.,
        -dot(x, eye),
        -dot(y, eye),
        -dot(z, eye),
        1.,
    ]
}

/// `translate · rotateY · rotateZ · scale` for one primitive (`r` about Y, the tilt `t` about Z).
pub fn model(p: &Prim) -> M4 {
    let (c, s) = ((p.r as f32).cos(), (p.r as f32).sin());
    let (ct, st) = ((p.t as f32).cos(), (p.t as f32).sin());
    let d = [p.d[0] as f32, p.d[1] as f32, p.d[2] as f32];
    [
        c * ct * d[0],
        st * d[0],
        -s * ct * d[0],
        0.,
        -c * st * d[1],
        ct * d[1],
        s * st * d[1],
        0.,
        s * d[2],
        0.,
        c * d[2],
        0.,
        p.p[0] as f32,
        p.p[1] as f32,
        p.p[2] as f32,
        1.,
    ]
}

fn xform(m: &M4, v: V3, w: f32) -> V4 {
    let mut o = [0.0; 4];
    for (r, out) in o.iter_mut().enumerate() {
        *out = m[r] * v[0] + m[4 + r] * v[1] + m[8 + r] * v[2] + m[12 + r] * w;
    }
    o
}

/// The camera's view-projection for a scene: OpenGL clip space (z in -1..1).
pub fn view_projection(scene: &Scene, camera: &Camera, aspect: f32) -> M4 {
    let focus = [
        scene.focus[0] as f32,
        scene.focus[1] as f32,
        scene.focus[2] as f32,
    ];
    mul(
        &perspective(camera.fov, aspect),
        &look_at(camera.eye(focus, scene.zoom as f32), focus),
    )
}

/// Orbit camera, the same parameters as `ArcadeRenderer` (`yaw` starts at π/2).
#[derive(Debug, Clone, Copy)]
pub struct Camera {
    pub yaw: f32,
    pub pitch: f32,
    pub fov: f32,
}

impl Default for Camera {
    fn default() -> Self {
        Self {
            yaw: PI / 2.0,
            pitch: 0.75,
            fov: 0.9,
        }
    }
}

impl Camera {
    pub fn eye(&self, focus: V3, zoom: f32) -> V3 {
        [
            focus[0] + self.yaw.cos() * self.pitch.cos() * zoom,
            focus[1] + self.pitch.sin() * zoom,
            focus[2] + self.yaw.sin() * self.pitch.cos() * zoom,
        ]
    }
}

/// RGBA8 colour buffer plus depth.
#[derive(Debug, Clone)]
pub struct Framebuffer {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
    depth: Vec<f32>,
}

/// Counters for one frame.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Stats {
    pub prims: usize,
    pub triangles: usize,
    pub fragments: usize,
}

impl Framebuffer {
    pub fn new(width: u32, height: u32) -> Self {
        let n = (width as usize) * (height as usize);
        Self {
            width,
            height,
            rgba: vec![0; n * 4],
            depth: vec![f32::INFINITY; n],
        }
    }

    pub fn pixel(&self, x: u32, y: u32) -> [u8; 4] {
        let i = ((y * self.width + x) * 4) as usize;
        [
            self.rgba[i],
            self.rgba[i + 1],
            self.rgba[i + 2],
            self.rgba[i + 3],
        ]
    }

    /// Draws `scene` from `camera`; returns per-frame counters.
    pub fn render(&mut self, scene: &Scene, camera: &Camera, meshes: &Meshes) -> Stats {
        for px in self.rgba.as_chunks_mut::<4>().0 {
            *px = SKY;
        }
        self.depth.fill(f32::INFINITY);
        let aspect = self.width as f32 / self.height.max(1) as f32;
        let vp = view_projection(scene, camera, aspect);
        let light = normalize([0.4, 1.0, 0.3]);
        let mut stats = Stats {
            prims: scene.prims.len(),
            ..Stats::default()
        };
        for prim in &scene.prims {
            let m = model(prim);
            let mvp = mul(&vp, &m);
            let base = [prim.c[0], prim.c[1], prim.c[2]];
            for tri in meshes.get(prim.shape).as_chunks::<3>().0 {
                // Flat shading from the mean model-space normal (mat3(m) * n, as the shader).
                let n = normalize(tri.iter().fold([0.0; 3], |acc, v| {
                    let w = xform(&m, v.n, 0.0);
                    [acc[0] + w[0], acc[1] + w[1], acc[2] + w[2]]
                }));
                let k = 0.38 + 0.62 * dot(n, light).max(0.0);
                let color = [
                    to_u8(base[0] * k),
                    to_u8(base[1] * k),
                    to_u8(base[2] * k),
                    255,
                ];
                let clip = [
                    xform(&mvp, tri[0].p, 1.0),
                    xform(&mvp, tri[1].p, 1.0),
                    xform(&mvp, tri[2].p, 1.0),
                ];
                for t in clip_near(clip) {
                    stats.triangles += 1;
                    stats.fragments += self.raster(t, color);
                }
            }
        }
        stats
    }

    fn raster(&mut self, clip: [V4; 3], color: [u8; 4]) -> usize {
        let (w, h) = (self.width as f32, self.height as f32);
        let s: Vec<V3> = clip
            .iter()
            .map(|c| {
                [
                    (c[0] / c[3] * 0.5 + 0.5) * w,
                    (0.5 - c[1] / c[3] * 0.5) * h,
                    c[2] / c[3],
                ]
            })
            .collect();
        let area = edge(s[0], s[1], s[2]);
        if area.abs() < 1e-9 {
            return 0;
        }
        let min_x = s
            .iter()
            .map(|p| p[0])
            .fold(f32::INFINITY, f32::min)
            .floor()
            .max(0.0) as u32;
        let max_x = s
            .iter()
            .map(|p| p[0])
            .fold(f32::NEG_INFINITY, f32::max)
            .ceil()
            .min(w - 1.0);
        let min_y = s
            .iter()
            .map(|p| p[1])
            .fold(f32::INFINITY, f32::min)
            .floor()
            .max(0.0) as u32;
        let max_y = s
            .iter()
            .map(|p| p[1])
            .fold(f32::NEG_INFINITY, f32::max)
            .ceil()
            .min(h - 1.0);
        if max_x < 0.0 || max_y < 0.0 {
            return 0;
        }
        let (max_x, max_y) = (max_x as u32, max_y as u32);
        let mut drawn = 0;
        for y in min_y..=max_y {
            for x in min_x..=max_x {
                let p = [x as f32 + 0.5, y as f32 + 0.5, 0.0];
                let (w0, w1, w2) = (
                    edge(s[1], s[2], p) / area,
                    edge(s[2], s[0], p) / area,
                    edge(s[0], s[1], p) / area,
                );
                if w0 < 0.0 || w1 < 0.0 || w2 < 0.0 {
                    continue;
                }
                let z = w0 * s[0][2] + w1 * s[1][2] + w2 * s[2][2];
                let i = (y * self.width + x) as usize;
                if z < -1.0 || z >= self.depth[i] {
                    continue;
                }
                self.depth[i] = z;
                self.rgba[i * 4..i * 4 + 4].copy_from_slice(&color);
                drawn += 1;
            }
        }
        drawn
    }
}

fn to_u8(v: f32) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0).round() as u8
}

fn edge(a: V3, b: V3, p: V3) -> f32 {
    (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
}

/// Clips a clip-space triangle against `w > NEAR`; yields 0, 1 or 2 triangles.
fn clip_near(t: [V4; 3]) -> Vec<[V4; 3]> {
    let inside = |v: &V4| v[3] > NEAR;
    let mut poly: Vec<V4> = Vec::with_capacity(4);
    for i in 0..3 {
        let (a, b) = (t[i], t[(i + 1) % 3]);
        if inside(&a) {
            poly.push(a);
        }
        if inside(&a) != inside(&b) {
            let k = (NEAR - a[3]) / (b[3] - a[3]);
            poly.push([
                a[0] + (b[0] - a[0]) * k,
                a[1] + (b[1] - a[1]) * k,
                a[2] + (b[2] - a[2]) * k,
                NEAR,
            ]);
        }
    }
    (1..poly.len().saturating_sub(1))
        .map(|i| [poly[0], poly[i], poly[i + 1]])
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use bridge_game_core::kit::Rng;
    use bridge_game_core::lastone::{self, LastOne};
    use bridge_game_core::scene::{cube, sphere};

    fn scene(prims: Vec<Prim>) -> Scene {
        Scene {
            prims,
            focus: [0.0, 0.0, 0.0],
            zoom: 10.0,
            hud: vec![],
        }
    }

    #[test]
    fn mesh_sizes_match_the_webgl_renderer() {
        let m = Meshes::new(14, 18);
        assert_eq!(m.cube.len(), 36);
        assert_eq!(m.sphere.len(), 14 * 14 * 6);
        assert_eq!(m.cylinder.len(), 18 * 12);
    }

    #[test]
    fn empty_scene_is_sky() {
        let mut fb = Framebuffer::new(64, 48);
        let stats = fb.render(&scene(vec![]), &Camera::default(), &Meshes::default());
        assert_eq!(stats.fragments, 0);
        assert_eq!(fb.pixel(10, 10), SKY);
    }

    #[test]
    fn centred_box_covers_the_centre_with_lit_colour() {
        let mut fb = Framebuffer::new(160, 120);
        let s = scene(vec![cube(0.0, 0.0, 0.0, 2.0, 2.0, 2.0, [1.0, 0.0, 0.0])]);
        let stats = fb.render(&s, &Camera::default(), &Meshes::default());
        assert!(stats.fragments > 500, "{stats:?}");
        let c = fb.pixel(80, 60);
        assert!(c[0] > 90 && c[1] == 0 && c[2] == 0, "{c:?}");
        assert_eq!(fb.pixel(2, 2), SKY);
    }

    #[test]
    fn nearer_primitive_wins_the_depth_test() {
        let mut fb = Framebuffer::new(160, 120);
        // Both spheres sit on the view axis (eye direction from the focus), one on each side.
        let cam = Camera::default();
        let e = normalize(cam.eye([0.0; 3], 1.0));
        let at = |k: f32| {
            (
                f64::from(e[0] * k),
                f64::from(e[1] * k),
                f64::from(e[2] * k),
            )
        };
        let ((fx, fy, fz), (nx, ny, nz)) = (at(-3.0), at(3.0));
        let far = sphere(fx, fy, fz, 3.0, [0.0, 0.0, 1.0]);
        let near = sphere(nx, ny, nz, 3.0, [0.0, 1.0, 0.0]);
        for order in [vec![far, near], vec![near, far]] {
            fb.render(&scene(order), &Camera::default(), &Meshes::default());
            let c = fb.pixel(80, 60);
            assert!(c[1] > 0 && c[2] == 0, "near green must win: {c:?}");
        }
    }

    #[test]
    fn geometry_behind_the_camera_is_clipped_not_smeared() {
        let mut fb = Framebuffer::new(160, 120);
        // A huge floor surrounds the eye; near clipping must keep it finite and visible.
        let s = scene(vec![cube(
            0.0,
            -2.0,
            0.0,
            400.0,
            0.5,
            400.0,
            [0.2, 0.8, 0.2],
        )]);
        let stats = fb.render(&s, &Camera::default(), &Meshes::default());
        assert!(stats.fragments > 0);
        assert_eq!(
            fb.pixel(80, 119)[1],
            fb.pixel(20, 119)[1],
            "floor is uniformly shaded at the bottom"
        );
    }

    #[test]
    fn last_one_standing_frame_renders_board_and_players() {
        let game = LastOne::new(&["a", "b", "c", "d"], &mut Rng::new(5));
        let mut fb = Framebuffer::new(320, 200);
        let stats = fb.render(
            &lastone::scene(&game.view("a")),
            &Camera::default(),
            &Meshes::default(),
        );
        assert_eq!(stats.prims, 1 + 100 + 4 * 3);
        assert!(
            stats.fragments > 320 * 200 / 4,
            "board fills a good part of the view: {stats:?}"
        );
    }
}
