//! Messages sent later: written for the open channel, and what waits in all channels.

use bridge_net::ScheduledMessage;

use super::{Cmd, Listing, s, when};
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command, Panel};

/// The server looks for due messages every 30 s and takes nothing further ahead than 30 days.
const SOONEST_MS: i64 = 30_000;
const LATEST_MS: i64 = 30 * 24 * 3_600_000;
/// Between two looks at whether a due message is gone.
const LOOK_MS: i64 = 5_000;
const TIME: &str = "%Y-%m-%d %H:%M";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaterChange {
    Add {
        server_id: String,
        channel_id: String,
        text: String,
        at: i64,
    },
    Cancel {
        id: String,
    },
}

#[derive(Debug, Default)]
pub struct Later {
    pub list: Listing<Vec<ScheduledMessage>>,
    stale: bool,
    asked_at: i64,
    /// Deleting this message is asked about: its text is kept nowhere else.
    pub confirm: Option<String>,
    /// Why the message was not scheduled.
    pub refused: Option<String>,
    /// The fields belong to another account, or were used.
    pub(crate) clear_fields: bool,
}

impl Later {
    pub(super) fn of_another_account() -> Self {
        Later {
            stale: true,
            clear_fields: true,
            ..Later::default()
        }
    }

    pub(super) fn interrupted(&mut self) {
        self.list.changing = false;
        self.list.loading = false;
        self.stale = true;
    }

    pub fn changing(&self) -> bool {
        self.list.changing
    }
}

/// `2026-12-24 09:30` in the time of this computer. An hour that the clock repeats is the first
/// one; an hour that it leaves out is none.
pub(super) fn time(text: &str) -> Option<i64> {
    let at = chrono::NaiveDateTime::parse_from_str(text.trim(), TIME).ok()?;
    let here = at.and_local_timezone(chrono::Local).earliest()?;
    Some(here.timestamp_millis())
}

impl AppState {
    pub fn open_later(&mut self, now: i64) -> Vec<Command> {
        self.social.later.stale = true;
        self.later_due(now)
    }

    pub(super) fn later_due(&mut self, now: i64) -> Vec<Command> {
        let open = self.is_panel_open(Panel::Later);
        let later = &mut self.social.later;
        let waiting = |m: &ScheduledMessage| m.failed_at.is_none() && m.send_at <= now;
        let gone =
            later.list.items.iter().flatten().any(waiting) && now - later.asked_at >= LOOK_MS;
        if !open || later.list.loading || !later.stale && !gone {
            return vec![];
        }
        self.read_later(None, now)
    }

    fn read_later(&mut self, change: Option<LaterChange>, now: i64) -> Vec<Command> {
        let generation = self.social.next();
        let later = &mut self.social.later;
        if !later.list.ask(generation, change.is_some()) {
            return vec![];
        }
        later.stale = false;
        later.asked_at = now;
        s(Cmd::Later { generation, change })
    }

    /// Where a scheduled message would go. In a forum it would be in no post.
    pub fn later_channel(&self) -> Option<&str> {
        let open = self.channel_on_screen();
        open.filter(|_| self.forum_channel().is_none())
    }

    pub fn send_later(&mut self, text: &str, at: &str, now: i64) -> Vec<Command> {
        let text = text.trim();
        let to = self.later_channel().map(str::to_string);
        let (Some(channel_id), Some(server_id)) = (to, self.selected_server.clone()) else {
            return vec![];
        };
        if self.social.later.changing() {
            return vec![];
        }
        let at = time(at);
        let wrong = match at {
            _ if text.is_empty() => Some(i18n::t(Msg::LaterTextNeeded).to_string()),
            None => {
                let example = when(now + 3_600_000);
                Some(i18n::tf(Msg::LaterTimeFormat, &[("example", &example)]))
            }
            Some(at) if at < now + SOONEST_MS => Some(i18n::t(Msg::LaterTooSoon).into()),
            Some(at) if at > now + LATEST_MS => Some(i18n::t(Msg::LaterTooFar).into()),
            Some(_) => None,
        };
        self.social.later.refused = wrong;
        let (None, Some(at)) = (&self.social.later.refused, at) else {
            return vec![];
        };
        let text = text.to_string();
        let add = LaterChange::Add {
            server_id,
            channel_id,
            text,
            at,
        };
        self.read_later(Some(add), now)
    }

    /// The server gave up on one of them.
    pub(super) fn later_failed(&mut self, channel_id: &str) {
        self.social.later.stale = true;
        let place = self.channel(channel_id).map(|c| format!("#{}", c.name));
        let place = place.unwrap_or_else(|| i18n::t(Msg::Later).into());
        self.inbox.notice = Some(i18n::tf(Msg::LaterFailedNotice, &[("place", &place)]));
    }

    pub fn ask_cancel_later(&mut self, id: Option<&str>) {
        self.social.later.confirm = id.map(str::to_string);
    }

    /// The message that was asked about is not sent.
    pub fn cancel_later(&mut self, now: i64) -> Vec<Command> {
        let Some(id) = self.social.later.confirm.clone() else {
            return vec![];
        };
        let commands = self.read_later(Some(LaterChange::Cancel { id }), now);
        // The question stays while another change is on its way.
        if !commands.is_empty() {
            self.social.later.confirm = None;
        }
        commands
    }

    pub(super) fn apply_later(
        &mut self,
        generation: u64,
        change: Option<LaterChange>,
        refused: Option<String>,
        result: Result<Vec<ScheduledMessage>, String>,
    ) {
        let later = &mut self.social.later;
        if !later.list.answer(generation, result) {
            return;
        }
        match (change, refused) {
            (Some(LaterChange::Add { .. }), Some(why)) => later.refused = Some(why),
            (Some(LaterChange::Add { at, .. }), None) => {
                later.clear_fields = true;
                self.inbox.notice = Some(i18n::tf(
                    Msg::LaterDone,
                    &[("date", &crate::ui::date_of(at))],
                ));
            }
            (_, Some(why)) => self.inbox.notice = Some(why),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::social::Event;
    use crate::state::ConnState;

    const NOW: i64 = 1_800_000_000_000;

    fn open() -> AppState {
        let mut s = AppState::default();
        s.me = Some(serde_json::from_value(json!({"_id": "u1", "username": "u1"})).unwrap());
        s.conn = Some(ConnState::Online);
        s.servers = vec![serde_json::from_value(json!({"_id": "s1", "name": "s"})).unwrap()];
        let channel = |id: &str, kind: &str| {
            serde_json::from_value(json!({"_id": id, "name": id, "type": kind})).unwrap()
        };
        s.channels.insert(
            "s1".into(),
            vec![channel("c1", "text"), channel("f1", "forum")],
        );
        s.selected_server = Some("s1".into());
        s.selected_channel = Some("c1".into());
        s.toggle_panel(Panel::Later);
        let (generation, change) = asked(&s.open_later(NOW)).unwrap();
        assert_eq!(change, None);
        answer(&mut s, generation, None, None, &[]);
        s
    }

    fn asked(commands: &[Command]) -> Option<(u64, Option<LaterChange>)> {
        commands.iter().find_map(|c| match c {
            Command::Social(Cmd::Later { generation, change }) => {
                Some((*generation, change.clone()))
            }
            _ => None,
        })
    }

    fn answer(
        s: &mut AppState,
        generation: u64,
        change: Option<LaterChange>,
        refused: Option<&str>,
        times: &[i64],
    ) {
        let message = |at: &i64| {
            serde_json::from_value(json!({"_id": "m", "channelId": "c1", "content": "x",
                "sendAt": at}))
            .unwrap()
        };
        s.apply_social(Event::Later {
            generation,
            change,
            refused: refused.map(str::to_string),
            result: Ok(times.iter().map(message).collect()),
        });
    }

    #[test]
    fn the_time_is_read_as_it_is_shown() {
        let minute = NOW - NOW % 60_000;
        assert_eq!(time(&when(minute)), Some(minute));
        assert_eq!(time(&format!(" {} ", when(minute))), Some(minute));
        for wrong in [
            "",
            "yarın",
            "2026-13-01 10:00",
            "2026-12-24",
            "24.12.2026 10:00",
        ] {
            assert_eq!(time(wrong), None, "{wrong}");
        }
    }

    #[test]
    fn only_a_text_with_a_possible_time_is_sent() {
        let mut s = open();
        let hour = when(NOW + 3_600_000);
        let refused = |s: &mut AppState, text: &str, at: &str| {
            assert!(s.send_later(text, at, NOW).is_empty());
            s.social.later.refused.clone().unwrap()
        };
        assert_eq!(refused(&mut s, " ", &hour), i18n::t(Msg::LaterTextNeeded));
        assert!(refused(&mut s, "x", "?").contains(&hour), "an example");
        assert_eq!(refused(&mut s, "x", &when(NOW)), i18n::t(Msg::LaterTooSoon));
        let far = when(NOW + LATEST_MS + 60_000);
        assert_eq!(refused(&mut s, "x", &far), i18n::t(Msg::LaterTooFar));

        let (generation, change) = asked(&s.send_later(" x ", &hour, NOW)).unwrap();
        assert!(s.social.later.refused.is_none());
        let Some(LaterChange::Add {
            server_id,
            channel_id,
            text,
            at,
        }) = &change.clone()
        else {
            panic!("{change:?}")
        };
        assert_eq!(
            (server_id.as_str(), channel_id.as_str(), text.as_str()),
            ("s1", "c1", "x")
        );
        assert_eq!(*at / 60_000, (NOW + 3_600_000) / 60_000);
        assert!(s.send_later("x", &hour, NOW).is_empty(), "one at a time");
        answer(&mut s, generation, change.clone(), Some("susturuldun"), &[]);
        let later = &s.social.later;
        assert!(later.refused.as_deref() == Some("susturuldun") && !later.clear_fields);

        let (generation, _) = asked(&s.send_later("x", &hour, NOW)).unwrap();
        answer(&mut s, generation, change, None, &[]);
        assert!(s.social.later.clear_fields);
        // Said in the order of the language, unlike the time that is typed.
        let told = crate::ui::date_of(*at);
        assert!(s.inbox.notice.as_ref().unwrap().contains(&told));
        s.selected_channel = Some("f1".into());
        assert!(s.send_later("x", &hour, NOW).is_empty(), "a forum");
    }

    #[test]
    fn a_due_message_is_looked_for_until_it_is_gone() {
        let mut s = open();
        let (generation, _) = asked(&s.open_later(NOW)).unwrap();
        answer(&mut s, generation, None, None, &[NOW + 10_000]);
        assert!(s.later_due(NOW + 9_000).is_empty());
        let (generation, _) = asked(&s.later_due(NOW + 10_000)).unwrap();
        assert!(
            s.later_due(NOW + 20_000).is_empty(),
            "an answer is waited for"
        );
        answer(&mut s, generation, None, None, &[NOW + 10_000]);
        assert!(s.later_due(NOW + 12_000).is_empty(), "not at every event");
        let (generation, _) = asked(&s.later_due(NOW + 15_000)).unwrap();
        answer(&mut s, generation, None, None, &[]);
        assert!(s.later_due(NOW + 99_000).is_empty());
        s.toggle_panel(Panel::Later);
        s.social.interrupted();
        assert!(s.later_due(NOW + 99_000).is_empty(), "the panel is closed");
    }

    #[test]
    fn a_message_too_late_to_cancel_is_said() {
        let mut s = open();
        assert!(asked(&s.cancel_later(NOW)).is_none(), "asked first");
        s.ask_cancel_later(Some("m"));
        s.ask_cancel_later(None);
        assert!(asked(&s.cancel_later(NOW)).is_none(), "the answer was no");
        s.ask_cancel_later(Some("m"));
        let (generation, change) = asked(&s.cancel_later(NOW)).unwrap();
        assert_eq!(change, Some(LaterChange::Cancel { id: "m".into() }));
        answer(&mut s, generation, change, Some("gönderiliyor"), &[]);
        assert_eq!(s.inbox.notice.as_deref(), Some("gönderiliyor"));
    }

    #[test]
    fn what_was_given_up_on_is_told_and_not_waited_for() {
        let mut s = open();
        s.apply_social(Event::LaterFailed {
            channel_id: "c1".into(),
        });
        assert!(s.inbox.notice.as_deref().unwrap().contains("#c1"));
        let (generation, _) = asked(&s.later_due(NOW)).unwrap();
        let failed = json!({"_id": "m", "channelId": "c1", "content": "x", "sendAt": NOW - 1,
            "failedAt": NOW});
        s.apply_social(Event::Later {
            generation,
            change: None,
            refused: None,
            result: Ok(vec![serde_json::from_value(failed).unwrap()]),
        });
        assert!(asked(&s.later_due(NOW + LOOK_MS * 9)).is_none());
        s.ask_cancel_later(Some("m"));
        assert!(asked(&s.cancel_later(NOW)).is_some());
    }
}
