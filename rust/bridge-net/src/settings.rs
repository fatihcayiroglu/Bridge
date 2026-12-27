//! Changing a server, its channels and one's own profile. Server sources:
//! `server/routes/servers/core.ts`, `routes/servers/channels.ts`, `routes/auth.ts` (`PATCH /me`).

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::rest::url_encode;
use crate::{Api, Channel, Result, Role, Server, User};

/// Asked for before something is deleted for everybody.
const DESTRUCTIVE_SCOPE: &str = "destructive-admin";

fn server_path(server: &str) -> String {
    format!("/servers/{}", url_encode(server))
}

fn channel_path(server: &str, channel: &str) -> String {
    format!("{}/channels/{}", server_path(server), url_encode(channel))
}

fn category_path(server: &str, category: &str) -> String {
    format!(
        "{}/categories/{}",
        server_path(server),
        url_encode(category)
    )
}

/// The role of everybody in a rule of a channel.
pub const EVERYONE: &str = "__everyone__";

/// One thing about a channel that is chosen, not written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChannelSetting {
    /// Seconds somebody waits between two messages; the server knows a fixed set of times.
    Slow(u32),
    Category(Option<String>),
    AgeLimit(bool),
    /// Bits of sound a second.
    Bitrate(u32),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelPlace {
    pub id: String,
    pub order: u32,
    pub category_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelRule {
    pub role_id: String,
    #[serde(default)]
    pub allow: u64,
    #[serde(default)]
    pub deny: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct ChannelRules {
    pub overrides: Vec<ChannelRule>,
    pub roles: Vec<Role>,
}

impl Api {
    /// Only its owner may.
    /// The server keeps the icon it has when an empty one is written.
    pub async fn rename_server(
        &self,
        token: &str,
        server: &str,
        name: &str,
        icon: &str,
    ) -> Result<Server> {
        let body = json!({ "name": name, "icon": icon });
        self.mutate(Method::PATCH, &server_path(server), token, body)
            .await
    }

    /// For all its members and for good. `ApiError::StepUpRequired` asks for the password first.
    pub async fn delete_server(&self, token: &str, server: &str) -> Result<()> {
        self.delete_for_all(&server_path(server), token).await
    }

    pub async fn edit_channel(
        &self,
        token: &str,
        server: &str,
        channel: &str,
        name: &str,
        topic: &str,
    ) -> Result<Channel> {
        let body = json!({ "name": name, "topic": topic });
        let path = channel_path(server, channel);
        self.mutate(Method::PATCH, &path, token, body).await
    }

    pub async fn set_channel(
        &self,
        token: &str,
        server: &str,
        channel: &str,
        setting: &ChannelSetting,
    ) -> Result<Channel> {
        let body = match setting {
            ChannelSetting::Slow(seconds) => json!({ "slowmode": seconds }),
            ChannelSetting::Category(id) => json!({ "categoryId": id }),
            ChannelSetting::AgeLimit(on) => json!({ "nsfw": on }),
            ChannelSetting::Bitrate(bits) => json!({ "bitrate": bits }),
        };
        let path = channel_path(server, channel);
        self.mutate(Method::PATCH, &path, token, body).await
    }

    /// All of them or none.
    pub async fn arrange_channels(
        &self,
        token: &str,
        server: &str,
        places: &[ChannelPlace],
    ) -> Result<()> {
        let path = format!("{}/channels/arrange", server_path(server));
        let body = json!({ "channels": places });
        self.mutate::<Value>(Method::POST, &path, token, body)
            .await
            .map(drop)
    }

    pub async fn create_category(&self, token: &str, server: &str, name: &str) -> Result<()> {
        let path = format!("{}/categories", server_path(server));
        self.mutate::<Value>(Method::POST, &path, token, json!({ "name": name }))
            .await
            .map(drop)
    }

    pub async fn rename_category(
        &self,
        token: &str,
        server: &str,
        category: &str,
        name: &str,
    ) -> Result<()> {
        let path = category_path(server, category);
        self.mutate::<Value>(Method::PATCH, &path, token, json!({ "name": name }))
            .await
            .map(drop)
    }

    /// Its channels stay, in no category.
    pub async fn delete_category(&self, token: &str, server: &str, category: &str) -> Result<()> {
        let path = category_path(server, category);
        self.mutate::<Value>(Method::DELETE, &path, token, json!({}))
            .await
            .map(drop)
    }

    /// Every category of the server, in the order they get.
    pub async fn arrange_categories(
        &self,
        token: &str,
        server: &str,
        ids: &[String],
    ) -> Result<()> {
        let path = format!("{}/categories/reorder", server_path(server));
        let place = |(position, id)| json!({ "id": id, "position": position });
        let order: Vec<_> = ids.iter().enumerate().map(place).collect();
        self.mutate::<Value>(Method::POST, &path, token, json!({ "order": order }))
            .await
            .map(drop)
    }

    /// What roles may do in this channel otherwise than in the rest of the server.
    pub async fn channel_rules(
        &self,
        token: &str,
        server: &str,
        channel: &str,
    ) -> Result<ChannelRules> {
        let path = format!("{}/permissions", channel_path(server, channel));
        self.get(&path, token).await
    }

    /// A rule that neither allows nor denies anything is taken away.
    pub async fn set_channel_rule(
        &self,
        token: &str,
        server: &str,
        channel: &str,
        rule: &ChannelRule,
    ) -> Result<()> {
        let role = url_encode(&rule.role_id);
        let path = format!("{}/permissions/{role}", channel_path(server, channel));
        let (method, body) = match rule.allow | rule.deny {
            0 => (Method::DELETE, json!({})),
            _ => (
                Method::PUT,
                json!({ "allow": rule.allow, "deny": rule.deny }),
            ),
        };
        self.mutate::<Value>(method, &path, token, body)
            .await
            .map(drop)
    }

    /// Like `delete_server`. The last channel stays.
    pub async fn delete_channel(&self, token: &str, server: &str, channel: &str) -> Result<()> {
        self.delete_for_all(&channel_path(server, channel), token)
            .await
    }

    async fn delete_for_all(&self, path: &str, token: &str) -> Result<()> {
        let scope = Some(DESTRUCTIVE_SCOPE);
        self.mutate_scoped::<Value>(Method::DELETE, path, token, json!({}), scope)
            .await
            .map(drop)
    }

    /// Changes only the fields that `changes` names. The account as it is afterwards.
    pub async fn edit_me(&self, token: &str, changes: Value) -> Result<User> {
        self.mutate(Method::PATCH, "/me", token, changes).await
    }

    /// The look kept in the account and its revision; 0 when there is none.
    pub async fn saved_look(&self, token: &str) -> Result<(u64, Option<Value>)> {
        let kept: Value = self.get("/account/look", token).await?;
        let look = kept["look"].is_object().then(|| kept["look"].clone());
        Ok((kept["revision"].as_u64().unwrap_or_default(), look))
    }

    /// Keep `look` in the place of the one of `revision`. The new revision; 409 when another device
    /// was faster.
    pub async fn keep_look(&self, token: &str, revision: u64, look: Value) -> Result<u64> {
        let body = json!({ "revision": revision, "look": look });
        let kept: Value = self
            .mutate(Method::PUT, "/account/look", token, body)
            .await?;
        let revision = kept["revision"].as_u64();
        revision.ok_or_else(|| crate::ApiError::Decode("a look without a revision".into()))
    }

    pub async fn remove_look(&self, token: &str) -> Result<()> {
        let gone = self.mutate::<Value>(Method::DELETE, "/account/look", token, json!({}));
        gone.await.map(drop)
    }
}
