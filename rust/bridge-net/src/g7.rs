//! G7 contracts (workstream G7): message search, the attention inbox, and notification
//! preferences. Server sources: `server/routes/search.ts`, `routes/inbox.ts`,
//! `routes/notificationPrefs.ts` (mounted `/api/v1/search`, `/api/v1/inbox`,
//! `/api/v1/notification-prefs`). Every route re-authorizes server-side (membership +
//! VIEW_CHANNELS pushed into the query, per-item re-hydration for inbox); these types
//! only mirror the wire shapes.

use reqwest::Method;
use serde::Deserialize;
use serde_json::json;

use crate::{Api, Message, Result};

/// One search hit: the canonical message plus server enrichment.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SearchMessage {
    #[serde(flatten)]
    pub message: Message,
    #[serde(rename = "channelName", default)]
    pub channel_name: Option<String>,
    #[serde(default)]
    pub highlight: Option<String>,
    #[serde(default)]
    pub score: Option<f64>,
}

/// `GET /search` answer.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SearchResults {
    #[serde(default)]
    pub messages: Vec<SearchMessage>,
    #[serde(default)]
    pub channels: Vec<SearchChannel>,
    #[serde(default)]
    pub members: Vec<crate::models::User>,
    #[serde(rename = "hasMore", default)]
    pub has_more: bool,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SearchChannel {
    #[serde(rename = "_id")]
    pub id: String,
    pub name: String,
    #[serde(rename = "serverId", default)]
    pub server_id: String,
}

/// Search scope/filter parameters (all optional; server validates bounds).
#[derive(Debug, Clone, Default)]
pub struct SearchQuery<'a> {
    pub server_id: Option<&'a str>,
    pub channel_id: Option<&'a str>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

/// One attention-inbox row (`GET /inbox`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct InboxItem {
    pub id: String,
    pub kind: String,
    #[serde(rename = "unreadCount", default)]
    pub unread_count: u64,
    #[serde(rename = "createdAt", default)]
    pub created_at: f64,
    #[serde(default)]
    pub sender: Option<InboxSender>,
    #[serde(default)]
    pub preview: Option<String>,
    pub destination: InboxDestination,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct InboxSender {
    #[serde(rename = "_id", default)]
    pub id: String,
    #[serde(rename = "displayName", default)]
    pub display_name: String,
    #[serde(rename = "avatarColor", default)]
    pub avatar_color: Option<String>,
    #[serde(rename = "avatarUrl", default)]
    pub avatar_url: Option<String>,
}

/// What a channel, a server or a group is called.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct InboxPlace {
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum InboxDestination {
    Channel {
        #[serde(rename = "messageId")]
        message_id: String,
        #[serde(rename = "channelId")]
        channel_id: String,
        #[serde(rename = "serverId")]
        server_id: String,
        #[serde(default)]
        channel: Option<InboxPlace>,
        #[serde(default)]
        server: Option<InboxPlace>,
    },
    Dm {
        #[serde(rename = "dmId")]
        dm_id: String,
    },
    Gdm {
        #[serde(rename = "groupId")]
        group_id: String,
        #[serde(default)]
        group: Option<InboxPlace>,
    },
    Saved {
        #[serde(rename = "savedId")]
        saved_id: String,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct InboxCounts {
    #[serde(default)]
    pub all: u64,
    #[serde(default)]
    pub mentions: u64,
    #[serde(default)]
    pub watches: u64,
    #[serde(default)]
    pub replies: u64,
    #[serde(default)]
    pub dms: u64,
    #[serde(default)]
    pub reminders: u64,
}

/// `GET /inbox` answer (also the 503 fail-closed shape: empty items + zero counts).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct InboxResponse {
    #[serde(default)]
    pub items: Vec<InboxItem>,
    pub counts: InboxCounts,
    #[serde(default)]
    pub filter: Option<String>,
}

/// One per-channel notification preference row.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ChannelPref {
    #[serde(rename = "channelId", default)]
    pub channel_id: String,
    #[serde(default)]
    pub level: String,
    #[serde(rename = "muteUntil", default)]
    pub mute_until: Option<f64>,
}

/// `GET /notification-prefs?serverId=` answer.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct NotificationPrefs {
    #[serde(default)]
    pub channels: Vec<ChannelPref>,
    #[serde(rename = "serverLevel", default)]
    pub server_level: String,
    #[serde(rename = "serverMuteUntil", default)]
    pub server_mute_until: Option<f64>,
    #[serde(rename = "watchWords", default)]
    pub watch_words: Vec<String>,
}

/// One channel with messages from others that this account has not seen.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct UnreadChannel {
    #[serde(rename = "channelId")]
    pub channel_id: String,
    #[serde(rename = "serverId")]
    pub server_id: String,
}

/// Channels and servers this account has silenced, so that their live activity is passed over too.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
pub struct MutedPlaces {
    #[serde(default)]
    pub channels: Vec<String>,
    #[serde(default)]
    pub servers: Vec<String>,
}

/// `GET /notification-prefs/unread-channels` answer: a snapshot that replaces what was known.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
pub struct UnreadChannels {
    #[serde(default)]
    pub channels: Vec<UnreadChannel>,
    #[serde(default)]
    pub muted: MutedPlaces,
}

impl Api {
    /// `GET /api/v1/notification-prefs/unread-channels` — only channels the caller can view, none of a silenced
    /// channel or server; an empty answer when the server could not tell.
    pub async fn unread_channels(&self, token: &str) -> Result<UnreadChannels> {
        self.get("/notification-prefs/unread-channels", token).await
    }

    /// `GET /api/v1/search` — channel message search (membership + channel-visibility
    /// allowlists are enforced server-side before ranking).
    pub async fn search(
        &self,
        token: &str,
        query: &str,
        scope: &SearchQuery<'_>,
    ) -> Result<SearchResults> {
        let mut path = format!("/search?q={}&type=messages", crate::rest::url_encode(query));
        if let Some(sid) = scope.server_id {
            path.push_str(&format!("&serverId={}", crate::rest::url_encode(sid)));
        }
        if let Some(cid) = scope.channel_id {
            path.push_str(&format!("&channelId={}", crate::rest::url_encode(cid)));
        }
        if let Some(limit) = scope.limit {
            path.push_str(&format!("&limit={}", limit.clamp(1, 50)));
        }
        if let Some(offset) = scope.offset {
            path.push_str(&format!("&offset={offset}"));
        }
        self.get(&path, token).await
    }

    /// `GET /api/v1/inbox` — re-authorized attention items; `filter` is one of
    /// all/mentions/watches/replies/dms/reminders (others mean all, server-side).
    pub async fn inbox(&self, token: &str, filter: Option<&str>) -> Result<InboxResponse> {
        let path = match filter {
            Some(f) => format!("/inbox?filter={}", crate::rest::url_encode(f)),
            None => "/inbox".to_string(),
        };
        self.get(&path, token).await
    }

    /// `PATCH /api/v1/inbox/:id/read`.
    pub async fn inbox_mark_read(&self, token: &str, id: &str) -> Result<serde_json::Value> {
        self.mutate(
            Method::PATCH,
            &format!("/inbox/{}/read", crate::rest::url_encode(id)),
            token,
            json!({}),
        )
        .await
    }

    /// `PATCH /api/v1/inbox/read-all`.
    pub async fn inbox_read_all(&self, token: &str) -> Result<serde_json::Value> {
        self.mutate(Method::PATCH, "/inbox/read-all", token, json!({}))
            .await
    }

    /// `POST /api/v1/mobile/push/register` (`server/routes/mobilePush.ts`): this installation's push token, kept with
    /// the sign-in it was sent under, so that signing that one out forgets it there too.
    pub async fn push_register(
        &self,
        token: &str,
        platform: &str,
        push_token: &str,
    ) -> Result<serde_json::Value> {
        self.mutate(
            Method::POST,
            "/mobile/push/register",
            token,
            json!({ "token": push_token, "platform": platform }),
        )
        .await
    }

    /// `DELETE /api/v1/mobile/push/unregister` with the token: only this installation's row, and only the caller's.
    pub async fn push_unregister(
        &self,
        token: &str,
        push_token: &str,
    ) -> Result<serde_json::Value> {
        self.mutate(
            Method::DELETE,
            "/mobile/push/unregister",
            token,
            json!({ "token": push_token }),
        )
        .await
    }

    /// `POST /api/v1/mobile/push/badge/clear`: the number on the icons of the caller's devices goes back to nothing.
    pub async fn push_badge_clear(&self, token: &str) -> Result<serde_json::Value> {
        self.mutate(Method::POST, "/mobile/push/badge/clear", token, json!({}))
            .await
    }

    /// `GET /api/v1/notification-prefs?serverId=` (403 for non-members).
    pub async fn notification_prefs(
        &self,
        token: &str,
        server_id: &str,
    ) -> Result<NotificationPrefs> {
        self.get(
            &format!(
                "/notification-prefs?serverId={}",
                crate::rest::url_encode(server_id)
            ),
            token,
        )
        .await
    }

    /// `PUT /api/v1/notification-prefs` — per-channel level (canonical channel +
    /// current visibility required server-side).
    pub async fn put_channel_pref(
        &self,
        token: &str,
        channel_id: &str,
        level: &str,
        mute_until: Option<u64>,
    ) -> Result<serde_json::Value> {
        self.mutate(
            Method::PUT,
            "/notification-prefs",
            token,
            json!({ "channelId": channel_id, "level": level, "muteUntil": mute_until }),
        )
        .await
    }

    /// `PUT /api/v1/notification-prefs/server` — server-wide level for a member.
    pub async fn put_server_pref(
        &self,
        token: &str,
        server_id: &str,
        level: &str,
        mute_until: Option<u64>,
    ) -> Result<serde_json::Value> {
        self.mutate(
            Method::PUT,
            "/notification-prefs/server",
            token,
            json!({ "serverId": server_id, "level": level, "muteUntil": mute_until }),
        )
        .await
    }

    /// `PUT /api/v1/notification-prefs/keywords` — replace the watch-word set (≤10
    /// literal words server-side).
    pub async fn put_watch_words(
        &self,
        token: &str,
        server_id: &str,
        keywords: &[String],
    ) -> Result<Vec<String>> {
        let v: serde_json::Value = self
            .mutate(
                Method::PUT,
                "/notification-prefs/keywords",
                token,
                json!({ "serverId": server_id, "keywords": keywords }),
            )
            .await?;
        Ok(v.get("watchWords")
            .and_then(|w| w.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|w| w.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default())
    }

    /// `DELETE /api/v1/notification-prefs/:channelId` (idempotent server-side).
    pub async fn delete_pref(&self, token: &str, channel_id: &str) -> Result<serde_json::Value> {
        self.mutate(
            Method::DELETE,
            &format!(
                "/notification-prefs/{}",
                crate::rest::url_encode(channel_id)
            ),
            token,
            json!({}),
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_unread_snapshot_decodes_and_an_empty_one_is_nothing() {
        let unread: UnreadChannels = serde_json::from_value(json!({
            "channels": [{"channelId": "c1", "serverId": "s1"}],
            "muted": {"channels": ["c2"], "servers": ["s3"]}
        }))
        .unwrap();
        assert_eq!(
            unread.channels,
            vec![UnreadChannel {
                channel_id: "c1".into(),
                server_id: "s1".into()
            }]
        );
        assert_eq!(unread.muted.channels, vec!["c2".to_string()]);
        assert_eq!(unread.muted.servers, vec!["s3".to_string()]);
        let nothing: UnreadChannels = serde_json::from_value(json!({})).unwrap();
        assert_eq!(nothing, UnreadChannels::default());
    }

    #[test]
    fn inbox_and_search_shapes_decode() {
        let inbox: InboxResponse = serde_json::from_value(json!({
            "items": [{
                "id": "n1", "kind": "mention", "unreadCount": 1, "createdAt": 7.0,
                "sender": {"_id": "u2", "displayName": "Ayşe"},
                "preview": "merhaba",
                "destination": {"type": "channel", "messageId": "m1", "channelId": "c1", "serverId": "s1"}
            }],
            "counts": {"all": 3, "mentions": 1, "watches": 0, "replies": 0, "dms": 2, "reminders": 0},
            "filter": "all"
        }))
        .unwrap();
        assert_eq!(inbox.items.len(), 1);
        assert!(matches!(
            inbox.items[0].destination,
            InboxDestination::Channel { .. }
        ));
        assert_eq!(inbox.counts.dms, 2);

        let search: SearchResults = serde_json::from_value(json!({
            "messages": [{
                "_id": "m1", "channelId": "c1", "serverId": "s1", "userId": "u2",
                "displayName": "Ayşe", "content": "zebra elma", "createdAt": 5.0,
                "channelName": "genel", "highlight": "<b>elma</b>", "score": 1.5
            }],
            "channels": [{"_id": "c1", "name": "genel", "serverId": "s1"}],
            "members": [], "hasMore": false
        }))
        .unwrap();
        assert_eq!(search.messages[0].channel_name.as_deref(), Some("genel"));
        assert_eq!(search.messages[0].message.content, "zebra elma");
    }
}
