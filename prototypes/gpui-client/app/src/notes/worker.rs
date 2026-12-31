//! The microphone, the speaker and the requests of voice messages.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use bridge_net::{Api, ApiError, VoiceInfo, VoiceTo, random_id};
use bridge_voice::{
    devices::{MicSource, SpeakerSink, VoiceControls},
    note::{Player, Recorder, Recording, decode, length},
};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};

use super::{Cmd, Event, TRIAL, To, Trial};
use crate::backend::err_text;
use crate::i18n::{Msg, t};
use crate::messaging::UploadSource;
use crate::sealed::files::{Attached, Vault};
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
    Effect {
        url: String,
        percent: u8,
        mine: bool,
        /// How often it was made silent when this one was asked for.
        hushed: u32,
        sound: Result<Sound, String>,
    },
}

pub(crate) struct Worker {
    pub api: Api,
    pub token: String,
    pub devices: Arc<Mutex<DeviceChoice>>,
    pub ev: UnboundedSender<NetEvent>,
    pub vault: Vault,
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
    /// Of the soundboard, the newest last, and whether it is of this person.
    effects: Vec<(bool, Player)>,
    hushed: u32,
    /// Those that were heard, the last used last.
    sounds: Vec<(String, Sound)>,
    /// A test of the devices: listening, then playing back what it heard.
    trying: Option<Recorder>,
    trial: Option<Player>,
}

/// At once; the oldest ends for another one.
const EFFECTS: usize = 4;
const SOUNDS_KEPT: usize = 24;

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
            let busy = bench.recorder.is_some()
                || bench.player.is_some()
                || bench.trying.is_some()
                || bench.trial.is_some();
            tokio::select! {
                cmd = commands.recv() => {
                    let Some(cmd) = cmd else { break };
                    self.command(cmd, &mut bench, &done, &mut tasks).await;
                }
                Some(done) = finished.recv() => self.done(done, &mut bench).await,
                Some(_) = tasks.join_next() => {}
                _ = tick.tick(), if busy => {
                    self.tell(&mut bench);
                    self.trial_tick(&mut bench).await;
                }
            }
        }
        tasks.shutdown().await;
    }

    /// A test listens until [`TRIAL`] or the recorder is full, then plays back; once played back, it is over.
    async fn trial_tick(&self, bench: &mut Bench) {
        if let Some(recorder) = &bench.trying {
            if recorder.length() >= TRIAL || recorder.full() {
                return self.play_back(bench).await;
            }
            let (length, level) = (recorder.length(), recorder.level());
            self.say(Event::Trial(Trial::Listening { length, level }));
        }
        if bench.trial.as_ref().is_some_and(Player::ended) {
            bench.trial = None;
            self.say(Event::TrialOver(None));
        }
    }

    /// What the test heard, on the chosen speaker; a silent microphone is named as such.
    async fn play_back(&self, bench: &mut Bench) {
        let Some(recorder) = bench.trying.take() else {
            return;
        };
        let heard = match blocking(move || recorder.finish()).await {
            Ok(heard) => heard,
            Err(e) => return self.say(Event::TrialOver(Some(e))),
        };
        if heard.bars.iter().all(|bar| *bar == 0) {
            return self.say(Event::TrialOver(Some(t(Msg::NoteSilent).into())));
        }
        let device = self.devices.lock().unwrap().output.clone();
        let open = move || {
            let sound = Arc::new(decode(heard.file)?);
            let speaker = SpeakerSink::open(device.as_deref(), VoiceControls::new())?;
            Player::start(sound, Duration::ZERO, speaker)
        };
        match blocking(open).await {
            Ok(player) => {
                bench.trial = Some(player);
                self.say(Event::Trial(Trial::Hearing));
            }
            Err(e) => self.say(Event::TrialOver(Some(e))),
        }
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
                let to = match to {
                    To::Server(to) => to,
                    To::Sealed(to) => {
                        bench.finished = None;
                        let file = Attached {
                            name: "voice.ogg".into(),
                            mime: "audio/ogg".into(),
                            source: UploadSource::Bytes(note.file.clone()),
                            voice: Some(info_of(&note)),
                        };
                        return self.say(Event::Ready { to, file });
                    }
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
                let vault = self.vault.clone();
                tasks.spawn(async move {
                    let sound = match vault.fetch(&api, &token, &url).await {
                        Ok((_, file)) => blocking(move || decode(file)).await.map(Arc::new),
                        Err(why) => Err(why),
                    };
                    let _ = done.send(Done::Loaded {
                        message,
                        url,
                        sound,
                    });
                });
            }
            Cmd::Hush => {
                bench.effects.clear();
                bench.hushed += 1;
            }
            Cmd::Sound { url, percent, mine } => {
                let hushed = bench.hushed;
                let kept = bench.sounds.iter().position(|(of, _)| *of == url);
                if let Some(kept) = kept.map(|at| bench.sounds.remove(at)) {
                    let sound = Ok(kept.1);
                    let effect = Done::Effect {
                        url,
                        percent,
                        mine,
                        hushed,
                        sound,
                    };
                    return self.done(effect, bench).await;
                }
                let (api, token, done) = (self.api.clone(), self.token.clone(), done.clone());
                tasks.spawn(async move {
                    let cue = url
                        .strip_prefix("bridge-cue:")
                        .map(crate::cues::CueKind::from_name);
                    let sound = match url.strip_prefix("bridge-sound:") {
                        Some(name) => tones(name).ok_or_else(|| url.clone()),
                        // The client's own sounds (crate::cues), never fetched.
                        None if cue.is_some() => cue
                            .flatten()
                            .map(crate::cues::samples)
                            .ok_or_else(|| url.clone()),
                        None => match api.download(&token, &url).await {
                            Ok((_, file)) => blocking(move || decode(file)).await,
                            Err(e) => Err(err_text(&e)),
                        },
                    };
                    let _ = done.send(Done::Effect {
                        url,
                        percent,
                        mine,
                        hushed,
                        sound: sound.map(Arc::new),
                    });
                });
            }
            Cmd::TryDevices => {
                (bench.trying, bench.trial) = (None, None);
                let device = self.devices.lock().unwrap().input.clone();
                let open = move || {
                    let mic = MicSource::open(device.as_deref(), VoiceControls::new())?;
                    Recorder::start(mic)
                };
                match blocking(open).await {
                    Ok(recorder) => bench.trying = Some(recorder),
                    Err(e) => self.say(Event::TrialOver(Some(e))),
                }
            }
            Cmd::StopTrying => {
                if bench.trying.is_some() {
                    self.play_back(bench).await;
                } else {
                    bench.trial = None;
                    self.say(Event::TrialOver(None));
                }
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
            Done::Effect {
                url,
                percent,
                mine,
                hushed,
                sound,
            } => {
                let sound = match sound {
                    Ok(sound) => sound,
                    Err(e) => return self.say(Event::Silent(e)),
                };
                if bench.sounds.len() == SOUNDS_KEPT {
                    bench.sounds.remove(0);
                }
                bench.sounds.push((url, sound.clone()));
                if hushed != bench.hushed {
                    return;
                }
                let device = self.devices.lock().unwrap().output.clone();
                let open = move || {
                    let speaker = SpeakerSink::open(device.as_deref(), VoiceControls::new())?;
                    let quieter = |s: &i16| (i32::from(*s) * i32::from(percent) / 100) as i16;
                    let sound = Arc::new(sound.iter().map(quieter).collect());
                    Player::start(sound, Duration::ZERO, speaker)
                };
                bench
                    .effects
                    .retain(|(of_mine, effect)| !effect.ended() && !(mine && *of_mine));
                if bench.effects.len() == EFFECTS {
                    bench.effects.remove(0);
                }
                match blocking(open).await {
                    Ok(player) => bench.effects.push((mine, player)),
                    Err(e) => self.say(Event::Silent(e)),
                }
            }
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

/// The sounds every client makes itself (`client/js/soundboard.ts`): a few falling tones.
fn tones(name: &str) -> Option<Vec<i16>> {
    let tones: &[f64] = match name {
        "chime" => &[523., 659., 784.],
        "pop" => &[740., 420.],
        "drum" => &[150., 90.],
        "notify" => &[660., 880.],
        _ => return None,
    };
    const RATE: usize = 48_000;
    const EACH: usize = RATE * 9 / 100;
    let sample = |at: usize| {
        let fading = 1. - (at % EACH) as f64 / EACH as f64;
        let turns = tones[at / EACH] * at as f64 / RATE as f64;
        ((turns * std::f64::consts::TAU).sin() * fading * 0.28 * 32767.).round() as i16
    };
    Some((0..tones.len() * EACH).map(sample).collect())
}

fn info_of(note: &Recording) -> VoiceInfo {
    VoiceInfo {
        seconds: note.length.as_secs_f32().round() as u32,
        bars: note.bars.clone(),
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
    let info = info_of(note);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_built_in_sounds_are_those_of_the_server() {
        for (name, tones_in_it) in [("chime", 3), ("pop", 2), ("drum", 2), ("notify", 2)] {
            let sound = tones(name).unwrap();
            assert_eq!(length(sound.len()), Duration::from_millis(90 * tones_in_it));
            assert!(sound.iter().any(|s| *s > 7000), "{name}");
        }
        assert!(tones("other").is_none());
    }
}
