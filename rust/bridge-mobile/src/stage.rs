//! Stage channels on the phones (A8), as the desktop has them (`prototypes/gpui-client/app/src/stage.rs`): a few
//! speak, the others listen and may raise a hand; who may manage the stage makes people speakers or listeners, sets its
//! topic and says when it is live. The server keeps who is what (`server/socket/handlers/stage.ts`); the sound goes the
//! way of a voice call (`call.rs`), and a listener opens no microphone.
//!
//! Somebody made a speaker connects again with the microphone, muted at first, since another person decided it; somebody
//! made a listener connects again without. Others see who of the speakers is muted and who is speaking.

use std::time::{Duration, Instant};

use bridge_net::{Realtime, StagePerson, StageRoom};
use serde_json::{Value, json};

use crate::{Bridge, Changed, Trouble, bridge::Inner, call::CallEnd};

/// How long the server is waited for.
const WAIT: Duration = Duration::from_secs(10);
/// The longest topic the server keeps.
pub const STAGE_TOPIC_MAX: usize = 200;
/// From this loudness of the microphone (of 32767, the desktop's 4 per cent) a speaker is said to be speaking.
const LOUD: i32 = 1_311;
/// How long after the last loud moment a speaker still counts as speaking, so that a pause between words is no end.
const SPEAKING_FOR: Duration = Duration::from_millis(600);
/// Speaking is said only this long after unmuting: the server takes the two in any order, and refuses speaking while
/// it still thinks the microphone muted.
const AFTER_UNMUTING: Duration = Duration::from_millis(250);

/// Why an act on the stage, or going onto it, did not happen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum StageRefusal {
    /// Not let onto this stage.
    Unavailable,
    /// The role of this person could not be changed.
    RoleRefused,
    /// Anything else the server refused.
    Refused,
}

/// What the screen says once, when the role of this person changed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum StageSaid {
    /// A speaker now, the microphone muted.
    YouSpeak,
    YouListen,
}

/// What can be done on a stage. Who does not manage it may raise or lower a hand and step down from speaking.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum StageAct {
    Hand {
        raised: bool,
    },
    /// This person speaks, or listens again.
    Speak {
        on: bool,
    },
    Promote {
        user_id: String,
    },
    Demote {
        user_id: String,
    },
    Topic {
        topic: String,
    },
    Live {
        live: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct StagePersonView {
    pub user_id: String,
    pub name: String,
    pub muted: bool,
    pub hand_raised: bool,
    pub speaking: bool,
}

/// The stage this phone is at.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct StageView {
    pub server_id: String,
    pub channel_id: String,
    /// Let onto it; before that there is nothing to press.
    pub entered: bool,
    /// May choose who speaks, the topic, and whether it is live.
    pub manages: bool,
    /// An act waits for the server's answer.
    pub busy: bool,
    pub refused: Option<StageRefusal>,
    pub topic: String,
    pub live: bool,
    pub speakers: Vec<StagePersonView>,
    pub listeners: Vec<StagePersonView>,
    pub i_speak: bool,
    pub my_hand: bool,
    /// Said once, then forgotten.
    pub said: Option<StageSaid>,
}

#[derive(Debug, Default)]
pub(crate) struct StageHere {
    server_id: String,
    channel_id: String,
    room: StageRoom,
    entered: bool,
    manages: bool,
    busy: bool,
    refused: Option<StageRefusal>,
    /// The call was made for somebody who speaks.
    speaks: bool,
    said: Option<StageSaid>,
    /// What the server was told last: muted, and speaking.
    told: Option<(bool, bool)>,
    /// When the microphone was last loud.
    loud: Option<Instant>,
    /// When the server was last told the microphone is on.
    unmuted: Option<Instant>,
    /// What is told to the server goes out in the order it was decided: an unmuting before the speaking it allows.
    out: Option<tokio::sync::mpsc::UnboundedSender<(&'static str, Value)>>,
}

fn person(p: &StagePerson) -> StagePersonView {
    StagePersonView {
        user_id: p.user_id.clone(),
        name: p.display_name.clone(),
        muted: p.muted,
        hand_raised: p.hand_raised,
        speaking: p.speaking,
    }
}

fn refusal_of(answer: &Value) -> StageRefusal {
    match answer.get("code").and_then(Value::as_str) {
        Some("STAGE_UNAVAILABLE") => StageRefusal::Unavailable,
        Some("STAGE_ROLE_REJECTED") => StageRefusal::RoleRefused,
        _ => StageRefusal::Refused,
    }
}

/// What a person changed, from a broadcast of the stage (`stage:handRaise`, `stage:muteUpdate`, `stage:speaking`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Sign {
    Hand(bool),
    Muted(bool),
    Speaking(bool),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Heard {
    Room(StageRoom),
    Person(String, Sign),
    Topic(String),
    Live(bool),
}

/// The broadcasts of a stage, of the channel they name.
fn heard(event: &str, payload: &Value) -> Option<(String, Heard)> {
    let event = event.strip_prefix("stage:")?;
    let text = |key: &str| payload.get(key)?.as_str().map(str::to_string);
    let flag = |key: &str| payload.get(key)?.as_bool();
    let channel_id = text("channelId")?;
    let sign = |now| Some(Heard::Person(text("userId")?, now));
    let heard = match event {
        "state" => Heard::Room(serde_json::from_value(payload.clone()).ok()?),
        "handRaise" => sign(Sign::Hand(flag("raised")?))?,
        "muteUpdate" => sign(Sign::Muted(flag("muted")?))?,
        "speaking" => sign(Sign::Speaking(flag("speaking")?))?,
        "topicUpdate" => Heard::Topic(text("topic")?),
        "liveUpdate" => Heard::Live(flag("live")?),
        _ => return None,
    };
    Some((channel_id, heard))
}

impl StageHere {
    /// Applies a broadcast; `Some(speaks)` when this person's role changed, so that the call is made again.
    fn apply(&mut self, heard: Heard, me: &str) -> Option<bool> {
        match heard {
            Heard::Room(room) => {
                self.room = room;
                let speaks = self.room.speaks(me);
                if self.entered && speaks != self.speaks {
                    self.speaks = speaks;
                    // The server makes every new speaker muted.
                    self.told = speaks.then_some((true, false));
                    self.said = Some(match speaks {
                        true => StageSaid::YouSpeak,
                        false => StageSaid::YouListen,
                    });
                    return Some(speaks);
                }
            }
            Heard::Person(user_id, now) => {
                if let Some(person) = self.room.person(&user_id) {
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
            Heard::Topic(topic) => self.room.topic = topic,
            Heard::Live(live) => self.room.live = live,
        }
        None
    }

    /// Whether `act` may be asked for now.
    fn may(&self, act: &StageAct) -> bool {
        self.entered
            && !self.busy
            && (self.manages
                || matches!(act, StageAct::Hand { .. } | StageAct::Speak { on: false }))
    }

    /// What the server should be told of this speaker, if anything changed: (muted, speaking).
    fn tell(
        &mut self,
        muted: bool,
        loud: bool,
        now: Instant,
    ) -> Option<(Option<bool>, Option<bool>)> {
        if !self.entered || !self.speaks {
            return None;
        }
        if loud {
            self.loud = Some(now);
        }
        let muted_now = self.told.is_none_or(|(m, _)| m != muted).then_some(muted);
        if muted_now == Some(false) {
            self.unmuted = Some(now);
        }
        let settled = self
            .unmuted
            .is_none_or(|at| now.duration_since(at) >= AFTER_UNMUTING);
        let speaking = !muted
            && settled
            && self
                .loud
                .is_some_and(|at| now.duration_since(at) < SPEAKING_FOR);
        let was = self.told.replace((muted, speaking));
        // Who is muted does not speak: the server knows.
        let speaking_now =
            (!muted && was.map_or(speaking, |(_, s)| s != speaking)).then_some(speaking);
        (muted_now.is_some() || speaking_now.is_some()).then_some((muted_now, speaking_now))
    }

    fn view(&self, me: &str) -> StageView {
        StageView {
            server_id: self.server_id.clone(),
            channel_id: self.channel_id.clone(),
            entered: self.entered,
            manages: self.manages,
            busy: self.busy,
            refused: self.refused,
            topic: self.room.topic.clone(),
            live: self.room.live,
            speakers: self.room.speakers.iter().map(person).collect(),
            listeners: self.room.listeners.iter().map(person).collect(),
            i_speak: self.entered && self.room.speaks(me),
            my_hand: self
                .room
                .listeners
                .iter()
                .any(|p| p.user_id == me && p.hand_raised),
            said: self.said,
        }
    }
}

async fn ask(rt: &Realtime, event: &str, payload: Value) -> Result<Value, StageRefusal> {
    match rt.ask(event, payload, WAIT).await {
        Ok(answer) if answer["ok"] == true => Ok(answer),
        Ok(answer) => Err(refusal_of(&answer)),
        Err(_) => Err(StageRefusal::Refused),
    }
}

impl Inner {
    /// Passes what the server says about the stage this phone is at to it; a changed role makes the call again.
    pub(crate) fn stage_event(self: &std::sync::Arc<Self>, event: &str, payload: &Value) {
        let Some((channel_id, heard)) = heard(event, payload) else {
            return;
        };
        let me = self.me();
        let again = {
            let mut calls = self.calls();
            let Some(stage) = calls.stage.as_mut().filter(|s| s.channel_id == channel_id) else {
                return;
            };
            stage
                .apply(heard, &me)
                .map(|speaks| (stage.server_id.clone(), speaks))
        };
        self.tell(Changed::Call);
        if let Some((server_id, speaks)) = again {
            let inner = self.clone();
            crate::spawn(async move {
                // Made a speaker: muted until this person chooses to speak, as the server has it.
                let _ = inner
                    .connect_call(server_id, channel_id, !speaks, speaks)
                    .await;
            });
        }
    }

    /// The microphone's loudest sample of a moment; a speaker on a stage is said to speak, or to have stopped.
    pub(crate) fn stage_heard(&self, peak: i32) {
        let muted = {
            let calls = self.calls();
            let Some(call) = calls.now.as_ref() else {
                return;
            };
            call.microphone
                .muted
                .load(std::sync::atomic::Ordering::Relaxed)
        };
        self.stage_tell(muted, peak >= LOUD);
    }

    /// Tells the stage what changed of this speaker: muted, speaking.
    pub(crate) fn stage_tell(&self, muted: bool, loud: bool) {
        let mut calls = self.calls();
        let Some(stage) = calls.stage.as_mut() else {
            return;
        };
        let Some(told) = stage.tell(muted, loud, Instant::now()) else {
            return;
        };
        let Some(out) = &stage.out else {
            return;
        };
        let channel_id = &stage.channel_id;
        if let Some(muted) = told.0 {
            let _ = out.send((
                "stage:updateMute",
                json!({ "channelId": channel_id, "muted": muted }),
            ));
        }
        if let Some(speaking) = told.1 {
            let _ = out.send((
                "stage:speaking",
                json!({ "channelId": channel_id, "speaking": speaking }),
            ));
        }
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// Goes onto a stage as a listener, and hears it. A call or another stage is left first.
    pub async fn enter_stage(&self, server_id: String, channel_id: String) -> Result<(), Trouble> {
        let inner = self.inner_arc().clone();
        let rt = inner.live()?;
        self.leave_stage_here().await;
        inner.end_call(None);
        {
            let mut calls = inner.calls();
            calls.ended = None;
            calls.stage = Some(StageHere {
                server_id: server_id.clone(),
                channel_id: channel_id.clone(),
                busy: true,
                ..StageHere::default()
            });
        }
        inner.tell(Changed::Call);
        let of = json!({ "channelId": channel_id });
        let entered = async {
            let joined = ask(&rt, "stage:join", of.clone()).await?;
            let role = json!({ "channelId": channel_id, "role": "listener" });
            ask(&rt, "stage:setRole", role).await?;
            Ok::<_, StageRefusal>(joined["canManage"] == true)
        };
        let entered = entered.await;
        let ours = {
            let mut calls = inner.calls();
            let ours = calls.stage.as_mut().filter(|s| s.channel_id == channel_id);
            match (ours, &entered) {
                (Some(stage), Ok(manages)) => {
                    (stage.entered, stage.manages, stage.busy) = (true, *manages, false);
                    let (out, mut told) = tokio::sync::mpsc::unbounded_channel();
                    stage.out = Some(out);
                    let rt = rt.clone();
                    // One after the other, until the stage is left and its sender with it.
                    crate::spawn(async move {
                        while let Some((event, payload)) = told.recv().await {
                            let _ = rt.emit(event, payload).await;
                        }
                    });
                    true
                }
                (Some(stage), Err(why)) => {
                    (stage.entered, stage.busy, stage.refused) = (false, false, Some(*why));
                    false
                }
                (None, _) => false,
            }
        };
        inner.tell(Changed::Call);
        if entered.is_err() {
            let _ = ask(&rt, "stage:leave", of).await;
            return Ok(());
        }
        if !ours {
            // Left while it was being entered.
            let _ = ask(&rt, "stage:leave", of).await;
            return Ok(());
        }
        let connected = inner
            .connect_call(server_id, channel_id.clone(), true, false)
            .await;
        if connected.is_err() || inner.call_channel().as_deref() != Some(&channel_id) {
            // Without its sound the stage is left, as the server would forget it with the call anyway.
            let lost = inner.calls().stage.take().is_some();
            if lost {
                let _ = ask(&rt, "stage:leave", of).await;
                let mut calls = inner.calls();
                calls.ended = calls.ended.or(Some(CallEnd::Failed));
            }
            inner.tell(Changed::Call);
        }
        connected
    }

    /// Leaves the stage and its sound.
    pub async fn leave_stage(&self) {
        self.leave_stage_here().await;
        self.inner_arc().end_call(None);
    }

    /// The stage this phone is at, if any. What it says once is forgotten when read.
    pub fn stage(&self) -> Option<StageView> {
        let inner = self.inner_arc();
        let me = inner.me();
        let mut calls = inner.calls();
        let stage = calls.stage.as_mut()?;
        let view = stage.view(&me);
        stage.said = None;
        Some(view)
    }

    /// Does something on the stage: raise a hand, speak or listen, or, for who manages it, choose who speaks, its
    /// topic, and whether it is live. What may not be done now is not asked for.
    pub async fn stage_act(&self, act: StageAct) -> Result<(), Trouble> {
        let inner = self.inner_arc().clone();
        let rt = inner.live()?;
        if let StageAct::Topic { topic } = &act
            && topic.trim().chars().count() > STAGE_TOPIC_MAX
        {
            return Err(Trouble::TooLong);
        }
        let channel_id = {
            let mut calls = inner.calls();
            let Some(stage) = calls.stage.as_mut().filter(|s| s.may(&act)) else {
                return Err(Trouble::NotAllowed);
            };
            (stage.busy, stage.refused) = (true, None);
            stage.channel_id.clone()
        };
        inner.tell(Changed::Call);
        let mut payload = json!({ "channelId": channel_id });
        let (event, key, value) = match act {
            StageAct::Hand { raised } => ("stage:handRaise", "raised", json!(raised)),
            StageAct::Speak { on } => {
                let role = if on { "speaker" } else { "listener" };
                ("stage:setRole", "role", json!(role))
            }
            StageAct::Promote { user_id } => ("stage:promote", "targetUserId", json!(user_id)),
            StageAct::Demote { user_id } => ("stage:demote", "targetUserId", json!(user_id)),
            StageAct::Topic { topic } => ("stage:setTopic", "topic", json!(topic.trim())),
            StageAct::Live { live } => ("stage:setLive", "live", json!(live)),
        };
        payload[key] = value;
        let refused = ask(&rt, event, payload).await.err();
        if let Some(stage) = inner
            .calls()
            .stage
            .as_mut()
            .filter(|s| s.channel_id == channel_id)
        {
            (stage.busy, stage.refused) = (false, refused);
        }
        inner.tell(Changed::Call);
        Ok(())
    }
}

impl Bridge {
    /// Leaves the stage this phone is at, telling the server; its call is not ended here.
    pub(crate) async fn leave_stage_here(&self) {
        let inner = self.inner_arc().clone();
        let Some(stage) = inner.calls().stage.take() else {
            return;
        };
        inner.tell(Changed::Call);
        if let Ok(rt) = inner.live() {
            // Without an answer the server forgets this person with the connection.
            let _ = ask(&rt, "stage:leave", json!({ "channelId": stage.channel_id })).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn somebody(id: &str, hand: bool) -> StagePerson {
        StagePerson {
            user_id: id.into(),
            display_name: id.to_uppercase(),
            hand_raised: hand,
            ..StagePerson::default()
        }
    }

    fn here(manages: bool) -> StageHere {
        StageHere {
            server_id: "s".into(),
            channel_id: "c".into(),
            entered: true,
            manages,
            room: StageRoom {
                speakers: vec![somebody("host", false)],
                listeners: vec![somebody("me", false), somebody("ada", true)],
                topic: "Sohbet".into(),
                live: false,
            },
            ..StageHere::default()
        }
    }

    #[test]
    fn the_broadcasts_of_a_stage_are_read_and_others_are_not() {
        let state = json!({ "channelId": "c", "speakers": [{ "userId": "a", "displayName": "A" }],
            "listeners": [], "topic": "t", "live": true });
        let (of, Heard::Room(room)) = heard("stage:state", &state).unwrap() else {
            panic!("a room");
        };
        assert_eq!(of, "c");
        assert!(room.live && room.speaks("a"));
        let hand = json!({ "channelId": "c", "userId": "a", "raised": true });
        assert_eq!(
            heard("stage:handRaise", &hand),
            Some(("c".into(), Heard::Person("a".into(), Sign::Hand(true))))
        );
        let topic = json!({ "channelId": "c", "topic": "Yeni" });
        assert_eq!(
            heard("stage:topicUpdate", &topic),
            Some(("c".into(), Heard::Topic("Yeni".into())))
        );
        assert_eq!(
            heard(
                "stage:liveUpdate",
                &json!({ "channelId": "c", "live": false })
            ),
            Some(("c".into(), Heard::Live(false)))
        );
        assert_eq!(heard("voice:state", &state), None);
        assert_eq!(
            heard(
                "stage:handRaise",
                &json!({ "channelId": "c", "userId": "a" })
            ),
            None,
            "without what changed it is nothing"
        );
        assert_eq!(
            heard("stage:state", &json!({ "speakers": [] })),
            None,
            "without a channel it is nothing"
        );
    }

    #[test]
    fn being_made_a_speaker_or_a_listener_is_said_once_and_makes_the_call_again() {
        let mut stage = here(false);
        let mut room = stage.room.clone();
        let me = room.listeners.remove(0);
        room.speakers.push(me);
        assert_eq!(stage.apply(Heard::Room(room.clone()), "me"), Some(true));
        assert_eq!(stage.said, Some(StageSaid::YouSpeak));
        assert_eq!(
            stage.told,
            Some((true, false)),
            "the server made the new speaker muted itself"
        );
        assert!(stage.view("me").i_speak);
        assert_eq!(
            stage.apply(Heard::Room(room), "me"),
            None,
            "the same room changes nothing"
        );
        let mut back = stage.room.clone();
        let me = back.speakers.pop().unwrap();
        back.listeners.push(me);
        assert_eq!(stage.apply(Heard::Room(back), "me"), Some(false));
        assert_eq!(stage.said, Some(StageSaid::YouListen));
        let mut waiting = here(false);
        waiting.entered = false;
        let room = waiting.room.clone();
        assert_eq!(
            waiting.apply(Heard::Room(room), "host"),
            None,
            "not let in yet: no call"
        );
    }

    #[test]
    fn what_a_person_changed_is_shown_and_who_is_muted_does_not_speak() {
        let mut stage = here(true);
        stage.apply(Heard::Person("host".into(), Sign::Speaking(true)), "me");
        assert!(stage.view("me").speakers[0].speaking);
        stage.apply(Heard::Person("host".into(), Sign::Muted(true)), "me");
        let view = stage.view("me");
        assert!(view.speakers[0].muted && !view.speakers[0].speaking);
        stage.apply(Heard::Person("me".into(), Sign::Hand(true)), "me");
        assert!(stage.view("me").my_hand);
        stage.apply(Heard::Person("nobody".into(), Sign::Hand(true)), "me");
        stage.apply(Heard::Topic("Yeni konu".into()), "me");
        stage.apply(Heard::Live(true), "me");
        let view = stage.view("me");
        assert_eq!((view.topic.as_str(), view.live), ("Yeni konu", true));
        assert_eq!(view.listeners.len(), 2);
    }

    #[test]
    fn only_who_manages_chooses_and_everybody_may_raise_a_hand_or_step_down() {
        let listener = here(false);
        assert!(listener.may(&StageAct::Hand { raised: true }));
        assert!(listener.may(&StageAct::Speak { on: false }));
        for act in [
            StageAct::Speak { on: true },
            StageAct::Promote {
                user_id: "ada".into(),
            },
            StageAct::Demote {
                user_id: "host".into(),
            },
            StageAct::Topic { topic: "x".into() },
            StageAct::Live { live: true },
        ] {
            assert!(!listener.may(&act), "{act:?} is for who manages");
            assert!(here(true).may(&act));
        }
        let mut busy = here(true);
        busy.busy = true;
        assert!(
            !busy.may(&StageAct::Hand { raised: true }),
            "one act at a time"
        );
        let mut out = here(true);
        out.entered = false;
        assert!(
            !out.may(&StageAct::Hand { raised: true }),
            "nothing before being let in"
        );
    }

    #[test]
    fn a_speaker_says_when_it_is_muted_and_when_it_speaks_with_a_pause_between_words() {
        let mut stage = here(true);
        let t = Instant::now();
        assert_eq!(stage.tell(false, true, t), None, "a listener tells nothing");
        stage.speaks = true;
        assert_eq!(
            stage.tell(true, false, t),
            Some((Some(true), None)),
            "muted, said once"
        );
        assert_eq!(
            stage.tell(true, true, t),
            None,
            "muted, loud or not, says nothing more"
        );
        assert_eq!(
            stage.tell(false, true, t),
            Some((Some(false), None)),
            "unmuted first"
        );
        let soon = t + Duration::from_millis(100);
        assert_eq!(
            stage.tell(false, true, soon),
            None,
            "speaking waits for the unmuting to be taken"
        );
        let later = t + AFTER_UNMUTING;
        assert_eq!(stage.tell(false, true, later), Some((None, Some(true))));
        let pause = later + Duration::from_millis(300);
        assert_eq!(
            stage.tell(false, false, pause),
            None,
            "a pause between words is no end"
        );
        let quiet = later + SPEAKING_FOR + Duration::from_millis(1);
        assert_eq!(stage.tell(false, false, quiet), Some((None, Some(false))));
        assert_eq!(stage.tell(false, false, quiet), None);
    }

    #[test]
    fn a_refusal_says_why_in_words_of_its_own() {
        assert_eq!(
            refusal_of(&json!({ "ok": false, "code": "STAGE_UNAVAILABLE" })),
            StageRefusal::Unavailable
        );
        assert_eq!(
            refusal_of(&json!({ "ok": false, "code": "STAGE_ROLE_REJECTED" })),
            StageRefusal::RoleRefused
        );
        assert_eq!(
            refusal_of(&json!({ "ok": false, "code": "SOMETHING" })),
            StageRefusal::Refused
        );
        assert_eq!(refusal_of(&json!({ "ok": false })), StageRefusal::Refused);
    }
}
