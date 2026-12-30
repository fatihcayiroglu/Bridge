//! Events of a server: what is planned, who comes, invitations. Server source:
//! `server/routes/serverEvents.ts`.

use reqwest::Method;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::messaging::RawBody;
use crate::rest::url_encode;
use crate::{Api, Result};

/// What the server keeps; more is refused there.
pub const EVENT_TITLE_MAX: usize = 100;
pub const EVENT_ABOUT_MAX: usize = 1000;
pub const EVENT_PLACE_MAX: usize = 200;
/// How often an event may take place.
pub const EVENT_TIMES: std::ops::RangeInclusive<u32> = 2..=52;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Repeat {
    Daily,
    Weekly,
    Monthly,
}

impl Repeat {
    fn name(self) -> &'static str {
        match self {
            Repeat::Daily => "daily",
            Repeat::Weekly => "weekly",
            Repeat::Monthly => "monthly",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Coming {
    Going,
    Interested,
    NotGoing,
}

impl Coming {
    fn name(self) -> &'static str {
        match self {
            Coming::Going => "going",
            Coming::Interested => "interested",
            Coming::NotGoing => "not_going",
        }
    }
}

/// Times are RFC 3339, as the server writes them.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ServerEvent {
    pub id: String,
    pub server_id: String,
    pub title: String,
    #[serde(default)]
    pub server_name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub location: Option<String>,
    #[serde(default)]
    pub channel_id: Option<String>,
    pub starts_at: String,
    #[serde(default)]
    pub ends_at: Option<String>,
    /// Of the dates that are still to come, the first one.
    #[serde(default)]
    pub next_occurrence_at: Option<String>,
    #[serde(default)]
    pub recurrence_freq: Option<Repeat>,
    #[serde(default)]
    pub recurrence_count: Option<u32>,
    /// Dates that do not take place, counted from 0.
    #[serde(default)]
    pub recurrence_skips: Option<Vec<u32>>,
    #[serde(default)]
    pub creator_username: Option<String>,
    /// People who come or may come.
    #[serde(default)]
    pub rsvp_count: u32,
    #[serde(default)]
    pub my_rsvp: Option<Coming>,
    /// `pending`, `accepted` or `declined`.
    #[serde(default)]
    pub my_invitation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct EventPerson {
    pub user_id: String,
    pub username: String,
    #[serde(default)]
    pub display_name: Option<String>,
    pub status: Coming,
}

/// Times are RFC 3339.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventDraft {
    pub title: String,
    pub description: String,
    pub location: String,
    pub starts_at: String,
    pub ends_at: Option<String>,
    pub repeat: Option<(Repeat, u32)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum EventScope {
    #[default]
    Upcoming,
    Past,
    /// Of every server this person is in.
    Everywhere,
}

/// The answers that carry an event or a list of them.
#[derive(Deserialize)]
struct Listed {
    events: Vec<ServerEvent>,
}

#[derive(Deserialize)]
struct Detail {
    rsvps: Vec<EventPerson>,
}

fn event_path(server_id: &str, event_id: &str) -> String {
    let (server, event) = (url_encode(server_id), url_encode(event_id));
    format!("/servers/{server}/events/{event}")
}

impl EventDraft {
    fn body(&self) -> Value {
        json!({"title": self.title, "description": self.description, "location": self.location,
        "startsAt": self.starts_at,
        "recurrence": self.repeat.map(|(repeat, count)| {
            json!({"freq": repeat.name(), "count": count})
        })})
    }
}

impl Api {
    pub async fn events(
        &self,
        token: &str,
        server_id: &str,
        scope: EventScope,
    ) -> Result<Vec<ServerEvent>> {
        let of = url_encode(server_id);
        let path = match scope {
            EventScope::Everywhere => "/servers/events/upcoming?limit=50".to_string(),
            EventScope::Upcoming => format!("/servers/{of}/events?filter=upcoming&limit=100"),
            EventScope::Past => format!("/servers/{of}/events?filter=past&limit=100"),
        };
        let listed: Listed = self.get(&path, token).await?;
        Ok(listed.events)
    }

    /// Who answered.
    pub async fn event_people(
        &self,
        token: &str,
        server_id: &str,
        event_id: &str,
    ) -> Result<Vec<EventPerson>> {
        let detail: Detail = self.get(&event_path(server_id, event_id), token).await?;
        Ok(detail.rsvps)
    }

    /// `channel_id`: only those who see this channel see the event.
    pub async fn event_create(
        &self,
        token: &str,
        server_id: &str,
        channel_id: Option<&str>,
        draft: &EventDraft,
    ) -> Result<()> {
        let mut body = draft.body();
        if let Some(channel) = channel_id {
            body["channelId"] = json!(channel);
        }
        if let Some(end) = &draft.ends_at {
            body["endsAt"] = json!(end);
        }
        let path = format!("/servers/{}/events", url_encode(server_id));
        self.done(Method::POST, &path, token, body).await
    }

    pub async fn event_edit(
        &self,
        token: &str,
        server_id: &str,
        event_id: &str,
        draft: &EventDraft,
    ) -> Result<()> {
        let mut body = draft.body();
        // Empty: it has no end any longer.
        body["endsAt"] = json!(draft.ends_at.as_deref().unwrap_or_default());
        let path = event_path(server_id, event_id);
        self.done(Method::PATCH, &path, token, body).await
    }

    pub async fn event_delete(&self, token: &str, server_id: &str, event_id: &str) -> Result<()> {
        let path = event_path(server_id, event_id);
        self.done(Method::DELETE, &path, token, json!({})).await
    }

    /// `None` takes the answer back.
    pub async fn event_answer(
        &self,
        token: &str,
        server_id: &str,
        event_id: &str,
        coming: Option<Coming>,
    ) -> Result<()> {
        let path = format!("{}/rsvp", event_path(server_id, event_id));
        match coming {
            Some(c) => {
                let body = json!({ "status": c.name() });
                self.done(Method::POST, &path, token, body).await
            }
            None => self.done(Method::DELETE, &path, token, json!({})).await,
        }
    }

    /// Whether the event takes place at one of its dates.
    pub async fn event_date(
        &self,
        token: &str,
        server_id: &str,
        event_id: &str,
        at: &str,
        cancelled: bool,
    ) -> Result<()> {
        let path = format!("{}/occurrences", event_path(server_id, event_id));
        let body = json!({"at": at, "cancelled": cancelled});
        self.done(Method::PUT, &path, token, body).await
    }

    /// False: this person was invited before.
    pub async fn event_invite(
        &self,
        token: &str,
        server_id: &str,
        event_id: &str,
        username: &str,
    ) -> Result<bool> {
        let path = format!("{}/invitations", event_path(server_id, event_id));
        let body = json!({ "username": username });
        let made: Value = self.mutate(Method::POST, &path, token, body).await?;
        Ok(made["created"].as_bool().unwrap_or(false))
    }

    pub async fn event_invitation_answer(
        &self,
        token: &str,
        server_id: &str,
        event_id: &str,
        accept: bool,
    ) -> Result<()> {
        let path = format!("{}/invitations/me", event_path(server_id, event_id));
        let body = json!({"status": if accept { "accepted" } else { "declined" }});
        self.done(Method::PATCH, &path, token, body).await
    }

    /// The event for a calendar program.
    pub async fn event_calendar(
        &self,
        token: &str,
        server_id: &str,
        event_id: &str,
    ) -> Result<Vec<u8>> {
        let path = format!("/api{}/ics", event_path(server_id, event_id));
        let (status, _, body) = self.raw(Method::GET, &path, token, RawBody::None).await?;
        if !status.is_success() {
            return Err(Self::http_error(status, &body));
        }
        Ok(body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_event_is_read_as_the_database_writes_it() {
        let row = json!({"id": "e1", "server_id": "s1", "creator_id": "u1", "title": "Satranç",
            "description": null, "location": null, "channel_id": "c1",
            "starts_at": "2026-12-30T18:00:00.000Z", "ends_at": null, "status": "scheduled",
            "recurrence_freq": "monthly", "recurrence_count": 4, "recurrence_skips": [1],
            "next_occurrence_at": "2027-01-30T18:00:00.000Z", "rsvp_count": 3,
            "my_rsvp": "not_going", "my_invitation": "pending"});
        let event: ServerEvent = serde_json::from_value(row).unwrap();
        assert_eq!(event.recurrence_freq, Some(Repeat::Monthly));
        assert_eq!(event.my_rsvp, Some(Coming::NotGoing));
        assert_eq!(event.recurrence_skips, Some(vec![1]));
        // What a live message or an answer to a change carries is less.
        let row = json!({"id": "e1", "server_id": "s1", "title": "x",
            "starts_at": "2026-12-30T18:00:00.000Z"});
        assert!(serde_json::from_value::<ServerEvent>(row).is_ok());
    }

    #[test]
    fn an_event_that_does_not_repeat_says_so() {
        let mut draft = EventDraft {
            title: "x".into(),
            description: String::new(),
            location: String::new(),
            starts_at: "2026-12-30T18:00:00Z".into(),
            ends_at: None,
            repeat: None,
        };
        assert_eq!(draft.body()["recurrence"], Value::Null);
        draft.repeat = Some((Repeat::Weekly, 6));
        let expected = json!({"freq": "weekly", "count": 6});
        assert_eq!(draft.body()["recurrence"], expected);
    }
}
