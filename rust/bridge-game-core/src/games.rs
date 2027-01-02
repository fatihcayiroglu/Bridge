//! One entry point over all ten games, mirroring `games/index.ts`.
//!
//! [`CATALOG`] carries each module's id, title, player limits, input rate and
//! control scheme exactly as the TypeScript modules declare them, and [`Game`]
//! dispatches `apply` / `tick` / `remove` / `result` / `scene` to the port. A
//! host (the native client today, a Rust match server later) needs nothing
//! game-specific beyond choosing an id.

use crate::dodgeball::{self, Dodgeball};
use crate::escape::{self, Escape};
use crate::football::{self, Football};
use crate::golf::{self, Golf};
use crate::hideseek::{self, HideSeek};
use crate::kart::{self, Race};
use crate::kit::{Rng, Vec2};
use crate::lastone::{self, LastOne};
use crate::parkour::{self, Parkour};
use crate::pool::{self, Pool};
use crate::protocol::{Intent, Outcome, Target};
use crate::scene::Scene;
use crate::tower::{self, Tower};

/// How a client collects input for a game (`CONTROLS` in `games/index.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Control {
    /// Movement stick plus jump / action buttons (Escape Room adds interact).
    Stick,
    /// Angle and power for a turn-based strike (pool also places the cue ball).
    Aim,
    /// One button: release the block.
    Drop,
}

/// A game's catalog entry, as its TypeScript module declares it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Info {
    pub id: &'static str,
    pub title: &'static str,
    pub min_players: usize,
    pub max_players: usize,
    /// The match host's per-player input rate limit.
    pub max_inputs_per_second: u32,
    pub control: Control,
}

impl Info {
    /// Not where what one player does not know of another decides it (`secret` in TypeScript).
    pub fn watchable(&self) -> bool {
        self.id != "hide-and-seek"
    }
}

const fn info(
    id: &'static str,
    title: &'static str,
    players: (usize, usize),
    max_inputs_per_second: u32,
    control: Control,
) -> Info {
    Info {
        id,
        title,
        min_players: players.0,
        max_players: players.1,
        max_inputs_per_second,
        control,
    }
}

/// All ten games, in the order of `GAME_MODULES`.
pub const CATALOG: [Info; 10] = [
    info("mini-golf", "Mini Golf 3D", (2, 8), 4, Control::Aim),
    info("eight-ball-pool", "8-Ball Pool 3D", (2, 2), 4, Control::Aim),
    info("tower-chaos", "Tower Chaos 3D", (2, 8), 4, Control::Drop),
    info(
        "mini-kart-racing",
        "Mini Kart Racing",
        (2, 8),
        30,
        Control::Stick,
    ),
    info(
        "parkour-party",
        "Parkour Party",
        (2, 12),
        30,
        Control::Stick,
    ),
    info(
        "mini-football",
        "Mini Football",
        (2, 10),
        30,
        Control::Stick,
    ),
    info(
        "hide-and-seek",
        "Hide & Seek 3D",
        (3, 12),
        30,
        Control::Stick,
    ),
    info(
        "dodgeball-arena",
        "Dodgeball Arena",
        (2, 12),
        30,
        Control::Stick,
    ),
    info("escape-room", "Escape Room 3D", (2, 6), 30, Control::Stick),
    info(
        "last-one-standing",
        "Last One Standing",
        (2, 16),
        30,
        Control::Stick,
    ),
];

/// The catalog entry for `id`.
pub fn lookup(id: &str) -> Option<&'static Info> {
    CATALOG.iter().find(|g| g.id == id)
}

/// One player's view of a game: all a client needs to draw it.
#[derive(Debug, Clone, PartialEq)]
pub enum View {
    Golf(golf::View),
    Pool(pool::View),
    Tower(tower::View),
    Kart(kart::View),
    Parkour(parkour::View),
    Football(football::View),
    HideSeek(hideseek::View),
    Dodgeball(dodgeball::View),
    Escape(escape::View),
    LastOne(lastone::View),
}

impl View {
    /// Reads the view a game server sent for the game `id`.
    #[cfg(feature = "wire")]
    pub fn from_wire<'de, D: serde::Deserializer<'de>>(
        id: &str,
        view: D,
    ) -> Result<View, D::Error> {
        use serde::{Deserialize, de::Error};
        Ok(match id {
            "mini-golf" => View::Golf(Deserialize::deserialize(view)?),
            "eight-ball-pool" => View::Pool(Deserialize::deserialize(view)?),
            "tower-chaos" => View::Tower(Deserialize::deserialize(view)?),
            "mini-kart-racing" => View::Kart(Deserialize::deserialize(view)?),
            "parkour-party" => View::Parkour(Deserialize::deserialize(view)?),
            "mini-football" => View::Football(Deserialize::deserialize(view)?),
            "hide-and-seek" => View::HideSeek(Deserialize::deserialize(view)?),
            "dodgeball-arena" => View::Dodgeball(Deserialize::deserialize(view)?),
            "escape-room" => View::Escape(Deserialize::deserialize(view)?),
            "last-one-standing" => View::LastOne(Deserialize::deserialize(view)?),
            _ => return Err(D::Error::custom("unknown game")),
        })
    }

    /// The same, looked at from where `player` is: for somebody who watches them.
    pub fn seen_by(&self, player: &str) -> View {
        let mut view = self.clone();
        let viewer = match &mut view {
            View::Golf(v) => &mut v.viewer,
            View::Pool(v) => &mut v.viewer,
            View::Tower(v) => &mut v.viewer,
            View::Kart(v) => &mut v.viewer,
            View::Parkour(v) => &mut v.viewer,
            View::Football(v) => &mut v.viewer,
            View::HideSeek(v) => &mut v.viewer,
            View::Dodgeball(v) => &mut v.viewer,
            View::Escape(v) => &mut v.viewer,
            View::LastOne(v) => &mut v.viewer,
        };
        player.clone_into(viewer);
        view
    }

    pub fn scene(&self) -> Scene {
        match self {
            View::Golf(v) => golf::scene(v),
            View::Pool(v) => pool::scene(v),
            View::Tower(v) => tower::scene(v),
            View::Kart(v) => kart::scene(v),
            View::Parkour(v) => parkour::scene(v),
            View::Football(v) => football::scene(v),
            View::HideSeek(v) => hideseek::scene(v),
            View::Dodgeball(v) => dodgeball::scene(v),
            View::Escape(v) => escape::scene(v),
            View::LastOne(v) => lastone::scene(v),
        }
    }

    /// Where the players' heads are, in the games where players walk or drive.
    pub fn heads(&self) -> Vec<(&str, [f64; 3])> {
        let head = |id, x, y, z| (id, [x, y, z]);
        match self {
            View::Golf(_) | View::Pool(_) | View::Tower(_) => vec![],
            View::Kart(v) => {
                let karts = v.karts.iter();
                karts.map(|p| head(p.id.as_str(), p.x, 2.0, p.z)).collect()
            }
            View::Parkour(v) => {
                let runners = v.runners.iter();
                let heads = runners.map(|p| head(p.id.as_str(), p.x, p.y + 2.1, p.z));
                heads.collect()
            }
            View::Football(v) => {
                let players = v.players.iter();
                players
                    .map(|p| head(p.id.as_str(), p.x, 2.1, p.z))
                    .collect()
            }
            View::HideSeek(v) => {
                let players = v.players.iter();
                players
                    .map(|p| head(p.id.as_str(), p.x, 2.1, p.z))
                    .collect()
            }
            View::Dodgeball(v) => {
                let players = v.players.iter().filter(|p| !p.out);
                players
                    .map(|p| head(p.id.as_str(), p.x, 2.1, p.z))
                    .collect()
            }
            View::Escape(v) => {
                let players = v.players.iter();
                players
                    .map(|p| head(p.id.as_str(), p.x, 2.1, p.z))
                    .collect()
            }
            View::LastOne(v) => {
                let players = v.players.iter().filter(|p| !p.out);
                let heads = players.map(|p| head(p.id.as_str(), p.x, p.y + 2.1, p.z));
                heads.collect()
            }
        }
    }

    /// Where the viewer may put the cue ball, with ball in hand.
    pub fn place_at(&self) -> Option<Vec2> {
        match self {
            View::Pool(v) => pool::free_spot(v),
            _ => None,
        }
    }

    /// What the viewer can reach in the Escape Room.
    pub fn within_reach(&self) -> Option<Target> {
        let View::Escape(v) = self else { return None };
        let me = v.players.iter().find(|p| p.id == v.viewer)?;
        escape::nearest_interactable(me.x, me.z)
    }

    /// The ball the viewer may strike now, in the games that are aimed.
    pub fn strike_from(&self) -> Option<Vec2> {
        match self {
            View::Golf(v) if v.moving.is_none() && v.turn.as_ref() == Some(&v.viewer) => {
                let ball = v.balls.iter().find(|b| b.id == v.viewer)?;
                Some(Vec2::new(ball.x, ball.z))
            }
            View::Pool(v) if !v.moving && v.shooter == v.viewer => {
                let cue = v.balls.iter().find(|b| b.n == 0)?;
                Some(Vec2::new(cue.x, cue.z))
            }
            _ => None,
        }
    }
}

/// A JSON object as a list of its entries.
#[cfg(feature = "wire")]
pub(crate) fn entries<'de, D, T>(map: D) -> Result<Vec<(String, T)>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::Deserialize<'de>,
{
    let map: std::collections::BTreeMap<String, T> = serde::Deserialize::deserialize(map)?;
    Ok(map.into_iter().collect())
}

/// A running game of any of the ten kinds.
#[derive(Debug, Clone)]
pub enum Game {
    Golf(Golf),
    Pool(Pool),
    Tower(Tower),
    Kart(Race),
    Parkour(Parkour),
    Football(Football),
    HideSeek(HideSeek),
    Dodgeball(Dodgeball),
    Escape(Escape),
    LastOne(LastOne),
}

/// A course a community built, for the game it was built for.
enum Built {
    Golf(golf::Course),
    Parkour(parkour::Course),
    Kart(kart::Track),
    LastOne(lastone::Floor),
    HideSeek(hideseek::Maze),
    Football(football::BuiltPitch),
    Dodgeball(dodgeball::BuiltCourt),
}

impl Game {
    /// Starts `id` for `players` from `seed`, as the match host does
    /// (`module.create(roster, new Rng(seed))`). Rejects an unknown id and a
    /// player count outside the game's limits.
    pub fn new(id: &str, players: &[&str], seed: u32) -> Result<Game, &'static str> {
        Self::made(id, players, seed, None)
    }

    /// Mini golf on a community's course, already held to its limits by [`golf::check_course`]
    /// (`module.create(roster, new Rng(seed), { course })`).
    pub fn golf_on_course(
        players: &[&str],
        seed: u32,
        course: golf::Course,
    ) -> Result<Game, &'static str> {
        Self::made("mini-golf", players, seed, Some(Built::Golf(course)))
    }

    /// Parkour Party on a community's course, already held to its limits by
    /// [`parkour::check_course`].
    pub fn parkour_on_course(
        players: &[&str],
        seed: u32,
        course: parkour::Course,
    ) -> Result<Game, &'static str> {
        Self::made("parkour-party", players, seed, Some(Built::Parkour(course)))
    }

    /// Mini Kart Racing on a community's track, already held to its limits by [`kart::check_track`].
    pub fn kart_on_track(
        players: &[&str],
        seed: u32,
        track: kart::Track,
    ) -> Result<Game, &'static str> {
        Self::made("mini-kart-racing", players, seed, Some(Built::Kart(track)))
    }

    /// Last One Standing on a community's floor, already held to its limits by
    /// [`lastone::check_floor`].
    pub fn last_one_on_floor(
        players: &[&str],
        seed: u32,
        floor: lastone::Floor,
    ) -> Result<Game, &'static str> {
        Self::made(
            "last-one-standing",
            players,
            seed,
            Some(Built::LastOne(floor)),
        )
    }

    /// Hide & Seek in a community's maze, already held to its limits by [`hideseek::check_maze`].
    pub fn hide_seek_in_maze(
        players: &[&str],
        seed: u32,
        maze: hideseek::Maze,
    ) -> Result<Game, &'static str> {
        Self::made("hide-and-seek", players, seed, Some(Built::HideSeek(maze)))
    }

    /// Mini Football on a community's pitch, already held to its limits by [`football::check_pitch`].
    pub fn football_on_pitch(
        players: &[&str],
        seed: u32,
        pitch: football::BuiltPitch,
    ) -> Result<Game, &'static str> {
        Self::made("mini-football", players, seed, Some(Built::Football(pitch)))
    }

    /// Dodgeball Arena on a community's court, already held to its limits by [`dodgeball::check_court`].
    pub fn dodgeball_on_court(
        players: &[&str],
        seed: u32,
        court: dodgeball::BuiltCourt,
    ) -> Result<Game, &'static str> {
        Self::made(
            "dodgeball-arena",
            players,
            seed,
            Some(Built::Dodgeball(court)),
        )
    }

    fn made(
        id: &str,
        players: &[&str],
        seed: u32,
        course: Option<Built>,
    ) -> Result<Game, &'static str> {
        let info = lookup(id).ok_or("unknown_game")?;
        if players.len() < info.min_players || players.len() > info.max_players {
            return Err("bad_player_count");
        }
        let mut rng = Rng::new(seed);
        match course {
            Some(Built::Golf(course)) => {
                return Ok(Game::Golf(Golf::on_course(players, &mut rng, course)));
            }
            Some(Built::Parkour(course)) => {
                return Ok(Game::Parkour(Parkour::on_course(players, &mut rng, course)));
            }
            Some(Built::Kart(track)) => {
                return Ok(Game::Kart(Race::on_track(players, &mut rng, track)));
            }
            Some(Built::LastOne(floor)) => {
                return Ok(Game::LastOne(LastOne::on_floor(players, &mut rng, floor)));
            }
            Some(Built::HideSeek(maze)) => {
                return Ok(Game::HideSeek(HideSeek::in_maze(players, &mut rng, maze)));
            }
            Some(Built::Football(pitch)) => {
                return Ok(Game::Football(Football::on_pitch(players, &mut rng, pitch)));
            }
            Some(Built::Dodgeball(court)) => {
                return Ok(Game::Dodgeball(Dodgeball::on_court(
                    players, &mut rng, court,
                )));
            }
            None => {}
        }
        Ok(match info.id {
            "mini-golf" => Game::Golf(Golf::new(players, &mut rng)),
            "eight-ball-pool" => Game::Pool(Pool::new([players[0], players[1]], &mut rng)),
            "tower-chaos" => Game::Tower(Tower::new(players, rng)),
            "mini-kart-racing" => Game::Kart(Race::new(players, &mut rng)),
            "parkour-party" => Game::Parkour(Parkour::new(players, &mut rng)),
            "mini-football" => Game::Football(Football::new(players, &mut rng)),
            "hide-and-seek" => Game::HideSeek(HideSeek::new(players, &mut rng)),
            "dodgeball-arena" => Game::Dodgeball(Dodgeball::new(players, &mut rng)),
            "escape-room" => Game::Escape(Escape::new(players, &mut rng)),
            _ => Game::LastOne(LastOne::new(players, &mut rng)),
        })
    }

    pub fn info(&self) -> &'static Info {
        let id = match self {
            Game::Golf(_) => "mini-golf",
            Game::Pool(_) => "eight-ball-pool",
            Game::Tower(_) => "tower-chaos",
            Game::Kart(_) => "mini-kart-racing",
            Game::Parkour(_) => "parkour-party",
            Game::Football(_) => "mini-football",
            Game::HideSeek(_) => "hide-and-seek",
            Game::Dodgeball(_) => "dodgeball-arena",
            Game::Escape(_) => "escape-room",
            Game::LastOne(_) => "last-one-standing",
        };
        lookup(id).unwrap_or(&CATALOG[0])
    }

    /// Applies a validated intent; the error is the game's rejection code.
    pub fn apply(&mut self, player: &str, intent: Intent) -> Result<(), &'static str> {
        match self {
            Game::Golf(g) => g.apply(player, intent),
            Game::Pool(g) => g.apply(player, intent),
            Game::Tower(g) => g.apply(player, intent),
            Game::Kart(g) => g.apply(player, intent),
            Game::Parkour(g) => g.apply(player, intent),
            Game::Football(g) => g.apply(player, intent),
            Game::HideSeek(g) => g.apply(player, intent),
            Game::Dodgeball(g) => g.apply(player, intent),
            Game::Escape(g) => g.apply(player, intent),
            Game::LastOne(g) => g.apply(player, intent),
        }
    }

    pub fn tick(&mut self, dt: f64) {
        match self {
            Game::Golf(g) => g.tick(dt),
            Game::Pool(g) => g.tick(dt),
            Game::Tower(g) => g.tick(dt),
            Game::Kart(g) => g.tick(dt),
            Game::Parkour(g) => g.tick(dt),
            Game::Football(g) => g.tick(dt),
            Game::HideSeek(g) => g.tick(dt),
            Game::Dodgeball(g) => g.tick(dt),
            Game::Escape(g) => g.tick(dt),
            Game::LastOne(g) => g.tick(dt),
        }
    }

    /// A player left the match.
    pub fn remove(&mut self, player: &str) {
        match self {
            Game::Golf(g) => g.remove(player),
            Game::Pool(g) => g.remove(player),
            Game::Tower(g) => g.remove(player),
            Game::Kart(g) => g.remove(player),
            Game::Parkour(g) => g.remove(player),
            Game::Football(g) => g.remove(player),
            Game::HideSeek(g) => g.remove(player),
            Game::Dodgeball(g) => g.remove(player),
            Game::Escape(g) => g.remove(player),
            Game::LastOne(g) => g.remove(player),
        }
    }

    pub fn result(&self) -> Outcome {
        match self {
            Game::Golf(g) => g.result(),
            Game::Pool(g) => g.result(),
            Game::Tower(g) => g.result(),
            Game::Kart(g) => g.result(),
            Game::Parkour(g) => g.result(),
            Game::Football(g) => g.result(),
            Game::HideSeek(g) => g.result(),
            Game::Dodgeball(g) => g.result(),
            Game::Escape(g) => g.result(),
            Game::LastOne(g) => g.result(),
        }
    }

    pub fn finished(&self) -> bool {
        self.result().finished
    }

    /// What `viewer` may know: each game decides (Hide & Seek hides out-of-sight
    /// players, Escape never reveals the code).
    pub fn view(&self, viewer: &str) -> View {
        match self {
            Game::Golf(g) => View::Golf(g.view(viewer)),
            Game::Pool(g) => View::Pool(g.view(viewer)),
            Game::Tower(g) => View::Tower(g.view(viewer)),
            Game::Kart(g) => View::Kart(g.view(viewer)),
            Game::Parkour(g) => View::Parkour(g.view(viewer)),
            Game::Football(g) => View::Football(g.view(viewer)),
            Game::HideSeek(g) => View::HideSeek(g.view(viewer)),
            Game::Dodgeball(g) => View::Dodgeball(g.view(viewer)),
            Game::Escape(g) => View::Escape(g.view(viewer)),
            Game::LastOne(g) => View::LastOne(g.view(viewer)),
        }
    }

    pub fn scene(&self, viewer: &str) -> Scene {
        self.view(viewer).scene()
    }

    /// Whose turn it is in a turn-based game.
    pub fn turn(&self) -> Option<&str> {
        match self {
            Game::Golf(g) => g.current(),
            Game::Pool(g) => (!g.done).then(|| g.shooter()),
            Game::Tower(g) => (!g.done).then(|| g.order[g.turn].as_str()),
            _ => None,
        }
    }

    /// Where `player` is on the floor plane (their ball in golf; the cue ball for
    /// the pool shooter); `None` where a game has no such position.
    pub fn position(&self, player: &str) -> Option<Vec2> {
        let find = |id: &String, pos: Vec2| (id == player).then_some(pos);
        match self {
            Game::Golf(g) => g.balls.iter().find_map(|b| find(&b.id, b.pos)),
            Game::Pool(g) => (g.shooter() == player).then(|| g.balls[0].pos),
            Game::Tower(_) => None,
            Game::Kart(g) => g.karts.iter().find_map(|k| find(&k.id, k.pos)),
            Game::Parkour(g) => g.runners.iter().find_map(|r| find(&r.id, r.pos)),
            Game::Football(g) => g.players.iter().find_map(|p| find(&p.id, p.pos)),
            Game::HideSeek(g) => g.players.iter().find_map(|p| find(&p.id, p.pos)),
            Game::Dodgeball(g) => g.players.iter().find_map(|p| find(&p.id, p.pos)),
            Game::Escape(g) => g.players.iter().find_map(|p| find(&p.id, p.pos)),
            Game::LastOne(g) => g.players.iter().find_map(|p| find(&p.id, p.pos)),
        }
    }
}
