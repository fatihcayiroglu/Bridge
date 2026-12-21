//! Golden-vector parity with the TypeScript source of truth.
//! Regenerate the vectors with
//! `node --experimental-strip-types client/staging/bridge-core/activities/games/tools/gen-rust-vectors.mjs`.

use bridge_game_core::kart::track_distance;
use bridge_game_core::kit::{
    Box2, Rng, Vec2, collide_circles, js_round, resolve_circle_box, segment_hits_box,
};
use bridge_game_core::lastone::LastOne;
use bridge_game_core::protocol::Intent;
use bridge_game_core::tower::{Block, land_block};
use serde_json::Value;

const EPS: f64 = 1e-9;

fn load(name: &str) -> Value {
    let path = format!("{}/vectors/{name}", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}"));
    serde_json::from_str(&text).expect("vector JSON")
}
fn f(v: &Value) -> f64 {
    v.as_f64().expect("number")
}
fn v2(v: &Value) -> Vec2 {
    Vec2::new(f(&v["x"]), f(&v["z"]))
}
fn bx(v: &Value) -> Box2 {
    Box2 {
        x: f(&v["x"]),
        z: f(&v["z"]),
        w: f(&v["w"]),
        d: f(&v["d"]),
    }
}
fn close(a: f64, b: f64, eps: f64, what: &str) {
    assert!((a - b).abs() <= eps, "{what}: rust {a} vs ts {b}");
}
fn close2(a: Vec2, b: &Value, eps: f64, what: &str) {
    close(a.x, f(&b["x"]), eps, what);
    close(a.z, f(&b["z"]), eps, what);
}

#[test]
fn rng_is_bit_identical() {
    for case in load("rng.json").as_array().expect("array") {
        let seed = u32::try_from(case["seed"].as_u64().expect("seed")).expect("u32 seed");
        let mut r = Rng::new(seed);
        for (i, want) in case["values"]
            .as_array()
            .expect("values")
            .iter()
            .enumerate()
        {
            assert_eq!(
                r.next_f64().to_bits(),
                f(want).to_bits(),
                "seed {seed} value {i}"
            );
        }
    }
}

#[test]
fn collision_primitives_match() {
    let data = load("collision.json");
    for (i, c) in data["circleBox"]
        .as_array()
        .expect("circleBox")
        .iter()
        .enumerate()
    {
        let mut p = v2(&c["pos"]);
        let n = resolve_circle_box(&mut p, f(&c["r"]), bx(&c["box"]));
        close2(p, &c["out"], EPS, &format!("circleBox {i} pos"));
        match (n, c["normal"].is_null()) {
            (None, true) => {}
            (Some(n), false) => close2(n, &c["normal"], EPS, &format!("circleBox {i} normal")),
            other => panic!("circleBox {i}: contact mismatch {other:?}"),
        }
    }
    for (i, c) in data["circles"]
        .as_array()
        .expect("circles")
        .iter()
        .enumerate()
    {
        let (mut pa, mut va, mut pb, mut vb) =
            (v2(&c["pa"]), v2(&c["va"]), v2(&c["pb"]), v2(&c["vb"]));
        let hit = collide_circles(
            &mut pa,
            &mut va,
            &mut pb,
            &mut vb,
            f(&c["ra"]),
            f(&c["rb"]),
            f(&c["e"]),
            f(&c["ma"]),
            f(&c["mb"]),
        );
        assert_eq!(hit, c["hit"].as_bool().expect("hit"), "circles {i} hit");
        for (got, key) in [(pa, "pa"), (va, "va"), (pb, "pb"), (vb, "vb")] {
            close2(got, &c["out"][key], EPS, &format!("circles {i} {key}"));
        }
    }
    for (i, c) in data["segments"]
        .as_array()
        .expect("segments")
        .iter()
        .enumerate()
    {
        assert_eq!(
            segment_hits_box(v2(&c["a"]), v2(&c["b"]), bx(&c["box"])),
            c["hit"].as_bool().expect("hit"),
            "segment {i}"
        );
    }
}

#[test]
fn tower_stability_matches() {
    let mut seen = std::collections::BTreeSet::new();
    for (i, c) in load("tower.json")
        .as_array()
        .expect("array")
        .iter()
        .enumerate()
    {
        let block = |b: &Value| Block {
            x: f(&b["x"]),
            w: f(&b["w"]),
        };
        let stack: Vec<Block> = c["stack"]
            .as_array()
            .expect("stack")
            .iter()
            .map(block)
            .collect();
        let got = land_block(&stack, block(&c["block"])).as_str();
        assert_eq!(
            got,
            c["outcome"].as_str().expect("outcome"),
            "tower case {i}"
        );
        seen.insert(got);
    }
    assert_eq!(seen.len(), 3, "vectors must exercise ok, miss and collapse");
}

#[test]
fn kart_track_distance_matches() {
    for (i, c) in load("kart-track.json")
        .as_array()
        .expect("array")
        .iter()
        .enumerate()
    {
        let (d, seg) = track_distance(v2(&c["p"]));
        close(d, f(&c["d"]), EPS, &format!("track {i} distance"));
        assert_eq!(
            seg,
            usize::try_from(c["seg"].as_u64().expect("seg")).expect("usize"),
            "track {i} segment"
        );
    }
}

/// Full multiplayer simulations (4, 8 and 16 players) with scripted inputs:
/// every recorded frame must agree on tiles, positions and eliminations.
#[test]
fn last_one_standing_simulation_matches() {
    for run in load("lastone.json").as_array().expect("array") {
        let seed = u32::try_from(run["seed"].as_u64().expect("seed")).expect("u32");
        let n = usize::try_from(run["n"].as_u64().expect("n")).expect("usize");
        let ticks = run["ticks"].as_u64().expect("ticks");
        let ids: Vec<String> = (0..n).map(|i| format!("p{i}")).collect();
        let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
        let mut game = LastOne::new(&refs, &mut Rng::new(seed));
        let mut inputs = Rng::new(seed ^ 0x5bd1_e995);
        let frames = run["frames"].as_array().expect("frames");
        let mut next_frame = 0;
        for t in 1..=ticks {
            for id in &ids {
                let x = js_round(inputs.range(-1.0, 1.0) * 1000.0) / 1000.0;
                let z = js_round(inputs.range(-1.0, 1.0) * 1000.0) / 1000.0;
                let jump = inputs.next_f64() < 0.05;
                let action = inputs.next_f64() < 0.05;
                game.apply(id, Intent::stick(x, z, jump, action).expect("valid stick"))
                    .expect("apply");
            }
            game.tick(0.05);
            let frame = &frames[next_frame];
            if frame["t"].as_u64() == Some(t) {
                let label = format!("seed {seed} tick {t}");
                close(game.time, f(&frame["time"]), 1e-12, &label);
                assert_eq!(
                    game.done,
                    frame["done"].as_bool().expect("done"),
                    "{label} done"
                );
                for (k, tile) in frame["tiles"].as_array().expect("tiles").iter().enumerate() {
                    close(game.tiles[k], f(tile), 1e-9, &format!("{label} tile {k}"));
                }
                for (p, want) in game
                    .players
                    .iter()
                    .zip(frame["players"].as_array().expect("players"))
                {
                    assert_eq!(p.id, want["id"].as_str().expect("id"), "{label} order");
                    for (got, key) in [
                        (p.pos.x, "x"),
                        (p.pos.z, "z"),
                        (p.vel.x, "vx"),
                        (p.vel.z, "vz"),
                        (p.y, "y"),
                    ] {
                        close(got, f(&want[key]), 1e-7, &format!("{label} {} {key}", p.id));
                    }
                    assert_eq!(
                        p.out_at,
                        want["out"].as_f64(),
                        "{label} {} eliminated at",
                        p.id
                    );
                }
                next_frame += 1;
                if next_frame == frames.len() {
                    break;
                }
            }
        }
        assert_eq!(next_frame, frames.len(), "seed {seed}: all frames compared");
        let winners = game.winners().expect("finished");
        let want: Vec<&str> = run["result"]["winners"]
            .as_array()
            .expect("winners")
            .iter()
            .map(|w| w.as_str().expect("id"))
            .collect();
        assert_eq!(winners, want, "seed {seed} winners");
    }
}

#[test]
fn intents_reject_out_of_range_and_non_finite() {
    assert!(Intent::stick(1.5, 0.0, false, false).is_err());
    assert!(Intent::stick(f64::NAN, 0.0, false, false).is_err());
    assert!(Intent::shot(0.0, 50.0).is_err());
    assert!(Intent::shot(f64::INFINITY, 0.5).is_err());
    let Ok(Intent::Stick { dir, .. }) = Intent::stick(1.0, 1.0, false, false) else {
        panic!("stick")
    };
    close(
        dir.len(),
        1.0,
        1e-12,
        "diagonal stick clamped to unit length",
    );
}

#[test]
fn scene_contract_draws_board_and_avatars() {
    let game = LastOne::new(&["a", "b"], &mut Rng::new(3));
    let scene = game.scene("a");
    // backdrop + 100 tiles + 3 prims per avatar
    assert_eq!(scene.prims.len(), 1 + 100 + 2 * 3);
    assert_eq!(scene.hud.len(), 2);
    assert!(scene.hud[0].starts_with("2 standing"));
}
