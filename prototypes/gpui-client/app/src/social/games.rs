//! Looking for somebody to play with in a community, and how its games ended.
//!
//! The server brings people together and names a voice channel. Nobody is moved there: this
//! person is asked, and joins like anybody else.

use bridge_game_core::games::{self, Info};
use serde_json::Value;

use super::{Cmd, s};
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command, Panel, SeekOf};
use crate::world::Results;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SeekEvent {
    /// Still looking; so many others wait for the same game.
    Seeking {
        server_id: String,
        game: &'static str,
        waiting: u64,
    },
    Refused {
        server_id: String,
        game: &'static str,
        code: String,
    },
    Found(Found),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub server_id: String,
    pub game: &'static str,
    pub channel_id: String,
    /// Everybody who was brought together, this person as well: id and name.
    pub players: Vec<(String, String)>,
}

impl SeekEvent {
    /// Nothing for news this version does not understand.
    pub fn from_json(event: &str, payload: &Value) -> Option<Self> {
        let text = |key: &str| payload[key].as_str().map(str::to_string);
        let server_id = text("serverId")?;
        let game = games::lookup(payload["game"].as_str()?)?.id;
        Some(match event {
            "games:seeking" => Self::Seeking {
                server_id,
                game,
                waiting: payload["waiting"].as_u64()?,
            },
            "games:refused" => Self::Refused {
                server_id,
                game,
                code: text("code")?,
            },
            "games:found" => {
                let player = |p: &Value| {
                    let of = |key: &str| p[key].as_str().map(str::to_string);
                    Some((of("userId")?, of("name")?))
                };
                let players = payload["players"].as_array()?;
                Self::Found(Found {
                    server_id,
                    game,
                    channel_id: text("channelId")?,
                    players: players.iter().map(player).collect::<Option<_>>()?,
                })
            }
            _ => return None,
        })
    }
}

#[derive(Debug, Default)]
pub struct Games {
    /// What is looked for, and how many others wait for it, once the server said so.
    pub seeking: Option<(SeekOf, Option<u64>)>,
    pub found: Option<Found>,
    /// How the games of the community `.0` ended.
    pub results: Option<(String, Results)>,
}

pub(crate) fn title(game: &str) -> &'static str {
    games::lookup(game).map_or("", |info| info.title)
}

impl AppState {
    pub fn games_offered(&self) -> bool {
        self.features.social_world
    }

    pub fn open_games(&mut self) -> Vec<Command> {
        self.social.games.results = None;
        self.games_due()
    }

    /// The results of the community on the screen, while the panel is open.
    pub(super) fn games_due(&mut self) -> Vec<Command> {
        let open = self.is_panel_open(Panel::Games) && self.games_offered();
        let Some(server_id) = self.selected_server.clone().filter(|_| open) else {
            return vec![];
        };
        let known = self.social.games.results.as_ref();
        if known.is_some_and(|(of, _)| *of == server_id) {
            return vec![];
        }
        let generation = self.social.next();
        let results = Results {
            generation,
            failed: false,
            shown: None,
        };
        self.social.games.results = Some((server_id.clone(), results));
        s(Cmd::Games {
            generation,
            server_id,
        })
    }

    /// Looks for others in the community on the screen. There is one search at a time.
    pub fn seek_players(&mut self, game: &'static Info) -> Vec<Command> {
        let Some(server_id) = self
            .selected_server
            .clone()
            .filter(|_| self.games_offered())
        else {
            return vec![];
        };
        let wanted = SeekOf {
            server_id,
            game: game.id,
        };
        let games = &mut self.social.games;
        games.found = None;
        games.seeking = Some((wanted.clone(), None));
        vec![Command::Seek(Some(wanted))]
    }

    pub fn stop_seeking(&mut self) -> Vec<Command> {
        match self.social.games.seeking.take() {
            Some(_) => vec![Command::Seek(None)],
            None => vec![],
        }
    }

    pub fn refuse_match(&mut self) {
        self.social.games.found = None;
    }

    /// Goes to the voice channel of the match, into its world and to the game.
    pub fn accept_match(&mut self) -> Vec<Command> {
        let Some(found) = self.social.games.found.clone() else {
            return vec![];
        };
        let mut commands = vec![];
        if self.selected_server.as_ref() != Some(&found.server_id) {
            commands.extend(self.select_server(&found.server_id));
        }
        commands.extend(self.join_voice(&found.channel_id));
        let there = |v: &crate::state::VoiceUi| v.channel_id == found.channel_id;
        if !self.voice.as_ref().is_some_and(there) {
            // In a call the reason has been said already.
            if self.call.is_none() {
                self.say(Msg::ActionFailed);
            }
            return commands;
        }
        self.social.games.found = None;
        commands.extend(self.go_to_game(found.channel_id, found.game));
        commands
    }

    pub(crate) fn apply_seek(&mut self, event: SeekEvent) -> Vec<Command> {
        let games = &mut self.social.games;
        let is_wanted = |server_id: &str, game: &str| {
            let wanted = games.seeking.as_ref();
            wanted.is_some_and(|(of, _)| of.server_id == server_id && of.game == game)
        };
        match event {
            SeekEvent::Seeking {
                server_id,
                game,
                waiting,
            } if is_wanted(&server_id, game) => {
                games.seeking = games.seeking.take().map(|(of, _)| (of, Some(waiting)));
                vec![]
            }
            SeekEvent::Refused {
                server_id,
                game,
                code,
            } if is_wanted(&server_id, game) => {
                self.say(match code.as_str() {
                    "NO_CHANNEL" => Msg::GamesNoChannel,
                    _ => Msg::GamesSeekFailed,
                });
                self.stop_seeking()
            }
            SeekEvent::Found(found) if is_wanted(&found.server_id, found.game) => {
                let words = i18n::tf(Msg::GamesFound, &[("game", title(found.game))]);
                games.found = Some(found);
                self.inbox.notice = Some(words);
                self.stop_seeking()
            }
            // It comes after this person changed their mind.
            _ => vec![],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_what_it_understands_and_nothing_else() {
        let read = SeekEvent::from_json;
        let seeking = json!({"serverId": "s", "game": "mini-golf", "waiting": 2});
        assert_eq!(
            read("games:seeking", &seeking),
            Some(SeekEvent::Seeking {
                server_id: "s".into(),
                game: "mini-golf",
                waiting: 2
            })
        );
        let found = |players: Value| {
            let all =
                json!({"serverId": "s", "game": "mini-golf", "channelId": "v", "players": players});
            read("games:found", &all)
        };
        assert!(found(json!([{"userId": "a", "name": "A"}])).is_some());
        assert!(found(json!([{"userId": "a"}])).is_none());
        assert!(found(json!("all")).is_none());
        for (event, payload) in [
            (
                "games:seeking",
                json!({"serverId": "s", "game": "chess", "waiting": 2}),
            ),
            (
                "games:seeking",
                json!({"serverId": "s", "game": "mini-golf"}),
            ),
            (
                "games:refused",
                json!({"serverId": "s", "game": "mini-golf"}),
            ),
            ("games:other", seeking),
        ] {
            assert_eq!(read(event, &payload), None, "{event} {payload}");
        }
    }
}
