//! Tower Chaos with rigid bodies (feature `rapier`): what a body does, and that it does it to the
//! bit on every processor. The recorded match `vectors/tower-physics.json` is played here (native,
//! on each CI processor) and by the server's engine test (WebAssembly); all must give its frames.
//!
//! `BLESS=1 cargo test -p bridge-game-core --features rapier,wire --test tower_physics` writes the
//! file again; that is a change of the game and belongs in its own commit.
#![cfg(feature = "rapier")]

use bridge_game_core::kit::Rng;
use bridge_game_core::protocol::Intent;
use bridge_game_core::tower::Tower;
use bridge_game_core::tower_physics::TowerPhysics;

fn game(players: &[&str], seed: u32) -> TowerPhysics {
    TowerPhysics::new(Tower::new(players, Rng::new(seed)))
}

/// Ticks until the dropped block has been judged.
fn settle(g: &mut TowerPhysics) -> u32 {
    let mut n = 0;
    while g.view("").falling.is_some() {
        g.tick(0.05);
        n += 1;
        assert!(n < 400, "a drop is judged within 6 s");
    }
    n
}

fn whose_turn(g: &TowerPhysics) -> String {
    g.view("").turn
}

#[test]
fn a_block_dropped_on_the_middle_stays_upright() {
    let mut g = game(&["aaaa", "bbbb"], 3);
    let who = whose_turn(&g);
    g.apply(&who, Intent::Drop).unwrap();
    assert_eq!(g.apply(&who, Intent::Drop), Err("block_in_motion"));
    settle(&mut g);
    let v = g.view(&who);
    assert_eq!(v.stack.len(), 2, "{}", v.event);
    let b = &v.stack[1];
    assert!((b.y.unwrap() - 1.2).abs() < 0.02, "on the base: {:?}", b.y);
    assert!(b.a.unwrap().abs() < 0.01, "upright: {:?}", b.a);
    assert_eq!(
        g.result().scores.iter().find(|(p, _)| *p == who).unwrap().1,
        1.0
    );
}

#[test]
fn a_block_dropped_past_the_edge_tips_off_and_costs_a_life() {
    let mut g = game(&["aaaa", "bbbb"], 3);
    // Wait until the crane hangs far out to the side.
    while g.rules.crane_x() < 3.4 {
        g.tick(0.05);
    }
    let who = whose_turn(&g);
    g.apply(&who, Intent::Drop).unwrap();
    settle(&mut g);
    let v = g.view(&who);
    assert_eq!(v.stack.len(), 1, "{}", v.event);
    assert!(v.event.contains("missed"), "{}", v.event);
    let i = v.order.iter().position(|p| *p == who).unwrap();
    assert_eq!(v.lives[i], 2);
}

#[test]
fn a_tower_leaning_too_far_falls_and_starts_again() {
    let mut g = game(&["aaaa", "bbbb"], 11);
    let mut toppled = false;
    for _ in 0..12 {
        // Each block a little further out than the one before.
        let lean = 0.6 + g.rules.stack.len() as f64 * 0.5;
        let mut waited = 0;
        while (g.rules.crane_x() - lean).abs() > 0.12 && waited < 400 {
            g.tick(0.05);
            waited += 1;
        }
        let who = whose_turn(&g);
        if g.apply(&who, Intent::Drop).is_err() {
            break;
        }
        settle(&mut g);
        if g.view("").event.contains("toppled") {
            toppled = true;
            assert_eq!(g.view("").stack.len(), 1, "back to the base");
            break;
        }
    }
    assert!(toppled, "an ever more leaning tower falls");
}

#[test]
fn leaving_takes_the_falling_block_away() {
    let mut g = game(&["aaaa", "bbbb", "cccc"], 5);
    let who = whose_turn(&g);
    g.apply(&who, Intent::Drop).unwrap();
    g.tick(0.05);
    g.remove(&who);
    assert!(g.view("").falling.is_none());
    assert_ne!(whose_turn(&g), who);
    for _ in 0..200 {
        g.tick(0.05);
    }
    assert!(!g.result().finished, "two still play");
}

#[test]
fn a_copy_goes_on_from_where_the_original_was() {
    let mut g = game(&["aaaa", "bbbb"], 9);
    let who = whose_turn(&g);
    g.apply(&who, Intent::Drop).unwrap();
    for _ in 0..10 {
        g.tick(0.05);
    }
    let mut copy = g.clone();
    settle(&mut g);
    settle(&mut copy);
    let (a, b) = (g.view(""), copy.view(""));
    assert_eq!(a.stack.len(), b.stack.len());
    assert!((a.stack[1].x - b.stack[1].x).abs() < 0.01);
}

// ── The recorded match ────────────────────────────────────────────────────────────────────────

#[cfg(feature = "wire")]
mod recorded {
    use super::*;
    use serde_json::{Value, json};

    /// Ticks to wait before each drop; the turn's player drops. Varied so blocks land off-centre.
    pub const WAITS: [u32; 14] = [0, 9, 23, 4, 31, 15, 2, 40, 7, 19, 27, 11, 35, 6];
    pub const SEED: u32 = 20_261_227;
    pub const PLAYERS: [&str; 3] = ["aaaa", "bbbb", "cccc"];

    fn frame(g: &TowerPhysics, tick: u32) -> Value {
        let v = g.view("");
        json!({
            "tick": tick,
            "event": v.event,
            "lives": v.lives,
            "stack": v.stack.iter().map(|b| json!([b.x, b.y, b.a, b.w])).collect::<Vec<_>>(),
            "falling": v.falling.map(|f| json!([f.x, f.y, f.a, f.w])),
        })
    }

    pub fn play() -> Vec<Value> {
        let mut g = game(&PLAYERS, SEED);
        let mut frames = Vec::new();
        let mut tick = 0u32;
        for wait in WAITS {
            if g.result().finished {
                break;
            }
            for _ in 0..wait {
                g.tick(0.05);
                tick += 1;
            }
            let who = whose_turn(&g);
            if g.apply(&who, Intent::Drop).is_err() {
                // The crane let go by itself while waiting.
            }
            let mut n = 0;
            while g.view("").falling.is_some() && n < 400 {
                g.tick(0.05);
                tick += 1;
                n += 1;
                if n % 5 == 0 {
                    frames.push(frame(&g, tick));
                }
            }
            frames.push(frame(&g, tick));
        }
        frames
    }
}

#[cfg(feature = "wire")]
#[test]
fn the_recorded_match_to_the_bit() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("vectors/tower-physics.json");
    let frames = recorded::play();
    let file = serde_json::json!({
        "seed": recorded::SEED,
        "players": recorded::PLAYERS,
        "waits": recorded::WAITS,
        "frames": frames,
    });
    if std::env::var_os("BLESS").is_some() {
        std::fs::write(&path, serde_json::to_string_pretty(&file).unwrap() + "\n").unwrap();
    }
    let kept: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(
        kept["frames"].as_array().unwrap().len(),
        frames.len(),
        "frame count"
    );
    for (i, (a, b)) in kept["frames"]
        .as_array()
        .unwrap()
        .iter()
        .zip(&frames)
        .enumerate()
    {
        assert_eq!(a, b, "frame {i}");
    }
    // A match that shows something: blocks placed, and at least one miss or collapse.
    let events: Vec<&str> = frames.iter().filter_map(|f| f["event"].as_str()).collect();
    assert!(events.iter().any(|e| e.contains("placed")));
    assert!(
        events
            .iter()
            .any(|e| e.contains("missed") || e.contains("toppled"))
    );
}
