//! Appeals against bans, timeouts and kicks (`server/routes/appeals.ts`).

use reqwest::Method;
use serde::Deserialize;
use serde_json::json;

use crate::rest::url_encode;
use crate::{Api, ApiError, Result};

pub const APPEAL_TEXT_MAX: usize = 2000;
pub const APPEAL_ANSWER_MAX: usize = 1000;

/// Something decided about this account, and what became of an appeal against it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub id: String,
    pub server_id: String,
    pub server_name: String,
    /// `ban`, `timeout` or `kick`.
    pub action: String,
    /// What the moderator wrote.
    #[serde(default)]
    pub reason: String,
    pub at: i64,
    /// Until then it can be appealed.
    pub until: i64,
    pub appeal: Option<OwnAppeal>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnAppeal {
    pub id: String,
    /// `submitted`, `upheld`, `overturned` or `withdrawn`.
    pub state: String,
    #[serde(default)]
    pub statement: String,
    pub reason_code: Option<String>,
    pub answer: Option<String>,
}

/// The appeal of somebody else, to be decided.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAppeal {
    pub id: String,
    pub server_id: String,
    pub server_name: String,
    pub action: String,
    #[serde(default)]
    pub reason: String,
    pub statement: String,
    pub appellant_name: Option<String>,
    pub decided_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAppeals {
    pub appeals: Vec<OpenAppeal>,
    /// About decisions of the one who asks, so somebody else has to look at them.
    #[serde(default)]
    pub for_others: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Correct,
    Mistaken,
    TooHarsh,
    NewInformation,
}

impl Verdict {
    pub fn code(self) -> &'static str {
        match self {
            Verdict::Correct => "decision_correct",
            Verdict::Mistaken => "mistaken",
            Verdict::TooHarsh => "disproportionate",
            Verdict::NewInformation => "new_information",
        }
    }
}

impl Api {
    /// Nothing from a server that has no appeals yet.
    pub async fn decisions_about_me(&self, token: &str) -> Result<Vec<Decision>> {
        #[derive(Deserialize)]
        struct Answer {
            decisions: Vec<Decision>,
        }
        match self.get::<Answer>("/appeals", token).await {
            Ok(answer) => Ok(answer.decisions),
            Err(ApiError::Http { status: 404, .. }) => Ok(vec![]),
            Err(error) => Err(error),
        }
    }

    pub async fn appeal(&self, token: &str, decision_id: &str, statement: &str) -> Result<()> {
        let body = json!({ "decisionId": decision_id, "statement": statement });
        self.done(Method::POST, "/appeals", token, body).await
    }

    pub async fn appeal_withdraw(&self, token: &str, id: &str) -> Result<()> {
        let path = format!("/appeals/{}/withdraw", url_encode(id));
        self.done(Method::POST, &path, token, json!({})).await
    }

    /// `None` for somebody who may not decide any here.
    pub async fn open_appeals(&self, token: &str, server_id: &str) -> Result<Option<OpenAppeals>> {
        let path = format!("/servers/{}/appeals", url_encode(server_id));
        match self.get(&path, token).await {
            Ok(open) => Ok(Some(open)),
            Err(ApiError::Http {
                status: 403 | 404, ..
            }) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// What owners decided, for those who run the installation. `None` for anybody else.
    pub async fn appeals_against_owners(&self, token: &str) -> Result<Option<OpenAppeals>> {
        match self.get("/appeals/against-owners", token).await {
            Ok(open) => Ok(Some(open)),
            Err(ApiError::Http {
                status: 403 | 404, ..
            }) => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub async fn appeal_decide(
        &self,
        token: &str,
        server_id: &str,
        id: &str,
        verdict: Verdict,
        answer: &str,
    ) -> Result<()> {
        let path = format!(
            "/servers/{}/appeals/{}/decision",
            url_encode(server_id),
            url_encode(id)
        );
        let outcome = match verdict {
            Verdict::Correct => "upheld",
            _ => "overturned",
        };
        let body = json!({ "outcome": outcome, "reasonCode": verdict.code(), "answer": answer });
        self.done(Method::POST, &path, token, body).await
    }
}
