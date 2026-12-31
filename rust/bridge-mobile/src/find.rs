//! Finding messages again: the pinned ones of a channel, and the words searched for in a server, as the
//! desktop's pinned list and search show them. What the server does not let this person see, it does not give.

use std::time::Duration;

use bridge_net::SearchQuery;

use crate::Trouble;
use crate::bridge::Bridge;
use crate::views::MessageRow;

/// A message found by a search, with the channel it is in, so that the screen can open it there.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct Found {
    pub channel_id: String,
    pub channel: String,
    pub row: MessageRow,
}

/// What is shorter than this finds too much to be of use, as on the desktop.
const SHORTEST: usize = 2;
const AT_MOST: u32 = 25;

const T: Duration = Duration::from_secs(10);

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// The pinned messages of a channel, newest first.
    pub async fn pinned(&self, channel_id: String) -> Result<Vec<MessageRow>, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let pinned = inner.heard(inner.api.pinned_messages(&session, &channel_id).await)?;
        let me = inner.me();
        Ok(pinned.iter().map(|m| MessageRow::of(m, &me)).collect())
    }

    /// Pins a message of a channel, or takes the pin away; the server decides whether this person may.
    pub async fn pin(
        &self,
        server_id: String,
        channel_id: String,
        message_id: String,
        pinned: bool,
    ) -> Result<(), Trouble> {
        let inner = self.inner();
        let rt = inner.live()?;
        inner.heard(
            rt.pin_message(&server_id, &channel_id, &message_id, pinned, T)
                .await,
        )
    }

    /// Messages of a server with these words, best first; nothing for fewer than two letters.
    pub async fn search(&self, server_id: String, words: String) -> Result<Vec<Found>, Trouble> {
        let words = words.trim();
        if words.chars().count() < SHORTEST {
            return Ok(vec![]);
        }
        let inner = self.inner();
        let session = inner.session()?;
        let scope = SearchQuery {
            server_id: Some(&server_id),
            channel_id: None,
            limit: Some(AT_MOST),
            offset: None,
        };
        let found = inner.heard(inner.api.search(&session, words, &scope).await)?;
        let me = inner.me();
        Ok(found
            .messages
            .iter()
            .map(|hit| Found {
                channel_id: hit.message.channel_id.clone(),
                channel: hit.channel_name.clone().unwrap_or_default(),
                row: MessageRow::of(&hit.message, &me),
            })
            .collect())
    }
}
