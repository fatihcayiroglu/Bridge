//! The GPU renderer must draw what the CPU reference draws.
//!
//! Every game's scene is rendered by `bridge-soft3d` and by `bridge-gpu3d`;
//! the frames must agree except along triangle edges, where the two
//! rasterisers' coverage rules legitimately differ by a pixel. This test needs
//! a wgpu adapter (any backend, software ones included) and fails without one.

use bridge_game_core::games::{CATALOG, Game};
use bridge_game_core::protocol::Intent;
use bridge_game_core::scene::Scene;
use bridge_gpu3d::{GpuRenderer, list_adapters};
use bridge_soft3d::{Camera, Framebuffer, Meshes};

const W: u32 = 400;
const H: u32 = 250;

/// Pixels whose colour differs by more than `tolerance` in any channel.
fn differing(a: &[u8], b: &[u8], tolerance: u8) -> usize {
    a.as_chunks::<4>()
        .0
        .iter()
        .zip(b.as_chunks::<4>().0)
        .filter(|(p, q)| p.iter().zip(*q).any(|(x, y)| x.abs_diff(*y) > tolerance))
        .count()
}

fn scenes() -> Vec<(&'static str, Scene)> {
    CATALOG
        .iter()
        .map(|info| {
            let n = info.max_players.min(8);
            let ids: Vec<String> = (0..n).map(|i| format!("p{i}")).collect();
            let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
            let mut game = Game::new(info.id, &refs, 5).expect("start");
            for t in 0..60 {
                for id in &refs {
                    let stick = Intent::stick(0.6, -0.8, t % 20 == 0, t % 25 == 0).expect("stick");
                    game.apply(id, stick).ok();
                }
                game.tick(0.05);
            }
            (info.id, game.scene("p0"))
        })
        .collect()
}

fn gpu(width: u32, height: u32, meshes: &Meshes) -> GpuRenderer {
    GpuRenderer::new(width, height, meshes)
        .unwrap_or_else(|e| panic!("this test needs a wgpu adapter: {e}"))
}

#[test]
fn gpu_frames_match_the_cpu_reference_for_every_game() {
    eprintln!("wgpu adapters: {:?}", list_adapters());
    let meshes = Meshes::default();
    let mut gpu = gpu(W, H, &meshes);
    eprintln!(
        "rendering on {} (software: {})",
        gpu.adapter(),
        gpu.is_software()
    );
    let mut cpu = Framebuffer::new(W, H);
    let total = (W * H) as usize;
    for turn in [0.0f32, 0.8, 2.4] {
        let camera = Camera {
            yaw: std::f32::consts::FRAC_PI_2 + turn,
            ..Camera::default()
        };
        for (id, scene) in scenes() {
            let cs = cpu.render(&scene, &camera, &meshes);
            let gs = gpu.render(&scene, &camera).expect("gpu frame");
            assert_eq!(cs.prims, gs.prims, "{id}: primitive count");
            let off = differing(&cpu.rgba, &gpu.rgba, 2);
            let share = off as f64 / total as f64;
            eprintln!(
                "{id} yaw+{turn}: {off} of {total} pixels differ ({:.3}%)",
                share * 100.0
            );
            // Edge pixels only: a wrong matrix, depth range or shading term
            // changes far more than this.
            assert!(
                share < 0.02,
                "{id} yaw+{turn}: {:.3}% of pixels differ",
                share * 100.0
            );
        }
    }
}

#[test]
fn empty_scene_is_exactly_the_sky() {
    let meshes = Meshes::default();
    let mut gpu = gpu(64, 32, &meshes);
    let scene = Scene {
        prims: vec![],
        focus: [0.0, 0.0, 0.0],
        zoom: 10.0,
        hud: vec![],
    };
    gpu.render(&scene, &Camera::default()).expect("frame");
    let mut cpu = Framebuffer::new(64, 32);
    cpu.render(&scene, &Camera::default(), &meshes);
    assert_eq!(gpu.rgba, cpu.rgba);
}

#[test]
fn rows_are_unpadded_at_widths_that_need_padding() {
    // 100 px * 4 B = 400 B per row; the GPU copy pads rows to 512 B.
    let meshes = Meshes::default();
    let mut gpu = gpu(100, 60, &meshes);
    let mut cpu = Framebuffer::new(100, 60);
    let (_, scene) = scenes().swap_remove(9);
    let camera = Camera::default();
    cpu.render(&scene, &camera, &meshes);
    gpu.render(&scene, &camera).expect("frame");
    assert_eq!(gpu.rgba.len(), cpu.rgba.len());
    // A row misalignment would shear the whole image, not a few edge pixels.
    assert!(differing(&cpu.rgba, &gpu.rgba, 2) < 100 * 60 / 50);
}
