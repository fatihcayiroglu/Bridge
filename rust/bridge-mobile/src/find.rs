//! Finding messages again: the pinned ones of a channel, and the words searched for in a server, as the
//! desktop's pinned list and search show them. What the server does not let this person see, it does not give.

use std::time::Duration;

use bridge_net::{SavedDestination, SavedKind, SearchQuery};

use crate::Trouble;
use crate::bridge::Bridge;
use crate::views::{MessageRow, Place};

/// A message found by a search, with the channel it is in, so that the screen can open it there.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct Found {
    pub channel_id: String,
    pub channel: String,
    pub row: MessageRow,
}

/// A message this person saved for later, as the server keeps it: a few of its words and who wrote it.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct SavedRow {
    pub id: String,
    pub preview: String,
    pub from: String,
    /// Deleted since, or no longer this person's to read; shown, so that it can be taken away.
    pub unavailable: bool,
    /// Where it was written: `channel`, `dm` or `group`.
    pub kind: String,
    /// When it is to be brought back to mind, in milliseconds.
    pub remind_at: Option<f64>,
    /// When it was brought back to mind.
    pub reminded_at: Option<f64>,
}

/// The longest a reminder is set ahead, as the server takes it: thirty days.
pub const REMIND_AT_MOST_MINUTES: u32 = 30 * 24 * 60;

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

    /// Saves a message for later; false where it was saved already.
    pub async fn save(&self, place: Place, message_id: String) -> Result<bool, Trouble> {
        let (kind, id) = match &place {
            Place::Channel { channel_id, .. } => (SavedKind::Channel, channel_id),
            Place::Direct { dm_id, .. } => (SavedKind::Dm, dm_id),
            Place::Group { group_id } => (SavedKind::Group, group_id),
        };
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(
            inner
                .api
                .save_message(&session, kind, id, &message_id)
                .await,
        )
    }

    /// The saved messages, newest first.
    pub async fn saved(&self) -> Result<Vec<SavedRow>, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let items = inner.heard(inner.api.saved_messages(&session).await)?;
        Ok(items
            .into_iter()
            .map(|item| SavedRow {
                kind: match item.destination {
                    Some(SavedDestination::Dm { .. }) => "dm",
                    Some(SavedDestination::Gdm { .. }) => "group",
                    _ => "channel",
                }
                .into(),
                id: item.id,
                preview: item.preview,
                from: item.sender.map(|s| s.display_name).unwrap_or_default(),
                unavailable: item.unavailable,
                remind_at: item.remind_at.map(|ms| ms as f64),
                reminded_at: item.reminded_at.map(|ms| ms as f64),
            })
            .collect())
    }

    /// Brings a saved message back to mind this many minutes from now (at most thirty days), or with `None` not at
    /// all; the saved messages as they are then.
    pub async fn remind_saved(
        &self,
        id: String,
        in_minutes: Option<u32>,
    ) -> Result<Vec<SavedRow>, Trouble> {
        if in_minutes.is_some_and(|m| m == 0 || m > REMIND_AT_MOST_MINUTES) {
            return Err(Trouble::TooLong);
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as i64);
        let at = in_minutes.map(|m| now + i64::from(m) * 60_000);
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(inner.api.saved_remind(&session, &id, at).await)?;
        self.saved().await
    }

    /// Takes a saved message away from the list; the message itself stays where it was written.
    pub async fn unsave(&self, id: String) -> Result<(), Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(inner.api.saved_remove(&session, &id).await)
    }
}
