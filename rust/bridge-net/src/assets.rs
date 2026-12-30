//! Stickers and the soundboard of a server (`server/routes/sticker-packs.ts`,
//! `routes/soundboard.ts`), and the pictures of servers and people.

use reqwest::Method;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::messaging::RawBody;
use crate::rest::url_encode;
use crate::voice_messages::form;
use crate::{Api, ApiError, FormFile, Result};

/// The most bytes the server takes for one of each.
pub const STICKER_BYTES: u64 = 512 * 1024;
pub const SOUND_BYTES: u64 = 5 * 1024 * 1024;
pub const PICTURE_BYTES: u64 = 5 * 1024 * 1024;
pub const STICKERS_AT_ONCE: usize = 50;
const SOUND_NAME_MAX: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct StickerItem {
    pub id: String,
    #[serde(default)]
    pub name: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct StickerPack {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub stickers: Vec<StickerItem>,
}

/// Which sounds are listed.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SoundView {
    #[default]
    All,
    Favorites,
    Recent,
    Frequent,
    /// Those of the server itself.
    Server,
    /// Those that Bridge brings along.
    Global,
}

impl SoundView {
    fn code(self) -> &'static str {
        match self {
            SoundView::All => "all",
            SoundView::Favorites => "favorites",
            SoundView::Recent => "recent",
            SoundView::Frequent => "frequent",
            SoundView::Server => "server",
            SoundView::Global => "global",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Sound {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub emoji: String,
    /// `/uploads/soundboard/…`, or `bridge-sound:…` for one that every client makes itself.
    pub url: String,
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    pub favorite: bool,
    /// Not for this person in the voice channel that was asked about. The server decides again when it is played.
    #[serde(default)]
    pub locked: bool,
}

/// Which sounds are asked for.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SoundQuery {
    pub view: SoundView,
    /// The voice channel they would be played in; without one nothing is said about `locked`.
    pub channel: Option<String>,
    pub search: String,
}

impl Sound {
    /// Every server has it and nobody can change it.
    pub fn built_in(&self) -> bool {
        self.scope == "global"
    }
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct SoundPage {
    pub items: Vec<Sound>,
    #[serde(rename = "nextCursor", default)]
    pub next: Option<String>,
}

/// Whose picture it is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PictureOf {
    Me,
    Server(String),
}

impl PictureOf {
    fn path(&self) -> String {
        match self {
            PictureOf::Me => "/api/v1/me/avatar".into(),
            PictureOf::Server(id) => format!("/api/v1/servers/{}/icon-image", url_encode(id)),
        }
    }
}

fn packs_path(server: &str) -> String {
    format!("/api/v1/servers/{}/sticker-packs", url_encode(server))
}

fn sounds_path(server: &str) -> String {
    format!("/api/v1/servers/{}/soundboard", url_encode(server))
}

impl Api {
    /// For answers that have no body, or none that matters.
    pub(crate) async fn finish(
        &self,
        method: Method,
        path: &str,
        token: &str,
        body: RawBody,
    ) -> Result<()> {
        let (status, _, body) = self.raw(method, path, token, body).await?;
        if status.is_success() {
            Ok(())
        } else {
            Err(Self::http_error(status, &body))
        }
    }

    pub async fn sticker_packs(&self, token: &str, server: &str) -> Result<Vec<StickerPack>> {
        let path = packs_path(server);
        let packs = self.answered(Method::GET, &path, token, RawBody::None);
        serde_json::from_value(packs.await?).map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// Each sticker is called what its file is called.
    pub async fn new_sticker_pack(
        &self,
        token: &str,
        server: &str,
        name: &str,
        stickers: &[FormFile<'_>],
    ) -> Result<()> {
        let body = form(&[("name", name)], stickers);
        self.finish(Method::POST, &packs_path(server), token, body)
            .await
    }

    pub async fn rename_sticker(
        &self,
        token: &str,
        server: &str,
        pack: &str,
        sticker: &str,
        name: &str,
    ) -> Result<()> {
        let (pack, sticker) = (url_encode(pack), url_encode(sticker));
        let path = format!("{}/{pack}/stickers/{sticker}", packs_path(server));
        let body = RawBody::Json(json!({ "name": name }));
        self.finish(Method::PATCH, &path, token, body).await
    }

    pub async fn delete_sticker_pack(&self, token: &str, server: &str, pack: &str) -> Result<()> {
        let path = format!("{}/{}", packs_path(server), url_encode(pack));
        self.finish(Method::DELETE, &path, token, RawBody::None)
            .await
    }

    pub async fn sounds(
        &self,
        token: &str,
        server: &str,
        query: &SoundQuery,
        after: Option<&str>,
    ) -> Result<SoundPage> {
        let mut path = format!(
            "{}?limit=60&scope={}",
            sounds_path(server),
            query.view.code()
        );
        if let Some(channel) = &query.channel {
            path = format!("{path}&channelId={}", url_encode(channel));
        }
        if !query.search.is_empty() {
            path = format!("{path}&q={}", url_encode(&query.search));
        }
        if let Some(after) = after {
            path = format!("{path}&cursor={}", url_encode(after));
        }
        let page = self.answered(Method::GET, &path, token, RawBody::None);
        serde_json::from_value(page.await?).map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// It is called what its file is called, as far as the server allows, until it is renamed.
    pub async fn new_sound(&self, token: &str, server: &str, sound: FormFile<'_>) -> Result<()> {
        let name = sound
            .name
            .rsplit_once('.')
            .map_or(sound.name, |(name, _)| name);
        let name: String = name.chars().take(SOUND_NAME_MAX).collect();
        let body = form(&[("name", &name)], &[sound]);
        self.finish(Method::POST, &sounds_path(server), token, body)
            .await
    }

    pub async fn rename_sound(
        &self,
        token: &str,
        server: &str,
        sound: &str,
        name: &str,
    ) -> Result<()> {
        let path = format!("{}/{}", sounds_path(server), url_encode(sound));
        let body = RawBody::Json(json!({ "name": name }));
        self.finish(Method::PATCH, &path, token, body).await
    }

    pub async fn delete_sound(&self, token: &str, server: &str, sound: &str) -> Result<()> {
        let path = format!("{}/{}", sounds_path(server), url_encode(sound));
        self.finish(Method::DELETE, &path, token, RawBody::None)
            .await
    }

    pub async fn favorite_sound(
        &self,
        token: &str,
        server: &str,
        sound: &str,
        on: bool,
    ) -> Result<()> {
        let path = format!("{}/{}/favorite", sounds_path(server), url_encode(sound));
        let method = if on { Method::PUT } else { Method::DELETE };
        self.finish(method, &path, token, RawBody::None).await
    }

    /// `None` takes the picture away. Returns where the new one is.
    pub async fn set_picture(
        &self,
        token: &str,
        of: &PictureOf,
        picture: Option<(&str, &str, &[u8])>,
    ) -> Result<Option<String>> {
        let (field, url) = match of {
            PictureOf::Me => ("avatar", "avatarUrl"),
            PictureOf::Server(_) => ("icon", "iconUrl"),
        };
        let (method, body) = match picture {
            Some((name, mime, bytes)) => {
                let file = FormFile {
                    field,
                    name,
                    mime,
                    bytes,
                };
                (Method::POST, form(&[], &[file]))
            }
            None => (Method::DELETE, RawBody::None),
        };
        let answer = self.answered(method, &of.path(), token, body).await?;
        Ok(answer.get(url).and_then(Value::as_str).map(str::to_string))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_the_server_lists_is_read() {
        let packs = json!([{ "_id": "p1", "serverId": "s1", "name": "Kediler", "createdAt": 1,
            "stickers": [{ "id": "k1", "packId": "p1", "name": "mır", "tags": [],
                "url": "/uploads/stickers/a.png", "width": 160, "height": 160 }] }]);
        let packs: Vec<StickerPack> = serde_json::from_value(packs).unwrap();
        assert_eq!(packs[0].stickers[0].name, "mır");
        let page = json!({ "nextCursor": null, "canManage": true, "items": [
            { "_id": "global:pop", "name": "Pop", "emoji": "🪩", "scope": "global",
              "url": "bridge-sound:pop", "favorite": true, "playCount": 2,
              "canPlay": false, "locked": true }] });
        let page: SoundPage = serde_json::from_value(page).unwrap();
        assert!(page.items[0].built_in() && page.items[0].favorite && page.items[0].locked);
        assert!(page.next.is_none());
    }
}
