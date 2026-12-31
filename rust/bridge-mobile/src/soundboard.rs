//! The soundboard of a server on the phones (A8), as the desktop has it (`prototypes/gpui-client/app/src/social/assets.rs`):
//! its sounds and the ones every server has, played into the call of a voice channel or a stage for everybody in it,
//! and heard when somebody else plays one. The server decides who may play (`soundboard:play`, the same permission as
//! speaking) and sends the sound to the others; this phone hears its own at once. Sounds are read by the core
//! (`bridge_voice::sound_file`) and mixed into the call's speaker, so that deafened hears none of them.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::Arc,
    time::{Duration, Instant},
};

use bridge_net::{SoundQuery, SoundView};
use serde_json::{Value, json};

use crate::{Bridge, Changed, Trouble, bridge::Inner};

/// The server plays this many in that time and leaves the others out without a word.
const PLAYS: usize = 6;
const PLAYS_IN: Duration = Duration::from_secs(5);
/// How loud a sound of the soundboard is, in per cent of itself.
const LOUDNESS: u8 = 80;
/// Sounds kept read, so that one played again is heard at once.
const KEPT: usize = 16;
/// The most people listed as having played sounds in the call.
const PLAYERS: usize = 24;
/// The longest a file of the soundboard may be (the server takes no more).
const FILE_AT_MOST: usize = 2 * 1024 * 1024;

/// One sound of the soundboard.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct SoundRow {
    pub id: String,
    pub name: String,
    pub emoji: String,
    /// Every server has it.
    pub built_in: bool,
    /// Not for this person in the call it would be played in.
    pub locked: bool,
}

/// Somebody else played a sound; read once.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct SoundHeard {
    pub user_id: String,
    pub who: String,
    pub name: String,
    /// Their sounds are not heard here, as this person chose.
    pub hushed: bool,
}

/// Somebody who played sounds in the call, and whether this person hears them.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct SoundPlayer {
    pub user_id: String,
    pub name: String,
    pub hushed: bool,
}

#[derive(Debug, Default)]
pub(crate) struct Board {
    /// The sounds listed last: where each one is.
    known: HashMap<String, String>,
    /// When sounds were played here lately.
    played: VecDeque<Instant>,
    /// Read sounds, by where they are; the newest last.
    kept: VecDeque<(String, Arc<Vec<i16>>)>,
    heard: Option<SoundHeard>,
    /// People whose sounds are not heard.
    hushed: HashSet<String>,
    /// Who played sounds in the call, the latest first: (id, name).
    players: VecDeque<(String, String)>,
}

impl Board {
    /// Whether one more may be played now; it is counted when it may.
    fn may_play(&mut self, now: Instant) -> Result<(), Duration> {
        while self
            .played
            .front()
            .is_some_and(|at| now.duration_since(*at) >= PLAYS_IN)
        {
            self.played.pop_front();
        }
        if self.played.len() >= PLAYS {
            let oldest = self.played.front().copied().unwrap_or(now);
            return Err(PLAYS_IN.saturating_sub(now.duration_since(oldest)));
        }
        self.played.push_back(now);
        Ok(())
    }

    fn kept(&mut self, url: &str) -> Option<Arc<Vec<i16>>> {
        let at = self.kept.iter().position(|(of, _)| of == url)?;
        let one = self.kept.remove(at)?;
        let sound = one.1.clone();
        self.kept.push_back(one);
        Some(sound)
    }

    fn played_by(&mut self, user_id: &str, name: &str) {
        self.players.retain(|(id, _)| id != user_id);
        self.players
            .push_front((user_id.to_owned(), name.to_owned()));
        self.players.truncate(PLAYERS);
    }

    fn keep(&mut self, url: String, sound: Arc<Vec<i16>>) {
        self.kept.retain(|(of, _)| *of != url);
        if self.kept.len() >= KEPT {
            self.kept.pop_front();
        }
        self.kept.push_back((url, sound));
    }
}

/// Where a sound may be fetched from: the server's own soundboard files, or one that every client makes.
fn fetchable(url: &str) -> bool {
    if let Some(name) = url.strip_prefix("bridge-sound:") {
        return bridge_voice::sound_file::built_in(name).is_some();
    }
    url.strip_prefix("/uploads/soundboard/")
        .is_some_and(|name| {
            !name.is_empty()
                && name.len() <= 200
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                && !name.contains("..")
        })
}

/// Somebody else's play, read from the server's broadcast: (channel, url, name, who by id, who by name).
fn played(payload: &Value) -> Option<(String, String, String, String, String)> {
    let text = |v: &Value, key: &str| v.get(key)?.as_str().map(str::to_owned);
    let by = payload.get("playedBy")?;
    let who = text(by, "displayName")
        .filter(|n| !n.is_empty())
        .or_else(|| text(by, "username"))?;
    Some((
        text(payload, "channelId")?,
        text(payload, "soundUrl")?,
        text(payload, "soundName").unwrap_or_default(),
        text(by, "id")?,
        who,
    ))
}

impl Inner {
    fn board(&self) -> std::sync::MutexGuard<'_, crate::call::Calls> {
        self.calls()
    }

    /// Reads a sound and plays it into the call, if the call is still there.
    fn sound_into_call(self: &Arc<Self>, url: String) {
        let speaker = self.calls().now.as_ref().map(|call| call.speaker.clone());
        let Some(speaker) = speaker else {
            return;
        };
        if let Some(sound) = self.board().board.kept(&url) {
            speaker.sound(sound, LOUDNESS);
            return;
        }
        let inner = self.clone();
        crate::spawn(async move {
            let sound = match url.strip_prefix("bridge-sound:") {
                Some(name) => bridge_voice::sound_file::built_in(name),
                None => {
                    let Ok(session) = inner.session() else {
                        return;
                    };
                    let Ok((_, file)) = inner.api.download(&session, &url).await else {
                        return;
                    };
                    if file.len() > FILE_AT_MOST {
                        return;
                    }
                    let read =
                        tokio::task::spawn_blocking(move || bridge_voice::sound_file::decode(file));
                    read.await.ok().and_then(Result::ok)
                }
            };
            let Some(sound) = sound.map(Arc::new) else {
                return;
            };
            inner.board().board.keep(url, sound.clone());
            speaker.sound(sound, LOUDNESS);
        });
    }

    /// Somebody else played a sound in the call this phone is in.
    pub(crate) fn sound_event(self: &Arc<Self>, event: &str, payload: &Value) {
        if event != "soundboard:play" {
            return;
        }
        let Some((channel_id, url, name, user_id, who)) = played(payload) else {
            return;
        };
        if self.call_channel().as_deref() != Some(&channel_id) || !fetchable(&url) {
            return;
        }
        let hushed = {
            let mut calls = self.board();
            let hushed = calls.board.hushed.contains(&user_id);
            calls.board.played_by(&user_id, &who);
            calls.board.heard = Some(SoundHeard {
                user_id,
                who,
                name,
                hushed,
            });
            hushed
        };
        self.tell(Changed::Call);
        if !hushed {
            self.sound_into_call(url);
        }
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// The sounds of a server's soundboard and the ones every server has, found by their words; whether each may be
    /// played is said for the call this phone is in.
    pub async fn sounds(
        &self,
        server_id: String,
        search: String,
    ) -> Result<Vec<SoundRow>, Trouble> {
        let inner = self.inner_arc().clone();
        let session = inner.session()?;
        let channel = inner.call_channel();
        let query = SoundQuery {
            view: SoundView::All,
            channel,
            search: search.trim().chars().take(64).collect(),
        };
        let page = inner.heard(inner.api.sounds(&session, &server_id, &query, None).await)?;
        let mut calls = inner.board();
        calls.board.known = page
            .items
            .iter()
            .map(|sound| (sound.id.clone(), sound.url.clone()))
            .collect();
        Ok(page
            .items
            .into_iter()
            .map(|sound| SoundRow {
                built_in: sound.built_in(),
                id: sound.id,
                name: sound.name,
                emoji: sound.emoji,
                locked: sound.locked,
            })
            .collect())
    }

    /// Plays a sound of the list into the call, for everybody in it; this phone hears it at once. Too many in a few
    /// seconds wait, as the server would leave them out.
    pub async fn play_sound(&self, sound_id: String) -> Result<(), Trouble> {
        let inner = self.inner_arc().clone();
        let rt = inner.live()?;
        let Some(channel_id) = inner.call_channel() else {
            return Err(Trouble::NotAllowed);
        };
        let url = {
            let mut calls = inner.board();
            let url = calls.board.known.get(&sound_id).cloned();
            let Some(url) = url.filter(|url| fetchable(url)) else {
                return Err(Trouble::Gone);
            };
            if let Err(wait) = calls.board.may_play(Instant::now()) {
                return Err(Trouble::Wait {
                    seconds: wait.as_secs().max(1),
                });
            }
            url
        };
        let play = json!({ "channelId": channel_id, "soundId": sound_id });
        inner.heard(rt.emit("soundboard:play", play).await)?;
        inner.sound_into_call(url);
        Ok(())
    }

    /// Who played a sound last in the call, once.
    pub fn sound_heard(&self) -> Option<SoundHeard> {
        self.inner_arc().board().board.heard.take()
    }

    /// Who played sounds in this call, the latest first, and whether they are heard here.
    pub fn sound_players(&self) -> Vec<SoundPlayer> {
        let inner = self.inner_arc();
        let calls = inner.board();
        let board = &calls.board;
        board
            .players
            .iter()
            .map(|(user_id, name)| SoundPlayer {
                hushed: board.hushed.contains(user_id),
                user_id: user_id.clone(),
                name: name.clone(),
            })
            .collect()
    }

    /// Whether the sounds somebody plays are heard here.
    pub fn hush_sounds_of(&self, user_id: String, hushed: bool) {
        let inner = self.inner_arc();
        let mut calls = inner.board();
        match hushed {
            true => calls.board.hushed.insert(user_id),
            false => calls.board.hushed.remove(&user_id),
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn six_sounds_in_five_seconds_and_then_a_wait() {
        let mut board = Board::default();
        let t = Instant::now();
        for n in 0..PLAYS as u64 {
            assert!(board.may_play(t + Duration::from_millis(n * 100)).is_ok());
        }
        let wait = board.may_play(t + Duration::from_secs(1)).unwrap_err();
        assert_eq!(
            wait,
            Duration::from_secs(4),
            "until the oldest is five seconds old"
        );
        assert!(board.may_play(t + PLAYS_IN).is_ok(), "then one more");
    }

    #[test]
    fn only_the_servers_own_soundboard_files_and_the_built_in_sounds_are_fetched() {
        assert!(fetchable("bridge-sound:pop"));
        assert!(!fetchable("bridge-sound:nothing"));
        assert!(fetchable("/uploads/soundboard/a1b2-c3.ogg"));
        for url in [
            "/uploads/soundboard/",
            "/uploads/soundboard/../secrets.json",
            "/uploads/soundboard/a/b.ogg",
            "/uploads/avatars/x.png",
            "https://elsewhere.example/x.mp3",
            "/uploads/soundboard/x%2F..ogg",
        ] {
            assert!(!fetchable(url), "{url}");
        }
    }

    #[test]
    fn somebody_elses_sound_is_read_from_the_broadcast_with_who_played_it() {
        let payload = json!({ "channelId": "v1", "soundId": "s", "soundUrl": "bridge-sound:pop", "soundName": "Pop",
            "playedBy": { "id": "u2", "username": "ada", "displayName": "Ada" } });
        assert_eq!(
            played(&payload),
            Some((
                "v1".into(),
                "bridge-sound:pop".into(),
                "Pop".into(),
                "u2".into(),
                "Ada".into()
            ))
        );
        let nameless = json!({ "channelId": "v1", "soundUrl": "x", "playedBy": { "id": "u2", "username": "ada", "displayName": "" } });
        assert_eq!(
            played(&nameless).map(|p| p.4),
            Some("ada".into()),
            "the user name when there is no other"
        );
        assert_eq!(
            played(&json!({ "channelId": "v1", "soundUrl": "x" })),
            None,
            "who played it is needed"
        );
    }

    #[test]
    fn who_played_is_listed_once_the_latest_first() {
        let mut board = Board::default();
        board.played_by("u1", "Ada");
        board.played_by("u2", "Ben");
        board.played_by("u1", "Ada");
        let order: Vec<_> = board.players.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(order, ["u1", "u2"]);
        for n in 0..PLAYERS + 5 {
            board.played_by(&format!("p{n}"), "x");
        }
        assert_eq!(board.players.len(), PLAYERS);
    }

    #[test]
    fn read_sounds_are_kept_a_few_at_a_time_the_newest_last() {
        let mut board = Board::default();
        for n in 0..KEPT + 3 {
            board.keep(format!("u{n}"), Arc::new(vec![n as i16]));
        }
        assert_eq!(board.kept.len(), KEPT);
        assert!(board.kept("u0").is_none(), "the oldest went");
        assert_eq!(board.kept("u5").map(|s| s[0]), Some(5));
        assert_eq!(
            board.kept.back().map(|(u, _)| u.as_str()),
            Some("u5"),
            "used, it is the newest"
        );
    }
}
