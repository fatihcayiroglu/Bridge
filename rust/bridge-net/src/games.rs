//! Rankings of the ten games in a community, and what the caller has reached in them.
//! Server source: `server/routes/serverGames.ts`, `server/routes/games.ts` and
//! `server/routes/serverTournaments.ts`.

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
