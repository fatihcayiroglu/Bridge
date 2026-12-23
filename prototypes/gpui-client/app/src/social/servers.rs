//! A server of one's own: creating one, joining with an invite, inviting others, its channels, and
//! leaving.

use super::{Cmd, MANAGE_CHANNELS, s};
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command};
use bridge_shell::deeplink::DeepLink;

/// What the server keeps of a name; a longer one is refused or cut off there.
pub const SERVER_NAME_MAX: usize = 50;
pub const CHANNEL_NAME_MAX: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelKind {
    Text,
    Voice,
    Forum,
}

impl ChannelKind {
    pub const ALL: [ChannelKind; 3] = [Self::Text, Self::Voice, Self::Forum];

    pub fn code(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Voice => "voice",
            Self::Forum => "forum",
        }
    }
}

/// What is being written in the panel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Writing {
    Server,
    Invite,
    Channel(ChannelKind),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerChange {
    Create {
        name: String,
    },
    Channel {
        server_id: String,
        name: String,
        kind: ChannelKind,
    },
    Invite {
        server_id: String,
    },
    Leave {
        server_id: String,
    },
}

#[derive(Debug, Default)]
pub struct Servers {
    pub writing: Option<Writing>,
    pub refused: Option<String>,
    /// The link to the server with this id.
    pub invite: Option<(String, String)>,
    /// Leaving this one is being asked about.
    pub leaving: Option<String>,
    /// The change on its way.
    generation: Option<u64>,
    pub(crate) clear_field: bool,
}

impl Servers {
    pub fn changing(&self) -> bool {
        self.generation.is_some()
    }

    pub(super) fn of_another_account() -> Self {
        Servers {
            clear_field: true,
            ..Servers::default()
        }
    }

    pub(super) fn interrupted(&mut self) {
        self.generation = None;
    }
}

/// The code in what was pasted: the code alone, or a link that ends with it.
fn invite_code(text: &str) -> Option<String> {
    let text = text.trim();
    let code = match text.rsplit_once("/invite/") {
        Some((_, code)) => code.split(['?', '#', '/']).next()?,
        None => text,
    };
    let link = format!("bridge://invite/{code}");
    match bridge_shell::deeplink::parse(&link)? {
        DeepLink::Invite { code } => Some(code),
        _ => None,
    }
}

impl AppState {
    pub fn may_create_channels(&self) -> bool {
        self.may(MANAGE_CHANNELS)
    }

    pub fn write_server(&mut self, writing: Option<Writing>) {
        let servers = &mut self.social.servers;
        let same = matches!(
            (servers.writing, writing),
            (Some(Writing::Channel(_)), Some(Writing::Channel(_)))
        );
        servers.writing = writing;
        servers.refused = None;
        servers.leaving = None;
        // A name is kept while the kind of the channel is chosen.
        servers.clear_field |= !same;
    }

    fn change_server(&mut self, change: ServerChange) -> Vec<Command> {
        if self.social.servers.changing() {
            return vec![];
        }
        let generation = self.social.next();
        self.social.servers.generation = Some(generation);
        self.social.servers.refused = None;
        s(Cmd::Server { generation, change })
    }

    pub fn submit_server(&mut self, text: &str) -> Vec<Command> {
        let Some(writing) = self.social.servers.writing else {
            return vec![];
        };
        let name = text.trim().to_string();
        let selected = self.selected_server.clone();
        let wrong = match writing {
            Writing::Server if name.is_empty() => Msg::ServerNameNeeded,
            Writing::Server => return self.change_server(ServerChange::Create { name }),
            Writing::Channel(_) if name.is_empty() => Msg::ChannelNameNeeded,
            Writing::Channel(kind) => {
                let Some(server_id) = selected.filter(|_| self.may_create_channels()) else {
                    return vec![];
                };
                return self.change_server(ServerChange::Channel {
                    server_id,
                    name,
                    kind,
                });
            }
            Writing::Invite => match invite_code(text) {
                Some(code) => {
                    self.write_server(None);
                    return self.offer_deep_link(&DeepLink::Invite { code });
                }
                None => Msg::InviteBad,
            },
        };
        self.social.servers.refused = Some(i18n::t(wrong).into());
        vec![]
    }

    pub fn invite_people(&mut self) -> Vec<Command> {
        let Some(server_id) = self.selected_server.clone() else {
            return vec![];
        };
        self.social.servers.leaving = None;
        self.change_server(ServerChange::Invite { server_id })
    }

    /// The link that was made for the server on screen.
    pub fn invite_link(&self) -> Option<&str> {
        let (server, link) = self.social.servers.invite.as_ref()?;
        (self.selected_server.as_ref() == Some(server)).then_some(link)
    }

    /// The owner cannot leave: the server would have none.
    pub fn may_leave_server(&self) -> bool {
        self.selected_server.is_some() && !self.owns_selected_server()
    }

    pub fn ask_leave_server(&mut self, ask: bool) {
        let server = self.selected_server.clone();
        self.social.servers.leaving = server.filter(|_| ask && self.may_leave_server());
    }

    pub fn leave_server(&mut self) -> Vec<Command> {
        let asked = self.social.servers.leaving.take();
        match asked.filter(|id| self.selected_server.as_ref() == Some(id)) {
            Some(server_id) => self.change_server(ServerChange::Leave { server_id }),
            None => vec![],
        }
    }

    /// `result`: the new server's id, the channel's name, or the link.
    pub(super) fn apply_server(
        &mut self,
        generation: u64,
        change: ServerChange,
        result: Result<String, String>,
    ) -> Vec<Command> {
        let servers = &mut self.social.servers;
        if servers.generation != Some(generation) {
            return vec![];
        }
        servers.generation = None;
        let made = match result {
            Ok(made) => made,
            Err(why) if servers.writing.is_some() => {
                servers.refused = Some(why);
                return vec![];
            }
            Err(why) => {
                self.inbox.notice = Some(why);
                return vec![];
            }
        };
        match change {
            ServerChange::Create { .. } => {
                self.write_server(None);
                self.open_new_server(made)
            }
            ServerChange::Channel { server_id, .. } => {
                self.write_server(None);
                self.inbox.notice = Some(i18n::tf(Msg::ChannelCreated, &[("name", &made)]));
                vec![self.reload_channels(&server_id)]
            }
            ServerChange::Invite { server_id } => {
                servers.invite = Some((server_id, made));
                vec![]
            }
            ServerChange::Leave { .. } => vec![self.reload_servers()],
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::social::Event;
    use crate::state::ConnState;

    fn open(bits: u64) -> AppState {
        let mut s = AppState::default();
        s.me = Some(serde_json::from_value(json!({"_id": "u1", "username": "u1"})).unwrap());
        s.conn = Some(ConnState::Online);
        s.servers =
            serde_json::from_value(json!([{"_id": "s1", "name": "s", "ownerId": "u9"}])).unwrap();
        s.selected_server = Some("s1".into());
        s.social.permissions = Some(("s1".into(), bits));
        s
    }

    fn asked(commands: &[Command]) -> Option<(u64, ServerChange)> {
        commands.iter().find_map(|c| match c {
            Command::Social(Cmd::Server { generation, change }) => {
                Some((*generation, change.clone()))
            }
            _ => None,
        })
    }

    fn answer(s: &mut AppState, commands: &[Command], result: Result<&str, &str>) -> Vec<Command> {
        let (generation, change) = asked(commands).expect("a change");
        s.apply_social(Event::Server {
            generation,
            change,
            result: result.map(String::from).map_err(String::from),
        })
    }

    #[test]
    fn an_invite_is_a_code_or_a_link_with_one() {
        for text in [
            "a1b2_-",
            " a1b2_- ",
            "https://bridge.example/invite/a1b2_-",
            "bridge://invite/a1b2_-",
            "https://bridge.example/invite/a1b2_-?x=1",
            "https://bridge.example/invite/a1b2_-/",
        ] {
            assert_eq!(invite_code(text).as_deref(), Some("a1b2_-"), "{text}");
        }
        for text in ["", "a b", "https://bridge.example/", "/invite/", "ç"] {
            assert_eq!(invite_code(text), None, "{text}");
        }
        let mut s = open(0);
        s.write_server(Some(Writing::Invite));
        assert!(s.submit_server("a b").is_empty());
        assert!(s.social.servers.refused.is_some());
        let used = s.submit_server("a1b2");
        assert!(matches!(&used[..], [Command::UseInvite { code, .. }] if code == "a1b2"));
        assert!(s.social.servers.writing.is_none());
    }

    #[test]
    fn a_new_server_is_opened() {
        let mut s = open(0);
        s.write_server(Some(Writing::Server));
        assert!(s.submit_server("  ").is_empty() && s.social.servers.refused.is_some());
        let sent = s.submit_server(" Ev ");
        assert_eq!(
            asked(&sent).unwrap().1,
            ServerChange::Create { name: "Ev".into() }
        );
        assert!(s.submit_server("Ev").is_empty(), "one at a time");
        answer(&mut s, &sent, Err("dolu"));
        assert_eq!(s.social.servers.refused.as_deref(), Some("dolu"));
        assert!(s.social.servers.writing.is_some(), "kept, to try again");
        let sent = s.submit_server("Ev");
        let next = answer(&mut s, &sent, Ok("s2"));
        assert!(matches!(&next[..], [Command::LoadDeepLinkServers { .. }]));
        assert_eq!(s.pending_deep_link_destination(), Some("s2"));
        assert!(s.social.servers.writing.is_none() && s.social.servers.clear_field);
    }

    #[test]
    fn channels_need_the_permission() {
        let mut s = open(0);
        s.write_server(Some(Writing::Channel(ChannelKind::Voice)));
        assert!(s.submit_server("oda").is_empty());
        let mut s = open(MANAGE_CHANNELS);
        s.write_server(Some(Writing::Channel(ChannelKind::Text)));
        s.social.servers.clear_field = false;
        s.write_server(Some(Writing::Channel(ChannelKind::Voice)));
        assert!(!s.social.servers.clear_field, "the name stays");
        let sent = s.submit_server("oda");
        assert!(matches!(asked(&sent).unwrap().1,
            ServerChange::Channel { kind, .. } if kind.code() == "voice"));
        let next = answer(&mut s, &sent, Ok("oda"));
        assert!(matches!(&next[..], [Command::LoadChannels { .. }]));
        assert!(s.inbox.notice.as_deref().unwrap().contains("oda"));
    }

    #[test]
    fn leaving_is_asked_about_and_not_for_the_owner() {
        let mut s = open(0);
        assert!(s.leave_server().is_empty(), "not asked");
        s.ask_leave_server(true);
        let sent = s.leave_server();
        assert!(matches!(
            asked(&sent),
            Some((_, ServerChange::Leave { .. }))
        ));
        let next = answer(&mut s, &sent, Ok(""));
        assert!(matches!(&next[..], [Command::LoadServers { .. }]));
        s.ask_leave_server(true);
        s.selected_server = Some("s2".into());
        assert!(s.leave_server().is_empty(), "another server is open");
        let mut s = open(0);
        s.me = Some(serde_json::from_value(json!({"_id": "u9", "username": "u9"})).unwrap());
        s.ask_leave_server(true);
        assert!(s.leave_server().is_empty());
    }

    #[test]
    fn a_link_is_shown_for_its_server_only() {
        let mut s = open(0);
        let sent = s.invite_people();
        answer(&mut s, &sent, Ok("https://b/invite/x"));
        assert_eq!(s.invite_link(), Some("https://b/invite/x"));
        s.selected_server = Some("s2".into());
        assert_eq!(s.invite_link(), None);
        let sent = s.invite_people();
        s.social.reset();
        answer(&mut s, &sent, Ok("https://b/invite/y"));
        assert!(s.social.servers.invite.is_none(), "another account");
    }
}
