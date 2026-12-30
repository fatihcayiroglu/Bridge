//! Native message search (workstream G7): `/ara <query>` in the composer, results
//! in a sidebar panel (messages with channelName + highlight, channels, members).
//! Clicking a result resolves through the existing channel selection, so a result
//! from another server switches the server first.
//!
//! Pure reducer + backend commands; see `messaging/mod.rs`. The wire types come
//! from `bridge_net::g7`, which mirror the real server contract
//! (`GET /api/v1/search`); every route re-authorizes server-side, so the client
//! never treats a result as authority.
//!
//! Hardening (Stage 1b): every search carries a monotonically increasing request
//! generation; stale responses (from a superseded request) are dropped. Results are
//! cleared when the searched server or channel loses access. Pagination uses the
//! server's offset/limit contract with stable offsets and client-side deduplication
//! by message id across pages.

use std::collections::BTreeSet;

use bridge_net::{SearchChannel, SearchMessage, SearchResults, User};

use crate::state::Command;

static NEXT_SEARCH_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn next_generation() -> u64 {
    NEXT_SEARCH_GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1
}

/// A generation strictly greater than `current`. Raising the shared counter first (instead of
/// clamping only the returned value) keeps every later request ahead of it too, so no response
/// can match a superseded generation.
fn next_generation_after(current: u64) -> u64 {
    NEXT_SEARCH_GENERATION.fetch_max(current, std::sync::atomic::Ordering::Relaxed);
    next_generation()
}

/// Backend work for search (wrapped in `state::Command::Search`).
#[derive(Debug, Clone, PartialEq)]
pub enum Cmd {
    /// `GET /api/v1/search` with membership + channel-visibility allowlists pushed
    /// into the query server-side. `generation` is unique per request so stale
    /// responses can be detected and dropped.
    Search {
        generation: u64,
        server_id: String,
        channel_id: Option<String>,
        query: String,
        limit: u32,
        offset: u32,
    },
}

/// Backend → state search events (wrapped in `state::NetEvent::Search`).
#[derive(Debug, Clone)]
pub enum Event {
    Search {
        generation: u64,
        results: SearchResults,
    },
    SearchFailed {
        generation: u64,
        error: String,
    },
}

/// One search result row shown in the panel.
#[derive(Debug, Clone, PartialEq)]
pub enum Hit {
    Message { message: Box<SearchMessage> },
    Channel { channel: SearchChannel },
    Member { user: User },
}

/// This many older pages are read for one message.
const SEEK_PAGES: u8 = 40;

/// A message that is looked for in the history of its channel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Seek {
    channel: String,
    id: String,
    pages: u8,
}

/// Search results held by the reducer (replaced wholesale per query — snapshot
/// semantics, like the channel list).
#[derive(Debug, Default, Clone)]
pub struct Search {
    pub query: String,
    pub hits: Vec<Hit>,
    pub has_more: bool,
    pub error: Option<String>,
    pub loading: bool,
    /// The request generation currently in flight or last completed. Responses from
    /// older generations are rejected as stale.
    pub generation: u64,
    /// Message ids already returned, so paging never duplicates a hit.
    pub seen_ids: BTreeSet<String>,
    /// Index of the keyboard-selected hit within `hits`, clamped on change.
    pub selected: usize,
}

const SEARCH_PAGE: u32 = 25;

/// Minimum query length the server itself enforces (below that it returns empty).
const MIN_QUERY_LEN: usize = 2;

fn m(cmd: Cmd) -> Command {
    Command::Search(cmd)
}

impl crate::state::AppState {
    /// Start a search on the selected server. Rejects empty/too-short queries and
    /// searches on servers this account is not a member of (fail-closed).
    pub fn start_search(&mut self, server_id: &str, query: &str) -> Vec<Command> {
        let trimmed = query.trim();
        if trimmed.len() < MIN_QUERY_LEN {
            self.clear_search();
            self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::SearchTooShort).into());
            return vec![];
        }
        let Some(server) = self.servers.iter().find(|s| s.id == server_id) else {
            self.clear_search();
            self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::SearchForbidden).into());
            return vec![];
        };
        if server.id != self.selected_server.as_deref().unwrap_or("") {
            self.clear_search();
            self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::ChooseServerFirst).into());
            return vec![];
        }
        let generation = next_generation();
        self.search = Some(Search {
            query: trimmed.to_string(),
            hits: Vec::new(),
            has_more: false,
            error: None,
            loading: true,
            generation,
            seen_ids: BTreeSet::new(),
            selected: 0,
        });
        let channel_id = self.search_channel();
        vec![m(Cmd::Search {
            generation,
            server_id: server.id.clone(),
            channel_id,
            query: trimmed.to_string(),
            limit: SEARCH_PAGE,
            offset: 0,
        })]
    }

    fn search_channel(&self) -> Option<String> {
        let open = self.selected_channel.clone();
        open.filter(|_| !self.search_widely)
    }

    /// Load the next page of the current search. Offset advances by the number of
    /// hits already shown, so offsets are stable across pages.
    pub fn load_older_search(&mut self) -> Vec<Command> {
        let Some(search) = self.search.as_mut() else {
            return vec![];
        };
        if search.loading || !search.has_more {
            return vec![];
        }
        let offset = search.hits.len() as u32;
        let generation = next_generation_after(search.generation);
        search.generation = generation;
        search.loading = true;
        let query = search.query.clone();
        let server_id = self.selected_server.clone().unwrap_or_default();
        let channel_id = self.search_channel();
        vec![m(Cmd::Search {
            generation,
            server_id,
            channel_id,
            query,
            limit: SEARCH_PAGE,
            offset,
        })]
    }

    /// Apply one backend search event. Responses whose generation does not match the
    /// current request are treated as stale and dropped.
    pub(crate) fn apply_search(&mut self, ev: Event) -> Vec<Command> {
        match ev {
            Event::Search {
                generation,
                results,
            } => {
                let Some(search) = self.search.as_mut() else {
                    return vec![];
                };
                if generation != search.generation {
                    // Stale response from a superseded request; ignore.
                    return vec![];
                }
                search.loading = false;
                let mut hits: Vec<Hit> = results
                    .messages
                    .into_iter()
                    .filter(|m| search.seen_ids.insert(m.message.id.clone()))
                    .map(|m| Hit::Message {
                        message: Box::new(m),
                    })
                    .collect();
                hits.extend(
                    results
                        .channels
                        .into_iter()
                        .map(|c| Hit::Channel { channel: c }),
                );
                hits.extend(results.members.into_iter().map(|u| Hit::Member { user: u }));
                // Stable order: messages first, then channels, then members — the
                // server already ranks within each class.
                search.hits.extend(hits);
                search.has_more = results.has_more;
                vec![]
            }
            Event::SearchFailed { generation, error } => {
                if let Some(search) = self.search.as_mut()
                    && generation == search.generation
                {
                    search.loading = false;
                    search.error = Some(error.clone());
                }
                self.inbox.notice = Some(format!("Arama: {error}"));
                vec![]
            }
        }
    }

    /// Go to a message, however long ago it was written.
    pub fn seek(&mut self, channel: &str, id: &str) -> Vec<Command> {
        self.seeking = Some(Seek {
            channel: channel.into(),
            id: id.into(),
            pages: 0,
        });
        self.select_channel(channel)
    }

    /// The next older page, while the message that is looked for was not in the last one.
    pub(crate) fn seek_due(&mut self) -> Vec<Command> {
        let Some(seek) = self.seeking.as_mut() else {
            return vec![];
        };
        let here = self.inbox.selected.is_none();
        if !here || self.selected_channel.as_ref() != Some(&seek.channel) {
            self.seeking = None;
            return vec![];
        }
        let Some(log) = self.logs.get(&seek.channel).filter(|log| log.loaded) else {
            return vec![];
        };
        if log.loading_older || log.index_of(&seek.id).is_some() {
            return vec![];
        }
        if log.has_more && seek.pages < SEEK_PAGES {
            seek.pages += 1;
            let older = self.load_older();
            if !older.is_empty() {
                return older;
            }
        }
        self.seeking = None;
        self.say(crate::i18n::Msg::MessageTooOld);
        vec![]
    }

    /// Where the message that was looked for stands. Told once.
    pub(crate) fn sought(&mut self) -> Option<usize> {
        let seek = self.seeking.as_ref()?;
        let at = self.logs.get(&seek.channel)?.index_of(&seek.id)?;
        let seek = self.seeking.take()?;
        self.shown = Some(seek.id);
        Some(at)
    }

    /// Clear the current search, discarding any in-flight request's future response
    /// by bumping the generation.
    pub fn clear_search(&mut self) {
        if self.search.is_some() {
            let _ = next_generation();
            self.search = None;
        }
    }

    /// Clear search results when the searched server or channel loses access.
    pub(crate) fn clear_search_on_access_change(&mut self, server_id: &str) {
        let Some(search) = self.search.as_ref() else {
            return;
        };
        let affects = search_hit_scope(search).is_some_and(|sid| sid == server_id);
        if affects {
            self.clear_search();
        }
    }

    /// The server id of the server a hit belongs to, for channel resolution.
    pub fn hit_server_id(&self, hit: &Hit) -> Option<String> {
        match hit {
            Hit::Message { message } => message.message.server_id.clone(),
            Hit::Channel { channel } => Some(channel.server_id.clone()),
            Hit::Member { .. } => self.selected_server.clone(),
        }
    }

    /// Move the keyboard selection by `delta` hits, clamping to [0, hits.len()).
    pub fn step_selected(&mut self, delta: isize) {
        let Some(search) = self.search.as_mut() else {
            return;
        };
        let len = search.hits.len();
        if len == 0 {
            return;
        }
        let cur = search.selected.min(len - 1) as isize;
        let next = (cur + delta).rem_euclid(len as isize) as usize;
        search.selected = next;
    }

    /// The currently keyboard-selected hit, if any.
    pub fn selected_hit(&self) -> Option<&Hit> {
        self.search.as_ref().and_then(|s| {
            if s.hits.is_empty() {
                None
            } else {
                s.hits.get(s.selected)
            }
        })
    }
}

/// Which server a current search is scoped to, if any.
fn search_hit_scope(search: &Search) -> Option<String> {
    search.hits.first().and_then(|hit| match hit {
        Hit::Message { message } => message.message.server_id.clone(),
        Hit::Channel { channel } => Some(channel.server_id.clone()),
        Hit::Member { .. } => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{AppState, Command, NetEvent};
    use serde_json::json;
    macro_rules! de {
        ($v:expr) => {
            serde_json::from_value($v).unwrap()
        };
    }

    fn channel_hit(id: &str, server: &str, name: &str) -> Hit {
        Hit::Channel {
            channel: de!(json!({ "_id": id, "name": name, "serverId": server })),
        }
    }

    #[test]
    fn start_search_rejects_short_query_and_foreign_server() {
        let mut s = AppState::default();
        s.apply(NetEvent::LoggedIn {
            user: de!(json!({ "_id": "u1", "username": "a", "displayName": "A" })),
        });
        // Too short → no search, a notice.
        assert!(s.start_search("s1", "x").is_empty());
        assert!(s.search.is_none());
        assert!(s.inbox.notice.is_some());
        // Unknown server → no search.
        assert!(s.start_search("nope", "merhaba dünya").is_empty());
        assert!(s.search.is_none());
    }

    #[test]
    fn start_search_starts_loading_on_member_server() {
        let mut s = AppState::default();
        s.apply(NetEvent::LoggedIn {
            user: de!(json!({ "_id": "u1", "username": "a", "displayName": "A" })),
        });
        s.servers
            .push(de!(json!({ "_id": "s1", "name": "S", "owner_id": "u1" })));
        s.selected_server = Some("s1".into());
        let cmds = s.start_search("s1", "elma");
        assert_eq!(cmds.len(), 1);
        let search = s.search.as_ref().unwrap();
        assert_eq!(search.query, "elma");
        assert!(search.loading);
        assert!(search.hits.is_empty());
        assert!(search.generation > 0);
        assert!(
            matches!(&cmds[0], Command::Search(Cmd::Search { server_id, generation, .. }) if server_id == "s1" && *generation == search.generation)
        );
    }

    #[test]
    fn apply_search_rejects_stale_responses() {
        let mut s = AppState::default();
        s.selected_server = Some("s1".into());
        // Start search with generation 1.
        s.search = Some(Search {
            query: "elma".into(),
            hits: vec![],
            has_more: false,
            error: None,
            loading: true,
            generation: 1,
            seen_ids: BTreeSet::new(),
            selected: 0,
        });
        // A response for generation 0 (stale) must be dropped.
        let results = bridge_net::SearchResults {
            messages: vec![de!(
                json!({ "_id": "m1", "channelId": "c1", "serverId": "s1", "content": "stale", "createdAt": 1.0 })
            )],
            channels: vec![],
            members: vec![],
            has_more: false,
        };
        let cmds = s.apply_search(Event::Search {
            generation: 0,
            results,
        });
        assert!(cmds.is_empty());
        let search = s.search.as_ref().unwrap();
        assert!(search.hits.is_empty(), "stale response must not add hits");
        assert!(search.loading, "stale response must not clear loading");
    }

    #[test]
    fn apply_search_replaces_hits_and_loads_page() {
        let mut s = AppState::default();
        s.selected_server = Some("s1".into());
        s.search = Some(Search {
            query: "elma".into(),
            hits: vec![channel_hit("c1", "s1", "genel")],
            has_more: false,
            error: None,
            loading: true,
            generation: 1,
            seen_ids: BTreeSet::new(),
            selected: 0,
        });
        let results = bridge_net::SearchResults {
            messages: vec![],
            channels: vec![de!(
                json!({ "_id": "c2", "name": "sohbet", "serverId": "s1" })
            )],
            members: vec![],
            has_more: true,
        };
        let cmds = s.apply_search(Event::Search {
            generation: 1,
            results,
        });
        assert!(cmds.is_empty());
        let search = s.search.as_ref().unwrap();
        assert!(!search.loading);
        assert_eq!(search.hits.len(), 2);
        assert!(search.has_more);
        match &search.hits[0] {
            Hit::Channel { channel } => assert_eq!(channel.id, "c1"),
            _ => panic!("expected channel hit"),
        }
        match &search.hits[1] {
            Hit::Channel { channel } => assert_eq!(channel.id, "c2"),
            _ => panic!("expected channel hit"),
        }
    }

    #[test]
    fn load_older_search_skips_when_loading_or_no_more() {
        let mut s = AppState::default();
        s.selected_server = Some("s1".into());
        // loading → no-op.
        s.search = Some(Search {
            query: "x".into(),
            hits: vec![],
            has_more: true,
            error: None,
            loading: true,
            generation: 1,
            seen_ids: BTreeSet::new(),
            selected: 0,
        });
        assert!(s.load_older_search().is_empty());
        // no more → no-op.
        s.search = Some(Search {
            query: "x".into(),
            hits: vec![],
            has_more: false,
            error: None,
            loading: false,
            generation: 1,
            seen_ids: BTreeSet::new(),
            selected: 0,
        });
        assert!(s.load_older_search().is_empty());
        // ready → one command with offset = hits.len() and a new generation.
        s.search = Some(Search {
            query: "x".into(),
            hits: vec![channel_hit("c1", "s1", "g")],
            has_more: true,
            error: None,
            loading: false,
            generation: 2,
            seen_ids: BTreeSet::new(),
            selected: 0,
        });
        let cmds = s.load_older_search();
        assert_eq!(cmds.len(), 1);
        assert!(
            matches!(&cmds[0], Command::Search(Cmd::Search { offset, generation, .. }) if *offset == 1 && *generation > 2)
        );
    }

    #[test]
    fn next_generation_after_supersedes_current_and_later_requests() {
        let g = next_generation_after(1_000_000);
        assert!(g > 1_000_000);
        // The shared counter moved too: a later fresh request cannot reuse `g`.
        assert!(next_generation() > g);
    }

    #[test]
    fn deduplicates_messages_across_pages() {
        let mut s = AppState::default();
        s.selected_server = Some("s1".into());
        s.search = Some(Search {
            query: "elma".into(),
            hits: vec![],
            has_more: true,
            error: None,
            loading: true,
            generation: 1,
            seen_ids: BTreeSet::new(),
            selected: 0,
        });
        // Page 1 returns m1 and m2.
        let page1 = bridge_net::SearchResults {
            messages: vec![
                de!(
                    json!({ "_id": "m1", "channelId": "c1", "serverId": "s1", "content": "a", "createdAt": 1.0 })
                ),
                de!(
                    json!({ "_id": "m2", "channelId": "c1", "serverId": "s1", "content": "b", "createdAt": 2.0 })
                ),
            ],
            channels: vec![],
            members: vec![],
            has_more: true,
        };
        let _ = s.apply_search(Event::Search {
            generation: 1,
            results: page1,
        });
        // Page 2 returns m2 (duplicate) and m3.
        let page2 = bridge_net::SearchResults {
            messages: vec![
                de!(
                    json!({ "_id": "m2", "channelId": "c1", "serverId": "s1", "content": "b", "createdAt": 2.0 })
                ),
                de!(
                    json!({ "_id": "m3", "channelId": "c1", "serverId": "s1", "content": "c", "createdAt": 3.0 })
                ),
            ],
            channels: vec![],
            members: vec![],
            has_more: false,
        };
        let _ = s.apply_search(Event::Search {
            generation: 1,
            results: page2,
        });
        let search = s.search.as_ref().unwrap();
        let ids: Vec<_> = search
            .hits
            .iter()
            .filter_map(|h| match h {
                Hit::Message { message } => Some(message.message.id.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(
            ids,
            vec!["m1".to_string(), "m2".to_string(), "m3".to_string()],
            "no duplicate m2"
        );
    }

    #[test]
    fn step_selected_wraps_and_clambs() {
        let mut s = AppState::default();
        s.selected_server = Some("s1".into());
        s.search = Some(Search {
            query: "x".into(),
            hits: vec![channel_hit("c1", "s1", "a"), channel_hit("c2", "s1", "b")],
            has_more: false,
            error: None,
            loading: false,
            generation: 1,
            seen_ids: BTreeSet::new(),
            selected: 0,
        });
        s.step_selected(1);
        assert_eq!(s.search.as_ref().unwrap().selected, 1);
        s.step_selected(1);
        assert_eq!(s.search.as_ref().unwrap().selected, 0); // wraps
        s.step_selected(-1);
        assert_eq!(s.search.as_ref().unwrap().selected, 1); // wraps back
        // No hits → no-op.
        s.search = Some(Search {
            query: "x".into(),
            hits: vec![],
            has_more: false,
            error: None,
            loading: false,
            generation: 1,
            seen_ids: BTreeSet::new(),
            selected: 0,
        });
        s.step_selected(5);
        assert!(s.search.is_some());
    }

    #[test]
    fn selected_hit_returns_current() {
        let mut s = AppState::default();
        s.selected_server = Some("s1".into());
        s.search = Some(Search {
            query: "x".into(),
            hits: vec![channel_hit("c1", "s1", "a"), channel_hit("c2", "s1", "b")],
            has_more: false,
            error: None,
            loading: false,
            generation: 1,
            seen_ids: BTreeSet::new(),
            selected: 1,
        });
        match s.selected_hit() {
            Some(Hit::Channel { channel }) => assert_eq!(channel.name, "b"),
            _ => panic!("expected second channel hit"),
        }
        s.step_selected(-1);
        match s.selected_hit() {
            Some(Hit::Channel { channel }) => assert_eq!(channel.name, "a"),
            _ => panic!("expected first channel hit"),
        }
        // Empty hits → None.
        s.search = Some(Search {
            query: "x".into(),
            hits: vec![],
            has_more: false,
            error: None,
            loading: false,
            generation: 1,
            seen_ids: BTreeSet::new(),
            selected: 0,
        });
        assert!(s.selected_hit().is_none());
    }

    #[test]
    fn clear_search_on_access_change_clears_scoped_search() {
        let mut s = AppState::default();
        s.selected_server = Some("s1".into());
        s.search = Some(Search {
            query: "elma".into(),
            hits: vec![channel_hit("c1", "s1", "genel")],
            has_more: false,
            error: None,
            loading: false,
            generation: 1,
            seen_ids: BTreeSet::new(),
            selected: 0,
        });
        // Same server → cleared.
        s.clear_search_on_access_change("s1");
        assert!(s.search.is_none());
        // New search on s2, revoke s1 → not cleared.
        s.servers
            .push(de!(json!({ "_id": "s2", "name": "S2", "owner_id": "u1" })));
        s.selected_server = Some("s2".into());
        s.search = Some(Search {
            query: "elma".into(),
            hits: vec![channel_hit("c2", "s2", "sohbet")],
            has_more: false,
            error: None,
            loading: false,
            generation: 2,
            seen_ids: BTreeSet::new(),
            selected: 0,
        });
        s.clear_search_on_access_change("s1");
        assert!(
            s.search.is_some(),
            "search on a different server must survive"
        );
    }

    #[test]
    fn clear_search_on_access_change_member_scope() {
        // A member-scoped search on server s1 cleared when s1 is revoked.
        let mut s = AppState::default();
        s.selected_server = Some("s1".into());
        s.servers
            .push(de!(json!({ "_id": "s1", "name": "S1", "owner_id": "u1" })));
        s.servers
            .push(de!(json!({ "_id": "s2", "name": "S2", "owner_id": "u1" })));
        s.search = Some(Search {
            query: "elma".into(),
            hits: vec![channel_hit("c1", "s1", "genel")],
            has_more: false,
            error: None,
            loading: false,
            generation: 1,
            seen_ids: BTreeSet::new(),
            selected: 0,
        });
        // Channel on s2 revoked → search on s1 survives.
        s.clear_search_on_access_change("s2");
        assert!(
            s.search.is_some(),
            "search on s1 must survive revocation of s2 channel"
        );
        // s1 revoked → cleared.
        s.clear_search_on_access_change("s1");
        assert!(s.search.is_none());
    }
}
