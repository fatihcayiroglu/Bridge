//! One conversation: what the server has of it, what this person just wrote, and what became of that.

use bridge_net::timeline::{self, Entry};
use bridge_net::{BeforeCursor, Message, Reactions};

use crate::Trouble;
use crate::views::{Delivery, Face, MessageRow, Person, Quote, TalkView, reactions};

/// Messages of one person closer together than this share one name and picture.
const TOGETHER_MS: f64 = 5.0 * 60_000.0;
/// The most rows kept of a conversation that is not looked at.
const KEPT: usize = 100;

#[derive(Debug, Clone, PartialEq)]
struct Row {
    shown: MessageRow,
    /// `editedAt ?? createdAt`: what an edit is based on.
    version: f64,
    nonce: Option<String>,
    answers: Option<String>,
}

impl Entry for Row {
    fn id(&self) -> &str {
        &self.shown.id
    }

    fn created_at(&self) -> f64 {
        self.shown.at
    }

    fn sent(&self) -> bool {
        self.shown.delivery == Delivery::Sent
    }

    fn nonce(&self) -> Option<&str> {
        self.nonce.as_deref()
    }
}

/// What a written message needs to go out.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Letter {
    pub nonce: String,
    pub words: String,
    pub answers: Option<String>,
}

#[derive(Debug, Default)]
pub(crate) struct Page {
    pub messages: Vec<Message>,
    /// There are older ones.
    pub more: bool,
    /// Where they begin, for channels.
    pub cursor: Option<String>,
}

#[derive(Debug, Default)]
pub(crate) struct Talk {
    rows: Vec<Row>,
    pub loaded: bool,
    pub loading: bool,
    pub older: bool,
    pub sealed: bool,
    cursor: Option<String>,
    pub trouble: Option<Trouble>,
    /// The lines this phone's device opened, by their place in the log (`sealed.rs`).
    pub(crate) opened: std::collections::BTreeMap<i64, MessageRow>,
    /// How the encrypted conversation stands here; `None` while it is not known.
    pub(crate) standing: Option<crate::SealedStanding>,
    /// What is shown came from this phone's own copy (`kept.rs`): the server could not be reached.
    pub(crate) kept: bool,
}

impl Talk {
    /// Newest page (`older` = false) or the one before what is here.
    pub fn page(&mut self, page: Page, older: bool, me: &str) {
        // Away for longer than a page: what is between is not known, so nothing pretends to be.
        let apart = !older && !page.messages.iter().any(|m| self.has(&m.id));
        if apart {
            self.rows.retain(|r| !r.sent());
        }
        for message in &page.messages {
            self.arrived(message, me);
        }
        if older || apart || !self.loaded {
            self.older = page.more;
            self.cursor = page.cursor;
        }
        self.loaded = true;
        self.loading = false;
        self.trouble = None;
        self.kept = false;
    }

    /// What this phone kept of the conversation, while the server cannot be reached and nothing else is here.
    pub fn show_kept(&mut self, messages: &[Message], me: &str) {
        if !self.rows.is_empty() || messages.is_empty() {
            return;
        }
        for message in messages {
            self.arrived(message, me);
        }
        self.kept = true;
    }

    /// Puts a message of the server where it belongs, in the place of the one it is an echo of.
    pub fn arrived(&mut self, m: &Message, me: &str) {
        if let Some(nonce) = m.client_nonce.as_deref() {
            timeline::take_echo(&mut self.rows, nonce);
        }
        let row = Row {
            shown: MessageRow::of(m, me),
            version: m.version(),
            nonce: None,
            answers: m.reply_to_id.clone(),
        };
        timeline::put(&mut self.rows, row);
    }

    pub fn has(&self, id: &str) -> bool {
        self.rows.iter().any(|r| r.shown.id == id)
    }

    fn row(&mut self, id: &str) -> Option<&mut Row> {
        self.rows.iter_mut().find(|r| r.shown.id == id)
    }

    pub fn write(&mut self, letter: &Letter, me: &Person, now: f64) {
        let quote = letter.answers.as_ref().and_then(|id| {
            let of = &self.rows.iter().find(|r| &r.shown.id == id)?.shown;
            Some(Quote {
                id: id.clone(),
                name: of.author.clone(),
                words: Quote::beginning(&of.words),
                gone: false,
            })
        });
        let shown = MessageRow {
            id: letter.nonce.clone(),
            author_id: Some(me.id.clone()),
            author: me.name.clone(),
            face: Face::clone(&me.face),
            words: letter.words.clone(),
            at: now,
            edited: false,
            mine: true,
            first: true,
            delivery: Delivery::Sending,
            reactions: vec![],
            quote,
            attached: None,
            answers: 0,
            line: crate::views::Line::Message,
        };
        let row = Row {
            shown,
            version: now,
            nonce: Some(letter.nonce.clone()),
            answers: letter.answers.clone(),
        };
        timeline::put(&mut self.rows, row);
    }

    /// The server has it, as `id`. Its own echo may have been here before.
    pub fn acknowledged(&mut self, nonce: &str, id: &str) {
        if let Some(mut row) = timeline::take_echo(&mut self.rows, nonce)
            && !self.has(id)
        {
            row.shown.id = id.to_string();
            row.shown.delivery = Delivery::Sent;
            row.nonce = None;
            timeline::put(&mut self.rows, row);
        }
    }

    pub fn delivery(&mut self, nonce: &str, delivery: Delivery) -> bool {
        let row = self.rows.iter_mut().find(|r| r.nonce() == Some(nonce));
        row.is_some_and(|row| {
            let new = row.shown.delivery != delivery;
            row.shown.delivery = delivery;
            new
        })
    }

    pub fn letter(&self, nonce: &str) -> Option<Letter> {
        let row = self.rows.iter().find(|r| r.nonce() == Some(nonce))?;
        Some(Letter {
            nonce: nonce.to_string(),
            words: row.shown.words.clone(),
            answers: row.answers.clone(),
        })
    }

    /// Written without a connection, in the order they were written.
    pub fn waiting(&self) -> Vec<String> {
        let waiting = self
            .rows
            .iter()
            .filter(|r| r.shown.delivery == Delivery::Waiting);
        waiting.filter_map(|r| r.nonce.clone()).collect()
    }

    /// Lines the device opened. One's own line takes the place of the letter it was written as.
    pub(crate) fn opened(&mut self, lines: Vec<(i64, MessageRow)>) {
        for (position, line) in lines {
            if line.mine
                && let Some(at) = self.rows.iter().position(|r| {
                    r.nonce.is_some()
                        && r.shown.delivery == Delivery::Sending
                        && r.shown.words == line.words
                })
            {
                self.rows.remove(at);
            }
            self.opened.insert(position, line);
        }
    }

    /// Take back what was not sent.
    pub fn discard(&mut self, nonce: &str) -> bool {
        let failed = |d: &Delivery| matches!(d, Delivery::Failed { .. } | Delivery::Waiting);
        let before = self.rows.len();
        self.rows
            .retain(|r| r.nonce() != Some(nonce) || !failed(&r.shown.delivery));
        self.rows.len() != before
    }

    pub fn gone(&mut self, id: &str) -> bool {
        let before = self.rows.len();
        self.rows.retain(|r| r.shown.id != id);
        self.requote(id, None) | (self.rows.len() != before)
    }

    pub fn edited(&mut self, m: &Message, me: &str) -> bool {
        let here = self.has(&m.id);
        if here {
            self.arrived(m, me);
        }
        self.requote(&m.id, Some(&m.content)) | here
    }

    /// What answers a message shows how it began: as it reads now, and nothing once it is gone.
    fn requote(&mut self, id: &str, words: Option<&str>) -> bool {
        let mut any = false;
        let quotes = self.rows.iter_mut().filter_map(|r| r.shown.quote.as_mut());
        for quote in quotes.filter(|q| q.id == id && !q.gone) {
            quote.gone = words.is_none();
            quote.words = Quote::beginning(words.unwrap_or_default());
            any = true;
        }
        any
    }

    pub fn reacted(&mut self, id: &str, all: &Reactions, me: &str) -> bool {
        let row = self.row(id);
        row.map(|row| row.shown.reactions = reactions(all, me))
            .is_some()
    }

    pub fn reacted_by_me(&self, id: &str, emoji: &str) -> bool {
        let row = self.rows.iter().find(|r| r.shown.id == id);
        row.is_some_and(|r| r.shown.reactions.iter().any(|x| x.mine && x.emoji == emoji))
    }

    pub fn version(&self, id: &str) -> Option<f64> {
        self.rows
            .iter()
            .find(|r| r.shown.id == id)
            .map(|r| r.version)
    }

    pub fn newest(&self) -> Option<&str> {
        self.rows
            .iter()
            .rfind(|r| r.sent())
            .map(|r| r.shown.id.as_str())
    }

    pub fn cursor(&self) -> Option<&str> {
        self.cursor.as_deref()
    }

    /// Of a direct conversation or a group.
    pub fn before(&self) -> Option<BeforeCursor> {
        timeline::oldest(&self.rows).map(|r| BeforeCursor {
            created_at: r.shown.at,
            id: r.shown.id.clone(),
        })
    }

    /// Nobody looks at it: a long evening of reading does not stay in memory.
    pub fn put_away(&mut self) {
        let sent = self.rows.iter().filter(|r| r.sent()).count();
        if sent > KEPT {
            self.rows.drain(..sent - KEPT);
            // The cursor is of a page further back: begin again when it is opened.
            self.older = false;
            self.loaded = false;
            self.cursor = None;
        }
    }

    pub fn view(&self) -> TalkView {
        let mut messages: Vec<MessageRow> = self.rows.iter().map(|r| r.shown.clone()).collect();
        if !self.opened.is_empty() {
            // What was said before it was encrypted, then the encrypted lines in their order; what is on its way last.
            let (sent, going): (Vec<_>, Vec<_>) = messages
                .into_iter()
                .partition(|m| m.delivery == Delivery::Sent);
            messages = sent;
            messages.extend(self.opened.values().cloned());
            messages.extend(going);
        }
        for i in 1..messages.len() {
            let (before, this) = (&messages[i - 1], &messages[i]);
            let together = before.author_id == this.author_id
                && before.author == this.author
                && this.quote.is_none()
                && (0.0..TOGETHER_MS).contains(&(this.at - before.at));
            messages[i].first = !together;
        }
        TalkView {
            messages,
            loaded: self.loaded,
            loading: self.loading,
            sealed: self.sealed,
            standing: self.standing,
            older: self.older,
            trouble: self.trouble.clone(),
            kept: self.kept,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn message(id: &str, at: f64, who: &str, extra: serde_json::Value) -> Message {
        let mut m = json!({"_id": id, "channelId": "c", "userId": who, "displayName": who,
            "content": format!("words of {id}"), "createdAt": at});
        for (k, v) in extra.as_object().unwrap() {
            m[k] = v.clone();
        }
        serde_json::from_value(m).unwrap()
    }
    fn plain(id: &str, at: f64) -> Message {
        message(id, at, "ada", json!({}))
    }
    fn page(messages: Vec<Message>, more: bool) -> Page {
        Page {
            messages,
            more,
            cursor: None,
        }
    }
    fn me() -> Person {
        Person {
            id: "me".into(),
            username: "me".into(),
            name: "Me".into(),
            face: Face::default(),
        }
    }
    fn ids(talk: &Talk) -> Vec<String> {
        talk.view().messages.into_iter().map(|m| m.id).collect()
    }
    fn letter(nonce: &str, answers: Option<&str>) -> Letter {
        Letter {
            nonce: nonce.into(),
            words: "hi".into(),
            answers: answers.map(Into::into),
        }
    }

    #[test]
    fn a_written_message_is_there_at_once_and_only_once_whichever_answer_comes_first() {
        for echo_first in [true, false] {
            let mut talk = Talk::default();
            talk.page(page(vec![plain("a", 1.0)], false), false, "me");
            talk.write(&letter("n1", Some("a")), &me(), 50.0);
            let view = talk.view();
            assert_eq!(view.messages[1].delivery, Delivery::Sending);
            assert_eq!(view.messages[1].quote.as_ref().unwrap().words, "words of a");
            let echo = message("b", 40.0, "me", json!({"clientNonce": "n1"}));
            if echo_first {
                talk.arrived(&echo, "me");
                talk.acknowledged("n1", "b");
            } else {
                talk.acknowledged("n1", "b");
                assert_eq!(talk.view().messages[1].delivery, Delivery::Sent);
                talk.arrived(&echo, "me");
            }
            assert_eq!(ids(&talk), ["a", "b"]);
            assert!(talk.view().messages[1].mine);
        }
    }

    #[test]
    fn what_could_not_be_sent_waits_in_order_and_can_be_taken_back() {
        let mut talk = Talk::default();
        for n in ["n1", "n2", "n3"] {
            talk.write(&letter(n, None), &me(), 1.0);
        }
        assert!(!talk.discard("n1"), "it is on its way");
        assert!(talk.delivery("n1", Delivery::Waiting) && talk.delivery("n2", Delivery::Waiting));
        assert!(!talk.delivery("n2", Delivery::Waiting) && !talk.delivery("x", Delivery::Waiting));
        talk.delivery(
            "n3",
            Delivery::Failed {
                why: Trouble::NotAllowed,
            },
        );
        talk.arrived(&plain("z", 99.0), "me");
        assert_eq!(ids(&talk), ["z", "n1", "n2", "n3"]);
        assert_eq!(talk.waiting(), ["n1", "n2"]);
        assert_eq!(talk.letter("n3"), Some(letter("n3", None)));
        assert!(talk.discard("n3") && !talk.discard("n3"));
        assert!(!talk.discard("z") && talk.letter("z").is_none());
    }

    #[test]
    fn pages_join_and_a_gap_is_not_hidden() {
        let mut talk = Talk::default();
        assert_eq!(talk.view(), TalkView::default());
        talk.page(
            page(vec![plain("c", 3.0), plain("d", 4.0)], true),
            false,
            "me",
        );
        assert!(talk.view().older && talk.before().unwrap().id == "c");
        talk.page(
            page(vec![plain("a", 1.0), plain("b", 2.0)], false),
            true,
            "me",
        );
        assert_eq!(ids(&talk), ["a", "b", "c", "d"]);
        assert!(!talk.view().older);
        // The newest page again after a short absence: nothing lost, and the beginning still known.
        talk.page(
            page(vec![plain("d", 4.0), plain("e", 5.0)], true),
            false,
            "me",
        );
        assert_eq!(ids(&talk), ["a", "b", "c", "d", "e"]);
        assert!(!talk.view().older);
        // After a long one there may be any number between.
        talk.write(&letter("n", None), &me(), 6.0);
        talk.page(
            page(vec![plain("x", 90.0), plain("y", 91.0)], true),
            false,
            "me",
        );
        assert_eq!(ids(&talk), ["x", "y", "n"]);
        assert!(talk.view().older);
        assert_eq!(talk.newest(), Some("y"));
    }

    #[test]
    fn edits_deletions_and_reactions_reach_the_row_and_what_quotes_it() {
        let mut talk = Talk::default();
        let quote =
            json!({"replyTo": {"_id": "a", "displayName": "ada", "content": "words  of\na"}});
        talk.page(
            page(
                vec![plain("a", 1.0), message("b", 2.0, "ben", quote)],
                false,
            ),
            false,
            "me",
        );
        let words = |talk: &Talk| talk.view().messages.last().unwrap().quote.clone().unwrap();
        assert_eq!(words(&talk).words, "words of a");
        assert!(talk.edited(
            &message("a", 1.0, "ada", json!({"content": "new", "editedAt": 9})),
            "me"
        ));
        assert!(talk.view().messages[0].edited && words(&talk).words == "new");
        assert_eq!(talk.version("a"), Some(9.0));
        assert!(!talk.edited(&plain("zz", 1.0), "me") && ids(&talk).len() == 2);
        let all = Reactions::from([("👍".into(), vec!["me".into(), "ada".into()])]);
        assert!(talk.reacted("b", &all, "me") && !talk.reacted("zz", &all, "me"));
        assert!(talk.reacted_by_me("b", "👍") && !talk.reacted_by_me("b", "👎"));
        assert_eq!(talk.view().messages[1].reactions[0].count, 2);
        assert!(talk.gone("a") && !talk.gone("a"));
        assert!(words(&talk).gone && words(&talk).words.is_empty());
    }

    #[test]
    fn one_name_for_what_one_person_says_in_a_row() {
        let mut talk = Talk::default();
        let later = 2.0 + TOGETHER_MS;
        let rows = vec![
            plain("a", 1.0),
            plain("b", 2.0),
            message("c", 3.0, "ben", json!({})),
            plain("d", 4.0),
            plain("e", later + 9.0),
        ];
        talk.page(page(rows, false), false, "me");
        let first: Vec<bool> = talk.view().messages.iter().map(|m| m.first).collect();
        assert_eq!(first, [true, false, true, true, true]);
    }

    #[test]
    fn a_long_conversation_does_not_stay_in_memory() {
        let mut talk = Talk::default();
        let rows: Vec<Message> = (0..260)
            .map(|i| plain(&format!("m{i}"), f64::from(i)))
            .collect();
        talk.page(page(rows, false), false, "me");
        talk.write(&letter("n", None), &me(), 1.0);
        talk.put_away();
        assert_eq!(talk.view().messages.len(), KEPT + 1);
        assert!(!talk.view().loaded && ids(&talk)[0] == "m160");
        talk.put_away();
        assert_eq!(talk.view().messages.len(), KEPT + 1);
    }
}
