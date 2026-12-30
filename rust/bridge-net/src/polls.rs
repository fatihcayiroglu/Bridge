//! Polls of a channel, and messages sent later. Server sources: `server/routes/polls.ts`,
//! `server/routes/scheduled.ts`.

use reqwest::Method;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::rest::url_encode;
use crate::{Api, Result};

/// What the server keeps; more is cut off there.
pub const POLL_QUESTION_MAX: usize = 300;
pub const POLL_OPTION_MAX: usize = 100;
/// Fewer or more options are refused.
pub const POLL_OPTIONS: std::ops::RangeInclusive<usize> = 2..=10;
pub const SCHEDULED_TEXT_MAX: usize = 2000;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Poll {
    #[serde(rename = "_id")]
    pub id: String,
    pub question: String,
    pub options: Vec<PollOption>,
    #[serde(default)]
    pub created_by: Option<String>,
    #[serde(default)]
    pub multi_select: bool,
    #[serde(default)]
    pub allow_vote_change: bool,
    /// Milliseconds since 1970.
    #[serde(default)]
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub closed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PollOption {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub vote_count: u32,
    #[serde(default)]
    pub voted_by_me: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewPoll {
    pub question: String,
    pub options: Vec<String>,
    pub multi_select: bool,
    pub allow_vote_change: bool,
    /// 0: the poll stays open.
    pub minutes: u32,
}

/// A message of the caller that waits for its time.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledMessage {
    #[serde(rename = "_id")]
    pub id: String,
    pub channel_id: String,
    pub content: String,
    /// Milliseconds since 1970.
    pub send_at: i64,
    /// The server gave up on it: it was not sent and will not be.
    #[serde(default)]
    pub failed_at: Option<i64>,
}

impl Api {
    pub async fn polls(&self, token: &str, channel_id: &str) -> Result<Vec<Poll>> {
        let path = format!("/channels/{}/polls", url_encode(channel_id));
        self.get(&path, token).await
    }

    pub async fn poll_create(&self, token: &str, channel_id: &str, poll: &NewPoll) -> Result<Poll> {
        let path = format!("/channels/{}/polls", url_encode(channel_id));
        let body = json!({"question": poll.question, "options": poll.options,
            "multiSelect": poll.multi_select, "allowVoteChange": poll.allow_vote_change,
            "duration": poll.minutes});
        self.mutate(Method::POST, &path, token, body).await
    }

    /// The options become the vote; where several may be chosen, each one named is turned over.
    pub async fn poll_vote(&self, token: &str, poll_id: &str, options: &[String]) -> Result<()> {
        let path = format!("/polls/{}/vote", url_encode(poll_id));
        self.done(Method::POST, &path, token, json!({ "optionIds": options }))
            .await
    }

    pub async fn poll_unvote(&self, token: &str, poll_id: &str) -> Result<()> {
        let path = format!("/polls/{}/vote", url_encode(poll_id));
        self.done(Method::DELETE, &path, token, json!({})).await
    }

    pub async fn poll_close(&self, token: &str, poll_id: &str) -> Result<()> {
        let path = format!("/polls/{}/close", url_encode(poll_id));
        self.done(Method::POST, &path, token, json!({})).await
    }

    pub async fn poll_delete(&self, token: &str, poll_id: &str) -> Result<()> {
        let path = format!("/polls/{}", url_encode(poll_id));
        self.done(Method::DELETE, &path, token, json!({})).await
    }

    /// The caller's waiting messages of all channels, the next one first.
    pub async fn scheduled(&self, token: &str) -> Result<Vec<ScheduledMessage>> {
        self.get("/scheduled", token).await
    }

    /// `at`: a point in time as RFC 3339 writes it.
    pub async fn schedule(
        &self,
        token: &str,
        server_id: &str,
        channel_id: &str,
        text: &str,
        at: &str,
    ) -> Result<()> {
        let body = json!({"serverId": server_id, "channelId": channel_id, "content": text,
            "sendAt": at});
        let _: Value = self.mutate(Method::POST, "/scheduled", token, body).await?;
        Ok(())
    }

    pub async fn schedule_cancel(&self, token: &str, id: &str) -> Result<()> {
        let path = format!("/scheduled/{}", url_encode(id));
        self.done(Method::DELETE, &path, token, json!({})).await
    }
}
