//! Voice messages: recording one for the open channel or conversation, and playing those that are
//! here. A recording that could not be sent stays until it is sent or thrown away.

mod view;
pub(crate) use view::{status, without_words};
pub(crate) mod worker;

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use bridge_net::{VoiceInfo, VoiceTo};

use crate::i18n::{Msg, t};
use crate::messaging::{ComposerTarget, ConvKey, RowMeta};
use crate::sealed::files::Attached;
use crate::state::{AppState, Command, ConnState};

/// How far one press moves in a message.
const STEP: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq)]
pub enum Stage {
    /// The microphone is not open yet.
    Opening,
    Recording {
        length: Duration,
        level: f32,
    },
    /// As long as it can be.
    Full,
    Sending,
    Failed(String),
}

/// Where a recording goes: to the server, or sealed into an encrypted conversation.
#[derive(Debug, Clone, PartialEq)]
pub enum To {
    Server(VoiceTo),
    Sealed(ConvKey),
}

/// The one being made.
#[derive(Debug, Clone, PartialEq)]
pub struct Draft {
    pub to: To,
    /// Of the channel or person.
    pub name: String,
    pub stage: Stage,
}

/// The one that is heard, or was until it was paused.
#[derive(Debug, Clone, PartialEq)]
pub struct Playing {
    pub message: String,
    pub at: Duration,
    /// Known once it is loaded.
    pub length: Option<Duration>,
    pub paused: bool,
}

#[derive(Debug, Default)]
pub struct Notes {
    pub draft: Option<Draft>,
    pub playing: Option<Playing>,
    /// Why a message could not be played.
    pub unplayable: Option<(String, String)>,
    /// Length and waveform of messages of channels, which do not carry them.
    known: HashMap<String, VoiceInfo>,
    asked: HashSet<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Cmd {
    Record,
    Send(To),
    Discard,
    Play {
        message: String,
        url: String,
        from: Duration,
    },
    Quiet,
    /// One of the soundboard, beside everything else that is heard.
    Sound {
        url: String,
        percent: u8,
        /// Of this person: it takes the place of the one before.
        mine: bool,
    },
    /// Nothing of the soundboard is heard any longer, nor what is still on its way.
    Hush,
    /// Length and waveform of these messages.
    Ask(Vec<String>),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Recording {
        length: Duration,
        level: f32,
    },
    Full,
    /// Nothing is kept: the microphone did not open, or gave no sound.
    Lost(String),
    Sent,
    /// Finished, for an encrypted conversation.
    Ready {
        to: ConvKey,
        file: Attached,
    },
    /// It is kept.
    Failed(String),
    Playing {
        message: String,
        at: Duration,
        length: Duration,
    },
    Ended {
        message: String,
    },
    Unplayable {
        message: String,
        error: String,
    },
    Info {
        message: String,
        info: VoiceInfo,
    },
    /// A sound of the soundboard could not be heard.
    Silent(String),
}

fn note(cmd: Cmd) -> Command {
    Command::Note(cmd)
}

impl Notes {
    pub fn info<'a>(&'a self, message: &str, meta: &'a RowMeta) -> Option<&'a VoiceInfo> {
        meta.voice.as_ref().or_else(|| self.known.get(message))
    }

    /// Whether its sound is in memory or on its way there.
    pub(crate) fn of(&self, message: &str) -> Option<&Playing> {
        self.playing.as_ref().filter(|p| p.message == message)
    }

    /// Which of these are not known yet, once each.
    pub(crate) fn ask(&mut self, messages: Vec<String>) -> Option<Command> {
        let new = |id: &String| self.asked.insert(id.clone());
        let messages: Vec<String> = messages.into_iter().filter(new).collect();
        (!messages.is_empty()).then(|| note(Cmd::Ask(messages)))
    }
}

impl AppState {
    /// Where a voice message would go now, and what that is called.
    pub fn voice_message_to(&self) -> Option<(To, String)> {
        if self.conn != Some(ConnState::Online) {
            return None;
        }
        if self.inbox.selected.is_some() {
            let conversation = self.selected_conversation()?;
            if self.is_sealed(&conversation.key) {
                self.sealed.code.as_ref()?;
                let to = To::Sealed(conversation.key.clone());
                return Some((to, conversation.title.clone()));
            }
            let person = conversation.peer_id.clone()?;
            let to = To::Server(VoiceTo::Person(person));
            return Some((to, conversation.title.clone()));
        }
        // A thread takes words only.
        if self.inbox.target == ComposerTarget::Thread {
            return None;
        }
        let channel_id = self.selected_channel.clone()?;
        let channel = self.channel(&channel_id)?;
        if self.forum_channel().is_some() || !channel.is_text() {
            return None;
        }
        let name = format!("#{}", channel.name);
        let to = VoiceTo::Channel {
            server_id: self.selected_server.clone()?,
            channel_id,
        };
        Some((To::Server(to), name))
    }

    pub fn record_note(&mut self) -> Vec<Command> {
        let Some((to, name)) = self
            .voice_message_to()
            .filter(|_| self.notes.draft.is_none())
        else {
            return vec![];
        };
        self.inbox.notice = None;
        self.notes.draft = Some(Draft {
            to,
            name,
            stage: Stage::Opening,
        });
        // Otherwise the microphone records what the speaker says.
        let mut commands = self.pause_note();
        commands.push(note(Cmd::Record));
        commands
    }

    /// Ends the recording and sends it, or sends it again.
    pub fn send_note(&mut self) -> Vec<Command> {
        let Some(draft) = &mut self.notes.draft else {
            return vec![];
        };
        if matches!(draft.stage, Stage::Opening | Stage::Sending) {
            return vec![];
        }
        draft.stage = Stage::Sending;
        vec![note(Cmd::Send(draft.to.clone()))]
    }

    pub fn discard_note(&mut self) -> Vec<Command> {
        let sending = |draft: &Draft| draft.stage == Stage::Sending;
        if self.notes.draft.as_ref().is_none_or(sending) {
            return vec![];
        }
        self.notes.draft = None;
        vec![note(Cmd::Discard)]
    }

    /// Plays a message, goes on with it, or pauses it.
    pub fn play_note(&mut self, message: &str) -> Vec<Command> {
        let from = match self.notes.of(message) {
            Some(playing) if !playing.paused => return self.pause_note(),
            Some(playing) => playing.at,
            None => Duration::ZERO,
        };
        self.play_from(message, from)
    }

    /// Moves in the message that is played.
    pub fn seek_note(&mut self, ahead: bool) -> Vec<Command> {
        let Some(playing) = &self.notes.playing else {
            return vec![];
        };
        let at = if ahead {
            playing.length.unwrap_or(playing.at).min(playing.at + STEP)
        } else {
            playing.at.saturating_sub(STEP)
        };
        let message = playing.message.clone();
        self.play_from(&message, at)
    }

    fn play_from(&mut self, message: &str, from: Duration) -> Vec<Command> {
        let recording = |draft: &Draft| !matches!(draft.stage, Stage::Sending | Stage::Failed(_));
        if self.notes.draft.as_ref().is_some_and(recording) {
            return vec![];
        }
        let sound = self.row_meta(message).and_then(|m| m.attachment.as_ref());
        let Some(url) = sound.filter(|a| a.is_sound()).map(|a| a.url.clone()) else {
            return vec![];
        };
        self.notes.unplayable = None;
        self.notes.playing = Some(Playing {
            message: message.into(),
            at: from,
            length: self.notes.of(message).and_then(|p| p.length),
            paused: false,
        });
        vec![note(Cmd::Play {
            message: message.into(),
            url,
            from,
        })]
    }

    fn pause_note(&mut self) -> Vec<Command> {
        match &mut self.notes.playing {
            Some(playing) if !playing.paused => {
                playing.paused = true;
                vec![note(Cmd::Quiet)]
            }
            _ => vec![],
        }
    }

    pub(crate) fn apply_note(&mut self, event: Event) {
        let notes = &mut self.notes;
        match event {
            Event::Recording { length, level } => {
                if let Some(draft) = &mut notes.draft
                    && matches!(draft.stage, Stage::Opening | Stage::Recording { .. })
                {
                    draft.stage = Stage::Recording { length, level };
                }
            }
            Event::Full => {
                if let Some(draft) = &mut notes.draft
                    && matches!(draft.stage, Stage::Recording { .. })
                {
                    draft.stage = Stage::Full;
                }
            }
            Event::Lost(error) => {
                if notes.draft.take().is_some() {
                    self.inbox.notice = Some(format!("{}: {error}", t(Msg::NoteRecord)));
                }
            }
            Event::Sent | Event::Ready { .. } => notes.draft = None,
            Event::Failed(error) => {
                if let Some(draft) = &mut notes.draft {
                    draft.stage = Stage::Failed(error);
                }
            }
            Event::Playing {
                message,
                at,
                length,
            } => {
                if let Some(playing) = &mut notes.playing
                    && playing.message == message
                    && !playing.paused
                {
                    (playing.at, playing.length) = (at, Some(length));
                }
            }
            Event::Ended { message } => {
                if notes.of(&message).is_some_and(|p| !p.paused) {
                    notes.playing = None;
                }
            }
            Event::Unplayable { message, error } => {
                if notes.of(&message).is_some() {
                    notes.playing = None;
                    notes.unplayable = Some((message, error));
                }
            }
            Event::Silent(error) => {
                self.inbox.notice = Some(format!("{}: {error}", t(Msg::SoundSilent)));
            }
            Event::Info { message, info } => {
                notes.known.insert(message, info);
            }
        }
    }
}
