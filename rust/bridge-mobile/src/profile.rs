//! This person's own profile and privacy (A10), as the desktop edits them: the name others see, a few words about
//! oneself, pronouns, who may write first, and whether others see one online. The server decides each change and
//! gives the account as it is after it; a guardian's choice for a child's direct messages is the server's to keep.

use bridge_net::User;
use serde_json::{Value, json};

use crate::Trouble;
use crate::bridge::Bridge;

/// Who may write to this person first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum DmFrom {
    Everyone,
    Friends,
    Nobody,
}

impl DmFrom {
    fn code(self) -> &'static str {
        match self {
            DmFrom::Everyone => "everyone",
            DmFrom::Friends => "friends",
            DmFrom::Nobody => "none",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct Profile {
    pub name: String,
    pub bio: String,
    pub pronouns: String,
    pub dm_from: DmFrom,
    /// Seen as offline by others while still here.
    pub hidden: bool,
    /// Where the profile's picture is, on the server; `None` for none (the initials are shown).
    pub picture: Option<String>,
}

/// As long as the server keeps them, so that what is typed is not cut by the server unseen.
pub const BIO_AT_MOST: u32 = 180;
pub const PRONOUNS_AT_MOST: u32 = 40;
/// As large as the server takes a profile's picture (`server/routes/auth.ts`, avatarUpload).
pub const PROFILE_PICTURE_AT_MOST: u64 = 5 * 1024 * 1024;

impl Profile {
    fn of(me: &User) -> Self {
        let own = |key: &str| {
            me.extra
                .get(key)
                .and_then(Value::as_str)
                .unwrap_or_default()
        };
        Profile {
            name: me.display_name.clone(),
            bio: own("bio").to_owned(),
            pronouns: own("pronouns").to_owned(),
            dm_from: match own("dmPrivacy") {
                "friends" => DmFrom::Friends,
                "none" => DmFrom::Nobody,
                _ => DmFrom::Everyone,
            },
            hidden: own("presenceVisibility") == "hidden",
            picture: me.avatar_url.clone().filter(|url| !url.is_empty()),
        }
    }
}

impl Bridge {
    async fn change_me(&self, changes: Value) -> Result<Profile, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let me = inner.heard(inner.api.edit_me(&session, changes).await)?;
        inner.state().me = Some(me.clone());
        Ok(Profile::of(&me))
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// The profile as the server has it now.
    pub async fn profile(&self) -> Result<Profile, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let me = inner.heard(inner.api.me(&session).await)?;
        Ok(Profile::of(&me))
    }

    /// The name, the few words and the pronouns; too long is refused here rather than cut by the server.
    pub async fn save_profile(
        &self,
        name: String,
        bio: String,
        pronouns: String,
    ) -> Result<Profile, Trouble> {
        let long = |text: &str, most: u32| text.trim().chars().count() > most as usize;
        if long(&bio, BIO_AT_MOST) || long(&pronouns, PRONOUNS_AT_MOST) {
            return Err(Trouble::TooLong);
        }
        self.change_me(
            json!({ "displayName": name.trim(), "bio": bio.trim(), "pronouns": pronouns.trim() }),
        )
        .await
    }

    pub async fn set_dm_from(&self, who: DmFrom) -> Result<Profile, Trouble> {
        self.change_me(json!({ "dmPrivacy": who.code() })).await
    }

    /// The profile's picture, from the phone's camera or photos; `None` takes it away. The server checks it as any
    /// picture (its kind, its first bytes, its size); what it does not take is refused here first where that can be
    /// told.
    pub async fn set_profile_picture(
        &self,
        picture: Option<crate::Picture>,
    ) -> Result<Profile, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let chosen = match &picture {
            Some(picture) => {
                let kind = picture.kind.trim().to_ascii_lowercase();
                if !crate::pictures::KINDS.contains(&kind.as_str()) {
                    return Err(Trouble::Refused {
                        code: "UNSUPPORTED_TYPE".into(),
                    });
                }
                if picture.bytes.len() as u64 > PROFILE_PICTURE_AT_MOST {
                    return Err(Trouble::TooLong);
                }
                Some((crate::pictures::file_name(&picture.name, &kind), kind))
            }
            None => None,
        };
        let sent = chosen
            .as_ref()
            .zip(picture.as_ref())
            .map(|((name, kind), p)| (name.as_str(), kind.as_str(), p.bytes.as_slice()));
        inner.heard(
            inner
                .api
                .set_picture(&session, &bridge_net::PictureOf::Me, sent)
                .await,
        )?;
        let me = inner.heard(inner.api.me(&session).await)?;
        inner.state().me = Some(me.clone());
        Ok(Profile::of(&me))
    }

    pub async fn set_hidden(&self, hidden: bool) -> Result<Profile, Trouble> {
        let visibility = if hidden { "hidden" } else { "visible" };
        self.change_me(json!({ "presenceVisibility": visibility }))
            .await
    }
}
