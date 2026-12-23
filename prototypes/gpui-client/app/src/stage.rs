//! Stage channels: a few speak, the others listen and may raise a hand. The server keeps who is
//! what (`server/socket/handlers/stage.ts`); the sound goes the way of a voice channel, and somebody
//! who listens opens no microphone.

use std::time::Duration;

use bridge_net::{ApiError, Realtime};
pub use bridge_net::{StagePerson as Person, StageRoom as Room};
use serde_json::{Value, json};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};

use crate::i18n::{Msg, t};
use crate::state::{AppState, Command, ConnState, NetEvent};

pub const TOPIC_MAX: usize = 200;
const WAIT: Duration = Duration::from_secs(10);
/// Percent of the microphone's level from which somebody is said to speak.
const SPEAKING: u8 = 4;

/// The stage this person is at.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Stage {
    pub channel_id: String,
    pub room: Room,
    /// The server let this person in; before that there is nothing to press.
    pub entered: bool,
    /// May choose who speaks, the topic, and whether it is live.
    pub manages: bool,
    pub busy: bool,
    pub refused: Option<String>,
    /// The topic is being written.
    pub writing: bool,
    /// The voice connection was made for somebody who speaks.
    speaking: bool,
    /// What the server was told last: muted, and speaking.
    told: Option<(bool, bool)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Act {
    Hand(bool),
    /// Oneself.
    Speak(bool),
    Promote(String),
    Demote(String),
    Topic(String),
    Live(bool),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Cmd {
    Enter(String),
    Leave(String),
    Act { channel_id: String, act: Act },
    Muted { channel_id: String, muted: bool },
    Speaking { channel_id: String, speaking: bool },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    Entered {
        channel_id: String,
        manages: bool,
    },
    Refused {
        channel_id: String,
        why: String,
    },
    /// An action was done or refused.
    Done {
        channel_id: String,
        refused: Option<String>,
    },
    Room(String, Room),
    Person {
        channel_id: String,
        user_id: String,
        now: Sign,
    },
    Topic(String, String),
    Live(String, bool),
}

/// What changed about one person.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sign {
    Hand(bool),
    Muted(bool),
    Speaking(bool),
}

/// The broadcasts of a stage.
pub(crate) fn from_realtime(event: &str, payload: &Value) -> Option<Event> {
    let event = event.strip_prefix("stage:")?;
    let text = |key: &str| payload.get(key)?.as_str().map(str::to_string);
    let flag = |key: &str| payload.get(key)?.as_bool();
    let channel_id = text("channelId")?;
    let sign = |now| {
        Some(Event::Person {
            channel_id: channel_id.clone(),
            user_id: text("userId")?,
            now,
        })
    };
    match event {
        "state" => {
            let room = serde_json::from_value(payload.clone()).ok()?;
            Some(Event::Room(channel_id, room))
        }
        "handRaise" => sign(Sign::Hand(flag("raised")?)),
        "muteUpdate" => sign(Sign::Muted(flag("muted")?)),
        "speaking" => sign(Sign::Speaking(flag("speaking")?)),
        "topicUpdate" => Some(Event::Topic(channel_id, text("topic")?)),
        "liveUpdate" => Some(Event::Live(channel_id, flag("live")?)),
        _ => None,
    }
}

impl AppState {
    fn is_stage(&self, channel_id: &str) -> bool {
        self.channel(channel_id).is_some_and(|c| c.kind == "stage")
    }

    /// `None` when this is no stage.
    pub(crate) fn enter_stage(&mut self, channel_id: &str) -> Option<Vec<Command>> {
        if !self.is_stage(channel_id) {
            return None;
        }
        if let Some(here) = self.stage.as_ref().filter(|s| s.channel_id == channel_id) {
            // The sound failed, not the stage.
            if here.entered {
                let listen = !here.speaking;
                return Some(self.start_voice(channel_id, listen));
            }
            if here.busy {
                return Some(vec![]);
            }
        }
        let mut commands = self.leave_voice();
        self.stage = Some(Stage {
            channel_id: channel_id.into(),
            busy: true,
            ..Stage::default()
        });
        commands.push(Command::Stage(Cmd::Enter(channel_id.into())));
        Some(commands)
    }

    /// The voice connection is left by the caller.
    pub(crate) fn leave_stage(&mut self) -> Option<Command> {
        let stage = self.stage.take()?;
        Some(Command::Stage(Cmd::Leave(stage.channel_id)))
    }

    /// The server forgets who was there when the connection is lost.
    pub(crate) fn stage_connection(&mut self, state: ConnState) -> Vec<Command> {
        let Some(stage) = &mut self.stage else {
            return vec![];
        };
        match state {
            ConnState::Online if !stage.entered => {
                stage.busy = true;
                stage.refused = None;
                vec![Command::Stage(Cmd::Enter(stage.channel_id.clone()))]
            }
            ConnState::Reconnecting | ConnState::Offline if stage.entered => {
                *stage = Stage {
                    channel_id: std::mem::take(&mut stage.channel_id),
                    busy: true,
                    ..Stage::default()
                };
                self.end_voice()
            }
            _ => vec![],
        }
    }

    /// `None` when this person is at no stage, or not let in yet.
    pub fn speaks_on_stage(&self) -> Option<bool> {
        let stage = self.stage.as_ref().filter(|stage| stage.entered)?;
        Some(stage.room.speaks(self.me_id()?))
    }

    pub fn own_hand(&self) -> bool {
        let me = self.me_id();
        let room = self.stage.as_ref().map(|stage| &stage.room);
        let mut all = room.into_iter().flat_map(|r| &r.listeners);
        all.any(|p| Some(p.user_id.as_str()) == me && p.hand_raised)
    }

    pub fn act_on_stage(&mut self, act: Act) -> Vec<Command> {
        let online = self.conn == Some(ConnState::Online);
        let Some(stage) = self.stage.as_mut().filter(|s| online && s.entered) else {
            return vec![];
        };
        if stage.busy || !stage.manages && !matches!(act, Act::Hand(_) | Act::Speak(false)) {
            return vec![];
        }
        (stage.busy, stage.refused) = (true, None);
        vec![Command::Stage(Cmd::Act {
            channel_id: stage.channel_id.clone(),
            act,
        })]
    }

    pub(crate) fn apply_stage(&mut self, event: Event) -> Vec<Command> {
        let me = self.me_id().unwrap_or_default().to_string();
        let Some(stage) = &mut self.stage else {
            return vec![];
        };
        let of = match &event {
            Event::Room(id, _) | Event::Topic(id, _) | Event::Live(id, _) => id,
            Event::Entered { channel_id, .. }
            | Event::Refused { channel_id, .. }
            | Event::Done { channel_id, .. }
            | Event::Person { channel_id, .. } => channel_id,
        };
        if *of != stage.channel_id {
            return vec![];
        }
        match event {
            Event::Entered { manages, .. } => {
                (stage.entered, stage.manages, stage.busy) = (true, manages, false);
                stage.speaking = false;
                let channel = stage.channel_id.clone();
                return self.start_voice(&channel, true);
            }
            Event::Refused { why, .. } => {
                (stage.busy, stage.entered) = (false, false);
                stage.refused = Some(why);
            }
            Event::Done { refused, .. } => (stage.busy, stage.refused) = (false, refused),
            Event::Room(_, room) => {
                stage.room = room;
                return self.stage_role(&me);
            }
            Event::Person { user_id, now, .. } => {
                if let Some(person) = stage.room.person(&user_id) {
                    match now {
                        Sign::Hand(raised) => person.hand_raised = raised,
                        Sign::Muted(muted) => {
                            person.muted = muted;
                            person.speaking &= !muted;
                        }
                        Sign::Speaking(speaking) => person.speaking = speaking,
                    }
                }
            }
            Event::Topic(_, topic) => {
                stage.room.topic = topic;
                stage.writing = false;
            }
            Event::Live(_, live) => stage.room.live = live,
        }
        vec![]
    }

    /// Somebody who became a speaker connects again with a microphone, muted at first: others
    /// decided it. Who no longer is one connects again without.
    fn stage_role(&mut self, me: &str) -> Vec<Command> {
        let Some(stage) = self.stage.as_mut().filter(|stage| stage.entered) else {
            return vec![];
        };
        let speaks = stage.room.speaks(me);
        if speaks == stage.speaking {
            return vec![];
        }
        (stage.speaking, stage.told) = (speaks, None);
        let channel = stage.channel_id.clone();
        let mut commands = vec![];
        if speaks {
            self.voice_prefs.muted = true;
            commands = self.prefs_changed();
        }
        let said = if speaks {
            Msg::StageYouSpeak
        } else {
            Msg::StageYouListen
        };
        self.inbox.notice = Some(t(said).into());
        commands.extend(self.start_voice(&channel, !speaks));
        commands
    }

    /// Others see who is muted and who speaks.
    pub(crate) fn tell_stage(&mut self) -> Vec<Command> {
        let muted = self.voice_prefs.muted || self.voice_prefs.deafened;
        let levels = &self.audio_levels;
        let speaking = !muted && levels.transmitting && levels.mic >= SPEAKING;
        let Some(stage) = self.stage.as_mut().filter(|s| s.entered && s.speaking) else {
            return vec![];
        };
        let told = stage.told.replace((muted, speaking));
        let channel_id = &stage.channel_id;
        let mut commands = vec![];
        if told.is_none_or(|(was, _)| was != muted) {
            commands.push(Command::Stage(Cmd::Muted {
                channel_id: channel_id.clone(),
                muted,
            }));
        }
        // Who is muted does not speak: the server knows.
        if !muted && told.map_or(speaking, |(_, was)| was != speaking) {
            commands.push(Command::Stage(Cmd::Speaking {
                channel_id: channel_id.clone(),
                speaking,
            }));
        }
        commands
    }
}

async fn ask(rt: &Realtime, event: &str, payload: Value) -> Result<Value, String> {
    let answer = rt.ask(event, payload, WAIT).await;
    let answer = answer.map_err(|e: ApiError| crate::backend::err_text(&e))?;
    if answer["ok"] == true {
        return Ok(answer);
    }
    let why = match answer["code"].as_str() {
        Some("STAGE_UNAVAILABLE") => Msg::StageUnavailable,
        Some("STAGE_ROLE_REJECTED") => Msg::StageRoleRefused,
        _ => Msg::StageRefused,
    };
    Err(t(why).into())
}

/// One after the other: leaving a stage must arrive before entering it again.
pub(crate) async fn run(
    rt: std::sync::Arc<Realtime>,
    mut commands: UnboundedReceiver<Cmd>,
    ev: UnboundedSender<NetEvent>,
) {
    let say = |event| {
        let _ = ev.send(NetEvent::Stage(event));
    };
    while let Some(cmd) = commands.recv().await {
        match cmd {
            Cmd::Enter(channel_id) => {
                let of = json!({ "channelId": channel_id });
                let entered = async {
                    let joined = ask(&rt, "stage:join", of.clone()).await?;
                    let role = json!({ "channelId": channel_id, "role": "listener" });
                    ask(&rt, "stage:setRole", role).await?;
                    Ok(joined["canManage"] == true)
                };
                match entered.await {
                    Ok(manages) => say(Event::Entered {
                        channel_id,
                        manages,
                    }),
                    Err(why) => {
                        let _ = ask(&rt, "stage:leave", of).await;
                        say(Event::Refused { channel_id, why });
                    }
                }
            }
            Cmd::Leave(channel_id) => {
                // Without an answer the server forgets this person with the connection.
                let _ = ask(&rt, "stage:leave", json!({ "channelId": channel_id })).await;
            }
            Cmd::Act { channel_id, act } => {
                let mut payload = json!({ "channelId": channel_id });
                let (event, key, value) = match act {
                    Act::Hand(raised) => ("stage:handRaise", "raised", json!(raised)),
                    Act::Speak(on) => {
                        let role = if on { "speaker" } else { "listener" };
                        ("stage:setRole", "role", json!(role))
                    }
                    Act::Promote(id) => ("stage:promote", "targetUserId", json!(id)),
                    Act::Demote(id) => ("stage:demote", "targetUserId", json!(id)),
                    Act::Topic(topic) => ("stage:setTopic", "topic", json!(topic)),
                    Act::Live(live) => ("stage:setLive", "live", json!(live)),
                };
                payload[key] = value;
                let refused = ask(&rt, event, payload).await.err();
                say(Event::Done {
                    channel_id,
                    refused,
                });
            }
            Cmd::Muted { channel_id, muted } => {
                let now = json!({ "channelId": channel_id, "muted": muted });
                let _ = rt.emit("stage:updateMute", now).await;
            }
            Cmd::Speaking {
                channel_id,
                speaking,
            } => {
                let now = json!({ "channelId": channel_id, "speaking": speaking });
                let _ = rt.emit("stage:speaking", now).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::AudioLevels;

    fn person(id: &str) -> Person {
        Person {
            user_id: id.into(),
            display_name: id.into(),
            ..Person::default()
        }
    }

    fn at_stage(manages: bool) -> AppState {
        let mut s = AppState::default();
        s.conn = Some(ConnState::Online);
        s.me = Some(serde_json::from_value(json!({"_id": "u1", "username": "u1"})).unwrap());
        let channel = json!({"_id": "st", "name": "st", "type": "stage"});
        let channel = serde_json::from_value(channel).unwrap();
        s.channels.insert("s1".into(), vec![channel]);
        s.stage = Some(Stage {
            channel_id: "st".into(),
            busy: true,
            ..Stage::default()
        });
        let commands = s.apply_stage(Event::Entered {
            channel_id: "st".into(),
            manages,
        });
        assert_eq!(listens(&commands), Some(true));
        room(&mut s, &[], &["u1", "u2"]);
        s
    }

    fn listens(commands: &[Command]) -> Option<bool> {
        commands.iter().find_map(|c| match c {
            Command::JoinVoice { listen, .. } => Some(*listen),
            _ => None,
        })
    }

    fn room(s: &mut AppState, speakers: &[&str], listeners: &[&str]) -> Vec<Command> {
        let people = |ids: &[&str]| ids.iter().map(|id| person(id)).collect();
        s.apply_stage(Event::Room(
            "st".into(),
            Room {
                speakers: people(speakers),
                listeners: people(listeners),
                ..Room::default()
            },
        ))
    }

    #[test]
    fn a_microphone_opens_only_for_a_speaker_and_muted() {
        let mut s = at_stage(false);
        assert_eq!(s.speaks_on_stage(), Some(false));
        assert!(!s.voice_prefs.muted);
        let commands = room(&mut s, &["u1"], &["u2"]);
        assert_eq!(listens(&commands), Some(false));
        assert!(s.voice_prefs.muted, "nobody else may open it");
        assert!(matches!(&commands[0], Command::VoicePrefs(p) if p.muted));
        assert!(room(&mut s, &["u1", "u2"], &[]).is_empty(), "no change");
        assert_eq!(listens(&room(&mut s, &[], &["u1", "u2"])), Some(true));
    }

    #[test]
    fn others_are_told_who_is_muted_and_who_speaks() {
        let mut s = at_stage(false);
        assert!(s.tell_stage().is_empty(), "a listener says nothing");
        room(&mut s, &["u1"], &[]);
        assert!(matches!(
            s.tell_stage()[..],
            [Command::Stage(Cmd::Muted { muted: true, .. })]
        ));
        s.voice_prefs.muted = false;
        s.audio_levels = AudioLevels {
            mic: 40,
            speaker: 0,
            transmitting: true,
        };
        assert!(matches!(
            s.tell_stage()[..],
            [
                Command::Stage(Cmd::Muted { muted: false, .. }),
                Command::Stage(Cmd::Speaking { speaking: true, .. })
            ]
        ));
        assert!(s.tell_stage().is_empty(), "once");
    }

    #[test]
    fn a_listener_raises_a_hand_and_only_a_manager_chooses() {
        let mut s = at_stage(false);
        assert!(s.act_on_stage(Act::Promote("u2".into())).is_empty());
        assert_eq!(s.act_on_stage(Act::Hand(true)).len(), 1);
        assert!(s.act_on_stage(Act::Hand(false)).is_empty(), "one at a time");
        s.apply_stage(Event::Done {
            channel_id: "st".into(),
            refused: None,
        });
        let raised = json!({"channelId": "st", "userId": "u1", "raised": true});
        s.apply_stage(from_realtime("stage:handRaise", &raised).unwrap());
        assert!(s.own_hand());

        let mut s = at_stage(true);
        assert_eq!(s.act_on_stage(Act::Promote("u2".into())).len(), 1);
        let other = json!({"channelId": "other", "live": true});
        s.apply_stage(from_realtime("stage:liveUpdate", &other).unwrap());
        assert!(!s.stage.unwrap().room.live, "of another stage");
    }

    #[test]
    fn a_lost_connection_enters_again_as_a_listener() {
        let mut s = at_stage(false);
        room(&mut s, &["u1"], &[]);
        let commands = s.stage_connection(ConnState::Reconnecting);
        assert!(matches!(commands[..], [Command::LeaveVoice]));
        assert_eq!(s.speaks_on_stage(), None);
        let commands = s.stage_connection(ConnState::Online);
        assert!(matches!(&commands[..], [Command::Stage(Cmd::Enter(id))] if id == "st"));
    }
}
