//! Correlate directory reads with access changes on the authenticated socket.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;

use super::{AppState, Channel, ChannelList, Command, ConnState, DeepLinkStage, Server};

static NEXT_ACCESS_QUERY: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AccessChange {
    MembershipRevoked {
        server_id: String,
    },
    ChannelRevoked {
        server_id: String,
        channel_id: String,
    },
    /// Channels were added, renamed or deleted; what the account may do is the same.
    ChannelsChanged {
        server_id: String,
    },
    /// What the account may do in the server may be different now.
    PermissionsChanged {
        server_id: String,
    },
    /// Its name or a setting, or the own account deleted it elsewhere.
    ServerChanged,
}

impl AccessChange {
    pub fn from_realtime(event: &str, payload: &Value) -> Option<Self> {
        let field = |name: &str| {
            payload
                .get(name)?
                .as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
        };
        let server_id = field("serverId")?;
        Some(match event {
            "server:changed" => Self::ServerChanged,
            "membership:revoked" => Self::MembershipRevoked { server_id },
            "channel:access-revoked" => Self::ChannelRevoked {
                server_id,
                channel_id: field("channelId")?,
            },
            "permissions:updated" => Self::PermissionsChanged { server_id },
            "channel:expired" | "channels:changed" => Self::ChannelsChanged { server_id },
            _ => return None,
        })
    }

    /// Whether what the account may do has to be asked again.
    pub(super) fn touches_permissions(&self) -> bool {
        !matches!(self, Self::ChannelsChanged { .. } | Self::ServerChanged)
    }
}

#[derive(Debug, Default)]
pub(super) struct AccessState {
    membership_query: Option<u64>,
    channel_queries: BTreeMap<String, u64>,
    // A stale list is invisible until the account's current server answers. Keep its
    // live counts provisionally so channels whose access survives retain their state.
    stale: BTreeSet<String>,
    /// Lists that did not come, by server (`None`: the servers themselves): how often in a row, and
    /// when to ask again.
    failed: BTreeMap<Option<String>, (u32, i64)>,
}

/// Then somebody has to open the server again, or the connection to change.
const TRIES: u32 = 6;

impl AccessState {
    fn list_failed(&mut self, server: Option<&str>) {
        let now = chrono::Utc::now().timestamp_millis();
        let (times, again) = self.failed.entry(server.map(str::to_owned)).or_default();
        *again = now + (2_000 << *times);
        *times += 1;
    }

    pub(super) fn listing_is_current(&self, server_id: &str) -> bool {
        !self.stale.contains(server_id)
    }
}

impl AppState {
    pub(crate) fn allowed_channels(&self, server_id: &str) -> &[Channel] {
        if !self.access.listing_is_current(server_id) {
            return &[];
        }
        self.channels
            .get(server_id)
            .map(Vec::as_slice)
            .unwrap_or_default()
    }

    /// Request the account's membership list with an ID unique to this app process.
    pub fn reload_servers(&mut self) -> Command {
        let query = NEXT_ACCESS_QUERY.fetch_add(1, Ordering::Relaxed);
        self.access.membership_query = Some(query);
        Command::LoadServers { query }
    }

    pub(crate) fn reload_channels(&mut self, server_id: &str) -> Command {
        let query = NEXT_ACCESS_QUERY.fetch_add(1, Ordering::Relaxed);
        self.access
            .channel_queries
            .insert(server_id.to_owned(), query);
        Command::LoadChannels {
            query,
            server_id: server_id.to_owned(),
        }
    }

    /// Lists that did not come are asked for again, less and less often. Without them a server stays
    /// empty although the connection is fine.
    pub(crate) fn lists_due(&mut self, now: i64) -> Vec<Command> {
        let failed = self.access.failed.iter();
        let due = failed.filter(|(_, (times, again))| *times < TRIES && *again <= now);
        let due: Vec<_> = due.map(|(server, _)| server.clone()).collect();
        let mut commands = vec![];
        for server in due {
            match server {
                None if self.access.membership_query.is_none() => {
                    commands.push(self.reload_servers());
                }
                Some(id) if !self.servers.iter().any(|s| s.id == id) => {
                    self.access.failed.remove(&Some(id));
                }
                Some(id) if !self.access.channel_queries.contains_key(&id) => {
                    commands.push(self.reload_channels(&id));
                }
                _ => {}
            }
        }
        commands
    }

    pub(super) fn quarantine_channel_access(&mut self) {
        self.servers_loaded = false;
        self.access.membership_query = None;
        self.access.channel_queries.clear();
        self.access.failed.clear();
        self.access
            .stale
            .extend(self.servers.iter().map(|server| server.id.clone()));
        self.cancel_directory_link(None);
    }

    pub(super) fn finish_servers(
        &mut self,
        query: u64,
        result: Result<Vec<Server>, String>,
    ) -> Vec<Command> {
        if self.access.membership_query != Some(query) {
            return vec![];
        }
        self.access.membership_query = None;
        let servers = match result {
            Ok(servers) => servers,
            Err(error) => {
                self.access.list_failed(None);
                self.last_error = Some(error);
                return vec![];
            }
        };
        self.access.failed.remove(&None);
        let pictures = servers.iter().filter_map(|server| server.icon_url.clone());
        self.pictures.extend(pictures);
        let mut commands = self.install_servers(servers);
        if self.inbox.selected.is_none() {
            commands.extend(self.select_default_server());
        }
        commands.extend(self.refresh_stale_listings());
        commands
    }

    pub(super) fn install_servers(&mut self, servers: Vec<Server>) -> Vec<Command> {
        let present: BTreeSet<_> = servers.iter().map(|server| server.id.as_str()).collect();
        let removed: BTreeSet<_> = self
            .servers
            .iter()
            .map(|server| &server.id)
            .chain(self.channels.keys())
            .filter(|id| !present.contains(id.as_str()))
            .cloned()
            .collect();
        self.servers = servers;
        self.servers_loaded = true;
        self.access.membership_query = None;
        removed
            .into_iter()
            .flat_map(|id| self.forget_server(&id))
            .collect()
    }

    pub(super) fn refresh_stale_listings(&mut self) -> Vec<Command> {
        // Recheck the viewed server and cached servers that contributed live unread
        // before disconnect. Other servers are rechecked when opened.
        let servers: Vec<_> = self
            .access
            .stale
            .iter()
            .filter(|id| !self.access.channel_queries.contains_key(*id))
            .filter(|id| {
                self.selected_server.as_ref() == Some(*id)
                    || self.channels.get(*id).is_some_and(|channels| {
                        channels
                            .iter()
                            .any(|channel| self.channel_unread.contains_key(&channel.id))
                    })
            })
            .cloned()
            .collect();
        servers
            .into_iter()
            .map(|server_id| self.reload_channels(&server_id))
            .collect()
    }

    pub(super) fn finish_channels(
        &mut self,
        query: u64,
        server_id: &str,
        result: Result<ChannelList, String>,
    ) -> Vec<Command> {
        if self.access.channel_queries.get(server_id) != Some(&query) {
            return vec![];
        }
        self.access.channel_queries.remove(server_id);
        if !self.servers.iter().any(|server| server.id == server_id) {
            return vec![];
        }
        let list = match result {
            Ok(list) => list,
            Err(error) => {
                self.access.list_failed(Some(server_id));
                self.last_error = Some(error);
                return vec![];
            }
        };
        self.access.failed.remove(&Some(server_id.to_owned()));
        let was_stale = !self.access.listing_is_current(server_id);
        let mut commands = self.install_channels(server_id, list);
        if self.selected_server.as_deref() != Some(server_id)
            || self.inbox.selected.is_some()
            || self.pending_deep_link.is_some()
        {
            return commands;
        }
        if self.selected_channel.is_none() {
            if let Some(channel_id) = self
                .text_channels(server_id)
                .first()
                .map(|channel| channel.id.clone())
            {
                commands.extend(self.select_channel(&channel_id));
            }
        } else if was_stale {
            if self.hidden_in_tray {
                self.refresh_history_on_restore = true;
            } else {
                commands.extend(self.refresh_open_history());
            }
        }
        commands
    }

    pub(super) fn install_channels(&mut self, server_id: &str, list: ChannelList) -> Vec<Command> {
        let ChannelList {
            mut channels,
            categories,
        } = list;
        self.categories.insert(server_id.to_owned(), categories);
        channels.retain(|channel| {
            channel
                .server_id
                .as_deref()
                .is_none_or(|id| id == server_id)
        });
        self.access.channel_queries.remove(server_id);
        self.access.stale.remove(server_id);
        let previous = self
            .channels
            .insert(server_id.to_owned(), channels)
            .unwrap_or_default();
        let removed: Vec<_> = previous
            .into_iter()
            .filter(|channel| {
                !self
                    .allowed_channels(server_id)
                    .iter()
                    .any(|current| current.id == channel.id)
            })
            .map(|channel| channel.id)
            .collect();
        removed
            .into_iter()
            .filter_map(|id| self.forget_channel(&id))
            .collect()
    }

    pub(super) fn on_access_change(&mut self, change: AccessChange) -> Vec<Command> {
        let touches_permissions = change.touches_permissions();
        let (server_id, revoked_channel) = match change {
            AccessChange::MembershipRevoked { server_id } => {
                self.draw = None; // drop canvas on membership revocation
                self.clear_search_on_access_change(&server_id);
                let mut commands = self.forget_server(&server_id);
                self.access.membership_query = None;
                self.cancel_directory_link(None);
                if self.can_refresh_access() {
                    commands.push(self.reload_servers());
                }
                return commands;
            }
            AccessChange::ChannelRevoked {
                server_id,
                channel_id,
            } => (server_id, Some(channel_id)),
            AccessChange::ChannelsChanged { server_id }
            | AccessChange::PermissionsChanged { server_id } => (server_id, None),
            AccessChange::ServerChanged => {
                return match self.can_refresh_access() {
                    true => vec![self.reload_servers()],
                    false => vec![],
                };
            }
        };
        self.clear_search_on_access_change(&server_id);
        let rules = touches_permissions && self.selected_server.as_ref() == Some(&server_id);
        if !self.servers.iter().any(|server| server.id == server_id) {
            return vec![];
        }
        let mut commands = Vec::new();
        if let Some(channel_id) = revoked_channel
            && let Some(channels) = self.channels.get_mut(&server_id)
            && channels.iter().any(|channel| channel.id == channel_id)
        {
            channels.retain(|channel| channel.id != channel_id);
            commands.extend(self.forget_channel(&channel_id));
            // Drop canvas if the revoked channel is the joined canvas.
            if self.draw.as_ref().and_then(|d| d.channel_id.as_deref()) == Some(channel_id.as_str())
            {
                self.draw = None;
            }
        }
        self.cancel_directory_link(Some(&server_id));
        self.access.channel_queries.remove(&server_id);
        self.access.stale.insert(server_id.clone());
        if self.can_refresh_access() {
            commands.push(self.reload_channels(&server_id));
            if rules {
                commands.extend(self.rules_changed());
            }
        }
        commands
    }

    fn can_refresh_access(&self) -> bool {
        !matches!(
            self.conn,
            Some(ConnState::Reconnecting | ConnState::Offline)
        )
    }

    fn cancel_directory_link(&mut self, server: Option<&str>) {
        let Some(request) = &self.pending_deep_link else {
            return;
        };
        let stale = match &request.stage {
            DeepLinkStage::LoadingServers { .. } => server.is_none(),
            DeepLinkStage::LookingUpChannel { server_id, .. } => {
                server.is_none_or(|id| id == server_id)
            }
            _ => false,
        };
        if stale {
            self.pending_deep_link = None;
            self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::LinkStale).into());
        }
    }

    fn forget_server(&mut self, server_id: &str) -> Vec<Command> {
        self.servers.retain(|server| server.id != server_id);
        self.access.stale.remove(server_id);
        self.access.channel_queries.remove(server_id);
        self.categories.remove(server_id);
        let channels = self.channels.remove(server_id).unwrap_or_default();
        let mut commands: Vec<_> = channels
            .iter()
            .filter_map(|channel| self.forget_channel(&channel.id))
            .collect();
        if self.selected_server.as_deref() == Some(server_id) {
            self.selected_server = None;
            if let Some(channel_id) = self.selected_channel.clone() {
                commands.extend(self.forget_channel(&channel_id));
            }
        }
        commands
    }

    fn forget_channel(&mut self, channel_id: &str) -> Option<Command> {
        self.channel_unread.remove(channel_id);
        self.logs.remove(channel_id);
        if self
            .inbox
            .thread
            .as_ref()
            .is_some_and(|thread| thread.channel_id == channel_id)
        {
            let _ = self.close_thread();
        }
        if self
            .inbox
            .editing
            .as_ref()
            .is_some_and(|draft| draft.channel_id == channel_id)
        {
            self.cancel_edit();
        }
        if self.selected_channel.as_deref() == Some(channel_id) {
            self.selected_channel = None;
            return Some(Command::LeaveChannel {
                channel_id: channel_id.to_owned(),
            });
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(id: &str) -> Server {
        serde_json::from_value(serde_json::json!({ "_id": id, "name": id })).unwrap()
    }

    #[test]
    fn a_list_that_did_not_come_is_asked_for_again_but_not_for_ever() {
        let mut s = AppState::default();
        let Command::LoadServers { query } = s.reload_servers() else {
            panic!()
        };
        s.finish_servers(query, Err("broken".into()));
        let start = chrono::Utc::now().timestamp_millis();
        assert_eq!(s.lists_due(start), []);
        let again = s.lists_due(start + 2_500);
        let [Command::LoadServers { query }] = again[..] else {
            panic!("{again:?}")
        };
        assert_eq!(s.lists_due(start + 2_500), [], "an answer is waited for");
        s.finish_servers(query, Ok(vec![server("s1")]));
        assert_eq!(s.lists_due(start + 90_000), []);

        let mut commands = vec![s.reload_channels("s1")];
        for attempt in 1..=TRIES {
            let [Command::LoadChannels { query, .. }] = commands[..] else {
                panic!("{attempt}: {commands:?}")
            };
            s.finish_channels(query, "s1", Err("broken".into()));
            let wait = 2_000 << (attempt - 1);
            assert_eq!(s.lists_due(start + wait - 100), [], "{attempt}");
            commands = s.lists_due(start + wait + 5_000);
        }
        assert_eq!(commands, []);

        // One that comes ends it, and so does a server that is gone.
        let Command::LoadChannels { query, .. } = s.reload_channels("s1") else {
            panic!()
        };
        let list = ChannelList {
            channels: vec![],
            categories: vec![],
        };
        s.finish_channels(query, "s1", Ok(list));
        assert!(s.access.failed.is_empty());
        s.access.list_failed(Some("gone"));
        assert_eq!(s.lists_due(start + 90_000), []);
        assert!(s.access.failed.is_empty());
    }
}
