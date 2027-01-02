//! The Rust game core as the authority of a game server (ADR-0019).
//!
//! A game server keeps identity, seats, clocks and rate limits (`match.ts`); a game module
//! only parses inputs, applies them, steps time and says what each player sees. This crate is
//! that module for all ten games, in the wire shapes of `activities/games/*.ts`, so the
//! server can run either and compare them (`SOCIAL_GAMES_ENGINE=shadow`) before the
//! TypeScript rules are retired. [`door`] exports it to WebAssembly.

pub mod door;

use bridge_game_core::games::{Game, View, lookup};
use bridge_game_core::kit::{Box2, Vec2, round4};
use bridge_game_core::protocol::{Intent, Outcome};
use bridge_game_core::tower_physics::TowerPhysics;
use bridge_game_core::{dodgeball, escape, football, golf, hideseek, kart, lastone, parkour, pool};
use serde_json::{Map, Value, json};

/// `exactKeys` in kit.ts: an object (not an array) with exactly these keys.
fn exact<'a>(raw: &'a Value, keys: &[&str]) -> Option<&'a Map<String, Value>> {
    let map = raw.as_object()?;
    (map.len() == keys.len() && keys.iter().all(|k| map.contains_key(*k))).then_some(map)
}

/// `finiteIn` in kit.ts; JSON numbers are always finite.
fn number_in(v: &Value, lo: f64, hi: f64) -> Option<f64> {
    v.as_f64().filter(|x| x.is_finite() && *x >= lo && *x <= hi)
}

fn kind(map: &Map<String, Value>) -> Option<&str> {
    map.get("kind").and_then(Value::as_str)
}

/// `parseStick` in kit.ts.
fn stick(raw: &Value) -> Option<Intent> {
    let m = exact(raw, &["kind", "x", "z", "jump", "action"])?;
    if kind(m)? != "stick" {
        return None;
    }
    let x = number_in(&m["x"], -1.0, 1.0)?;
    let z = number_in(&m["z"], -1.0, 1.0)?;
    let jump = m["jump"].as_bool()?;
    let action = m["action"].as_bool()?;
    Intent::stick(x, z, jump, action).ok()
}

/// The `shot` branch of golf and pool.
fn shot(raw: &Value) -> Option<Intent> {
    let m = exact(raw, &["kind", "angle", "power"])?;
    if kind(m)? != "shot" {
        return None;
    }
    let four_pi = std::f64::consts::PI * 4.0;
    Intent::shot(
        number_in(&m["angle"], -four_pi, four_pi)?,
        number_in(&m["power"], 0.02, 1.0)?,
    )
    .ok()
}

/// `parseInput` of the game `id`: the strict reading of what a client sent, or nothing.
pub fn parse_input(id: &str, raw: &Value) -> Option<Intent> {
    match id {
        "mini-golf" => shot(raw),
        "eight-ball-pool" => shot(raw).or_else(|| {
            let m = exact(raw, &["kind", "x", "z"])?;
            if kind(m)? != "place" {
                return None;
            }
            let x = number_in(&m["x"], 0.0, pool::TABLE_W)?;
            let z = number_in(&m["z"], 0.0, pool::TABLE_D)?;
            pool::place_intent(x, z).ok()
        }),
        "tower-chaos" => {
            let m = exact(raw, &["kind"])?;
            (kind(m)? == "drop").then_some(Intent::Drop)
        }
        "escape-room" => stick(raw).or_else(|| {
            let m = exact(raw, &["kind", "target", "code"])?;
            if kind(m)? != "interact" {
                return None;
            }
            let target = m["target"].as_str()?;
            let code = match &m["code"] {
                Value::Null => None,
                Value::String(c) => Some(c.as_str()),
                _ => return None,
            };
            Intent::interact(target, code).ok()
        }),
        _ if lookup(id).is_some() => stick(raw),
        _ => None,
    }
}

fn name_of(v: &Value) -> Option<String> {
    v.as_str().map(str::to_owned)
}

fn point(v: &Value) -> Option<Vec2> {
    let m = exact(v, &["x", "z"])?;
    Some(Vec2::new(m["x"].as_f64()?, m["z"].as_f64()?))
}

fn part(v: &Value, keys: &[&str]) -> Option<Box2> {
    let m = exact(v, keys)?;
    Some(Box2 {
        x: m["x"].as_f64()?,
        z: m["z"].as_f64()?,
        w: m["w"].as_f64()?,
        d: m["d"].as_f64()?,
    })
}

/// One hole as `parseHole` in golf.ts reads it; the limits are [`golf::check_hole`]'s.
fn hole(v: &Value) -> Option<golf::Hole> {
    let m = exact(
        v,
        &["name", "w", "d", "par", "tee", "cup", "walls", "slopes"],
    )?;
    let par = m["par"]
        .as_f64()
        .filter(|p| p.fract() == 0.0 && (0.0..=f64::from(u32::MAX)).contains(p))?;
    let walls = m["walls"].as_array()?;
    let slopes = m["slopes"].as_array()?;
    if walls.len() > golf::limits::WALLS || slopes.len() > golf::limits::SLOPES {
        return None;
    }
    Some(golf::Hole {
        name: name_of(&m["name"])?.into(),
        w: m["w"].as_f64()?,
        d: m["d"].as_f64()?,
        par: par as u32,
        tee: point(&m["tee"])?,
        cup: point(&m["cup"])?,
        walls: walls
            .iter()
            .map(|w| part(w, &["x", "z", "w", "d"]))
            .collect::<Option<Vec<_>>>()?
            .into(),
        slopes: slopes
            .iter()
            .map(|s| {
                let area = part(s, &["x", "z", "w", "d", "ax", "az"])?;
                Some(golf::Slope {
                    area,
                    ax: s["ax"].as_f64()?,
                    az: s["az"].as_f64()?,
                })
            })
            .collect::<Option<Vec<_>>>()?
            .into(),
    })
}

/// `parseSetup` of the game, as strictly as `parseCourse` in golf.ts reads a course; `None` for a game with no
/// choices and for anything that is not one.
pub fn parse_course(raw: &Value) -> Option<golf::Course> {
    let m = exact(raw, &["course"])?;
    let c = exact(&m["course"], &["name", "holes"])?;
    let holes = c["holes"].as_array()?;
    if holes.is_empty() || holes.len() > golf::limits::HOLES {
        return None;
    }
    let holes = holes.iter().map(hole).collect::<Option<Vec<_>>>()?;
    golf::check_course(c["name"].as_str()?, holes).ok()
}

/// One platform as `parsePlatform` in parkour.ts reads it: every key there, `move` null or how it goes.
fn platform(v: &Value) -> Option<parkour::Platform> {
    let m = exact(v, &["x", "z", "w", "d", "top", "move", "kind"])?;
    let motion = match &m["move"] {
        Value::Null => None,
        raw => {
            let mv = exact(raw, &["axis", "amp", "period"])?;
            Some(parkour::WireMotion {
                axis: mv["axis"].as_str()?.to_owned(),
                amp: mv["amp"].as_f64()?,
                period: mv["period"].as_f64()?,
            })
        }
    };
    parkour::WirePlatform {
        x: m["x"].as_f64()?,
        z: m["z"].as_f64()?,
        w: m["w"].as_f64()?,
        d: m["d"].as_f64()?,
        top: m["top"].as_f64()?,
        motion,
        kind: m["kind"].as_str()?.to_owned(),
    }
    .platform()
}

/// `parseSetup` of Parkour Party, as strictly as `parseParkourCourse` in parkour.ts reads a course.
pub fn parse_parkour_course(raw: &Value) -> Option<parkour::Course> {
    let m = exact(raw, &["course"])?;
    let c = exact(&m["course"], &["name", "platforms"])?;
    let platforms = c["platforms"].as_array()?;
    if platforms.len() < 2 || platforms.len() > parkour::limits::PLATFORMS {
        return None;
    }
    let platforms = platforms.iter().map(platform).collect::<Option<Vec<_>>>()?;
    parkour::check_course(c["name"].as_str()?, platforms).ok()
}

/// `parseSetup` of Mini Kart Racing, as strictly as `parseKartTrack` in kart.ts reads a track.
pub fn parse_kart_track(raw: &Value) -> Option<kart::Track> {
    let m = exact(raw, &["course"])?;
    let c = exact(&m["course"], &["name", "points"])?;
    let points = c["points"].as_array()?;
    if points.len() > kart::limits::POINTS {
        return None;
    }
    let points = points
        .iter()
        .map(|p| {
            let p = exact(p, &["x", "z"])?;
            Some(bridge_game_core::kit::Vec2::new(
                p["x"].as_f64()?,
                p["z"].as_f64()?,
            ))
        })
        .collect::<Option<Vec<_>>>()?;
    kart::check_track(c["name"].as_str()?, points).ok()
}

/// `parseSetup` of Last One Standing, as strictly as `parseLastOneFloor` in lastone.ts reads a floor.
pub fn parse_last_one_floor(raw: &Value) -> Option<lastone::Floor> {
    let m = exact(raw, &["course"])?;
    let c = exact(&m["course"], &["name", "rows"])?;
    let rows = c["rows"].as_array()?;
    if rows.len() > lastone::GRID_MAX {
        return None;
    }
    let rows = rows
        .iter()
        .map(|r| r.as_str().map(str::to_owned))
        .collect::<Option<Vec<_>>>()?;
    lastone::check_floor(c["name"].as_str()?, rows).ok()
}

/// `parseSetup` of Hide & Seek, as strictly as `parseHideSeekMaze` in hideseek.ts reads a maze: one
/// seeker, one hiders' place and up to twenty-four walls, in any order.
pub fn parse_hide_seek_maze(raw: &Value) -> Option<hideseek::Maze> {
    let m = exact(raw, &["course"])?;
    let c = exact(&m["course"], &["name", "pieces"])?;
    let pieces = c["pieces"].as_array()?;
    if pieces.len() > hideseek::limits::WALLS + 2 {
        return None;
    }
    let (mut walls, mut seeker, mut hiders) = (Vec::new(), None, None);
    for piece in pieces {
        if let Some(w) = exact(piece, &["kind", "x", "z", "w", "d"]).filter(|w| w["kind"] == "wall")
        {
            walls.push(Box2 {
                x: w["x"].as_f64()?,
                z: w["z"].as_f64()?,
                w: w["w"].as_f64()?,
                d: w["d"].as_f64()?,
            });
            continue;
        }
        let p = exact(piece, &["kind", "x", "z"])?;
        let at = Some(Vec2::new(p["x"].as_f64()?, p["z"].as_f64()?));
        let slot = match p["kind"].as_str()? {
            "seeker" => &mut seeker,
            "hiders" => &mut hiders,
            _ => return None,
        };
        if slot.is_some() {
            return None;
        }
        *slot = at;
    }
    hideseek::check_maze(c["name"].as_str()?, walls, seeker?, hiders?).ok()
}

/// `parseSetup` of Mini Football, as strictly as `parseFootballPitch` in football.ts reads a pitch.
pub fn parse_football_pitch(raw: &Value) -> Option<football::BuiltPitch> {
    let m = exact(raw, &["course"])?;
    let c = exact(&m["course"], &["name", "pitch"])?;
    let [length, width, goal] = c["pitch"].as_array()?.as_slice() else {
        return None;
    };
    football::check_pitch(
        c["name"].as_str()?,
        [length.as_f64()?, width.as_f64()?, goal.as_f64()?],
    )
    .ok()
}

/// `parseSetup` of Dodgeball Arena, as strictly as `parseDodgeCourt` in dodgeball.ts reads a court.
pub fn parse_dodge_court(raw: &Value) -> Option<dodgeball::BuiltCourt> {
    let m = exact(raw, &["course"])?;
    let c = exact(&m["course"], &["name", "court"])?;
    let [length, width, balls] = c["court"].as_array()?.as_slice() else {
        return None;
    };
    dodgeball::check_court(
        c["name"].as_str()?,
        [length.as_f64()?, width.as_f64()?, balls.as_f64()?],
    )
    .ok()
}

/// A maze in the wire shape of `toJSON` in hideseek.ts: the seeker, the hiders, then the walls.
pub fn wire_maze(maze: &hideseek::Maze) -> Value {
    let (s, h) = (maze.seeker(), maze.hiders());
    let mut pieces = vec![
        json!({"kind": "seeker", "x": s.x, "z": s.z}),
        json!({"kind": "hiders", "x": h.x, "z": h.z}),
    ];
    pieces.extend(
        maze.walls()
            .iter()
            .map(|w| json!({"kind": "wall", "x": w.x, "z": w.z, "w": w.w, "d": w.d})),
    );
    json!({"name": maze.name(), "pieces": pieces})
}

fn wire_points(points: impl IntoIterator<Item = (f64, f64)>) -> Vec<Value> {
    points
        .into_iter()
        .map(|(x, z)| json!({"x": x, "z": z}))
        .collect()
}

fn wire_platform(p: &parkour::WirePlatform) -> Value {
    json!({
        "x": p.x, "z": p.z, "w": p.w, "d": p.d, "top": p.top,
        "move": p.motion.as_ref().map(|m| json!({"axis": m.axis, "amp": m.amp, "period": m.period})),
        "kind": p.kind,
    })
}

fn wire_hole(h: &golf::Hole) -> Value {
    json!({
        "name": h.name, "w": h.w, "d": h.d, "par": h.par,
        "tee": {"x": h.tee.x, "z": h.tee.z}, "cup": {"x": h.cup.x, "z": h.cup.z},
        "walls": h.walls.iter().map(|b| json!({"x": b.x, "z": b.z, "w": b.w, "d": b.d})).collect::<Vec<_>>(),
        "slopes": h.slopes.iter().map(|s| json!({"x": s.area.x, "z": s.area.z, "w": s.area.w, "d": s.area.d, "ax": s.ax, "az": s.az})).collect::<Vec<_>>(),
    })
}

fn record<T: Into<Value>>(entries: impl IntoIterator<Item = (String, T)>) -> Value {
    Value::Object(entries.into_iter().map(|(k, v)| (k, v.into())).collect())
}

/// A view in the wire shape of the TypeScript `view()`. A tower of bodies adds `y` and `a` to its blocks.
pub fn wire_view(view: View) -> Value {
    match view {
        View::Golf(v) => {
            let hole = match &v.course {
                Some(c) => &c.shape,
                None => &golf::HOLES[v.hole.min(golf::HOLES.len() - 1)],
            };
            let mut view = json!({
                "hole": v.hole, "holeName": hole.name, "par": hole.par, "turn": v.turn, "moving": v.moving,
                "event": v.event, "order": v.order, "totals": record(v.totals), "viewer": v.viewer,
                "balls": v.balls.iter().map(|b| json!({"id": b.id, "x": b.x, "z": b.z, "holed": b.holed, "strokes": b.strokes})).collect::<Vec<_>>(),
            });
            if let Some(c) = &v.course {
                view["course"] =
                    json!({"name": c.name, "count": c.count, "shape": wire_hole(&c.shape)});
            }
            view
        }
        View::Pool(v) => json!({
            "players": v.players, "shooter": v.shooter,
            "groups": record(v.groups.into_iter().map(|(p, g)| (p, g.map(|g| g.as_str())))),
            "ballInHand": v.ball_in_hand, "moving": v.moving, "event": v.event, "viewer": v.viewer,
            "balls": v.balls.iter().map(|b| json!({"n": b.n, "x": b.x, "z": b.z})).collect::<Vec<_>>(),
        }),
        View::Tower(v) => json!({
            "order": v.order, "turn": v.turn,
            "lives": record(v.order.iter().cloned().zip(v.lives.iter().copied())),
            "placed": record(v.order.iter().cloned().zip(v.placed.iter().copied())),
            "viewer": v.viewer, "event": v.event, "crane": v.crane, "nextWidth": v.next_width, "timeLeft": v.time_left,
            "stack": v.stack.iter().map(|b| {
                let mut block = json!({"x": round4(b.x), "w": round4(b.w), "owner": b.owner});
                if let (Some(y), Some(a)) = (b.y, b.a) {
                    block["y"] = json!(y);
                    block["a"] = json!(a);
                }
                block
            }).collect::<Vec<_>>(),
            "falling": v.falling.map(|f| {
                let mut block = json!({"x": f.x, "y": f.y, "w": f.w, "owner": f.owner});
                if let Some(a) = f.a {
                    block["a"] = json!(a);
                }
                block
            }),
        }),
        View::Kart(v) => {
            let mut view = json!({
                "viewer": v.viewer, "time": v.time, "laps": kart::LAPS, "ranking": v.ranking,
                "karts": v.karts.iter().map(|k| json!({"id": k.id, "x": k.x, "z": k.z, "h": k.h, "lap": k.lap, "finished": k.finished, "speed": k.speed})).collect::<Vec<_>>(),
            });
            if let Some(c) = &v.course {
                view["course"] = json!({"name": c.name, "points": wire_points(c.points.iter().map(|p| (p.x, p.z)))});
            }
            view
        }
        View::Parkour(v) => {
            let mut view = json!({
                "viewer": v.viewer, "time": v.time, "podium": v.podium,
                "runners": v.runners.iter().map(|r| json!({"id": r.id, "x": r.x, "y": r.y, "z": r.z, "f": r.f, "cp": r.cp, "falls": r.falls, "finished": r.finished})).collect::<Vec<_>>(),
            });
            if let Some(c) = &v.course {
                view["course"] = json!({"name": c.name, "platforms": c.platforms.iter().map(wire_platform).collect::<Vec<_>>()});
            }
            view
        }
        View::Football(v) => {
            let mut out = json!({
                "viewer": v.viewer, "score": v.score, "clock": v.clock, "limit": football::MATCH_SECONDS, "event": v.event,
                "pause": v.pause, "ball": {"x": v.ball.x, "z": v.ball.z},
                "players": v.players.iter().map(|p| json!({"id": p.id, "team": p.team, "x": p.x, "z": p.z, "f": p.f, "goals": p.goals})).collect::<Vec<_>>(),
            });
            if let Some(c) = &v.course {
                out["course"] = json!({"name": c.name, "pitch": c.pitch});
            }
            out
        }
        View::HideSeek(v) => {
            let mut out = json!({
                "viewer": v.viewer, "time": v.time, "hideSeconds": hideseek::HIDE_SECONDS, "seekSeconds": hideseek::SEEK_SECONDS,
                "event": v.event, "hidersLeft": v.hiders_left,
                "players": v.players.iter().map(|p| json!({"id": p.id, "seeker": p.seeker, "x": p.x, "z": p.z, "f": p.f})).collect::<Vec<_>>(),
            });
            if let Some(c) = &v.course {
                out["course"] = json!({
                    "name": c.name,
                    "walls": c.walls.iter().map(|w| json!({"x": w.x, "z": w.z, "w": w.w, "d": w.d})).collect::<Vec<_>>(),
                });
            }
            out
        }
        View::Dodgeball(v) => {
            let mut out = json!({
                "viewer": v.viewer, "time": v.time, "limit": dodgeball::TIME_LIMIT, "event": v.event, "alive": v.alive,
                "players": v.players.iter().map(|p| json!({"id": p.id, "team": p.team, "out": p.out, "x": p.x, "z": p.z, "f": p.f, "holding": p.holding})).collect::<Vec<_>>(),
                "balls": v.balls.iter().map(|b| json!({"x": b.x, "z": b.z, "live": b.live, "held": b.held})).collect::<Vec<_>>(),
            });
            if let Some(c) = &v.court {
                out["court"] = json!({"name": c.name, "court": c.court});
            }
            out
        }
        View::Escape(v) => json!({
            "viewer": v.viewer, "time": v.time, "limit": escape::TIME_LIMIT, "innerOpen": v.inner_open, "exitOpen": v.exit_open,
            "levers": v.levers, "cooldown": v.cooldown, "event": v.event, "clues": v.clues, "plates": v.plates,
            "players": v.players.iter().map(|p| json!({"id": p.id, "x": p.x, "z": p.z, "f": p.f})).collect::<Vec<_>>(),
        }),
        View::LastOne(v) => {
            let mut out = json!({
                "viewer": v.viewer, "time": v.time, "limit": lastone::TIME_LIMIT, "event": v.event, "tiles": v.tiles,
                "players": v.players.iter().map(|p| json!({"id": p.id, "x": p.x, "y": p.y, "z": p.z, "f": p.f, "out": p.out})).collect::<Vec<_>>(),
            });
            if let Some(c) = &v.course {
                out["course"] = json!({"name": c.name});
            }
            out
        }
    }
}

/// `GameResult` of match.ts; `reason` only when there is one.
pub fn wire_result(o: &Outcome) -> Value {
    let mut v = json!({
        "finished": o.finished,
        "winners": o.winners,
        "scores": record(o.scores.iter().cloned()),
    });
    if let Some(reason) = o.reason {
        v["reason"] = Value::from(reason);
    }
    v
}

/// The rules of one match: a game of the core, or Tower Chaos with rigid bodies (ADR-0019 point 5).
#[derive(Debug)]
enum Play {
    Core(Box<Game>),
    Tower(Box<TowerPhysics>),
}

/// One game on the server: what `GameModule` asks of it.
#[derive(Debug)]
pub struct Rules {
    id: &'static str,
    play: Play,
}

impl Rules {
    pub fn new(id: &str, players: &[&str], seed: u32) -> Result<Rules, &'static str> {
        Self::with_setup(id, players, seed, None)
    }

    /// `setup` is the host's choice as `parseSetup` reads it: a community's course, for mini golf, Parkour Party,
    /// Mini Kart Racing, Mini Football, Dodgeball Arena, Hide & Seek and Last One Standing.
    pub fn with_setup(
        id: &str,
        players: &[&str],
        seed: u32,
        setup: Option<&Value>,
    ) -> Result<Rules, &'static str> {
        let game = match setup {
            None => Game::new(id, players, seed)?,
            Some(raw) if id == "mini-golf" => {
                Game::golf_on_course(players, seed, parse_course(raw).ok_or("invalid_setup")?)?
            }
            Some(raw) if id == "parkour-party" => Game::parkour_on_course(
                players,
                seed,
                parse_parkour_course(raw).ok_or("invalid_setup")?,
            )?,
            Some(raw) if id == "mini-kart-racing" => {
                Game::kart_on_track(players, seed, parse_kart_track(raw).ok_or("invalid_setup")?)?
            }
            Some(raw) if id == "dodgeball-arena" => Game::dodgeball_on_court(
                players,
                seed,
                parse_dodge_court(raw).ok_or("invalid_setup")?,
            )?,
            Some(raw) if id == "mini-football" => Game::football_on_pitch(
                players,
                seed,
                parse_football_pitch(raw).ok_or("invalid_setup")?,
            )?,
            Some(raw) if id == "hide-and-seek" => Game::hide_seek_in_maze(
                players,
                seed,
                parse_hide_seek_maze(raw).ok_or("invalid_setup")?,
            )?,
            Some(raw) if id == "last-one-standing" => Game::last_one_on_floor(
                players,
                seed,
                parse_last_one_floor(raw).ok_or("invalid_setup")?,
            )?,
            Some(_) => return Err("invalid_setup"),
        };
        let id = game.info().id;
        let play = match game {
            // Same order and widths from the same seed; only landing and collapse are bodies.
            Game::Tower(rules) => Play::Tower(Box::new(TowerPhysics::new(rules))),
            other => Play::Core(Box::new(other)),
        };
        Ok(Rules { id, play })
    }

    pub fn id(&self) -> &'static str {
        self.id
    }

    /// `Err(None)` when the input is not one this game reads, `Err(Some(code))` when the rules refuse it.
    pub fn apply(&mut self, player: &str, raw: &Value) -> Result<(), Option<&'static str>> {
        let intent = parse_input(self.id, raw).ok_or(None)?;
        match &mut self.play {
            Play::Core(g) => g.apply(player, intent),
            Play::Tower(t) => t.apply(player, intent),
        }
        .map_err(Some)
    }

    pub fn tick(&mut self, dt: f64) {
        match &mut self.play {
            Play::Core(g) => g.tick(dt),
            Play::Tower(t) => t.tick(dt),
        }
    }

    pub fn remove(&mut self, player: &str) {
        match &mut self.play {
            Play::Core(g) => g.remove(player),
            Play::Tower(t) => t.remove(player),
        }
    }

    pub fn result(&self) -> Value {
        wire_result(&match &self.play {
            Play::Core(g) => g.result(),
            Play::Tower(t) => t.result(),
        })
    }

    pub fn view(&self, viewer: &str) -> Value {
        match &self.play {
            Play::Core(g) => wire_view(g.view(viewer)),
            Play::Tower(t) => wire_view(View::Tower(t.view(viewer))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Two JSON values alike, numbers compared as numbers (`18` and `18.0`).
    fn alike(a: &Value, b: &Value) -> bool {
        match (a, b) {
            (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
            (Value::Array(x), Value::Array(y)) => {
                x.len() == y.len() && x.iter().zip(y).all(|(x, y)| alike(x, y))
            }
            (Value::Object(x), Value::Object(y)) => {
                x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| alike(v, w)))
            }
            _ => a == b,
        }
    }

    #[test]
    fn courses_are_read_as_strictly_as_in_typescript() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../bridge-game-core/vectors/golf-courses.json"
        ))
        .expect("vectors");
        for (i, case) in cases.as_array().expect("cases").iter().enumerate() {
            let read = parse_course(&json!({"course": case["raw"]}));
            match (&read, &case["course"]) {
                (None, Value::Null) => {}
                (Some(course), want) => {
                    let got = json!({"name": course.name(), "holes": course.holes().iter().map(wire_hole).collect::<Vec<_>>()});
                    assert!(alike(&got, want), "case {i}: {got} is not {want}");
                }
                (None, want) => panic!("case {i}: refused, but TypeScript reads {want}"),
            }
        }
        assert!(parse_course(&json!({"course": cases[0]["raw"], "more": 1})).is_none());
    }

    #[test]
    fn parkour_courses_are_read_as_strictly_as_in_typescript() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../bridge-game-core/vectors/parkour-courses.json"
        ))
        .expect("vectors");
        for (i, case) in cases.as_array().expect("cases").iter().enumerate() {
            let read = parse_parkour_course(&json!({"course": case["raw"]}));
            match (&read, &case["course"]) {
                (None, Value::Null) => {}
                (Some(course), want) => {
                    let platforms: Vec<Value> = course
                        .platforms()
                        .iter()
                        .map(|p| wire_platform(&parkour::WirePlatform::of(p)))
                        .collect();
                    let got = json!({"name": course.name(), "platforms": platforms});
                    assert!(alike(&got, want), "case {i}: {got} is not {want}");
                }
                (None, want) => panic!("case {i}: refused, but TypeScript reads {want}"),
            }
        }
    }

    #[test]
    fn kart_tracks_are_read_as_strictly_as_in_typescript() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../bridge-game-core/vectors/kart-tracks.json"
        ))
        .expect("vectors");
        for (i, case) in cases.as_array().expect("cases").iter().enumerate() {
            let read = parse_kart_track(&json!({"course": case["raw"]}));
            match (&read, &case["course"]) {
                (None, Value::Null) => {}
                (Some(track), want) => {
                    let points = wire_points(track.points().iter().map(|p| (p.x, p.z)));
                    let got = json!({"name": track.name(), "points": points});
                    assert!(alike(&got, want), "case {i}: {got} is not {want}");
                }
                (None, want) => panic!("case {i}: refused, but TypeScript reads {want}"),
            }
        }
        assert!(parse_kart_track(&json!({"course": cases[0]["raw"], "more": 1})).is_none());
    }

    #[test]
    fn mini_kart_racing_takes_a_track_and_its_view_carries_it() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../bridge-game-core/vectors/kart-tracks.json"
        ))
        .expect("vectors");
        let setup = json!({"course": cases[0]["raw"]});
        let rules =
            Rules::with_setup("mini-kart-racing", &["a", "b"], 3, Some(&setup)).expect("a track");
        let view = rules.view("a");
        assert_eq!(view["course"]["name"], "Harbour Square");
        assert!(alike(&view["course"]["points"], &cases[0]["raw"]["points"]));
        assert_eq!(
            Rules::with_setup(
                "mini-kart-racing",
                &["a", "b"],
                3,
                Some(&json!({"course": cases[3]["raw"]}))
            )
            .err(),
            Some("invalid_setup")
        );
        assert!(
            Rules::new("mini-kart-racing", &["a", "b"], 3)
                .expect("kart")
                .view("a")
                .get("course")
                .is_none()
        );
    }

    #[test]
    fn dodgeball_courts_are_read_as_strictly_as_in_typescript() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../bridge-game-core/vectors/dodgeball-courts.json"
        ))
        .expect("vectors");
        for (i, case) in cases.as_array().expect("cases").iter().enumerate() {
            let read = parse_dodge_court(&json!({"course": case["raw"]}));
            match (&read, &case["course"]) {
                (None, Value::Null) => {}
                (Some(court), want) => {
                    let got = json!({"name": court.name(), "court": court.measures()});
                    assert!(alike(&got, want), "case {i}: {got} is not {want}");
                }
                (None, want) => panic!("case {i}: refused, but TypeScript reads {want}"),
            }
        }
        assert!(parse_dodge_court(&json!({"course": cases[0]["raw"], "more": 1})).is_none());
        let setup = json!({"course": cases[0]["raw"]});
        let rules =
            Rules::with_setup("dodgeball-arena", &["a", "b"], 3, Some(&setup)).expect("a court");
        let view = rules.view("a");
        assert_eq!(view["court"]["name"], "Gym");
        assert!(alike(&view["court"]["court"], &cases[0]["raw"]["court"]));
        assert_eq!(view["balls"].as_array().map(Vec::len), Some(1));
        let refused = json!({"course": cases[3]["raw"]});
        assert_eq!(
            Rules::with_setup("dodgeball-arena", &["a", "b"], 3, Some(&refused)).err(),
            Some("invalid_setup")
        );
        assert!(
            Rules::new("dodgeball-arena", &["a", "b"], 3)
                .expect("dodgeball")
                .view("a")
                .get("court")
                .is_none()
        );
    }

    #[test]
    fn football_pitches_are_read_as_strictly_as_in_typescript() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../bridge-game-core/vectors/football-pitches.json"
        ))
        .expect("vectors");
        for (i, case) in cases.as_array().expect("cases").iter().enumerate() {
            let read = parse_football_pitch(&json!({"course": case["raw"]}));
            match (&read, &case["course"]) {
                (None, Value::Null) => {}
                (Some(pitch), want) => {
                    let got = json!({"name": pitch.name(), "pitch": pitch.measures()});
                    assert!(alike(&got, want), "case {i}: {got} is not {want}");
                }
                (None, want) => panic!("case {i}: refused, but TypeScript reads {want}"),
            }
        }
        assert!(parse_football_pitch(&json!({"course": cases[0]["raw"], "more": 1})).is_none());
        let setup = json!({"course": cases[0]["raw"]});
        let rules =
            Rules::with_setup("mini-football", &["a", "b"], 3, Some(&setup)).expect("a pitch");
        let view = rules.view("a");
        assert_eq!(view["course"]["name"], "Backyard");
        assert!(alike(&view["course"]["pitch"], &cases[0]["raw"]["pitch"]));
        let refused = json!({"course": cases[3]["raw"]});
        assert_eq!(
            Rules::with_setup("mini-football", &["a", "b"], 3, Some(&refused)).err(),
            Some("invalid_setup")
        );
        assert!(
            Rules::new("mini-football", &["a", "b"], 3)
                .expect("football")
                .view("a")
                .get("course")
                .is_none()
        );
    }

    #[test]
    fn hide_seek_mazes_are_read_as_strictly_as_in_typescript() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../bridge-game-core/vectors/hideseek-mazes.json"
        ))
        .expect("vectors");
        for (i, case) in cases.as_array().expect("cases").iter().enumerate() {
            let read = parse_hide_seek_maze(&json!({"course": case["raw"]}));
            match (&read, &case["course"]) {
                (None, Value::Null) => {}
                (Some(maze), want) => {
                    let got = wire_maze(maze);
                    assert!(alike(&got, want), "case {i}: {got} is not {want}");
                }
                (None, want) => panic!("case {i}: refused, but TypeScript reads {want}"),
            }
        }
        assert!(parse_hide_seek_maze(&json!({"course": cases[0]["raw"], "more": 1})).is_none());
        let setup = json!({"course": cases[0]["raw"]});
        let rules =
            Rules::with_setup("hide-and-seek", &["a", "b", "c"], 3, Some(&setup)).expect("a maze");
        let view = rules.view("a");
        assert_eq!(view["course"]["name"], "Courtyard");
        let walls: Vec<Value> = cases[0]["raw"]["pieces"]
            .as_array()
            .expect("pieces")
            .iter()
            .filter(|p| p["kind"] == "wall")
            .map(|p| json!({"x": p["x"], "z": p["z"], "w": p["w"], "d": p["d"]}))
            .collect();
        assert!(alike(&view["course"]["walls"], &Value::Array(walls)));
        let refused = json!({"course": cases[4]["raw"]});
        assert_eq!(
            Rules::with_setup("hide-and-seek", &["a", "b", "c"], 3, Some(&refused)).err(),
            Some("invalid_setup")
        );
        assert!(
            Rules::new("hide-and-seek", &["a", "b", "c"], 3)
                .expect("hide and seek")
                .view("a")
                .get("course")
                .is_none()
        );
    }

    #[test]
    fn last_one_floors_are_read_as_strictly_as_in_typescript() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../bridge-game-core/vectors/lastone-floors.json"
        ))
        .expect("vectors");
        for (i, case) in cases.as_array().expect("cases").iter().enumerate() {
            let read = parse_last_one_floor(&json!({"course": case["raw"]}));
            match (&read, &case["course"]) {
                (None, Value::Null) => {}
                (Some(floor), want) => {
                    let got = json!({"name": floor.name(), "rows": floor.rows()});
                    assert_eq!(&got, want, "case {i}");
                }
                (None, want) => panic!("case {i}: refused, but TypeScript reads {want}"),
            }
        }
        assert!(parse_last_one_floor(&json!({"course": cases[0]["raw"], "more": 1})).is_none());
    }

    #[test]
    fn last_one_standing_takes_a_floor_and_its_view_names_it() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../bridge-game-core/vectors/lastone-floors.json"
        ))
        .expect("vectors");
        let setup = json!({"course": cases[0]["raw"]});
        let rules =
            Rules::with_setup("last-one-standing", &["a", "b"], 3, Some(&setup)).expect("a floor");
        let view = rules.view("a");
        assert_eq!(view["course"]["name"], "Crossroads");
        let gaps = view["tiles"]
            .as_array()
            .expect("tiles")
            .iter()
            .filter(|t| t.as_f64() == Some(-1.0))
            .count();
        assert_eq!(gaps, 64);
        let refused = json!({"course": cases[4]["raw"]});
        assert_eq!(
            Rules::with_setup("last-one-standing", &["a", "b"], 3, Some(&refused)).err(),
            Some("invalid_setup")
        );
        assert!(
            Rules::new("last-one-standing", &["a", "b"], 3)
                .expect("last one")
                .view("a")
                .get("course")
                .is_none()
        );
    }

    #[test]
    fn parkour_party_takes_a_course_and_its_view_carries_it() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../bridge-game-core/vectors/parkour-courses.json"
        ))
        .expect("vectors");
        let setup = json!({"course": cases[0]["raw"]});
        let rules =
            Rules::with_setup("parkour-party", &["a", "b"], 3, Some(&setup)).expect("a course");
        let view = rules.view("a");
        assert_eq!(view["course"]["name"], "Rooftops");
        assert!(alike(
            &view["course"]["platforms"],
            &cases[0]["raw"]["platforms"]
        ));
        assert_eq!(
            Rules::with_setup(
                "parkour-party",
                &["a", "b"],
                3,
                Some(&json!({"course": cases[3]["raw"]}))
            )
            .err(),
            Some("invalid_setup")
        );
        assert!(
            Rules::new("parkour-party", &["a", "b"], 3)
                .expect("parkour")
                .view("a")
                .get("course")
                .is_none()
        );
    }

    #[test]
    fn only_mini_golf_takes_a_course_and_its_view_carries_the_hole() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../bridge-game-core/vectors/golf-courses.json"
        ))
        .expect("vectors");
        let setup = json!({"course": cases[0]["raw"]});
        assert_eq!(
            Rules::with_setup("eight-ball-pool", &["a", "b"], 3, Some(&setup)).err(),
            Some("invalid_setup")
        );
        assert_eq!(
            Rules::with_setup("mini-golf", &["a", "b"], 3, Some(&json!({"course": "x"}))).err(),
            Some("invalid_setup")
        );
        let rules = Rules::with_setup("mini-golf", &["a", "b"], 3, Some(&setup)).expect("a course");
        let view = rules.view("a");
        assert_eq!(view["course"]["name"], "Harbour Nine");
        assert_eq!(view["course"]["count"], 2);
        assert_eq!(view["holeName"], "Dog Leg");
        assert!(alike(
            &view["course"]["shape"],
            &cases[0]["course"]["holes"][0]
        ));
        assert!(
            Rules::new("mini-golf", &["a", "b"], 3)
                .expect("golf")
                .view("a")
                .get("course")
                .is_none()
        );
    }

    #[test]
    fn inputs_are_read_as_strictly_as_in_typescript() {
        let stick = json!({"kind": "stick", "x": 0.5, "z": -1, "jump": false, "action": true});
        assert!(parse_input("mini-football", &stick).is_some());
        assert!(
            parse_input(
                "mini-football",
                &json!({"kind": "stick", "x": 0.5, "z": -1, "jump": false})
            )
            .is_none()
        );
        assert!(
            parse_input(
                "mini-football",
                &json!({"kind": "stick", "x": 1.5, "z": 0, "jump": false, "action": true})
            )
            .is_none()
        );
        assert!(
            parse_input(
                "mini-football",
                &json!({"kind": "stick", "x": 0, "z": 0, "jump": 0, "action": true})
            )
            .is_none()
        );
        assert!(parse_input("mini-football", &json!([1, 2])).is_none());
        assert!(parse_input("no-such-game", &stick).is_none());
        assert!(
            parse_input(
                "mini-golf",
                &json!({"kind": "shot", "angle": 1, "power": 0.5})
            )
            .is_some()
        );
        assert!(
            parse_input(
                "mini-golf",
                &json!({"kind": "shot", "angle": 1, "power": 0.01})
            )
            .is_none()
        );
        assert!(
            parse_input("eight-ball-pool", &json!({"kind": "place", "x": 1, "z": 1})).is_some()
        );
        assert!(parse_input("tower-chaos", &json!({"kind": "drop"})).is_some());
        assert!(parse_input("tower-chaos", &json!({"kind": "drop", "extra": 1})).is_none());
        assert!(
            parse_input(
                "escape-room",
                &json!({"kind": "interact", "target": "keypad", "code": "123"})
            )
            .is_some()
        );
        assert!(
            parse_input(
                "escape-room",
                &json!({"kind": "interact", "target": "keypad", "code": "12a"})
            )
            .is_none()
        );
        assert!(
            parse_input(
                "escape-room",
                &json!({"kind": "interact", "target": "keypad"})
            )
            .is_none()
        );
        assert!(
            parse_input(
                "escape-room",
                &json!({"kind": "interact", "target": "door", "code": null})
            )
            .is_none()
        );
        assert!(parse_input("escape-room", &stick).is_some());
    }

    #[test]
    fn every_game_has_a_view_and_a_result() {
        for info in bridge_game_core::games::CATALOG {
            let players = ["aaaa", "bbbb", "cccc"];
            let n = info.min_players.max(2).min(info.max_players);
            let mut rules = Rules::new(info.id, &players[..n.max(info.min_players)], 7).unwrap();
            rules.tick(0.05);
            let view = rules.view("aaaa");
            assert!(view.is_object(), "{}", info.id);
            assert_eq!(view["viewer"], "aaaa", "{}", info.id);
            let result = rules.result();
            assert_eq!(result["finished"], false, "{}", info.id);
        }
    }
}
