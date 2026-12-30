//! A server of one's own: creating one, joining with an invite, inviting others, its channels, and
//! leaving.

use std::path::PathBuf;

use bridge_net::{ChannelPlace, ChannelSetting};

use super::channels::CategoryChange;
use super::{Cmd, MANAGE_CHANNELS, s};
use crate::i18n::{self, Msg};
use crate::moderation::StepUpRetry;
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
    Stage,
}

impl ChannelKind {
    pub const ALL: [ChannelKind; 4] = [Self::Text, Self::Voice, Self::Forum, Self::Stage];

    pub fn code(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Voice => "voice",
            Self::Forum => "forum",
            Self::Stage => "stage",
        }
    }
}

/// What is being written in the panel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Writing {
    Server,
    Invite,
    Channel(ChannelKind),
    /// Another name for the open server.
    Rename,
    /// `Servers::editing`.
    Edit,
    /// A new one.
    Category,
    /// Another name for `Servers::editing`.
    CategoryName,
}

/// What is asked about before it is done.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ask {
    Leave,
    DeleteServer,
    /// Its id.
    DeleteChannel(String),
    DeleteCategory(String),
}

/// The times the server knows that are worth a button.
pub const SLOW_SECONDS: [u32; 8] = [0, 5, 10, 30, 60, 300, 3600, 21600];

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
    Rename {
        server_id: String,
        name: String,
        icon: String,
    },
    /// `None` takes the picture away.
    Picture {
        server_id: String,
        file: Option<PathBuf>,
    },
    Delete {
        server_id: String,
    },
    Edit {
        server_id: String,
        channel_id: String,
        name: String,
        topic: String,
    },
    Set {
        server_id: String,
        channel_id: String,
        setting: ChannelSetting,
    },
    Arrange {
        server_id: String,
        places: Vec<ChannelPlace>,
    },
    Category {
        server_id: String,
        change: CategoryChange,
    },
    DeleteChannel {
        server_id: String,
        channel_id: String,
    },
}

#[derive(Debug, Default)]
pub struct Servers {
    pub writing: Option<Writing>,
    pub refused: Option<String>,
    /// The link to the server with this id.
    pub invite: Option<(String, String)>,
    /// The channel, or the category, that is being changed.
    pub editing: Option<String>,
    /// About the server with this id.
    pub asking: Option<(String, Ask)>,
    /// The change on its way.
    generation: Option<u64>,
    /// Put into the fields: a name or code, and a topic.
    pub(crate) fill: Option<[String; 2]>,
}

impl Servers {
    pub fn changing(&self) -> bool {
        self.generation.is_some()
    }

    pub(super) fn of_another_account() -> Self {
        Servers {
            fill: Some(Default::default()),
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
        servers.asking = None;
        // A name is kept while the kind of the channel is chosen.
        if !same {
            servers.fill = Some(Default::default());
        }
    }

    pub(super) fn change_server(&mut self, change: ServerChange) -> Vec<Command> {
        if self.social.servers.changing() {
            return vec![];
        }
        let generation = self.social.next();
        self.social.servers.generation = Some(generation);
        self.social.servers.refused = None;
        s(Cmd::Server { generation, change })
    }

    pub fn rename_server(&mut self) {
        let server = self.open_server().filter(|_| self.owns_selected_server());
        let texts =
            server.map(|server| [server.name.clone(), server.icon.clone().unwrap_or_default()]);
        if let Some(texts) = texts {
            self.write_server(Some(Writing::Rename));
            self.social.servers.fill = Some(texts);
        }
    }

    /// `None` takes the picture of the open server away.
    pub fn server_picture(&mut self, file: Option<PathBuf>) -> Vec<Command> {
        match self
            .selected_server
            .clone()
            .filter(|_| self.may_manage_assets())
        {
            Some(server_id) => self.change_server(ServerChange::Picture { server_id, file }),
            None => vec![],
        }
    }

    pub fn open_server(&self) -> Option<&bridge_net::Server> {
        let id = self.selected_server.as_ref()?;
        self.servers.iter().find(|server| &server.id == id)
    }

    pub fn edit_channel(&mut self, channel_id: &str) -> Vec<Command> {
        let Some(channel) = self
            .channel(channel_id)
            .filter(|_| self.may_create_channels())
        else {
            return vec![];
        };
        let topic = channel.topic.clone().unwrap_or_default();
        let fill = [channel.name.clone(), topic];
        self.write_server(Some(Writing::Edit));
        self.social.servers.editing = Some(channel_id.into());
        self.social.servers.fill = Some(fill);
        self.load_rules()
    }

    /// The channel being edited, while it is in the open server.
    pub fn edited_channel(&self) -> Option<&bridge_net::Channel> {
        let servers = &self.social.servers;
        let id = servers.editing.as_ref();
        let id = id.filter(|_| servers.writing == Some(Writing::Edit))?;
        let channels = self.channels.get(self.selected_server.as_ref()?)?;
        channels.iter().find(|channel| &channel.id == id)
    }

    pub fn submit_server(&mut self, text: &str, topic: &str) -> Vec<Command> {
        let Some(writing) = self.social.servers.writing else {
            return vec![];
        };
        let name = text.trim().to_string();
        let selected = self.selected_server.clone();
        let wrong = match writing {
            Writing::Server | Writing::Rename if name.is_empty() => Msg::ServerNameNeeded,
            Writing::Server => return self.change_server(ServerChange::Create { name }),
            Writing::Channel(_) | Writing::Edit if name.is_empty() => Msg::ChannelNameNeeded,
            Writing::Category | Writing::CategoryName if name.is_empty() => Msg::CategoryNameNeeded,
            Writing::Category => return self.change_category(CategoryChange::Create(name)),
            Writing::CategoryName => {
                return match self.edited_category().map(|c| c.id.clone()) {
                    Some(id) => self.change_category(CategoryChange::Rename { id, name }),
                    None => vec![],
                };
            }
            Writing::Rename => {
                return match selected.filter(|_| self.owns_selected_server()) {
                    Some(server_id) => self.change_server(ServerChange::Rename {
                        server_id,
                        name,
                        icon: topic.trim().into(),
                    }),
                    None => vec![],
                };
            }
            Writing::Edit => {
                let channel = self.edited_channel().map(|channel| channel.id.clone());
                return match (selected, channel) {
                    (Some(server_id), Some(channel_id)) => self.change_server(ServerChange::Edit {
                        server_id,
                        channel_id,
                        name,
                        topic: topic.trim().into(),
                    }),
                    _ => vec![],
                };
            }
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
        self.social.servers.asking = None;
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

    /// The question on screen, if it is about the open server.
    pub fn server_question(&self) -> Option<&Ask> {
        let (server, ask) = self.social.servers.asking.as_ref()?;
        (self.selected_server.as_ref() == Some(server)).then_some(ask)
    }

    pub fn ask_server(&mut self, ask: Option<Ask>) {
        let ask = ask.filter(|ask| match ask {
            Ask::Leave => self.may_leave_server(),
            Ask::DeleteServer => self.owns_selected_server(),
            Ask::DeleteChannel(_) | Ask::DeleteCategory(_) => self.may_create_channels(),
        });
        self.social.servers.asking = self.selected_server.clone().zip(ask);
    }

    /// Yes to the question on screen.
    pub fn answer_server(&mut self) -> Vec<Command> {
        let ask = self.server_question().cloned();
        self.social.servers.asking = None;
        let (Some(server_id), Some(ask)) = (self.selected_server.clone(), ask) else {
            return vec![];
        };
        self.change_server(match ask {
            Ask::DeleteCategory(id) => {
                return self.change_category(CategoryChange::Delete(id));
            }
            Ask::Leave => ServerChange::Leave { server_id },
            Ask::DeleteServer => ServerChange::Delete { server_id },
            Ask::DeleteChannel(channel_id) => ServerChange::DeleteChannel {
                server_id,
                channel_id,
            },
        })
    }

    pub(super) fn server_asks_password(
        &mut self,
        generation: u64,
        change: ServerChange,
        action: String,
        scope: String,
    ) {
        if self.social.servers.generation == Some(generation) {
            self.social.servers.generation = None;
            self.ask_password(action, scope, StepUpRetry::Server(change));
        }
    }

    /// The password was right.
    pub(crate) fn retry_server(&mut self, change: ServerChange) -> Vec<Command> {
        self.change_server(change)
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
            // Said where it was asked for.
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
            ServerChange::Leave { .. } | ServerChange::Delete { .. } => {
                vec![self.reload_servers()]
            }
            ServerChange::Picture { .. } => vec![self.reload_servers()],
            ServerChange::Rename { .. } => {
                self.write_server(None);
                self.inbox.notice = Some(i18n::t(Msg::ServerSaved).into());
                vec![self.reload_servers()]
            }
            ServerChange::Edit { server_id, .. } => {
                self.write_server(None);
                vec![self.reload_channels(&server_id)]
            }
            ServerChange::Category { server_id, change } => {
                if matches!(
                    change,
                    CategoryChange::Create(_) | CategoryChange::Rename { .. }
                ) {
                    self.write_server(None);
                }
                vec![self.reload_channels(&server_id)]
            }
            ServerChange::Set { server_id, .. }
            | ServerChange::Arrange { server_id, .. }
            | ServerChange::DeleteChannel { server_id, .. } => {
                vec![self.reload_channels(&server_id)]
            }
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
        assert!(s.submit_server("a b", "").is_empty());
        assert!(s.social.servers.refused.is_some());
        let used = s.submit_server("a1b2", "");
        assert!(matches!(&used[..], [Command::UseInvite { code, .. }] if code == "a1b2"));
        assert!(s.social.servers.writing.is_none());
    }

    #[test]
    fn a_new_server_is_opened() {
        let mut s = open(0);
        s.write_server(Some(Writing::Server));
        assert!(s.submit_server("  ", "").is_empty() && s.social.servers.refused.is_some());
        let sent = s.submit_server(" Ev ", "");
        assert_eq!(
            asked(&sent).unwrap().1,
            ServerChange::Create { name: "Ev".into() }
        );
        assert!(s.submit_server("Ev", "").is_empty(), "one at a time");
        answer(&mut s, &sent, Err("dolu"));
        assert_eq!(s.social.servers.refused.as_deref(), Some("dolu"));
        assert!(s.social.servers.writing.is_some(), "kept, to try again");
        let sent = s.submit_server("Ev", "");
        let next = answer(&mut s, &sent, Ok("s2"));
        assert!(matches!(&next[..], [Command::LoadDeepLinkServers { .. }]));
        assert_eq!(s.pending_deep_link_destination(), Some("s2"));
        assert!(s.social.servers.writing.is_none() && s.social.servers.fill.is_some());
    }

    #[test]
    fn channels_need_the_permission() {
        let mut s = open(0);
        s.write_server(Some(Writing::Channel(ChannelKind::Voice)));
        assert!(s.submit_server("oda", "").is_empty());
        let mut s = open(MANAGE_CHANNELS);
        s.write_server(Some(Writing::Channel(ChannelKind::Text)));
        s.social.servers.fill = None;
        s.write_server(Some(Writing::Channel(ChannelKind::Voice)));
        assert!(s.social.servers.fill.is_none(), "the name stays");
        let sent = s.submit_server("oda", "");
        assert!(matches!(asked(&sent).unwrap().1,
            ServerChange::Channel { kind, .. } if kind.code() == "voice"));
        let next = answer(&mut s, &sent, Ok("oda"));
        assert!(matches!(&next[..], [Command::LoadChannels { .. }]));
        assert!(s.inbox.notice.as_deref().unwrap().contains("oda"));
    }

    #[test]
    fn leaving_is_asked_about_and_not_for_the_owner() {
        let mut s = open(0);
        assert!(s.answer_server().is_empty(), "not asked");
        s.ask_server(Some(Ask::Leave));
        let sent = s.answer_server();
        assert!(matches!(
            asked(&sent),
            Some((_, ServerChange::Leave { .. }))
        ));
        let next = answer(&mut s, &sent, Ok(""));
        assert!(matches!(&next[..], [Command::LoadServers { .. }]));
        s.ask_server(Some(Ask::Leave));
        s.selected_server = Some("s2".into());
        assert!(s.answer_server().is_empty(), "another server is open");
        let mut s = open(0);
        s.me = Some(serde_json::from_value(json!({"_id": "u9", "username": "u9"})).unwrap());
        s.ask_server(Some(Ask::Leave));
        assert!(s.answer_server().is_empty());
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

    #[test]
    fn a_channel_is_changed_with_what_it_had() {
        let mut s = open(MANAGE_CHANNELS);
        let channels = json!([
            {"_id": "c1", "serverId": "s1", "name": "genel", "topic": "eski", "slowmode": 30},
            {"_id": "v1", "serverId": "s1", "name": "lobi", "type": "voice"}
        ]);
        let channels = serde_json::from_value(channels).unwrap();
        s.channels.insert("s1".into(), channels);
        s.edit_channel("c1");
        assert_eq!(s.social.servers.fill.take().unwrap(), ["genel", "eski"]);
        assert_eq!(s.slow_mode(), Some(30));
        let sent = s.set_channel(ChannelSetting::Slow(5));
        assert!(matches!(
            asked(&sent).unwrap().1,
            ServerChange::Set {
                setting: ChannelSetting::Slow(5),
                ..
            }
        ));
        let next = answer(&mut s, &sent, Ok(""));
        assert!(matches!(&next[..], [Command::LoadChannels { .. }]));
        assert!(s.social.servers.fill.is_none(), "what was typed stays");
        let sent = s.submit_server("sohbet", " yeni ");
        assert!(matches!(asked(&sent).unwrap().1,
            ServerChange::Edit { name, topic, .. } if name == "sohbet" && topic == "yeni"));
        answer(&mut s, &sent, Ok(""));
        assert!(s.edited_channel().is_none());
        s.edit_channel("v1");
        assert_eq!(s.slow_mode(), None, "nobody writes there");
        s.social.permissions = Some(("s1".into(), 0));
        s.write_server(None);
        s.edit_channel("c1");
        assert!(s.social.servers.writing.is_none(), "not allowed");
    }

    #[test]
    fn deleting_is_asked_about_and_waits_for_the_password() {
        let mut s = open(MANAGE_CHANNELS);
        s.ask_server(Some(Ask::DeleteServer));
        assert!(s.answer_server().is_empty(), "only the owner");
        s.ask_server(Some(Ask::DeleteChannel("c1".into())));
        let sent = s.answer_server();
        let (generation, change) = asked(&sent).unwrap();
        s.apply_social(Event::ServerPassword {
            generation,
            change: change.clone(),
            action: "channel.delete".into(),
            scope: "destructive-admin".into(),
        });
        assert!(!s.social.servers.changing());
        let sent = s.submit_step_up("parola");
        let generation = match &sent[..] {
            [Command::Moderation(crate::moderation::Cmd::SubmitStepUp { generation, .. })] => {
                *generation
            }
            other => panic!("{other:?}"),
        };
        let again = s.apply_moderation(crate::moderation::Event::StepUpGranted {
            scope: "destructive-admin".into(),
            generation,
        });
        assert_eq!(asked(&again).unwrap().1, change);
    }

    #[test]
    fn news_about_the_server_does_not_lose_an_answer() {
        use crate::state::{AccessChange, NetEvent};
        let mut s = open(MANAGE_CHANNELS);
        let server_id = "s1".to_string();
        let sent = s.invite_people();
        for change in [
            AccessChange::ChannelsChanged {
                server_id: server_id.clone(),
            },
            AccessChange::ServerChanged,
            AccessChange::PermissionsChanged { server_id },
        ] {
            s.apply(NetEvent::AccessChanged(change));
        }
        assert!(s.social.servers.changing(), "still waited for");
        assert!(s.may_create_channels(), "until the new answer is there");
        answer(&mut s, &sent, Ok("http://x/invite/a"));
        assert!(s.invite_link().is_some());
        s.apply(NetEvent::Connection(ConnState::Offline));
        assert!(!s.may_create_channels());
    }
}
