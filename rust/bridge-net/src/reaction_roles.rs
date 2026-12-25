//! Roles people take with a reaction to a message (`server/routes/reactionRoles.ts`).

use reqwest::Method;
use serde::Deserialize;
use serde_json::json;

use crate::rest::url_encode;
use crate::{Api, Result};

/// The longest reaction the server takes, counted as JavaScript does.
pub const REACTION_MAX: usize = 32;

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReactionRule {
    #[serde(rename = "_id")]
    pub id: String,
    pub server_id: String,
    pub channel_id: String,
    pub message_id: String,
    pub emoji: String,
    pub role_id: String,
    /// Of these a person has only one per message.
    #[serde(default)]
    pub exclusive: bool,
    /// Made by those who run the installation.
    #[serde(default)]
    pub by_platform: bool,
    /// The next two are told only to those who may change it.
    #[serde(default)]
    pub works: Option<bool>,
    #[serde(default)]
    pub needs_another_role: bool,
}

/// A rule that is to be made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewReactionRule {
    pub channel_id: String,
    pub message_id: String,
    pub emoji: String,
    pub role_id: String,
    pub exclusive: bool,
}

fn path(server_id: &str) -> String {
    format!("/servers/{}/reaction-roles", url_encode(server_id))
}

impl Api {
    pub async fn reaction_roles(&self, token: &str, server_id: &str) -> Result<Vec<ReactionRule>> {
        self.get(&path(server_id), token).await
    }

    pub async fn reaction_role_create(
        &self,
        token: &str,
        server_id: &str,
        rule: &NewReactionRule,
    ) -> Result<()> {
        let body = json!({
            "channelId": rule.channel_id, "messageId": rule.message_id, "emoji": rule.emoji,
            "roleId": rule.role_id, "exclusive": rule.exclusive,
        });
        self.done(Method::POST, &path(server_id), token, body).await
    }

    pub async fn reaction_role_exclusive(
        &self,
        token: &str,
        server_id: &str,
        id: &str,
        exclusive: bool,
    ) -> Result<()> {
        let path = format!("{}/{}", path(server_id), url_encode(id));
        let body = json!({ "exclusive": exclusive });
        self.done(Method::PATCH, &path, token, body).await
    }

    pub async fn reaction_role_delete(&self, token: &str, server_id: &str, id: &str) -> Result<()> {
        let path = format!("{}/{}", path(server_id), url_encode(id));
        self.done(Method::DELETE, &path, token, json!({})).await
    }
}
