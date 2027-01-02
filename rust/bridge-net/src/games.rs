//! Rankings of the ten games in a community, and what the caller has reached in them, and the game courses the
//! community drew. Server source: `server/routes/serverGames.ts`, `server/routes/games.ts`,
//! `server/routes/serverTournaments.ts` and `server/routes/gameCourses.ts`.

use reqwest::Method;
use serde::Deserialize;
use serde_json::json;

use crate::rest::url_encode;
use crate::{Api, Result};

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Standing {
    pub user_id: String,
    pub name: String,
    pub played: u32,
    pub won: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct GameRecord {
    pub game: String,
    pub played: u32,
    pub won: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Achievement {
    pub id: String,
    pub have: u32,
    pub need: u32,
    pub reached: bool,
}

/// All of it is counted by the server from the rounds it ran itself.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GameResults {
    /// Of the community, of the channels the caller may see. Who won most stands first.
    pub standings: Vec<Standing>,
    /// The caller's own, in every community.
    pub games: Vec<GameRecord>,
    pub achievements: Vec<Achievement>,
}

/// A community course for the host picker. Golf statistics are zero for Parkour Party.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct GameCourse {
    pub id: String,
    pub name: String,
    /// How many holes, and the par of all of them.
    pub holes: u32,
    pub pars: u32,
}

/// The longest name a tournament may have.
pub const TOURNAMENT_NAME_MAX: usize = 60;
/// How many may take part.
pub const TOURNAMENT_PLACES: [u32; 4] = [4, 8, 16, 32];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TournamentState {
    Open,
    Running,
    Ended,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TournamentPlayer {
    pub user_id: String,
    pub name: String,
    /// Has not left, nor the community.
    pub in_it: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PairingState {
    /// For the rounds before it.
    Waiting,
    /// These two play.
    Ready,
    Done,
    /// Nobody is left for it.
    Empty,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Match {
    pub round: u32,
    pub a: Option<String>,
    pub b: Option<String>,
    pub winner: Option<String>,
    pub state: PairingState,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tournament {
    pub id: String,
    pub name: String,
    pub game: String,
    pub places: u32,
    pub state: TournamentState,
    pub winner_id: Option<String>,
    pub players: Vec<TournamentPlayer>,
    pub pairings: Vec<Match>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct Tournaments {
    pub tournaments: Vec<Tournament>,
    /// Whether the caller makes, starts and removes them.
    pub manages: bool,
}

impl Api {
    pub async fn tournaments(&self, token: &str, server_id: &str) -> Result<Tournaments> {
        self.get(&tournaments(server_id, ""), token).await
    }

    pub async fn tournament_create(
        &self,
        token: &str,
        server_id: &str,
        name: &str,
        game: &str,
        places: u32,
    ) -> Result<Tournament> {
        let body = json!({ "name": name, "game": game, "places": places });
        let path = tournaments(server_id, "");
        self.mutate(Method::POST, &path, token, body).await
    }

    pub async fn tournament_start(&self, token: &str, server_id: &str, id: &str) -> Result<()> {
        let path = tournaments(server_id, &format!("/{}/start", url_encode(id)));
        self.changed(Method::POST, &path, token).await
    }

    pub async fn tournament_remove(&self, token: &str, server_id: &str, id: &str) -> Result<()> {
        let path = tournaments(server_id, &format!("/{}", url_encode(id)));
        self.changed(Method::DELETE, &path, token).await
    }

    pub async fn tournament_join(&self, token: &str, server_id: &str, id: &str) -> Result<()> {
        let path = tournaments(server_id, &format!("/{}/players", url_encode(id)));
        self.changed(Method::POST, &path, token).await
    }

    /// The caller, or somebody a manager takes out.
    pub async fn tournament_leave(
        &self,
        token: &str,
        server_id: &str,
        id: &str,
        user_id: &str,
    ) -> Result<()> {
        let who = format!("/{}/players/{}", url_encode(id), url_encode(user_id));
        let path = tournaments(server_id, &who);
        self.changed(Method::DELETE, &path, token).await
    }

    async fn changed(&self, method: Method, path: &str, token: &str) -> Result<()> {
        let _: serde_json::Value = self.mutate(method, path, token, json!({})).await?;
        Ok(())
    }

    /// The courses of a community, by name: every member may see them.
    pub async fn game_courses(&self, token: &str, server_id: &str) -> Result<Vec<GameCourse>> {
        #[derive(Deserialize)]
        struct Courses {
            courses: Vec<GameCourse>,
        }
        let path = format!("/servers/{}/game-courses", url_encode(server_id));
        let answer: Courses = self.get(&path, token).await?;
        Ok(answer.courses)
    }

    /// Require both the game's response tag and its own row schema. A server that
    /// ignores the game filter must never offer golf courses for Parkour Party.
    pub async fn parkour_courses(&self, token: &str, server_id: &str) -> Result<Vec<GameCourse>> {
        #[derive(Deserialize)]
        struct Route {
            id: String,
            name: String,
            platforms: u32,
            checkpoints: u32,
        }
        #[derive(Deserialize)]
        struct Routes {
            game: String,
            courses: Vec<Route>,
        }
        let path = format!(
            "/servers/{}/game-courses?game=parkour-party",
            url_encode(server_id)
        );
        let answer: Routes = self.get(&path, token).await?;
        if answer.game != "parkour-party"
            || answer.courses.iter().any(|r| {
                !(2..=40).contains(&r.platforms) || !(1..r.platforms).contains(&r.checkpoints)
            })
        {
            return Err(crate::ApiError::Decode(
                "invalid parkour course list".into(),
            ));
        }
        Ok(answer
            .courses
            .into_iter()
            .map(|r| GameCourse {
                id: r.id,
                name: r.name,
                holes: 0,
                pars: 0,
            })
            .collect())
    }

    /// The Mini Kart Racing tracks of a community (D10-20-02). As for Parkour Party, both the game's response tag and its
    /// own row schema are required, so that a server that ignores the game filter never offers another game's courses.
    pub async fn kart_courses(&self, token: &str, server_id: &str) -> Result<Vec<GameCourse>> {
        #[derive(Deserialize)]
        struct Track {
            id: String,
            name: String,
            points: u32,
            lap: u32,
        }
        #[derive(Deserialize)]
        struct Tracks {
            game: String,
            courses: Vec<Track>,
        }
        let path = format!(
            "/servers/{}/game-courses?game=mini-kart-racing",
            url_encode(server_id)
        );
        let answer: Tracks = self.get(&path, token).await?;
        if answer.game != "mini-kart-racing"
            || answer
                .courses
                .iter()
                .any(|r| !(4..=24).contains(&r.points) || r.lap == 0)
        {
            return Err(crate::ApiError::Decode("invalid kart track list".into()));
        }
        Ok(answer
            .courses
            .into_iter()
            .map(|r| GameCourse {
                id: r.id,
                name: r.name,
                holes: 0,
                pars: 0,
            })
            .collect())
    }

    /// The Last One Standing floors of a community (D10-20-02), held to the game's response tag and its own row schema
    /// as the other games are: a side of ten to twenty rows and at least fifty tiles, no more than it has cells.
    pub async fn floor_courses(&self, token: &str, server_id: &str) -> Result<Vec<GameCourse>> {
        #[derive(Deserialize)]
        struct Floor {
            id: String,
            name: String,
            side: u32,
            tiles: u32,
        }
        #[derive(Deserialize)]
        struct Floors {
            game: String,
            courses: Vec<Floor>,
        }
        let path = format!(
            "/servers/{}/game-courses?game=last-one-standing",
            url_encode(server_id)
        );
        let answer: Floors = self.get(&path, token).await?;
        if answer.game != "last-one-standing"
            || answer
                .courses
                .iter()
                .any(|r| !(10..=20).contains(&r.side) || r.tiles < 50 || r.tiles > r.side * r.side)
        {
            return Err(crate::ApiError::Decode("invalid floor list".into()));
        }
        Ok(answer
            .courses
            .into_iter()
            .map(|r| GameCourse {
                id: r.id,
                name: r.name,
                holes: 0,
                pars: 0,
            })
            .collect())
    }

    /// The Hide & Seek mazes of a community (D10-20-02), held to the game's response tag and its own row schema as the
    /// other games are: no more than twenty-four walls.
    pub async fn maze_courses(&self, token: &str, server_id: &str) -> Result<Vec<GameCourse>> {
        #[derive(Deserialize)]
        struct Maze {
            id: String,
            name: String,
            walls: u32,
        }
        #[derive(Deserialize)]
        struct Mazes {
            game: String,
            courses: Vec<Maze>,
        }
        let path = format!(
            "/servers/{}/game-courses?game=hide-and-seek",
            url_encode(server_id)
        );
        let answer: Mazes = self.get(&path, token).await?;
        if answer.game != "hide-and-seek" || answer.courses.iter().any(|r| r.walls > 24) {
            return Err(crate::ApiError::Decode("invalid maze list".into()));
        }
        Ok(answer
            .courses
            .into_iter()
            .map(|r| GameCourse {
                id: r.id,
                name: r.name,
                holes: 0,
                pars: 0,
            })
            .collect())
    }

    /// The Mini Football pitches of a community (D10-20-02), held to the game's response tag and its own row schema as
    /// the other games are: a length of 20 to 50, a width of 12 to 30, and a goal of 3 to 10 at least 4 narrower.
    pub async fn pitch_courses(&self, token: &str, server_id: &str) -> Result<Vec<GameCourse>> {
        #[derive(Deserialize)]
        struct Pitch {
            id: String,
            name: String,
            length: f64,
            width: f64,
            goal: f64,
        }
        #[derive(Deserialize)]
        struct Pitches {
            game: String,
            courses: Vec<Pitch>,
        }
        let path = format!(
            "/servers/{}/game-courses?game=mini-football",
            url_encode(server_id)
        );
        let answer: Pitches = self.get(&path, token).await?;
        let out_of_bounds = |r: &Pitch| {
            !(20.0..=50.0).contains(&r.length)
                || !(12.0..=30.0).contains(&r.width)
                || !(3.0..=10.0).contains(&r.goal)
                || r.goal > r.width - 4.0
        };
        if answer.game != "mini-football" || answer.courses.iter().any(out_of_bounds) {
            return Err(crate::ApiError::Decode("invalid pitch list".into()));
        }
        Ok(answer
            .courses
            .into_iter()
            .map(|r| GameCourse {
                id: r.id,
                name: r.name,
                holes: 0,
                pars: 0,
            })
            .collect())
    }

    /// The Dodgeball Arena courts of a community (D10-20-02), held to the game's response tag and its own row schema as
    /// the other games are: a length of 16 to 40, a width of 12 to 24, and one to nine balls.
    pub async fn court_courses(&self, token: &str, server_id: &str) -> Result<Vec<GameCourse>> {
        #[derive(Deserialize)]
        struct Court {
            id: String,
            name: String,
            length: f64,
            width: f64,
            balls: u32,
        }
        #[derive(Deserialize)]
        struct Courts {
            game: String,
            courses: Vec<Court>,
        }
        let path = format!(
            "/servers/{}/game-courses?game=dodgeball-arena",
            url_encode(server_id)
        );
        let answer: Courts = self.get(&path, token).await?;
        let out_of_bounds = |r: &Court| {
            !(16.0..=40.0).contains(&r.length)
                || !(12.0..=24.0).contains(&r.width)
                || !(1..=9).contains(&r.balls)
        };
        if answer.game != "dodgeball-arena" || answer.courses.iter().any(out_of_bounds) {
            return Err(crate::ApiError::Decode("invalid court list".into()));
        }
        Ok(answer
            .courses
            .into_iter()
            .map(|r| GameCourse {
                id: r.id,
                name: r.name,
                holes: 0,
                pars: 0,
            })
            .collect())
    }

    /// Save a community course. The server validates the layout for the requested game.
    pub async fn create_game_course(
        &self,
        token: &str,
        server_id: &str,
        course: &serde_json::Value,
    ) -> Result<GameCourse> {
        #[derive(Deserialize)]
        struct Kept {
            id: String,
            name: String,
            game: String,
            holes: Option<Vec<serde_json::Value>>,
            platforms: Option<Vec<serde_json::Value>>,
            points: Option<Vec<serde_json::Value>>,
            rows: Option<Vec<serde_json::Value>>,
            pieces: Option<Vec<serde_json::Value>>,
            pitch: Option<Vec<serde_json::Value>>,
            court: Option<Vec<serde_json::Value>>,
        }
        let path = format!("/servers/{}/game-courses", url_encode(server_id));
        let kept: Kept = self
            .mutate(Method::POST, &path, token, course.clone())
            .await?;
        let parts = [
            kept.platforms.is_some(),
            kept.points.is_some(),
            kept.rows.is_some(),
            kept.pieces.is_some(),
            kept.pitch.is_some(),
            kept.court.is_some(),
        ];
        let others = |only: Option<usize>| {
            parts
                .iter()
                .enumerate()
                .all(|(i, has)| *has == (Some(i) == only))
        };
        let holes = match (kept.game.as_str(), kept.holes) {
            ("mini-golf", Some(holes)) if others(None) => holes,
            ("parkour-party", None) if others(Some(0)) => Vec::new(),
            ("mini-kart-racing", None) if others(Some(1)) => Vec::new(),
            ("last-one-standing", None) if others(Some(2)) => Vec::new(),
            ("hide-and-seek", None) if others(Some(3)) => Vec::new(),
            ("mini-football", None) if others(Some(4)) => Vec::new(),
            ("dodgeball-arena", None) if others(Some(5)) => Vec::new(),
            _ => return Err(crate::ApiError::Decode("unexpected course layout".into())),
        };
        let pars = holes.iter().filter_map(|h| h["par"].as_u64()).sum::<u64>();
        Ok(GameCourse {
            id: kept.id,
            name: kept.name,
            holes: u32::try_from(holes.len()).unwrap_or(u32::MAX),
            pars: u32::try_from(pars).unwrap_or(u32::MAX),
        })
    }

    pub async fn game_results(&self, token: &str, server_id: &str) -> Result<GameResults> {
        #[derive(Deserialize)]
        struct Community {
            standings: Vec<Standing>,
        }
        #[derive(Deserialize)]
        struct Own {
            games: Vec<GameRecord>,
            achievements: Vec<Achievement>,
        }
        let path = format!("/servers/{}/games", url_encode(server_id));
        let community: Community = self.get(&path, token).await?;
        let own: Own = self.get("/games/me", token).await?;
        Ok(GameResults {
            standings: community.standings,
            games: own.games,
            achievements: own.achievements,
        })
    }
}

fn tournaments(server_id: &str, rest: &str) -> String {
    format!("/servers/{}/tournaments{rest}", url_encode(server_id))
}
