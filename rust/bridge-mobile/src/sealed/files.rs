//! Files of encrypted conversations: sealed here before they go, opened here after they came.
//! The server keeps bytes it cannot read; the key travels inside the encrypted message.
//! Ported from the desktop client. A phone opens the files that come; it sends none yet.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use bridge_e2ee::files::FileKey;
use bridge_net::{Api, ApiError, refusal};
use bridge_play::hud::Locale;

use super::{Word, say};

/// What a row carries as the address of such a file. It leads nowhere but into the [`Vault`].
const MARK: &str = "sealed-file:";

/// Whether `url` is the address of a file of an encrypted message.
pub fn is_sealed_file(url: &str) -> bool {
    url.starts_with(MARK)
}

fn words(why: &ApiError, locale: Locale) -> String {
    let word = match refusal(why).as_deref() {
        Some("FILE_GONE") => Word::FileGone,
        Some("QUOTA") => Word::FilesFull,
        Some("BLOCKED") => Word::Blocked,
        Some(_) => Word::NotOpen,
        None => Word::ServerUnreachable,
    };
    say(locale, word, &[])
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
    pub(crate) fn belongs_to(&self, device: &str) {
        self.0.lock().unwrap().device = device.into();
    }

    /// Returns the address its row carries.
    pub(crate) fn learn(&self, conversation: &str, key: &FileKey) -> String {
        let address = format!("{MARK}{}", key.id);
        let file = (conversation.to_string(), key.clone());
        self.0.lock().unwrap().files.insert(address.clone(), file);
        address
    }

    pub(crate) fn find(&self, url: &str) -> Option<(String, String, FileKey)> {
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
        locale: Locale,
    ) -> Result<(String, Vec<u8>), String> {
        if !url.starts_with(MARK) {
            return api.download(token, url).await.map_err(|why| words(&why, locale));
        }
        let Some((device, conversation, key)) = self.find(url) else {
            return Err(say(locale, Word::FileGone, &[]));
        };
        let sealed = api.sealed_file(token, &device, &conversation, &key.id);
        let sealed = sealed.await.map_err(|why| words(&why, locale))?;
        let mime = key.mime.clone();
        let opened = tokio::task::spawn_blocking(move || key.open(&sealed)).await;
        match opened {
            Ok(Ok(plain)) => Ok((mime, plain)),
            _ => Err(say(locale, Word::FileBad, &[])),
        }
    }
}
