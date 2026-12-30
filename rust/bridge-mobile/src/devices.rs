//! Where this account is signed in, which of those sessions are the person's own devices, and ending the others
//! (NATIVE-PARITY: the desktop's Sessions page; server `routes/auth.ts`, `/me/sessions`).
//!
//! Nothing here is kept: every step reads the list again, so a phone never shows a session that the server ended or a
//! mark that it took off. Marking a session as one's own device wants the password (or a code of the authenticator
//! app) again, as on the desktop; ending sessions and taking a mark off do not.

use bridge_net::{AccountSession, AccountSessions, Proof};

use crate::Trouble;
use crate::bridge::Bridge;
use crate::pairing::client;

/// At most this many characters in the name of a device (the server's `DEVICE_NAME_MAX`).
pub(crate) const NAME_MAX: usize = 40;

/// One session of this account.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct SessionRow {
    /// What the steps below name.
    pub id: String,
    /// `desktop`, `mobile`, a browser's name, or `unknown`, as for pairing (`pairing::client`).
    pub app: String,
    /// `Android`, `iOS`, `Linux`, `macOS`, `Windows`, or empty when the session did not say.
    pub system: String,
    /// Milliseconds since 1970, as the server keeps them; `None` when it does not say.
    pub started_at: Option<i64>,
    pub used_at: Option<i64>,
    /// The session of this phone. It is ended by signing out, not from the list.
    pub current: bool,
    /// Marked by the person as their own device.
    pub trusted: bool,
    /// The name it was marked with; empty when none.
    pub name: String,
}

/// The sessions, this one first, then as they were last used.
#[derive(Debug, Clone, PartialEq, Eq, Default, uniffi::Record)]
pub struct SessionsView {
    /// False on a server that cannot tell the sessions apart yet: the phone says so and offers only to sign out.
    pub known: bool,
    pub sessions: Vec<SessionRow>,
    /// How many of the others are not marked as the person's devices.
    pub unmarked_others: u32,
}

fn row(session: &AccountSession) -> SessionRow {
    let (app, system) = client(session.client.as_deref());
    SessionRow {
        id: session.id.clone(),
        app,
        system,
        started_at: session.started_at,
        used_at: session.used_at,
        current: session.current,
        trusted: session.trusted,
        name: session.name.clone().unwrap_or_default(),
    }
}

pub(crate) fn view(sessions: Option<&AccountSessions>) -> SessionsView {
    let Some(all) = sessions else {
        return SessionsView::default();
    };
    let mut rows: Vec<SessionRow> = all.sessions.iter().map(row).collect();
    // This one first, then the one used last; the server says the same, but a phone does not rely on its order.
    rows.sort_by(|a, b| b.current.cmp(&a.current).then(b.used_at.cmp(&a.used_at)));
    let unmarked = rows.iter().filter(|r| !r.current && !r.trusted).count();
    SessionsView {
        known: true,
        sessions: rows,
        unmarked_others: u32::try_from(unmarked).unwrap_or(u32::MAX),
    }
}

/// The name a device is marked with: trimmed, one line of at most [`NAME_MAX`] characters, `None` when empty.
/// `Err` when it is no such line; the server would refuse it in the same way.
pub(crate) fn device_name(typed: &str) -> Result<Option<String>, Trouble> {
    let name = typed.trim();
    if name.is_empty() {
        return Ok(None);
    }
    if name.chars().count() > NAME_MAX || name.chars().any(|c| c.is_control() || is_format(c)) {
        return Err(Trouble::Refused {
            code: "DEVICE_NAME".into(),
        });
    }
    Ok(Some(name.to_string()))
}

/// Unicode's format characters (`Cf`) that can hide in a name: joiners, marks of direction, the byte order mark.
fn is_format(c: char) -> bool {
    matches!(c, '\u{00AD}' | '\u{061C}' | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2028}' | '\u{2029}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{206F}' | '\u{FEFF}' | '\u{FFF9}'..='\u{FFFB}')
}

impl Bridge {
    async fn read_sessions(&self) -> Result<SessionsView, Trouble> {
        let session = self.inner().session()?;
        let all = self
            .inner()
            .heard(self.inner().api.account_sessions(&session).await)?;
        Ok(view(all.as_ref()))
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// Where this account is signed in now.
    pub async fn sessions(&self) -> Result<SessionsView, Trouble> {
        self.read_sessions().await
    }

    /// Ends another session; this one ends by signing out.
    pub async fn end_session(&self, id: String) -> Result<SessionsView, Trouble> {
        let session = self.inner().session()?;
        let current = self.read_sessions().await?;
        if current.sessions.iter().any(|s| s.current && s.id == id) {
            return Err(Trouble::Refused {
                code: "THIS_SESSION".into(),
            });
        }
        self.inner()
            .heard(self.inner().api.end_session(&session, &id).await)?;
        self.read_sessions().await
    }

    /// Ends every other session, or only those that are not marked as the person's devices.
    pub async fn end_other_sessions(&self, unmarked_only: bool) -> Result<SessionsView, Trouble> {
        let session = self.inner().session()?;
        let api = &self.inner().api;
        let ended = if unmarked_only {
            api.end_untrusted_sessions(&session).await
        } else {
            api.end_other_sessions(&session).await
        };
        self.inner().heard(ended)?;
        self.read_sessions().await
    }

    /// Marks a session as the person's own device, under a name or none. The password is asked again, or a code
    /// of the authenticator app when the account has one; every open session of the account is told.
    pub async fn trust_session(
        &self,
        id: String,
        name: String,
        password: String,
        second: Option<String>,
    ) -> Result<SessionsView, Trouble> {
        let session = self.inner().session()?;
        let name = device_name(&name)?;
        let second = second.filter(|c| !c.trim().is_empty());
        let sent_code = second.is_some();
        let proof = Proof {
            password,
            code: second,
        };
        let marked = self
            .inner()
            .api
            .trust_session(&session, &proof, &id, name.as_deref())
            .await;
        match &marked {
            // A sign-in that the server took back is the end of this one, as everywhere.
            Err(e) if !matches!(e, bridge_net::ApiError::SessionEnded) => {
                return Err(match Trouble::proving(e) {
                    Trouble::WrongPassword if sent_code => Trouble::WrongCode,
                    other => other,
                });
            }
            _ => self.inner().heard(marked)?,
        }
        self.read_sessions().await
    }

    /// Takes the mark off; nothing is asked again for that.
    pub async fn untrust_session(&self, id: String) -> Result<SessionsView, Trouble> {
        let session = self.inner().session()?;
        self.inner()
            .heard(self.inner().api.untrust_session(&session, &id).await)?;
        self.read_sessions().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sessions(value: serde_json::Value) -> AccountSessions {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn this_session_comes_first_then_the_one_used_last() {
        let all = sessions(json!({ "sessions": [
            { "id": "old", "client": "chrome/windows", "startedAt": 1, "usedAt": 5, "trusted": true, "name": "Work laptop" },
            { "id": "new", "client": "desktop/linux", "startedAt": 2, "usedAt": 9 },
            { "id": "me", "client": "mobile/android", "startedAt": 3, "usedAt": 1, "current": true },
            { "id": "odd", "client": "something/else" }
        ], "activity": [] }));
        let v = view(Some(&all));
        assert!(v.known);
        let ids: Vec<_> = v.sessions.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["me", "new", "old", "odd"]);
        assert_eq!(
            (v.sessions[0].app.as_str(), v.sessions[0].system.as_str()),
            ("mobile", "Android")
        );
        assert_eq!(
            (v.sessions[2].app.as_str(), v.sessions[2].name.as_str()),
            ("Chrome", "Work laptop")
        );
        assert!(v.sessions[2].trusted);
        assert_eq!(
            (v.sessions[3].app.as_str(), v.sessions[3].system.as_str()),
            ("unknown", "")
        );
        assert_eq!(v.sessions[3].used_at, None);
        // `new` and `odd` are others without a mark.
        assert_eq!(v.unmarked_others, 2);
    }

    #[test]
    fn a_server_that_cannot_tell_sessions_apart_shows_none() {
        assert_eq!(view(None), SessionsView::default());
        assert!(!view(None).known);
    }

    #[test]
    fn a_device_name_is_one_short_line() {
        assert_eq!(
            device_name("  Ada's phone ").unwrap().as_deref(),
            Some("Ada's phone")
        );
        assert_eq!(device_name("   ").unwrap(), None);
        assert_eq!(
            device_name(&"é".repeat(40))
                .unwrap()
                .map(|n| n.chars().count()),
            Some(40)
        );
        for bad in [
            "x".repeat(41),
            "two\nlines".into(),
            "tab\there".into(),
            "hidden\u{200B}mark".into(),
            "\u{202E}gnp".into(),
            "bom\u{FEFF}".into(),
        ] {
            assert_eq!(
                device_name(&bad),
                Err(Trouble::Refused {
                    code: "DEVICE_NAME".into()
                }),
                "{bad:?}"
            );
        }
    }
}
