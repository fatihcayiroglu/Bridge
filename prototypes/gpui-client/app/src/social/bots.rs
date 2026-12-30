//! The bots of the open server and their commands, the catalog of published bots, and the webhooks
//! of the open channel, and the programs told what happens on the server.

use bridge_net::{BotCommand, CommandGate, Feed, FeedDraft, ListedBot, ServerBot, Webhook};

use super::{Cmd, Listing, MANAGE_SERVER, s};
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command, ConnState, Panel, Secret};

const USE_BOT_COMMANDS: u64 = 1 << 21;
const MANAGE_WEBHOOKS: u64 = 1 << 24;
const RETRY_MS: i64 = 30_000;

/// What is read: of which server and channel, and what this person may see of it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BotScope {
    pub server: String,
    pub commands: bool,
    /// The bots themselves and the catalog.
    pub manage: bool,
    /// The channel whose webhooks are shown.
    pub channel: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BotPage {
    pub commands: Vec<BotCommand>,
    pub own: Vec<ServerBot>,
    pub listed: Vec<ListedBot>,
    /// Ids of the listed ones this server has.
    pub installed: Vec<String>,
    pub hooks: Vec<Webhook>,
    pub feeds: Vec<Feed>,
    /// What the commands of the bots here need.
    pub gates: Vec<CommandGate>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BotChange {
    Create {
        name: String,
        about: String,
    },
    NewToken(String),
    Publish {
        id: String,
        on: bool,
    },
    Delete(String),
    Install {
        id: String,
        scopes: Vec<String>,
    },
    Uninstall(String),
    CreateHook(String),
    DeleteHook(String),
    /// A new one without an id.
    Feed {
        id: Option<String>,
        draft: FeedDraft,
    },
    TryFeed(String),
    DeleteFeed(String),
    /// What this server asks for before a command may be used.
    Gate {
        gate: CommandGate,
        permission: Option<String>,
    },
}

impl BotChange {
    /// What cannot be taken back, or lets a stranger in, is asked about first.
    fn asks(&self) -> bool {
        matches!(
            self,
            Self::NewToken(_)
                | Self::Delete(_)
                | Self::Install { .. }
                | Self::Uninstall(_)
                | Self::DeleteHook(_)
                | Self::DeleteFeed(_)
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BotWriting {
    Bot,
    Hook,
    /// A new one, or the one with this id.
    Feed(Option<String>),
}

#[derive(Debug, Default)]
pub struct Bots {
    asked: Option<BotScope>,
    asked_at: i64,
    pub list: Listing<BotPage>,
    pub writing: Option<BotWriting>,
    /// What the program being written about is told of.
    pub feed_events: Vec<String>,
    pub refused: Option<String>,
    pub asking: Option<BotChange>,
    /// The command a permission is being chosen for.
    pub gating: Option<CommandGate>,
    /// A token or an address the server says only once, until it is put away.
    pub secret: Option<Secret>,
    pub(crate) clear_fields: bool,
    /// Name and address of the one being changed.
    pub(crate) fill: Option<[String; 2]>,
}

impl Bots {
    pub(super) fn of_another_account() -> Self {
        Bots {
            clear_fields: true,
            ..Bots::default()
        }
    }

    pub(super) fn interrupted(&mut self) {
        (self.list.loading, self.list.changing) = (false, false);
        self.asked = None;
    }

    pub fn changing(&self) -> bool {
        self.list.changing
    }
}

impl AppState {
    pub fn may_command_bots(&self) -> bool {
        self.may(USE_BOT_COMMANDS)
    }

    pub fn may_manage_bots(&self) -> bool {
        self.may(MANAGE_SERVER)
    }

    /// The channel webhooks are made for, if this person may.
    pub fn webhook_channel(&self) -> Option<&str> {
        let channel = self.channel(self.channel_on_screen()?)?;
        (channel.is_text() && self.may(MANAGE_WEBHOOKS)).then_some(&channel.id)
    }

    fn bot_scope(&self) -> Option<BotScope> {
        let (server, _) = self.social.permissions.as_ref()?;
        let open = self.selected_server.as_ref() == Some(server);
        open.then(|| BotScope {
            server: server.clone(),
            commands: self.may_command_bots(),
            manage: self.may_manage_bots(),
            channel: self.webhook_channel().map(str::to_string),
        })
    }

    /// Read everything again.
    pub fn open_bots(&mut self, now: i64) -> Vec<Command> {
        let bots = &mut self.social.bots;
        bots.asked = None;
        (bots.asking, bots.secret) = (None, None);
        self.write_bot(None);
        self.bots_due(now)
    }

    pub(super) fn bots_due(&mut self, now: i64) -> Vec<Command> {
        if !self.is_panel_open(Panel::Bots) {
            // What was said once does not stay in memory behind a closed panel.
            self.social.bots.secret = None;
            return vec![];
        }
        let scope = self.bot_scope();
        let bots = &mut self.social.bots;
        let same = bots.asked == scope;
        let failed = bots.list.error.is_some() && now - bots.asked_at >= RETRY_MS;
        let Some(scope) = scope.filter(|_| !bots.list.loading && (!same || failed)) else {
            return vec![];
        };
        if !same {
            // The commands of the server stay while another channel of it is opened.
            let server = bots.asked.as_ref().map(|asked| &asked.server);
            if server != Some(&scope.server) {
                bots.list = Listing::default();
                bots.secret = None;
            } else if let Some(page) = &mut bots.list.items {
                page.hooks.clear();
            }
            (bots.writing, bots.asking) = (None, None);
            bots.gating = None;
        }
        bots.asked_at = now;
        bots.asked = Some(scope);
        self.read_bots(None)
    }

    fn read_bots(&mut self, change: Option<BotChange>) -> Vec<Command> {
        let online = self.conn == Some(ConnState::Online);
        let Some(scope) = self.social.bots.asked.clone().filter(|_| online) else {
            return vec![];
        };
        let generation = self.social.next();
        let bots = &mut self.social.bots;
        if !bots.list.ask(generation, change.is_some()) {
            return vec![];
        }
        (bots.refused, bots.asking) = (None, None);
        bots.gating = None;
        s(Cmd::Bots {
            generation,
            scope,
            change,
        })
    }

    /// The first press on something that is asked about only asks.
    pub fn change_bots(&mut self, change: BotChange) -> Vec<Command> {
        let bots = &mut self.social.bots;
        if change.asks() && bots.asking.as_ref() != Some(&change) {
            bots.asking = Some(change);
            return vec![];
        }
        self.read_bots(Some(change))
    }

    pub fn write_bot(&mut self, writing: Option<BotWriting>) {
        let bots = &mut self.social.bots;
        (bots.writing, bots.refused) = (writing, None);
        (bots.clear_fields, bots.fill) = (true, None);
        bots.feed_events = vec!["message:new".into()];
        let Some(BotWriting::Feed(Some(id))) = &bots.writing else {
            return;
        };
        let feeds = bots.list.items.iter().flat_map(|page| &page.feeds);
        match feeds.into_iter().find(|feed| &feed.id == id) {
            Some(feed) => {
                bots.fill = Some([feed.name.clone(), feed.url.clone()]);
                bots.feed_events = feed.events.clone();
            }
            None => bots.writing = None,
        }
    }

    pub fn toggle_feed_event(&mut self, event: &str) {
        let chosen = &mut self.social.bots.feed_events;
        match chosen.iter().position(|one| one == event) {
            Some(at) => drop(chosen.remove(at)),
            None => chosen.push(event.into()),
        }
    }

    /// An empty `secret` leaves the one there is.
    pub fn submit_feed(&mut self, name: &str, url: &str, secret: &str) -> Vec<Command> {
        let bots = &mut self.social.bots;
        let Some(BotWriting::Feed(id)) = bots.writing.clone() else {
            return vec![];
        };
        let [name, url, secret] = [name, url, secret].map(|text| text.trim().to_string());
        let wrong = if name.is_empty() {
            Msg::AssetNameNeeded
        } else if !url.starts_with("https://") && !url.starts_with("http://") {
            Msg::FeedAddressNeeded
        } else if bots.feed_events.is_empty() {
            Msg::FeedEventNeeded
        } else {
            let draft = FeedDraft {
                name: Some(name),
                url: Some(url),
                events: Some(bots.feed_events.clone()),
                secret: (!secret.is_empty()).then_some(secret),
                enabled: None,
            };
            return self.change_bots(BotChange::Feed { id, draft });
        };
        bots.refused = Some(i18n::t(wrong).into());
        vec![]
    }

    pub fn submit_bot(&mut self, name: &str, about: &str) -> Vec<Command> {
        let (name, about) = (name.trim().to_string(), about.trim().to_string());
        if name.is_empty() {
            self.social.bots.refused = Some(i18n::t(Msg::AssetNameNeeded).into());
            return vec![];
        }
        match self.social.bots.writing {
            Some(BotWriting::Bot) => self.change_bots(BotChange::Create { name, about }),
            Some(BotWriting::Hook) => self.change_bots(BotChange::CreateHook(name)),
            Some(BotWriting::Feed(_)) | None => vec![],
        }
    }

    pub(super) fn apply_bots(
        &mut self,
        generation: u64,
        made: Result<Option<Secret>, String>,
        result: Result<BotPage, String>,
    ) {
        let changed = self.social.bots.list.changing;
        if !self.social.bots.list.answer(generation, result) || !changed {
            return;
        }
        let writing = self.social.bots.writing.is_some();
        match made {
            Ok(secret) => {
                self.social.bots.secret = secret;
                if writing {
                    self.write_bot(None);
                }
            }
            // Said where the name is written.
            Err(why) if writing => self.social.bots.refused = Some(why),
            Err(why) => self.inbox.notice = Some(why),
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::social::Event;

    fn open(bits: u64) -> (AppState, BotScope) {
        let mut s = AppState::default();
        s.conn = Some(ConnState::Online);
        s.me = Some(serde_json::from_value(json!({"_id": "u1", "username": "u"})).unwrap());
        s.selected_server = Some("s1".into());
        s.social.permissions = Some(("s1".into(), bits));
        s.toggle_panel(Panel::Bots);
        let sent = s.open_bots(1_000);
        let [Command::Social(Cmd::Bots { scope, .. })] = &sent[..] else {
            panic!("{sent:?}")
        };
        let scope = scope.clone();
        (s, scope)
    }

    fn answer(s: &mut AppState, made: Result<Option<Secret>, String>) {
        s.apply_social(Event::Bots {
            generation: s.social.bots.list.generation,
            made,
            result: Ok(BotPage::default()),
        });
    }

    #[test]
    fn only_what_this_person_may_see_is_read() {
        let (_, scope) = open(USE_BOT_COMMANDS);
        assert!(scope.commands && !scope.manage);
        let (mut s, scope) = open(MANAGE_SERVER);
        assert!(!scope.commands && scope.manage);
        assert!(s.bots_due(60_000).is_empty(), "it is being read");
        answer(&mut s, Ok(None));
        assert!(s.bots_due(60_000).is_empty(), "nothing changed");
        s.social.permissions = Some(("s1".into(), 0));
        assert_eq!(s.bots_due(60_000).len(), 1, "the permissions did");
    }

    #[test]
    fn a_token_is_shown_until_the_panel_is_closed() {
        let (mut s, _) = open(MANAGE_SERVER);
        answer(&mut s, Ok(None));
        s.write_bot(Some(BotWriting::Bot));
        assert!(s.submit_bot("  ", "").is_empty());
        assert!(s.social.bots.refused.is_some());
        assert_eq!(s.submit_bot(" Yardımcı ", "x").len(), 1);
        assert!(s.submit_bot("Yardımcı", "x").is_empty(), "once");
        answer(&mut s, Ok(Some(Secret::new("jeton"))));
        assert!(s.social.bots.writing.is_none());
        assert!(!format!("{:?}", s.social.bots).contains("jeton"));
        s.toggle_panel(Panel::Bots);
        s.bots_due(2_000);
        assert!(s.social.bots.secret.is_none());
    }

    #[test]
    fn another_program_is_told_what_was_chosen() {
        let (mut s, _) = open(MANAGE_SERVER);
        let feed = json!({"_id": "f", "name": "CI", "url": "https://ci.example/x", "enabled": true,
            "events": ["*"]});
        s.apply_social(Event::Bots {
            generation: s.social.bots.list.generation,
            made: Ok(None),
            result: Ok(BotPage {
                feeds: vec![serde_json::from_value(feed).unwrap()],
                ..BotPage::default()
            }),
        });
        s.write_bot(Some(BotWriting::Feed(None)));
        assert!(s.submit_feed("CI", "ci.example", "").is_empty());
        s.toggle_feed_event("message:new");
        assert!(s.submit_feed("CI", "https://ci.example", "").is_empty());
        assert!(s.social.bots.refused.is_some(), "about nothing");
        s.toggle_feed_event("member:join");
        let sent = s.submit_feed("CI", "https://ci.example", " ");
        let [Command::Social(Cmd::Bots { change, .. })] = &sent[..] else {
            panic!("{sent:?}")
        };
        let Some(BotChange::Feed { id: None, draft }) = change else {
            panic!("{change:?}")
        };
        assert_eq!(draft.events.as_deref().unwrap(), ["member:join"]);
        assert!(draft.secret.is_none());
        s.apply_social(Event::Bots {
            generation: s.social.bots.list.generation,
            made: Err("olmaz".into()),
            result: Err("yok".into()),
        });
        assert_eq!(s.social.bots.refused.as_deref(), Some("olmaz"));
        s.write_bot(Some(BotWriting::Feed(Some("f".into()))));
        assert_eq!(
            s.social.bots.fill.as_ref().unwrap()[1],
            "https://ci.example/x"
        );
        assert_eq!(s.social.bots.feed_events, ["*"]);
        s.write_bot(Some(BotWriting::Feed(Some("gone".into()))));
        assert!(s.social.bots.writing.is_none());
    }

    #[test]
    fn a_server_asks_for_a_permission_of_its_own() {
        let (mut s, _) = open(MANAGE_SERVER);
        answer(&mut s, Ok(None));
        let gate = CommandGate {
            bot_id: "b".into(),
            kind: "slash".into(),
            name: "ban".into(),
            suggested: Some("BAN_MEMBERS".into()),
            ..CommandGate::default()
        };
        s.social.bots.gating = Some(gate.clone());
        let change = BotChange::Gate {
            gate,
            permission: Some("BAN_MEMBERS".into()),
        };
        assert_eq!(s.change_bots(change).len(), 1);
        assert!(s.social.bots.gating.is_none(), "it was chosen");
    }

    #[test]
    fn a_bot_is_added_only_after_what_it_may_do_was_shown() {
        let (mut s, _) = open(MANAGE_SERVER);
        answer(&mut s, Ok(None));
        let add = |scopes: &[&str]| BotChange::Install {
            id: "b1".into(),
            scopes: scopes.iter().map(|s| s.to_string()).collect(),
        };
        assert!(s.change_bots(add(&["commands"])).is_empty());
        let more = add(&["commands", "messages:reply"]);
        assert!(s.change_bots(more.clone()).is_empty(), "it asks for more");
        assert_eq!(s.change_bots(more).len(), 1);
        answer(&mut s, Err("consent_required".into()));
        assert!(s.inbox.notice.is_some());
    }
}
