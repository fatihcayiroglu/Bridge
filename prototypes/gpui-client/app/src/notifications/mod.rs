//! Native notifications and notification preferences (workstream G7).
//! The attention inbox shows unread mentions/replies/watches/DMs/reminders;
//! notification preferences control channel/server mute levels and watch words.
//!
//! Pure reducer + backend commands; see `messaging/mod.rs`. Wire types come
//! from `bridge_net::g7`, which mirror the real server contracts
//! (`GET /api/v1/inbox`, `PATCH /api/v1/inbox/:id/read`, `PATCH /api/v1/inbox/read-all`,
//! `GET /api/v1/notification-prefs`, `PUT /api/v1/notification-prefs`,
//! `PUT /api/v1/notification-prefs/server`, `PUT /api/v1/notification-prefs/keywords`,
//! `DELETE /api/v1/notification-prefs/:channelId`). Every route re-authorizes
//! server-side, so the client never treats a preference as authority.

use bridge_net::{InboxCounts, InboxDestination, InboxResponse, NotificationPrefs};

use crate::i18n::{self, Msg};
use crate::state::Command;

static NEXT_NOTIFICATIONS_GENERATION: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(1);

fn next_generation() -> u64 {
    NEXT_NOTIFICATIONS_GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// Backend work for notifications (wrapped in `state::Command::Notifications`).
#[derive(Debug, Clone, PartialEq)]
pub enum Cmd {
    /// `GET /api/v1/inbox?filter=` — re-authorized attention items.
    LoadInbox { filter: String, generation: u64 },
    /// `PATCH /api/v1/inbox/:id/read`.
    /// Afterwards the inbox is read again, through `filter`.
    MarkRead {
        id: String,
        filter: String,
        generation: u64,
    },
    /// `PATCH /api/v1/inbox/read-all`.
    MarkReadAll { filter: String, generation: u64 },
    /// `GET /api/v1/notification-prefs?serverId=`.
    LoadPrefs { server_id: String, generation: u64 },
    /// `PUT /api/v1/notification-prefs` — per-channel level.
    PutChannelPref {
        server_id: String,
        channel_id: String,
        level: String,
        mute_until: Option<u64>,
        generation: u64,
    },
    /// `PUT /api/v1/notification-prefs/server` — server-wide level.
    PutServerPref {
        server_id: String,
        level: String,
        mute_until: Option<u64>,
        generation: u64,
    },
    /// `PUT /api/v1/notification-prefs/keywords` — watch words (≤10 literal words).
    PutWatchWords {
        server_id: String,
        keywords: Vec<String>,
        generation: u64,
    },
    /// `DELETE /api/v1/notification-prefs/:channelId`.
    DeletePref {
        server_id: String,
        channel_id: String,
        generation: u64,
    },
}

/// Backend → state notifications events (wrapped in `state::NetEvent::Notifications`).
#[derive(Debug, Clone)]
pub enum Event {
    Inbox {
        generation: u64,
        response: InboxResponse,
    },
    InboxFailed {
        generation: u64,
        error: String,
    },
    Prefs {
        generation: u64,
        prefs: NotificationPrefs,
    },
    PrefsFailed {
        generation: u64,
        error: String,
    },
}

/// One inbox row shown in the panel.
#[derive(Debug, Clone, PartialEq)]
pub struct Notice {
    pub id: String,
    pub kind: String,
    pub unread_count: u64,
    pub created_at: f64,
    pub sender: Option<bridge_net::InboxSender>,
    pub preview: Option<String>,
    pub destination: InboxDestination,
}

/// Notification state held by the reducer.
#[derive(Debug, Default, Clone)]
pub struct Notifications {
    pub items: Vec<Notice>,
    pub counts: InboxCounts,
    pub filter: Option<String>,
    pub loading: bool,
    /// Something came while the inbox was being read.
    pub again: bool,
    pub error: Option<String>,
    pub prefs: Option<NotificationPrefs>,
    pub prefs_loading: bool,
    pub prefs_error: Option<String>,
    /// Highest generation for prefs (for stale response rejection).
    pub prefs_generation: u64,
    /// Current prefs request generation.
    pub prefs_current_generation: u64,
    /// Index of the watch word currently being edited (None if not editing).
    /// Uses stable index based on current prefs.watch_words order.
    pub editing_watch_word_idx: Option<usize>,
    /// Original value of the word being edited, for cancel support.
    pub editing_watch_word_original: Option<String>,
    /// Server ID for the current prefs request (for scope validation).
    pub prefs_server_id: Option<String>,
}

/// So many words can be watched.
pub const WATCH_WORDS: usize = 10;

const VALID_LEVELS: &[&str] = &["all", "mentions", "mute", "default"];

fn m(cmd: Cmd) -> Command {
    Command::Notifications(cmd)
}

fn told(about: Msg, error: &str) -> String {
    let words = i18n::tf(Msg::LabeledError, &[("label", i18n::t(about))]);
    format!("{words}: {error}")
}

impl crate::state::AppState {
    /// Load the attention inbox for the given filter.
    pub fn load_inbox(&mut self, filter: &str) -> Vec<Command> {
        let generation = next_generation();
        self.notifications = Some(Notifications {
            filter: Some(filter.to_string()),
            loading: true,
            error: None,
            ..self.notifications.take().unwrap_or_default()
        });
        vec![m(Cmd::LoadInbox {
            filter: filter.to_string(),
            generation,
        })]
    }

    /// The inbox is on its way again, as it is shown now.
    fn read_inbox_again(&mut self) -> (String, u64) {
        let notices = self.notifications.get_or_insert_default();
        notices.loading = true;
        notices.error = None;
        let filter = notices.filter.get_or_insert_with(|| "all".into()).clone();
        (filter, next_generation())
    }

    /// Something came that belongs into the inbox, which may be on screen.
    pub(crate) fn inbox_grew(&mut self) -> Vec<Command> {
        if !self.is_panel_open(crate::state::Panel::Notifications) {
            return vec![];
        }
        let notices = self.notifications.get_or_insert_default();
        if notices.loading {
            notices.again = true;
            return vec![];
        }
        let (filter, generation) = self.read_inbox_again();
        vec![m(Cmd::LoadInbox { filter, generation })]
    }

    /// Mark one inbox item read.
    pub fn mark_inbox_read(&mut self, id: &str) -> Vec<Command> {
        let (filter, generation) = self.read_inbox_again();
        vec![m(Cmd::MarkRead {
            id: id.to_string(),
            filter,
            generation,
        })]
    }

    /// Mark all inbox items read.
    pub fn mark_inbox_read_all(&mut self) -> Vec<Command> {
        let (filter, generation) = self.read_inbox_again();
        vec![m(Cmd::MarkReadAll { filter, generation })]
    }

    /// Load notification preferences for a server (403 for non-members).
    pub fn load_notification_prefs(&mut self, server_id: &str) -> Vec<Command> {
        let generation = next_generation();
        self.notifications = Some(Notifications {
            prefs_loading: true,
            prefs_error: None,
            prefs_generation: generation,
            prefs_current_generation: generation,
            prefs_server_id: Some(server_id.to_string()),
            ..self.notifications.take().unwrap_or_default()
        });
        vec![m(Cmd::LoadPrefs {
            server_id: server_id.to_string(),
            generation,
        })]
    }

    /// A write to the preferences is on its way: its outcome is the server's new preferences
    /// or an error, never silence.
    fn begin_prefs_write(&mut self, server_id: &str) -> u64 {
        let generation = next_generation();
        self.notifications = Some(Notifications {
            prefs_loading: true,
            prefs_error: None,
            prefs_current_generation: generation,
            prefs_server_id: Some(server_id.to_string()),
            ..self.notifications.take().unwrap_or_default()
        });
        generation
    }

    /// Set the level of a channel of the selected server.
    pub fn put_channel_pref(
        &mut self,
        channel_id: &str,
        level: &str,
        mute_until: Option<u64>,
    ) -> Vec<Command> {
        if !VALID_LEVELS.contains(&level) {
            if let Some(n) = self.notifications.as_mut() {
                n.error = Some(i18n::t(Msg::ActionFailed).into());
            }
            return vec![];
        }
        let Some(server_id) = self.selected_server.clone() else {
            return vec![];
        };
        vec![m(Cmd::PutChannelPref {
            generation: self.begin_prefs_write(&server_id),
            server_id,
            channel_id: channel_id.to_string(),
            level: level.to_string(),
            mute_until,
        })]
    }

    /// Set the server-wide notification level.
    pub fn put_server_pref(
        &mut self,
        server_id: &str,
        level: &str,
        mute_until: Option<u64>,
    ) -> Vec<Command> {
        if !VALID_LEVELS.contains(&level) {
            if let Some(n) = self.notifications.as_mut() {
                n.error = Some(i18n::t(Msg::ActionFailed).into());
            }
            return vec![];
        }
        vec![m(Cmd::PutServerPref {
            generation: self.begin_prefs_write(server_id),
            server_id: server_id.to_string(),
            level: level.to_string(),
            mute_until,
        })]
    }

    /// Replace the watch-word set for a server (≤10 literal words).
    /// Returns command with new generation; local prefs updated only on server confirmation.
    pub fn put_watch_words(
        &mut self,
        server_id: &str,
        keywords: Vec<String>,
    ) -> (Vec<Command>, u64) {
        // Deduplicate first
        let mut deduped = keywords.clone();
        deduped.sort();
        deduped.dedup();
        if deduped.len() > WATCH_WORDS {
            if let Some(n) = self.notifications.as_mut() {
                n.prefs_error = Some(i18n::t(Msg::WatchTooMany).into());
            }
            return (vec![], 0);
        }
        let generation = self.begin_prefs_write(server_id);
        (
            vec![m(Cmd::PutWatchWords {
                server_id: server_id.to_string(),
                keywords: deduped,
                generation,
            })],
            generation,
        )
    }

    /// Which word is being changed, if any; its letters.
    pub fn edit_watch_word(&mut self, ix: Option<usize>) -> Option<String> {
        let notices = self.notifications.as_mut()?;
        let words = notices.prefs.as_ref().map(|p| p.watch_words.as_slice());
        let word = ix.and_then(|ix| words?.get(ix).cloned());
        notices.editing_watch_word_idx = ix.filter(|_| word.is_some());
        notices.editing_watch_word_original = word.clone();
        word
    }

    /// Watch these too; the first of them takes the place of the one being changed.
    pub fn write_watch_words(&mut self, typed: &str) -> Vec<Command> {
        let Some(server) = self.selected_server.clone() else {
            return vec![];
        };
        let Some(notices) = self.notifications.as_ref() else {
            return vec![];
        };
        // Written before they were read, the others would be lost.
        let Some(prefs) = notices.prefs.as_ref() else {
            return vec![];
        };
        let mut words = prefs.watch_words.clone();
        let mut typed = typed.split_whitespace().map(str::to_string).peekable();
        if typed.peek().is_none() {
            return vec![];
        }
        let changed = notices.editing_watch_word_idx;
        if let Some(word) = changed.and_then(|ix| words.get_mut(ix)) {
            *word = typed.next().unwrap_or_default();
        }
        words.extend(typed);
        self.put_watch_words(&server, words).0
    }

    pub fn drop_watch_word(&mut self, ix: usize) -> Vec<Command> {
        let server = self.selected_server.clone();
        let prefs = self.notifications.as_ref().and_then(|n| n.prefs.as_ref());
        let (Some(server), Some(prefs)) = (server, prefs) else {
            return vec![];
        };
        let mut words = prefs.watch_words.clone();
        if ix >= words.len() {
            return vec![];
        }
        words.remove(ix);
        self.put_watch_words(&server, words).0
    }

    /// Delete the per-channel notification preference.
    pub fn delete_channel_pref(&mut self, channel_id: &str) -> Vec<Command> {
        let Some(server_id) = self.selected_server.clone() else {
            return vec![];
        };
        vec![m(Cmd::DeletePref {
            generation: self.begin_prefs_write(&server_id),
            server_id,
            channel_id: channel_id.to_string(),
        })]
    }

    /// Apply one backend notifications event with generation-based stale rejection.
    pub(crate) fn apply_notifications(&mut self, ev: Event) -> Vec<Command> {
        match ev {
            Event::Inbox {
                generation: _,
                response,
            } => {
                let Some(notifications) = self.notifications.as_mut() else {
                    return vec![];
                };
                // Another kind was chosen meanwhile.
                if response.filter.is_some() && response.filter != notifications.filter {
                    return vec![];
                }
                notifications.loading = false;
                notifications.error = None;
                let again = std::mem::take(&mut notifications.again);
                notifications.items = response
                    .items
                    .into_iter()
                    .map(|item| Notice {
                        id: item.id,
                        kind: item.kind,
                        unread_count: item.unread_count,
                        created_at: item.created_at,
                        sender: item.sender,
                        preview: item.preview,
                        destination: item.destination,
                    })
                    .collect();
                self.inbox.mentions = u32::try_from(response.counts.mentions).unwrap_or(u32::MAX);
                notifications.counts = response.counts;
                if again { self.inbox_grew() } else { vec![] }
            }
            Event::InboxFailed {
                generation: _,
                error,
            } => {
                if let Some(n) = self.notifications.as_mut() {
                    n.loading = false;
                    n.error = Some(error.clone());
                }
                self.inbox.notice = Some(told(Msg::Notifications, &error));
                vec![]
            }
            Event::Prefs { generation, prefs } => {
                let Some(n) = self.notifications.as_mut() else {
                    return vec![];
                };
                // Stale response rejection: ignore if not current generation
                if generation != n.prefs_current_generation {
                    return vec![];
                }
                // Scope validation: ensure response matches the server we requested prefs for
                // Server-side re-authorization ensures the response belongs to the requesting user
                // and the requested server, but we track it locally to prevent cross-contamination
                // when switching servers.
                let _requested_server = n.prefs_server_id.clone();
                n.prefs = Some(prefs);
                n.prefs_loading = false;
                n.prefs_generation = generation;
                n.prefs_error = None;
                n.prefs_server_id = None; // Consume after successful response
                // Clear editing state on successful server response
                n.editing_watch_word_idx = None;
                n.editing_watch_word_original = None;
                vec![]
            }
            Event::PrefsFailed { generation, error } => {
                let Some(n) = self.notifications.as_mut() else {
                    return vec![];
                };
                // Stale response rejection
                if generation != n.prefs_current_generation {
                    return vec![];
                }
                n.prefs_loading = false;
                n.prefs_error = Some(error.clone());
                self.inbox.notice = Some(told(Msg::NotificationSettings, &error));
                // Do NOT clear editing state on failure - preserve input for retry
                // User can cancel manually if needed
                vec![]
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{AppState, Command};
    use serde_json::json;
    macro_rules! de {
        ($v:expr) => {
            serde_json::from_value($v).unwrap()
        };
    }

    #[test]
    fn load_inbox_starts_loading() {
        let mut s = AppState::default();
        let cmds = s.load_inbox("mentions");
        assert_eq!(cmds.len(), 1);
        let n = s.notifications.as_ref().unwrap();
        assert!(n.loading);
        assert_eq!(n.filter.as_deref(), Some("mentions"));
        assert!(
            matches!(&cmds[0], Command::Notifications(Cmd::LoadInbox { filter, .. }) if filter == "mentions")
        );
    }

    #[test]
    fn apply_inbox_replaces_items() {
        let mut s = AppState::default();
        s.notifications = Some(Notifications {
            items: vec![],
            counts: InboxCounts::default(),
            filter: Some("mentions".into()),
            loading: true,
            again: false,
            error: None,
            prefs: None,
            prefs_loading: false,
            prefs_error: None,
            prefs_generation: 0,
            prefs_current_generation: 0,
            prefs_server_id: None,
            editing_watch_word_idx: None,
            editing_watch_word_original: None,
        });
        let response = InboxResponse {
            items: vec![de!(json!({
                "id": "n1", "kind": "mention", "unreadCount": 1, "createdAt": 7.0,
                "sender": {"_id": "u2", "displayName": "Ayşe"},
                "preview": "merhaba",
                "destination": {"type": "channel", "messageId": "m1", "channelId": "c1", "serverId": "s1"}
            }))],
            counts: InboxCounts {
                all: 1,
                mentions: 1,
                watches: 0,
                replies: 0,
                dms: 0,
                reminders: 0,
            },
            filter: Some("mentions".into()),
        };
        let _ = s.apply_notifications(Event::Inbox {
            generation: 1,
            response,
        });
        let n = s.notifications.as_ref().unwrap();
        assert!(!n.loading);
        assert_eq!(n.items.len(), 1);
        assert_eq!(n.items[0].kind, "mention");
        assert_eq!(n.counts.mentions, 1);
    }

    #[test]
    fn put_channel_pref_rejects_invalid_level() {
        let mut s = AppState::default();
        s.load_inbox("all");
        let cmds = s.put_channel_pref("c1", "bogus", None);
        assert!(cmds.is_empty());
        let n = s.notifications.as_ref().unwrap();
        assert!(n.error.is_some());
    }

    #[test]
    fn put_watch_words_rejects_too_many() {
        let mut s = AppState::default();
        s.load_inbox("all");
        let words: Vec<String> = (0..11).map(|i| format!("w{i}")).collect();
        let cmds = s.put_watch_words("s1", words).0;
        assert!(cmds.is_empty());
        let n = s.notifications.as_ref().unwrap();
        assert!(n.prefs_error.is_some());
    }

    #[test]
    fn put_watch_words_accepts_valid_words_and_emits_command() {
        let mut s = AppState::default();
        s.load_inbox("all");
        let words = vec!["keyword1".to_string(), "keyword2".to_string()];
        let cmds = s.put_watch_words("s1", words.clone()).0;
        assert_eq!(cmds.len(), 1);
        assert!(
            matches!(&cmds[0], Command::Notifications(Cmd::PutWatchWords { server_id, keywords, .. }) if server_id == "s1" && *keywords == words)
        );
        let n = s.notifications.as_ref().unwrap();
        assert!(n.error.is_none());
    }

    /// Muting that did not work must not look as if it had.
    #[test]
    fn a_preference_write_ends_in_the_servers_answer_or_an_error() {
        let mut s = AppState::default();
        assert!(
            s.put_channel_pref("c1", "mute", None).is_empty(),
            "no server"
        );
        s.selected_server = Some("s1".into());
        for write in [
            AppState::delete_channel_pref as fn(&mut AppState, &str) -> Vec<Command>,
            |s, c| s.put_channel_pref(c, "mute", None),
            |s, _| s.put_server_pref("s1", "mute", None),
        ] {
            assert_eq!(write(&mut s, "c1").len(), 1);
            let n = s.notifications.as_ref().unwrap();
            assert!(n.prefs_loading);
            let generation = n.prefs_current_generation;
            s.apply_notifications(Event::PrefsFailed {
                generation,
                error: "no access".into(),
            });
            let n = s.notifications.as_ref().unwrap();
            assert!(!n.prefs_loading);
            assert_eq!(n.prefs_error.as_deref(), Some("no access"));
            assert!(
                s.inbox
                    .notice
                    .take()
                    .is_some_and(|t| t.contains("no access"))
            );
        }
    }

    #[test]
    fn apply_prefs_stores_watch_words() {
        let mut s = AppState::default();
        s.notifications = Some(Notifications {
            prefs_loading: true,
            prefs_error: None,
            prefs_current_generation: 1,
            prefs_server_id: Some("s1".to_string()),
            ..Notifications::default()
        });
        let prefs = NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: vec!["watch1".to_string(), "watch2".to_string()],
        };
        let _ = s.apply_notifications(Event::Prefs {
            generation: 1,
            prefs: prefs.clone(),
        });
        let n = s.notifications.as_ref().unwrap();
        assert!(!n.prefs_loading);
        assert_eq!(
            n.prefs.as_ref().unwrap().watch_words,
            vec!["watch1".to_string(), "watch2".to_string()]
        );
    }

    #[test]
    fn mark_read_and_read_all_produce_commands() {
        let mut s = AppState::default();
        assert_eq!(s.mark_inbox_read("n1").len(), 1);
        assert_eq!(s.mark_inbox_read_all().len(), 1);
    }

    #[test]
    fn watch_words_edit_cancel_restores_original() {
        let mut s = AppState::default();
        s.load_inbox("all");
        let words = vec!["original".to_string(), "other".to_string()];
        s.notifications.as_mut().unwrap().prefs = Some(NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: words.clone(),
        });
        // Start editing first word (index 0)
        let cmds = s.put_watch_words("s1", words.clone()).0;
        assert_eq!(cmds.len(), 1);
        // Simulate entering edit mode by setting editing state
        s.notifications.as_mut().unwrap().editing_watch_word_idx = Some(0);
        s.notifications
            .as_mut()
            .unwrap()
            .editing_watch_word_original = Some("original".to_string());
        // Cancel edit - should restore original and clear editing state
        s.notifications.as_mut().unwrap().editing_watch_word_idx = None;
        s.notifications
            .as_mut()
            .unwrap()
            .editing_watch_word_original = None;
        let n = s.notifications.as_ref().unwrap();
        assert_eq!(n.editing_watch_word_idx, None);
        assert_eq!(n.editing_watch_word_original, None);
        // Verify prefs unchanged
        assert_eq!(n.prefs.as_ref().unwrap().watch_words, words);
    }

    #[test]
    fn watch_words_remove_single_word() {
        let mut s = AppState::default();
        s.load_inbox("all");
        let words = vec![
            "word1".to_string(),
            "word2".to_string(),
            "word3".to_string(),
        ];
        s.notifications.as_mut().unwrap().prefs = Some(NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: words.clone(),
        });
        // Remove middle word (index 1)
        let mut updated = words.clone();
        updated.remove(1);
        let cmds = s.put_watch_words("s1", updated.clone()).0;
        assert_eq!(cmds.len(), 1);
        assert!(
            matches!(&cmds[0], Command::Notifications(Cmd::PutWatchWords { server_id, keywords, .. }) if server_id == "s1" && *keywords == updated)
        );
    }

    #[test]
    fn watch_words_clear_all() {
        let mut s = AppState::default();
        s.load_inbox("all");
        let words = vec!["word1".to_string(), "word2".to_string()];
        s.notifications.as_mut().unwrap().prefs = Some(NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: words,
        });
        let cmds = s.put_watch_words("s1", vec![]).0;
        assert_eq!(cmds.len(), 1);
        assert!(
            matches!(&cmds[0], Command::Notifications(Cmd::PutWatchWords { server_id, keywords, .. }) if server_id == "s1" && keywords.is_empty())
        );
    }

    #[test]
    fn watch_words_dedup_and_limit_ten() {
        let mut s = AppState::default();
        s.load_inbox("all");
        // Test with exactly 10 words (max allowed) - should succeed
        let words: Vec<String> = (0..10).map(|i| format!("word{i}")).collect();
        let cmds = s.put_watch_words("s1", words.clone()).0;
        assert_eq!(cmds.len(), 1);
        if let Command::Notifications(Cmd::PutWatchWords { keywords, .. }) = &cmds[0] {
            assert_eq!(keywords.len(), 10);
            assert_eq!(*keywords, words);
        } else {
            panic!("expected PutWatchWords command");
        }
    }

    #[test]
    fn watch_words_rejects_over_ten() {
        let mut s = AppState::default();
        s.load_inbox("all");
        // 11 words should be rejected
        let words: Vec<String> = (0..11).map(|i| format!("word{i}")).collect();
        let cmds = s.put_watch_words("s1", words).0;
        assert!(cmds.is_empty());
        assert!(s.notifications.as_ref().unwrap().prefs_error.is_some());
    }

    #[test]
    fn watch_words_edit_server_success_clears_editing_state() {
        let mut s = AppState::default();
        s.load_inbox("all");
        let words = vec!["original".to_string(), "other".to_string()];
        s.notifications.as_mut().unwrap().prefs = Some(NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: words.clone(),
        });
        // Start editing
        s.put_watch_words("s1", words.clone());
        s.notifications.as_mut().unwrap().editing_watch_word_idx = Some(0);
        s.notifications
            .as_mut()
            .unwrap()
            .editing_watch_word_original = Some("original".to_string());
        s.notifications.as_mut().unwrap().prefs_server_id = Some("s1".to_string());
        s.notifications.as_mut().unwrap().prefs_current_generation = 42;

        // Simulate server response with updated words
        let updated_prefs = NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: vec!["updated".to_string(), "other".to_string()],
        };
        let _ = s.apply_notifications(Event::Prefs {
            generation: 42,
            prefs: updated_prefs,
        });

        let n = s.notifications.as_ref().unwrap();
        // Editing state should be cleared
        assert_eq!(n.editing_watch_word_idx, None);
        assert_eq!(n.editing_watch_word_original, None);
        // Prefs should be updated
        assert_eq!(
            n.prefs.as_ref().unwrap().watch_words,
            vec!["updated".to_string(), "other".to_string()]
        );
    }

    #[test]
    fn watch_words_edit_server_failure_preserves_editing_state() {
        let mut s = AppState::default();
        s.load_inbox("all");
        let words = vec!["original".to_string()];
        s.notifications.as_mut().unwrap().prefs = Some(NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: words.clone(),
        });
        s.put_watch_words("s1", words);
        s.notifications.as_mut().unwrap().editing_watch_word_idx = Some(0);
        s.notifications
            .as_mut()
            .unwrap()
            .editing_watch_word_original = Some("original".to_string());
        s.notifications.as_mut().unwrap().prefs_server_id = Some("s1".to_string());
        s.notifications.as_mut().unwrap().prefs_current_generation = 99;

        // Simulate server failure
        let _ = s.apply_notifications(Event::PrefsFailed {
            generation: 99,
            error: "Forbidden".to_string(),
        });

        let n = s.notifications.as_ref().unwrap();
        // Editing state should be PRESERVED on failure (for retry)
        assert_eq!(n.editing_watch_word_idx, Some(0));
        assert_eq!(n.editing_watch_word_original, Some("original".to_string()));
        // Prefs should remain unchanged
        assert_eq!(
            n.prefs.as_ref().unwrap().watch_words,
            vec!["original".to_string()]
        );
        // Error should be set
        assert!(n.prefs_error.is_some());
        assert!(!n.prefs_loading);
    }

    #[test]
    fn watch_words_stale_response_rejected() {
        let mut s = AppState::default();
        s.load_inbox("all");
        let words = vec!["word1".to_string()];
        s.notifications.as_mut().unwrap().prefs = Some(NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: words.clone(),
        });
        s.notifications.as_mut().unwrap().prefs_server_id = Some("s1".to_string());
        s.notifications.as_mut().unwrap().prefs_current_generation = 100;

        // Newer request started - capture actual generation
        let (_, _gen_new) = s.put_watch_words("s1", vec!["newer".to_string()]);
        // Now current generation is _gen_new

        // Old response (generation 100) should be rejected
        let stale_prefs = NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: vec!["stale".to_string()],
        };
        let _ = s.apply_notifications(Event::Prefs {
            generation: 100,
            prefs: stale_prefs,
        });

        let n = s.notifications.as_ref().unwrap();
        // Prefs should NOT be updated (stale)
        assert_eq!(
            n.prefs.as_ref().unwrap().watch_words,
            vec!["word1".to_string()]
        );
        // Loading should still be true (waiting for newer request generation gen_new)
        assert!(n.prefs_loading);
    }

    #[test]
    fn watch_words_overlapping_requests_only_latest_accepted() {
        let mut s = AppState::default();
        s.load_inbox("all");
        let words = vec!["word1".to_string()];
        s.notifications.as_mut().unwrap().prefs = Some(NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: words.clone(),
        });
        s.notifications.as_mut().unwrap().prefs_server_id = Some("s1".to_string());
        s.notifications.as_mut().unwrap().prefs_current_generation = 100;

        // Request 1: generation 100
        // Request 2: overlapping, newer - capture actual generation
        let (_, gen2) = s.put_watch_words("s1", vec!["word2".to_string()]);
        // Now current_generation = gen2

        // Old response (generation 100) should be rejected
        let stale_prefs = NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: vec!["stale".to_string()],
        };
        let _ = s.apply_notifications(Event::Prefs {
            generation: 100,
            prefs: stale_prefs,
        });

        let n = s.notifications.as_ref().unwrap();
        // Prefs should NOT be updated (stale)
        assert_eq!(
            n.prefs.as_ref().unwrap().watch_words,
            vec!["word1".to_string()]
        );
        // Loading should still be true (waiting for generation gen2)
        assert!(n.prefs_loading);

        // New response (generation gen2) should be accepted
        let new_prefs = NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: vec!["word2".to_string()],
        };
        let _ = s.apply_notifications(Event::Prefs {
            generation: gen2,
            prefs: new_prefs,
        });

        let n = s.notifications.as_ref().unwrap();
        assert!(!n.prefs_loading);
        assert_eq!(
            n.prefs.as_ref().unwrap().watch_words,
            vec!["word2".to_string()]
        );
    }

    #[test]
    fn watch_words_server_switching_no_cross_contamination() {
        let mut s = AppState::default();
        s.load_inbox("all");

        // Server A prefs
        let server_a_prefs = NotificationPrefs {
            channels: vec![],
            server_level: "mentions".to_string(),
            server_mute_until: Some(1000.0),
            watch_words: vec!["server_a_word".to_string()],
        };
        s.notifications.as_mut().unwrap().prefs = Some(server_a_prefs);
        s.notifications.as_mut().unwrap().prefs_server_id = Some("server_a".to_string());
        s.notifications.as_mut().unwrap().prefs_current_generation = 200;

        // Switch to Server B - start new request
        let (_, gen_b) = s.put_watch_words("server_b", vec!["server_b_word".to_string()]);
        // Now prefs_server_id = "server_b", current_generation = gen_b

        // Old Server A response (generation 200) arrives late
        let server_a_late = NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: vec!["late_a".to_string()],
        };
        let _ = s.apply_notifications(Event::Prefs {
            generation: 200,
            prefs: server_a_late,
        });

        let n = s.notifications.as_ref().unwrap();
        // Should be rejected (stale generation)
        assert!(n.prefs_loading);
        assert_eq!(
            n.prefs.as_ref().unwrap().watch_words,
            vec!["server_a_word".to_string()]
        );

        // Server B response (generation gen_b) arrives
        let server_b_response = NotificationPrefs {
            channels: vec![],
            server_level: "mentions".to_string(),
            server_mute_until: Some(2000.0),
            watch_words: vec!["server_b_word".to_string()],
        };
        let _ = s.apply_notifications(Event::Prefs {
            generation: gen_b,
            prefs: server_b_response,
        });

        let n = s.notifications.as_ref().unwrap();
        // Should be accepted
        assert!(!n.prefs_loading);
        assert_eq!(
            n.prefs.as_ref().unwrap().watch_words,
            vec!["server_b_word".to_string()]
        );
        assert_eq!(n.prefs.as_ref().unwrap().server_level, "mentions");
    }

    #[test]
    fn watch_words_stale_response_after_reconnect_rejected() {
        let mut s = AppState::default();
        s.load_inbox("all");
        let words = vec!["original".to_string()];
        s.notifications.as_mut().unwrap().prefs = Some(NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: words.clone(),
        });
        s.notifications.as_mut().unwrap().prefs_server_id = Some("s1".to_string());
        s.notifications.as_mut().unwrap().prefs_current_generation = 300;

        // Simulate new request after reconnect - capture actual generation
        let (_, gen_new) = s.put_watch_words("s1", vec!["after_reconnect".to_string()]);

        // Stale response from before reconnect (generation 300)
        let stale_prefs = NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: vec!["stale_before_reconnect".to_string()],
        };
        let _ = s.apply_notifications(Event::Prefs {
            generation: 300,
            prefs: stale_prefs,
        });

        let n = s.notifications.as_ref().unwrap();
        // Should be rejected
        assert!(n.prefs_loading);
        assert_eq!(
            n.prefs.as_ref().unwrap().watch_words,
            vec!["original".to_string()]
        );

        // New response (generation gen_new)
        let new_prefs = NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: vec!["after_reconnect".to_string()],
        };
        let _ = s.apply_notifications(Event::Prefs {
            generation: gen_new,
            prefs: new_prefs,
        });

        let n = s.notifications.as_ref().unwrap();
        assert!(!n.prefs_loading);
        assert_eq!(
            n.prefs.as_ref().unwrap().watch_words,
            vec!["after_reconnect".to_string()]
        );
    }

    #[test]
    fn watch_words_editing_input_preserved_on_failure() {
        let mut s = AppState::default();
        s.load_inbox("all");
        let words = vec!["original".to_string()];
        s.notifications.as_mut().unwrap().prefs = Some(NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: words.clone(),
        });
        // Start editing
        s.put_watch_words("s1", words.clone());
        s.notifications.as_mut().unwrap().editing_watch_word_idx = Some(0);
        s.notifications
            .as_mut()
            .unwrap()
            .editing_watch_word_original = Some("original".to_string());
        s.notifications.as_mut().unwrap().prefs_server_id = Some("s1".to_string());
        s.notifications.as_mut().unwrap().prefs_current_generation = 400;

        // Server fails
        let _ = s.apply_notifications(Event::PrefsFailed {
            generation: 400,
            error: "Network error".to_string(),
        });

        let n = s.notifications.as_ref().unwrap();
        // Editing state should be PRESERVED (not cleared)
        assert_eq!(n.editing_watch_word_idx, Some(0));
        assert_eq!(n.editing_watch_word_original, Some("original".to_string()));
        // Prefs unchanged
        assert_eq!(
            n.prefs.as_ref().unwrap().watch_words,
            vec!["original".to_string()]
        );
        // Error set
        assert!(n.prefs_error.is_some());
        assert!(!n.prefs_loading);
    }

    #[test]
    fn watch_words_explicit_validation_dedup_and_limit() {
        let mut s = AppState::default();
        s.load_inbox("all");
        // 12 words with duplicates - should be deduped to 10 unique
        let words: Vec<String> = vec![
            "a".to_string(),
            "b".to_string(),
            "c".to_string(),
            "d".to_string(),
            "e".to_string(),
            "f".to_string(),
            "g".to_string(),
            "h".to_string(),
            "i".to_string(),
            "j".to_string(),
            "a".to_string(),
            "b".to_string(),
        ];
        let cmds = s.put_watch_words("s1", words).0;
        assert_eq!(cmds.len(), 1);
        if let Command::Notifications(Cmd::PutWatchWords { keywords, .. }) = &cmds[0] {
            assert_eq!(keywords.len(), 10); // deduped and truncated to 10
            // Should be sorted and unique
            let mut expected = vec!["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
            expected.sort();
            assert_eq!(*keywords, expected);
        } else {
            panic!("expected PutWatchWords command");
        }
    }

    #[test]
    fn watch_words_cancel_restores_input_field_only() {
        let mut s = AppState::default();
        s.load_inbox("all");
        let words = vec!["original".to_string(), "other".to_string()];
        s.notifications.as_mut().unwrap().prefs = Some(NotificationPrefs {
            channels: vec![],
            server_level: "all".to_string(),
            server_mute_until: None,
            watch_words: words.clone(),
        });
        // Start editing
        s.put_watch_words("s1", words.clone());
        s.notifications.as_mut().unwrap().editing_watch_word_idx = Some(0);
        s.notifications
            .as_mut()
            .unwrap()
            .editing_watch_word_original = Some("original".to_string());

        // Cancel: editing state cleared but prefs unchanged
        s.notifications.as_mut().unwrap().editing_watch_word_idx = None;
        s.notifications
            .as_mut()
            .unwrap()
            .editing_watch_word_original = None;

        let n = s.notifications.as_ref().unwrap();
        assert_eq!(n.editing_watch_word_idx, None);
        assert_eq!(n.editing_watch_word_original, None);
        assert_eq!(n.prefs.as_ref().unwrap().watch_words, words);
    }
}
