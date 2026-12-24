//! Files of encrypted conversations: sealed here before they go, opened here after they came.
//! The server keeps bytes it cannot read; the key travels inside the encrypted message.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use bridge_e2ee::files::{FileKey, Voice, seal_file};
use bridge_e2ee::photos;
use bridge_net::{Api, ApiError, VoiceInfo, refusal};

use super::courier::Post;
use crate::backend::err_text;
use crate::i18n::{self, Msg};
use crate::messaging::UploadSource;

/// One is sealed and opened whole, in memory.
pub const LARGEST: u64 = 10 * MIB;
const MIB: u64 = 1024 * 1024;

/// What a row carries as the address of such a file. It leads nowhere but into the [`Vault`].
const MARK: &str = "sealed-file:";

/// A file on its way into an encrypted conversation.
#[derive(Debug, Clone, PartialEq)]
pub struct Attached {
    pub name: String,
    pub mime: String,
    pub source: UploadSource,
    pub voice: Option<VoiceInfo>,
}

impl Attached {
    /// What stands in the row until it is delivered.
    pub fn label(&self) -> String {
        let sign = if self.voice.is_some() { "🎤" } else { "📎" };
        format!("{sign} {}", self.name)
    }
}

pub fn too_large() -> String {
    let size = (LARGEST / MIB).to_string();
    i18n::tf(Msg::SealedFileTooLarge, &[("size", &size)])
}

fn prepare(file: Attached) -> Result<(Vec<u8>, FileKey), String> {
    let unreadable = |_| format!("{}: {}", file.name, i18n::t(Msg::FileUnreadable));
    let plain = match &file.source {
        UploadSource::Bytes(bytes) => bytes.clone(),
        UploadSource::Path(path) => {
            // It may have grown since it was chosen.
            let size = std::fs::metadata(path).map_err(unreadable)?.len();
            if size > LARGEST {
                return Err(too_large());
            }
            std::fs::read(path).map_err(unreadable)?
        }
    };
    if plain.len() as u64 > LARGEST {
        return Err(too_large());
    }
    // The server takes place and device out of other pictures. It cannot here.
    let plain = photos::strip(&file.mime, &plain).map_err(|why| {
        eprintln!("{why}");
        i18n::t(Msg::SealedPictureBad).to_string()
    })?;
    let (sealed, mut key) = seal_file(&file.name, &file.mime, &plain).map_err(|why| {
        eprintln!("{why}");
        i18n::t(Msg::SealedStoreFailed).to_string()
    })?;
    key.voice = file.voice.map(|voice| Voice {
        seconds: voice.seconds,
        bars: voice.bars,
    });
    Ok((sealed, key))
}

/// Seal a file and hand it to the server. Returns what opens it.
pub(super) async fn carry<P: Post>(
    post: Arc<P>,
    conversation: String,
    file: Attached,
) -> Result<FileKey, String> {
    let done = tokio::task::spawn_blocking(move || prepare(file)).await;
    let (sealed, mut key) = done.map_err(|e| e.to_string())??;
    let kept = post.keep_file(&conversation, sealed).await;
    key.id = kept.map_err(|why| words(&why))?;
    Ok(key)
}

fn words(why: &ApiError) -> String {
    let msg = match refusal(why).as_deref() {
        Some("FILE_GONE") => Msg::SealedFileGone,
        Some("QUOTA") => Msg::SealedFilesFull,
        Some("TOO_LARGE") => return too_large(),
        Some("BLOCKED") => Msg::SealedBlocked,
        Some(_) => Msg::SealedNotOpen,
        None => return err_text(why),
    };
    i18n::t(msg).into()
}

#[derive(Default)]
struct Known {
    device: String,
    /// The conversation and the key of each file, by its address.
    files: HashMap<String, (String, FileKey)>,
}

/// The files that came with encrypted messages, and what opens them.
#[derive(Clone, Default)]
pub struct Vault(Arc<Mutex<Known>>);

impl Vault {
    pub(super) fn belongs_to(&self, device: &str) {
        self.0.lock().unwrap().device = device.into();
    }

    /// Returns the address its row carries.
    pub(super) fn learn(&self, conversation: &str, key: &FileKey) -> String {
        let address = format!("{MARK}{}", key.id);
        let file = (conversation.to_string(), key.clone());
        self.0.lock().unwrap().files.insert(address.clone(), file);
        address
    }

    pub(super) fn find(&self, url: &str) -> Option<(String, String, FileKey)> {
        let known = self.0.lock().unwrap();
        let (conversation, key) = known.files.get(url)?;
        Some((known.device.clone(), conversation.clone(), key.clone()))
    }

    /// A file by its address: one of an encrypted message, or any other.
    pub async fn fetch(
        &self,
        api: &Api,
        token: &str,
        url: &str,
    ) -> Result<(String, Vec<u8>), String> {
        if !url.starts_with(MARK) {
            return api.download(token, url).await.map_err(|e| err_text(&e));
        }
        let Some((device, conversation, key)) = self.find(url) else {
            return Err(i18n::t(Msg::SealedFileGone).into());
        };
        let sealed = api.sealed_file(token, &device, &conversation, &key.id);
        let sealed = sealed.await.map_err(|why| words(&why))?;
        let mime = key.mime.clone();
        let opened = tokio::task::spawn_blocking(move || key.open(&sealed)).await;
        match opened {
            Ok(Ok(plain)) => Ok((mime, plain)),
            _ => Err(i18n::t(Msg::SealedFileBad).into()),
        }
    }
}
