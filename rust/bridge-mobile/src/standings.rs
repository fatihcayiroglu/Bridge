//! The results of the ten games and the community's tournaments (A14), as the desktop shows them: who won most in the
//! community, this person's own rounds, and the tournaments one can join or leave while they are open. All of it is
//! counted by the server from the rounds it ran itself; making, starting and removing a tournament stays with whoever
//! manages them, on the desktop and the web.

use bridge_game_core::games;
use bridge_net::{TournamentState, Tournaments};

use crate::Trouble;
use crate::bridge::Bridge;

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct StandingRow {
    pub name: String,
    pub played: u32,
    pub won: u32,
    pub you: bool,
}

/// One game as this person played it, in every community.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct OwnGame {
    /// Its name as the shared catalogue has it.
    pub title: String,
    pub played: u32,
    pub won: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ResultsView {
    /// Who won most stands first.
    pub standings: Vec<StandingRow>,
    pub mine: Vec<OwnGame>,
}

/// A community course (zero golf statistics for the games other than Mini Golf), as the host of a round chooses one.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct CourseRow {
    pub id: String,
    pub name: String,
    pub holes: u32,
    pub pars: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Round {
    Open,
    Running,
    Ended,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct TournamentRow {
    pub id: String,
    pub name: String,
    pub game: String,
    pub places: u32,
    pub taken: u32,
    pub round: Round,
    pub you_in_it: bool,
    /// The name of who won, once it has ended.
    pub winner: Option<String>,
}

fn rows(all: &Tournaments, me: &str) -> Vec<TournamentRow> {
    all.tournaments
        .iter()
        .map(|t| {
            let in_it = t.players.iter().filter(|p| p.in_it);
            TournamentRow {
                id: t.id.clone(),
                name: t.name.clone(),
                game: games::lookup(&t.game).map_or_else(|| t.game.clone(), |g| g.title.to_owned()),
                places: t.places,
                taken: u32::try_from(in_it.clone().count()).unwrap_or(u32::MAX),
                round: match t.state {
                    TournamentState::Open => Round::Open,
                    TournamentState::Running => Round::Running,
                    TournamentState::Ended => Round::Ended,
                },
                you_in_it: in_it.clone().any(|p| p.user_id == me),
                winner: t.winner_id.as_ref().and_then(|w| {
                    t.players
                        .iter()
                        .find(|p| &p.user_id == w)
                        .map(|p| p.name.clone())
                }),
            }
        })
        .collect()
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// The Mini Golf courses of a community, by name (D10-20-02).
    pub async fn game_courses(&self, server_id: String) -> Result<Vec<CourseRow>, Trouble> {
        self.courses_for_game(server_id, "mini-golf".into()).await
    }

    pub async fn courses_for_game(
        &self,
        server_id: String,
        game: String,
    ) -> Result<Vec<CourseRow>, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let all = match game.as_str() {
            "mini-golf" => inner.heard(inner.api.game_courses(&session, &server_id).await)?,
            "parkour-party" => {
                inner.heard(inner.api.parkour_courses(&session, &server_id).await)?
            }
            "mini-kart-racing" => {
                inner.heard(inner.api.kart_courses(&session, &server_id).await)?
            }
            "last-one-standing" => {
                inner.heard(inner.api.floor_courses(&session, &server_id).await)?
            }
            "hide-and-seek" => inner.heard(inner.api.maze_courses(&session, &server_id).await)?,
            "mini-football" => inner.heard(inner.api.pitch_courses(&session, &server_id).await)?,
            "dodgeball-arena" => {
                inner.heard(inner.api.court_courses(&session, &server_id).await)?
            }
            _ => return Ok(Vec::new()),
        };
        Ok(all
            .into_iter()
            .map(|c| CourseRow {
                id: c.id,
                name: c.name,
                holes: c.holes,
                pars: c.pars,
            })
            .collect())
    }

    pub async fn game_results(&self, server_id: String) -> Result<ResultsView, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let all = inner.heard(inner.api.game_results(&session, &server_id).await)?;
        let me = inner.me();
        Ok(ResultsView {
            standings: all
                .standings
                .iter()
                .map(|s| StandingRow {
                    name: s.name.clone(),
                    played: s.played,
                    won: s.won,
                    you: s.user_id == me,
                })
                .collect(),
            mine: all
                .games
                .iter()
                .map(|g| OwnGame {
                    title: games::lookup(&g.game)
                        .map_or_else(|| g.game.clone(), |i| i.title.to_owned()),
                    played: g.played,
                    won: g.won,
                })
                .collect(),
        })
    }

    pub async fn tournaments(&self, server_id: String) -> Result<Vec<TournamentRow>, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let all = inner.heard(inner.api.tournaments(&session, &server_id).await)?;
        Ok(rows(&all, &inner.me()))
    }

    /// Only while it is open and has a place; the server decides.
    pub async fn join_tournament(
        &self,
        server_id: String,
        id: String,
    ) -> Result<Vec<TournamentRow>, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(inner.api.tournament_join(&session, &server_id, &id).await)?;
        self.tournaments(server_id).await
    }

    pub async fn leave_tournament(
        &self,
        server_id: String,
        id: String,
    ) -> Result<Vec<TournamentRow>, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let me = inner.me();
        inner.heard(
            inner
                .api
                .tournament_leave(&session, &server_id, &id, &me)
                .await,
        )?;
        self.tournaments(server_id).await
    }
}
