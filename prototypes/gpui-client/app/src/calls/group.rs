//! The call of a private group (`server/socket/handlers/dm.ts`, `gdm:call:*`). There is no media
//! server: everybody is connected to everybody else. Who joins offers to those who are there.
//! Whoever leaves is only named to the others; the call goes on.

use serde_json::{Value, json};

use super::{Call, Calls, Do, Media, Phase, text};
use crate::i18n::{self, Msg};

/// The server ends nothing that rings. A browser gives up after this time as well.
pub(super) const RING_SECS: u64 = 30;
/// More than the largest group.
const MOST: usize = 32;

/// Somebody else in the call: one device of theirs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Person {
    /// The socket, which is how the server passes on a signal.
    pub id: String,
    pub user_id: String,
    pub name: String,
    pub connected: bool,
    pub muted: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Group {
    pub id: String,
    /// Filled in where the conversations are known.
    pub name: String,
    pub people: Vec<Person>,
}

fn person(payload: &Value) -> Option<Person> {
    let id = text(payload, "socketId");
    (!id.is_empty()).then(|| Person {
        id: id.into(),
        user_id: text(payload, "userId").into(),
        name: text(payload, "displayName").trim().into(),
        connected: false,
        muted: false,
    })
}

impl Group {
    /// They are in the call. `false` when there is no room for them.
    fn add(&mut self, new: Person) -> bool {
        if let Some(known) = self.people.iter_mut().find(|p| p.id == new.id) {
            if known.name.is_empty() {
                (known.user_id, known.name) = (new.user_id, new.name);
            }
            return true;
        }
        let room = self.people.len() < MOST;
        if room {
            self.people.push(new);
        }
        room
    }

    fn unknown(id: &str) -> Person {
        Person {
            id: id.into(),
            user_id: String::new(),
            name: String::new(),
            connected: false,
            muted: false,
        }
    }
}

impl Calls {
    /// The group of the call that this person takes part in or has asked for.
    pub fn group(&self) -> Option<&Group> {
        self.now.as_ref()?.call.group.as_ref()
    }

    pub(super) fn heard_in_group(&mut self, event: &str, payload: &Value) -> Vec<Do> {
        let id = text(payload, "groupId");
        if id.is_empty() {
            return vec![];
        }
        if event == "gdm:call:incoming" {
            return self.group_rings(id, payload);
        }
        let Some(now) = &mut self.now else {
            return vec![];
        };
        let (phase, open) = (now.call.phase, now.open);
        let Some(group) = now.call.group.as_mut().filter(|group| group.id == id) else {
            return vec![];
        };
        if phase == Phase::Incoming {
            return match event {
                "gdm:call:over" => {
                    let missed = format!("{}: {}", i18n::t(Msg::CallMissed), now.call.name);
                    self.over(Some(Do::Tell(super::Event::Say(missed))))
                }
                _ => vec![],
            };
        }
        // Without a microphone nothing was asked of the server yet.
        if !open {
            return vec![];
        }
        let from = text(payload, "fromSocketId").to_owned();
        let known = group.people.iter().any(|p| p.id == from);
        match event {
            "gdm:call:started" | "gdm:call:joined" if phase == Phase::Starting => {
                self.enter(Phase::Active)
            }
            "gdm:call:existing:peers" => {
                let mut todo = vec![];
                let there = payload["peers"].as_array().into_iter().flatten();
                for person in there.filter_map(person) {
                    let peer = person.id.clone();
                    if group.add(person) {
                        todo.push(Do::Offer(peer));
                    }
                }
                todo.insert(0, self.show());
                todo
            }
            // They will offer.
            "gdm:call:peer:joined" => {
                let added = person(payload).is_some_and(|person| group.add(person));
                added.then(|| self.show()).into_iter().collect()
            }
            "gdm:call:offer" if !from.is_empty() && !payload["offer"].is_null() => {
                if !group.add(Group::unknown(&from)) {
                    return vec![];
                }
                let answer = Do::Answer(from, payload["offer"].clone());
                if known {
                    return vec![answer];
                }
                vec![self.show(), answer]
            }
            "gdm:call:answer" if known => vec![Do::Answered(from, payload["answer"].clone())],
            "gdm:call:ice" if known && !payload["candidate"].is_null() => {
                vec![Do::Candidate(from, payload["candidate"].clone())]
            }
            "gdm:call:peer:state" => {
                let id = text(payload, "socketId");
                let muted = payload["muted"] == true;
                let person = group.people.iter_mut().find(|p| p.id == id);
                let Some(person) = person.filter(|p| p.muted != muted) else {
                    return vec![];
                };
                person.muted = muted;
                vec![self.show()]
            }
            "gdm:call:peer:left" => {
                let peer = text(payload, "socketId").to_owned();
                self.gone(&peer)
            }
            "gdm:call:ended" => {
                let removed = text(payload, "reason") == "removed";
                let why = if removed {
                    Msg::GroupCallRemoved
                } else {
                    Msg::CallEnded
                };
                self.over(Some(super::say(why)))
            }
            _ => vec![],
        }
    }

    fn gone(&mut self, peer: &str) -> Vec<Do> {
        let group = self.now.as_mut().and_then(|now| now.call.group.as_mut());
        let Some(group) = group.filter(|g| g.people.iter().any(|p| p.id == peer)) else {
            return vec![];
        };
        group.people.retain(|p| p.id != peer);
        vec![Do::Drop(peer.into()), self.show()]
    }

    fn group_rings(&mut self, id: &str, payload: &Value) -> Vec<Do> {
        let user_id = text(payload, "callerId");
        // Another device of this person began it, or there is a call already. Nobody waits for an
        // answer in a group: it can be joined later.
        if self.now.is_some() || user_id.is_empty() || user_id == self.me {
            return vec![];
        }
        let name = text(payload, "callerDisplayName").trim();
        self.number += 1;
        let call = Call {
            number: self.number,
            user_id: user_id.into(),
            name: super::or_unknown(name),
            incoming: true,
            video: text(payload, "type") == "video",
            phase: Phase::Incoming,
            showing: None,
            group: Some(Group {
                id: id.into(),
                ..Group::default()
            }),
        };
        self.begin(String::new(), call);
        let mut todo = self.enter(Phase::Incoming);
        todo.push(Do::Ring(true));
        todo
    }

    /// What the connection to `peer` says.
    pub(super) fn media_in_group(&mut self, peer: &str, media: Media) -> Vec<Do> {
        let Some(group) = self.now.as_mut().and_then(|now| now.call.group.as_mut()) else {
            return vec![];
        };
        let id = group.id.clone();
        // They may have left while the connection was still speaking.
        let Some(person) = group.people.iter_mut().find(|p| p.id == peer) else {
            return vec![];
        };
        let signal = |event, key: &str, value: Value| {
            let to = json!({ "groupId": id, "targetSocketId": peer, key: value });
            vec![Do::Emit(event, to)]
        };
        match media {
            Media::Opened(_) => vec![],
            Media::Offer(offer) => signal("gdm:call:offer", "offer", offer),
            Media::Answer(answer) => signal("gdm:call:answer", "answer", answer),
            Media::Candidate(candidate) => signal("gdm:call:ice", "candidate", candidate),
            Media::Connected => {
                person.connected = true;
                vec![self.show()]
            }
            // The others are still there.
            Media::Failed => self.gone(peer),
        }
    }
}
