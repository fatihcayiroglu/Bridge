//! Voice calls on the phones: the desktop's media session (`bridge-voice`: mediasoup signalling over the same socket,
//! webrtc-rs, Opus) with the phone's own microphone and speaker.
//!
//! The app records 48 kHz mono 16-bit samples with the system's voice processing on (Android's
//! `VOICE_COMMUNICATION`, iOS's voice chat mode: the echo of the speaker is taken out there) and hands them over in
//! [`crate::Bridge::microphone`]; its speaker asks for what to play with [`crate::Bridge::speaker`], the others' sound
//! mixed. Both sides keep only a little, so that a stalled app does not make the call late.
//!
//! The call is in a voice channel's room, as on the web and the desktop; the world of that channel can be open at the
//! same time (`play.rs`), whose room it then shares. While a call goes on, the live connection stays when the app goes
//! behind others (the apps keep a service of the system for it: Android's foreground service, iOS's audio background
//! mode); otherwise it ends there.

use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use bridge_voice::{AudioSink, AudioSource, VoiceError, VoiceSession, audio::FRAME};
use serde_json::Value;

use crate::{Bridge, Changed, Trouble, bridge::Inner};

/// The most of the microphone kept for sending: 100 ms. What is older goes.
const MIC_KEPT: usize = 4_800;
/// The most kept of each person's sound: 200 ms.
const SOUND_KEPT: usize = 9_600;
/// A person's sound starts to play once this much is there (40 ms), so that a late packet does not break it up.
const SOUND_PRIMED: usize = 1_920;
/// The most a speaker asks for at once: 100 ms.
const SPEAKER_AT_MOST: usize = 4_800;
/// How long after their last sound somebody still counts as talking.
const TALKING_FOR: Duration = Duration::from_millis(400);

/// The microphone's samples, until the sender takes them.
#[derive(Debug, Default)]
pub(crate) struct Microphone {
    kept: Mutex<VecDeque<i16>>,
    pub(crate) muted: AtomicBool,
}

impl Microphone {
    pub(crate) fn hear(&self, pcm: &[i16]) {
        let mut kept = self.kept.lock().unwrap_or_else(PoisonError::into_inner);
        kept.extend(pcm.iter().copied());
        let over = kept.len().saturating_sub(MIC_KEPT);
        kept.drain(..over);
    }

    /// One frame of what was heard; silence where there is not enough, or while muted.
    fn frame(&self, pcm: &mut [i16; FRAME]) {
        let mut kept = self.kept.lock().unwrap_or_else(PoisonError::into_inner);
        let have = kept.len().min(FRAME);
        let muted = self.muted.load(Ordering::Relaxed);
        for (at, sample) in kept.drain(..have).enumerate() {
            pcm[at] = if muted { 0 } else { sample };
        }
        pcm[have..].fill(0);
    }
}

pub(crate) struct Source(pub(crate) Arc<Microphone>);

impl AudioSource for Source {
    fn next_frame(&mut self, pcm: &mut [i16; FRAME]) {
        self.0.frame(pcm);
    }
}

#[derive(Debug, Default)]
struct Voice {
    kept: VecDeque<i16>,
    playing: bool,
}

/// A sound of the soundboard being played: where it is, and how loud.
#[derive(Debug)]
struct Effect {
    sound: Arc<Vec<i16>>,
    at: usize,
    percent: u8,
}

/// The most sounds of the soundboard heard at once; a newer one takes the oldest one's place.
const EFFECTS_AT_ONCE: usize = 4;

/// The others' sound, one queue each, mixed when the speaker asks for it, with the sounds of the soundboard.
#[derive(Debug, Default)]
pub(crate) struct Speaker {
    voices: Mutex<HashMap<String, Voice>>,
    effects: Mutex<Vec<Effect>>,
    pub(crate) deaf: AtomicBool,
    /// Where the voices are heard from in the world of the call's channel, by producer: how loud in each ear. A
    /// voice not in it is heard as sent, in both.
    places: Mutex<HashMap<String, [f32; 2]>>,
    /// When the places were last worked out.
    placed_at: Mutex<Option<Instant>>,
}

/// How often the places of the voices are worked out again: people walk.
const PLACES_EVERY: Duration = Duration::from_millis(100);

impl Speaker {
    /// A sound of the soundboard, played from its start at `percent` of its loudness. Deaf hears none.
    pub(crate) fn sound(&self, sound: Arc<Vec<i16>>, percent: u8) {
        if self.deaf.load(Ordering::Relaxed) {
            return;
        }
        let mut effects = self.effects.lock().unwrap_or_else(PoisonError::into_inner);
        if effects.len() >= EFFECTS_AT_ONCE {
            effects.remove(0);
        }
        effects.push(Effect {
            sound,
            at: 0,
            percent: percent.min(100),
        });
    }

    /// Where the voices are heard from now, by producer.
    pub(crate) fn place(&self, places: HashMap<String, [f32; 2]>) {
        *self.places.lock().unwrap_or_else(PoisonError::into_inner) = places;
    }

    /// Whether the places are due to be worked out again; marks them as being.
    fn places_due(&self) -> bool {
        let mut at = self
            .placed_at
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let due = at.is_none_or(|at| at.elapsed() >= PLACES_EVERY);
        if due {
            *at = Some(Instant::now());
        }
        due
    }

    /// For one ear and the other.
    fn mix(&self, count: usize) -> [Vec<i32>; 2] {
        let count = count.min(SPEAKER_AT_MOST);
        let mut sum = [vec![0i32; count], vec![0i32; count]];
        let mut voices = self.voices.lock().unwrap_or_else(PoisonError::into_inner);
        let places = self.places.lock().unwrap_or_else(PoisonError::into_inner);
        let deaf = self.deaf.load(Ordering::Relaxed);
        for (producer, voice) in voices.iter_mut() {
            if !voice.playing && voice.kept.len() >= SOUND_PRIMED {
                voice.playing = true;
            }
            if !voice.playing {
                continue;
            }
            let ears = places.get(producer).copied().unwrap_or([1.0, 1.0]);
            let have = voice.kept.len().min(count);
            for (at, sample) in voice.kept.drain(..have).enumerate() {
                for (ear, sum) in sum.iter_mut().enumerate() {
                    sum[at] += (f32::from(sample) * ears[ear]) as i32;
                }
            }
            if voice.kept.is_empty() {
                voice.playing = false;
            }
        }
        let mut effects = self.effects.lock().unwrap_or_else(PoisonError::into_inner);
        for effect in effects.iter_mut() {
            let left = &effect.sound[effect.at.min(effect.sound.len())..];
            let have = left.len().min(count);
            for (at, sample) in left[..have].iter().enumerate() {
                let sample = i32::from(*sample) * i32::from(effect.percent) / 100;
                sum[0][at] += sample;
                sum[1][at] += sample;
            }
            effect.at += have;
        }
        effects.retain(|effect| effect.at < effect.sound.len());
        if deaf {
            effects.clear();
            return [vec![0; count], vec![0; count]];
        }
        sum
    }

    /// Both ears in one, as a phone's single speaker plays it.
    pub(crate) fn mixed(&self, count: usize) -> Vec<i16> {
        let [left, right] = self.mix(count);
        left.into_iter()
            .zip(right)
            .map(|(l, r)| loud((l + r) / 2))
            .collect()
    }

    /// Left and right, one after the other.
    pub(crate) fn mixed_stereo(&self, count: usize) -> Vec<i16> {
        let [left, right] = self.mix(count);
        left.into_iter()
            .zip(right)
            .flat_map(|(l, r)| [loud(l), loud(r)])
            .collect()
    }
}

fn loud(sum: i32) -> i16 {
    sum.clamp(i32::from(i16::MIN), i32::from(i16::MAX)) as i16
}

/// How loud in each ear: straight ahead is as loud as without a place; to a side only the other ear hears less (as
/// the desktop's `bridge_voice::devices::Place`).
fn ears(heard: bridge_play::world::Heard) -> [f32; 2] {
    let (gain, pan) = (heard.gain.clamp(0., 1.), heard.pan.clamp(-1., 1.));
    [gain * (1. - pan).min(1.), gain * (1. + pan).min(1.)]
}

pub(crate) struct Sink(pub(crate) Arc<Speaker>);

impl AudioSink for Sink {
    fn on_frame(&self, producer: &str, pcm: &[i16]) {
        let mut voices = self.0.voices.lock().unwrap_or_else(PoisonError::into_inner);
        let voice = voices.entry(producer.to_owned()).or_default();
        voice.kept.extend(pcm.iter().copied());
        let over = voice.kept.len().saturating_sub(SOUND_KEPT);
        voice.kept.drain(..over);
    }
}

/// Somebody else in the call.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct CallPerson {
    pub user_id: String,
    pub name: String,
    pub muted: bool,
    pub deafened: bool,
    /// Something of them could be heard just now.
    pub talking: bool,
}

/// The call this phone is in.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct CallView {
    pub server_id: String,
    pub channel_id: String,
    /// Still being let in; nothing is sent or heard yet.
    pub joining: bool,
    /// Only heard, as a listener of a stage: there is no microphone to mute.
    pub listening: bool,
    pub muted: bool,
    pub deafened: bool,
    /// The others, by name.
    pub people: Vec<CallPerson>,
    /// Whose pictures there are (`video.rs`).
    pub videos: Vec<crate::CallVideo>,
    /// The camera is on.
    pub camera: bool,
    /// The screen is being shared (separate from the camera).
    pub screen: bool,
}

/// Why a call ended without being left.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum CallEnd {
    /// The connection went; the server forgot the room with it.
    Lost,
    /// The room is full.
    Full,
    /// Not allowed in this channel.
    Forbidden,
    /// The call could not be set up.
    Failed,
}

pub(crate) struct Call {
    pub(crate) server_id: String,
    pub(crate) channel_id: String,
    pub(crate) microphone: Arc<Microphone>,
    pub(crate) speaker: Arc<Speaker>,
    /// Only heard: a listener of a stage opens no microphone.
    pub(crate) listening: bool,
    pub(crate) session: Option<Arc<VoiceSession>>,
    /// The others' pictures, until the app takes them (`video.rs`).
    pub(crate) pictures: Arc<crate::video::Pictures>,
    /// The camera, while it is on.
    pub(crate) camera: Option<Arc<crate::video::Camera>>,
    pub(crate) screen: Option<Arc<crate::video::Camera>>,
    /// Which call this is, so that a join that comes back late does not take a newer one's place.
    turn: u64,
}

impl std::fmt::Debug for Call {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Call")
            .field("channel_id", &self.channel_id)
            .field("joined", &self.session.is_some())
            .finish_non_exhaustive()
    }
}

/// The call, and how the last one ended.
#[derive(Debug, Default)]
pub(crate) struct Calls {
    pub(crate) now: Option<Call>,
    pub(crate) ended: Option<CallEnd>,
    turns: u64,
    /// The stage this phone is at (`stage.rs`); its sound is the call.
    pub(crate) stage: Option<crate::stage::StageHere>,
    /// The soundboard heard in the call (`soundboard.rs`).
    pub(crate) board: crate::soundboard::Board,
}

impl Inner {
    pub(crate) fn calls(&self) -> std::sync::MutexGuard<'_, Calls> {
        self.calls.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The channel of the call, if there is one.
    pub(crate) fn call_channel(&self) -> Option<String> {
        self.calls()
            .now
            .as_ref()
            .map(|call| call.channel_id.clone())
    }

    /// Passes what the server says about the room to the call.
    pub(crate) fn call_event(&self, event: &str, payload: &Value) {
        if !(event.starts_with("sfu:") || event.starts_with("voice:")) {
            return;
        }
        let session = self
            .calls()
            .now
            .as_ref()
            .and_then(|call| call.session.clone());
        if let Some(session) = session {
            let (event, payload) = (event.to_owned(), payload.clone());
            let watcher = self.watcher.clone();
            crate::spawn(async move {
                let _ = session.handle_event(&event, &payload).await;
                // Somebody came who cannot show what the camera writes, or went.
                if event == "sfu:video-codecs" {
                    let _ = session.settle_codecs().await;
                }
                watcher.changed(Changed::Call);
            });
        }
    }

    /// The connection went: the server forgot the room, and the stage, so the call is over here too.
    pub(crate) fn call_lost(&self) {
        let stage = self.calls().stage.take().is_some();
        if self.end_call(Some(CallEnd::Lost)).is_none() && stage {
            self.calls().ended = Some(CallEnd::Lost);
            self.tell(Changed::Call);
        }
    }

    /// Signed out: the call goes without a word to the server, whose socket goes too.
    pub(crate) fn call_gone(&self) {
        let call = {
            let mut calls = self.calls();
            calls.stage = None;
            calls.now.take()
        };
        self.kept_up();
        if let Some(call) = &call {
            if let Some(camera) = &call.camera {
                camera.end();
            }
            if let Some(screen) = &call.screen {
                screen.end();
            }
        }
        if let Some(session) = call.and_then(|call| call.session) {
            crate::spawn(async move { session.close_local().await });
        }
    }

    /// The speaker of the call between two people or of the call, its voices placed where their people stand in the
    /// world of the call's channel.
    fn speaker_now(&self) -> Option<Arc<Speaker>> {
        if let Some((_, speaker)) = self.ring_audio() {
            return Some(speaker);
        }
        let (speaker, session, channel) = {
            let calls = self.calls();
            let call = calls.now.as_ref()?;
            (
                call.speaker.clone(),
                call.session.clone(),
                call.channel_id.clone(),
            )
        };
        if speaker.places_due() {
            let heard = self.heard_in_world(&channel);
            let places = match (heard, session) {
                (Some(heard), Some(session)) => session
                    .owners()
                    .into_iter()
                    .filter_map(|(producer, user)| Some((producer, ears(*heard.get(&user)?))))
                    .collect(),
                _ => HashMap::new(),
            };
            speaker.place(places);
        }
        Some(speaker)
    }

    /// Ends the call here; `why` is kept for the screen when it was not left on purpose.
    pub(crate) fn end_call(&self, why: Option<CallEnd>) -> Option<(String, String)> {
        let mut calls = self.calls();
        let call = calls.now.take()?;
        if why.is_some() {
            calls.ended = why;
        }
        drop(calls);
        if let Some(camera) = &call.camera {
            camera.end();
        }
        if let Some(screen) = &call.screen {
            screen.end();
        }
        self.kept_up();
        if let Some(session) = call.session {
            crate::spawn(async move {
                if why.is_some() {
                    session.close_local().await;
                } else {
                    session.leave().await;
                }
            });
        }
        self.tell(Changed::Call);
        Some((call.server_id, call.channel_id))
    }
}

fn end_of(error: &VoiceError) -> CallEnd {
    let VoiceError::Api(bridge_net::ApiError::Refused { payload, .. }) = error else {
        return CallEnd::Failed;
    };
    match payload.get("code").and_then(Value::as_str) {
        Some("FULL") => CallEnd::Full,
        Some("FORBIDDEN" | "NOT_ALLOWED" | "NO_ACCESS") => CallEnd::Forbidden,
        _ => CallEnd::Failed,
    }
}

impl Inner {
    /// Into the call of a channel: with the microphone (muted from the start where `muted`), or only to hear it
    /// (`listen`, a stage's listener). What call there was is left first; a stage is not.
    pub(crate) async fn connect_call(
        self: &Arc<Self>,
        server_id: String,
        channel_id: String,
        listen: bool,
        muted: bool,
    ) -> Result<(), Trouble> {
        let inner = self.clone();
        let rt = inner.live()?;
        inner.end_call(None);
        let world = inner.state().play.place.clone();
        if world.is_some_and(|(_, channel)| channel != channel_id) {
            inner.leave_world();
        }
        let microphone = Arc::new(Microphone::default());
        microphone.muted.store(muted, Ordering::Relaxed);
        let speaker = Arc::new(Speaker::default());
        let turn = {
            let mut calls = inner.calls();
            calls.turns += 1;
            calls.ended = None;
            calls.now = Some(Call {
                server_id: server_id.clone(),
                channel_id: channel_id.clone(),
                microphone: microphone.clone(),
                speaker: speaker.clone(),
                listening: listen,
                session: None,
                pictures: Arc::default(),
                camera: None,
                screen: None,
                turn: calls.turns,
            });
            calls.turns
        };
        inner.tell(Changed::Call);
        inner.kept_up();
        let source: Option<Box<dyn AudioSource>> = match listen {
            true => None,
            false => Some(Box::new(Source(microphone))),
        };
        let sink = Arc::new(Sink(speaker));
        let generation = rt.generation();
        let joined = VoiceSession::join_for_generation_until(
            rt,
            generation,
            &channel_id,
            Some(&server_id),
            source,
            sink,
            std::future::pending(),
        )
        .await;
        let late = {
            let mut calls = inner.calls();
            let ours = calls.now.as_ref().is_some_and(|call| call.turn == turn);
            match joined {
                Ok(session) if ours => {
                    if let Some(call) = calls.now.as_mut() {
                        call.session = Some(session.clone());
                        inner.watch_pictures(session.clone(), call.pictures.clone());
                        // What was chosen while the call was being set up, or before it, is told now.
                        let muted = call.microphone.muted.load(Ordering::Relaxed);
                        let deaf = call.speaker.deaf.load(Ordering::Relaxed);
                        if muted || deaf {
                            crate::spawn(async move {
                                let _ = session.tell_state(muted, deaf).await;
                            });
                        }
                    }
                    Ok(None)
                }
                // Left, or another call begun, while this one was being set up.
                Ok(session) => Ok(Some(session)),
                Err(error) => {
                    if ours {
                        calls.now = None;
                        calls.ended = Some(end_of(&error));
                    }
                    Err(error)
                }
            }
        };
        inner.kept_up();
        inner.tell(Changed::Call);
        match late {
            Ok(Some(session)) => {
                session.leave().await;
                Ok(())
            }
            Ok(None) | Err(VoiceError::Api(bridge_net::ApiError::Refused { .. })) => Ok(()),
            Err(VoiceError::Api(error)) => Err(inner.heard::<()>(Err(error)).unwrap_err()),
            // The screen reads why from `call_ended`.
            Err(_) => Ok(()),
        }
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// Goes into the call of a voice channel, with the microphone on. A call in another channel is left first, and so
    /// is the world of another channel, and a stage; the world of this one stays.
    pub async fn join_call(&self, server_id: String, channel_id: String) -> Result<(), Trouble> {
        self.leave_stage_here().await;
        self.inner_arc()
            .connect_call(server_id, channel_id, false, false)
            .await
    }

    /// Leaves the call; the world of its channel, if open, is left too, since the room goes with it.
    pub async fn leave_call(&self) {
        self.leave_stage_here().await;
        let inner = self.inner_arc();
        let Some((_, channel_id)) = inner.end_call(None) else {
            return;
        };
        let world = inner.state().play.place.clone();
        if world.is_some_and(|(_, channel)| channel == channel_id) {
            self.leave_world();
        }
    }

    /// The call, if this phone is in one.
    pub fn call(&self) -> Option<CallView> {
        let inner = self.inner_arc();
        let calls = inner.calls();
        let call = calls.now.as_ref()?;
        let muted = call.microphone.muted.load(Ordering::Relaxed);
        let deafened = call.speaker.deaf.load(Ordering::Relaxed);
        let Some(session) = &call.session else {
            return Some(CallView {
                server_id: call.server_id.clone(),
                channel_id: call.channel_id.clone(),
                joining: true,
                listening: call.listening,
                muted,
                deafened,
                people: vec![],
                videos: vec![],
                camera: call.camera.is_some(),
                screen: call.screen.is_some(),
            });
        };
        let stats = session.stats();
        let now = Instant::now();
        let talking: Vec<&String> = stats
            .heard
            .iter()
            .filter(|(_, at)| now.saturating_duration_since(**at) < TALKING_FOR)
            .filter_map(|(producer, _)| stats.owners.get(producer))
            .collect();
        let mut people: Vec<CallPerson> = stats
            .people
            .iter()
            .map(|(user_id, name)| {
                let about = stats.about.get(user_id).cloned().unwrap_or_default();
                CallPerson {
                    user_id: user_id.clone(),
                    name: name.clone(),
                    muted: about.muted,
                    deafened: about.deafened,
                    talking: talking.contains(&user_id),
                }
            })
            .collect();
        people.sort_by_key(|a| a.name.to_lowercase());
        Some(CallView {
            server_id: call.server_id.clone(),
            channel_id: call.channel_id.clone(),
            joining: false,
            listening: call.listening,
            muted,
            deafened,
            people,
            videos: inner.call_videos(&stats, &call.pictures),
            camera: call.camera.is_some(),
            screen: call.screen.is_some(),
        })
    }

    /// How the last call ended, if it was not left; read once.
    pub fn call_ended(&self) -> Option<CallEnd> {
        self.inner_arc().calls().ended.take()
    }

    /// Mutes the microphone or the speaker, and tells the others. Deaf is muted too, as on the web.
    pub async fn set_call_quiet(&self, muted: bool, deafened: bool) -> Result<(), Trouble> {
        let inner = self.inner_arc().clone();
        let muted = muted || deafened;
        let session = {
            let calls = inner.calls();
            let Some(call) = calls.now.as_ref() else {
                return Ok(());
            };
            call.microphone.muted.store(muted, Ordering::Relaxed);
            call.speaker.deaf.store(deafened, Ordering::Relaxed);
            call.session.clone()
        };
        inner.tell(Changed::Call);
        inner.stage_tell(muted, false);
        if let Some(session) = session {
            session
                .tell_state(muted, deafened)
                .await
                .map_err(|error| match error {
                    VoiceError::Api(error) => inner.heard::<()>(Err(error)).unwrap_err(),
                    _ => Trouble::Unexpected,
                })?;
        }
        Ok(())
    }

    /// What the microphone heard, for a call in a channel or between two people (`ring.rs`): 48 kHz, mono, 16-bit samples, little-endian (as Android's `AudioRecord` and iOS's
    /// buffers give them), any length.
    pub fn microphone(&self, pcm: Vec<u8>) {
        let (pairs, _) = pcm.as_chunks::<2>();
        let samples: Vec<i16> = pairs.iter().map(|b| i16::from_le_bytes(*b)).collect();
        let inner = self.inner_arc();
        if let Some((microphone, _)) = inner.ring_audio() {
            microphone.hear(&samples);
        }
        let calls = inner.calls();
        let Some(call) = calls.now.as_ref().filter(|call| !call.listening) else {
            return;
        };
        call.microphone.hear(&samples);
        let on_stage = calls.stage.is_some();
        drop(calls);
        if on_stage {
            let peak = samples
                .iter()
                .map(|s| i32::from(*s).abs())
                .max()
                .unwrap_or(0);
            inner.stage_heard(peak);
        }
    }

    /// What the speaker plays next: `count` samples (48 kHz, mono, 16 bits, little-endian), silence where nothing
    /// came. At most 100 ms at once. In the world of the call's channel, the others are as loud as they are near.
    pub fn speaker(&self, count: u32) -> Vec<u8> {
        let samples = match self.inner_arc().speaker_now() {
            Some(speaker) => speaker.mixed(count as usize),
            None => vec![0; (count as usize).min(SPEAKER_AT_MOST)],
        };
        samples.iter().flat_map(|s| s.to_le_bytes()).collect()
    }

    /// As [`Bridge::speaker`], for both ears: `count` pairs of samples, left then right. In the world of the call's
    /// channel, the others are heard from where they stand.
    pub fn speaker_stereo(&self, count: u32) -> Vec<u8> {
        let samples = match self.inner_arc().speaker_now() {
            Some(speaker) => speaker.mixed_stereo(count as usize),
            None => vec![0; 2 * (count as usize).min(SPEAKER_AT_MOST)],
        };
        samples.iter().flat_map(|s| s.to_le_bytes()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn voices_are_heard_from_where_their_people_stand() {
        let speaker = Speaker::default();
        let voice = |speaker: &Speaker, producer: &str| {
            let mut voices = speaker.voices.lock().unwrap();
            let one = voices.entry(producer.to_owned()).or_default();
            one.kept.extend(std::iter::repeat_n(1_000, SOUND_PRIMED));
        };
        voice(&speaker, "near");
        voice(&speaker, "right");
        let right = ears(bridge_play::world::Heard {
            gain: 0.5,
            pan: 1.0,
        });
        assert_eq!(
            right,
            [0.0, 0.5],
            "far off to the right: only the right ear, half as loud"
        );
        speaker.place(HashMap::from([("right".to_owned(), right)]));
        let both = speaker.mixed_stereo(2);
        assert_eq!(both, vec![1_000, 1_500, 1_000, 1_500], "left then right");
        assert_eq!(
            speaker.mixed(2),
            vec![1_250, 1_250],
            "one speaker plays both ears in one"
        );
        assert_eq!(
            ears(bridge_play::world::Heard {
                gain: 1.0,
                pan: 0.0
            }),
            [1.0, 1.0],
            "straight ahead is as sent"
        );
        assert!(speaker.places_due());
        assert!(!speaker.places_due(), "not again at once");
    }

    #[test]
    fn the_microphone_keeps_only_the_latest_and_sends_silence_when_muted() {
        let mic = Microphone::default();
        let old: Vec<i16> = vec![1; MIC_KEPT];
        mic.hear(&old);
        mic.hear(&[7; FRAME]);
        let mut pcm = [0; FRAME];
        mic.frame(&mut pcm);
        assert!(pcm.iter().all(|&s| s == 1), "the oldest frame went first");
        let left = mic.kept.lock().unwrap().len();
        assert_eq!(left, MIC_KEPT - FRAME, "no more than 100 ms is ever kept");
        mic.muted.store(true, Ordering::Relaxed);
        mic.frame(&mut pcm);
        assert!(
            pcm.iter().all(|&s| s == 0),
            "muted is silence, and what was heard is still used up"
        );
        assert_eq!(mic.kept.lock().unwrap().len(), MIC_KEPT - 2 * FRAME);
        let empty = Microphone::default();
        empty.hear(&[5; 10]);
        empty.frame(&mut pcm);
        assert_eq!(&pcm[..10], &[5; 10]);
        assert!(
            pcm[10..].iter().all(|&s| s == 0),
            "too little is padded with silence"
        );
    }

    #[test]
    fn a_sound_of_the_soundboard_plays_at_once_over_the_voices_and_deaf_hears_none() {
        let speaker = Speaker::default();
        speaker.sound(Arc::new(vec![10_000; 1_500]), 50);
        let first = speaker.mixed(960);
        assert!(
            first.iter().all(|&s| s == 5_000),
            "at once, at half its loudness"
        );
        let rest = speaker.mixed(960);
        assert!(rest[..540].iter().all(|&s| s == 5_000));
        assert!(
            rest[540..].iter().all(|&s| s == 0),
            "and it ends where it ends"
        );
        assert!(
            speaker.effects.lock().unwrap().is_empty(),
            "a sound that ended is gone"
        );
        for n in 0..EFFECTS_AT_ONCE + 2 {
            speaker.sound(Arc::new(vec![n as i16 + 1; 100]), 100);
        }
        assert_eq!(
            speaker.effects.lock().unwrap().len(),
            EFFECTS_AT_ONCE,
            "a few at once, the newest"
        );
        speaker.deaf.store(true, Ordering::Relaxed);
        assert!(speaker.mixed(100).iter().all(|&s| s == 0));
        assert!(
            speaker.effects.lock().unwrap().is_empty(),
            "deaf drops what was playing"
        );
        speaker.sound(Arc::new(vec![1; 100]), 100);
        assert!(
            speaker.effects.lock().unwrap().is_empty(),
            "and takes nothing new"
        );
    }

    #[test]
    fn the_speaker_mixes_the_others_and_waits_for_a_little_of_each_before_it_plays() {
        let speaker = Arc::new(Speaker::default());
        let sink = Sink(speaker.clone());
        sink.on_frame("a", &[20_000; 960]);
        assert_eq!(
            speaker.mixed(960),
            vec![0; 960],
            "20 ms is not yet enough to start"
        );
        sink.on_frame("a", &[20_000; 960]);
        sink.on_frame("b", &[20_000; 1920]);
        let mixed = speaker.mixed(960);
        assert!(
            mixed.iter().all(|&s| s == i16::MAX),
            "two loud voices are clipped, not wrapped round"
        );
        sink.on_frame("b", &[-100; 4_000]);
        let mixed = speaker.mixed(2_000);
        assert!(mixed[..960].iter().all(|&s| s == i16::MAX));
        assert!(
            mixed[960..].iter().all(|&s| s == -100),
            "a voice that ran out stops, the other goes on"
        );
        assert_eq!(
            speaker.mixed(100_000).len(),
            SPEAKER_AT_MOST,
            "no more than 100 ms at once"
        );
        speaker.deaf.store(true, Ordering::Relaxed);
        sink.on_frame("a", &[9; 4_000]);
        assert!(
            speaker.mixed(960).iter().all(|&s| s == 0),
            "deaf hears nothing"
        );
        let sink = Sink(Arc::new(Speaker::default()));
        sink.on_frame("c", &vec![1; SOUND_KEPT * 2]);
        assert_eq!(
            sink.0.voices.lock().unwrap()["c"].kept.len(),
            SOUND_KEPT,
            "no more than 200 ms of anybody"
        );
    }
}
