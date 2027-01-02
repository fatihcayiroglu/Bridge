//! Answers to a message, and the posts of a forum channel, on the phone (A7). Both are threads on the server: the
//! answers to a message are opened from it (made on first use), a forum post is one from the start. A locked thread is
//! read and not written in. The forum exposes its server-issued moderation permission.

use bridge_net::{
    ApiError, ForumQuery, NewPost, POST_TEXT_MAX, POST_TITLE_MAX, PostFlag, Thread, random_id,
};

use crate::Trouble;
use crate::bridge::{Bridge, Inner};
use crate::views::MessageRow;

/// The newest this many answers are read at once.
const READ_AT_ONCE: u32 = 100;
/// What the server takes as an answer.
const ANSWER_MAX: usize = 2000;

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct ThreadView {
    pub thread_id: String,
    /// The post's title; for the answers to a message, what the server named them.
    pub title: String,
    /// Read, and not written in.
    pub locked: bool,
    /// Oldest first.
    pub rows: Vec<MessageRow>,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct PostRow {
    pub thread_id: String,
    pub title: String,
    /// How it begins.
    pub start: String,
    pub tags: Vec<String>,
    pub answers: u32,
    pub pinned: bool,
    pub locked: bool,
    /// The server says this account may manage posts in this channel.
    pub can_manage: bool,
    /// Milliseconds since 1970.
    pub last: f64,
}

fn post_row(t: Thread, can_manage: bool) -> PostRow {
    PostRow {
        answers: u32::try_from(t.message_count).unwrap_or(u32::MAX),
        thread_id: t.id,
        title: t.name,
        start: t.first_message,
        tags: t.tags,
        pinned: t.pinned,
        locked: t.locked,
        can_manage,
        last: t.last_message_at,
    }
}

/// Words as the server takes them: trimmed, not empty, not longer than `most`.
fn written(words: &str, most: usize, empty: &str) -> Result<String, Trouble> {
    let words = words.trim();
    if words.is_empty() {
        return Err(Trouble::Refused { code: empty.into() });
    }
    if words.chars().count() > most {
        return Err(Trouble::TooLong);
    }
    Ok(words.to_string())
}

/// A locked thread answers 423; it is named as such.
fn locked_is_named<T>(answer: bridge_net::Result<T>) -> bridge_net::Result<T> {
    answer.map_err(|e| match e {
        ApiError::Http { status: 423, .. } => ApiError::Refused {
            event: "THREAD_LOCKED".into(),
            payload: serde_json::json!({ "code": "THREAD_LOCKED" }),
        },
        other => other,
    })
}

async fn shown(inner: &Inner, thread: Thread) -> Result<ThreadView, Trouble> {
    let session = inner.session()?;
    let messages = inner.heard(
        inner
            .api
            .thread_messages(&session, &thread.id, READ_AT_ONCE, None)
            .await,
    )?;
    let me = inner.me();
    Ok(ThreadView {
        thread_id: thread.id,
        title: thread.name,
        locked: thread.locked,
        rows: messages.iter().map(|m| MessageRow::of(m, &me)).collect(),
    })
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// The answers to a message of a channel; asked for the first time, they are begun.
    pub async fn answers_to(&self, message_id: String) -> Result<ThreadView, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let thread = inner.heard(inner.api.thread_open(&session, &message_id).await)?;
        shown(inner, thread).await
    }

    pub async fn thread_of(&self, thread_id: String) -> Result<ThreadView, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let thread = inner.heard(inner.api.thread(&session, &thread_id).await)?;
        shown(inner, thread).await
    }

    /// Answers in a thread; a second try with the same words is the same answer.
    pub async fn answer_in(
        &self,
        thread_id: String,
        words: String,
        nonce: Option<String>,
    ) -> Result<ThreadView, Trouble> {
        let words = written(&words, ANSWER_MAX, "ANSWER_NEEDED")?;
        let inner = self.inner();
        let session = inner.session()?;
        let nonce = nonce.unwrap_or_else(|| random_id("phone"));
        inner.heard(locked_is_named(
            inner
                .api
                .thread_reply(&session, &thread_id, &words, &nonce)
                .await,
        ))?;
        self.thread_of(thread_id).await
    }

    /// The posts of a forum channel, pinned ones first, then the latest.
    pub async fn forum(&self, channel_id: String) -> Result<Vec<PostRow>, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let posts = inner.heard(
            inner
                .api
                .forum_posts(&session, &channel_id, &ForumQuery::default())
                .await,
        )?;
        let can_manage = posts.can_manage;
        Ok(posts
            .posts
            .into_iter()
            .map(|t| post_row(t, can_manage))
            .collect())
    }

    /// Sets the intended state explicitly, so retrying a request cannot toggle it back.
    /// The server checks the caller's current permission for this thread.
    pub async fn set_post_pinned(&self, thread_id: String, pinned: bool) -> Result<(), Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(
            inner
                .api
                .forum_flag(&session, &thread_id, PostFlag::Pinned, pinned)
                .await,
        )?;
        Ok(())
    }

    pub async fn set_post_locked(&self, thread_id: String, locked: bool) -> Result<(), Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(
            inner
                .api
                .forum_flag(&session, &thread_id, PostFlag::Locked, locked)
                .await,
        )?;
        Ok(())
    }

    /// Begins a post; its text, where there is one, is its first message.
    pub async fn new_post(
        &self,
        channel_id: String,
        title: String,
        text: String,
    ) -> Result<ThreadView, Trouble> {
        let title = written(&title, POST_TITLE_MAX, "POST_TITLE_NEEDED")?;
        // The first message may be left out, as on the web and the desktop.
        let text = text.trim().to_string();
        if text.chars().count() > POST_TEXT_MAX {
            return Err(Trouble::TooLong);
        }
        let inner = self.inner();
        let session = inner.session()?;
        let post = NewPost {
            title,
            text,
            tags: Vec::new(),
        };
        let thread = inner.heard(inner.api.forum_post(&session, &channel_id, &post).await)?;
        shown(inner, thread).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn words_are_trimmed_and_neither_empty_nor_too_long() {
        assert_eq!(written("  merhaba ", 10, "X"), Ok("merhaba".to_string()));
        assert_eq!(
            written(" \n ", 10, "ANSWER_NEEDED"),
            Err(Trouble::Refused {
                code: "ANSWER_NEEDED".into()
            })
        );
        assert_eq!(written(&"ş".repeat(11), 10, "X"), Err(Trouble::TooLong));
    }

    #[test]
    fn a_locked_thread_is_named() {
        let refused: bridge_net::Result<()> = Err(ApiError::Http {
            status: 423,
            body: "{}".into(),
        });
        assert_eq!(
            Trouble::from(locked_is_named(refused).unwrap_err()),
            Trouble::Refused {
                code: "THREAD_LOCKED".into()
            }
        );
    }
}
