//! Changing a server, its channels and one's own profile. Server sources:
//! `server/routes/servers/core.ts`, `routes/servers/channels.ts`, `routes/auth.ts` (`PATCH /me`).

use reqwest::Method;
use serde_json::{Value, json};

use crate::rest::url_encode;
use crate::{Api, Channel, Result, Server, User};

/// Asked for before something is deleted for everybody.
const DESTRUCTIVE_SCOPE: &str = "destructive-admin";

fn server_path(server: &str) -> String {
    format!("/servers/{}", url_encode(server))
}

fn channel_path(server: &str, channel: &str) -> String {
    format!("{}/channels/{}", server_path(server), url_encode(channel))
}

impl Api {
    /// Only its owner may.
    pub async fn rename_server(&self, token: &str, server: &str, name: &str) -> Result<Server> {
        let body = json!({ "name": name });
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

    /// How long somebody waits between two messages; the server knows a fixed set of times.
    pub async fn slow_channel(
        &self,
        token: &str,
        server: &str,
        channel: &str,
        seconds: u32,
    ) -> Result<Channel> {
        let body = json!({ "slowmode": seconds });
        let path = channel_path(server, channel);
        self.mutate(Method::PATCH, &path, token, body).await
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
}
