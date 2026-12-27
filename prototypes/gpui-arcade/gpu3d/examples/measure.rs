//! The same scenes drawn by the graphics card and by the processor, and how long each picture takes
//! until its pixels are back in memory, as the client needs them.
//!
//! `cargo run --release -p bridge-gpu3d --example measure`

use std::time::Instant;

use bridge_game_core::{
    avatar::{Appearance, Pose},
    games::{CATALOG, Game},
    kit::Vec2,
    scene::Scene,
    world,
};
use bridge_gpu3d::GpuRenderer;
use bridge_soft3d::{Camera, Framebuffer, Meshes};

const SIZES: [(u32, u32); 3] = [(720, 405), (1152, 648), (1920, 1080)];
const PICTURES: usize = 120;

fn scenes() -> Vec<(&'static str, Scene)> {
    let people: Vec<_> = (0..16)
        .map(|i| {
            let pose = Pose {
                x: f64::from(i % 4) * 2.0 - 3.0,
                z: f64::from(i / 4) * 2.0 - 3.0,
                ..Pose::default()
            };
            (pose, Appearance::random(i), i == 0)
        })
        .collect();
    let mut all = vec![(
        "world, 16 people",
        world::scene(Vec2::new(0.0, 0.0), &people),
    )];
    all.extend(CATALOG.iter().map(|info| {
        let ids: Vec<String> = (0..info.max_players).map(|i| format!("p{i}")).collect();
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        let game = Game::new(info.id, &ids, 5).expect("a round");
        (info.id, game.scene("p0"))
    }));
    all
}

/// Milliseconds: the middle one, and the one that 95 of 100 stay below.
fn times(mut draw: impl FnMut()) -> (f64, f64) {
    draw();
    let mut all: Vec<f64> = (0..PICTURES)
        .map(|_| {
            let start = Instant::now();
            draw();
            start.elapsed().as_secs_f64() * 1000.0
        })
        .collect();
    all.sort_by(f64::total_cmp);
    (all[PICTURES / 2], all[PICTURES * 95 / 100])
}

fn main() {
    let (meshes, camera) = (Meshes::new(12, 14), Camera::default());
    for (width, height) in SIZES {
        let mut gpu = GpuRenderer::new(width, height, &meshes).ok();
        let on = gpu.as_ref().map_or("no adapter".into(), |g| {
            format!("{}, software: {}", g.adapter(), g.is_software())
        });
        println!("{width}x{height} on {on}");
        let mut cpu = Framebuffer::new(width, height);
        for (name, scene) in scenes() {
            let card = gpu.as_mut().map(|gpu| {
                times(|| {
                    gpu.render(&scene, &camera).expect("a picture");
                })
            });
            let (middle, most) = times(|| {
                cpu.render(&scene, &camera, &meshes);
            });
            let (card, card_most) = card.unwrap_or((f64::NAN, f64::NAN));
            println!(
                "  {name}: card {card:.2} ms (95 %: {card_most:.2}), processor {middle:.2} ms (95 %: {most:.2}), {} parts",
                scene.prims.len()
            );
        }
    }
}
