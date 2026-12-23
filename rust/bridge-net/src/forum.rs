//! Forum channels: posts, each a thread of its own. Server source: `server/routes/threads.ts`.

use reqwest::Method;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::messaging::RawBody;
use crate::rest::url_encode;
use crate::{Api, ApiError, Result, Thread};

/// What the server keeps of a post; more is cut off there.
pub const POST_TITLE_MAX: usize = 100;
pub const POST_TEXT_MAX: usize = 500;
pub const POST_TAGS_MAX: usize = 5;
pub const POST_TAG_LEN: usize = 20;

/// Pinned posts always come first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ForumSort {
    #[default]
    Latest,
    New,
    Top,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ForumQuery {
    pub sort: ForumSort,
    pub tag: String,
    pub search: String,
}

#[derive(Debug, Clone)]
pub struct ForumPosts {
    pub posts: Vec<Thread>,
    /// The account may pin and lock posts here.
    pub can_manage: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewPost {
    pub title: String,
    pub text: String,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PostFlag {
    Pinned,
    Locked,
}

impl Api {
    pub async fn forum_posts(
        &self,
        token: &str,
        channel_id: &str,
        query: &ForumQuery,
    ) -> Result<ForumPosts> {
        let sort = match query.sort {
            ForumSort::Latest => "latest",
            ForumSort::New => "new",
            ForumSort::Top => "top",
        };
        let path = format!(
            "/api/v1/threads/channel/{}?sort={sort}&tag={}&search={}",
            url_encode(channel_id),
            url_encode(&query.tag),
            url_encode(&query.search),
        );
        let (status, headers, body) = self.raw(Method::GET, &path, token, RawBody::None).await?;
        if !status.is_success() {
            return Err(Self::http_error(status, &body));
        }
        let posts = serde_json::from_slice(&body)
            .map_err(|e| ApiError::Decode(format!("forum posts: {e}")))?;
        let manage = headers.get("x-bridge-forum-can-manage");
        Ok(ForumPosts {
            posts,
            can_manage: manage.is_some_and(|v| v == "1"),
        })
    }

    pub async fn forum_post(
        &self,
        token: &str,
        channel_id: &str,
        post: &NewPost,
    ) -> Result<Thread> {
        #[derive(Deserialize)]
        struct Created {
            thread: Thread,
        }
        let body = json!({"channelId": channel_id, "name": post.title,
            "firstMessage": post.text, "tags": post.tags});
        let created: Created = self.mutate(Method::POST, "/threads", token, body).await?;
        Ok(created.thread)
    }

    pub async fn forum_flag(
        &self,
        token: &str,
        thread_id: &str,
        flag: PostFlag,
        on: bool,
    ) -> Result<()> {
        let (route, body) = match flag {
            PostFlag::Pinned => ("pin", json!({ "pinned": on })),
            PostFlag::Locked => ("lock", json!({ "locked": on })),
        };
        let path = format!("/threads/{}/{route}", url_encode(thread_id));
        let _: Value = self.mutate(Method::PATCH, &path, token, body).await?;
        Ok(())
    }

    /// Its author may, and whoever manages messages here.
    pub async fn edit_post(
        &self,
        token: &str,
        thread_id: &str,
        title: &str,
        tags: &[String],
    ) -> Result<()> {
        let path = format!("/threads/{}", url_encode(thread_id));
        let body = json!({ "name": title, "tags": tags });
        let _: Value = self.mutate(Method::PATCH, &path, token, body).await?;
        Ok(())
    }

    /// With everything written in it. Only who manages messages may.
    pub async fn delete_post(&self, token: &str, thread_id: &str) -> Result<()> {
        let path = format!("/api/v1/threads/{}", url_encode(thread_id));
        self.finish(Method::DELETE, &path, token, RawBody::None)
            .await
    }

    pub async fn thread(&self, token: &str, thread_id: &str) -> Result<Thread> {
        self.get(&format!("/threads/{}", url_encode(thread_id)), token)
            .await
    }
}
