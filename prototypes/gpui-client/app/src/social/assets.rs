//! The stickers and the soundboard of the open server.

use std::collections::BTreeMap;
use std::path::PathBuf;

use bridge_net::{STICKERS_AT_ONCE, Sound, SoundQuery, SoundView, StickerPack};

use super::{Cmd, Listing, MANAGE_SERVER, s};
use crate::i18n::{self, Msg};
use crate::messaging::AttachmentState;
use crate::notes;
use crate::state::{AppState, Command, ConnState, Panel, VoicePhase};
use crate::ui::modules::Module;

/// What the server keeps of a name.
pub const STICKER_NAME_MAX: usize = 32;
/// The server plays this many in that time and leaves the others out without a word.
const PLAYS: usize = 6;
const PLAYS_MS: i64 = 5_000;
/// News waits this long after the last look: the server limits how often a list is read.
const LOOK_MS: i64 = 3_000;
const RETRY_MS: i64 = 30_000;
/// How loud a sound is, in percent.
pub const LOUDNESS: [u8; 5] = [0, 25, 50, 80, 100];

/// One of `LOUDNESS`, for all sounds of the soundboard.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Loudness(pub u8);

impl Default for Loudness {
    fn default() -> Self {
        Loudness(80)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StickerChange {
    /// Each sticker is called what its file is called.
    Create {
        name: String,
        files: Vec<PathBuf>,
    },
    Rename {
        pack: String,
        sticker: String,
        name: String,
    },
    Delete(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SoundChange {
    Create(PathBuf),
    Rename { id: String, name: String },
    Delete(String),
    Favorite { id: String, on: bool },
}

/// What gets a name in the field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Naming {
    Pack,
    Sticker { pack: String, sticker: String },
    Sound(String),
}

#[derive(Debug, Default)]
pub struct Assets {
    server: Option<String>,
    pub packs: Listing<Vec<StickerPack>>,
    pub sounds: Listing<Vec<Sound>>,
    pub view: SoundView,
    /// What is typed. It sorts out what is here at once.
    pub search: String,
    /// What the server was asked to look for.
    searched: String,
    /// The voice channel the list says something about.
    of_channel: Option<String>,
    /// Something of the soundboard was heard in this call.
    pub(crate) sounded: bool,
    stale: bool,
    asked_at: i64,
    pub naming: Option<Naming>,
    pub refused: Option<String>,
    /// The pack or sound with this id is about to be deleted.
    pub asking: Option<String>,
    /// When sounds were played, in the last seconds.
    played: Vec<i64>,
    /// Who played sounds in the voice channel, by id, and whether they are heard.
    pub players: BTreeMap<String, (String, bool)>,
    /// Put into the field.
    pub(crate) fill: Option<String>,
}

impl Assets {
    pub(super) fn of_another_account() -> Self {
        Assets {
            stale: true,
            fill: Some(String::new()),
            ..Assets::default()
        }
    }

    pub(super) fn interrupted(&mut self) {
        for (loading, changing) in [
            (&mut self.packs.loading, &mut self.packs.changing),
            (&mut self.sounds.loading, &mut self.sounds.changing),
        ] {
            (*loading, *changing) = (false, false);
        }
        self.stale = true;
    }

    pub fn changing(&self) -> bool {
        self.packs.changing || self.sounds.changing
    }
}

impl AppState {
    pub fn open_assets(&mut self, now: i64) -> Vec<Command> {
        let assets = &mut self.social.assets;
        (assets.stale, assets.asked_at, assets.asking) = (true, 0, None);
        self.name_asset(None);
        self.assets_due(now)
    }

    pub(super) fn assets_due(&mut self, now: i64) -> Vec<Command> {
        let stickers = self.is_panel_open(Panel::Stickers);
        let server = self.selected_server.clone();
        let assets = &mut self.social.assets;
        if assets.server != server {
            *assets = Assets {
                server,
                view: assets.view,
                sounded: assets.sounded,
                // It is still written in the field.
                search: std::mem::take(&mut assets.search),
                played: std::mem::take(&mut assets.played),
                players: std::mem::take(&mut assets.players),
                ..Assets::of_another_account()
            };
        }
        if !stickers && !self.is_panel_open(Panel::Sounds) {
            return vec![];
        }
        let channel = self.sound_channel().map(str::to_string);
        let assets = &mut self.social.assets;
        // Another voice channel has other rights.
        assets.stale |= !stickers && assets.of_channel != channel;
        let assets = &self.social.assets;
        let (loading, failed) = if stickers {
            (assets.packs.loading, assets.packs.error.is_some())
        } else {
            (assets.sounds.loading, assets.sounds.error.is_some())
        };
        let since = now - assets.asked_at;
        let wanted = assets.stale && since >= LOOK_MS || failed && since >= RETRY_MS;
        if loading || !wanted {
            return vec![];
        }
        self.social.assets.asked_at = now;
        if stickers {
            self.stickers(None)
        } else {
            self.sounds(None)
        }
    }

    fn stickers(&mut self, change: Option<StickerChange>) -> Vec<Command> {
        let Some(server_id) = self.selected_server.clone().filter(|_| self.online()) else {
            return vec![];
        };
        let generation = self.social.next();
        let assets = &mut self.social.assets;
        if !assets.packs.ask(generation, change.is_some()) {
            return vec![];
        }
        (assets.stale, assets.refused) = (false, None);
        s(Cmd::Stickers {
            generation,
            server_id,
            change,
        })
    }

    fn sounds(&mut self, change: Option<SoundChange>) -> Vec<Command> {
        let Some(server_id) = self.selected_server.clone().filter(|_| self.online()) else {
            return vec![];
        };
        let generation = self.social.next();
        let channel = self.sound_channel().map(str::to_string);
        let assets = &mut self.social.assets;
        if !assets.sounds.ask(generation, change.is_some()) {
            return vec![];
        }
        (assets.stale, assets.refused) = (false, None);
        assets.of_channel.clone_from(&channel);
        s(Cmd::Sounds {
            generation,
            server_id,
            query: SoundQuery {
                view: assets.view,
                channel,
                search: assets.searched.clone(),
            },
            change,
        })
    }

    fn online(&self) -> bool {
        self.conn == Some(ConnState::Online)
    }

    /// The server decides; this only keeps buttons that cannot work off the screen.
    pub fn may_manage_assets(&self) -> bool {
        self.may(MANAGE_SERVER)
    }

    pub fn show_sounds(&mut self, view: SoundView) -> Vec<Command> {
        let assets = &mut self.social.assets;
        if assets.sounds.changing {
            return vec![];
        }
        assets.view = view;
        assets.sounds = Listing::default();
        self.sounds(None)
    }

    /// What is typed into the search.
    pub fn sort_sounds(&mut self, text: &str) -> Vec<Command> {
        let assets = &mut self.social.assets;
        assets.search = text.trim().to_string();
        // Nothing is looked for any more: the whole list again.
        if assets.search.is_empty() && !assets.searched.is_empty() {
            return self.find_sounds();
        }
        vec![]
    }

    /// Let the server look: a library can be longer than the list that is here.
    pub fn find_sounds(&mut self) -> Vec<Command> {
        let assets = &mut self.social.assets;
        if assets.sounds.changing || assets.search == assets.searched {
            return vec![];
        }
        assets.searched.clone_from(&assets.search);
        self.sounds(None)
    }

    /// The sounds here whose name has what is typed in it.
    pub fn sounds_found(&self) -> Vec<&Sound> {
        let assets = &self.social.assets;
        let wanted = assets.search.to_lowercase();
        let here = assets.sounds.items.iter().flatten();
        here.filter(|sound| sound.name.to_lowercase().contains(&wanted))
            .collect()
    }

    pub fn change_stickers(&mut self, change: StickerChange) -> Vec<Command> {
        if !self.may_manage_assets() {
            return vec![];
        }
        self.stickers(Some(change))
    }

    pub fn change_sounds(&mut self, change: SoundChange) -> Vec<Command> {
        if !self.may_manage_assets() && !matches!(change, SoundChange::Favorite { .. }) {
            return vec![];
        }
        self.sounds(Some(change))
    }

    pub fn ask_asset(&mut self, id: Option<&str>) {
        self.social.assets.asking = id.map(str::to_string);
    }

    /// Start giving something a name; the one it has is in the field.
    pub fn name_asset(&mut self, naming: Option<Naming>) {
        let assets = &mut self.social.assets;
        let now = match &naming {
            Some(Naming::Sticker { pack, sticker }) => {
                let mut packs = assets.packs.items.iter().flatten();
                let pack = packs.find(|p| &p.id == pack);
                let sticker = pack.and_then(|p| p.stickers.iter().find(|s| &s.id == sticker));
                sticker.map(|s| s.name.clone())
            }
            Some(Naming::Sound(id)) => {
                let mut sounds = assets.sounds.items.iter().flatten();
                sounds.find(|s| &s.id == id).map(|s| s.name.clone())
            }
            Some(Naming::Pack) | None => None,
        };
        assets.fill = Some(now.unwrap_or_default());
        (assets.naming, assets.refused, assets.asking) = (naming, None, None);
    }

    /// The name of the new pack; what is in it is chosen next.
    pub fn pack_name(&mut self, text: &str) -> Option<String> {
        let name = text.trim();
        if name.is_empty() {
            self.social.assets.refused = Some(i18n::t(Msg::AssetNameNeeded).into());
        }
        (!name.is_empty()).then(|| name.into())
    }

    pub fn create_pack(&mut self, name: String, files: Vec<PathBuf>) -> Vec<Command> {
        if files.len() > STICKERS_AT_ONCE {
            let most = STICKERS_AT_ONCE.to_string();
            let why = i18n::tf(Msg::StickersTooMany, &[("n", &most)]);
            self.social.assets.refused = Some(why);
            return vec![];
        }
        self.change_stickers(StickerChange::Create { name, files })
    }

    pub fn save_asset_name(&mut self, text: &str) -> Vec<Command> {
        let Some(name) = self.pack_name(text) else {
            return vec![];
        };
        match self.social.assets.naming.clone() {
            Some(Naming::Sticker { pack, sticker }) => {
                self.change_stickers(StickerChange::Rename {
                    pack,
                    sticker,
                    name,
                })
            }
            Some(Naming::Sound(id)) => self.change_sounds(SoundChange::Rename { id, name }),
            Some(Naming::Pack) | None => vec![],
        }
    }

    /// Into the open channel. Conversations have no stickers: the server keeps them by server.
    pub fn sticker_channel(&self) -> Option<&str> {
        let channel = self.channel(self.channel_on_screen()?)?;
        let fits = channel.is_text() && self.forum_channel().is_none();
        (fits && self.online()).then_some(&channel.id)
    }

    pub fn send_sticker(&mut self, pack: &str, sticker: &str) -> Vec<Command> {
        let channel = self.sticker_channel().map(str::to_string);
        let (Some(channel_id), Some(server_id)) = (channel, self.selected_server.clone()) else {
            return vec![];
        };
        s(Cmd::SendSticker {
            server_id,
            channel_id,
            pack: pack.into(),
            sticker: sticker.into(),
        })
    }

    /// The voice channel a sound is heard in: one of the open server, and this person is in it.
    pub fn sound_channel(&self) -> Option<&str> {
        let voice = self.voice.as_ref()?;
        let here = self.channels.get(self.selected_server.as_ref()?)?;
        let here = here.iter().any(|c| c.id == voice.channel_id);
        (here && voice.phase == VoicePhase::Connected).then_some(&voice.channel_id)
    }

    /// For the others in the voice channel, and here; without one only here.
    pub fn play_sound(&mut self, id: &str, now: i64) -> Vec<Command> {
        let mut sounds = self.social.assets.sounds.items.iter().flatten();
        let Some(sound) = sounds.find(|sound| sound.id == id).cloned() else {
            return vec![];
        };
        let channel_id = self.sound_channel().map(str::to_string);
        if channel_id.is_some() && sound.locked {
            self.say(Msg::SoundLocked);
            return vec![];
        }
        let played = &mut self.social.assets.played;
        if channel_id.is_some() {
            played.retain(|at| now - at < PLAYS_MS);
            if played.len() >= PLAYS {
                self.say(Msg::SoundTooFast);
                return vec![];
            }
            played.push(now);
        }
        let mut commands = self.hear(sound.url, true);
        if let Some(channel_id) = channel_id {
            commands.extend(s(Cmd::PlaySound {
                channel_id,
                sound_id: sound.id,
            }));
        }
        commands
    }

    fn hear(&mut self, url: String, mine: bool) -> Vec<Command> {
        let percent = self.sound_loudness.0;
        if percent == 0 || self.voice_prefs.deafened {
            return vec![];
        }
        self.social.assets.sounded = true;
        vec![Command::Note(notes::Cmd::Sound { url, percent, mine })]
    }

    /// What was heard in a voice channel is not heard after it.
    pub(crate) fn hush(&mut self) -> Vec<Command> {
        match std::mem::take(&mut self.social.assets.sounded) {
            true => vec![Command::Note(notes::Cmd::Hush)],
            false => vec![],
        }
    }

    /// Somebody played a sound in a voice channel.
    pub(crate) fn sound_played(
        &mut self,
        channel_id: &str,
        url: String,
        name: &str,
        by: Option<(String, String)>,
    ) -> Vec<Command> {
        let joined = self.voice.as_ref();
        if joined.is_none_or(|v| v.channel_id != channel_id || v.phase != VoicePhase::Connected) {
            return vec![];
        }
        if !self.part_on(Module::Media) {
            return vec![];
        }
        let mut heard = true;
        let mut who = String::new();
        if let Some((id, name)) = by {
            let player = self.social.assets.players.entry(id);
            let player = player.or_insert((String::new(), true));
            player.0.clone_from(&name);
            (who, heard) = (name, player.1);
        }
        if !heard {
            return vec![];
        }
        let commands = self.hear(url, false);
        if !commands.is_empty() {
            let words = [("name", name), ("who", who.as_str())];
            self.inbox.notice = Some(i18n::tf(Msg::SoundPlayedBy, &words));
        }
        commands
    }

    /// Hear the sounds of this person again, or no longer.
    pub fn toggle_sound_player(&mut self, id: &str) {
        if let Some((_, heard)) = self.social.assets.players.get_mut(id) {
            *heard = !*heard;
        }
    }

    /// `soundboard:{created,updated,deleted}`.
    pub(crate) fn sounds_changed(&mut self, server_id: &str) {
        if self.selected_server.as_deref() == Some(server_id) {
            self.social.assets.stale = true;
        }
    }

    pub(super) fn apply_stickers(
        &mut self,
        generation: u64,
        refused: Option<String>,
        result: Result<Vec<StickerPack>, String>,
    ) {
        let changed = self.social.assets.packs.changing;
        if self.social.assets.packs.answer(generation, result) {
            self.asset_changed(changed, refused);
            let packs = self.social.assets.packs.items.iter().flatten();
            let urls = packs.flat_map(|p| &p.stickers).map(|s| s.url.clone());
            self.pictures.extend(urls.collect::<Vec<_>>());
        }
    }

    pub(super) fn apply_sounds(
        &mut self,
        generation: u64,
        refused: Option<String>,
        result: Result<Vec<Sound>, String>,
    ) {
        let changed = self.social.assets.sounds.changing;
        if self.social.assets.sounds.answer(generation, result) {
            self.asset_changed(changed, refused);
        }
    }

    fn asset_changed(&mut self, changed: bool, refused: Option<String>) {
        let naming = self.social.assets.naming.is_some();
        match refused {
            // Said where the name is written.
            Some(why) if naming => self.social.assets.refused = Some(why),
            Some(why) => self.inbox.notice = Some(why),
            None if changed && naming => self.name_asset(None),
            None => {}
        }
    }

    /// The picture at `url` can be shown.
    pub fn has_picture(&self, url: &str) -> bool {
        let picture = self.inbox.attachments.get(url);
        matches!(picture, Some(AttachmentState::Loaded { .. }))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::social::Event;
    use crate::state::VoiceUi;

    fn state(bits: u64) -> AppState {
        let mut s = AppState::default();
        s.conn = Some(ConnState::Online);
        s.selected_server = Some("s1".into());
        s.selected_channel = Some("c1".into());
        let channel = |id: &str, kind: &str| {
            serde_json::from_value(json!({ "_id": id, "name": id, "type": kind })).unwrap()
        };
        let channels = vec![channel("c1", "text"), channel("v1", "voice")];
        s.channels.insert("s1".into(), channels);
        s.social.permissions = Some(("s1".into(), bits));
        s
    }

    fn sound(id: &str) -> Sound {
        let url = format!("bridge-sound:{id}");
        serde_json::from_value(json!({ "_id": id, "name": id, "url": url })).unwrap()
    }

    fn with_sounds(bits: u64) -> AppState {
        let mut s = state(bits);
        s.toggle_panel(Panel::Sounds);
        let asked = s.open_assets(10_000);
        let [Command::Social(Cmd::Sounds { generation, .. })] = asked[..] else {
            panic!("{asked:?}");
        };
        s.apply_social(Event::Sounds {
            generation,
            refused: None,
            result: Ok(vec![sound("pop")]),
        });
        s
    }

    #[test]
    fn a_sound_is_for_the_voice_channel_and_not_too_often() {
        let mut s = with_sounds(0);
        // Nobody else is there: a preview.
        let [
            Command::Note(notes::Cmd::Sound {
                url,
                percent: 80,
                mine: true,
            }),
        ] = &s.play_sound("pop", 0)[..]
        else {
            panic!()
        };
        assert_eq!(url, "bridge-sound:pop");
        s.voice = Some(VoiceUi {
            channel_id: "v1".into(),
            phase: VoicePhase::Connected,
            sent_frames: 0,
            peers: 1,
            received_rtp: 0,
            lost_rtp: 0,
        });
        for n in 0..PLAYS as i64 {
            assert_eq!(s.play_sound("pop", n).len(), 2);
        }
        assert!(s.play_sound("pop", 10).is_empty());
        assert_eq!(s.play_sound("pop", PLAYS_MS).len(), 2);
        // Somebody else's, until this person has enough of them.
        let by = || Some(("u2".to_string(), "Ada".to_string()));
        assert_eq!(s.sound_played("v1", "x".into(), "Pop", by()).len(), 1);
        assert!(s.sound_played("v9", "x".into(), "Pop", by()).is_empty());
        s.toggle_sound_player("u2");
        assert!(s.sound_played("v1", "x".into(), "Pop", by()).is_empty());
        s.toggle_sound_player("u2");
        s.sound_loudness = Loudness(0);
        assert!(s.sound_played("v1", "x".into(), "Pop", by()).is_empty());
    }

    #[test]
    fn a_locked_sound_stays_silent_and_leaving_ends_the_others() {
        let mut s = with_sounds(0);
        assert!(s.leave_voice().is_empty(), "nothing sounded");
        s.voice = Some(VoiceUi {
            channel_id: "v1".into(),
            phase: VoicePhase::Connected,
            sent_frames: 0,
            peers: 1,
            received_rtp: 0,
            lost_rtp: 0,
        });
        // The list said nothing about this channel yet.
        let asked = s.assets_due(20_000);
        let [
            Command::Social(Cmd::Sounds {
                generation, query, ..
            }),
        ] = &asked[..]
        else {
            panic!("{asked:?}");
        };
        assert_eq!(query.channel.as_deref(), Some("v1"));
        let mut locked = sound("no");
        locked.locked = true;
        s.apply_social(Event::Sounds {
            generation: *generation,
            refused: None,
            result: Ok(vec![sound("pop"), locked]),
        });
        assert!(s.assets_due(60_000).is_empty(), "nothing changed");
        assert!(s.play_sound("no", 0).is_empty());
        assert_eq!(s.play_sound("pop", 0).len(), 2);
        let left = s.leave_voice();
        assert!(left.contains(&Command::Note(notes::Cmd::Hush)), "{left:?}");
        assert!(!s.hush().contains(&Command::Note(notes::Cmd::Hush)), "once");
    }

    #[test]
    fn a_sound_is_found_here_at_once_and_by_the_server_when_asked() {
        let mut s = with_sounds(0);
        assert!(s.sort_sounds(" PO").is_empty());
        assert_eq!(s.sounds_found().len(), 1);
        assert!(s.sort_sounds("horn").is_empty());
        assert!(s.sounds_found().is_empty());
        let asked = |commands: Vec<Command>| match &commands[..] {
            [Command::Social(Cmd::Sounds { query, .. })] => query.clone(),
            other => panic!("{other:?}"),
        };
        assert_eq!(asked(s.find_sounds()).search, "horn");
        assert!(s.find_sounds().is_empty(), "asked already");
        assert_eq!(asked(s.sort_sounds("")).search, "");
        assert_eq!(
            asked(s.show_sounds(SoundView::Frequent)).view,
            SoundView::Frequent
        );
    }

    #[test]
    fn only_those_who_manage_the_server_change_its_sounds() {
        let mut s = with_sounds(0);
        assert!(
            s.change_sounds(SoundChange::Delete("pop".into()))
                .is_empty()
        );
        let on = |on| SoundChange::Favorite {
            id: "pop".into(),
            on,
        };
        assert_eq!(s.change_sounds(on(true)).len(), 1);
        // One change at a time.
        assert!(s.change_sounds(on(false)).is_empty());

        let mut s = with_sounds(MANAGE_SERVER);
        s.name_asset(Some(Naming::Sound("pop".into())));
        assert_eq!(s.social.assets.fill.as_deref(), Some("pop"));
        assert!(s.save_asset_name("  ").is_empty());
        assert!(s.social.assets.refused.is_some());
        let sent = s.save_asset_name(" Pat ");
        let [
            Command::Social(Cmd::Sounds {
                generation, change, ..
            }),
        ] = &sent[..]
        else {
            panic!("{sent:?}");
        };
        assert!(matches!(change, Some(SoundChange::Rename { name, .. }) if name == "Pat"));
        let answer = |refused: Option<&str>| Event::Sounds {
            generation: *generation,
            refused: refused.map(str::to_string),
            result: Ok(vec![sound("pop")]),
        };
        s.apply_social(answer(Some("no")));
        assert!(s.social.assets.naming.is_some());
        assert_eq!(s.social.assets.refused.as_deref(), Some("no"));
    }
}
