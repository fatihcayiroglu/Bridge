//! Golden-vector parity with the TypeScript source of truth.
//! Regenerate the vectors with
//! `node --experimental-strip-types client/staging/bridge-core/activities/games/tools/gen-rust-vectors.mjs`.

use bridge_game_core::dodgeball::{self, Dodgeball};
use bridge_game_core::escape::{self, Escape};
use bridge_game_core::football::{self, Football};
use bridge_game_core::golf::{self, Golf};
use bridge_game_core::hideseek::{self, HideSeek};
use bridge_game_core::kart::{self, Race, track_distance};
use bridge_game_core::kit::{
    Bounds, Box2, Rng, Vec2, collide_circles, contain_circle, js_hypot, js_round, js_to_fixed,
    resolve_circle_box, segment_hits_box,
};
use bridge_game_core::lastone::{self, LastOne};
use bridge_game_core::parkour::{self, COURSE, Parkour};
use bridge_game_core::pool::{self, Pool};
use bridge_game_core::protocol::{Intent, IntentError, Target};
use bridge_game_core::scene::Shape;
use bridge_game_core::tower::{self, Block, Placed, Tower, land_block};
use bridge_game_core::world::{self, District};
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
        replay_last_one(run, None);
    }
}

/// A floor as `parseLastOneFloor` reads the vector's own.
fn built_floor(raw: &Value) -> lastone::Floor {
    let rows = raw["rows"]
        .as_array()
        .expect("rows")
        .iter()
        .map(|r| r.as_str().expect("row").to_owned())
        .collect();
    lastone::check_floor(raw["name"].as_str().expect("name"), rows).expect("a floor to run on")
}

/// D10-20-02: rounds on floors a community built replay to the bit, every runner starts where
/// TypeScript stands them, and the view names the floor.
#[test]
fn last_one_standing_on_a_built_floor_matches() {
    for run in load("lastone-built.json").as_array().expect("array") {
        let seed = u32::try_from(run["seed"].as_u64().expect("seed")).expect("u32");
        let n = usize::try_from(run["n"].as_u64().expect("n")).expect("usize");
        let names: Vec<String> = (0..n).map(|i| format!("p{i}")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let game = LastOne::on_floor(&refs, &mut Rng::new(seed), built_floor(&run["course"]));
        for (p, want) in game
            .players
            .iter()
            .zip(run["start"].as_array().expect("start"))
        {
            assert_eq!(p.id, want[0].as_str().expect("id"), "seed {seed} start");
            close(p.pos.x, f(&want[1]), 0.0, "start x");
            close(p.pos.z, f(&want[2]), 0.0, "start z");
            close(p.facing, f(&want[3]), 0.0, "start facing");
        }
        let view = game.view("p0");
        let rows: String = run["course"]["rows"]
            .as_array()
            .expect("rows")
            .iter()
            .map(|r| r.as_str().expect("row"))
            .collect();
        assert_eq!(view.tiles.len(), rows.len());
        for (got, c) in view.tiles.iter().zip(rows.chars()) {
            close(
                *got,
                if c == '#' { 0.0 } else { -1.0 },
                0.0,
                "a gap from the start",
            );
        }
        assert_eq!(
            view.course.as_ref().map(|c| c.name.as_str()),
            run["view"]["course"]["name"].as_str()
        );
        assert_eq!(
            lastone::scene(&view).prims.len(),
            usize::try_from(run["scene"].as_u64().expect("prims")).expect("usize"),
            "seed {seed}: a gap from the start is drawn as no tile"
        );
        replay_last_one(run, Some(built_floor(&run["course"])));
    }
    assert!(
        LastOne::new(&["a", "b"], &mut Rng::new(1))
            .view("a")
            .course
            .is_none(),
        "the square floor goes with no name"
    );
}

fn replay_last_one(run: &Value, floor: Option<lastone::Floor>) {
    {
        let seed = u32::try_from(run["seed"].as_u64().expect("seed")).expect("u32");
        let n = usize::try_from(run["n"].as_u64().expect("n")).expect("usize");
        let ticks = run["ticks"].as_u64().expect("ticks");
        let ids: Vec<String> = (0..n).map(|i| format!("p{i}")).collect();
        let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
        let mut game = match floor {
            None => LastOne::new(&refs, &mut Rng::new(seed)),
            Some(floor) => LastOne::on_floor(&refs, &mut Rng::new(seed), floor),
        };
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
                assert_eq!(
                    game.event,
                    frame["event"].as_str().expect("event"),
                    "{label} event"
                );
                assert_eq!(
                    lastone::scene(&game.view("p0")).hud,
                    strings(&frame["hud"]),
                    "{label} hud"
                );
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
        let result = game.result();
        assert!(result.finished, "seed {seed} finished");
        assert_eq!(
            result.reason,
            run["result"]["reason"].as_str(),
            "seed {seed} reason"
        );
        for (id, score) in &result.scores {
            close(
                *score,
                f(&run["result"]["scores"][id.as_str()]),
                0.0,
                &format!("seed {seed} score {id}"),
            );
        }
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
fn the_last_ones_share_it_when_they_fall_in_the_same_step() {
    let mut game = LastOne::new(&["a", "b", "c"], &mut Rng::new(13));
    game.players[2].pos.x = 999.0;
    while !game.done {
        game.tick(0.05);
    }
    let mut stood: Vec<_> = game.players[..2].iter().map(|p| p.id.as_str()).collect();
    let mut won = game.winners().expect("the round is over");
    stood.sort_unstable();
    won.sort_unstable();
    assert_eq!(won, stood);
}

#[test]
fn scene_contract_draws_board_and_avatars() {
    let game = LastOne::new(&["a", "b"], &mut Rng::new(3));
    let scene = lastone::scene(&game.view("a"));
    // backdrop + 100 tiles + 3 prims per avatar
    assert_eq!(scene.prims.len(), 1 + 100 + 2 * 3);
    // Same three lines as lastOneScene: count and clock, controls, latest event.
    assert_eq!(scene.hud.len(), 3);
    assert_eq!(scene.hud[0], "2 standing · 180 s");
    assert_eq!(scene.hud[2], "keep moving!");
}

/// String array; a free function so tests that bind a local `ids` can still use it.
fn strings(v: &Value) -> Vec<&str> {
    ids(v)
}

fn ids(v: &Value) -> Vec<&str> {
    v.as_array()
        .expect("array")
        .iter()
        .map(|x| x.as_str().expect("id"))
        .collect()
}

#[test]
fn hide_and_seek_full_matches_typescript() {
    for run in load("hideseek.json").as_array().expect("array") {
        replay_hide_seek(run, None);
    }
}

/// A maze as `parseHideSeekMaze` reads the vector's own pieces.
fn built_maze(raw: &Value) -> hideseek::Maze {
    let pieces = raw["pieces"].as_array().expect("pieces");
    let at = |kind: &str| {
        let p = pieces.iter().find(|p| p["kind"] == kind).expect("a place");
        Vec2::new(f(&p["x"]), f(&p["z"]))
    };
    let walls = pieces
        .iter()
        .filter(|p| p["kind"] == "wall")
        .map(|w| bridge_game_core::kit::Box2 {
            x: f(&w["x"]),
            z: f(&w["z"]),
            w: f(&w["w"]),
            d: f(&w["d"]),
        })
        .collect();
    hideseek::check_maze(
        raw["name"].as_str().expect("name"),
        walls,
        at("seeker"),
        at("hiders"),
    )
    .expect("a maze to play in")
}

/// D10-20-02: rounds in mazes a community built replay to the bit, every player starts where
/// TypeScript stands them, and the view carries the maze.
#[test]
fn hide_and_seek_in_a_built_maze_matches() {
    for run in load("hideseek-built.json").as_array().expect("array") {
        let seed = u32::try_from(run["seed"].as_u64().expect("seed")).expect("u32");
        let n = usize::try_from(run["n"].as_u64().expect("n")).expect("usize");
        let names: Vec<String> = (0..n).map(|i| format!("p{i}")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let game = HideSeek::in_maze(&refs, &mut Rng::new(seed), built_maze(&run["course"]));
        for (p, want) in game
            .players
            .iter()
            .zip(run["start"].as_array().expect("start"))
        {
            assert_eq!(p.id, want[0].as_str().expect("id"), "seed {seed} start");
            close(p.pos.x, f(&want[1]), 0.0, "start x");
            close(p.pos.z, f(&want[2]), 0.0, "start z");
        }
        let course = game
            .view("p0")
            .course
            .expect("a built maze goes with the view");
        let want = &run["view"]["course"];
        assert_eq!(course.name, want["name"].as_str().expect("name"));
        let walls = want["walls"].as_array().expect("walls");
        assert_eq!(course.walls.len(), walls.len());
        for (got, want) in course.walls.iter().zip(walls) {
            close(got.x, f(&want["x"]), 0.0, "wall x");
            close(got.w, f(&want["w"]), 0.0, "wall w");
        }
        replay_hide_seek(run, Some(built_maze(&run["course"])));
    }
    assert!(
        HideSeek::new(&["a", "b", "c"], &mut Rng::new(1))
            .view("a")
            .course
            .is_none(),
        "the usual garden goes with no maze"
    );
}

fn replay_hide_seek(run: &Value, maze: Option<hideseek::Maze>) {
    let q = |v: f64| js_round(v * 1000.0) / 1000.0;
    {
        let seed = u32::try_from(run["seed"].as_u64().expect("seed")).expect("u32");
        let n = usize::try_from(run["n"].as_u64().expect("n")).expect("usize");
        let ticks = run["ticks"].as_u64().expect("ticks");
        let chase = run["chase"].as_bool().expect("chase");
        let names: Vec<String> = (0..n).map(|i| format!("p{i}")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let mut game = match maze {
            None => HideSeek::new(&refs, &mut Rng::new(seed)),
            Some(maze) => HideSeek::in_maze(&refs, &mut Rng::new(seed), maze),
        };
        let mut inputs = Rng::new(seed ^ 0x2545_f491);
        let frames = run["frames"].as_array().expect("frames");
        let mut next_frame = 0;
        for t in 1..=ticks {
            for id in &refs {
                let me = game.players.iter().find(|p| p.id == *id).expect("player");
                let (mut x, mut z) = (q(inputs.range(-1.0, 1.0)), q(inputs.range(-1.0, 1.0)));
                let action = inputs.next_f64() < 0.5;
                if me.seeker && chase {
                    let mut best: Option<(f64, f64)> = None;
                    let mut bd = f64::INFINITY;
                    for h in game.players.iter().filter(|h| !h.seeker) {
                        let (dx, dz) = (h.pos.x - me.pos.x, h.pos.z - me.pos.z);
                        let d2 = dx * dx + dz * dz;
                        if d2 < bd {
                            bd = d2;
                            best = Some((dx, dz));
                        }
                    }
                    if let Some((dx, dz)) = best {
                        let m = dx.abs().max(dz.abs()).max(1e-9);
                        (x, z) = (q(dx / m), q(dz / m));
                    }
                }
                game.apply(id, Intent::stick(x, z, false, action).expect("valid stick"))
                    .expect("apply");
            }
            game.tick(0.05);
            let frame = &frames[next_frame];
            if frame["t"].as_u64() != Some(t) {
                continue;
            }
            let label = format!("seed {seed} tick {t}");
            close(game.time, f(&frame["time"]), 1e-12, &label);
            assert_eq!(
                game.done,
                frame["done"].as_bool().expect("done"),
                "{label} done"
            );
            assert_eq!(
                game.event,
                frame["event"].as_str().expect("event"),
                "{label} event"
            );
            let want_players = frame["players"].as_array().expect("players");
            assert_eq!(game.players.len(), want_players.len(), "{label} players");
            for (p, want) in game.players.iter().zip(want_players) {
                assert_eq!(p.id, want["id"].as_str().expect("id"), "{label} order");
                assert_eq!(
                    p.seeker,
                    want["seeker"].as_bool().expect("seeker"),
                    "{label} {} seeker",
                    p.id
                );
                for (got, key) in [
                    (p.pos.x, "x"),
                    (p.pos.z, "z"),
                    (p.vel.x, "vx"),
                    (p.vel.z, "vz"),
                    (p.facing, "f"),
                ] {
                    close(got, f(&want[key]), 1e-7, &format!("{label} {} {key}", p.id));
                }
                assert_eq!(
                    p.tagged_at,
                    want["taggedAt"].as_f64(),
                    "{label} {} tagged at",
                    p.id
                );
                assert_eq!(
                    u64::from(p.tags),
                    want["tags"].as_u64().expect("tags"),
                    "{label} {} tags",
                    p.id
                );
            }
            if let Some(visible) = frame.get("visible") {
                for viewer in &refs {
                    let got: Vec<String> = game
                        .view(viewer)
                        .players
                        .into_iter()
                        .map(|p| p.id)
                        .collect();
                    assert_eq!(got, ids(&visible[*viewer]), "{label} what {viewer} sees");
                }
            }
            next_frame += 1;
            if next_frame == frames.len() {
                break;
            }
        }
        assert_eq!(next_frame, frames.len(), "seed {seed}: all frames compared");

        let result = game.result();
        let want = &run["result"];
        assert!(result.finished, "seed {seed} finished");
        assert_eq!(result.winners, ids(&want["winners"]), "seed {seed} winners");
        assert_eq!(result.reason, want["reason"].as_str(), "seed {seed} reason");
        let want_scores = want["scores"].as_object().expect("scores");
        assert_eq!(result.scores.len(), want_scores.len(), "seed {seed} scores");
        for (id, score) in &result.scores {
            close(
                *score,
                f(&want_scores[id.as_str()]),
                0.0,
                &format!("seed {seed} score {id}"),
            );
        }

        let view = game.view("p0");
        assert_eq!(
            view.hiders_left,
            usize::try_from(run["view"]["hidersLeft"].as_u64().expect("left")).expect("usize")
        );
        let scene = hideseek::scene(&view);
        let want_scene = &run["scene"];
        assert_eq!(
            scene.prims.len(),
            usize::try_from(want_scene["prims"].as_u64().expect("prims")).expect("usize"),
            "seed {seed} prims"
        );
        close(scene.zoom, f(&want_scene["zoom"]), 0.0, "zoom");
        for (k, key) in ["x", "y", "z"].into_iter().enumerate() {
            close(
                scene.focus[k],
                f(&want_scene["focus"][key]),
                1e-9,
                &format!("seed {seed} focus {key}"),
            );
        }
        assert_eq!(scene.hud, ids(&want_scene["hud"]), "seed {seed} hud");
    }
}

#[test]
fn hide_and_seek_never_sends_hidden_players() {
    let mut game = HideSeek::new(&["a", "b", "c"], &mut Rng::new(9));
    let seeker = game.first_seeker.clone();
    let hider = game
        .players
        .iter()
        .find(|p| !p.seeker)
        .expect("hider")
        .id
        .clone();
    // Put the hider behind the centre hedge (16..24, z 19..20) from the seeker.
    for p in &mut game.players {
        p.pos = if p.id == seeker {
            Vec2::new(20.0, 16.0)
        } else {
            Vec2::new(20.0, 23.0)
        };
    }
    let seen: Vec<String> = game
        .view(&seeker)
        .players
        .into_iter()
        .map(|p| p.id)
        .collect();
    assert!(!seen.contains(&hider), "hedge blocks the view: {seen:?}");
    assert!(
        game.view("spectator").players.is_empty(),
        "a spectator sees nobody"
    );
    let teammates: Vec<String> = game
        .view(&hider)
        .players
        .into_iter()
        .map(|p| p.id)
        .collect();
    assert_eq!(
        teammates.len(),
        2,
        "hiders always see each other: {teammates:?}"
    );
    // In the open and within range the seeker sees the hider.
    for p in &mut game.players {
        if p.id == hider {
            p.pos = Vec2::new(20.0, 12.0);
        }
    }
    assert!(game.view(&seeker).players.iter().any(|p| p.id == hider));
}

#[test]
fn js_round_matches_math_round_including_signed_zero() {
    // (input, Math.round(input)) from Node; -0.0 means JavaScript returned -0.
    let cases: [(f64, f64); 15] = [
        (-0.4, -0.0),
        (-0.5, -0.0),
        (-0.6, -1.0),
        (-0.0, -0.0),
        (0.0, 0.0),
        (0.5, 1.0),
        (1.5, 2.0),
        (2.5, 3.0),
        (-1.5, -1.0),
        (-2.5, -2.0),
        (0.499_999_999_999_999_94, 0.0),
        (-0.499_999_999_999_999_94, -0.0),
        (4_503_599_627_370_497.0, 4_503_599_627_370_497.0),
        (-4_503_599_627_370_497.0, -4_503_599_627_370_497.0),
        (1e300, 1e300),
    ];
    for (v, want) in cases {
        let got = js_round(v);
        assert!(
            got.to_bits() == want.to_bits(),
            "Math.round({v:e}): rust {got:e} (negative: {}) vs js {want:e} (negative: {})",
            got.is_sign_negative(),
            want.is_sign_negative()
        );
    }
    assert!(js_round(f64::NAN).is_nan());
}

#[test]
fn js_to_fixed_matches_to_fixed_including_ties() {
    // (value, digits, (value).toFixed(digits)) from Node.
    let cases: [(f64, u32, &str); 15] = [
        (0.25, 1, "0.3"),
        (0.75, 1, "0.8"),
        (1.25, 1, "1.3"),
        (-0.25, 1, "-0.3"),
        (0.35, 1, "0.3"),
        (1.05, 1, "1.1"),
        (2.0, 1, "2.0"),
        (0.0, 1, "0.0"),
        (-0.0, 1, "0.0"),
        (-0.04, 1, "-0.0"),
        (0.125, 2, "0.13"),
        (2.5, 0, "3"),
        (3.5, 0, "4"),
        (1.95, 1, "1.9"),
        (0.05, 1, "0.1"),
    ];
    for (v, digits, want) in cases {
        assert_eq!(js_to_fixed(v, digits), want, "({v}).toFixed({digits})");
    }
}

#[test]
fn contain_circle_reflects_only_the_outward_component() {
    let b = Bounds {
        min_x: -1.0,
        min_z: -1.0,
        max_x: 1.0,
        max_z: 1.0,
    };
    let (mut p, mut v) = (Vec2::new(0.95, 0.0), Vec2::new(2.0, -1.0));
    assert!(contain_circle(&mut p, &mut v, 0.1, b, 0.5));
    assert_eq!((p.x, v.x, v.z), (0.9, -1.0, -1.0));
    let (mut p, mut v) = (Vec2::new(0.0, 0.0), Vec2::new(2.0, 2.0));
    assert!(
        !contain_circle(&mut p, &mut v, 0.1, b, 0.5),
        "inside: untouched"
    );
    assert_eq!(v, Vec2::new(2.0, 2.0));
}

#[test]
fn football_full_matches_typescript() {
    for run in load("football.json").as_array().expect("array") {
        replay_football(run, None);
    }
}

/// A pitch as `parseFootballPitch` reads the vector's own.
fn built_pitch(raw: &Value) -> football::BuiltPitch {
    let m: Vec<f64> = raw["pitch"]
        .as_array()
        .expect("pitch")
        .iter()
        .map(f)
        .collect();
    football::check_pitch(raw["name"].as_str().expect("name"), [m[0], m[1], m[2]])
        .expect("a pitch to play on")
}

/// D10-20-02: matches on pitches a community built replay to the bit, and the view carries the pitch.
#[test]
fn football_on_a_built_pitch_matches() {
    for run in load("football-built.json").as_array().expect("array") {
        let pitch = built_pitch(&run["course"]);
        let game = Football::on_pitch(&["p0", "p1"], &mut Rng::new(1), pitch.clone());
        let course = game
            .view("p0")
            .course
            .expect("a built pitch goes with the view");
        assert_eq!(
            course.name,
            run["view"]["course"]["name"].as_str().expect("name")
        );
        let want: Vec<f64> = run["view"]["course"]["pitch"]
            .as_array()
            .expect("pitch")
            .iter()
            .map(f)
            .collect();
        assert_eq!(course.pitch, want);
        replay_football(run, Some(pitch));
    }
    assert!(
        Football::new(&["a", "b"], &mut Rng::new(1))
            .view("a")
            .course
            .is_none(),
        "the usual pitch goes with no course"
    );
}

fn replay_football(run: &Value, pitch: Option<football::BuiltPitch>) {
    let q = |v: f64| js_round(v * 1000.0) / 1000.0;
    let toward = |dx: f64, dz: f64| {
        let m = dx.abs().max(dz.abs()).max(1e-9);
        (q(dx / m), q(dz / m))
    };
    let reach2 = football::KICK_REACH * football::KICK_REACH;
    {
        let seed = u32::try_from(run["seed"].as_u64().expect("seed")).expect("u32");
        let n = usize::try_from(run["n"].as_u64().expect("n")).expect("usize");
        let ticks = run["ticks"].as_u64().expect("ticks");
        let names: Vec<String> = (0..n).map(|i| format!("p{i}")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let mut game = match pitch {
            None => Football::new(&refs, &mut Rng::new(seed)),
            Some(pitch) => Football::on_pitch(&refs, &mut Rng::new(seed), pitch),
        };
        let mut inputs = Rng::new(seed ^ 0x68e3_1da4);
        let frames = run["frames"].as_array().expect("frames");
        let mut next_frame = 0;
        for t in 1..=ticks {
            for id in &refs {
                let me = game.players.iter().find(|p| p.id == *id).expect("player");
                let attack = if me.team == 0 { 1.0 } else { -1.0 };
                let (rx, rz) = (q(inputs.range(-1.0, 1.0)), q(inputs.range(-1.0, 1.0)));
                let wander = inputs.next_f64() < 0.2;
                let (bx, bz) = (game.ball.pos.x - me.pos.x, game.ball.pos.z - me.pos.z);
                let ((x, z), action) = if wander {
                    ((rx, rz), false)
                } else if bx * bx + bz * bz <= reach2 {
                    (
                        toward(attack * (game.pitch.hw + 1.0) - me.pos.x, -me.pos.z),
                        true,
                    )
                } else {
                    (toward(bx - attack * 0.8, bz), false)
                };
                game.apply(id, Intent::stick(x, z, false, action).expect("valid stick"))
                    .expect("apply");
            }
            game.tick(0.05);
            let frame = &frames[next_frame];
            if frame["t"].as_u64() != Some(t) {
                continue;
            }
            let label = format!("seed {seed} tick {t}");
            close(
                game.clock,
                f(&frame["clock"]),
                1e-9,
                &format!("{label} clock"),
            );
            close(
                game.pause,
                f(&frame["pause"]),
                1e-9,
                &format!("{label} pause"),
            );
            assert_eq!(
                game.done,
                frame["done"].as_bool().expect("done"),
                "{label} done"
            );
            assert_eq!(
                game.event,
                frame["event"].as_str().expect("event"),
                "{label} event"
            );
            let score: Vec<u64> = frame["score"]
                .as_array()
                .expect("score")
                .iter()
                .map(|s| s.as_u64().expect("goals"))
                .collect();
            assert_eq!(game.score.map(u64::from).to_vec(), score, "{label} score");
            assert_eq!(
                game.last_touch.as_deref(),
                frame["lastTouch"].as_str(),
                "{label} last touch"
            );
            let ball = &frame["ball"];
            for (got, key) in [
                (game.ball.pos.x, "x"),
                (game.ball.pos.z, "z"),
                (game.ball.vel.x, "vx"),
                (game.ball.vel.z, "vz"),
            ] {
                close(got, f(&ball[key]), 1e-7, &format!("{label} ball {key}"));
            }
            for (p, want) in game
                .players
                .iter()
                .zip(frame["players"].as_array().expect("players"))
            {
                assert_eq!(p.id, want["id"].as_str().expect("id"), "{label} order");
                assert_eq!(
                    p.team as u64,
                    want["team"].as_u64().expect("team"),
                    "{label} {} team",
                    p.id
                );
                assert_eq!(
                    u64::from(p.goals),
                    want["goals"].as_u64().expect("goals"),
                    "{label} {} goals",
                    p.id
                );
                for (got, key) in [
                    (p.pos.x, "x"),
                    (p.pos.z, "z"),
                    (p.vel.x, "vx"),
                    (p.vel.z, "vz"),
                    (p.facing, "f"),
                    (p.cooldown, "cooldown"),
                ] {
                    close(got, f(&want[key]), 1e-7, &format!("{label} {} {key}", p.id));
                }
            }
            let hud = football::scene(&game.view("p0")).hud;
            assert_eq!(hud, ids(&frame["hud"]), "{label} hud");
            next_frame += 1;
            if next_frame == frames.len() {
                break;
            }
        }
        assert_eq!(next_frame, frames.len(), "seed {seed}: all frames compared");

        let result = game.result();
        let want = &run["result"];
        assert!(result.finished, "seed {seed} finished");
        assert_eq!(result.winners, ids(&want["winners"]), "seed {seed} winners");
        assert_eq!(result.reason, want["reason"].as_str(), "seed {seed} reason");
        let want_scores = want["scores"].as_object().expect("scores");
        assert_eq!(result.scores.len(), want_scores.len(), "seed {seed} scores");
        for (id, score) in &result.scores {
            close(
                *score,
                f(&want_scores[id.as_str()]),
                0.0,
                &format!("seed {seed} score {id}"),
            );
        }
        let scene = football::scene(&game.view("p0"));
        let want_scene = &run["scene"];
        assert_eq!(
            scene.prims.len(),
            usize::try_from(want_scene["prims"].as_u64().expect("prims")).expect("usize"),
            "seed {seed} prims"
        );
        close(scene.zoom, f(&want_scene["zoom"]), 0.0, "zoom");
        for (k, key) in ["x", "y", "z"].into_iter().enumerate() {
            close(
                scene.focus[k],
                f(&want_scene["focus"][key]),
                1e-9,
                &format!("seed {seed} focus {key}"),
            );
        }
        assert_eq!(scene.hud, ids(&want_scene["hud"]), "seed {seed} hud");
    }
}

#[test]
fn football_ends_when_a_whole_team_leaves_and_the_other_wins() {
    let mut game = Football::new(&["a", "b", "c"], &mut Rng::new(4));
    let orange: Vec<String> = game
        .players
        .iter()
        .filter(|p| p.team == 1)
        .map(|p| p.id.clone())
        .collect();
    let blue: Vec<String> = game
        .players
        .iter()
        .filter(|p| p.team == 0)
        .map(|p| p.id.clone())
        .collect();
    assert_eq!(
        (blue.len(), orange.len()),
        (2, 1),
        "balanced by shuffle order"
    );
    game.score = [0, 3];
    game.remove(&orange[0]);
    let result = game.result();
    assert!(result.finished);
    assert_eq!(
        result.winners, blue,
        "the team still there wins, whatever the score"
    );
    assert_eq!(result.reason, Some("goals"));
    assert_eq!(
        game.apply(
            &orange[0],
            Intent::stick(0.0, 0.0, false, false).expect("stick")
        ),
        Err("not_in_round")
    );
    assert_eq!(game.apply(&blue[0], Intent::Drop), Err("invalid_input"));
}

#[test]
fn hypot_is_bit_identical_to_v8() {
    let bits = |v: &Value| f64::from_bits(v.as_str().expect("bits").parse().expect("u64"));
    for (k, case) in load("hypot.json")
        .as_array()
        .expect("array")
        .iter()
        .enumerate()
    {
        let (a, b, want) = (bits(&case[0]), bits(&case[1]), bits(&case[2]));
        let got = js_hypot(a, b);
        assert!(
            got.to_bits() == want.to_bits(),
            "case {k}: Math.hypot({a:e}, {b:e}) = {want:e}, rust {got:e}"
        );
    }
}

#[test]
fn dodgeball_full_matches_typescript() {
    for run in load("dodgeball.json").as_array().expect("array") {
        replay_dodgeball(run, None);
    }
}

/// A court as `parseDodgeCourt` reads the vector's own.
fn built_court(raw: &Value) -> dodgeball::BuiltCourt {
    let m: Vec<f64> = raw["court"]
        .as_array()
        .expect("court")
        .iter()
        .map(f)
        .collect();
    dodgeball::check_court(raw["name"].as_str().expect("name"), [m[0], m[1], m[2]])
        .expect("a court to play on")
}

/// D10-20-02: games on courts a community built replay to the bit, and the view carries the court.
#[test]
fn dodgeball_on_a_built_court_matches() {
    for run in load("dodgeball-built.json").as_array().expect("array") {
        let court = built_court(&run["course"]);
        let game = Dodgeball::on_court(&["p0", "p1"], &mut Rng::new(1), court.clone());
        let view = game
            .view("p0")
            .court
            .expect("a built court goes with the view");
        assert_eq!(
            view.name,
            run["view"]["court"]["name"].as_str().expect("name")
        );
        let want: Vec<f64> = run["view"]["court"]["court"]
            .as_array()
            .expect("court")
            .iter()
            .map(f)
            .collect();
        assert_eq!(view.court, want);
        replay_dodgeball(run, Some(court));
    }
    assert!(
        Dodgeball::new(&["a", "b"], &mut Rng::new(1))
            .view("a")
            .court
            .is_none(),
        "the usual court goes with no court"
    );
}

fn replay_dodgeball(run: &Value, court: Option<dodgeball::BuiltCourt>) {
    let q = |v: f64| js_round(v * 1000.0) / 1000.0;
    let toward = |dx: f64, dz: f64| {
        let m = dx.abs().max(dz.abs()).max(1e-9);
        (q(dx / m), q(dz / m))
    };
    let nearest = |from: Vec2, items: &[Vec2]| {
        let mut best = None;
        let mut bd = f64::INFINITY;
        for it in items {
            let (dx, dz) = (it.x - from.x, it.z - from.z);
            let d2 = dx * dx + dz * dz;
            if d2 < bd {
                bd = d2;
                best = Some((dx, dz));
            }
        }
        best
    };
    let opt_str = |v: &Value| v.as_str().map(str::to_owned);
    let opt_usize = |v: &Value| v.as_u64().map(|n| usize::try_from(n).expect("usize"));
    {
        let seed = u32::try_from(run["seed"].as_u64().expect("seed")).expect("u32");
        let n = usize::try_from(run["n"].as_u64().expect("n")).expect("usize");
        let ticks = run["ticks"].as_u64().expect("ticks");
        let passive = run["passive"].as_bool().expect("passive");
        let names: Vec<String> = (0..n).map(|i| format!("p{i}")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let mut game = match court {
            None => Dodgeball::new(&refs, &mut Rng::new(seed)),
            Some(court) => Dodgeball::on_court(&refs, &mut Rng::new(seed), court),
        };
        let mut inputs = Rng::new(seed ^ 0x1b87_3593);
        let frames = run["frames"].as_array().expect("frames");
        let mut next_frame = 0;
        for t in 1..=ticks {
            for id in &refs {
                let me = game.players.iter().find(|p| p.id == *id).expect("player");
                let (rx, rz) = (q(inputs.range(-1.0, 1.0)), q(inputs.range(-1.0, 1.0)));
                let wander = inputs.next_f64() < 0.4;
                let (mut x, mut z, mut action) = (rx, rz, false);
                if !wander {
                    let targets: Vec<Vec2> = if me.holding.is_some() {
                        game.players
                            .iter()
                            .filter(|p| !p.out && p.team != me.team)
                            .map(|p| p.pos)
                            .collect()
                    } else {
                        game.balls
                            .iter()
                            .filter(|b| b.holder.is_none())
                            .map(|b| b.pos)
                            .collect()
                    };
                    if let Some((dx, dz)) = nearest(me.pos, &targets) {
                        (x, z) = toward(dx, dz);
                    }
                    action = !passive
                        && if me.holding.is_some() {
                            t % 25 == 0
                        } else {
                            t % 4 == 0
                        };
                }
                game.apply(id, Intent::stick(x, z, false, action).expect("valid stick"))
                    .expect("apply");
            }
            game.tick(0.05);
            let frame = &frames[next_frame];
            if frame["t"].as_u64() != Some(t) {
                continue;
            }
            let label = format!("seed {seed} tick {t}");
            close(game.time, f(&frame["time"]), 1e-9, &format!("{label} time"));
            assert_eq!(
                game.done,
                frame["done"].as_bool().expect("done"),
                "{label} done"
            );
            assert_eq!(
                game.event,
                frame["event"].as_str().expect("event"),
                "{label} event"
            );
            for (p, want) in game
                .players
                .iter()
                .zip(frame["players"].as_array().expect("players"))
            {
                let who = format!("{label} {}", p.id);
                assert_eq!(p.id, want["id"].as_str().expect("id"), "{label} order");
                assert_eq!(Some(p.team), opt_usize(&want["team"]), "{who} team");
                assert_eq!(p.out, want["out"].as_bool().expect("out"), "{who} out");
                assert_eq!(p.holding, opt_usize(&want["holding"]), "{who} holding");
                assert_eq!(
                    p.action_held,
                    want["actionHeld"].as_bool().expect("held"),
                    "{who} action held"
                );
                assert_eq!(
                    u64::from(p.hits),
                    want["hits"].as_u64().expect("hits"),
                    "{who} hits"
                );
                for (got, key) in [
                    (p.pos.x, "x"),
                    (p.pos.z, "z"),
                    (p.vel.x, "vx"),
                    (p.vel.z, "vz"),
                    (p.facing, "f"),
                    (p.catching, "catching"),
                ] {
                    close(got, f(&want[key]), 1e-7, &format!("{who} {key}"));
                }
            }
            for (k, (b, want)) in game
                .balls
                .iter()
                .zip(frame["balls"].as_array().expect("balls"))
                .enumerate()
            {
                let which = format!("{label} ball {k}");
                assert_eq!(b.holder, opt_str(&want["holder"]), "{which} holder");
                assert_eq!(b.thrower, opt_str(&want["thrower"]), "{which} thrower");
                assert_eq!(b.team, opt_usize(&want["team"]), "{which} team");
                for (got, key) in [
                    (b.pos.x, "x"),
                    (b.pos.z, "z"),
                    (b.vel.x, "vx"),
                    (b.vel.z, "vz"),
                    (b.live, "live"),
                ] {
                    close(got, f(&want[key]), 1e-7, &format!("{which} {key}"));
                }
            }
            assert_eq!(
                dodgeball::scene(&game.view("p0")).hud,
                ids(&frame["hud"]),
                "{label} hud"
            );
            next_frame += 1;
            if next_frame == frames.len() {
                break;
            }
        }
        assert_eq!(next_frame, frames.len(), "seed {seed}: all frames compared");

        let result = game.result();
        let want = &run["result"];
        assert!(result.finished, "seed {seed} finished");
        assert_eq!(result.winners, ids(&want["winners"]), "seed {seed} winners");
        assert_eq!(result.reason, want["reason"].as_str(), "seed {seed} reason");
        let want_scores = want["scores"].as_object().expect("scores");
        assert_eq!(result.scores.len(), want_scores.len(), "seed {seed} scores");
        for (id, score) in &result.scores {
            close(
                *score,
                f(&want_scores[id.as_str()]),
                0.0,
                &format!("seed {seed} score {id}"),
            );
        }
        let scene = dodgeball::scene(&game.view("p0"));
        let want_scene = &run["scene"];
        assert_eq!(
            scene.prims.len(),
            usize::try_from(want_scene["prims"].as_u64().expect("prims")).expect("usize"),
            "seed {seed} prims"
        );
        close(scene.zoom, f(&want_scene["zoom"]), 0.0, "zoom");
        for (k, key) in ["x", "y", "z"].into_iter().enumerate() {
            close(
                scene.focus[k],
                f(&want_scene["focus"][key]),
                1e-9,
                &format!("seed {seed} focus {key}"),
            );
        }
        assert_eq!(scene.hud, ids(&want_scene["hud"]), "seed {seed} hud");
    }
}

#[test]
fn dodgeball_catch_puts_the_thrower_out_and_hands_over_the_ball() {
    let mut game = Dodgeball::new(&["a", "b"], &mut Rng::new(3));
    let (blue, orange) = (
        game.players.iter().position(|p| p.team == 0).expect("blue"),
        game.players
            .iter()
            .position(|p| p.team == 1)
            .expect("orange"),
    );
    // Blue holds ball 0 facing Orange two metres away; Orange braces (action without a ball).
    game.players[blue].pos = Vec2::new(-1.5, 0.0);
    game.players[orange].pos = Vec2::new(1.5, 0.0);
    game.players[blue].holding = Some(0);
    game.balls[0].holder = Some(game.players[blue].id.clone());
    let (b_id, o_id) = (
        game.players[blue].id.clone(),
        game.players[orange].id.clone(),
    );
    game.apply(&o_id, Intent::stick(0.0, 0.0, false, true).expect("stick"))
        .expect("apply");
    game.apply(&b_id, Intent::stick(1.0, 0.0, false, true).expect("stick"))
        .expect("apply");
    for _ in 0..6 {
        game.tick(0.05);
    }
    assert!(game.players[blue].out, "the thrower is out: {}", game.event);
    assert!(!game.players[orange].out);
    assert_eq!(game.players[orange].holding, Some(0));
    assert_eq!(game.balls[0].holder.as_deref(), Some(o_id.as_str()));
    assert_eq!(game.event, format!("{o_id} caught {b_id}'s throw!"));
    assert!(game.done);
    assert_eq!(game.result().winners, vec![o_id]);
    // Leaving while holding frees the ball.
    let mut game = Dodgeball::new(&["a", "b", "c"], &mut Rng::new(3));
    game.players[0].holding = Some(2);
    game.balls[2].holder = Some(game.players[0].id.clone());
    let gone = game.players[0].id.clone();
    game.remove(&gone);
    assert!(game.balls[2].holder.is_none());
}

#[test]
fn escape_room_replays_typescript_inputs_exactly() {
    let vectors = load("escape.json");
    for run in vectors["runs"].as_array().expect("runs") {
        let seed = u32::try_from(run["seed"].as_u64().expect("seed")).expect("u32");
        let n = usize::try_from(run["n"].as_u64().expect("n")).expect("usize");
        let ticks = run["ticks"].as_u64().expect("ticks");
        let names: Vec<String> = (0..n).map(|i| format!("p{i}")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let mut game = Escape::new(&refs, &mut Rng::new(seed));
        assert_eq!(
            game.code.as_slice(),
            run["code"].as_str().expect("code").as_bytes(),
            "seed {seed} code"
        );
        let pattern: Vec<bool> = run["pattern"]
            .as_array()
            .expect("pattern")
            .iter()
            .map(|b| b.as_bool().expect("bool"))
            .collect();
        assert_eq!(game.pattern.to_vec(), pattern, "seed {seed} pattern");
        let log = run["log"].as_array().expect("log");
        let frames = run["frames"].as_array().expect("frames");
        let (mut next_input, mut next_frame) = (0, 0);
        for t in 1..=ticks {
            while next_input < log.len() && log[next_input]["t"].as_u64() == Some(t) {
                let entry = &log[next_input];
                let id = entry["id"].as_str().expect("id");
                if let Some(target) = entry["target"].as_str() {
                    let intent =
                        Intent::interact(target, entry["code"].as_str()).expect("valid interact");
                    let got = game.apply(id, intent).err();
                    assert_eq!(
                        got,
                        entry["error"].as_str(),
                        "seed {seed} tick {t}: {id} {target}"
                    );
                } else {
                    let stick =
                        Intent::stick(f(&entry["x"]), f(&entry["z"]), false, false).expect("stick");
                    game.apply(id, stick).expect("move");
                }
                next_input += 1;
            }
            game.tick(0.05);
            let frame = &frames[next_frame];
            if frame["t"].as_u64() != Some(t) {
                continue;
            }
            let label = format!("seed {seed} tick {t}");
            close(game.time, f(&frame["time"]), 1e-9, &format!("{label} time"));
            close(
                game.cooldown,
                f(&frame["cooldown"]),
                1e-9,
                &format!("{label} cooldown"),
            );
            assert_eq!(
                game.inner_open,
                frame["innerOpen"].as_bool().expect("inner"),
                "{label} inner door"
            );
            assert_eq!(
                game.exit_open,
                frame["exitOpen"].as_bool().expect("exit"),
                "{label} exit"
            );
            let levers: Vec<bool> = frame["levers"]
                .as_array()
                .expect("levers")
                .iter()
                .map(|b| b.as_bool().expect("bool"))
                .collect();
            assert_eq!(game.levers.to_vec(), levers, "{label} levers");
            assert_eq!(
                u64::from(game.attempts),
                frame["attempts"].as_u64().expect("attempts"),
                "{label} attempts"
            );
            assert_eq!(
                game.escaped,
                frame["escaped"].as_bool().expect("escaped"),
                "{label} escaped"
            );
            assert_eq!(
                game.done,
                frame["done"].as_bool().expect("done"),
                "{label} done"
            );
            assert_eq!(
                game.event,
                frame["event"].as_str().expect("event"),
                "{label} event"
            );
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
                    (p.facing, "f"),
                ] {
                    close(got, f(&want[key]), 1e-7, &format!("{label} {} {key}", p.id));
                }
            }
            for viewer in &refs {
                assert_eq!(
                    game.view(viewer).clues,
                    ids(&frame["clues"][*viewer]),
                    "{label} {viewer}'s private clues"
                );
            }
            let plates: Vec<bool> = frame["plates"]
                .as_array()
                .expect("plates")
                .iter()
                .map(|b| b.as_bool().expect("bool"))
                .collect();
            assert_eq!(game.view("p0").plates.to_vec(), plates, "{label} plates");
            assert_eq!(
                escape::scene(&game.view("p0")).hud,
                ids(&frame["hud"]),
                "{label} hud"
            );
            next_frame += 1;
            if next_frame == frames.len() {
                break;
            }
        }
        assert_eq!(next_frame, frames.len(), "seed {seed}: all frames compared");
        assert_eq!(next_input, log.len(), "seed {seed}: every input replayed");

        let result = game.result();
        let want = &run["result"];
        assert!(result.finished, "seed {seed} finished");
        assert_eq!(result.winners, ids(&want["winners"]), "seed {seed} winners");
        assert_eq!(result.reason, want["reason"].as_str(), "seed {seed} reason");
        for (id, score) in &result.scores {
            close(
                *score,
                f(&want["scores"][id.as_str()]),
                0.0,
                &format!("seed {seed} score {id}"),
            );
        }
        let scene = escape::scene(&game.view("p0"));
        let want_scene = &run["scene"];
        assert_eq!(
            scene.prims.len(),
            usize::try_from(want_scene["prims"].as_u64().expect("prims")).expect("usize"),
            "seed {seed} prims"
        );
        close(scene.zoom, f(&want_scene["zoom"]), 0.0, "zoom");
        for (k, key) in ["x", "y", "z"].into_iter().enumerate() {
            close(
                scene.focus[k],
                f(&want_scene["focus"][key]),
                1e-9,
                &format!("seed {seed} focus {key}"),
            );
        }
        assert_eq!(scene.hud, ids(&want_scene["hud"]), "seed {seed} hud");
    }
    for case in vectors["nearest"].as_array().expect("nearest") {
        let got = escape::nearest_interactable(f(&case["x"]), f(&case["z"])).map(Target::as_str);
        assert_eq!(
            got,
            case["id"].as_str(),
            "nearest to ({}, {})",
            case["x"],
            case["z"]
        );
    }
}

#[test]
fn interact_intents_are_validated_like_parse_input() {
    assert_eq!(
        Intent::interact("trapdoor", None),
        Err(IntentError::UnknownTarget)
    );
    assert_eq!(
        Intent::interact("keypad", Some("12")),
        Err(IntentError::BadCode)
    );
    assert_eq!(
        Intent::interact("keypad", Some("12a")),
        Err(IntentError::BadCode)
    );
    assert_eq!(
        Intent::interact("keypad", Some("１２３")),
        Err(IntentError::BadCode),
        "full-width digits"
    );
    assert_eq!(
        Intent::interact("keypad", Some("042")),
        Ok(Intent::Interact {
            target: Target::Keypad,
            code: Some(*b"042")
        })
    );
    for t in Target::ALL {
        assert_eq!(Target::parse(t.as_str()), Some(t));
    }
    // An interaction after the round ended is refused; movement still applies.
    let mut game = Escape::new(&["a", "b"], &mut Rng::new(5));
    game.done = true;
    let at = escape::position(Target::Note1);
    game.players[0].pos = at;
    assert_eq!(
        game.apply("a", Intent::interact("note-1", None).expect("intent")),
        Err("round_finished")
    );
    assert!(
        game.apply("a", Intent::stick(1.0, 0.0, false, false).expect("stick"))
            .is_ok()
    );
    assert_eq!(game.apply("a", Intent::Drop), Err("invalid_input"));
}

#[test]
fn mini_golf_replays_typescript_inputs_exactly() {
    for run in load("golf.json").as_array().expect("array") {
        let seed = u32::try_from(run["seed"].as_u64().expect("seed")).expect("u32");
        let n = usize::try_from(run["n"].as_u64().expect("n")).expect("usize");
        let ticks = run["ticks"].as_u64().expect("ticks");
        let names: Vec<String> = (0..n).map(|i| format!("p{i}")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let mut game = match run.get("course") {
            None => Golf::new(&refs, &mut Rng::new(seed)),
            Some(raw) => Golf::on_course(&refs, &mut Rng::new(seed), drawn_course(raw)),
        };
        let log = run["log"].as_array().expect("log");
        let frames = run["frames"].as_array().expect("frames");
        let (mut next_input, mut next_frame) = (0, 0);
        for t in 1..=ticks {
            while next_input < log.len() && log[next_input]["t"].as_u64() == Some(t) {
                let entry = &log[next_input];
                if let Some(gone) = entry["remove"].as_str() {
                    game.remove(gone);
                } else {
                    let id = entry["id"].as_str().expect("id");
                    let shot =
                        Intent::shot(f(&entry["angle"]), f(&entry["power"])).expect("valid shot");
                    assert_eq!(
                        game.apply(id, shot).err(),
                        entry["error"].as_str(),
                        "seed {seed} tick {t}: {id} shot"
                    );
                }
                next_input += 1;
            }
            game.tick(0.05);
            let frame = &frames[next_frame];
            if frame["t"].as_u64() != Some(t) {
                continue;
            }
            let label = format!("seed {seed} tick {t}");
            assert_eq!(
                game.hole as u64,
                frame["hole"].as_u64().expect("hole"),
                "{label} hole"
            );
            assert_eq!(game.order, ids(&frame["order"]), "{label} order");
            assert_eq!(
                game.turn as u64,
                frame["turn"].as_u64().expect("turn"),
                "{label} turn"
            );
            assert_eq!(
                game.moving.as_deref(),
                frame["moving"].as_str(),
                "{label} moving"
            );
            assert_eq!(
                game.done,
                frame["done"].as_bool().expect("done"),
                "{label} done"
            );
            assert_eq!(
                game.event,
                frame["event"].as_str().expect("event"),
                "{label} event"
            );
            let balls = frame["balls"].as_array().expect("balls");
            assert_eq!(game.balls.len(), balls.len(), "{label} balls");
            for (b, want) in game.balls.iter().zip(balls) {
                assert_eq!(b.id, want["id"].as_str().expect("id"), "{label} ball order");
                assert_eq!(
                    b.holed,
                    want["holed"].as_bool().expect("holed"),
                    "{label} {} holed",
                    b.id
                );
                let strokes: Vec<u64> = want["strokes"]
                    .as_array()
                    .expect("strokes")
                    .iter()
                    .map(|s| s.as_u64().expect("n"))
                    .collect();
                assert_eq!(
                    b.strokes.iter().map(|&s| u64::from(s)).collect::<Vec<_>>(),
                    strokes,
                    "{label} {} strokes",
                    b.id
                );
                for (got, key) in [
                    (b.pos.x, "x"),
                    (b.pos.z, "z"),
                    (b.vel.x, "vx"),
                    (b.vel.z, "vz"),
                ] {
                    close(got, f(&want[key]), 1e-7, &format!("{label} {} {key}", b.id));
                }
            }
            let scene = golf::scene(&game.view("p0"));
            assert_eq!(scene.hud, ids(&frame["hud"]), "{label} hud");
            for (k, key) in ["x", "y", "z"].into_iter().enumerate() {
                close(
                    scene.focus[k],
                    f(&frame["focus"][key]),
                    1e-9,
                    &format!("{label} focus {key}"),
                );
            }
            next_frame += 1;
            if next_frame == frames.len() {
                break;
            }
        }
        assert_eq!(next_frame, frames.len(), "seed {seed}: all frames compared");
        assert_eq!(next_input, log.len(), "seed {seed}: every input replayed");

        let result = game.result();
        let want = &run["result"];
        assert!(result.finished, "seed {seed} finished");
        assert_eq!(result.winners, ids(&want["winners"]), "seed {seed} winners");
        assert_eq!(result.reason, want["reason"].as_str(), "seed {seed} reason");
        let want_scores = want["scores"].as_object().expect("scores");
        assert_eq!(result.scores.len(), want_scores.len(), "seed {seed} scores");
        for (id, score) in &result.scores {
            close(
                *score,
                f(&want_scores[id.as_str()]),
                0.0,
                &format!("seed {seed} score {id}"),
            );
        }
        let scene = golf::scene(&game.view("p0"));
        let want_scene = &run["scene"];
        assert_eq!(
            scene.prims.len(),
            usize::try_from(want_scene["prims"].as_u64().expect("prims")).expect("usize"),
            "seed {seed} prims"
        );
        close(scene.zoom, f(&want_scene["zoom"]), 0.0, "zoom");
        assert_eq!(scene.hud, ids(&want_scene["hud"]), "seed {seed} hud");
        if let Some(view) = run.get("view") {
            // The view a client reads carries the hole of a community's course, as TypeScript sends it.
            let read: golf::View = serde_json::from_value(view.clone()).expect("a golf view");
            assert_eq!(
                read.course,
                game.view("p0").course,
                "seed {seed} course in the view"
            );
            assert_eq!(
                golf::scene(&read).prims.len(),
                scene.prims.len(),
                "seed {seed} scene from the view"
            );
        }
    }
}

/// A course of the vectors as the server's door reads it, held to the same limits.
fn drawn_course(raw: &Value) -> golf::Course {
    let num = |v: &Value| v.as_f64().expect("number");
    let point = |v: &Value| Vec2::new(num(&v["x"]), num(&v["z"]));
    let part = |v: &Value| Box2 {
        x: num(&v["x"]),
        z: num(&v["z"]),
        w: num(&v["w"]),
        d: num(&v["d"]),
    };
    let holes = raw["holes"]
        .as_array()
        .expect("holes")
        .iter()
        .map(|h| golf::Hole {
            name: h["name"].as_str().expect("name").to_owned().into(),
            w: num(&h["w"]),
            d: num(&h["d"]),
            par: u32::try_from(h["par"].as_u64().expect("par")).expect("u32"),
            tee: point(&h["tee"]),
            cup: point(&h["cup"]),
            walls: h["walls"]
                .as_array()
                .expect("walls")
                .iter()
                .map(part)
                .collect::<Vec<_>>()
                .into(),
            slopes: h["slopes"]
                .as_array()
                .expect("slopes")
                .iter()
                .map(|s| golf::Slope {
                    area: part(s),
                    ax: num(&s["ax"]),
                    az: num(&s["az"]),
                })
                .collect::<Vec<_>>()
                .into(),
        })
        .collect();
    golf::check_course(raw["name"].as_str().expect("name"), holes)
        .expect("a course that can be played")
}

#[test]
fn a_course_is_refused_where_its_cup_cannot_be_reached() {
    let open = golf::HOLES[0].clone();
    assert!(golf::reachable(&open));
    let mut closed = open.clone();
    closed.walls = vec![Box2 {
        x: 12.0,
        z: 0.0,
        w: 1.0,
        d: 10.0,
    }]
    .into();
    assert!(!golf::reachable(&closed));
    assert_eq!(
        golf::check_course("Closed", vec![closed]),
        Err("unreachable_cup")
    );
    assert_eq!(golf::check_course("Empty", vec![]), Err("invalid_course"));
    assert_eq!(
        golf::check_course("Open", vec![open; 10]).err(),
        Some("invalid_course")
    );
    let course = golf::check_course("  Open  ", vec![golf::HOLES[1].clone()]).expect("open");
    assert_eq!(course.name(), "Open");
}

#[test]
fn golf_turns_survive_a_player_leaving() {
    let mut game = Golf::new(&["a", "b", "c"], &mut Rng::new(8));
    let order = game.order.clone();
    // The player on turn leaves: the turn passes to whoever now holds that slot.
    game.remove(&order[0]);
    assert_eq!(game.current(), Some(order[1].as_str()));
    assert_eq!(
        game.apply(&order[0], Intent::shot(0.0, 0.5).expect("shot")),
        Err("wrong_turn")
    );
    // Removing someone who is not in the round changes nothing.
    let before = game.clone();
    game.remove("stranger");
    assert_eq!(game, before);
    game.remove(&order[1]);
    game.remove(&order[2]);
    assert!(game.done, "nobody left");
    assert!(game.result().winners.is_empty());
}

#[test]
fn parkour_replays_typescript_inputs_exactly() {
    let opt_usize = |v: &Value| v.as_u64().map(|n| usize::try_from(n).expect("usize"));
    for run in load("parkour.json").as_array().expect("array") {
        let seed = u32::try_from(run["seed"].as_u64().expect("seed")).expect("u32");
        let n = usize::try_from(run["n"].as_u64().expect("n")).expect("usize");
        let ticks = run["ticks"].as_u64().expect("ticks");
        let names: Vec<String> = (0..n).map(|i| format!("p{i}")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let mut game = match run.get("course") {
            None => Parkour::new(&refs, &mut Rng::new(seed)),
            Some(raw) => Parkour::on_course(&refs, &mut Rng::new(seed), built_course(raw)),
        };
        let log = run["log"].as_array().expect("log");
        let frames = run["frames"].as_array().expect("frames");
        let (mut next_input, mut next_frame) = (0, 0);
        for t in 1..=ticks {
            while next_input < log.len() && log[next_input][0].as_u64() == Some(t) {
                let entry = &log[next_input];
                let id = entry[1].as_str().expect("id");
                if entry[2].as_str() == Some("lift") {
                    // The same state change the generator made: onto the finish platform.
                    let fin = game.platforms.len() - 1;
                    let p = game.platforms[fin];
                    let r = game
                        .runners
                        .iter_mut()
                        .find(|r| r.id == id)
                        .expect("runner");
                    r.pos = Vec2::new(p.x + p.w / 2.0, p.z + p.d / 2.0);
                    r.y = p.top;
                    r.vy = 0.0;
                    r.vel = Vec2::ZERO;
                    r.ground = Some(fin);
                } else {
                    let jump = entry[4].as_u64() == Some(1);
                    let stick =
                        Intent::stick(f(&entry[2]), f(&entry[3]), jump, false).expect("stick");
                    game.apply(id, stick).expect("move");
                }
                next_input += 1;
            }
            game.tick(0.05);
            let frame = &frames[next_frame];
            if frame["t"].as_u64() != Some(t) {
                continue;
            }
            let label = format!("seed {seed} tick {t}");
            close(game.time, f(&frame["time"]), 1e-9, &format!("{label} time"));
            assert_eq!(
                game.done,
                frame["done"].as_bool().expect("done"),
                "{label} done"
            );
            assert_eq!(game.podium, ids(&frame["podium"]), "{label} podium");
            assert_eq!(
                game.first_finish,
                frame["firstFinish"].as_f64(),
                "{label} first finish"
            );
            for (r, want) in game
                .runners
                .iter()
                .zip(frame["runners"].as_array().expect("runners"))
            {
                let who = format!("{label} {}", r.id);
                assert_eq!(r.id, want["id"].as_str().expect("id"), "{label} order");
                assert_eq!(r.ground, opt_usize(&want["ground"]), "{who} ground");
                assert_eq!(
                    Some(r.checkpoint),
                    opt_usize(&want["checkpoint"]),
                    "{who} checkpoint"
                );
                assert_eq!(r.finished, want["finished"].as_f64(), "{who} finished");
                assert_eq!(
                    u64::from(r.falls),
                    want["falls"].as_u64().expect("falls"),
                    "{who} falls"
                );
                assert_eq!(
                    r.jump_held,
                    want["jumpHeld"].as_bool().expect("held"),
                    "{who} jump held"
                );
                for (got, key) in [
                    (r.pos.x, "x"),
                    (r.pos.z, "z"),
                    (r.y, "y"),
                    (r.vy, "vy"),
                    (r.vel.x, "vx"),
                    (r.vel.z, "vz"),
                    (r.facing, "f"),
                ] {
                    close(got, f(&want[key]), 1e-7, &format!("{who} {key}"));
                }
            }
            assert_eq!(game.ranking(), ids(&frame["ranking"]), "{label} ranking");
            assert_eq!(
                parkour::scene(&game.view("p0")).hud,
                ids(&frame["hud"]),
                "{label} hud"
            );
            next_frame += 1;
            if next_frame == frames.len() {
                break;
            }
        }
        assert_eq!(next_frame, frames.len(), "seed {seed}: all frames compared");
        assert_eq!(next_input, log.len(), "seed {seed}: every input replayed");

        let result = game.result();
        let want = &run["result"];
        assert_eq!(
            result.finished,
            want["finished"].as_bool().expect("finished"),
            "seed {seed} finished"
        );
        assert_eq!(result.winners, ids(&want["winners"]), "seed {seed} winners");
        assert_eq!(result.reason, want["reason"].as_str(), "seed {seed} reason");
        for (id, score) in &result.scores {
            close(
                *score,
                f(&want["scores"][id.as_str()]),
                0.0,
                &format!("seed {seed} score {id}"),
            );
        }
        let scene = parkour::scene(&game.view("p0"));
        let want_scene = &run["scene"];
        assert_eq!(
            scene.prims.len(),
            usize::try_from(want_scene["prims"].as_u64().expect("prims")).expect("usize"),
            "seed {seed} prims"
        );
        for (k, key) in ["x", "y", "z"].into_iter().enumerate() {
            close(
                scene.focus[k],
                f(&want_scene["focus"][key]),
                1e-9,
                &format!("seed {seed} focus {key}"),
            );
        }
        assert_eq!(scene.hud, ids(&want_scene["hud"]), "seed {seed} hud");
        if let Some(view) = run.get("view") {
            // The course goes with the view, as TypeScript sends it.
            let course = game
                .view("p0")
                .course
                .expect("a built course goes with the view");
            assert_eq!(course.name, view["course"]["name"].as_str().expect("name"));
            let want: Vec<&Value> = view["course"]["platforms"]
                .as_array()
                .expect("platforms")
                .iter()
                .collect();
            assert_eq!(course.platforms.len(), want.len());
            for (got, want) in course.platforms.iter().zip(want) {
                assert_eq!(got.kind, want["kind"].as_str().expect("kind"));
                assert_eq!(
                    (got.x, got.z, got.w, got.d, got.top),
                    (
                        f(&want["x"]),
                        f(&want["z"]),
                        f(&want["w"]),
                        f(&want["d"]),
                        f(&want["top"])
                    )
                );
                assert_eq!(
                    got.motion
                        .as_ref()
                        .map(|m| (m.axis.as_str(), m.amp, m.period)),
                    want["move"].as_object().map(|m| (
                        m["axis"].as_str().expect("axis"),
                        f(&m["amp"]),
                        f(&m["period"])
                    ))
                );
            }
        } else {
            assert!(
                game.view("p0").course.is_none(),
                "the usual course goes with no view"
            );
        }
    }
}

/// A course of the vectors as the server's door reads it, held to the same limits.
fn built_course(raw: &Value) -> parkour::Course {
    let platforms = raw["platforms"]
        .as_array()
        .expect("platforms")
        .iter()
        .map(|p| {
            let wire = parkour::WirePlatform {
                x: f(&p["x"]),
                z: f(&p["z"]),
                w: f(&p["w"]),
                d: f(&p["d"]),
                top: f(&p["top"]),
                motion: p["move"].as_object().map(|m| parkour::WireMotion {
                    axis: m["axis"].as_str().expect("axis").to_owned(),
                    amp: f(&m["amp"]),
                    period: f(&m["period"]),
                }),
                kind: p["kind"].as_str().expect("kind").to_owned(),
            };
            wire.platform().expect("a known kind")
        })
        .collect();
    parkour::check_course(raw["name"].as_str().expect("name"), platforms)
        .expect("a course that can be run")
}

#[test]
fn a_parkour_course_is_refused_where_its_finish_cannot_be_reached() {
    let usual: Vec<parkour::Platform> = COURSE.to_vec();
    assert!(parkour::check_course("Usual", usual.clone()).is_ok());
    let mut far = usual.clone();
    let last = far.len() - 1;
    far[last].x += 20.0;
    assert_eq!(
        parkour::check_course("Far", far).err(),
        Some("unreachable_finish")
    );
    let mut high = usual.clone();
    high[last].top += 3.0;
    assert_eq!(
        parkour::check_course("High", high).err(),
        Some("unreachable_finish")
    );
    let mut moving_start = usual;
    moving_start[0].motion = Some(parkour::Motion {
        axis: parkour::Axis::X,
        amp: 1.0,
        period: 3.0,
    });
    assert_eq!(
        parkour::check_course("Moving", moving_start).err(),
        Some("invalid_course")
    );
}

#[test]
fn js_sign_keeps_zero_unlike_signum() {
    use bridge_game_core::kit::js_sign;
    assert_eq!(js_sign(3.5), 1.0);
    assert_eq!(js_sign(-0.1), -1.0);
    assert_eq!(js_sign(0.0).to_bits(), 0.0_f64.to_bits());
    assert_eq!(js_sign(-0.0).to_bits(), (-0.0_f64).to_bits());
    assert!(js_sign(f64::NAN).is_nan());
}

#[test]
fn pool_replays_typescript_shots_exactly() {
    for run in load("pool.json").as_array().expect("array") {
        let seed = u32::try_from(run["seed"].as_u64().expect("seed")).expect("u32");
        let ticks = run["ticks"].as_u64().expect("ticks");
        let mut game = Pool::new(["p0", "p1"], &mut Rng::new(seed));
        assert_eq!(
            game.players,
            ids(&run["players"]),
            "seed {seed} shooting order"
        );
        let log = run["log"].as_array().expect("log");
        let frames = run["frames"].as_array().expect("frames");
        let (mut next_input, mut next_frame) = (0, 0);
        'ticks: for t in 1..=ticks {
            let mut left = false;
            while next_input < log.len() && log[next_input][0].as_u64() == Some(t) {
                let e = &log[next_input];
                let id = e[1].as_str().expect("id");
                let want = e[5].as_str();
                let label = format!("seed {seed} tick {t} {id}");
                match e[2].as_str().expect("kind") {
                    "leave" => {
                        game.remove(id);
                        left = true;
                    }
                    "shot" => {
                        let intent = Intent::shot(f(&e[3]), f(&e[4])).expect("shot");
                        assert_eq!(game.apply(id, intent).err(), want, "{label} shot");
                    }
                    "place" => {
                        let intent = pool::place_intent(f(&e[3]), f(&e[4])).expect("place");
                        assert_eq!(game.apply(id, intent).err(), want, "{label} place");
                    }
                    other => panic!("{label}: unknown log kind {other}"),
                }
                next_input += 1;
            }
            if !left {
                game.tick(0.05);
            }
            let frame = &frames[next_frame];
            if frame["t"].as_u64() != Some(t) {
                continue;
            }
            let label = format!("seed {seed} tick {t}");
            let turn = usize::try_from(frame["turn"].as_u64().expect("turn")).expect("usize");
            assert_eq!(game.turn, turn, "{label} turn");
            assert_eq!(
                game.moving,
                frame["moving"].as_bool().expect("moving"),
                "{label} moving"
            );
            assert_eq!(
                game.ball_in_hand,
                frame["ballInHand"].as_bool().expect("bih"),
                "{label} ball in hand"
            );
            assert_eq!(
                game.break_shot,
                frame["breakShot"].as_bool().expect("break"),
                "{label} break shot"
            );
            assert_eq!(
                game.done,
                frame["done"].as_bool().expect("done"),
                "{label} done"
            );
            assert_eq!(
                game.winner.as_deref(),
                frame["winner"].as_str(),
                "{label} winner"
            );
            assert_eq!(
                game.event,
                frame["event"].as_str().expect("event"),
                "{label} event"
            );
            for p in ["p0", "p1"] {
                assert_eq!(
                    game.group_of(p).map(pool::Group::as_str),
                    frame["groups"][p].as_str(),
                    "{label} group {p}"
                );
            }
            let fc = frame["firstContact"]
                .as_u64()
                .map(|n| u8::try_from(n).expect("u8"));
            assert_eq!(game.first_contact, fc, "{label} first contact");
            assert_eq!(
                game.rail_after_contact,
                frame["railAfterContact"].as_bool().expect("rail"),
                "{label} rail"
            );
            let potted: Vec<u8> = frame["potted"]
                .as_array()
                .expect("potted")
                .iter()
                .map(|n| u8::try_from(n.as_u64().expect("n")).expect("u8"))
                .collect();
            assert_eq!(game.potted_this_shot, potted, "{label} potted this shot");
            for (b, want) in game
                .balls
                .iter()
                .zip(frame["balls"].as_array().expect("balls"))
            {
                let who = format!("{label} ball {}", b.n);
                assert_eq!(
                    u64::from(b.n),
                    want[0].as_u64().expect("n"),
                    "{label} ball order"
                );
                assert_eq!(b.potted, want[5].as_u64() == Some(1), "{who} potted");
                for (got, k, key) in [
                    (b.pos.x, 1, "x"),
                    (b.pos.z, 2, "z"),
                    (b.vel.x, 3, "vx"),
                    (b.vel.z, 4, "vz"),
                ] {
                    close(got, f(&want[k]), 1e-7, &format!("{who} {key}"));
                }
            }
            let result = game.result();
            for ((_, got), want) in result
                .scores
                .iter()
                .zip(frame["scores"].as_array().expect("scores"))
            {
                close(*got, f(want), 0.0, &format!("{label} score"));
            }
            assert_eq!(
                pool::scene(&game.view("p0")).hud,
                ids(&frame["hud"]),
                "{label} hud"
            );
            next_frame += 1;
            if left || next_frame == frames.len() {
                break 'ticks;
            }
        }
        assert_eq!(next_frame, frames.len(), "seed {seed}: all frames compared");
        assert_eq!(next_input, log.len(), "seed {seed}: every input replayed");

        let result = game.result();
        let want = &run["result"];
        assert_eq!(
            result.finished,
            want["finished"].as_bool().expect("finished"),
            "seed {seed} finished"
        );
        assert_eq!(result.winners, ids(&want["winners"]), "seed {seed} winners");
        assert_eq!(result.reason, want["reason"].as_str(), "seed {seed} reason");
        for (id, score) in &result.scores {
            close(
                *score,
                f(&want["scores"][id.as_str()]),
                0.0,
                &format!("seed {seed} score {id}"),
            );
        }
        let scene = pool::scene(&game.view("p0"));
        let want_scene = &run["scene"];
        assert_eq!(
            scene.prims.len(),
            usize::try_from(want_scene["prims"].as_u64().expect("prims")).expect("usize"),
            "seed {seed} prims"
        );
        for (k, key) in ["x", "y", "z"].into_iter().enumerate() {
            close(
                scene.focus[k],
                f(&want_scene["focus"][key]),
                1e-9,
                &format!("seed {seed} focus {key}"),
            );
        }
        assert_eq!(scene.hud, ids(&want_scene["hud"]), "seed {seed} hud");
    }
}

#[test]
fn pool_rejects_off_table_placement_input() {
    use bridge_game_core::protocol::IntentError;
    assert_eq!(pool::place_intent(-0.1, 5.0), Err(IntentError::OutOfRange));
    assert_eq!(pool::place_intent(5.0, 10.5), Err(IntentError::OutOfRange));
    assert_eq!(
        pool::place_intent(f64::NAN, 5.0),
        Err(IntentError::NotFinite)
    );
    assert!(pool::place_intent(20.0, 0.0).is_ok());
}

#[test]
fn trig_is_bit_identical_to_v8() {
    use bridge_game_core::kit::{js_atan2, js_cos, js_sin};
    let bits = |v: &Value| f64::from_bits(v.as_str().expect("bits").parse().expect("u64"));
    let same =
        |got: f64, want: f64| got.to_bits() == want.to_bits() || (got.is_nan() && want.is_nan());
    let vectors = load("trig.json");
    let sincos = vectors["sincos"].as_array().expect("sincos");
    assert!(sincos.len() > 2000, "sin/cos vectors present");
    for (k, case) in sincos.iter().enumerate() {
        let (a, sin, cos) = (bits(&case[0]), bits(&case[1]), bits(&case[2]));
        assert!(
            same(js_sin(a), sin),
            "case {k}: Math.sin({a:e}) = {sin:e}, rust {:e}",
            js_sin(a)
        );
        assert!(
            same(js_cos(a), cos),
            "case {k}: Math.cos({a:e}) = {cos:e}, rust {:e}",
            js_cos(a)
        );
    }
    let atan2 = vectors["atan2"].as_array().expect("atan2");
    assert!(atan2.len() > 1500, "atan2 vectors present");
    for (k, case) in atan2.iter().enumerate() {
        let (y, x, want) = (bits(&case[0]), bits(&case[1]), bits(&case[2]));
        let got = js_atan2(y, x);
        assert!(
            same(got, want),
            "case {k}: Math.atan2({y:e}, {x:e}) = {want:e}, rust {got:e}"
        );
    }
}

#[test]
fn tower_full_game_replays_typescript_drops_exactly() {
    for run in load("tower-game.json").as_array().expect("array") {
        let seed = u32::try_from(run["seed"].as_u64().expect("seed")).expect("u32");
        let n = usize::try_from(run["n"].as_u64().expect("n")).expect("usize");
        let ticks = run["ticks"].as_u64().expect("ticks");
        let names: Vec<String> = (0..n).map(|i| format!("p{i}")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let mut game = Tower::new(&refs, Rng::new(seed));
        assert_eq!(game.order, ids(&run["order"]), "seed {seed} turn order");
        let log = run["log"].as_array().expect("log");
        let frames = run["frames"].as_array().expect("frames");
        let (mut next_input, mut next_frame) = (0, 0);
        let check = |game: &Tower, frame: &Value, label: &str| {
            close(game.time, f(&frame["time"]), 1e-9, &format!("{label} time"));
            let turn = usize::try_from(frame["turn"].as_u64().expect("turn")).expect("usize");
            assert_eq!(game.turn, turn, "{label} turn");
            close(
                game.turn_time,
                f(&frame["turnTime"]),
                1e-9,
                &format!("{label} turn time"),
            );
            close(
                game.next_width,
                f(&frame["nextWidth"]),
                1e-12,
                &format!("{label} next width"),
            );
            close(
                game.crane_x(),
                f(&frame["crane"]),
                1e-9,
                &format!("{label} crane"),
            );
            assert_eq!(
                game.event,
                frame["event"].as_str().expect("event"),
                "{label} event"
            );
            assert_eq!(
                game.done,
                frame["done"].as_bool().expect("done"),
                "{label} done"
            );
            match (&game.falling, frame["falling"].as_array()) {
                (None, None) => {}
                (Some(fl), Some(want)) => {
                    for (got, k, key) in [
                        (fl.x, 0, "x"),
                        (fl.w, 1, "w"),
                        (fl.y, 2, "y"),
                        (fl.vy, 3, "vy"),
                    ] {
                        close(got, f(&want[k]), 1e-9, &format!("{label} falling {key}"));
                    }
                    assert_eq!(
                        fl.owner,
                        want[4].as_str().expect("owner"),
                        "{label} falling owner"
                    );
                }
                (got, want) => panic!("{label}: falling {got:?} vs {want:?}"),
            }
            let lives: Vec<i64> = frame["lives"]
                .as_array()
                .expect("lives")
                .iter()
                .map(|v| v.as_i64().expect("i64"))
                .collect();
            assert_eq!(
                game.lives.iter().map(|&l| i64::from(l)).collect::<Vec<_>>(),
                lives,
                "{label} lives"
            );
            let placed: Vec<u64> = frame["placed"]
                .as_array()
                .expect("placed")
                .iter()
                .map(|v| v.as_u64().expect("u64"))
                .collect();
            assert_eq!(
                game.placed
                    .iter()
                    .map(|&p| u64::from(p))
                    .collect::<Vec<_>>(),
                placed,
                "{label} placed"
            );
            let stack = frame["stack"].as_array().expect("stack");
            assert_eq!(game.stack.len(), stack.len(), "{label} height");
            for (i, (b, want)) in game.stack.iter().zip(stack).enumerate() {
                close(b.x, f(&want[0]), 1e-9, &format!("{label} block {i} x"));
                close(b.w, f(&want[1]), 1e-12, &format!("{label} block {i} w"));
                assert_eq!(
                    b.owner,
                    want[2].as_str().expect("owner"),
                    "{label} block {i} owner"
                );
            }
            let order: Vec<String> = game.result().scores.into_iter().map(|(p, _)| p).collect();
            assert_eq!(order, ids(&frame["ranking"]), "{label} score order");
            assert_eq!(
                tower::scene(&game.view("p0")).hud,
                ids(&frame["hud"]),
                "{label} hud"
            );
        };
        for t in 1..=ticks {
            while next_input < log.len() && log[next_input][0].as_u64() == Some(t) {
                let e = &log[next_input];
                let id = e[1].as_str().expect("id");
                match e[2].as_str().expect("kind") {
                    "leave" => {
                        game.remove(id);
                        let frame = &frames[next_frame];
                        assert_eq!(frame["t"].as_u64(), Some(t), "seed {seed}: leave frame");
                        check(&game, frame, &format!("seed {seed} tick {t} after leave"));
                        next_frame += 1;
                    }
                    "tall" => {
                        // The generator's state change: a 29-block centred column on the base.
                        let base = game.stack[0].clone();
                        game.stack = std::iter::once(base)
                            .chain((0..29).map(|_| Placed {
                                x: 0.0,
                                w: 2.0,
                                owner: id.to_owned(),
                                y: None,
                                a: None,
                            }))
                            .collect();
                    }
                    "drop" => {
                        let got = game.apply(id, Intent::Drop).err();
                        assert_eq!(got, e[3].as_str(), "seed {seed} tick {t} {id} drop");
                    }
                    other => panic!("seed {seed}: unknown log kind {other}"),
                }
                next_input += 1;
            }
            game.tick(0.05);
            if next_frame < frames.len() && frames[next_frame]["t"].as_u64() == Some(t) {
                check(&game, &frames[next_frame], &format!("seed {seed} tick {t}"));
                next_frame += 1;
            }
            if game.done {
                break;
            }
        }
        assert_eq!(next_frame, frames.len(), "seed {seed}: all frames compared");
        assert_eq!(next_input, log.len(), "seed {seed}: every input replayed");

        let result = game.result();
        let want = &run["result"];
        assert_eq!(
            result.finished,
            want["finished"].as_bool().expect("finished"),
            "seed {seed} finished"
        );
        assert_eq!(result.winners, ids(&want["winners"]), "seed {seed} winners");
        assert_eq!(result.reason, want["reason"].as_str(), "seed {seed} reason");
        for (id, score) in &result.scores {
            close(
                *score,
                f(&want["scores"][id.as_str()]),
                0.0,
                &format!("seed {seed} score {id}"),
            );
        }
        let scene = tower::scene(&game.view("p0"));
        let want_scene = &run["scene"];
        assert_eq!(
            scene.prims.len(),
            usize::try_from(want_scene["prims"].as_u64().expect("prims")).expect("usize"),
            "seed {seed} prims"
        );
        for (k, key) in ["x", "y", "z"].into_iter().enumerate() {
            close(
                scene.focus[k],
                f(&want_scene["focus"][key]),
                1e-9,
                &format!("seed {seed} focus {key}"),
            );
        }
        close(
            scene.zoom,
            f(&want_scene["zoom"]),
            1e-9,
            &format!("seed {seed} zoom"),
        );
        assert_eq!(scene.hud, ids(&want_scene["hud"]), "seed {seed} hud");
    }
}

#[test]
fn kart_race_replays_typescript_inputs_exactly() {
    for run in load("kart-race.json").as_array().expect("array") {
        replay_kart(run, None);
    }
}

/// A community's track of the vectors as the server's door reads it, held to the same limits.
fn built_track(raw: &Value) -> kart::Track {
    let points = raw["points"]
        .as_array()
        .expect("points")
        .iter()
        .map(|p| Vec2::new(f(&p["x"]), f(&p["z"])))
        .collect();
    kart::check_track(raw["name"].as_str().expect("name"), points)
        .expect("a track that can be raced")
}

#[test]
fn kart_race_on_a_built_track_replays_typescript_inputs_exactly() {
    let built = load("kart-built.json");
    for run in built["races"].as_array().expect("races") {
        let track = built_track(&run["course"]);
        replay_kart(run, Some(track));
        // The track goes with the view, as TypeScript sends it.
        let view = &run["view"]["course"];
        let seed = u32::try_from(run["seed"].as_u64().expect("seed")).expect("u32");
        let n = usize::try_from(run["n"].as_u64().expect("n")).expect("usize");
        let names: Vec<String> = (0..n).map(|i| format!("p{i}")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let race = Race::on_track(&refs, &mut Rng::new(seed), built_track(&run["course"]));
        let course = race
            .view("p0")
            .course
            .expect("a built track goes with the view");
        assert_eq!(course.name, view["name"].as_str().expect("name"));
        let want = view["points"].as_array().expect("points");
        assert_eq!(course.points.len(), want.len());
        for (got, want) in course.points.iter().zip(want) {
            close(got.x, f(&want["x"]), 0.0, "point x");
            close(got.z, f(&want["z"]), 0.0, "point z");
        }
        // The grid stands where TypeScript puts it.
        for (k, want) in race
            .karts
            .iter()
            .zip(run["start"].as_array().expect("start"))
        {
            assert_eq!(k.id, want[0].as_str().expect("id"));
            close(k.pos.x, f(&want[1]), 0.0, "grid x");
            close(k.pos.z, f(&want[2]), 0.0, "grid z");
            close(k.heading, f(&want[3]), 0.0, "grid heading");
        }
    }
    // The grids of eight karts on two tracks, built from the same corners TypeScript stood them on.
    let corners = [
        built["races"][0]["course"]["points"].clone(),
        serde_json::json!([{"x": 0, "z": 0}, {"x": 30, "z": 20}, {"x": 0, "z": 40}, {"x": -30, "z": 20}]),
    ];
    let names: Vec<String> = (0..8).map(|i| format!("p{i}")).collect();
    let refs: Vec<&str> = names.iter().map(String::as_str).collect();
    for (i, (grid, points)) in built["grids"]
        .as_array()
        .expect("grids")
        .iter()
        .zip(&corners)
        .enumerate()
    {
        let track = built_track(&serde_json::json!({ "name": "Grid", "points": points }));
        let race = Race::on_track(&refs, &mut Rng::new(12), track);
        for (k, want) in race.karts.iter().zip(grid.as_array().expect("grid")) {
            assert_eq!(k.id, want[0].as_str().expect("id"), "grid {i}");
            close(k.pos.x, f(&want[1]), 0.0, &format!("grid {i} x"));
            close(k.pos.z, f(&want[2]), 0.0, &format!("grid {i} z"));
            close(k.heading, f(&want[3]), 0.0, &format!("grid {i} heading"));
        }
    }
    assert!(
        Race::new(&["a", "b"], &mut Rng::new(1))
            .view("a")
            .course
            .is_none(),
        "the usual circuit goes with no view"
    );
}

fn replay_kart(run: &Value, built: Option<kart::Track>) {
    {
        let seed = u32::try_from(run["seed"].as_u64().expect("seed")).expect("u32");
        let n = usize::try_from(run["n"].as_u64().expect("n")).expect("usize");
        let ticks = run["ticks"].as_u64().expect("ticks");
        let names: Vec<String> = (0..n).map(|i| format!("p{i}")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let mut race = match built {
            None => Race::new(&refs, &mut Rng::new(seed)),
            Some(track) => Race::on_track(&refs, &mut Rng::new(seed), track),
        };
        let grid: Vec<String> = race.karts.iter().map(|k| k.id.clone()).collect();
        assert_eq!(grid, ids(&run["grid"]), "seed {seed} grid");
        let log = run["log"].as_array().expect("log");
        let frames = run["frames"].as_array().expect("frames");
        let (mut next_input, mut next_frame) = (0, 0);
        for t in 1..=ticks {
            while next_input < log.len() && log[next_input][0].as_u64() == Some(t) {
                let e = &log[next_input];
                let id = e[1].as_str().expect("id");
                if e[2].as_str() == Some("leave") {
                    race.remove(id);
                } else {
                    let stick = Intent::stick(f(&e[3]), f(&e[4]), false, e[5].as_u64() == Some(1))
                        .expect("stick");
                    race.apply(id, stick).expect("drive");
                }
                next_input += 1;
            }
            race.tick(0.05);
            let frame = &frames[next_frame];
            if frame["t"].as_u64() != Some(t) {
                continue;
            }
            let label = format!("seed {seed} tick {t}");
            close(race.time, f(&frame["time"]), 1e-9, &format!("{label} time"));
            assert_eq!(
                race.done,
                frame["done"].as_bool().expect("done"),
                "{label} done"
            );
            assert_eq!(
                race.finish_order,
                ids(&frame["finishOrder"]),
                "{label} finish order"
            );
            assert_eq!(
                race.first_finish,
                frame["firstFinish"].as_f64(),
                "{label} first finish"
            );
            let karts = frame["karts"].as_array().expect("karts");
            assert_eq!(race.karts.len(), karts.len(), "{label} kart count");
            for (k, want) in race.karts.iter().zip(karts) {
                let who = format!("{label} {}", k.id);
                assert_eq!(k.id, want[0].as_str().expect("id"), "{label} kart order");
                for (got, i, key) in [
                    (k.pos.x, 1, "x"),
                    (k.pos.z, 2, "z"),
                    (k.vel.x, 3, "vx"),
                    (k.vel.z, 4, "vz"),
                    (k.heading, 5, "heading"),
                ] {
                    close(got, f(&want[i]), 1e-7, &format!("{who} {key}"));
                }
                assert_eq!(
                    u64::from(k.lap),
                    want[6].as_u64().expect("lap"),
                    "{who} lap"
                );
                assert_eq!(
                    Some(k.next as u64),
                    want[7].as_u64(),
                    "{who} next checkpoint"
                );
                assert_eq!(k.finished, want[8].as_f64(), "{who} finished");
            }
            let view = race.view("p0");
            assert_eq!(
                view.ranking,
                ids(&frame["viewRanking"]),
                "{label} view ranking"
            );
            assert_eq!(race.ranking(), ids(&frame["ranking"]), "{label} ranking");
            assert_eq!(kart::scene(&view).hud, ids(&frame["hud"]), "{label} hud");
            next_frame += 1;
            if next_frame == frames.len() {
                break;
            }
        }
        assert_eq!(next_frame, frames.len(), "seed {seed}: all frames compared");
        assert_eq!(next_input, log.len(), "seed {seed}: every input replayed");

        let result = race.result();
        let want = &run["result"];
        assert_eq!(
            result.finished,
            want["finished"].as_bool().expect("finished"),
            "seed {seed} finished"
        );
        assert_eq!(result.winners, ids(&want["winners"]), "seed {seed} winners");
        assert_eq!(result.reason, want["reason"].as_str(), "seed {seed} reason");
        for (id, score) in &result.scores {
            close(
                *score,
                f(&want["scores"][id.as_str()]),
                0.0,
                &format!("seed {seed} score {id}"),
            );
        }
        let scene = kart::scene(&race.view("p0"));
        let want_scene = &run["scene"];
        assert_eq!(
            scene.prims.len(),
            usize::try_from(want_scene["prims"].as_u64().expect("prims")).expect("usize"),
            "seed {seed} prims"
        );
        for (i, (p, r)) in scene
            .prims
            .iter()
            .zip(want_scene["rot"].as_array().expect("rot"))
            .enumerate()
        {
            close(p.r, f(r), 0.0, &format!("seed {seed} prim {i} rotation"));
        }
        for (k, key) in ["x", "y", "z"].into_iter().enumerate() {
            close(
                scene.focus[k],
                f(&want_scene["focus"][key]),
                1e-9,
                &format!("seed {seed} focus {key}"),
            );
        }
        assert_eq!(scene.hud, ids(&want_scene["hud"]), "seed {seed} hud");
    }
}

#[test]
fn catalog_matches_the_typescript_registry() {
    use bridge_game_core::games::{CATALOG, Control};
    let want = load("catalog.json");
    let want = want.as_array().expect("array");
    assert_eq!(CATALOG.len(), want.len(), "ten games");
    for (g, w) in CATALOG.iter().zip(want) {
        assert_eq!(g.id, w["id"].as_str().expect("id"));
        assert_eq!(
            g.title,
            w["title"].as_str().expect("title"),
            "{} title",
            g.id
        );
        assert_eq!(
            Some(g.min_players as u64),
            w["minPlayers"].as_u64(),
            "{} min",
            g.id
        );
        assert_eq!(
            Some(g.max_players as u64),
            w["maxPlayers"].as_u64(),
            "{} max",
            g.id
        );
        assert_eq!(
            Some(u64::from(g.max_inputs_per_second)),
            w["maxInputsPerSecond"].as_u64(),
            "{} rate",
            g.id
        );
        assert_eq!(w["realtime"].as_bool(), Some(true), "{} realtime", g.id);
        let control = match g.control {
            Control::Stick => "stick",
            Control::Aim => "aim",
            Control::Drop => "drop",
        };
        assert_eq!(
            control,
            w["control"].as_str().expect("control"),
            "{} control",
            g.id
        );
    }
}

#[test]
fn every_game_runs_through_the_shared_dispatch() {
    use bridge_game_core::games::{CATALOG, Game, lookup};
    for info in &CATALOG {
        for n in [info.min_players, info.max_players] {
            let names: Vec<String> = (0..n).map(|i| format!("p{i}")).collect();
            let refs: Vec<&str> = names.iter().map(String::as_str).collect();
            let mut game = Game::new(info.id, &refs, 11).expect("start");
            assert_eq!(game.info().id, info.id);
            for _ in 0..200 {
                for id in &refs {
                    // Rejections (wrong turn, ball in motion) are part of normal play.
                    game.apply(id, Intent::stick(0.5, -1.0, false, false).expect("stick"))
                        .ok();
                }
                game.tick(0.05);
            }
            let scene = game.scene("p0");
            assert!(!scene.prims.is_empty(), "{} draws something", info.id);
            assert_eq!(scene.hud.len(), 3, "{} has a three-line HUD", info.id);
            let result = game.result();
            assert!(
                result
                    .scores
                    .iter()
                    .all(|(id, _)| refs.contains(&id.as_str())),
                "{} scores name players in the match",
                info.id
            );
        }
        let too_few: Vec<&str> = vec!["p0"; info.min_players - 1];
        assert_eq!(
            Game::new(info.id, &too_few, 1).err(),
            Some("bad_player_count"),
            "{} min",
            info.id
        );
        let names: Vec<String> = (0..=info.max_players).map(|i| format!("p{i}")).collect();
        let too_many: Vec<&str> = names.iter().map(String::as_str).collect();
        assert_eq!(
            Game::new(info.id, &too_many, 1).err(),
            Some("bad_player_count"),
            "{} max",
            info.id
        );
        assert!(lookup(info.id).is_some());
    }
    assert_eq!(
        Game::new("chess", &["a", "b"], 1).err(),
        Some("unknown_game")
    );
}

#[test]
fn dispatch_builds_the_same_state_as_the_module() {
    use bridge_game_core::games::Game;
    let refs = ["p0", "p1", "p2"];
    let Ok(Game::Parkour(via)) = Game::new("parkour-party", &refs, 19) else {
        panic!("parkour")
    };
    assert_eq!(via, Parkour::new(&refs, &mut Rng::new(19)));
    let Ok(Game::Pool(via)) = Game::new("eight-ball-pool", &refs[..2], 8) else {
        panic!("pool")
    };
    assert_eq!(via, Pool::new(["p0", "p1"], &mut Rng::new(8)));
    let Ok(Game::Tower(via)) = Game::new("tower-chaos", &refs, 4) else {
        panic!("tower")
    };
    assert_eq!(via.order, Tower::new(&refs, Rng::new(4)).order);
}

#[test]
fn the_social_world_matches() {
    let data = load("world.json");
    let list = |v: &Value| v.as_array().expect("array").clone();
    let segments = list(&data["segments"]);
    let mut open = 0;
    for s in &segments {
        let (from, to) = (Vec2::new(f(&s[0]), f(&s[1])), Vec2::new(f(&s[2]), f(&s[3])));
        let want = s[4].as_bool().expect("walkable");
        assert_eq!(world::walkable(from, to), want, "{s}");
        open += usize::from(want);
    }
    assert!(
        (200..segments.len() - 200).contains(&open),
        "one-sided cases: {open}"
    );
    for p in list(&data["places"]) {
        let at = v2(&p);
        assert_eq!(
            District::at(at).map(District::id),
            p["district"].as_str(),
            "{p}"
        );
        let visible = District::visible(at, f(&p["radius"]));
        let visible: Vec<_> = visible.into_iter().map(District::id).collect();
        assert_eq!(serde_json::json!(visible), p["visible"], "{p}");
        // A position outside the world is near nothing.
        let portal = world::portal_near(at).filter(|_| world::in_world(at));
        assert_eq!(portal.map(|t| t.game), p["portal"].as_str(), "{p}");
    }
    let portals = list(&data["portals"]);
    assert_eq!(portals.len(), world::PORTALS.len());
    for (want, got) in portals.iter().zip(world::PORTALS) {
        let got = serde_json::json!([got.game, got.x, got.z, world::PORTAL_RADIUS]);
        for i in 0..4 {
            assert!(
                want[i] == got[i] || f(&want[i]) == f(&got[i]),
                "{want} {got}"
            );
        }
    }
    for s in list(&data["scenery"]) {
        let district = District::ALL.into_iter().find(|d| d.id() == s["district"]);
        let got = world::district_prims(district.expect("district"), v2(&s));
        let want = list(&s["boxes"]);
        assert_eq!(got.len(), want.len(), "{}", s["district"]);
        for (g, w) in got.iter().zip(&want) {
            let numbers = g.p.iter().chain(&g.d).copied();
            for (i, n) in numbers.enumerate() {
                close(n, f(&w[i]), EPS, "box");
            }
            for (i, c) in g.c.iter().enumerate() {
                close(f64::from(*c), f(&w[6 + i]), 1e-6, "colour");
            }
        }
    }
}

/// A native client draws a game from the server's JSON exactly as the web client does.
#[test]
fn views_from_the_wire_give_the_same_picture() {
    use bridge_game_core::games::{CATALOG, View};
    let cases = load("views.json");
    let cases = cases.as_array().expect("array");
    for case in cases {
        let id = case["game"].as_str().expect("game");
        let view = View::from_wire(id, &case["view"]).unwrap_or_else(|e| panic!("{id}: {e}"));
        let scene = view.scene();
        assert_eq!(scene.hud, strings(&case["hud"]), "{id}");
        close(scene.zoom, f(&case["zoom"]), EPS, id);
        for (got, axis) in scene.focus.iter().zip(["x", "y", "z"]) {
            close(*got, f(&case["focus"][axis]), EPS, id);
        }
        let prims = case["prims"].as_array().expect("prims");
        assert_eq!(scene.prims.len(), prims.len(), "{id}");
        for (i, (got, want)) in scene.prims.iter().zip(prims).enumerate() {
            let label = format!("{id} prim {i}");
            let shape = match got.shape {
                Shape::Box => "box",
                Shape::Ball => "ball",
                Shape::Cyl => "cyl",
            };
            assert_eq!(shape, want[0], "{label}");
            let numbers = got.p.into_iter().chain(got.d);
            for (k, n) in numbers.enumerate() {
                close(n, f(&want[k + 1]), 1e-7, &label);
            }
            for (k, c) in got.c.into_iter().enumerate() {
                close(f64::from(c), f(&want[k + 7]), 1e-6, &label);
            }
            close(got.r, f(&want[10]), 1e-7, &label);
        }
        let broken = serde_json::json!({ "viewer": 1 });
        assert!(View::from_wire(id, &broken).is_err(), "{id}");
    }
    for info in &CATALOG {
        assert!(cases.iter().any(|c| c["game"] == info.id), "{}", info.id);
    }
    assert!(View::from_wire("chess", &cases[0]["view"]).is_err());
}

#[test]
fn a_free_place_for_the_cue_ball_is_legal() {
    use bridge_game_core::pool::{View, ViewBall, free_spot, place_intent};
    let ball = |n, x, z| ViewBall { n, x, z };
    let mut view = View {
        players: vec!["a".into(), "b".into()],
        shooter: "a".into(),
        groups: vec![],
        ball_in_hand: true,
        moving: false,
        event: String::new(),
        viewer: "a".into(),
        balls: vec![ball(0, 5.0, 5.0)],
    };
    assert_eq!(free_spot(&view), Some(Vec2::new(5.0, 5.0)));
    view.balls
        .extend((1..8).map(|n| ball(n, 5.0, 1.0 + f64::from(n))));
    let at = free_spot(&view).expect("a free place");
    assert!(
        view.balls[1..]
            .iter()
            .all(|b| Vec2::new(b.x, b.z).dist(at) > 0.54)
    );
    assert!(place_intent(at.x, at.z).is_ok());
    view.viewer = "b".into();
    assert_eq!(free_spot(&view), None);
}
