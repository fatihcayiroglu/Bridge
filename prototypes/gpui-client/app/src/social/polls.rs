//! The polls of the open channel. Options are picked first and then sent as one vote: where a
//! vote cannot be changed, one wrong press must not be final.

use std::collections::HashMap;

use bridge_net::{NewPoll, POLL_OPTIONS, Poll};

use super::{Cmd, Listing, s};
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command, Panel};

/// Between two readings that news of others asks for.
const AGAIN_MS: i64 = 2_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PollChange {
    Create(NewPoll),
    Vote {
        poll_id: String,
        options: Vec<String>,
    },
    Unvote {
        poll_id: String,
    },
    Close {
        poll_id: String,
    },
    Delete {
        poll_id: String,
    },
}

#[derive(Debug, Default)]
pub struct Polls {
    channel: Option<String>,
    pub list: Listing<Vec<Poll>>,
    /// What is shown may be out of date: read it again as soon as no answer is waited for.
    stale: bool,
    asked_at: i64,
    /// The form for a new poll is open.
    pub writing: bool,
    pub multiple: bool,
    pub fixed: bool,
    pub minutes: u32,
    /// Why the new poll was not created.
    pub refused: Option<String>,
    /// Deleting this poll is asked about.
    pub confirm: Option<String>,
    /// Options picked and not sent, by poll. Without an entry it is the vote the server has.
    picked: HashMap<String, Vec<String>>,
    /// The fields belong to another channel or account, or were used.
    pub(crate) clear_fields: bool,
}

impl Polls {
    pub(super) fn interrupted(&mut self) {
        self.list.changing = false;
        self.list.loading = false;
        self.stale = true;
    }

    pub fn changing(&self) -> bool {
        self.list.changing
    }

    fn get(&self, id: &str) -> Option<&Poll> {
        self.list.items.iter().flatten().find(|p| p.id == id)
    }

    pub fn is_picked(&self, poll: &Poll, option_id: &str) -> bool {
        match self.picked.get(&poll.id) {
            Some(picked) => picked.iter().any(|p| p == option_id),
            None => poll
                .options
                .iter()
                .any(|o| o.id == option_id && o.voted_by_me),
        }
    }

    /// The options whose state differs from the vote the server has.
    fn differences(&self, poll: &Poll) -> Vec<String> {
        let options = poll.options.iter();
        let differ = options.filter(|o| self.is_picked(poll, &o.id) != o.voted_by_me);
        differ.map(|o| o.id.clone()).collect()
    }

    pub fn unsent(&self, poll: &Poll) -> bool {
        !self.differences(poll).is_empty()
    }
}

pub fn is_closed(poll: &Poll, now: i64) -> bool {
    poll.closed || poll.expires_at.is_some_and(|at| at <= now)
}

pub fn can_vote(poll: &Poll, now: i64) -> bool {
    let voted = poll.options.iter().any(|o| o.voted_by_me);
    !is_closed(poll, now) && (poll.allow_vote_change || !voted)
}

impl AppState {
    pub fn open_polls(&mut self, now: i64) -> Vec<Command> {
        self.social.polls.stale = true;
        self.social.polls.asked_at = 0;
        self.polls_due(now)
    }

    pub(super) fn polls_due(&mut self, now: i64) -> Vec<Command> {
        let channel = self.channel_on_screen().map(str::to_string);
        let open = self.is_panel_open(Panel::Polls);
        let polls = &mut self.social.polls;
        let (Some(channel), true) = (channel, open) else {
            // Nobody tells of changes in a channel that is not open.
            polls.stale = true;
            return vec![];
        };
        if polls.channel.as_ref() != Some(&channel) {
            *polls = Polls {
                channel: Some(channel),
                stale: true,
                clear_fields: true,
                ..Polls::default()
            };
        }
        // Everybody's vote is told on its own: a busy poll is not read again for each of them.
        let soon = (0..AGAIN_MS).contains(&(now - polls.asked_at));
        if !polls.stale || polls.list.loading || soon {
            return vec![];
        }
        polls.asked_at = now;
        self.read_polls(None)
    }

    fn read_polls(&mut self, change: Option<PollChange>) -> Vec<Command> {
        let generation = self.social.next();
        let polls = &mut self.social.polls;
        let Some(channel_id) = polls.channel.clone() else {
            return vec![];
        };
        if !polls.list.ask(generation, change.is_some()) {
            return vec![];
        }
        polls.stale = false;
        s(Cmd::Polls {
            generation,
            channel_id,
            change,
        })
    }

    pub(crate) fn polls_changed(&mut self, channel_id: &str) {
        let polls = &mut self.social.polls;
        polls.stale |= polls.channel.as_deref() == Some(channel_id);
    }

    pub fn write_poll(&mut self, writing: bool) {
        self.social.polls.writing = writing;
        self.social.polls.refused = None;
    }

    /// `options`: one in each line.
    pub fn create_poll(&mut self, question: &str, options: &str) -> Vec<Command> {
        let question = question.trim();
        let options = options.lines().map(str::trim).filter(|o| !o.is_empty());
        let options: Vec<String> = options.map(str::to_string).collect();
        let polls = &mut self.social.polls;
        if polls.changing() {
            return vec![];
        }
        let missing = if question.is_empty() {
            Some(Msg::PollQuestionNeeded)
        } else {
            (!POLL_OPTIONS.contains(&options.len())).then_some(Msg::PollOptionsNeeded)
        };
        polls.refused = missing.map(|m| i18n::t(m).into());
        if missing.is_some() {
            return vec![];
        }
        let poll = NewPoll {
            question: question.into(),
            options,
            multi_select: polls.multiple,
            allow_vote_change: !polls.fixed,
            minutes: polls.minutes,
        };
        self.read_polls(Some(PollChange::Create(poll)))
    }

    /// Choose an option, or take the choice back. Nothing is sent yet.
    pub fn pick(&mut self, poll_id: &str, option_id: &str) {
        let polls = &mut self.social.polls;
        let Some(poll) = polls.get(poll_id) else {
            return;
        };
        let on = !polls.is_picked(poll, option_id);
        let kept = |o: &&bridge_net::PollOption| {
            o.id != option_id && poll.multi_select && polls.is_picked(poll, &o.id)
        };
        let mut picked: Vec<String> = poll
            .options
            .iter()
            .filter(kept)
            .map(|o| o.id.clone())
            .collect();
        if on {
            picked.push(option_id.into());
        }
        polls.picked.insert(poll_id.into(), picked);
    }

    pub fn vote(&mut self, poll_id: &str) -> Vec<Command> {
        let polls = &self.social.polls;
        let Some(poll) = polls.get(poll_id) else {
            return vec![];
        };
        let changed = polls.differences(poll);
        if changed.is_empty() {
            return vec![];
        }
        let picked = poll.options.iter().filter(|o| polls.is_picked(poll, &o.id));
        let picked: Vec<String> = picked.map(|o| o.id.clone()).collect();
        let poll_id = poll_id.to_string();
        let change = if picked.is_empty() {
            PollChange::Unvote { poll_id }
        } else {
            // One choice replaces the last; several are turned over one by one.
            let options = if poll.multi_select { changed } else { picked };
            PollChange::Vote { poll_id, options }
        };
        self.read_polls(Some(change))
    }

    pub fn can_manage_poll(&self, poll: &Poll) -> bool {
        let me = self.me.as_ref().map(|me| me.id.as_str());
        me.is_some() && poll.created_by.as_deref() == me || self.manages_messages()
    }

    pub fn close_poll(&mut self, poll_id: &str) -> Vec<Command> {
        self.read_polls(Some(PollChange::Close {
            poll_id: poll_id.into(),
        }))
    }

    pub fn ask_delete_poll(&mut self, poll_id: Option<&str>) {
        self.social.polls.confirm = poll_id.map(str::to_string);
    }

    pub fn delete_poll(&mut self) -> Vec<Command> {
        let Some(poll_id) = self.social.polls.confirm.clone() else {
            return vec![];
        };
        let commands = self.read_polls(Some(PollChange::Delete { poll_id }));
        // The question stays while another change is on its way.
        if !commands.is_empty() {
            self.social.polls.confirm = None;
        }
        commands
    }

    pub(super) fn apply_polls(
        &mut self,
        generation: u64,
        change: Option<PollChange>,
        refused: Option<String>,
        result: Result<Vec<Poll>, String>,
    ) {
        let polls = &mut self.social.polls;
        if !polls.list.answer(generation, result) {
            return;
        }
        match (change, refused) {
            (Some(PollChange::Create(_)), Some(why)) if polls.writing => polls.refused = Some(why),
            (_, Some(why)) => self.inbox.notice = Some(why),
            (Some(PollChange::Create(_)), None) => {
                polls.writing = false;
                polls.clear_fields = true;
                (polls.multiple, polls.fixed, polls.minutes) = Default::default();
            }
            (Some(PollChange::Vote { poll_id, .. } | PollChange::Unvote { poll_id }), None) => {
                polls.picked.remove(&poll_id);
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::messaging::ConvKey;
    use crate::social::Event;
    use crate::state::ConnState;

    const NOW: i64 = 1_800_000_000_000;

    /// `votes`: whether the caller chose the option.
    fn poll(id: &str, multiple: bool, fixed: bool, votes: &[bool]) -> Poll {
        let options: Vec<_> = votes
            .iter()
            .enumerate()
            .map(|(i, mine)| json!({"id": i.to_string(), "text": "x", "voteCount": 1, "votedByMe": mine}))
            .collect();
        serde_json::from_value(json!({"_id": id, "question": "?", "options": options,
            "createdBy": "u1", "multiSelect": multiple, "allowVoteChange": !fixed}))
        .unwrap()
    }

    fn open(polls: Vec<Poll>) -> AppState {
        let mut s = AppState::default();
        s.me = Some(serde_json::from_value(json!({"_id": "u1", "username": "u1"})).unwrap());
        s.conn = Some(ConnState::Online);
        s.servers = vec![serde_json::from_value(json!({"_id": "s1", "name": "s"})).unwrap()];
        let channel = |id: &str| serde_json::from_value(json!({"_id": id, "name": id})).unwrap();
        s.channels
            .insert("s1".into(), vec![channel("c1"), channel("c2")]);
        s.selected_server = Some("s1".into());
        s.selected_channel = Some("c1".into());
        assert!(asked(&s.social_due()).is_none(), "the panel is closed");
        s.toggle_panel(Panel::Polls);
        let (generation, channel, change) = asked(&s.open_polls(NOW)).unwrap();
        assert_eq!((channel.as_str(), change), ("c1", None));
        answer(&mut s, generation, None, None, polls);
        s
    }

    fn asked(commands: &[Command]) -> Option<(u64, String, Option<PollChange>)> {
        commands.iter().find_map(|c| match c {
            Command::Social(Cmd::Polls {
                generation,
                channel_id,
                change,
            }) => Some((*generation, channel_id.clone(), change.clone())),
            _ => None,
        })
    }

    fn answer(
        s: &mut AppState,
        generation: u64,
        change: Option<PollChange>,
        refused: Option<&str>,
        polls: Vec<Poll>,
    ) {
        s.apply_social(Event::Polls {
            generation,
            change,
            refused: refused.map(str::to_string),
            result: Ok(polls),
        });
    }

    fn sent(commands: &[Command]) -> PollChange {
        asked(commands).unwrap().2.unwrap()
    }

    fn vote_for(id: &str, options: &[&str]) -> PollChange {
        PollChange::Vote {
            poll_id: id.into(),
            options: options.iter().map(|o| o.to_string()).collect(),
        }
    }

    #[test]
    fn one_choice_replaces_the_other_and_can_be_taken_back() {
        let mut s = open(vec![poll("p", false, false, &[true, false])]);
        assert!(s.vote("p").is_empty(), "nothing was picked");
        s.pick("p", "1");
        assert_eq!(sent(&s.vote("p")), vote_for("p", &["1"]));
        let mut s = open(vec![poll("p", false, false, &[true, false])]);
        s.pick("p", "0");
        let unvote = PollChange::Unvote {
            poll_id: "p".into(),
        };
        assert_eq!(sent(&s.vote("p")), unvote);
    }

    #[test]
    fn of_several_choices_only_the_changed_ones_are_sent() {
        let mut s = open(vec![poll("p", true, false, &[true, true, false])]);
        s.pick("p", "0");
        s.pick("p", "2");
        assert_eq!(sent(&s.vote("p")), vote_for("p", &["0", "2"]));
        let mut s = open(vec![poll("p", true, false, &[true, false])]);
        s.pick("p", "1");
        s.pick("p", "1");
        assert!(s.vote("p").is_empty(), "back to what the server has");
    }

    #[test]
    fn a_refused_vote_keeps_what_was_picked() {
        let list = vec![poll("p", false, false, &[false, false])];
        let mut s = open(list.clone());
        s.pick("p", "1");
        let (generation, _, change) = asked(&s.vote("p")).unwrap();
        assert!(s.vote("p").is_empty(), "one at a time");
        answer(&mut s, generation, change.clone(), Some("yavaşla"), list);
        assert_eq!(s.inbox.notice.as_deref(), Some("yavaşla"));
        assert!(
            s.social
                .polls
                .unsent(&poll("p", false, false, &[false, false]))
        );

        let (generation, ..) = asked(&s.vote("p")).unwrap();
        let after = poll("p", false, false, &[false, true]);
        answer(&mut s, generation, change, None, vec![after.clone()]);
        assert!(s.social.polls.picked.is_empty() && !s.social.polls.unsent(&after));
    }

    #[test]
    fn who_may_vote_and_when() {
        let mut p = poll("p", false, true, &[false, false]);
        assert!(can_vote(&p, 10));
        p.options[0].voted_by_me = true;
        assert!(!can_vote(&p, 10), "a vote that cannot be changed");
        p.allow_vote_change = true;
        p.expires_at = Some(11);
        assert!(can_vote(&p, 10) && !can_vote(&p, 11));
        p.expires_at = None;
        p.closed = true;
        assert!(!can_vote(&p, 10));
    }

    #[test]
    fn a_poll_needs_a_question_and_two_to_ten_options() {
        let mut s = open(vec![]);
        s.write_poll(true);
        assert!(s.create_poll(" ", "a\nb").is_empty());
        assert_eq!(
            s.social.polls.refused.as_deref(),
            Some(i18n::t(Msg::PollQuestionNeeded))
        );
        let eleven = "x\n".repeat(11);
        for options in ["a", "a\n \n", &eleven] {
            assert!(s.create_poll("?", options).is_empty());
            assert_eq!(
                s.social.polls.refused.as_deref(),
                Some(i18n::t(Msg::PollOptionsNeeded))
            );
        }
        s.social.polls.fixed = true;
        s.social.polls.minutes = 60;
        let due = s.create_poll(" ? ", "a\n\n b \n");
        let (generation, _, change) = asked(&due).unwrap();
        let new = PollChange::Create(NewPoll {
            question: "?".into(),
            options: vec!["a".into(), "b".into()],
            multi_select: false,
            allow_vote_change: false,
            minutes: 60,
        });
        assert_eq!(change.as_ref(), Some(&new));
        s.social.polls.clear_fields = false;
        answer(&mut s, generation, change, Some("olmaz"), vec![]);
        assert!(s.social.polls.writing && !s.social.polls.clear_fields);
        assert_eq!(s.social.polls.refused.as_deref(), Some("olmaz"));

        let (generation, _, change) = asked(&s.create_poll("?", "a\nb")).unwrap();
        answer(&mut s, generation, change, None, vec![]);
        let polls = &s.social.polls;
        assert!(!polls.writing && polls.clear_fields && polls.minutes == 0);
    }

    #[test]
    fn it_is_read_again_when_it_may_have_changed() {
        let mut s = open(vec![poll("p", false, false, &[false])]);
        let now = NOW + AGAIN_MS;
        s.polls_changed("c2");
        assert!(asked(&s.polls_due(now)).is_none(), "another channel");
        s.polls_changed("c1");
        assert!(asked(&s.polls_due(now - 1)).is_none(), "just read");
        let (generation, ..) = asked(&s.polls_due(now)).unwrap();
        s.polls_changed("c1");
        assert!(
            asked(&s.polls_due(now)).is_none(),
            "an answer is waited for"
        );
        answer(&mut s, generation, None, None, vec![]);
        assert!(
            asked(&s.polls_due(now)).is_none(),
            "one reading for many votes"
        );
        assert!(
            asked(&s.polls_due(now + AGAIN_MS)).is_some(),
            "it changed meanwhile"
        );

        s.write_poll(true);
        s.selected_channel = Some("c2".into());
        let (_, channel, _) = asked(&s.social_due()).unwrap();
        assert_eq!(channel, "c2");
        let polls = &s.social.polls;
        assert!(polls.clear_fields && !polls.writing && polls.list.items.is_none());
        s.inbox.selected = Some(ConvKey::Dm("d1".into()));
        assert!(asked(&s.social_due()).is_none(), "a conversation has none");
    }

    #[test]
    fn deleting_is_asked_about() {
        let mut s = open(vec![poll("p", false, false, &[false, false])]);
        assert!(
            s.can_manage_poll(&poll("p", false, false, &[])),
            "its creator"
        );
        assert!(s.delete_poll().is_empty());
        s.ask_delete_poll(Some("p"));
        let delete = PollChange::Delete {
            poll_id: "p".into(),
        };
        assert_eq!(sent(&s.delete_poll()), delete);
        assert!(s.social.polls.confirm.is_none());
        s.me.as_mut().unwrap().id = "u2".into();
        assert!(!s.can_manage_poll(&poll("p", false, false, &[])));
    }
}
