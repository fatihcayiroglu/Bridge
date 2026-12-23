//! The microphone, the speaker and the requests of voice messages.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use bridge_net::{Api, ApiError, VoiceInfo, VoiceTo, random_id};
use bridge_voice::{
    devices::{MicSource, SpeakerSink, VoiceControls},
    note::{Player, Recorder, Recording, decode, length},
};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};

use super::{Cmd, Event};
use crate::backend::err_text;
use crate::i18n::{Msg, t};
use crate::state::NetEvent;
use crate::voice::DeviceChoice;

const TICK: Duration = Duration::from_millis(100);

type Sound = Arc<Vec<i16>>;

/// What comes back from requests that run beside the commands.
enum Done {
    Sent(Result<(), String>),
    Loaded {
        message: String,
        url: String,
        sound: Result<Sound, String>,
    },
}

pub(crate) struct Worker {
    pub api: Api,
    pub token: String,
    pub devices: Arc<Mutex<DeviceChoice>>,
    pub ev: UnboundedSender<NetEvent>,
}

#[derive(Default)]
struct Bench {
    recorder: Option<Recorder>,
    /// Finished, with the key that keeps it from being posted twice.
    finished: Option<(Arc<Recording>, String)>,
    /// What shall be heard, and from where.
    wanted: Option<(String, String, Duration)>,
    player: Option<(String, Player, Duration)>,
    /// The last one that was heard, for when it is heard again.
    loaded: Option<(String, Sound)>,
}

/// Runs `work`, which waits for a device or the processor, beside everything else.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> bridge_voice::Result<T> + Send + 'static,
) -> Result<T, String> {
    match tokio::task::spawn_blocking(work).await {
        Ok(done) => done.map_err(|e| e.to_string()),
        Err(e) => Err(e.to_string()),
    }
}

impl Worker {
    fn say(&self, event: Event) {
        let _ = self.ev.send(NetEvent::Note(event));
    }

    /// Until the commands end; then nothing records or sounds any more.
    pub async fn run(self, mut commands: UnboundedReceiver<Cmd>) {
        let mut bench = Bench::default();
        let (done, mut finished) = unbounded_channel();
        let mut tasks = tokio::task::JoinSet::new();
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            let busy = bench.recorder.is_some() || bench.player.is_some();
            tokio::select! {
                cmd = commands.recv() => {
                    let Some(cmd) = cmd else { break };
                    self.command(cmd, &mut bench, &done, &mut tasks).await;
                }
                Some(done) = finished.recv() => self.done(done, &mut bench).await,
                Some(_) = tasks.join_next() => {}
                _ = tick.tick(), if busy => self.tell(&mut bench),
            }
        }
        tasks.shutdown().await;
    }

    fn tell(&self, bench: &mut Bench) {
        if let Some(recorder) = &bench.recorder {
            self.say(Event::Recording {
                length: recorder.length(),
                level: recorder.level(),
            });
            if recorder.full() {
                self.say(Event::Full);
            }
        }
        let Some((message, player, length)) = &bench.player else {
            return;
        };
        let message = message.clone();
        if player.ended() {
            self.say(Event::Ended { message });
            bench.player = None;
        } else {
            self.say(Event::Playing {
                message,
                at: player.position(),
                length: *length,
            });
        }
    }

    async fn command(
        &self,
        cmd: Cmd,
        bench: &mut Bench,
        done: &UnboundedSender<Done>,
        tasks: &mut tokio::task::JoinSet<()>,
    ) {
        match cmd {
            Cmd::Record => {
                (bench.recorder, bench.finished) = (None, None);
                let device = self.devices.lock().unwrap().input.clone();
                // Muting a call does not mute what is recorded on purpose.
                let open = move || {
                    let mic = MicSource::open(device.as_deref(), VoiceControls::new())?;
                    Recorder::start(mic)
                };
                match blocking(open).await {
                    Ok(recorder) => {
                        bench.recorder = Some(recorder);
                        self.tell(bench);
                    }
                    Err(e) => self.say(Event::Lost(e)),
                }
            }
            Cmd::Send(to) => {
                if let Some(recorder) = bench.recorder.take() {
                    match blocking(move || recorder.finish()).await {
                        Ok(note) if note.bars.iter().all(|bar| *bar == 0) => {
                            return self.say(Event::Lost(t(Msg::NoteSilent).into()));
                        }
                        Ok(note) => bench.finished = Some((Arc::new(note), random_id("vn"))),
                        Err(e) => return self.say(Event::Lost(e)),
                    }
                }
                let Some((note, key)) = bench.finished.clone() else {
                    return self.say(Event::Lost(t(Msg::NoteSilent).into()));
                };
                let (api, token, done) = (self.api.clone(), self.token.clone(), done.clone());
                tasks.spawn(async move {
                    let sent = send(&api, &token, &to, &note, &key).await;
                    let _ = done.send(Done::Sent(sent.map_err(|e| err_text(&e))));
                });
            }
            Cmd::Discard => (bench.recorder, bench.finished) = (None, None),
            Cmd::Quiet => (bench.wanted, bench.player) = (None, None),
            Cmd::Play { message, url, from } => {
                bench.player = None;
                bench.wanted = Some((message.clone(), url.clone(), from));
                if let Some((_, sound)) = bench.loaded.as_ref().filter(|(of, _)| *of == url) {
                    let sound = Ok(sound.clone());
                    let loaded = Done::Loaded {
                        message,
                        url,
                        sound,
                    };
                    return self.done(loaded, bench).await;
                }
                let (api, token, done) = (self.api.clone(), self.token.clone(), done.clone());
                tasks.spawn(async move {
                    let sound = match api.download(&token, &url).await {
                        Ok((_, file)) => blocking(move || decode(file)).await.map(Arc::new),
                        Err(e) => Err(err_text(&e)),
                    };
                    let _ = done.send(Done::Loaded {
                        message,
                        url,
                        sound,
                    });
                });
            }
            Cmd::Ask(messages) => {
                let (api, token, ev) = (self.api.clone(), self.token.clone(), self.ev.clone());
                tasks.spawn(async move {
                    // One after the other: a page of history can hold fifty.
                    for message in messages {
                        // Without it the message says nothing about its length until it is played.
                        if let Ok(info) = api.voice_info(&token, &message).await {
                            let _ = ev.send(NetEvent::Note(Event::Info { message, info }));
                        }
                    }
                });
            }
        }
    }

    async fn done(&self, done: Done, bench: &mut Bench) {
        match done {
            Done::Sent(Ok(())) => {
                bench.finished = None;
                self.say(Event::Sent);
            }
            Done::Sent(Err(e)) => self.say(Event::Failed(e)),
            Done::Loaded {
                message,
                url,
                sound,
            } => {
                // Paused, or another one was chosen, while it was loading.
                let wanted = |(of, from, at): &(String, String, Duration)| {
                    (*of == message && *from == url).then_some(*at)
                };
                let Some(from) = bench.wanted.as_ref().and_then(wanted) else {
                    return;
                };
                bench.wanted = None;
                let sound = match sound {
                    Ok(sound) => sound,
                    Err(error) => return self.say(Event::Unplayable { message, error }),
                };
                bench.loaded = Some((url, sound.clone()));
                let long = length(sound.len());
                let device = self.devices.lock().unwrap().output.clone();
                let open = move || {
                    let speaker = SpeakerSink::open(device.as_deref(), VoiceControls::new())?;
                    Player::start(sound, from, speaker)
                };
                match blocking(open).await {
                    Ok(player) => {
                        bench.player = Some((message, player, long));
                        self.tell(bench);
                    }
                    Err(error) => self.say(Event::Unplayable { message, error }),
                }
            }
        }
    }
}

const ATTEMPTS: u32 = 3;

/// Tries again where that can help; the key keeps it from being posted twice.
async fn send(
    api: &Api,
    token: &str,
    to: &VoiceTo,
    note: &Recording,
    key: &str,
) -> bridge_net::Result<()> {
    let info = VoiceInfo {
        seconds: note.length.as_secs_f32().round() as u32,
        bars: note.bars.clone(),
    };
    let mut attempt = 1;
    loop {
        let error = match api.send_voice(token, to, &note.file, &info, key).await {
            Ok(()) => return Ok(()),
            Err(e) => e,
        };
        let passing = match &error {
            ApiError::Http { status, .. } => *status >= 500 || matches!(status, 408 | 425),
            ApiError::Transport(_) => true,
            _ => false,
        };
        if !passing || attempt == ATTEMPTS {
            return Err(error);
        }
        tokio::time::sleep(Duration::from_secs(attempt.into())).await;
        attempt += 1;
    }
}
