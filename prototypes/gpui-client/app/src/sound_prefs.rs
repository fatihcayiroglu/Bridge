//! What this computer remembers about sound: which microphone and speaker were chosen, whether one
//! talks by holding a key, whether the microphone's echo canceller and noise suppressor are on, how loud
//! the soundboard is, and how a screen is shared. Whether one is muted is not kept.

use std::path::PathBuf;

use serde_json::json;

use crate::i18n::{self, Msg};
use crate::social::{LOUDNESS, Loudness};
use crate::state::{AppState, Command};

#[derive(Debug, Default)]
pub struct SoundPrefs {
    file: Option<PathBuf>,
    /// What was chosen, also while it is not plugged in. `None` is the system's own.
    pub(crate) input: Option<String>,
    pub(crate) output: Option<String>,
}

impl AppState {
    /// Take what `file` says, and keep later choices in it.
    pub fn keep_sound_in(&mut self, file: PathBuf) -> Vec<Command> {
        let kept = crate::kept::settings(&file).unwrap_or_default();
        let device = |key: &str| Some(kept[key].as_str()?.to_string());
        self.sound = SoundPrefs {
            file: Some(file),
            input: device("input"),
            output: device("output"),
        };
        self.voice_prefs.input_device = self.sound.input.clone();
        self.voice_prefs.output_device = self.sound.output.clone();
        self.voice_prefs.push_to_talk = kept["pushToTalk"] == true;
        // On unless turned off: a file of before them has none of them, and all are on.
        self.voice_prefs.echo_off = kept["echoCancellation"] == false;
        self.voice_prefs.noise_off = kept["noiseSuppression"] == false;
        self.voice_prefs.gain_off = kept["autoGainControl"] == false;
        let volumes = kept["people"].as_object().into_iter().flatten();
        let volumes = volumes.filter_map(|(user, percent)| {
            let percent = percent.as_u64().filter(|p| *p <= 200)?;
            Some((user.clone(), percent as u8))
        });
        self.voice_prefs.volumes = volumes.collect();
        self.world_near = kept["worldNear"] == true;
        self.share_how = crate::media::How::from_kept(&kept["share"]);
        // D15-05-10: who writes and reads the pictures.
        let processing = kept["videoProcessing"].as_str().unwrap_or_default();
        bridge_voice::video::Processing::from_key(processing).choose();
        let loudness = LOUDNESS.into_iter().find(|p| kept["soundboard"] == *p);
        self.sound_loudness = loudness.map_or_else(Loudness::default, Loudness);
        self.prefs_changed()
    }

    pub fn choose_loudness(&mut self, loudness: Loudness) {
        self.sound_loudness = loudness;
        self.keep_sound();
    }

    /// The echo canceller of the microphone, at once, also in a call.
    pub(crate) fn toggle_echo_cancellation(&mut self) -> Vec<Command> {
        self.voice_prefs.echo_off = !self.voice_prefs.echo_off;
        self.keep_sound();
        self.prefs_changed()
    }

    /// The noise suppressor of the microphone, at once, also in a call.
    pub(crate) fn toggle_noise_suppression(&mut self) -> Vec<Command> {
        self.voice_prefs.noise_off = !self.voice_prefs.noise_off;
        self.keep_sound();
        self.prefs_changed()
    }

    /// The automatic gain of the microphone, at once, also in a call.
    pub(crate) fn toggle_gain_control(&mut self) -> Vec<Command> {
        self.voice_prefs.gain_off = !self.voice_prefs.gain_off;
        self.keep_sound();
        self.prefs_changed()
    }

    pub(crate) fn hear_by_distance(&mut self, on: bool) {
        self.world_near = on;
        self.keep_sound();
    }

    /// Holds for what is sent from now on, and for what is read from the next call.
    pub(crate) fn choose_processing(&mut self, processing: bridge_voice::video::Processing) {
        processing.choose();
        self.keep_sound();
    }

    pub(crate) fn share_like(&mut self, change: impl FnOnce(&mut crate::media::How)) {
        change(&mut self.share_how);
        self.keep_sound();
    }

    pub(crate) fn keep_devices(&mut self) {
        self.sound.input = self.voice_prefs.input_device.clone();
        self.sound.output = self.voice_prefs.output_device.clone();
        self.keep_sound();
    }

    pub(crate) fn keep_sound(&mut self) {
        let Some(file) = &self.sound.file else {
            return;
        };
        let kept = json!({
            "input": self.sound.input,
            "output": self.sound.output,
            "pushToTalk": self.voice_prefs.push_to_talk,
            "echoCancellation": !self.voice_prefs.echo_off,
            "noiseSuppression": !self.voice_prefs.noise_off,
            "autoGainControl": !self.voice_prefs.gain_off,
            "soundboard": self.sound_loudness.0,
            "people": self.voice_prefs.volumes,
            "worldNear": self.world_near,
            "share": self.share_how.kept(),
            "videoProcessing": bridge_voice::video::Processing::chosen().key(),
        });
        if let Err(why) = bridge_shell::fsutil::write_atomic(file, kept.to_string().as_bytes()) {
            eprintln!("the choices about sound could not be kept: {why}");
            self.inbox.notice = Some(i18n::t(Msg::ActionFailed).into());
        }
    }
}

/// The choice of who writes the pictures is one for the whole program, so tests that set it, or plan by
/// it, take turns.
#[cfg(test)]
pub(crate) fn hold_processing() -> std::sync::MutexGuard<'static, ()> {
    static TURN: std::sync::Mutex<()> = std::sync::Mutex::new(());
    TURN.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{AudioDevices, DeviceChoice, NetEvent};

    fn devices(inputs: &[&str]) -> NetEvent {
        let device = |id: &&str| DeviceChoice {
            id: id.to_string(),
            name: id.to_string(),
            is_default: false,
        };
        NetEvent::AudioDevices(AudioDevices {
            inputs: inputs.iter().map(device).collect(),
            ..AudioDevices::default()
        })
    }

    #[test]
    fn each_person_is_heard_from_silent_to_twice_as_loud_and_the_others_as_before() {
        let mut s = AppState::default();
        // What the audio gets is the whole of it, at once.
        let sent = s.set_volume_of("ada", 0);
        assert_eq!(sent, [Command::VoicePrefs(s.voice_prefs.clone())]);
        assert_eq!(s.volume_of("ada"), 0, "silent is a volume too");
        s.set_volume_of("bob", 250);
        assert_eq!(s.volume_of("bob"), 200, "never more than twice as loud");
        s.set_volume_of("cem", 137);
        assert_eq!(s.volume_of("cem"), 137, "every percent between");
        assert_eq!(
            s.volume_of("dia"),
            100,
            "whoever was not changed is heard as before"
        );
        // Back to as before keeps nothing.
        s.set_volume_of("cem", 100);
        let kept: Vec<_> = s
            .voice_prefs
            .volumes
            .iter()
            .map(|(u, p)| (u.as_str(), *p))
            .collect();
        assert_eq!(kept, [("ada", 0), ("bob", 200)]);
    }

    /// The microphone and what is heard through are chosen apart, only among the devices there are, and the voice
    /// path is told at once (D29-05-07).
    #[test]
    fn microphone_and_speakers_are_chosen_apart_among_the_devices_there_are() {
        let device = |id: &str| DeviceChoice {
            id: id.to_string(),
            name: id.to_string(),
            is_default: false,
        };
        let mut s = AppState::default();
        s.apply(NetEvent::AudioDevices(AudioDevices {
            inputs: vec![device("mic"), device("headset-mic")],
            outputs: vec![device("speakers"), device("headset")],
            ..AudioDevices::default()
        }));
        let told = s.choose_audio_device(true, Some("headset-mic".into()));
        assert!(
            matches!(told.as_slice(), [Command::VoicePrefs(p)] if p.input_device.as_deref() == Some("headset-mic")),
            "{told:?}"
        );
        let told = s.choose_audio_device(false, Some("headset".into()));
        assert!(
            matches!(told.as_slice(), [Command::VoicePrefs(p)] if p.output_device.as_deref() == Some("headset")
            && p.input_device.as_deref() == Some("headset-mic")),
            "{told:?}"
        );
        // A device that is not there, or the one already chosen, changes nothing and tells nothing.
        assert!(
            s.choose_audio_device(false, Some("speakers-gone".into()))
                .is_empty()
        );
        assert!(
            s.choose_audio_device(true, Some("headset".into()))
                .is_empty(),
            "a speaker is no microphone"
        );
        assert!(
            s.choose_audio_device(true, Some("headset-mic".into()))
                .is_empty()
        );
        assert_eq!(s.voice_prefs.output_device.as_deref(), Some("headset"));
        // The system's own again.
        assert!(!s.choose_audio_device(false, None).is_empty());
        assert_eq!(s.voice_prefs.output_device, None);
    }

    #[test]
    fn choices_outlive_the_program_and_an_unplugged_device() {
        let _turn = super::hold_processing();
        let dir = std::env::temp_dir().join(format!("bridge-sound-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("sound.json");
        let mut s = AppState::default();
        s.keep_sound_in(file.clone());
        s.apply(devices(&["mic", "headset"]));
        s.choose_audio_device(true, Some("headset".into()));
        s.toggle_push_to_talk();
        s.toggle_mute();
        assert_eq!(
            s.toggle_gain_control(),
            [Command::VoicePrefs(s.voice_prefs.clone())],
            "applied at once"
        );
        assert_eq!(
            s.toggle_noise_suppression(),
            [Command::VoicePrefs(s.voice_prefs.clone())],
            "applied at once"
        );
        s.choose_loudness(Loudness(25));
        s.share_like(|how| how.mirror = false);
        s.hear_by_distance(true);
        s.set_volume_of("ada", 50);
        s.set_volume_of("bob", 150);
        s.set_volume_of("bob", 100);

        let mut later = AppState::default();
        let sent = later.keep_sound_in(file.clone());
        let prefs = &later.voice_prefs;
        assert!(prefs.push_to_talk && !prefs.muted);
        assert!(
            !prefs.echo_off && prefs.noise_off && prefs.gain_off,
            "the noise suppressor and the gain stay off, the echo canceller on"
        );
        let fresh = AppState::default().voice_prefs;
        assert!(!fresh.echo_off && !fresh.noise_off && !fresh.gain_off);
        assert_eq!(sent, [Command::VoicePrefs(prefs.clone())]);
        assert_eq!(later.sound_loudness, Loudness(25));
        assert!(later.world_near && !AppState::default().world_near);
        assert_eq!((later.volume_of("ada"), later.volume_of("bob")), (50, 100));
        assert_eq!(later.voice_prefs.volumes.len(), 1);
        assert!(!later.share_how.mirror && later.share_how.without_us);
        // Not plugged in now: the system's own, and the chosen one when it is back.
        later.apply(devices(&["mic"]));
        assert_eq!(later.voice_prefs.input_device, None);
        later.toggle_push_to_talk();
        later.apply(devices(&["mic", "headset"]));
        assert_eq!(later.voice_prefs.input_device.as_deref(), Some("headset"));
        // Another account on this computer hears the same.
        later.forget_account();
        assert_eq!(later.voice_prefs.input_device.as_deref(), Some("headset"));

        std::fs::write(&file, "not json").unwrap();
        let mut broken = AppState::default();
        broken.keep_sound_in(file);
        assert_eq!(broken.sound_loudness, Loudness::default());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn who_writes_the_pictures_outlives_the_program() {
        let _turn = super::hold_processing();
        use bridge_voice::video::{Codec, Processing};
        let dir = std::env::temp_dir().join(format!("bridge-processing-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("sound.json");
        let mut s = AppState::default();
        s.keep_sound_in(file.clone());
        s.choose_processing(Processing::Processor);
        assert!(
            std::fs::read_to_string(&file)
                .unwrap()
                .contains("\"videoProcessing\":\"processor\"")
        );
        Processing::Automatic.choose();
        AppState::default().keep_sound_in(file.clone());
        assert_eq!(Processing::chosen(), Processing::Processor);
        // The processor: VP8 only, sent and read, whoever is in the room.
        assert_eq!(Codec::best(&[Codec::Vp8, Codec::H264]), Codec::Vp8);
        assert!(!Codec::H264.read());
        // A file of before it, or a word it does not know, is Automatic.
        std::fs::write(&file, r#"{"videoProcessing":"gpu"}"#).unwrap();
        AppState::default().keep_sound_in(file);
        assert_eq!(Processing::chosen(), Processing::Automatic);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
