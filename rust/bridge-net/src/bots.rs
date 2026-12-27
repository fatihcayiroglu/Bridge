//! Bots of a server and their commands (`server/routes/bots.ts`), the catalog of published ones
//! (`routes/bot-marketplace.ts`), and webhooks that write into a channel (`routes/webhooks.ts`).

use reqwest::Method;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::messaging::RawBody;
use crate::rest::url_encode;
use crate::{Api, ApiError, Result};

pub const BOT_NAME_MAX: usize = 100;

/// Somebody writes `/name` into a channel and the bot gets the message.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct BotCommand {
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// What may follow the name.
    #[serde(default)]
    pub usage: String,
    #[serde(rename = "botName", default)]
    pub bot: String,
}

/// What somebody needs for a command of a bot, as whoever manages the server sees it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandGate {
    pub bot_id: String,
    #[serde(default)]
    pub bot_name: String,
    /// `slash` or `context`.
    pub kind: String,
    pub name: String,
    /// The permission the bot asks for.
    #[serde(default)]
    pub asks: Option<String>,
    /// The one this server asks for on top of it.
    #[serde(default)]
    pub rule: Option<String>,
    /// Nobody asks for one, but the name is that of an administrative command.
    #[serde(default)]
    pub suggested: Option<String>,
}

/// A bot this server made.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct ServerBot {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// Others may add it once it is listed.
    #[serde(rename = "isPublic", default)]
    pub public: bool,
}

/// A bot of the catalog.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedBot {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub avatar: String,
    /// What it asks to be allowed.
    #[serde(default)]
    pub requested_scopes: Vec<String>,
    /// Some entries only describe a bot.
    #[serde(default)]
    pub installable: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct Webhook {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(default)]
    pub name: String,
}

/// What a server can tell another program about (`routes/outgoingWebhooks.ts`).
pub const FEED_EVENTS: [&str; 7] = [
    "*",
    "message:new",
    "message:delete",
    "member:join",
    "member:leave",
    "channel:created",
    "channel:deleted",
];

/// An address of another program that the server writes to when something happens.
#[derive(Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Feed {
    #[serde(rename = "_id")]
    pub id: String,
    pub name: String,
    pub url: String,
    pub events: Vec<String>,
    pub enabled: bool,
    /// The answer to the last delivery; 0 when there was none.
    pub last_status: Option<u16>,
    pub last_error: Option<String>,
    pub consecutive_failures: u32,
}

impl Feed {
    /// The program it goes to. The rest of the address can be a password.
    pub fn host(&self) -> &str {
        let rest = self.url.split_once("://").map_or("", |(_, rest)| rest);
        let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
        host.rsplit('@').next().unwrap_or_default()
    }
}

impl std::fmt::Debug for Feed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut shown = f.debug_struct("Feed");
        shown.field("id", &self.id).field("host", &self.host());
        shown.field("events", &self.events).finish_non_exhaustive()
    }
}

/// What is written about one of them. `None` stays as it is.
#[derive(Clone, Default, PartialEq, Eq, Serialize)]
pub struct FeedDraft {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub events: Option<Vec<String>>,
    /// Signs every delivery, so that the other program knows who wrote.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

impl std::fmt::Debug for FeedDraft {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut shown = f.debug_struct("FeedDraft");
        shown
            .field("name", &self.name)
            .field("events", &self.events);
        shown
            .field("enabled", &self.enabled)
            .finish_non_exhaustive()
    }
}

fn feeds_path(server: &str, feed: Option<&str>) -> String {
    let all = format!("/api/v1/servers/{}/outgoing-webhooks", url_encode(server));
    feed.map_or(all.clone(), |feed| format!("{all}/{}", url_encode(feed)))
}

fn typed<T: DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|e| ApiError::Decode(e.to_string()))
}

fn bots_path(server: &str) -> String {
    format!("/api/v1/servers/{}/bots", url_encode(server))
}

fn hooks_path(channel: &str) -> String {
    format!("/api/v1/channels/{}/webhooks", url_encode(channel))
}

/// The text at `key`, which the server says only this once.
fn secret(answer: &Value, key: &str) -> Result<String> {
    let text = answer[key].as_str().map(str::to_string);
    text.ok_or_else(|| ApiError::Decode(format!("no {key}")))
}

impl Api {
    pub async fn bot_commands(&self, token: &str, server: &str) -> Result<Vec<BotCommand>> {
        let path = format!("/api/v1/bots/commands?serverId={}", url_encode(server));
        let answer = self.answered(Method::GET, &path, token, RawBody::None);
        typed(answer.await?["commands"].take())
    }

    pub async fn server_bots(&self, token: &str, server: &str) -> Result<Vec<ServerBot>> {
        let path = bots_path(server);
        let answer = self.answered(Method::GET, &path, token, RawBody::None);
        typed(answer.await?)
    }

    /// The token the bot signs in with.
    pub async fn new_bot(
        &self,
        token: &str,
        server: &str,
        name: &str,
        about: &str,
    ) -> Result<String> {
        let body = RawBody::Json(json!({ "name": name, "description": about }));
        let path = bots_path(server);
        let made = self.answered(Method::POST, &path, token, body).await?;
        secret(&made, "token")
    }

    /// Another token; the last one works no longer.
    pub async fn new_bot_token(&self, token: &str, server: &str, bot: &str) -> Result<String> {
        let path = format!("{}/{}/token", bots_path(server), url_encode(bot));
        let made = self.answered(Method::POST, &path, token, RawBody::None);
        secret(&made.await?, "token")
    }

    pub async fn publish_bot(&self, token: &str, server: &str, bot: &str, on: bool) -> Result<()> {
        let path = format!("{}/{}", bots_path(server), url_encode(bot));
        let body = RawBody::Json(json!({ "isPublic": on }));
        self.finish(Method::PATCH, &path, token, body).await
    }

    pub async fn delete_bot(&self, token: &str, server: &str, bot: &str) -> Result<()> {
        let path = format!("{}/{}", bots_path(server), url_encode(bot));
        self.finish(Method::DELETE, &path, token, RawBody::None)
            .await
    }

    pub async fn listed_bots(&self, token: &str, words: &str) -> Result<Vec<ListedBot>> {
        let path = format!(
            "/api/v1/bots/marketplace?limit=100&q={}",
            url_encode(words.trim())
        );
        let answer = self.answered(Method::GET, &path, token, RawBody::None);
        typed(answer.await?["bots"].take())
    }

    /// The ids of the listed bots this server has.
    pub async fn installed_bots(&self, token: &str, server: &str) -> Result<Vec<String>> {
        let server = url_encode(server);
        let path = format!("/api/v1/bots/marketplace/installed?serverId={server}");
        let answer = self.answered(Method::GET, &path, token, RawBody::None);
        typed(answer.await?["installed"].take())
    }

    pub async fn command_gates(&self, token: &str, server: &str) -> Result<Vec<CommandGate>> {
        let path = format!("/api/v1/servers/{}/bot-commands", url_encode(server));
        let answer = self.answered(Method::GET, &path, token, RawBody::None);
        typed(answer.await?["commands"].take())
    }

    /// `None` leaves only what the bot asks for.
    pub async fn set_command_gate(
        &self,
        token: &str,
        server: &str,
        (bot, kind, name): (&str, &str, &str),
        permission: Option<&str>,
    ) -> Result<()> {
        let path = format!("/api/v1/servers/{}/bot-commands", url_encode(server));
        let body = json!({ "botId": bot, "kind": kind, "name": name, "permission": permission });
        self.finish(Method::PUT, &path, token, RawBody::Json(body))
            .await
    }

    /// `scopes` is what was shown and agreed to: the server refuses when the bot asks for something
    /// else by now.
    pub async fn install_bot(
        &self,
        token: &str,
        server: &str,
        bot: &str,
        scopes: &[String],
    ) -> Result<()> {
        let path = format!("/api/v1/bots/marketplace/{}/install", url_encode(bot));
        let body = RawBody::Json(json!({ "serverId": server, "acceptedPermissions": scopes }));
        self.finish(Method::POST, &path, token, body).await
    }

    pub async fn uninstall_bot(&self, token: &str, server: &str, bot: &str) -> Result<()> {
        let (bot, server) = (url_encode(bot), url_encode(server));
        let path = format!("/api/v1/bots/marketplace/{bot}/install/{server}");
        self.finish(Method::DELETE, &path, token, RawBody::None)
            .await
    }

    pub async fn feeds(&self, token: &str, server: &str) -> Result<Vec<Feed>> {
        let path = feeds_path(server, None);
        let answer = self.answered(Method::GET, &path, token, RawBody::None);
        typed(answer.await?)
    }

    /// A new one, or changes to the one with this id.
    pub async fn write_feed(
        &self,
        token: &str,
        server: &str,
        feed: Option<&str>,
        draft: &FeedDraft,
    ) -> Result<()> {
        let method = if feed.is_some() {
            Method::PATCH
        } else {
            Method::POST
        };
        let body = RawBody::Json(json!(draft));
        self.finish(method, &feeds_path(server, feed), token, body)
            .await
    }

    /// Writes to it once. How that went is in the list, like for every delivery.
    pub async fn try_feed(&self, token: &str, server: &str, feed: &str) -> Result<()> {
        let path = format!("{}/test", feeds_path(server, Some(feed)));
        self.finish(Method::POST, &path, token, RawBody::None).await
    }

    pub async fn delete_feed(&self, token: &str, server: &str, feed: &str) -> Result<()> {
        let path = feeds_path(server, Some(feed));
        self.finish(Method::DELETE, &path, token, RawBody::None)
            .await
    }

    pub async fn webhooks(&self, token: &str, channel: &str) -> Result<Vec<Webhook>> {
        let path = hooks_path(channel);
        let answer = self.answered(Method::GET, &path, token, RawBody::None);
        typed(answer.await?)
    }

    /// The address to write to. Whoever knows it can write into the channel.
    pub async fn new_webhook(&self, token: &str, channel: &str, name: &str) -> Result<String> {
        let body = RawBody::Json(json!({ "name": name }));
        let path = hooks_path(channel);
        let made = self.answered(Method::POST, &path, token, body).await?;
        let (id, key) = (secret(&made, "_id")?, secret(&made, "token")?);
        let (id, key) = (url_encode(&id), url_encode(&key));
        Ok(format!("{}/api/webhooks/{id}?token={key}", self.base()))
    }

    pub async fn delete_webhook(&self, token: &str, channel: &str, hook: &str) -> Result<()> {
        let path = format!("{}/{}", hooks_path(channel), url_encode(hook));
        self.finish(Method::DELETE, &path, token, RawBody::None)
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_address_of_another_program_is_not_told() {
        let feed: Feed = serde_json::from_value(json!({"_id": "f", "name": "n", "enabled": true,
            "url": "https://u:p@hooks.example.com:8443/services/T0/gizli?x=1", "lastStatus": null,
            "events": ["*"], "consecutiveFailures": 2, "secret": "••••••••"}))
        .unwrap();
        assert_eq!(feed.host(), "hooks.example.com:8443");
        assert!(!format!("{feed:?}").contains("gizli"));
        let draft = FeedDraft {
            url: Some(feed.url),
            secret: Some("gizli".into()),
            ..FeedDraft::default()
        };
        assert!(!format!("{draft:?}").contains("gizli"));
        let sent = json!(FeedDraft {
            enabled: Some(false),
            ..FeedDraft::default()
        });
        assert_eq!(sent, json!({ "enabled": false }));
    }
}
