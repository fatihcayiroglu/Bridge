//! Rankings of the ten games in a community, and what the caller has reached in them.
//! Server source: `server/routes/serverGames.ts` and `server/routes/games.ts`.

use serde::Deserialize;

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

impl Api {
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
