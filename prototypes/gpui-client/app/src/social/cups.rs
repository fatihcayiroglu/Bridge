//! The tournaments of the games in a community. The server draws the places and decides the
//! pairings by the rounds it ran; nobody can write down a result here.

use bridge_game_core::games::{self, Info};
use bridge_net::{
    ApiError, Match, PairingState, TOURNAMENT_NAME_MAX, Tournament, TournamentState, Tournaments,
};

use super::{Cmd, Listing, s};
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command, Panel};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CupChange {
    Create {
        name: String,
        game: &'static str,
        places: u32,
    },
    Start(String),
    Remove(String),
    Join(String),
    Leave {
        id: String,
        user_id: String,
    },
}

/// A question before something that cannot be taken back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CupAsk {
    Remove(String),
    Leave { id: String, user_id: String },
}

#[derive(Debug)]
pub struct Cups {
    server: Option<String>,
    pub list: Listing<Tournaments>,
    pub(super) stale: bool,
    /// The form for a new one is open.
    pub writing: bool,
    pub game: &'static str,
    pub places: u32,
    pub refused: Option<String>,
    pub confirm: Option<CupAsk>,
    pub(crate) clear_field: bool,
}

impl Default for Cups {
    fn default() -> Self {
        Self {
            server: None,
            list: Listing::default(),
            stale: true,
            writing: false,
            game: "mini-golf",
            places: 8,
            refused: None,
            confirm: None,
            clear_field: true,
        }
    }
}

impl Cups {
    pub(super) fn interrupted(&mut self) {
        self.list.changing = false;
        self.list.loading = false;
        self.stale = true;
    }

    pub fn changing(&self) -> bool {
        self.list.changing
    }

    pub(super) fn all(&self) -> &[Tournament] {
        self.list.items.as_ref().map_or(&[], |t| &t.tournaments)
    }
}

/// The games two people can play against each other. Who escapes, escapes together.
pub fn duels() -> impl Iterator<Item = &'static Info> {
    let duel = |g: &&Info| g.min_players <= 2 && g.id != "escape-room";
    games::CATALOG.iter().filter(duel)
}

/// Whom `me` plays now in this tournament.
pub fn opponent<'a>(cup: &'a Tournament, me: &str) -> Option<&'a str> {
    let ready = |p: &&Match| p.state == PairingState::Ready;
    cup.pairings
        .iter()
        .filter(ready)
        .find_map(|p| match (p.a.as_deref()?, p.b.as_deref()?) {
            (a, b) if a == me => Some(b),
            (a, b) if b == me => Some(a),
            _ => None,
        })
}

pub fn takes_part(cup: &Tournament, me: &str) -> bool {
    let mine = cup.players.iter().find(|p| p.user_id == me);
    mine.is_some_and(|p| p.in_it) && cup.state != TournamentState::Ended
}

/// Why the server did not do it, in the language of this person.
pub(crate) fn refusal(e: &ApiError) -> Option<Msg> {
    let ApiError::Http { status: 409, body } = e else {
        return None;
    };
    let answer: serde_json::Value = serde_json::from_str(body).ok()?;
    Some(match answer["code"].as_str()? {
        "FULL" => Msg::CupFull,
        "STARTED" => Msg::CupStarted,
        "TOO_FEW" => Msg::CupTooFew,
        _ => return None,
    })
}

impl AppState {
    pub(super) fn cups_due(&mut self) -> Vec<Command> {
        let open = self.is_panel_open(Panel::Games) && self.games_offered();
        let server = self.selected_server.clone().filter(|_| open);
        let cups = &mut self.social.cups;
        let Some(server) = server else {
            cups.stale = true;
            return vec![];
        };
        if cups.server.as_ref() != Some(&server) {
            *cups = Cups {
                server: Some(server),
                ..Cups::default()
            };
        }
        // One reading at a time; what changes meanwhile is read when the answer is there.
        if !cups.stale || cups.list.loading {
            return vec![];
        }
        self.change_cup(None)
    }

    pub(super) fn cups_changed(&mut self, server_id: &str) {
        let cups = &mut self.social.cups;
        cups.stale |= cups.server.as_deref() == Some(server_id);
    }

    pub fn change_cup(&mut self, change: Option<CupChange>) -> Vec<Command> {
        let generation = self.social.next();
        let cups = &mut self.social.cups;
        let Some(server_id) = cups.server.clone() else {
            return vec![];
        };
        if !cups.list.ask(generation, change.is_some()) {
            return vec![];
        }
        cups.stale = false;
        s(Cmd::Cups {
            generation,
            server_id,
            change,
        })
    }

    pub fn write_cup(&mut self, writing: bool) {
        self.social.cups.writing = writing;
        self.social.cups.refused = None;
    }

    pub fn create_cup(&mut self, name: &str) -> Vec<Command> {
        let name = name.trim();
        let cups = &mut self.social.cups;
        if cups.changing() {
            return vec![];
        }
        let fits = (1..=TOURNAMENT_NAME_MAX).contains(&name.chars().count());
        cups.refused = (!fits).then(|| i18n::t(Msg::CupNameNeeded).into());
        if !fits {
            return vec![];
        }
        let change = CupChange::Create {
            name: name.into(),
            game: cups.game,
            places: cups.places,
        };
        self.change_cup(Some(change))
    }

    /// Does what was asked about.
    pub fn confirm_cup(&mut self) -> Vec<Command> {
        let Some(ask) = self.social.cups.confirm.clone() else {
            return vec![];
        };
        let commands = self.change_cup(Some(match ask {
            CupAsk::Remove(id) => CupChange::Remove(id),
            CupAsk::Leave { id, user_id } => CupChange::Leave { id, user_id },
        }));
        // The question stays while another change is on its way.
        if !commands.is_empty() {
            self.social.cups.confirm = None;
        }
        commands
    }

    pub(super) fn apply_cups(
        &mut self,
        generation: u64,
        change: Option<CupChange>,
        refused: Option<String>,
        result: Result<Tournaments, String>,
    ) {
        let cups = &mut self.social.cups;
        if !cups.list.answer(generation, result) {
            return;
        }
        match (change, refused) {
            (Some(CupChange::Create { .. }), Some(why)) if cups.writing => cups.refused = Some(why),
            (_, Some(why)) => self.inbox.notice = Some(why),
            (Some(CupChange::Create { .. }), None) => {
                cups.writing = false;
                cups.clear_field = true;
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_games_for_two_are_those_of_the_server() {
        let ids: Vec<_> = duels().map(|g| g.id).collect();
        assert_eq!(ids.len(), 8);
        assert!(!ids.contains(&"escape-room") && !ids.contains(&"hide-and-seek"));
    }

    #[test]
    fn a_refusal_is_said_in_ones_own_language() {
        let refused = |status, body: &str| {
            refusal(&ApiError::Http {
                status,
                body: body.into(),
            })
        };
        assert_eq!(refused(409, r#"{"code":"FULL"}"#), Some(Msg::CupFull));
        assert_eq!(refused(409, r#"{"code":"TOO_FEW"}"#), Some(Msg::CupTooFew));
        assert_eq!(refused(409, "no"), None);
        assert_eq!(refused(403, r#"{"code":"FULL"}"#), None);
    }
}
