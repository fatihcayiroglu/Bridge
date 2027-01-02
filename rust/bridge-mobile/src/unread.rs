//! Which channels have messages from others that this account has not read (A4), as the web and the desktop mark
//! them. The server's snapshot is the truth, read when channels are listed and after a reconnect; between two
//! snapshots a content-free `channel:activity` of the server whose channels are listed marks one more. A channel
//! that is opened is read; a silenced channel or server is never marked.

use std::collections::{HashMap, HashSet};

use bridge_net::UnreadChannels;
use serde_json::Value;

use crate::Trouble;
use crate::bridge::Inner;
use crate::talk::Talk;
use crate::views::{Changed, Place};

#[derive(Debug, Default)]
pub(crate) struct Unread {
    /// Channel, and the server it is in.
    channels: HashMap<String, String>,
    muted_channels: HashSet<String>,
    muted_servers: HashSet<String>,
}

impl Unread {
    pub(crate) fn has(&self, channel_id: &str) -> bool {
        self.channels.contains_key(channel_id)
    }

    /// One of the server's channels is marked.
    pub(crate) fn server_has(&self, server_id: &str) -> bool {
        self.channels.values().any(|s| s == server_id)
    }

    /// What the server says now replaces what was known; the channel looked at is read whatever it says.
    fn replace(&mut self, snapshot: UnreadChannels, open: Option<&str>) {
        self.channels = snapshot
            .channels
            .into_iter()
            .filter(|c| Some(c.channel_id.as_str()) != open)
            .map(|c| (c.channel_id, c.server_id))
            .collect();
        self.muted_channels = snapshot.muted.channels.into_iter().collect();
        self.muted_servers = snapshot.muted.servers.into_iter().collect();
    }

    /// A message somebody else wrote in a channel not looked at, and not silenced: it is marked. Says whether it
    /// was not marked before.
    fn activity(
        &mut self,
        channel_id: &str,
        server_id: &str,
        author: Option<&str>,
        me: &str,
        open: Option<&str>,
    ) -> bool {
        if channel_id.is_empty()
            || author == Some(me)
            || open == Some(channel_id)
            || self.muted_channels.contains(channel_id)
            || self.muted_servers.contains(server_id)
        {
            return false;
        }
        self.channels
            .insert(channel_id.to_string(), server_id.to_string())
            .is_none()
    }

    /// Opened, so read. Says whether it was marked.
    pub(crate) fn read(&mut self, channel_id: &str) -> bool {
        self.channels.remove(channel_id).is_some()
    }
}

/// The message was shown in its channel while that was looked at: it is read, also where the signal of it comes
/// late, after another channel was opened.
fn seen_here(talks: &HashMap<String, Talk>, channel_id: &str, message_id: &str) -> bool {
    !message_id.is_empty()
        && talks
            .get(channel_id)
            .is_some_and(|talk| talk.has(message_id))
}

fn open_channel(open: Option<&Place>) -> Option<String> {
    match open {
        Some(Place::Channel { channel_id, .. }) => Some(channel_id.clone()),
        _ => None,
    }
}

impl Inner {
    /// Reads the server's snapshot and tells every listed server's channels anew.
    pub(crate) async fn unread_snapshot(&self) -> Result<(), Trouble> {
        let session = self.session()?;
        let snapshot = self.heard(self.api.unread_channels(&session).await)?;
        let servers: Vec<String> = {
            let mut state = self.state();
            let open = open_channel(state.open.as_ref());
            state.unread.replace(snapshot, open.as_deref());
            state.listed_servers()
        };
        for server_id in servers {
            self.tell(Changed::Channels { server_id });
        }
        self.tell(Changed::Servers);
        Ok(())
    }

    /// A `channel:activity`: one more channel with something new, unless it is looked at, silenced or this
    /// account's own message.
    pub(crate) fn channel_activity(&self, payload: &Value) {
        let text = |key: &str| {
            payload
                .get(key)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string()
        };
        let (channel_id, server_id) = (text("channelId"), text("serverId"));
        let message_id = text("messageId");
        let author = payload
            .get("userId")
            .and_then(Value::as_str)
            .map(str::to_string);
        let me = self.me();
        let marked = {
            let mut state = self.state();
            if seen_here(&state.talks, &channel_id, &message_id) {
                return;
            }
            let open = open_channel(state.open.as_ref());
            state.unread.activity(
                &channel_id,
                &server_id,
                author.as_deref(),
                &me,
                open.as_deref(),
            )
        };
        if marked {
            self.tell(Changed::Channels { server_id });
            self.tell(Changed::Servers);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bridge_net::{MutedPlaces, UnreadChannel};

    fn snapshot(
        channels: &[(&str, &str)],
        muted_channels: &[&str],
        muted_servers: &[&str],
    ) -> UnreadChannels {
        UnreadChannels {
            channels: channels
                .iter()
                .map(|(c, s)| UnreadChannel {
                    channel_id: (*c).into(),
                    server_id: (*s).into(),
                })
                .collect(),
            muted: MutedPlaces {
                channels: muted_channels.iter().map(|c| (*c).into()).collect(),
                servers: muted_servers.iter().map(|s| (*s).into()).collect(),
            },
        }
    }

    #[test]
    fn a_message_already_shown_in_its_channel_does_not_mark_it_when_its_signal_comes_late() {
        let shown: bridge_net::Message = serde_json::from_value(serde_json::json!({
            "_id": "m1", "channelId": "c1", "userId": "u2", "content": "buradayım", "createdAt": 1
        }))
        .unwrap();
        let mut talk = Talk::default();
        talk.arrived(&shown, "me");
        let talks = HashMap::from([("c1".to_string(), talk)]);
        assert!(seen_here(&talks, "c1", "m1"));
        assert!(!seen_here(&talks, "c1", "m2"), "a newer one is not");
        assert!(!seen_here(&talks, "c2", "m1"));
        assert!(
            !seen_here(&talks, "c1", ""),
            "a signal without its message is not"
        );
    }

    #[test]
    fn the_snapshot_replaces_what_was_known_but_the_open_channel_stays_read() {
        let mut unread = Unread::default();
        unread.replace(snapshot(&[("c1", "s1"), ("c2", "s1")], &[], &[]), None);
        assert!(unread.has("c1") && unread.has("c2"));
        unread.replace(
            snapshot(&[("c2", "s1"), ("c3", "s2")], &[], &[]),
            Some("c3"),
        );
        assert!(!unread.has("c1"), "what the server no longer says is gone");
        assert!(unread.has("c2"));
        assert!(!unread.has("c3"), "the channel looked at is read");
    }

    #[test]
    fn live_activity_marks_only_what_somebody_else_wrote_where_nobody_looks_and_nothing_is_silenced()
     {
        let mut unread = Unread::default();
        unread.replace(snapshot(&[], &["quiet"], &["hushed"]), None);
        assert!(unread.activity("c1", "s1", Some("u2"), "me", None));
        assert!(
            !unread.activity("c1", "s1", Some("u2"), "me", None),
            "once is enough"
        );
        assert!(
            !unread.activity("c2", "s1", Some("me"), "me", None),
            "one's own message"
        );
        assert!(
            !unread.activity("c3", "s1", Some("u2"), "me", Some("c3")),
            "the open channel"
        );
        assert!(
            !unread.activity("quiet", "s1", Some("u2"), "me", None),
            "a silenced channel"
        );
        assert!(
            !unread.activity("c4", "hushed", Some("u2"), "me", None),
            "a silenced server"
        );
        assert!(!unread.activity("", "s1", Some("u2"), "me", None));
        assert!(
            unread.activity("c5", "s1", None, "me", None),
            "a message without an author, such as a webhook's"
        );
        assert!(unread.has("c1") && unread.has("c5"));
        assert!(unread.server_has("s1"));
        assert!(!unread.server_has("hushed"));
    }

    #[test]
    fn opening_a_channel_reads_it() {
        let mut unread = Unread::default();
        unread.replace(snapshot(&[("c1", "s1")], &[], &[]), None);
        assert!(unread.server_has("s1"));
        assert!(unread.read("c1"));
        assert!(!unread.has("c1"));
        assert!(
            !unread.server_has("s1"),
            "a server is read with its last channel"
        );
        assert!(!unread.read("c1"));
    }
}
