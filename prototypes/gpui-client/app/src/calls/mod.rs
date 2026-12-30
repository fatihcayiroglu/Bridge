//! Calls between two people (`server/socket/handlers/dm.ts`, `dm:call:*`). The server rings, says
//! who begins and passes the signals on; the sound goes straight from one to the other.
//!
//! `Calls` decides what happens next and does nothing itself, so that every order of events can be
//! tested. `worker` does it. The reducer below keeps what is on screen.

mod group;
mod view;
pub(crate) mod worker;

pub use group::{Group, Person};
pub(crate) use view::status;

use bridge_voice::video::VideoKind;
use serde_json::{Value, json};

use crate::i18n::{self, Msg};
use crate::media::{CaptureStatus, CaptureTarget, Share};
use crate::messaging::ConvKey;
use crate::state::{AppState, AudioLevels, Command, ConnState};

/// What this person asks for. `number` is the call they saw: another one may have taken its place.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Cmd {
    Start {
        whom: Whom,
        video: bool,
    },
    Accept {
        number: u64,
    },
    /// Decline it, give it up or hang up.
    End {
        number: u64,
    },
    /// Show the camera or a screen in a call with pictures, or nothing.
    Show {
        number: u64,
        target: Option<Share>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Whom {
    Person { user_id: String, name: String },
    Group { id: String, name: String },
}

impl Whom {
    pub fn name(&self) -> &str {
        match self {
            Whom::Person { name, .. } | Whom::Group { name, .. } => name,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    /// The server has not said yet that it rings.
    Starting,
    Ringing,
    Incoming,
    Connecting,
    Active,
}

/// The call on screen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Call {
    pub number: u64,
    /// The other person; who began it in a call of a group.
    pub user_id: String,
    pub name: String,
    pub incoming: bool,
    /// A call with pictures.
    pub video: bool,
    pub phase: Phase,
    /// What this person shows.
    pub showing: Option<VideoKind>,
    pub group: Option<Group>,
}

/// Backend → state (wrapped in `state::NetEvent::Call`).
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Now(Option<Call>),
    Say(String),
    /// The camera or the screen could not be shown.
    NoPictures(String),
    Tick {
        number: u64,
        seconds: u64,
        levels: AudioLevels,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Input {
    Cmd(Cmd),
    Socket {
        event: String,
        payload: Value,
    },
    Online,
    Offline,
    /// From the media of call `number`; `peer` is the socket in the call of a group.
    Media {
        number: u64,
        peer: String,
        media: Media,
    },
    /// What this person shows now.
    Shown {
        number: u64,
        shown: Result<Option<VideoKind>, String>,
    },
    /// `Do::Wait` is over.
    Waited {
        number: u64,
        phase: Phase,
    },
    Shutdown,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Media {
    Opened(Result<(), String>),
    Offer(Value),
    Answer(Value),
    Candidate(Value),
    Connected,
    Failed,
}

/// What is to be done, in order.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Do {
    Emit(&'static str, Value),
    /// Open the microphone and the speaker for this call, and pictures if it has them.
    Open(u64, bool),
    Close,
    /// The connection to one of them is made with the first signal.
    Offer(String),
    Answer(String, Value),
    Answered(String, Value),
    Candidate(String, Value),
    /// End the connection to one of them.
    Drop(String),
    Show(Option<Share>),
    Ring(bool),
    /// Tell when this call has been in this phase for so many seconds.
    Wait(u64, Phase, u64),
    Tell(Event),
}

/// The server answers a call that it lets through at once, and one that it refuses never.
const REPLY_SECS: u64 = 10;
/// The server gives up ringing after 30 s and says so.
const RING_SECS: u64 = 45;
const CONNECT_SECS: u64 = 30;
/// The other one in a call between two people.
pub(crate) const PEER: &str = "peer";

#[derive(Debug)]
struct Current {
    call: Call,
    /// The server's name for it; empty until it told the caller.
    id: String,
    /// The microphone and the connection are there.
    open: bool,
    offer: Option<Value>,
}

impl Current {
    /// Tell the server that this person is no longer in it.
    fn hang_up(&self) -> Option<Do> {
        match &self.call.group {
            Some(_) if self.call.phase == Phase::Incoming || !self.open => None,
            Some(group) => Some(Do::Emit("gdm:call:leave", json!({ "groupId": group.id }))),
            None => (!self.id.is_empty()).then(|| Do::Emit("dm:call:end", about(&self.id))),
        }
    }
}

#[derive(Debug, Default)]
pub(crate) struct Calls {
    /// This person.
    me: String,
    number: u64,
    online: bool,
    now: Option<Current>,
    /// Given up before the server named them: number and who was called. The server rings them
    /// until it is told.
    given_up: Vec<(u64, String)>,
}

fn text<'a>(payload: &'a Value, key: &str) -> &'a str {
    payload[key].as_str().unwrap_or_default()
}

fn or_unknown(name: &str) -> String {
    match name {
        "" => i18n::t(Msg::UnknownUser).into(),
        name => name.into(),
    }
}

fn say(msg: Msg) -> Do {
    Do::Tell(Event::Say(i18n::t(msg).into()))
}

fn about(id: &str) -> Value {
    json!({ "callId": id })
}

impl Calls {
    pub fn new(online: bool, me: &str) -> Self {
        Calls {
            online,
            me: me.into(),
            ..Calls::default()
        }
    }

    pub fn step(&mut self, input: Input) -> Vec<Do> {
        match input {
            Input::Cmd(cmd) => self.asked(cmd),
            Input::Socket { event, payload } if event.starts_with("gdm:") => {
                self.heard_in_group(&event, &payload)
            }
            Input::Socket { event, payload } => self.heard(&event, &payload),
            Input::Media {
                number,
                peer,
                media,
            } => self.media(number, &peer, media),
            Input::Shown { number, shown } => self.shown(number, shown),
            Input::Waited { number, phase } => self.waited(number, phase),
            Input::Online => {
                self.online = true;
                vec![]
            }
            // The server ends the calls of a socket that is gone.
            Input::Offline => {
                self.online = false;
                self.given_up.clear();
                self.over(Some(say(Msg::CallLost)))
            }
            Input::Shutdown => {
                let end = self.now.as_ref().and_then(Current::hang_up);
                let mut todo = self.over(None);
                todo.extend(end);
                todo
            }
        }
    }

    fn show(&self) -> Do {
        Do::Tell(Event::Now(self.now.as_ref().map(|now| now.call.clone())))
    }

    fn enter(&mut self, phase: Phase) -> Vec<Do> {
        let Some(now) = &mut self.now else {
            return vec![];
        };
        now.call.phase = phase;
        let number = now.call.number;
        let limit = match phase {
            Phase::Incoming if now.call.group.is_some() => Some(group::RING_SECS),
            Phase::Incoming => Some(RING_SECS),
            Phase::Connecting => Some(CONNECT_SECS),
            Phase::Starting | Phase::Ringing | Phase::Active => None,
        };
        let mut todo = vec![self.show()];
        todo.extend(limit.map(|secs| Do::Wait(number, phase, secs)));
        todo
    }

    fn begin(&mut self, id: String, call: Call) {
        self.now = Some(Current {
            call,
            id,
            open: false,
            offer: None,
        });
    }

    /// The call is over here. Nothing when there is none.
    fn over(&mut self, why: Option<Do>) -> Vec<Do> {
        if self.now.take().is_none() {
            return vec![];
        }
        let mut todo = vec![Do::Ring(false), self.show()];
        todo.extend(why);
        todo.push(Do::Close);
        todo
    }

    /// End it for both, as far as the server knows of it.
    fn end(&mut self, why: Option<Do>) -> Vec<Do> {
        let Some(now) = &self.now else {
            return vec![];
        };
        let tell = match now.call.phase {
            _ if now.call.group.is_some() => now.hang_up(),
            Phase::Incoming => Some(Do::Emit("dm:call:decline", about(&now.id))),
            _ if !now.id.is_empty() => now.hang_up(),
            // The server was asked to ring and has not answered.
            Phase::Starting if now.open => {
                let user = now.call.user_id.clone();
                self.given_up.push((now.call.number, user));
                None
            }
            _ => None,
        };
        let mut todo: Vec<Do> = tell.into_iter().collect();
        todo.extend(self.over(why));
        todo
    }

    fn asked(&mut self, cmd: Cmd) -> Vec<Do> {
        match cmd {
            Cmd::Start { .. } if self.now.is_some() => vec![say(Msg::CallBusy)],
            Cmd::Start { .. } if !self.online => vec![say(Msg::CallFailed), self.show()],
            Cmd::Start { whom, video } => {
                self.number += 1;
                let number = self.number;
                let (user_id, name, group) = match whom {
                    Whom::Person { user_id, name } => (user_id, name, None),
                    Whom::Group { id, name } => {
                        let group = Group {
                            id,
                            name: name.clone(),
                            people: vec![],
                        };
                        (self.me.clone(), name, Some(group))
                    }
                };
                let call = Call {
                    number,
                    user_id,
                    name,
                    incoming: false,
                    video,
                    phase: Phase::Starting,
                    showing: None,
                    group,
                };
                self.begin(String::new(), call);
                vec![self.show(), Do::Open(number, video)]
            }
            Cmd::Accept { number } => {
                let waits = self.now.as_ref().is_some_and(|now| {
                    now.call.number == number && now.call.phase == Phase::Incoming
                });
                if !waits {
                    return vec![];
                }
                let call = self.now.as_ref().map(|now| &now.call);
                let video = call.is_some_and(|call| call.video);
                // In a group nobody has to agree: it is like starting it.
                let next = match self.group() {
                    Some(_) => Phase::Starting,
                    None => Phase::Connecting,
                };
                let mut todo = vec![Do::Ring(false)];
                todo.extend(self.enter(next));
                todo.push(Do::Open(number, video));
                todo
            }
            Cmd::Show { number, target } => {
                let here = |now: &Current| now.call.number == number && now.open && now.call.video;
                let here = self.now.as_ref().is_some_and(here);
                here.then_some(Do::Show(target)).into_iter().collect()
            }
            Cmd::End { number } => {
                if self.now.as_ref().is_some_and(|n| n.call.number == number) {
                    self.end(None)
                } else {
                    vec![]
                }
            }
        }
    }

    fn heard(&mut self, event: &str, payload: &Value) -> Vec<Do> {
        let id = text(payload, "callId");
        if id.is_empty() {
            return vec![];
        }
        if event == "dm:call:incoming" {
            return self.rings(id, payload);
        }
        if event == "dm:call:outgoing" {
            return self.named(id, text(payload, "toUserId"));
        }
        let Some(now) = self.now.as_mut().filter(|now| now.id == id) else {
            return vec![];
        };
        let incoming = now.call.incoming;
        let name = now.call.name.clone();
        // Before it was accepted here there is nothing to connect.
        let open = now.open;
        match event {
            "dm:call:accepted" if !incoming => self.enter(Phase::Connecting),
            "dm:call:ready" if open && !incoming => {
                let mut todo = if now.call.phase == Phase::Connecting {
                    vec![]
                } else {
                    self.enter(Phase::Connecting)
                };
                todo.push(Do::Offer(PEER.into()));
                todo
            }
            "dm:call:offer" if incoming && !payload["offer"].is_null() => {
                let offer = payload["offer"].clone();
                if open {
                    return vec![Do::Answer(PEER.into(), offer)];
                }
                now.offer = Some(offer);
                vec![]
            }
            "dm:call:answer" if open && !incoming => {
                vec![Do::Answered(PEER.into(), payload["answer"].clone())]
            }
            "dm:call:ice" if open && !payload["candidate"].is_null() => {
                vec![Do::Candidate(PEER.into(), payload["candidate"].clone())]
            }
            "dm:call:declined" => self.over(Some(say(Msg::CallDeclined))),
            "dm:call:missed" => {
                let why = if incoming {
                    format!("{}: {name}", i18n::t(Msg::CallMissed))
                } else {
                    i18n::t(Msg::CallNoAnswer).into()
                };
                self.over(Some(Do::Tell(Event::Say(why))))
            }
            "dm:call:ended" => {
                let why = match text(payload, "reason") {
                    "answered_elsewhere" => Msg::CallElsewhere,
                    "disconnect" => Msg::CallLost,
                    _ => Msg::CallEnded,
                };
                self.over(Some(say(why)))
            }
            _ => vec![],
        }
    }

    fn rings(&mut self, id: &str, payload: &Value) -> Vec<Do> {
        if let Some(now) = &self.now {
            // Busy: the caller should not wait. The same call may be told twice.
            let other = now.id != id;
            return other
                .then(|| Do::Emit("dm:call:decline", about(id)))
                .into_iter()
                .collect();
        }
        let user_id = text(payload, "callerId");
        if user_id.is_empty() {
            return vec![];
        }
        let name = text(payload, "callerDisplayName").trim();
        self.number += 1;
        let call = Call {
            number: self.number,
            user_id: user_id.into(),
            name: or_unknown(name),
            incoming: true,
            video: text(payload, "type") == "video",
            phase: Phase::Incoming,
            showing: None,
            group: None,
        };
        self.begin(id.into(), call);
        let mut todo = self.enter(Phase::Incoming);
        todo.push(Do::Ring(true));
        todo
    }

    /// The server rings `to` and calls it `id`.
    fn named(&mut self, id: &str, to: &str) -> Vec<Do> {
        if let Some(at) = self.given_up.iter().position(|(_, user)| user == to) {
            self.given_up.remove(at);
            return vec![Do::Emit("dm:call:end", about(id))];
        }
        let waits = |now: &&mut Current| {
            now.call.phase == Phase::Starting && now.open && now.call.user_id == to
        };
        let Some(now) = self.now.as_mut().filter(waits) else {
            return vec![];
        };
        now.id = id.into();
        self.enter(Phase::Ringing)
    }

    fn shown(&mut self, number: u64, shown: Result<Option<VideoKind>, String>) -> Vec<Do> {
        let Some(now) = (self.now.as_mut()).filter(|now| now.call.number == number) else {
            return vec![];
        };
        match shown {
            Ok(kind) if now.call.showing == kind => vec![],
            Ok(kind) => {
                now.call.showing = kind;
                vec![self.show()]
            }
            Err(why) => vec![Do::Tell(Event::NoPictures(why))],
        }
    }

    /// The microphone is there: now the server may hear of it.
    fn opened(&mut self) -> Vec<Do> {
        let Some(now) = &mut self.now else {
            return vec![];
        };
        now.open = true;
        let (number, kind) = (
            now.call.number,
            if now.call.video { "video" } else { "voice" },
        );
        let mut todo = match &now.call.group {
            Some(group) => {
                let event = match now.call.incoming {
                    true => "gdm:call:join",
                    false => "gdm:call:start",
                };
                vec![
                    Do::Emit(event, json!({ "groupId": group.id, "type": kind })),
                    Do::Wait(number, Phase::Starting, REPLY_SECS),
                ]
            }
            None if now.call.incoming => {
                let accept = Do::Emit("dm:call:accept", about(&now.id));
                let offer = now.offer.take();
                let answer = offer.map(|offer| Do::Answer(PEER.into(), offer));
                std::iter::once(accept).chain(answer).collect()
            }
            None => vec![
                Do::Emit(
                    "dm:call:start",
                    json!({ "toUserId": now.call.user_id, "type": kind }),
                ),
                Do::Wait(number, Phase::Starting, REPLY_SECS),
            ],
        };
        // Who asks for a call with pictures wants to be seen. Who answers decides it for themself.
        if now.call.video && !now.call.incoming {
            todo.push(Do::Show(Some(CaptureTarget::AnyCamera.into())));
        }
        todo
    }

    fn media(&mut self, number: u64, peer: &str, media: Media) -> Vec<Do> {
        let Some(now) = (self.now.as_mut()).filter(|now| now.call.number == number) else {
            return vec![];
        };
        let to = now.call.user_id.clone();
        let signal = |event, key: &str, value: Value| {
            vec![Do::Emit(
                event,
                json!({ "callId": now.id, "targetUserId": to, key: value }),
            )]
        };
        match media {
            Media::Opened(Ok(())) => self.opened(),
            Media::Opened(Err(why)) => {
                let why = format!("{}: {why}", i18n::t(Msg::CallFailed));
                self.end(Some(Do::Tell(Event::Say(why))))
            }
            media if now.call.group.is_some() => self.media_in_group(peer, media),
            Media::Offer(offer) => signal("dm:call:offer", "offer", offer),
            Media::Answer(answer) => signal("dm:call:answer", "answer", answer),
            Media::Candidate(candidate) => signal("dm:call:ice", "candidate", candidate),
            Media::Connected if now.call.phase == Phase::Active => vec![],
            Media::Connected => self.enter(Phase::Active),
            Media::Failed => {
                let why = match now.call.phase {
                    Phase::Active => Msg::CallLost,
                    _ => Msg::CallFailed,
                };
                self.end(Some(say(why)))
            }
        }
    }

    fn waited(&mut self, number: u64, phase: Phase) -> Vec<Do> {
        // A start that the server refused is never named: do not hold it against the next one.
        if phase == Phase::Starting {
            self.given_up.retain(|(of, _)| *of != number);
        }
        let here = |now: &Current| now.call.number == number && now.call.phase == phase;
        if !self.now.as_ref().is_some_and(here) {
            return vec![];
        }
        match phase {
            Phase::Starting => self.end(Some(say(Msg::CallRefused))),
            Phase::Incoming if self.group().is_some() => {
                let name = self.now.as_ref().map(|now| now.call.name.clone());
                let missed = i18n::t(Msg::CallMissed);
                let why = format!("{missed}: {}", name.unwrap_or_default());
                self.over(Some(Do::Tell(Event::Say(why))))
            }
            Phase::Incoming => self.over(None),
            _ => self.end(Some(say(Msg::CallFailed))),
        }
    }
}

/// Push-to-talk is let through by the number of a voice room or, with this bit, of a call.
pub(crate) const CALL_ATTEMPT: u64 = 1 << 63;

impl AppState {
    /// Whom the open conversation would call.
    pub fn callable(&self) -> Option<Whom> {
        let conversation = self.selected_conversation()?;
        if self.conn != Some(ConnState::Online) || self.call.is_some() {
            return None;
        }
        let name = conversation.title.clone();
        Some(match &conversation.key {
            ConvKey::Group(id) => Whom::Group {
                id: id.clone(),
                name,
            },
            ConvKey::Dm(_) => Whom::Person {
                user_id: conversation.peer_id.clone()?,
                name,
            },
        })
    }

    /// A call takes the microphone: a voice room is left for it.
    pub fn start_call(&mut self, video: bool) -> Vec<Command> {
        let Some(whom) = self.callable() else {
            return vec![];
        };
        let mut commands = self.leave_voice();
        commands.push(Command::Call(Cmd::Start { whom, video }));
        commands
    }

    /// Whether pictures can be shown in the call on screen.
    pub fn call_has_pictures(&self) -> bool {
        let built = bridge_voice::video::VIDEO_CODEC_BUILT;
        let call = self.call.as_ref();
        built && call.is_some_and(|c| c.video && c.phase != Phase::Incoming)
    }

    /// Show the camera, a screen or nothing in the call.
    pub fn show_in_call(&mut self, target: Option<Share>) -> Vec<Command> {
        let Some(call) = self.call.as_ref().filter(|_| self.call_has_pictures()) else {
            return vec![];
        };
        self.capture_error = None;
        let number = call.number;
        vec![Command::Call(Cmd::Show { number, target })]
    }

    pub fn accept_call(&mut self) -> Vec<Command> {
        let ringing = |call: &&Call| call.phase == Phase::Incoming;
        let Some(number) = self.call.as_ref().filter(ringing).map(|c| c.number) else {
            return vec![];
        };
        let mut commands = self.leave_voice();
        commands.push(Command::Call(Cmd::Accept { number }));
        commands
    }

    pub fn end_call(&mut self) -> Vec<Command> {
        let number = self.call.as_ref().map(|call| call.number);
        let end = number.map(|number| Command::Call(Cmd::End { number }));
        end.into_iter().collect()
    }

    pub(crate) fn apply_call(&mut self, event: Event) -> Vec<Command> {
        match event {
            Event::Now(mut call) => {
                if let Some(group) = call.as_mut().and_then(|call| call.group.as_mut()) {
                    let key = ConvKey::Group(group.id.clone());
                    let known = self.inbox.convs.iter().find(|c| c.key == key);
                    group.name = known.map_or(group.name.clone(), |c| c.title.clone());
                    for person in group.people.iter_mut().filter(|p| p.name.is_empty()) {
                        person.name = i18n::t(Msg::UnknownUser).into();
                    }
                }
                let showing = call.as_ref().map(|call| call.showing);
                if let Some(showing) = showing {
                    self.capture_status = CaptureStatus {
                        running: vec![],
                        most_kbps: None,
                        camera: showing == Some(VideoKind::Camera),
                        screen: showing == Some(VideoKind::Screen),
                        // From one to the other it is always this one.
                        codec: Default::default(),
                    };
                } else if self.call.is_some() {
                    self.capture_status = CaptureStatus::default();
                    self.capture_error = None;
                }
                let before = self.call.as_ref().map(|c| (c.number, c.phase));
                let now = call.as_ref().map(|c| (c.number, c.phase));
                self.call = call;
                if before != now {
                    self.call_seconds = 0;
                    self.audio_levels = AudioLevels::default();
                    // A key held across the end of a call does not speak in the next one.
                    if before.is_some_and(|(_, phase)| phase == Phase::Active) {
                        return self.release_talk();
                    }
                }
            }
            Event::Say(text) => self.inbox.notice = Some(text),
            Event::NoPictures(why) => self.capture_error = Some(why),
            Event::Tick {
                number,
                seconds,
                levels,
            } => {
                let active = |c: &Call| c.number == number && c.phase == Phase::Active;
                if self.call.as_ref().is_some_and(active) {
                    self.call_seconds = seconds;
                    self.audio_levels = levels;
                }
            }
        }
        vec![]
    }

    pub(crate) fn call_attempt(&self) -> Option<u64> {
        let active = |call: &&Call| call.phase == Phase::Active;
        let call = self.call.as_ref().filter(active)?;
        Some(CALL_ATTEMPT | call.number)
    }
}

#[cfg(test)]
mod tests;
