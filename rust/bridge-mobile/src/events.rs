//! A server's events on the phone (A7): what is coming, when and where, how many come, and this account's own answer,
//! which it can give, change or take back. Making and changing events stays in the desktop and on the web.

use bridge_net::{Coming, EventScope, ServerEvent};

use crate::Trouble;
use crate::bridge::Bridge;

/// This account's answer to an event.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Answer {
    Going,
    Interested,
    NotGoing,
}

impl Answer {
    fn of(coming: Coming) -> Self {
        match coming {
            Coming::Going => Answer::Going,
            Coming::Interested => Answer::Interested,
            Coming::NotGoing => Answer::NotGoing,
        }
    }

    fn coming(self) -> Coming {
        match self {
            Answer::Going => Coming::Going,
            Answer::Interested => Coming::Interested,
            Answer::NotGoing => Coming::NotGoing,
        }
    }
}

/// One event as a phone lists it.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct EventRow {
    pub id: String,
    pub server_id: String,
    pub title: String,
    pub about: Option<String>,
    pub place: Option<String>,
    /// Only those who see this channel see the event; a voice channel's event is held in it.
    pub channel_id: Option<String>,
    /// When it begins, in milliseconds: of a repeated one, the next time it takes place.
    pub starts: f64,
    /// When it ends, as long after its beginning as the first time ended after the first beginning.
    pub ends: Option<f64>,
    pub repeats: bool,
    /// Who comes or may come.
    pub coming: u32,
    pub mine: Option<Answer>,
}

/// Milliseconds since 1970 of an RFC 3339 time as the server writes it (`2027-01-31T18:00:00.000Z`, or with an
/// offset); `None` for anything else.
pub(crate) fn millis(text: &str) -> Option<f64> {
    let text = text.trim();
    let (date, time) = text.split_once(['T', 't', ' '])?;
    let mut date = date.splitn(3, '-');
    let year: i64 = date.next()?.parse().ok()?;
    let month: u32 = date.next()?.parse().ok()?;
    let day: u32 = date.next()?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || time.len() < 8 {
        return None;
    }
    let (clock, zone) = match time.find(['Z', 'z', '+', '-']) {
        Some(at) => time.split_at(at),
        None => return None,
    };
    let offset_min: i64 = match zone {
        "Z" | "z" => 0,
        _ => {
            let sign = if zone.starts_with('-') { -1 } else { 1 };
            let (h, m) = zone[1..].split_once(':')?;
            sign * (h.parse::<i64>().ok()? * 60 + m.parse::<i64>().ok()?)
        }
    };
    let (hms, fraction) = clock.split_once('.').unwrap_or((clock, ""));
    let mut hms = hms.splitn(3, ':');
    let hour: i64 = hms.next()?.parse().ok()?;
    let minute: i64 = hms.next()?.parse().ok()?;
    let second: i64 = hms.next()?.parse().ok()?;
    if hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let ms: i64 = if fraction.is_empty() {
        0
    } else {
        let digits: String = fraction.chars().take(3).collect();
        let n: i64 = digits.parse().ok()?;
        n * 10_i64.pow(3 - digits.len() as u32)
    };
    // Days from 1970-01-01 to the date, in the proleptic Gregorian calendar.
    let (y, m) = if month <= 2 {
        (year - 1, i64::from(month) + 9)
    } else {
        (year, i64::from(month) - 3)
    };
    let era = y.div_euclid(400);
    let of_era = y - era * 400;
    let of_year = (153 * m + 2) / 5 + i64::from(day) - 1;
    let of_cycle = of_era * 365 + of_era / 4 - of_era / 100 + of_year;
    let days = era * 146_097 + of_cycle - 719_468;
    let seconds = days * 86_400 + hour * 3_600 + minute * 60 + second - offset_min * 60;
    Some((seconds * 1_000 + ms) as f64)
}

impl EventRow {
    fn of(e: &ServerEvent) -> Option<Self> {
        let first = millis(&e.starts_at)?;
        let starts = e
            .next_occurrence_at
            .as_deref()
            .and_then(millis)
            .unwrap_or(first);
        let length = e
            .ends_at
            .as_deref()
            .and_then(millis)
            .map(|end| (end - first).max(0.0));
        let clean = |text: &Option<String>| text.clone().filter(|t| !t.trim().is_empty());
        Some(EventRow {
            id: e.id.clone(),
            server_id: e.server_id.clone(),
            title: e.title.clone(),
            about: clean(&e.description),
            place: clean(&e.location),
            channel_id: e.channel_id.clone(),
            starts,
            ends: length.map(|l| starts + l),
            repeats: e.recurrence_freq.is_some(),
            coming: e.rsvp_count,
            mine: e.my_rsvp.map(Answer::of),
        })
    }
}

/// What is to come, the soonest first; one the phone cannot read the time of is left out, not guessed.
fn rows(events: &[ServerEvent]) -> Vec<EventRow> {
    let mut rows: Vec<EventRow> = events.iter().filter_map(EventRow::of).collect();
    rows.sort_by(|a, b| a.starts.total_cmp(&b.starts));
    rows
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// The events of a server that are still to come, as the server shows them to this account.
    pub async fn events(&self, server_id: String) -> Result<Vec<EventRow>, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let events = inner.heard(
            inner
                .api
                .events(&session, &server_id, EventScope::Upcoming)
                .await,
        )?;
        Ok(rows(&events))
    }

    /// Gives, changes or (with `None`) takes back this account's answer, and lists the events again.
    pub async fn answer_event(
        &self,
        server_id: String,
        event_id: String,
        answer: Option<Answer>,
    ) -> Result<Vec<EventRow>, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(
            inner
                .api
                .event_answer(&session, &server_id, &event_id, answer.map(Answer::coming))
                .await,
        )?;
        self.events(server_id).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn times_as_the_server_writes_them_are_read_to_the_millisecond() {
        assert_eq!(millis("1970-01-01T00:00:00Z"), Some(0.0));
        assert_eq!(
            millis("2027-01-31T18:00:00.000Z"),
            Some(1_801_418_400_000.0)
        );
        assert_eq!(millis("2027-01-31T18:00:00.5Z"), Some(1_801_418_400_500.0));
        assert_eq!(
            millis("2027-01-31T21:00:00+03:00"),
            Some(1_801_418_400_000.0)
        );
        assert_eq!(
            millis("2027-01-31T13:30:00-04:30"),
            Some(1_801_418_400_000.0)
        );
        assert_eq!(millis("2024-02-29T12:00:00Z"), Some(1_709_208_000_000.0));
        assert_eq!(millis("1969-12-31T23:59:59Z"), Some(-1_000.0));
        for wrong in [
            "",
            "tomorrow",
            "2027-13-01T00:00:00Z",
            "2027-01-31",
            "2027-01-31T18:00:00",
        ] {
            assert_eq!(millis(wrong), None, "{wrong}");
        }
    }

    fn event(value: serde_json::Value) -> ServerEvent {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn events_are_listed_soonest_first_with_the_next_time_of_a_repeated_one() {
        let once = event(
            json!({"id": "a", "server_id": "s", "title": "Turnuva", "starts_at": "2027-02-10T18:00:00Z",
            "ends_at": "2027-02-10T20:00:00Z", "location": " ", "rsvp_count": 3, "my_rsvp": "going"}),
        );
        let weekly = event(
            json!({"id": "b", "server_id": "s", "title": "Ders", "starts_at": "2027-01-03T09:00:00Z",
            "ends_at": "2027-01-03T10:00:00Z", "next_occurrence_at": "2027-01-31T09:00:00Z",
            "recurrence_freq": "weekly", "description": "Getir", "channel_id": "v1"}),
        );
        let unreadable =
            event(json!({"id": "c", "server_id": "s", "title": "?", "starts_at": "soon"}));
        let listed = rows(&[once, weekly, unreadable]);
        assert_eq!(
            listed.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            ["b", "a"]
        );
        let weekly = &listed[0];
        assert_eq!(weekly.starts, millis("2027-01-31T09:00:00Z").unwrap());
        assert_eq!(
            weekly.ends,
            Some(millis("2027-01-31T10:00:00Z").unwrap()),
            "as long as the first time"
        );
        assert!(weekly.repeats && weekly.mine.is_none());
        assert_eq!(weekly.about.as_deref(), Some("Getir"));
        assert_eq!(weekly.channel_id.as_deref(), Some("v1"));
        let once = &listed[1];
        assert_eq!((once.coming, once.mine), (3, Some(Answer::Going)));
        assert_eq!(once.place, None, "an empty place is no place");
    }
}
