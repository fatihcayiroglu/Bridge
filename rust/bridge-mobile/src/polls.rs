//! The polls of a channel on the phone (A7): each question with its answers, how many chose each, this account's own
//! choice, and voting, changing the vote where the poll allows it, or taking it back. The server counts votes and checks permission to publish.

use bridge_net::{NewPoll, POLL_OPTION_MAX, POLL_OPTIONS, POLL_QUESTION_MAX, Poll};

use crate::Trouble;
use crate::bridge::Bridge;

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct PollChoice {
    pub id: String,
    pub words: String,
    pub votes: u32,
    pub mine: bool,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct PollRow {
    pub id: String,
    pub question: String,
    pub choices: Vec<PollChoice>,
    /// More than one answer may be chosen.
    pub several: bool,
    /// A vote given can be changed or taken back.
    pub changeable: bool,
    /// When it closes by itself, in milliseconds.
    pub closes: Option<f64>,
    pub closed: bool,
    pub votes: u32,
    /// This account may vote now: open, and not yet voted where a vote cannot change.
    pub may_vote: bool,
}

impl PollRow {
    fn of(poll: &Poll, now: f64) -> Self {
        let voted = poll.options.iter().any(|o| o.voted_by_me);
        let closes = poll.expires_at.map(|ms| ms as f64);
        let closed = poll.closed || closes.is_some_and(|at| at <= now);
        PollRow {
            id: poll.id.clone(),
            question: poll.question.clone(),
            choices: poll
                .options
                .iter()
                .map(|o| PollChoice {
                    id: o.id.clone(),
                    words: o.text.clone(),
                    votes: o.vote_count,
                    mine: o.voted_by_me,
                })
                .collect(),
            several: poll.multi_select,
            changeable: poll.allow_vote_change,
            closes,
            closed,
            votes: poll.options.iter().map(|o| o.vote_count).sum(),
            may_vote: !closed && (!voted || poll.allow_vote_change || poll.multi_select),
        }
    }
}

fn now() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |d| d.as_millis() as f64)
}

// Match the server's JavaScript string lengths so that it never silently truncates a choice.
fn poll_text(question: &str, answers: &str) -> Result<(String, Vec<String>), Trouble> {
    let question = question.trim();
    let choices: Vec<_> = answers
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect();
    if question.is_empty() || !POLL_OPTIONS.contains(&choices.len()) {
        return Err(Trouble::Refused {
            code: "INVALID_POLL".into(),
        });
    }
    if question.encode_utf16().count() > POLL_QUESTION_MAX
        || choices
            .iter()
            .any(|s| s.encode_utf16().count() > POLL_OPTION_MAX)
    {
        return Err(Trouble::TooLong);
    }
    Ok((question.to_owned(), choices))
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// Return the POST response directly. A failed follow-up read must not prompt another POST.
    pub async fn create_poll(
        &self,
        channel_id: String,
        question: String,
        answers: String,
        several: bool,
        changeable: bool,
        minutes: u32,
    ) -> Result<PollRow, Trouble> {
        let (question, options) = poll_text(&question, &answers)?;
        let poll = NewPoll {
            question,
            options,
            multi_select: several,
            allow_vote_change: changeable,
            minutes,
        };
        let inner = self.inner();
        let session = inner.session()?;
        let made = inner.heard(inner.api.poll_create(&session, &channel_id, &poll).await)?;
        Ok(PollRow::of(&made, now()))
    }

    /// The polls of a channel, as the server shows them to this account.
    pub async fn polls(&self, channel_id: String) -> Result<Vec<PollRow>, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let polls = inner.heard(inner.api.polls(&session, &channel_id).await)?;
        let now = now();
        Ok(polls.iter().map(|p| PollRow::of(p, now)).collect())
    }

    /// Chooses an answer: the only one where one may be chosen, or turns it over where several may. The polls as
    /// they are then.
    pub async fn vote(
        &self,
        channel_id: String,
        poll_id: String,
        choice_id: String,
    ) -> Result<Vec<PollRow>, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(inner.api.poll_vote(&session, &poll_id, &[choice_id]).await)?;
        self.polls(channel_id).await
    }

    /// Takes this account's vote back, where the poll allows it.
    pub async fn unvote(
        &self,
        channel_id: String,
        poll_id: String,
    ) -> Result<Vec<PollRow>, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(inner.api.poll_unvote(&session, &poll_id).await)?;
        self.polls(channel_id).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn poll_drafts_follow_server_limits_and_preserve_order() {
        let (question, choices) = poll_text(" Ne zaman? ", " Cuma\r\n \n Cumartesi ").unwrap();
        assert_eq!(question, "Ne zaman?");
        assert_eq!(choices, ["Cuma", "Cumartesi"]);
        assert!(poll_text(" ", "A\nB").is_err());
        assert!(poll_text("?", "A\n ").is_err());
        assert!(poll_text("?", &"A\n".repeat(11)).is_err());
        assert!(poll_text(&"x".repeat(300), &"A\n".repeat(10)).is_ok());
        assert_eq!(poll_text(&"x".repeat(301), "A\nB"), Err(Trouble::TooLong));
        assert!(poll_text("?", &format!("A\n{}", "🙂".repeat(50))).is_ok());
        assert_eq!(
            poll_text("?", &format!("A\n{}", "🙂".repeat(51))),
            Err(Trouble::TooLong)
        );
    }

    fn poll(value: serde_json::Value) -> Poll {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn a_poll_says_who_chose_what_and_whether_this_account_may_vote() {
        let open = poll(json!({"_id": "p1", "question": "Ne zaman?", "options": [
            {"id": "a", "text": "Cuma", "voteCount": 2, "votedByMe": true},
            {"id": "b", "text": "Cumartesi", "voteCount": 1}
        ]}));
        let row = PollRow::of(&open, 1_000.0);
        assert_eq!(row.votes, 3);
        assert!(row.choices[0].mine && !row.choices[1].mine);
        assert!(!row.may_vote, "voted, and the vote cannot change");

        let changeable = poll(
            json!({"_id": "p2", "question": "?", "allowVoteChange": true,
            "options": [{"id": "a", "text": "x", "votedByMe": true}, {"id": "b", "text": "y"}]}),
        );
        assert!(PollRow::of(&changeable, 1_000.0).may_vote);

        let ended = poll(json!({"_id": "p3", "question": "?", "expiresAt": 500,
            "options": [{"id": "a", "text": "x"}, {"id": "b", "text": "y"}]}));
        let row = PollRow::of(&ended, 1_000.0);
        assert!(row.closed && !row.may_vote, "past its time it is closed");
        assert_eq!(row.closes, Some(500.0));

        let closed = poll(
            json!({"_id": "p4", "question": "?", "closed": true, "multiSelect": true,
            "options": [{"id": "a", "text": "x"}, {"id": "b", "text": "y"}]}),
        );
        assert!(!PollRow::of(&closed, 1_000.0).may_vote);
    }
}
