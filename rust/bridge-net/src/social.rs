//! Friends and blocking, pinned messages, saved messages with reminders, and the caller's own
//! permissions in a server. Server sources: `server/routes/friends.ts`, `routes/pins.ts`,
//! `routes/saved.ts`, `routes/servers/core.ts` (`me/permissions`). Every route decides again on the
//! server; what is read here only chooses which buttons to show.

use reqwest::Method;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::rest::url_encode;
use crate::{Api, InboxSender, Message, Result, User};

/// A hundred members of a server, and where the next begin.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct MemberPage {
    #[serde(default)]
    pub members: Vec<User>,
    #[serde(rename = "nextCursor", default)]
    pub next: Option<String>,
}

/// Somebody asks to be a friend (`GET /friends/pending`: only requests to the caller).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct FriendRequest {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(rename = "userId")]
    pub user_id: String,
    #[serde(default)]
    pub sender: Option<User>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct BlockedUser {
    #[serde(rename = "userId")]
    pub user_id: String,
    /// `None` when the account is gone.
    #[serde(default)]
    pub user: Option<User>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SavedKind {
    Channel,
    Dm,
    Group,
}

impl SavedKind {
    fn code(self) -> &'static str {
        match self {
            SavedKind::Channel => "channel",
            SavedKind::Dm => "dm",
            SavedKind::Group => "gdm",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SavedItem {
    pub id: String,
    /// The message was deleted, or the caller may no longer read it.
    #[serde(default)]
    pub unavailable: bool,
    #[serde(rename = "remindAt", default)]
    pub remind_at: Option<i64>,
    #[serde(rename = "remindedAt", default)]
    pub reminded_at: Option<i64>,
    #[serde(default)]
    pub preview: String,
    #[serde(default)]
    pub sender: Option<InboxSender>,
    #[serde(default)]
    pub destination: Option<SavedDestination>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum SavedDestination {
    Channel {
        #[serde(rename = "channelId")]
        channel_id: String,
    },
    Dm {
        user: User,
    },
    Gdm {
        #[serde(rename = "groupId")]
        group_id: String,
    },
    #[serde(other)]
    Unknown,
}

impl Api {
    /// The owner cannot leave.
    pub async fn leave_server(&self, token: &str, server_id: &str) -> Result<()> {
        let path = format!("/servers/{}/leave", url_encode(server_id));
        self.done(Method::POST, &path, token, json!({})).await
    }

    pub async fn friends(&self, token: &str) -> Result<Vec<User>> {
        self.get("/friends", token).await
    }

    pub async fn friend_requests(&self, token: &str) -> Result<Vec<FriendRequest>> {
        self.get("/friends/pending", token).await
    }

    pub async fn blocked_users(&self, token: &str) -> Result<Vec<BlockedUser>> {
        #[derive(Deserialize)]
        struct Answer {
            blocks: Vec<BlockedUser>,
        }
        let answer: Answer = self.get("/friends/blocks", token).await?;
        Ok(answer.blocks)
    }

    pub async fn friend_request(&self, token: &str, username: &str) -> Result<()> {
        let body = json!({ "username": username });
        self.done(Method::POST, "/friends/request", token, body)
            .await
    }

    pub async fn friend_answer(&self, token: &str, request_id: &str, accept: bool) -> Result<()> {
        let answer = if accept { "accept" } else { "decline" };
        let path = format!("/friends/{}/{answer}", url_encode(request_id));
        self.done(Method::POST, &path, token, json!({})).await
    }

    pub async fn friend_remove(&self, token: &str, user_id: &str) -> Result<()> {
        let path = format!("/friends/{}", url_encode(user_id));
        self.done(Method::DELETE, &path, token, json!({})).await
    }

    /// Blocking somebody also ends the friendship (server rule).
    pub async fn block_user(&self, token: &str, user_id: &str) -> Result<()> {
        let body = json!({ "userId": user_id });
        self.done(Method::POST, "/friends/blocks", token, body)
            .await
    }

    pub async fn unblock_user(&self, token: &str, user_id: &str) -> Result<()> {
        let path = format!("/friends/blocks/{}", url_encode(user_id));
        self.done(Method::DELETE, &path, token, json!({})).await
    }

    /// The caller's own permission bits in a server.
    pub async fn my_permissions(&self, token: &str, server_id: &str) -> Result<u64> {
        #[derive(Deserialize)]
        struct Answer {
            permissions: u64,
        }
        let path = format!("/servers/{}/me/permissions", url_encode(server_id));
        let answer: Answer = self.get(&path, token).await?;
        Ok(answer.permissions)
    }

    /// `GET /servers/:serverId/members`, a hundred at a time.
    pub async fn members(
        &self,
        token: &str,
        server_id: &str,
        cursor: Option<&str>,
    ) -> Result<MemberPage> {
        let mut path = format!("/servers/{}/members?limit=100", url_encode(server_id));
        if let Some(cursor) = cursor {
            path.push_str("&cursor=");
            path.push_str(&url_encode(cursor));
        }
        self.get(&path, token).await
    }

    /// The newest 50 pinned messages, newest first.
    pub async fn pinned_messages(&self, token: &str, channel_id: &str) -> Result<Vec<Message>> {
        let path = format!("/channels/{}/pins", url_encode(channel_id));
        self.get(&path, token).await
    }

    pub async fn saved_messages(&self, token: &str) -> Result<Vec<SavedItem>> {
        #[derive(Deserialize)]
        struct Answer {
            items: Vec<SavedItem>,
        }
        let answer: Answer = self.get("/saved", token).await?;
        Ok(answer.items)
    }

    /// False when it was saved already.
    pub async fn save_message(
        &self,
        token: &str,
        kind: SavedKind,
        destination_id: &str,
        message_id: &str,
    ) -> Result<bool> {
        #[derive(Deserialize)]
        struct Answer {
            created: bool,
        }
        let body = json!({
            "destinationType": kind.code(), "destinationId": destination_id, "messageId": message_id,
        });
        let answer: Answer = self.mutate(Method::POST, "/saved", token, body).await?;
        Ok(answer.created)
    }

    /// Unix milliseconds, 5 seconds to 30 days from now; `None` takes the reminder away.
    pub async fn saved_remind(&self, token: &str, id: &str, at: Option<i64>) -> Result<()> {
        let path = format!("/saved/{}/reminder", url_encode(id));
        let body = json!({ "remindAt": at });
        self.done(Method::PUT, &path, token, body).await
    }

    pub async fn saved_remove(&self, token: &str, id: &str) -> Result<()> {
        let path = format!("/saved/{}", url_encode(id));
        self.done(Method::DELETE, &path, token, json!({})).await
    }

    pub(crate) async fn done(
        &self,
        method: Method,
        path: &str,
        token: &str,
        body: Value,
    ) -> Result<()> {
        self.mutate::<Value>(method, path, token, body)
            .await
            .map(drop)
    }
}
