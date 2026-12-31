//! The inbox on the phone (A7): mentions, replies and direct messages that wait for this account, each with where it
//! leads, and how many of each kind there are. The server decides what is in it and checks again that each can be
//! seen; marking one or all as read is the server's too.

use bridge_net::{InboxDestination, InboxItem, InboxResponse};

use crate::Trouble;
use crate::bridge::{Bridge, State};
use crate::views::{Face, Place};

/// Which of the inbox is listed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum InboxFilter {
    All,
    Mentions,
    Replies,
    Directs,
}

impl InboxFilter {
    fn name(self) -> &'static str {
        match self {
            InboxFilter::All => "all",
            InboxFilter::Mentions => "mentions",
            InboxFilter::Replies => "replies",
            InboxFilter::Directs => "dms",
        }
    }
}

/// One thing in the inbox.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct InboxRow {
    pub id: String,
    /// `mention`, `reply`, `dm`, `watch`, `reminder`, as the server names it.
    pub kind: String,
    pub who: String,
    pub face: Face,
    pub words: String,
    pub at: f64,
    pub unread: u64,
    /// Where it was said: the channel and server, or the group; nothing for a direct message.
    pub said_in: Option<String>,
    /// Where opening it leads; `None` for a conversation this phone has not listed yet.
    pub place: Option<Place>,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct InboxView {
    pub rows: Vec<InboxRow>,
    pub all: u64,
    pub mentions: u64,
    pub replies: u64,
    pub directs: u64,
}

fn row(item: &InboxItem, state: &State) -> Option<InboxRow> {
    let (said_in, place) = match &item.destination {
        InboxDestination::Channel {
            channel_id,
            server_id,
            channel,
            server,
            ..
        } => {
            let named = |p: &Option<bridge_net::InboxPlace>| {
                p.as_ref().map(|p| p.name.clone()).filter(|n| !n.is_empty())
            };
            let said = match (named(channel), named(server)) {
                (Some(c), Some(s)) => Some(format!("#{c} · {s}")),
                (Some(c), None) => Some(format!("#{c}")),
                (None, s) => s,
            };
            let place = Place::Channel {
                server_id: server_id.clone(),
                channel_id: channel_id.clone(),
            };
            (said, Some(place))
        }
        InboxDestination::Dm { dm_id } => (None, state.place(dm_id)),
        InboxDestination::Gdm { group_id, group } => {
            let said = group
                .as_ref()
                .map(|g| g.name.clone())
                .filter(|n| !n.is_empty());
            let place = Place::Group {
                group_id: group_id.clone(),
            };
            (said, Some(place))
        }
        // A saved message has its own list (`find.rs`); what the server adds later is left out, not guessed.
        InboxDestination::Saved { .. } | InboxDestination::Unknown => return None,
    };
    let sender = item.sender.as_ref();
    let who = sender.map(|s| s.display_name.clone()).unwrap_or_default();
    Some(InboxRow {
        id: item.id.clone(),
        kind: item.kind.clone(),
        face: Face::new(
            &who,
            sender.and_then(|s| s.avatar_color.as_deref()),
            sender.and_then(|s| s.avatar_url.as_deref()),
        ),
        who,
        words: item.preview.clone().unwrap_or_default(),
        at: item.created_at,
        unread: item.unread_count,
        said_in,
        place,
    })
}

fn view(answer: &InboxResponse, state: &State) -> InboxView {
    InboxView {
        rows: answer.items.iter().filter_map(|i| row(i, state)).collect(),
        all: answer.counts.all,
        mentions: answer.counts.mentions,
        replies: answer.counts.replies,
        directs: answer.counts.dms,
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    pub async fn inbox(&self, filter: InboxFilter) -> Result<InboxView, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let answer = inner.heard(inner.api.inbox(&session, Some(filter.name())).await)?;
        Ok(view(&answer, &inner.state()))
    }

    /// One thing is read; the inbox as it is then.
    pub async fn inbox_read(&self, id: String, filter: InboxFilter) -> Result<InboxView, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(inner.api.inbox_mark_read(&session, &id).await)?;
        self.inbox(filter).await
    }

    /// Everything in it is read.
    pub async fn inbox_read_all(&self, filter: InboxFilter) -> Result<InboxView, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(inner.api.inbox_read_all(&session).await)?;
        self.inbox(filter).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn what_the_server_lists_leads_where_it_was_said() {
        let answer: InboxResponse = serde_json::from_value(json!({
            "items": [
                {"id": "n1", "kind": "mention", "unreadCount": 2, "createdAt": 7.0,
                 "sender": {"_id": "u2", "displayName": "Ayşe Kaya", "avatarColor": "#336699"},
                 "preview": "@ben bakar mısın",
                 "destination": {"type": "channel", "messageId": "m1", "channelId": "c1", "serverId": "s1",
                                 "channel": {"name": "genel"}, "server": {"name": "Okul"}}},
                {"id": "n2", "kind": "reply", "destination": {"type": "gdm", "groupId": "g1", "group": {"name": "Aile"}}},
                {"id": "n3", "kind": "dm", "destination": {"type": "dm", "dmId": "d9"}},
                {"id": "n4", "kind": "reminder", "destination": {"type": "saved", "savedId": "x"}},
                {"id": "n5", "kind": "new", "destination": {"type": "elsewhere"}}
            ],
            "counts": {"all": 5, "mentions": 1, "replies": 1, "dms": 1}
        }))
        .unwrap();
        let shown = view(&answer, &State::default());
        assert_eq!(
            shown.rows.len(),
            3,
            "a saved message and what is not known are left out"
        );
        let mention = &shown.rows[0];
        assert_eq!(mention.said_in.as_deref(), Some("#genel · Okul"));
        assert_eq!(
            mention.place,
            Some(Place::Channel {
                server_id: "s1".into(),
                channel_id: "c1".into()
            })
        );
        assert_eq!((mention.unread, mention.who.as_str()), (2, "Ayşe Kaya"));
        assert_eq!(mention.face.initials, "AK");
        assert_eq!(shown.rows[1].said_in.as_deref(), Some("Aile"));
        assert_eq!(
            shown.rows[2].place, None,
            "a direct conversation this phone has not listed has no place yet"
        );
        assert_eq!(
            (shown.all, shown.mentions, shown.replies, shown.directs),
            (5, 1, 1, 1)
        );
        assert_eq!(InboxFilter::Directs.name(), "dms");
    }
}
