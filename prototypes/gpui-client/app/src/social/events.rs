//! Events of the open server, or of every server: planning them, who comes, invitations.

use bridge_net::{Coming, EVENT_TIMES, EventDraft, EventPerson, EventScope, Repeat, ServerEvent};
use chrono::{DateTime, Months, TimeDelta, Utc};

use super::later::time;
use super::{Cmd, Listing, MANAGE_CHANNELS, MANAGE_SERVER, s, when};
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command, ConnState, Panel};

/// What is offered for a new event until something else is written.
const TIMES: u32 = 4;
/// The server answers 20 of these questions in a minute, and in a large server somebody answers an
/// invitation at any moment. News waits this long after the last look, and a failure longer.
const LOOK_MS: i64 = 4_000;
const RETRY_MS: i64 = 30_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EventChange {
    Create {
        server_id: String,
        channel_id: Option<String>,
        draft: EventDraft,
    },
    Edit {
        of: EventRef,
        draft: EventDraft,
    },
    Delete(EventRef),
    /// `None` takes the answer back.
    Answer(EventRef, Option<Coming>),
    /// One date, RFC 3339, that does not take place, or does again.
    Date {
        of: EventRef,
        at: String,
        cancelled: bool,
    },
    Invite {
        of: EventRef,
        username: String,
    },
    Invitation {
        of: EventRef,
        accept: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventRef {
    pub server_id: String,
    pub event_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EventWriting {
    New,
    Edit(EventRef),
    Invite(EventRef),
}

/// What is read at once: the list, and who answered the event that is unfolded.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EventPage {
    pub events: Vec<ServerEvent>,
    pub people: Option<(String, Vec<EventPerson>)>,
}

#[derive(Debug, Default)]
pub struct Events {
    server: Option<String>,
    pub scope: EventScope,
    pub list: Listing<EventPage>,
    stale: bool,
    asked_at: i64,
    pub writing: Option<EventWriting>,
    pub repeat: Option<Repeat>,
    /// The new event is only for those who see the open channel.
    pub only_here: bool,
    pub refused: Option<String>,
    /// Deleting this event is asked about.
    pub asking: Option<EventRef>,
    /// Who answered is shown for this one.
    pub unfolded: Option<EventRef>,
    /// Texts for the fields: title, about, place, start, end, how many times.
    pub(crate) fill: Option<[String; 6]>,
}

impl Events {
    pub(super) fn of_another_account() -> Self {
        Events {
            stale: true,
            fill: Some(Default::default()),
            ..Events::default()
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

    fn event(&self, of: &EventRef) -> Option<&ServerEvent> {
        let events = self.list.items.iter().flat_map(|page| &page.events);
        let mut events = events.filter(|e| e.server_id == of.server_id);
        events.find(|e| e.id == of.event_id)
    }
}

/// The event of a voice channel as its world tells it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventHere {
    pub title: String,
    /// When this time of it begins, in milliseconds.
    pub starts: i64,
    /// It is under way.
    pub now: bool,
}

/// How long an event without an end is taken to last, for its world to say it is under way.
const WITHOUT_END_MS: i64 = 2 * 60 * 60 * 1000;
/// How far ahead the world tells of an event.
const AHEAD_MS: i64 = 24 * 60 * 60 * 1000;

impl EventHere {
    fn of(event: &ServerEvent, now: i64) -> Option<Self> {
        let first = utc(&event.starts_at)?.timestamp_millis();
        let length = event
            .ends_at
            .as_deref()
            .and_then(utc)
            .map_or(WITHOUT_END_MS, |end| {
                (end.timestamp_millis() - first).max(0)
            });
        // A repeated one: the time still to come, or the one under way when it began less than its length ago.
        let next = event.next_occurrence_at.as_deref().and_then(utc);
        let starts = next.map_or(first, |n| n.timestamp_millis());
        let ends = starts + length;
        let now_on = starts <= now && now < ends;
        let soon = starts > now && starts - now <= AHEAD_MS;
        (now_on || soon).then(|| EventHere {
            title: event.title.clone(),
            starts,
            now: now_on,
        })
    }
}

pub fn event_ref(event: &ServerEvent) -> EventRef {
    EventRef {
        server_id: event.server_id.clone(),
        event_id: event.id.clone(),
    }
}

fn utc(text: &str) -> Option<DateTime<Utc>> {
    Some(DateTime::parse_from_rfc3339(text).ok()?.to_utc())
}

/// As the form takes it back (`YYYY-MM-DD HH:MM`), in the time of this computer, in every language: the shown
/// form of a date is the language's ([`at`]), which the form would refuse. What cannot be read stays as it is.
fn typed(text: &str) -> String {
    utc(text).map_or_else(|| text.into(), |at| when(at.timestamp_millis()))
}

/// In the time of this computer. What cannot be read stays as it is.
pub fn at(text: &str) -> String {
    utc(text).map_or_else(
        || text.into(),
        |at| crate::ui::date_of(at.timestamp_millis()),
    )
}

fn rfc3339(ms: i64) -> String {
    let at = DateTime::from_timestamp_millis(ms).unwrap_or_default();
    at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// The date with this number, counted from 0, as the server counts: in UTC, and in a month that is
/// too short on its last day.
fn date(start: DateTime<Utc>, repeat: Repeat, n: u32) -> Option<DateTime<Utc>> {
    match repeat {
        Repeat::Daily => start.checked_add_signed(TimeDelta::days(n.into())),
        Repeat::Weekly => start.checked_add_signed(TimeDelta::weeks(n.into())),
        Repeat::Monthly => start.checked_add_months(Months::new(n)),
    }
}

/// The dates to come that do not take place, RFC 3339.
pub fn skipped(event: &ServerEvent, now: i64) -> Vec<String> {
    let (Some(start), Some(repeat)) = (utc(&event.starts_at), event.recurrence_freq) else {
        return vec![];
    };
    let numbers = event.recurrence_skips.iter().flatten();
    let dates = numbers.filter_map(|n| date(start, repeat, *n));
    let dates = dates.map(|d| d.timestamp_millis());
    dates.filter(|ms| *ms >= now).map(rfc3339).collect()
}

impl AppState {
    /// The world open is of a voice channel of the server looked at: its events are read for it (D10-09-08).
    fn world_of_this_server(&self) -> bool {
        let Some(world) = &self.world else {
            return false;
        };
        let server = self.selected_server.as_ref();
        let channels = server.and_then(|s| self.channels.get(s));
        channels.is_some_and(|all| all.iter().any(|c| c.id == world.channel_id))
    }

    /// What the event of this voice channel is to the world open in it: now or within a day, in the time of this
    /// computer. Events of other channels and those further off are not told there.
    pub fn event_here(&self, now: i64) -> Option<EventHere> {
        let world = self.world.as_ref()?;
        let page = self.social.events.list.items.as_ref()?;
        let here = page
            .events
            .iter()
            .filter(|e| e.channel_id.as_deref() == Some(world.channel_id.as_str()));
        let mut found: Vec<EventHere> = here.filter_map(|e| EventHere::of(e, now)).collect();
        found.sort_by_key(|e| (!e.now, e.starts));
        found.into_iter().next()
    }

    pub fn open_events(&mut self, now: i64) -> Vec<Command> {
        let events = &mut self.social.events;
        events.stale = true;
        events.asking = None;
        events.asked_at = 0;
        self.events_due(now)
    }

    pub(super) fn events_due(&mut self, now: i64) -> Vec<Command> {
        let server = self.selected_server.clone();
        if !self.is_panel_open(Panel::Events) && !self.world_of_this_server() {
            // Nobody tells of changes in a channel this person cannot see yet.
            self.social.events.stale = true;
            return vec![];
        }
        let events = &mut self.social.events;
        if events.server != server {
            *events = Events {
                server,
                scope: events.scope,
                ..Events::of_another_account()
            };
        }
        let since = now - events.asked_at;
        let look = events.stale && since >= LOOK_MS;
        let again = events.list.error.is_some() && since >= RETRY_MS;
        if events.list.loading || !look && !again {
            return vec![];
        }
        events.asked_at = now;
        self.read_events(None)
    }

    fn read_events(&mut self, change: Option<EventChange>) -> Vec<Command> {
        if self.conn != Some(ConnState::Online) {
            return vec![];
        }
        let server_id = self.selected_server.clone();
        let events = &self.social.events;
        if server_id.is_none() && events.scope != EventScope::Everywhere {
            return vec![];
        }
        let generation = self.social.next();
        let events = &mut self.social.events;
        if !events.list.ask(generation, change.is_some()) {
            return vec![];
        }
        events.stale = false;
        s(Cmd::Events {
            generation,
            server_id: server_id.unwrap_or_default(),
            scope: events.scope,
            people_of: events.unfolded.clone(),
            change,
        })
    }

    pub(crate) fn events_changed(&mut self) {
        self.social.events.stale = true;
    }

    /// Somebody invited this person to an event.
    pub(crate) fn event_invited(&mut self) {
        self.social.events.stale = true;
        self.say(Msg::EventInvited);
    }

    pub fn show_events(&mut self, scope: EventScope) -> Vec<Command> {
        let events = &mut self.social.events;
        if events.changing() {
            return vec![];
        }
        events.scope = scope;
        events.list = Listing::default();
        events.unfolded = None;
        events.asking = None;
        self.read_events(None)
    }

    /// Who answered, or no longer.
    pub fn unfold_event(&mut self, of: EventRef) -> Vec<Command> {
        let events = &mut self.social.events;
        if events.changing() {
            return vec![];
        }
        if events.unfolded.as_ref() == Some(&of) {
            events.unfolded = None;
            return vec![];
        }
        events.unfolded = Some(of);
        self.read_events(None)
    }

    /// The server decides; this only keeps buttons that cannot work off the screen.
    pub fn may_plan_events(&self, for_channel: bool) -> bool {
        self.may(MANAGE_SERVER)
            || for_channel && self.channel_on_screen().is_some() && self.may(MANAGE_CHANNELS)
    }

    pub fn may_manage_event(&self, event: &ServerEvent) -> bool {
        let here = self.selected_server.as_ref() == Some(&event.server_id);
        here && (self.may(MANAGE_SERVER) || event.channel_id.is_some() && self.may(MANAGE_CHANNELS))
    }

    pub fn write_event(&mut self, writing: Option<EventWriting>) {
        let server_wide = self.may_plan_events(false);
        let events = &mut self.social.events;
        let mut fill = <[String; 6]>::default();
        fill[5] = TIMES.to_string();
        events.repeat = None;
        events.refused = None;
        events.asking = None;
        events.only_here = !server_wide;
        if let Some(EventWriting::Edit(of)) = &writing {
            let Some(event) = events.event(of).cloned() else {
                return;
            };
            events.repeat = event.recurrence_freq;
            fill = [
                event.title,
                event.description.unwrap_or_default(),
                event.location.unwrap_or_default(),
                typed(&event.starts_at),
                event.ends_at.as_deref().map(typed).unwrap_or_default(),
                event.recurrence_count.unwrap_or(TIMES).to_string(),
            ];
        }
        events.writing = writing;
        events.fill = Some(fill);
    }

    pub fn event_only_here(&mut self, only: bool) {
        if self.may_plan_events(only) {
            self.social.events.only_here = only;
        }
    }

    /// The texts of the fields, in the order of `Events::fill`.
    pub fn submit_event(&mut self, texts: [&str; 6], now: i64) -> Vec<Command> {
        if self.social.events.changing() {
            return vec![];
        }
        let [title, about, place, start, end, times] = texts.map(str::trim);
        let repeat = self.social.events.repeat;
        let times = times.parse().ok().filter(|n| EVENT_TIMES.contains(n));
        let (from, to) = (time(start), time(end));
        let wrong = if title.is_empty() {
            Some(i18n::t(Msg::EventTitleNeeded).to_string())
        } else if from.is_none() || to.is_none() && !end.is_empty() {
            let example = when(now + 3_600_000);
            Some(i18n::tf(Msg::LaterTimeFormat, &[("example", &example)]))
        } else if to.is_some() && to <= from {
            Some(i18n::t(Msg::EventEndWrong).into())
        } else if repeat.is_some() && times.is_none() {
            Some(i18n::t(Msg::EventTimesWrong).into())
        } else {
            None
        };
        self.social.events.refused = wrong;
        let (None, Some(from)) = (&self.social.events.refused, from) else {
            return vec![];
        };
        let draft = EventDraft {
            title: title.into(),
            description: about.into(),
            location: place.into(),
            starts_at: rfc3339(from),
            ends_at: to.map(rfc3339),
            repeat: repeat.zip(times),
        };
        let change = match (&self.social.events.writing, &self.selected_server) {
            (Some(EventWriting::Edit(of)), _) => {
                let of = of.clone();
                EventChange::Edit { of, draft }
            }
            (Some(EventWriting::New), Some(server)) => EventChange::Create {
                server_id: server.clone(),
                channel_id: (self.channel_on_screen())
                    .filter(|_| self.social.events.only_here)
                    .map(str::to_string),
                draft,
            },
            _ => return vec![],
        };
        self.read_events(Some(change))
    }

    pub fn invite_to_event(&mut self, username: &str) -> Vec<Command> {
        let username = username.trim().trim_start_matches('@').to_string();
        let Some(EventWriting::Invite(of)) = &self.social.events.writing else {
            return vec![];
        };
        if username.is_empty() {
            return vec![];
        }
        let of = of.clone();
        self.change_event(EventChange::Invite { of, username })
    }

    pub fn change_event(&mut self, change: EventChange) -> Vec<Command> {
        let commands = self.read_events(Some(change));
        if !commands.is_empty() {
            self.social.events.refused = None;
        }
        commands
    }

    pub fn ask_event_delete(&mut self, of: Option<EventRef>) {
        self.social.events.asking = of;
    }

    pub fn delete_event(&mut self) -> Vec<Command> {
        let Some(of) = self.social.events.asking.clone() else {
            return vec![];
        };
        let commands = self.change_event(EventChange::Delete(of));
        // The question stays while another change is on its way.
        if !commands.is_empty() {
            self.social.events.asking = None;
        }
        commands
    }

    pub(super) fn apply_events(
        &mut self,
        generation: u64,
        change: Option<EventChange>,
        made: Result<bool, String>,
        result: Result<EventPage, String>,
    ) {
        let events = &mut self.social.events;
        if !events.list.answer(generation, result) {
            return;
        }
        let Some(change) = change else { return };
        let written = matches!(
            change,
            EventChange::Create { .. } | EventChange::Edit { .. } | EventChange::Invite { .. }
        );
        match made {
            Err(why) if written => events.refused = Some(why),
            Err(why) => self.inbox.notice = Some(why),
            Ok(new) => {
                if written {
                    events.writing = None;
                    events.fill = Some(Default::default());
                }
                if let EventChange::Invite { username, .. } = change {
                    let said = if new {
                        Msg::EventInviteSent
                    } else {
                        Msg::EventInvitedBefore
                    };
                    self.inbox.notice = Some(i18n::tf(said, &[("name", &username)]));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::social::Event;

    const NOW: i64 = 1_800_000_000_000;

    fn open(bits: u64) -> AppState {
        let mut s = AppState::default();
        s.me = Some(serde_json::from_value(json!({"_id": "u1", "username": "u1"})).unwrap());
        s.conn = Some(ConnState::Online);
        s.selected_server = Some("s1".into());
        s.selected_channel = Some("c1".into());
        let server_id = "s1".to_string();
        let bits = Some(bits);
        s.social.permissions_asked = Some(server_id.clone());
        s.apply_social(Event::Permissions { server_id, bits });
        s.toggle_panel(Panel::Events);
        let (generation, _) = asked(&s.open_events(NOW)).unwrap();
        answer(&mut s, generation, None, Ok(false));
        s
    }

    fn at_ms(text: &str) -> i64 {
        utc(text).unwrap().timestamp_millis()
    }

    fn in_channel(id: &str, channel: &str, starts: &str, ends: Option<&str>) -> ServerEvent {
        serde_json::from_value(
            json!({"id": id, "server_id": "s1", "title": format!("{id} gecesi"),
            "channel_id": channel, "starts_at": starts, "ends_at": ends}),
        )
        .unwrap()
    }

    #[test]
    fn an_event_is_told_in_its_world_while_it_is_on_and_a_day_before() {
        let now = at_ms("2027-01-31T18:30:00Z");
        let on = in_channel(
            "on",
            "v1",
            "2027-01-31T18:00:00Z",
            Some("2027-01-31T20:00:00Z"),
        );
        let here = EventHere::of(&on, now).unwrap();
        assert!(here.now && here.title == "on gecesi");
        let soon = in_channel("soon", "v1", "2027-02-01T09:00:00Z", None);
        assert!(!EventHere::of(&soon, now).unwrap().now);
        let far = in_channel("far", "v1", "2027-02-03T09:00:00Z", None);
        assert_eq!(EventHere::of(&far, now), None, "more than a day ahead");
        let over = in_channel(
            "over",
            "v1",
            "2027-01-31T15:00:00Z",
            Some("2027-01-31T16:00:00Z"),
        );
        assert_eq!(EventHere::of(&over, now), None);
        // Without an end it is taken to last two hours.
        let open = in_channel("open", "v1", "2027-01-31T17:00:00Z", None);
        assert!(EventHere::of(&open, now).unwrap().now);
        assert_eq!(EventHere::of(&open, at_ms("2027-01-31T19:30:00Z")), None);
        // A repeated one is told by the time still to come.
        let mut weekly = in_channel(
            "weekly",
            "v1",
            "2027-01-03T18:00:00Z",
            Some("2027-01-03T19:00:00Z"),
        );
        weekly.next_occurrence_at = Some("2027-01-31T18:00:00Z".into());
        assert!(EventHere::of(&weekly, now).unwrap().now);
    }

    #[test]
    fn the_world_of_a_voice_channel_reads_its_events_and_tells_only_its_own() {
        let mut s = AppState::default();
        s.me = Some(serde_json::from_value(json!({"_id": "u1", "username": "u1"})).unwrap());
        s.conn = Some(ConnState::Online);
        s.selected_server = Some("s1".into());
        let channels = json!([
            {"_id": "c1", "serverId": "s1", "name": "genel"},
            {"_id": "v1", "serverId": "s1", "name": "lobi", "type": "voice"}
        ]);
        s.channels
            .insert("s1".into(), serde_json::from_value(channels).unwrap());
        assert!(asked(&s.events_due(NOW)).is_none(), "nothing asks for them");
        let me = crate::world::AvatarState {
            user_id: "u1".into(),
            name: "U1".into(),
            look: Default::default(),
            emote: bridge_game_core::avatar::Emote::None,
            at: bridge_game_core::kit::Vec2::new(0.0, 0.0),
            sequence: 0,
        };
        s.world = crate::world::WorldUi::new(
            "v1".into(),
            "u1".into(),
            1,
            false,
            vec![me],
            Default::default(),
        );
        let (generation, _) = asked(&s.events_due(NOW)).expect("the world asks for the events");
        let now = at_ms("2027-01-31T18:30:00Z");
        s.apply_social(Event::Events {
            generation,
            change: None,
            made: Ok(false),
            result: Ok(EventPage {
                events: vec![
                    in_channel("elsewhere", "c1", "2027-01-31T18:00:00Z", None),
                    in_channel("later", "v1", "2027-02-01T08:00:00Z", None),
                    in_channel("here", "v1", "2027-01-31T18:00:00Z", None),
                ],
                people: None,
            }),
        });
        let here = s.event_here(now).unwrap();
        assert_eq!(
            here.title, "here gecesi",
            "the one under way comes first, and only of this channel"
        );
        let line = crate::world_ui::event_line(crate::i18n::Locale::En, &here);
        assert_eq!(line, "Now here: here gecesi");
    }

    fn event() -> ServerEvent {
        serde_json::from_value(json!({"id": "e1", "server_id": "s1", "title": "Turnuva",
            "description": "Getir", "starts_at": "2027-01-31T18:00:00.000Z",
            "ends_at": "2027-01-31T20:00:00.000Z", "recurrence_freq": "monthly",
            "recurrence_count": 4, "recurrence_skips": [1, 3]}))
        .unwrap()
    }

    fn asked(commands: &[Command]) -> Option<(u64, Option<EventChange>)> {
        commands.iter().find_map(|c| match c {
            Command::Social(Cmd::Events {
                generation, change, ..
            }) => Some((*generation, change.clone())),
            _ => None,
        })
    }

    fn answer(
        s: &mut AppState,
        generation: u64,
        change: Option<EventChange>,
        made: Result<bool, String>,
    ) {
        s.apply_social(Event::Events {
            generation,
            change,
            made,
            result: Ok(EventPage {
                events: vec![event()],
                people: None,
            }),
        });
    }

    #[test]
    fn dates_are_counted_as_the_server_counts_them() {
        let dates = skipped(&event(), 0);
        // 31 January and a month later, and three months later.
        let expected = ["2027-02-28T18:00:00.000Z", "2027-04-30T18:00:00.000Z"];
        assert_eq!(dates, expected);
        let after = utc("2027-03-01T00:00:00Z").unwrap().timestamp_millis();
        assert_eq!(skipped(&event(), after), expected[1..]);
    }

    #[test]
    fn what_is_wrong_in_the_form_is_said_and_not_sent() {
        let mut s = open(MANAGE_SERVER);
        s.write_event(Some(EventWriting::New));
        let (start, end) = (when(NOW), when(NOW + 7_200_000));
        let mut refused = |texts: [&str; 6]| {
            assert!(s.submit_event(texts, NOW).is_empty());
            s.social.events.refused.clone().unwrap()
        };
        let title = refused([" ", "", "", &start, "", "4"]);
        assert_eq!(title, i18n::t(Msg::EventTitleNeeded));
        assert!(refused(["a", "", "", "yarın", "", "4"]).contains("20"));
        assert!(refused(["a", "", "", &start, "akşam", "4"]).contains("20"));
        let before = refused(["a", "", "", &end, &start, "4"]);
        assert_eq!(before, i18n::t(Msg::EventEndWrong));
        s.social.events.repeat = Some(Repeat::Weekly);
        assert!(
            s.submit_event(["a", "", "", &start, "", "1"], NOW)
                .is_empty()
        );
        let sent = s.submit_event(["a", "", "", &start, &end, "6"], NOW);
        let Some((generation, Some(change))) = asked(&sent) else {
            panic!("{sent:?}");
        };
        let EventChange::Create {
            channel_id, draft, ..
        } = &change
        else {
            panic!("{change:?}");
        };
        assert_eq!(
            (channel_id, draft.repeat),
            (&None, Some((Repeat::Weekly, 6)))
        );
        answer(&mut s, generation, Some(change), Err("dolu".into()));
        assert_eq!(s.social.events.refused.as_deref(), Some("dolu"));
        assert!(s.social.events.writing.is_some(), "it can be sent again");
    }

    #[test]
    fn the_form_of_an_edited_event_is_filled_as_it_reads_it_back_in_every_language() {
        // The shown form of a date is the language's (31.01.2027 in Turkish); the form takes only its own.
        let start = "2027-01-31T18:00:00.000Z";
        assert_eq!(time(&typed(start)), Some(at_ms(start)));
        assert_eq!(typed("not a time"), "not a time");
    }

    #[test]
    fn editing_starts_with_what_is_there() {
        let mut s = open(MANAGE_SERVER);
        s.write_event(Some(EventWriting::Edit(event_ref(&event()))));
        let fill = s.social.events.fill.clone().unwrap();
        let texts = [&fill[0], &fill[1], &fill[2], &fill[3], &fill[4], &fill[5]];
        let sent = s.submit_event(texts.map(String::as_str), NOW);
        let Some((_, Some(EventChange::Edit { draft, .. }))) = asked(&sent) else {
            panic!("{sent:?}");
        };
        assert_eq!(draft.starts_at, event().starts_at);
        assert_eq!(draft.ends_at, event().ends_at);
        assert_eq!(draft.repeat, Some((Repeat::Monthly, 4)));
    }

    #[test]
    fn who_manages_channels_plans_only_for_one() {
        let mut s = open(MANAGE_CHANNELS);
        assert!(s.may_plan_events(true) && !s.may_plan_events(false));
        assert!(!s.may_manage_event(&event()), "it is for the whole server");
        s.write_event(Some(EventWriting::New));
        s.event_only_here(false);
        let sent = s.submit_event(["a", "", "", &when(NOW), "", ""], NOW);
        let Some((_, Some(EventChange::Create { channel_id, .. }))) = asked(&sent) else {
            panic!("{sent:?}");
        };
        assert_eq!(channel_id.as_deref(), Some("c1"));
    }

    #[test]
    fn a_list_that_failed_is_asked_for_again() {
        let mut s = open(0);
        s.events_changed();
        let (generation, _) = asked(&s.events_due(NOW + 5_000)).unwrap();
        s.apply_social(Event::Events {
            generation,
            change: None,
            made: Ok(false),
            result: Err("çok sık".into()),
        });
        assert!(s.events_due(NOW + 9_000).is_empty());
        assert!(asked(&s.events_due(NOW + 36_000)).is_some());
    }

    #[test]
    fn a_change_elsewhere_is_read_and_an_old_answer_is_dropped() {
        let mut s = open(0);
        assert!(s.events_due(NOW + 60_000).is_empty());
        s.events_changed();
        assert!(s.events_due(NOW + 1_000).is_empty(), "not for each of many");
        let (old, _) = asked(&s.events_due(NOW + 5_000)).unwrap();
        s.selected_server = Some("s2".into());
        s.events_due(NOW + 5_000);
        answer(&mut s, old, None, Ok(false));
        assert!(s.social.events.list.items.is_none());
        s.event_invited();
        assert_eq!(s.inbox.notice.as_deref(), Some(i18n::t(Msg::EventInvited)));
    }
}
