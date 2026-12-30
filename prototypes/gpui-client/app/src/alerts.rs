//! What is worth a notice of the operating system while the window is not in front: a call that
//! rings, a mention, a reply, a private message. The server has already left out what was muted.
//! A notice says who and where, never what was written: others may see the screen.

use std::path::PathBuf;

use bridge_net::messaging::MessagingEvent;
use bridge_shell::notify::Notice;
use serde_json::{Value, json};

use crate::calls::Phase;
use crate::i18n::{self, Msg};
use crate::messaging::{self, ConvKey};
use crate::state::{AppState, Command};

const CALL: &str = "call";
/// More than these at once say nothing more.
const WAITING: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Alert {
    Show(Notice),
    Withdraw(String),
}

/// Somebody meant this person, in a channel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attention {
    channel_id: String,
    from: String,
    kind: Msg,
}

impl Attention {
    pub(crate) fn from_realtime(event: &str, payload: &Value) -> Option<Self> {
        let text = |key: &str| payload.get(key).and_then(Value::as_str);
        let kind = match event {
            "notification:mention" if text("reason") == Some("watch-word") => Msg::AlertWatchWord,
            "notification:mention" => Msg::AlertMention,
            "notification:reply" => Msg::AlertReply,
            "notification:thread_reply" => Msg::AlertThread,
            _ => return None,
        };
        Some(Self {
            channel_id: text("channelId").filter(|id| !id.is_empty())?.into(),
            from: text("fromUser").unwrap_or_default().into(),
            kind,
        })
    }
}

#[derive(Debug, Default)]
pub struct Alerts {
    waiting: Vec<Alert>,
    /// Turned off on this computer.
    off: bool,
    file: Option<PathBuf>,
    /// The call that a notice was made for.
    ringing: Option<u64>,
    /// Quiet hours on this computer (D10-23-02): from this hour until that one, no notice and no sound. The same
    /// hour twice is the whole day.
    pub(crate) quiet: Option<(u8, u8)>,
}

/// The hour of the day where this computer is.
pub(crate) fn local_hour() -> u8 {
    use chrono::Timelike;
    chrono::Local::now().hour() as u8
}

impl Alerts {
    pub(crate) fn of_another_account(self) -> Self {
        Alerts {
            waiting: vec![],
            ringing: None,
            ..self
        }
    }

    pub fn on(&self) -> bool {
        !self.off
    }

    /// Whether `hour` is in the quiet hours.
    pub fn quiet_at(&self, hour: u8) -> bool {
        match self.quiet {
            None => false,
            Some((from, to)) if from == to => true,
            Some((from, to)) if from < to => hour >= from && hour < to,
            Some((from, to)) => hour >= from || hour < to,
        }
    }

    fn push(&mut self, alert: Alert) {
        if self.waiting.len() < WAITING {
            self.waiting.push(alert);
        }
    }
}

impl AppState {
    fn alert(&mut self, tag: String, title: String, body: String) {
        if self.alerts.off || self.own_presence() == "dnd" || self.alerts.quiet_at(local_hour()) {
            return;
        }
        self.alerts.push(Alert::Show(Notice {
            urgent: tag == CALL,
            tag,
            title,
            body,
        }));
    }

    /// What came since the last time. The window decides whether it is shown.
    pub fn take_alerts(&mut self) -> Vec<Alert> {
        std::mem::take(&mut self.alerts.waiting)
    }

    pub(crate) fn alert_attention(&mut self, attention: Attention) {
        let Attention {
            channel_id,
            from,
            kind,
        } = attention;
        let place = self.channel(&channel_id).map(|c| format!("#{}", c.name));
        let title = i18n::tf(kind, &[("name", &from)]);
        let about = crate::cues::About::Channel(channel_id.clone());
        self.cue(crate::cues::CueKind::Mention, about, title.clone());
        self.alert(
            format!("channel:{channel_id}"),
            title,
            place.unwrap_or_default(),
        );
    }

    pub(crate) fn alert_message(&mut self, event: &messaging::Event) {
        let messaging::Event::Live(MessagingEvent::Dm(msg) | MessagingEvent::Group(msg)) = event
        else {
            return;
        };
        let mine = msg.author_id.is_none() || msg.author_id.as_deref() == self.me_id();
        let Some(key) = ConvKey::of(msg).filter(|_| !mine && self.me.is_some()) else {
            return;
        };
        let (tag, group) = match &key {
            ConvKey::Dm(id) => (format!("dm:{id}"), None),
            ConvKey::Group(id) => {
                let known = self.inbox.convs.iter().find(|c| c.key == key);
                (format!("gdm:{id}"), known.map(|c| c.title.clone()))
            }
        };
        let title = i18n::tf(Msg::AlertMessage, &[("name", &msg.author_name)]);
        let about = crate::cues::About::Conversation(key.clone());
        self.cue(crate::cues::CueKind::Message, about, title.clone());
        self.alert(tag, title, group.unwrap_or_default());
    }

    pub(crate) fn alert_call(&mut self) {
        let incoming = self.call.as_ref().filter(|c| c.phase == Phase::Incoming);
        let now = incoming.map(|call| {
            let group = call.group.as_ref().map(|group| group.name.clone());
            (call.number, call.name.clone(), group)
        });
        if self.alerts.ringing == now.as_ref().map(|(number, ..)| *number) {
            return;
        }
        match now {
            Some((number, name, group)) => {
                self.alerts.ringing = Some(number);
                let title = i18n::tf(Msg::CallIncoming, &[("name", &name)]);
                self.alert(CALL.into(), title, group.unwrap_or_default());
            }
            None => {
                self.alerts.ringing = None;
                self.alerts.push(Alert::Withdraw(CALL.into()));
            }
        }
    }

    /// The notice with this tag was clicked. The window is in front already.
    pub fn open_alert(&mut self, tag: &str) -> Vec<Command> {
        match tag.split_once(':') {
            Some(("channel", id)) => {
                let link = bridge_shell::deeplink::DeepLink::Channel { id: id.into() };
                self.offer_deep_link(&link)
            }
            Some(("dm", id)) => self.select_conversation(&ConvKey::Dm(id.into())),
            Some(("gdm", id)) => self.select_conversation(&ConvKey::Group(id.into())),
            // The call is on screen wherever one is.
            _ => vec![],
        }
    }

    /// Read what was chosen on this computer, and keep it there.
    pub fn keep_alerts_in(&mut self, file: PathBuf) {
        let kept = crate::kept::settings(&file);
        self.alerts.off = kept
            .as_ref()
            .is_some_and(|kept| kept["systemNotices"] == false);
        let hour = |key: &str| {
            let kept = kept.as_ref()?;
            let (h, m) = kept[key].as_str()?.split_once(':')?;
            let h = h.parse::<u8>().ok().filter(|h| *h < 24)?;
            (m.len() == 2 && m.parse::<u8>().is_ok_and(|m| m < 60)).then_some(h)
        };
        self.alerts.quiet = hour("quietFrom").zip(hour("quietTo"));
        self.alerts.file = Some(file);
    }

    /// Quiet hours on or off; on, from 22 until 8 or as they were.
    pub fn toggle_quiet_hours(&mut self) {
        self.alerts.quiet = match self.alerts.quiet {
            Some(_) => None,
            None => Some((22, 8)),
        };
        self.keep_alerts();
    }

    /// The first (`from`) or the last hour, an hour earlier or later.
    pub fn shift_quiet_hours(&mut self, from: bool, later: bool) {
        let Some((start, end)) = self.alerts.quiet.as_mut() else {
            return;
        };
        let hour = if from { start } else { end };
        *hour = if later {
            (*hour + 1) % 24
        } else {
            (*hour + 23) % 24
        };
        self.keep_alerts();
    }

    pub fn toggle_alerts(&mut self) {
        self.alerts.off = !self.alerts.off;
        self.alerts.waiting.clear();
        self.keep_alerts();
    }

    fn keep_alerts(&mut self) {
        let Some(file) = &self.alerts.file else {
            return;
        };
        let mut kept = json!({ "systemNotices": self.alerts.on() });
        if let Some((from, to)) = self.alerts.quiet {
            kept["quietFrom"] = json!(format!("{from:02}:00"));
            kept["quietTo"] = json!(format!("{to:02}:00"));
        }
        let kept = kept.to_string();
        if let Err(why) = bridge_shell::fsutil::write_atomic(file, kept.as_bytes()) {
            eprintln!("the choice about notices could not be kept: {why}");
            self.inbox.notice = Some(i18n::t(Msg::ActionFailed).into());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calls;
    use crate::state::NetEvent;

    fn open() -> AppState {
        let me = json!({"_id": "u1", "username": "ben"});
        let mut state = AppState::default();
        state.me = Some(serde_json::from_value(me).unwrap());
        state
    }

    fn shown(s: &mut AppState) -> Vec<(String, String)> {
        let alerts = s.take_alerts().into_iter();
        let notice = alerts.map(|alert| match alert {
            Alert::Show(notice) => (notice.tag, format!("{} {}", notice.title, notice.body)),
            Alert::Withdraw(tag) => (tag, "withdrawn".into()),
        });
        notice.collect()
    }

    fn dm(from: &str) -> NetEvent {
        let msg = json!({"_id": "m1", "dmId": "d1", "userId": from, "displayName": "Ayşe",
            "content": "gizli", "createdAt": 1});
        let live = bridge_net::messaging::classify("dm:message", &msg).unwrap();
        NetEvent::Messaging(messaging::Event::Live(live))
    }

    fn call(phase: Phase) -> NetEvent {
        NetEvent::Call(calls::Event::Now(Some(calls::Call {
            number: 3,
            user_id: "u2".into(),
            name: "Ayşe".into(),
            incoming: true,
            video: false,
            phase,
            showing: None,
            group: None,
        })))
    }

    #[test]
    fn a_private_message_names_the_sender_and_not_the_text() {
        let mut s = open();
        s.apply(dm("u1"));
        assert!(shown(&mut s).is_empty(), "one's own");
        s.apply(dm("u2"));
        let notices = shown(&mut s);
        assert_eq!(notices[0].0, "dm:d1");
        assert!(notices[0].1.contains("Ayşe") && !notices[0].1.contains("gizli"));
    }

    #[test]
    fn a_ringing_call_is_shown_once_and_withdrawn_when_it_is_answered() {
        let mut s = open();
        s.apply(call(Phase::Incoming));
        s.apply(call(Phase::Incoming));
        assert_eq!(shown(&mut s).len(), 1);
        s.apply(call(Phase::Connecting));
        s.apply(call(Phase::Active));
        assert_eq!(shown(&mut s), [("call".into(), "withdrawn".into())]);
    }

    #[test]
    fn a_mention_leads_to_its_channel() {
        let mut s = open();
        let payload = json!({"channelId": "c1", "fromUser": "Ayşe", "preview": "gizli"});
        let attention = Attention::from_realtime("notification:mention", &payload).unwrap();
        s.apply(NetEvent::Attention(attention));
        let notices = shown(&mut s);
        assert_eq!(notices[0].0, "channel:c1");
        assert!(!notices[0].1.contains("gizli"));
        assert!(Attention::from_realtime("notification:mention", &json!({})).is_none());
        assert!(Attention::from_realtime("message:new", &payload).is_none());
    }

    #[test]
    fn nothing_is_shown_when_it_is_turned_off_or_the_person_is_not_to_be_disturbed() {
        let dir = std::env::temp_dir().join(format!("bridge-alerts-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("notices.json");
        let mut s = open();
        s.keep_alerts_in(file.clone());
        assert!(s.alerts.on());
        s.toggle_alerts();
        s.apply(dm("u2"));
        assert!(shown(&mut s).is_empty());
        let mut later = open();
        later.keep_alerts_in(file);
        assert!(!later.alerts.on(), "kept");
        later.toggle_alerts();
        let me = later.me.as_mut().unwrap();
        me.extra.insert("presenceStatus".into(), "dnd".into());
        later.apply(dm("u2"));
        assert!(shown(&mut later).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn quiet_hours_cover_their_hours_also_past_midnight_and_are_kept() {
        let mut s = open();
        assert!(!s.alerts.quiet_at(3), "off unless chosen");
        s.alerts.quiet = Some((22, 8));
        assert!([22, 23, 0, 3, 7].iter().all(|h| s.alerts.quiet_at(*h)));
        assert!([8, 12, 21].iter().all(|h| !s.alerts.quiet_at(*h)));
        s.alerts.quiet = Some((9, 17));
        assert!(
            s.alerts.quiet_at(9)
                && s.alerts.quiet_at(16)
                && !s.alerts.quiet_at(17)
                && !s.alerts.quiet_at(8)
        );
        // The same hour twice is the whole day: nothing is shown, whatever the hour.
        s.alerts.quiet = Some((4, 4));
        assert!((0..24).all(|h| s.alerts.quiet_at(h)));
        s.apply(dm("u2"));
        assert!(shown(&mut s).is_empty());

        let dir = std::env::temp_dir().join(format!("bridge-quiet-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("notices.json");
        let mut s = open();
        s.keep_alerts_in(file.clone());
        s.toggle_quiet_hours();
        assert_eq!(s.alerts.quiet, Some((22, 8)));
        s.shift_quiet_hours(true, true);
        s.shift_quiet_hours(false, false);
        s.shift_quiet_hours(true, true);
        assert_eq!(s.alerts.quiet, Some((0, 7)), "past midnight both ways");
        s.toggle_alerts();
        let mut later = open();
        later.keep_alerts_in(file.clone());
        assert_eq!(later.alerts.quiet, Some((0, 7)));
        assert!(!later.alerts.on(), "the other choice is kept beside it");
        later.toggle_quiet_hours();
        assert_eq!(later.alerts.quiet, None);
        later.shift_quiet_hours(true, true);
        assert_eq!(later.alerts.quiet, None, "nothing to move while off");
        let mut again = open();
        again.keep_alerts_in(file.clone());
        assert_eq!(again.alerts.quiet, None);
        // A file of somebody's hand that is not right is no quiet hours.
        std::fs::write(&file, r#"{"quietFrom":"25:00","quietTo":"08:00"}"#).unwrap();
        again.keep_alerts_in(file);
        assert_eq!(again.alerts.quiet, None);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
