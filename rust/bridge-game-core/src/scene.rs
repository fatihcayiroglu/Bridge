//! Render-agnostic scene description (mirror of `games/scene.ts`).
//! A native renderer (GPUI image, wgpu) and the WebGL renderer draw the same list.

use crate::kit::{js_cos, js_sin};

pub type Rgb = [f32; 3];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shape {
    Box,
    Ball,
    Cyl,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Prim {
    pub shape: Shape,
    /// Centre position x, y, z.
    pub p: [f64; 3],
    /// Full size x, y, z.
    pub d: [f64; 3],
    pub c: Rgb,
    /// Rotation about Y in radians.
    pub r: f64,
    /// Tilt about the depth axis (Z) in radians, before the rotation about Y: a block that tips over.
    pub t: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Scene {
    pub prims: Vec<Prim>,
    pub focus: [f64; 3],
    pub zoom: f64,
    pub hud: Vec<String>,
}

pub const PALETTE: [Rgb; 16] = [
    [0.95, 0.35, 0.30],
    [0.25, 0.55, 0.95],
    [0.30, 0.80, 0.40],
    [0.98, 0.78, 0.20],
    [0.70, 0.40, 0.90],
    [0.20, 0.80, 0.85],
    [0.98, 0.55, 0.15],
    [0.90, 0.45, 0.70],
    [0.55, 0.75, 0.25],
    [0.45, 0.45, 0.95],
    [0.85, 0.25, 0.50],
    [0.35, 0.65, 0.55],
    [0.75, 0.60, 0.40],
    [0.60, 0.85, 0.95],
    [0.95, 0.90, 0.55],
    [0.50, 0.50, 0.50],
];

pub fn color_for(index: usize) -> Rgb {
    PALETTE[index % PALETTE.len()]
}

pub fn cube(x: f64, y: f64, z: f64, w: f64, h: f64, d: f64, c: Rgb) -> Prim {
    Prim {
        shape: Shape::Box,
        p: [x, y, z],
        d: [w, h, d],
        c,
        r: 0.0,
        t: 0.0,
    }
}
pub fn sphere(x: f64, y: f64, z: f64, diameter: f64, c: Rgb) -> Prim {
    Prim {
        shape: Shape::Ball,
        p: [x, y, z],
        d: [diameter; 3],
        c,
        r: 0.0,
        t: 0.0,
    }
}
pub fn cylinder(x: f64, y: f64, z: f64, diameter: f64, h: f64, c: Rgb) -> Prim {
    Prim {
        shape: Shape::Cyl,
        p: [x, y, z],
        d: [diameter, h, diameter],
        c,
        r: 0.0,
        t: 0.0,
    }
}

/// Same simple, original avatar as scene.ts: body, head, facing marker.
pub fn avatar(x: f64, y: f64, z: f64, facing: f64, c: Rgb, dim: bool) -> [Prim; 3] {
    let k = if dim { 0.45 } else { 1.0 };
    let col = [c[0] * k, c[1] * k, c[2] * k];
    let mut marker = cube(
        x + js_cos(facing) * 0.35,
        y + 1.4,
        z + js_sin(facing) * 0.35,
        0.18,
        0.12,
        0.18,
        [0.1, 0.1, 0.12],
    );
    marker.r = -facing;
    [
        cylinder(x, y + 0.55, z, 0.8, 1.1, col),
        sphere(x, y + 1.35, z, 0.6, [0.96 * k, 0.86 * k, 0.74 * k]),
        marker,
    ]
}
