//! Encrypted conversations in the phone: where the device's file is, its key in the vault of the system, the courier
//! of `sealed.rs` against the server, and what it says shown in the conversation (ADR-0016).
//!
//! * The key never leaves the vault but to open the file; a phone without a vault has no encrypted conversations
//!   (there is no weaker place for the key) and says so.
//! * The phone's file is in the app's own folder, which the app keeps out of backups.

use std::path::PathBuf;
use std::sync::{Arc, PoisonError, Weak};

use bridge_core::crypto::LocalKey;
use bridge_e2ee::{Device, Entry, EntryState, Trust, valid_id};
use bridge_net::{ApiError, Sealed, SealedAppend, SealedConversation, SealedInvitation, SealedLog};
use rand::TryRngCore;
use zeroize::Zeroize;

use crate::bridge::{Bridge, Inner};
use crate::sealed::{Courier, Events, Post};
use crate::views::{Changed, Delivery, Face, Line, MessageRow, Place};
use crate::{SealedStanding, SealedTrouble, Trouble};

/// The name of the key in the vault: one device of one person on one server.
fn key_name(server: &str, user: &str) -> String {
    format!("sealed-key {server} {user}")
}

/// Where this phone keeps its encrypted conversations, and the courier while somebody is signed in.
#[derive(Default)]
pub(crate) struct Home {
    pub(crate) dir: Option<PathBuf>,
    pub(crate) courier: Option<Arc<Courier<ApiPost>>>,
    /// The last trouble the courier told, for the step that is waiting for it.
    trouble: Option<SealedTrouble>,
}

/// How far the keys of the other person in a direct conversation can be relied on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum SealedTrust {
    Verified,
    Unverified,
    /// A key nobody vouched for: nothing is sent until the person compared the code or chose to go on.
    Changed,
}

pub(crate) struct ApiPost {
    inner: Weak<Inner>,
    device: String,
}

impl ApiPost {
    fn session(&self) -> Result<(Arc<Inner>, String), ApiError> {
        let inner = self.inner.upgrade().ok_or(ApiError::SessionEnded)?;
        let session = inner.session().map_err(|_| ApiError::SessionEnded)?;
        Ok((inner, session))
    }
}

impl Post for ApiPost {
    async fn register(
        &self,
        packages: Vec<Sealed>,
        last: Option<Sealed>,
    ) -> Result<usize, ApiError> {
        let (inner, s) = self.session()?;
        inner
            .api
            .sealed_register(&s, &self.device, &packages, last.as_ref())
            .await
    }
    async fn invitations(&self) -> Result<Vec<SealedInvitation>, ApiError> {
        let (inner, s) = self.session()?;
        inner.api.sealed_invitations(&s, &self.device).await
    }
    async fn invitation_done(&self, conversation: &str) -> Result<(), ApiError> {
        let (inner, s) = self.session()?;
        inner
            .api
            .sealed_invitation_done(&s, &self.device, conversation)
            .await
    }
    async fn conversation(&self, conversation: &str) -> Result<SealedConversation, ApiError> {
        let (inner, s) = self.session()?;
        inner
            .api
            .sealed_conversation(&s, &self.device, conversation)
            .await
    }
    async fn packages(
        &self,
        conversation: &str,
        of: &[String],
    ) -> Result<Vec<(String, Sealed)>, ApiError> {
        let (inner, s) = self.session()?;
        inner
            .api
            .sealed_packages(&s, &self.device, conversation, of)
            .await
    }
    async fn log(&self, conversation: &str, after: i64) -> Result<SealedLog, ApiError> {
        let (inner, s) = self.session()?;
        inner
            .api
            .sealed_log(&s, &self.device, conversation, after)
            .await
    }
    async fn append(&self, conversation: &str, what: &SealedAppend) -> Result<i64, ApiError> {
        let (inner, s) = self.session()?;
        inner
            .api
            .sealed_append(&s, &self.device, conversation, what)
            .await
    }
}

/// What the courier says, into the conversations of the phone.
struct Told(Weak<Inner>);

impl Events for Told {
    fn lines(&self, conversation: &str, lines: Vec<(i64, Entry)>, _news: bool) {
        let Some(inner) = self.0.upgrade() else {
            return;
        };
        let rows = lines
            .into_iter()
            .filter_map(|(position, entry)| Some((position, inner.line(&entry)?)))
            .collect();
        inner.in_sealed(conversation, |talk| {
            talk.opened(rows);
            true
        });
    }

    fn standing(&self, conversation: &str, standing: SealedStanding) {
        let Some(inner) = self.0.upgrade() else {
            return;
        };
        inner.in_sealed(conversation, |talk| {
            // A conversation that is encrypted shows so at once on the phone that began it, before the server's word.
            let before = (talk.sealed, talk.standing);
            talk.sealed = standing != SealedStanding::Plain;
            talk.standing = Some(standing);
            before != (talk.sealed, talk.standing)
        });
    }

    fn trouble(&self, trouble: SealedTrouble) {
        if let Some(inner) = self.0.upgrade() {
            inner.home().trouble = Some(trouble);
        }
    }

    fn failed(&self, conversation: &str, nonce: &str, why: &str) {
        let Some(inner) = self.0.upgrade() else {
            return;
        };
        let why = match why {
            "KEYS_CHANGED" | "NOT_OPEN" => Trouble::Sealed,
            "NOT_REACHED" => Trouble::Offline,
            code => Trouble::Refused {
                code: code.chars().take(64).collect(),
            },
        };
        inner.in_sealed(conversation, |talk| {
            talk.delivery(nonce, Delivery::Failed { why })
        });
    }

    fn plain(&self, conversation: &str, _text: &str, nonce: &str) {
        // Not encrypted after all: it goes as every other message does.
        let Some(inner) = self.0.upgrade() else {
            return;
        };
        let Some(place) = inner.place_of(conversation) else {
            return;
        };
        let letter = inner.state().talks.get_mut(conversation).and_then(|talk| {
            talk.sealed = false;
            talk.letter(nonce)
        });
        if let Some(letter) = letter {
            crate::spawn(async move {
                let _ = inner.deliver(&place, letter).await;
            });
        }
    }
}

fn shown_trust(trust: Trust) -> SealedTrust {
    match trust {
        Trust::Verified => SealedTrust::Verified,
        Trust::Unverified => SealedTrust::Unverified,
        Trust::Changed => SealedTrust::Changed,
    }
}

impl Inner {
    pub(crate) fn home(&self) -> std::sync::MutexGuard<'_, Home> {
        self.sealed.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn courier(&self) -> Option<Arc<Courier<ApiPost>>> {
        self.home().courier.clone()
    }

    /// The courier, when `place` is an encrypted conversation this phone takes part in.
    pub(crate) fn sealed_courier(&self, place: &Place) -> Option<Arc<Courier<ApiPost>>> {
        let sealed = self.state().talks.get(place.id()).is_some_and(|t| t.sealed);
        sealed.then(|| self.courier()).flatten()
    }

    /// Which conversation of the lists `conversation` is.
    pub(crate) fn place_of(&self, conversation: &str) -> Option<Place> {
        let state = self.state();
        if let Some(dm) = state.directs().iter().find(|d| d.id == conversation) {
            let user_id = dm.other.as_ref().map(|u| u.id.clone()).unwrap_or_default();
            return Some(Place::Direct {
                dm_id: dm.id.clone(),
                user_id,
            });
        }
        state
            .groups()
            .iter()
            .any(|g| g.id == conversation)
            .then(|| Place::Group {
                group_id: conversation.into(),
            })
    }

    fn in_sealed(&self, conversation: &str, change: impl FnOnce(&mut crate::talk::Talk) -> bool) {
        let new = change(self.state().talks.entry(conversation.into()).or_default());
        if new && let Some(place) = self.place_of(conversation) {
            self.tell(Changed::Talk { place });
        }
    }

    /// A line the device opened, as a row of the conversation. A change of the members is no row.
    fn line(&self, entry: &Entry) -> Option<MessageRow> {
        if matches!(entry.state, EntryState::Members { .. }) {
            return None;
        }
        let me = self.state().me.clone();
        let sender = entry.sender.as_ref().map(|s| s.user.clone());
        let mine = sender.is_some() && sender == me.as_ref().map(|m| m.id.clone());
        let (author, face) = match (&sender, mine) {
            (_, true) => {
                let me = me.as_ref().map(crate::views::Person::from);
                me.map_or((String::new(), Face::new("", None, None)), |p| {
                    (p.name, p.face)
                })
            }
            (Some(user), false) => self.author(user),
            (None, _) => (String::new(), Face::new("", None, None)),
        };
        let (words, edited, kind) = match &entry.state {
            EntryState::Said { text, edited, .. } => (text.clone(), *edited, Line::Message),
            // The screens have words for these; a line is never passed over.
            EntryState::Deleted => (String::new(), false, Line::Deleted),
            EntryState::Unreadable => (String::new(), false, Line::Unreadable),
            EntryState::Members { .. } => return None,
        };
        Some(MessageRow {
            id: entry.id.clone(),
            author_id: sender,
            author,
            face,
            words,
            at: entry.at as f64,
            edited,
            mine,
            first: true,
            delivery: Delivery::Sent,
            reactions: vec![],
            quote: None,
            attached: None,
            answers: 0,
            line: kind,
        })
    }

    /// The name and picture of somebody in a conversation of the lists.
    fn author(&self, user: &str) -> (String, Face) {
        let state = self.state();
        let known = state
            .directs()
            .iter()
            .filter_map(|d| d.other.as_ref())
            .find(|u| u.id == user);
        match known {
            Some(u) => {
                let p = crate::views::Person::from(u);
                (p.name, p.face)
            }
            None => (String::new(), Face::new("", None, None)),
        }
    }

    /// Opens the device of whoever just signed in, when the app said where it is kept.
    pub(crate) fn open_sealed(self: &Arc<Self>) {
        let (Some(dir), Some(user)) = (
            self.home().dir.clone(),
            self.state().me.as_ref().map(|m| m.id.clone()),
        ) else {
            return;
        };
        if !valid_id(&user) {
            return;
        }
        let Ok(device) = self.device_for(&dir, &user) else {
            return;
        };
        let post = ApiPost {
            inner: Arc::downgrade(self),
            device: device.id().device.clone(),
        };
        let courier = Arc::new(Courier::new(
            device,
            post,
            Arc::new(Told(Arc::downgrade(self))),
            now,
        ));
        self.home().courier = Some(courier.clone());
        crate::spawn(async move { courier.register().await });
    }

    fn device_for(&self, dir: &std::path::Path, user: &str) -> Result<Device, Trouble> {
        let name = key_name(self.api.base(), user);
        let mut bytes = [0u8; 32];
        match self
            .vault
            .read(name.clone())
            .map_err(|_| Trouble::VaultClosed)?
        {
            Some(kept) => {
                let mut decoded = crate::sealed_phone::unb64(&kept).ok_or(Trouble::VaultClosed)?;
                if decoded.len() != 32 {
                    decoded.zeroize();
                    return Err(Trouble::VaultClosed);
                }
                bytes.copy_from_slice(&decoded);
                decoded.zeroize();
            }
            None => {
                rand::rngs::OsRng
                    .try_fill_bytes(&mut bytes)
                    .map_err(|_| Trouble::VaultClosed)?;
                let mut text = b64(&bytes);
                let kept = self.vault.write(name, text.clone());
                text.zeroize();
                if kept.is_err() {
                    bytes.zeroize();
                    return Err(Trouble::VaultClosed);
                }
            }
        }
        let key = Arc::new(LocalKey::from_bytes(&bytes));
        bytes.zeroize();
        std::fs::create_dir_all(dir).map_err(|_| Trouble::Unexpected)?;
        let file = dir.join(format!("{user}.sealed"));
        Device::open(&file, key, user).map_err(|_| Trouble::Unexpected)
    }

    /// A conversation that is encrypted: the device opens what it has, and the courier asks the server for the rest.
    pub(crate) async fn settle_sealed(&self, place: &Place, news: bool) {
        let Some(courier) = self.courier() else {
            return;
        };
        let id = place.id().to_string();
        courier
            .know(&id, matches!(place, Place::Direct { .. }))
            .await;
        let lines = courier.page(&id, None).await;
        if !lines.is_empty() {
            let rows = lines
                .iter()
                .filter_map(|(p, e)| Some((*p, self.line(e)?)))
                .collect();
            self.in_sealed(&id, |talk| {
                talk.opened(rows);
                true
            });
        }
        courier.settle(&id, news).await;
    }
}

fn now() -> i64 {
    let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    since.map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

const SIGNS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub(crate) fn b64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for part in bytes.chunks(3) {
        let bits =
            part.iter().fold(0u32, |all, b| all << 8 | u32::from(*b)) << (8 * (3 - part.len()));
        for i in 0..4 {
            out.push(if i <= part.len() {
                char::from(SIGNS[(bits >> (18 - 6 * i) & 63) as usize])
            } else {
                '='
            });
        }
    }
    out
}

pub(crate) fn unb64(text: &str) -> Option<Vec<u8>> {
    let mut bits = 0u32;
    let mut have = 0;
    let mut out = vec![];
    for c in text.trim_end_matches('=').bytes() {
        let value = SIGNS.iter().position(|s| *s == c)? as u32;
        bits = bits << 6 | value;
        have += 6;
        if have >= 8 {
            have -= 8;
            out.push((bits >> have) as u8);
        }
    }
    Some(out)
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// Where the app keeps this phone's encrypted conversations: a folder of its own, kept out of backups. Without
    /// it, or without a vault that keeps the key, encrypted conversations are not read or written here.
    pub fn keep_sealed_in(&self, dir: String) {
        self.inner().home().dir = Some(PathBuf::from(dir));
        if self.inner().state().me.is_some() && self.inner().courier().is_none() {
            self.inner_arc().open_sealed();
        }
        // What the phone keeps of its other conversations lives in the same folder (`kept.rs`).
        let signed_in = self.inner().state().me.is_some();
        if signed_in && !self.inner().has_history() {
            self.inner().open_kept();
        }
    }

    /// The code this phone shows to be let into encrypted conversations by another device of the person.
    pub async fn sealed_code(&self) -> Option<String> {
        Some(self.inner().courier()?.device_code().await)
    }

    /// Lets another device of the person in, by the code it shows. `None` when it was let in.
    pub async fn sealed_admit(&self, code: String) -> Option<SealedTrouble> {
        let Some(courier) = self.inner().courier() else {
            return Some(SealedTrouble::Store);
        };
        self.inner().home().trouble = None;
        courier.admit(&code).await;
        self.inner().home().trouble.take()
    }

    /// Begins encryption in this conversation, after the person confirmed it. It is not taken back.
    pub async fn sealed_begin(&self, place: Place) -> Option<SealedTrouble> {
        let Some(courier) = self.inner().courier() else {
            return Some(SealedTrouble::Store);
        };
        self.inner().home().trouble = None;
        courier
            .know(place.id(), matches!(place, Place::Direct { .. }))
            .await;
        courier.begin(place.id()).await;
        self.inner().home().trouble.take()
    }

    /// Begins anew a conversation this phone cannot follow any more.
    pub async fn sealed_restart(&self, place: Place) -> Option<SealedTrouble> {
        let Some(courier) = self.inner().courier() else {
            return Some(SealedTrouble::Store);
        };
        self.inner().home().trouble = None;
        courier.restart(place.id()).await;
        self.inner().home().trouble.take()
    }

    /// Gives up what this phone had, to be let in again by the others.
    pub async fn sealed_rejoin(&self, place: Place) {
        if let Some(courier) = self.inner().courier() {
            courier.rejoin(place.id()).await;
        }
    }

    /// The safety code of a direct conversation, to compare with the other person.
    pub async fn safety_code(&self, place: Place) -> Option<String> {
        let Place::Direct { dm_id, user_id } = &place else {
            return None;
        };
        self.inner().courier()?.safety_code(dm_id, user_id).await
    }

    pub async fn sealed_trust(&self, place: Place) -> Option<SealedTrust> {
        let Place::Direct { dm_id, user_id } = &place else {
            return None;
        };
        self.inner()
            .courier()?
            .trust(dm_id, user_id)
            .await
            .map(shown_trust)
    }

    /// The codes were compared and are the same (`verified`), or the person goes on without comparing.
    pub async fn sealed_decide(
        &self,
        place: Place,
        code: String,
        verified: bool,
    ) -> Option<SealedTrouble> {
        let Place::Direct { dm_id, user_id } = &place else {
            return Some(SealedTrouble::NotDone);
        };
        let Some(courier) = self.inner().courier() else {
            return Some(SealedTrouble::Store);
        };
        self.inner().home().trouble = None;
        courier.decide(dm_id, user_id, &code, verified).await;
        self.inner().home().trouble.take()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_goes_into_the_vault_and_back_unchanged() {
        for bytes in [
            vec![0u8; 32],
            (0..32).collect::<Vec<u8>>(),
            vec![255; 32],
            vec![1, 2],
            vec![],
        ] {
            assert_eq!(unb64(&b64(&bytes)).unwrap(), bytes);
        }
        assert_eq!(b64(b"Man"), "TWFu");
        assert!(unb64("not*base64").is_none());
        assert_eq!(
            key_name("https://bridge.example", "u1"),
            "sealed-key https://bridge.example u1"
        );
    }
}
