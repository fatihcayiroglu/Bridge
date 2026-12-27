//! Pages (notes and a wiki) and tasks of a channel. Server source: `server/routes/channelPages.ts`.
//!
//! A change names the version it was made from. If somebody else was faster, the server answers with what is there now.

use reqwest::Method;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::rest::url_encode;
use crate::{Api, ApiError, Result};

pub const PAGE_TITLE_MAX: usize = 120;
pub const PAGE_TEXT_MAX: usize = 50_000;
pub const TASK_TITLE_MAX: usize = 300;

/// What the caller may do in this channel.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
pub struct MayWrite {
    pub write: bool,
    /// Remove what somebody else wrote.
    pub moderate: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageHead {
    pub id: String,
    pub title: String,
    pub version: u32,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelPage {
    pub id: String,
    pub title: String,
    pub body: String,
    pub version: u32,
    pub updated_at: i64,
    pub created_by: Option<String>,
}

/// What a page was before it was changed.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageVersion {
    pub version: u32,
    pub title: String,
    pub saved_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelTask {
    pub id: String,
    pub title: String,
    pub done: bool,
    pub assignee_id: Option<String>,
    /// Milliseconds since 1970.
    pub due_at: Option<i64>,
    pub version: u32,
    pub created_by: Option<String>,
}

/// One thing about a task at a time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TaskPart {
    Done(bool),
    Assignee(Option<String>),
    Due(Option<i64>),
    Written { title: String, due_at: Option<i64> },
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ChannelNotes {
    pub pages: Vec<PageHead>,
    pub tasks: Vec<ChannelTask>,
    pub may: MayWrite,
}

fn answer(error: &ApiError) -> Option<Value> {
    match error {
        ApiError::Http { body, .. } => serde_json::from_str(body).ok(),
        _ => None,
    }
}

/// Why the server refused, as it names it.
pub fn page_refusal(error: &ApiError) -> Option<String> {
    Some(answer(error)?.get("code")?.as_str()?.to_string())
}

/// What is there now, when somebody else was faster.
pub fn page_now(error: &ApiError) -> Option<ChannelPage> {
    serde_json::from_value(answer(error)?.get_mut("current")?.take()).ok()
}

impl Api {
    fn in_channel(channel_id: &str, rest: &str) -> String {
        format!("/channels/{}/{rest}", url_encode(channel_id))
    }

    async fn notes_get<T: DeserializeOwned>(
        &self,
        token: &str,
        channel_id: &str,
        rest: &str,
    ) -> Result<T> {
        self.get(&Self::in_channel(channel_id, rest), token).await
    }

    pub async fn channel_notes(&self, token: &str, channel_id: &str) -> Result<ChannelNotes> {
        #[derive(Deserialize)]
        struct Pages {
            pages: Vec<PageHead>,
            may: MayWrite,
        }
        #[derive(Deserialize)]
        struct Tasks {
            tasks: Vec<ChannelTask>,
        }
        let pages: Pages = self.notes_get(token, channel_id, "pages").await?;
        let tasks: Tasks = self.notes_get(token, channel_id, "tasks").await?;
        Ok(ChannelNotes {
            pages: pages.pages,
            tasks: tasks.tasks,
            may: pages.may,
        })
    }

    pub async fn page(&self, token: &str, channel_id: &str, id: &str) -> Result<ChannelPage> {
        self.notes_get(token, channel_id, &format!("pages/{}", url_encode(id)))
            .await
    }

    /// The newest first.
    pub async fn page_versions(
        &self,
        token: &str,
        channel_id: &str,
        id: &str,
    ) -> Result<Vec<PageVersion>> {
        #[derive(Deserialize)]
        struct Versions {
            versions: Vec<PageVersion>,
        }
        let rest = format!("pages/{}/versions", url_encode(id));
        let all: Versions = self.notes_get(token, channel_id, &rest).await?;
        Ok(all.versions)
    }

    /// Title and text.
    pub async fn page_version(
        &self,
        token: &str,
        channel_id: &str,
        id: &str,
        version: u32,
    ) -> Result<(String, String)> {
        #[derive(Deserialize)]
        struct Words {
            title: String,
            body: String,
        }
        let rest = format!("pages/{}/versions/{version}", url_encode(id));
        let words: Words = self.notes_get(token, channel_id, &rest).await?;
        Ok((words.title, words.body))
    }

    /// `from`: the page and the version of it that was changed; without it a new page.
    pub async fn page_save(
        &self,
        token: &str,
        channel_id: &str,
        from: Option<(&str, u32)>,
        title: &str,
        body: &str,
    ) -> Result<ChannelPage> {
        let mut words = json!({"title": title, "body": body});
        let (method, rest) = match from {
            None => (Method::POST, "pages".to_string()),
            Some((id, version)) => {
                words["version"] = version.into();
                (Method::PUT, format!("pages/{}", url_encode(id)))
            }
        };
        self.mutate(method, &Self::in_channel(channel_id, &rest), token, words)
            .await
    }

    pub async fn page_delete(&self, token: &str, channel_id: &str, id: &str) -> Result<()> {
        let path = Self::in_channel(channel_id, &format!("pages/{}", url_encode(id)));
        self.done(Method::DELETE, &path, token, json!({})).await
    }

    pub async fn task_add(&self, token: &str, channel_id: &str, title: &str) -> Result<()> {
        let path = Self::in_channel(channel_id, "tasks");
        self.done(Method::POST, &path, token, json!({ "title": title }))
            .await
    }

    pub async fn task_change(
        &self,
        token: &str,
        channel_id: &str,
        id: &str,
        version: u32,
        part: &TaskPart,
    ) -> Result<()> {
        let mut body = json!({ "version": version });
        match part {
            TaskPart::Done(done) => body["done"] = json!(done),
            TaskPart::Assignee(who) => body["assigneeId"] = json!(who),
            TaskPart::Due(at) => body["dueAt"] = json!(at),
            TaskPart::Written { title, due_at } => {
                body["title"] = json!(title);
                body["dueAt"] = json!(due_at);
            }
        }
        let path = Self::in_channel(channel_id, &format!("tasks/{}", url_encode(id)));
        self.done(Method::PATCH, &path, token, body).await
    }

    pub async fn task_delete(&self, token: &str, channel_id: &str, id: &str) -> Result<()> {
        let path = Self::in_channel(channel_id, &format!("tasks/{}", url_encode(id)));
        self.done(Method::DELETE, &path, token, json!({})).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_there_now_is_read_from_the_refusal() {
        let refused = |body: &str| ApiError::Http {
            status: 409,
            body: body.into(),
        };
        let changed = refused(
            r#"{"error":"x","code":"CHANGED","current":{"id":"p","title":"t","body":"theirs","version":3,"updatedAt":5,"createdBy":null}}"#,
        );
        assert_eq!(page_refusal(&changed).as_deref(), Some("CHANGED"));
        let now = page_now(&changed).unwrap();
        assert_eq!((now.body.as_str(), now.version), ("theirs", 3));
        let taken = refused(r#"{"error":"x","code":"TITLE_TAKEN"}"#);
        assert_eq!(page_refusal(&taken).as_deref(), Some("TITLE_TAKEN"));
        assert!(page_now(&taken).is_none() && page_refusal(&refused("<html>")).is_none());
    }
}
