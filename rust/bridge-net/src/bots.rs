//! Bots of a server and their commands (`server/routes/bots.ts`), the catalog of published ones
//! (`routes/bot-marketplace.ts`), and webhooks that write into a channel (`routes/webhooks.ts`).

use reqwest::Method;
use serde::Deserialize;
use serde::de::DeserializeOwned;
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
