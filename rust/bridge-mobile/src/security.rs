//! The account's own security, as the desktop's settings have it (`app/src/social/security.rs`): the password, sign-in
//! in two steps with an authenticator app and its recovery codes, the e-mail address, and the passkeys made elsewhere
//! (named, renamed, removed). Every change that could lock the person out asks for the password again, and a code of
//! the app when the account has one; the server decides, and its tokens are replaced where it replaces them.

use std::fmt;

use bridge_net::{ApiError, Proof};

use crate::bridge::Bridge;
use crate::trouble::Trouble;

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct PasskeyRow {
    pub id: String,
    /// Empty when it has none; the screen then names it by its kind.
    pub name: String,
    /// `device`, `phone`, `security_key`, `password_manager` or one this phone does not know.
    pub kind: String,
    pub product: Option<String>,
    /// Milliseconds.
    pub made_at: Option<i64>,
    pub used_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct SecurityView {
    pub two_factor: bool,
    /// Recovery codes not yet used.
    pub codes_left: u32,
    pub email: Option<String>,
    pub email_confirmed: bool,
    pub passkeys: Vec<PasskeyRow>,
}

/// What an authenticator app is given. Whoever has it has the second step, so it is never logged.
#[derive(Clone, PartialEq, Eq, uniffi::Record)]
pub struct Authenticator {
    pub secret: String,
    /// The same as a QR code (PNG), where the server draws one.
    pub picture: Option<Vec<u8>>,
}

impl fmt::Debug for Authenticator {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Authenticator(..)")
    }
}

/// As the server measures a password (`server/lib/passwordPolicy.ts`, in UTF-16 units as JavaScript counts).
pub const PASSWORD_AT_LEAST: u32 = 8;
pub const PASSWORD_AT_MOST: u32 = 128;

/// As long as the server takes a passkey's name.
pub const PASSKEY_NAME_AT_MOST: u32 = 64;

fn proof(password: String, code: Option<String>) -> Proof {
    Proof {
        password,
        code: code.filter(|c| !c.trim().is_empty()),
    }
}

/// A refusal of what was typed, in the words the screens have.
fn typed(e: &ApiError, sent_code: bool) -> Trouble {
    match Trouble::proving(e) {
        Trouble::WrongPassword if sent_code => Trouble::WrongCode,
        other => other,
    }
}

/// What the server says of a new password: the current one wrong, or a rule of its own (`PASSWORD_SHORT` and the
/// others of `server/lib/passwordPolicy.ts`, `PASSWORD_LEAKED`, `CHANGED_MEANWHILE`).
fn password_refused(e: &ApiError) -> Option<Trouble> {
    let ApiError::Http { status, body } = e else {
        return None;
    };
    let code = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("code").and_then(|c| c.as_str()).map(str::to_owned));
    match (status, code) {
        (400 | 409, Some(code)) => Some(Trouble::Refused { code }),
        (400 | 401 | 403, None) => Some(Trouble::WrongPassword),
        _ => None,
    }
}

impl Bridge {
    /// A step whose refusal is about what was typed; a sign-in the server took back is the end of this one.
    async fn proven<T>(
        &self,
        sent_code: bool,
        step: impl std::future::Future<Output = bridge_net::Result<T>>,
    ) -> Result<T, Trouble> {
        let done = step.await;
        match &done {
            Err(e) if !matches!(e, ApiError::SessionEnded) => Err(typed(e, sent_code)),
            _ => self.inner().heard(done),
        }
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// As the server has it now.
    pub async fn security(&self) -> Result<SecurityView, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let me = inner.heard(inner.api.me(&session).await)?;
        inner.state().me = Some(me.clone());
        let two = inner.heard(inner.api.two_factor(&session).await)?;
        let passkeys = inner.heard(inner.api.passkeys(&session).await)?;
        let email = me
            .extra
            .get("email")
            .and_then(|v| v.as_str())
            .filter(|e| !e.is_empty())
            .map(str::to_owned);
        let email_confirmed = me
            .extra
            .get("emailVerified")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        Ok(SecurityView {
            two_factor: two.enabled,
            codes_left: two.backup_remaining,
            email,
            email_confirmed,
            passkeys: passkeys
                .into_iter()
                .map(|p| PasskeyRow {
                    id: p.id,
                    name: p.name,
                    kind: p.kind,
                    product: p.product,
                    made_at: p.created_at,
                    used_at: p.last_used_at,
                })
                .collect(),
        })
    }

    /// The current password, then the new one; the server's rules on it are its own (`Trouble::Refused`).
    pub async fn change_password(&self, old: String, new: String) -> Result<(), Trouble> {
        // Told here, before the server, whose few tries in five minutes are kept for what only it can tell.
        let length = new.encode_utf16().count();
        if length < PASSWORD_AT_LEAST as usize {
            return Err(Trouble::Refused {
                code: "PASSWORD_SHORT".into(),
            });
        }
        if length > PASSWORD_AT_MOST as usize {
            return Err(Trouble::Refused {
                code: "PASSWORD_LONG".into(),
            });
        }
        if old.is_empty() {
            return Err(Trouble::WrongPassword);
        }
        let inner = self.inner();
        let session = inner.session()?;
        let changed = inner.api.change_password(&session, &old, &new).await;
        match &changed {
            Err(e) => match password_refused(e) {
                Some(why) => Err(why),
                None => inner.heard(changed),
            },
            Ok(()) => Ok(()),
        }
    }

    /// The first of two steps: what the authenticator app is given. Nothing changes before [`Self::confirm_two_factor`].
    pub async fn begin_two_factor(&self, password: String) -> Result<Authenticator, Trouble> {
        let session = self.inner().session()?;
        let given = self
            .proven(
                false,
                self.inner()
                    .api
                    .begin_two_factor(&session, &proof(password, None)),
            )
            .await?;
        Ok(Authenticator {
            secret: given.secret,
            picture: given.picture,
        })
    }

    /// A code the app shows turns it on; the recovery codes are shown once, now.
    pub async fn confirm_two_factor(&self, code: String) -> Result<Vec<String>, Trouble> {
        let session = self.inner().session()?;
        self.proven(
            true,
            self.inner().api.confirm_two_factor(&session, code.trim()),
        )
        .await
    }

    pub async fn end_two_factor(
        &self,
        password: String,
        code: Option<String>,
    ) -> Result<SecurityView, Trouble> {
        let session = self.inner().session()?;
        let proof = proof(password, code);
        let sent = proof.code.is_some();
        self.proven(sent, self.inner().api.end_two_factor(&session, &proof))
            .await?;
        self.security().await
    }

    /// New recovery codes; the old ones no longer count.
    pub async fn new_recovery_codes(
        &self,
        password: String,
        code: Option<String>,
    ) -> Result<Vec<String>, Trouble> {
        let session = self.inner().session()?;
        let proof = proof(password, code);
        let sent = proof.code.is_some();
        self.proven(sent, self.inner().api.new_backup_codes(&session, &proof))
            .await
    }

    /// The address a confirming mail goes to; it counts once confirmed there.
    pub async fn set_email(
        &self,
        address: String,
        password: String,
        code: Option<String>,
    ) -> Result<SecurityView, Trouble> {
        let address = address.trim().to_owned();
        if !address.contains('@') || address.len() > 254 {
            return Err(Trouble::Refused {
                code: "INVALID_EMAIL".into(),
            });
        }
        let session = self.inner().session()?;
        let proof = proof(password, code);
        let sent = proof.code.is_some();
        self.proven(sent, self.inner().api.set_email(&session, &proof, &address))
            .await?;
        self.security().await
    }

    pub async fn resend_email(&self) -> Result<(), Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(inner.api.resend_email(&session).await)
    }

    pub async fn rename_passkey(&self, id: String, name: String) -> Result<SecurityView, Trouble> {
        let name = name.trim().to_owned();
        if name.chars().count() > PASSKEY_NAME_AT_MOST as usize {
            return Err(Trouble::TooLong);
        }
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(inner.api.rename_passkey(&session, &id, &name).await)?;
        self.security().await
    }

    /// `false`: it is the last way in left, and the server keeps it.
    pub async fn remove_passkey(
        &self,
        id: String,
        password: String,
        code: Option<String>,
    ) -> Result<bool, Trouble> {
        let session = self.inner().session()?;
        let proof = proof(password, code);
        let sent = proof.code.is_some();
        self.proven(sent, self.inner().api.delete_passkey(&session, &proof, &id))
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn http(status: u16, body: &str) -> ApiError {
        ApiError::Http {
            status,
            body: body.into(),
        }
    }

    #[test]
    fn a_new_password_is_refused_in_words_of_its_own() {
        assert_eq!(
            password_refused(&http(400, r#"{"error":"Current password is incorrect"}"#)),
            Some(Trouble::WrongPassword)
        );
        assert_eq!(
            password_refused(&http(400, r#"{"error":"x","code":"PASSWORD_SHORT"}"#)),
            Some(Trouble::Refused {
                code: "PASSWORD_SHORT".into()
            })
        );
        assert_eq!(
            password_refused(&http(409, r#"{"code":"CHANGED_MEANWHILE"}"#)),
            Some(Trouble::Refused {
                code: "CHANGED_MEANWHILE".into()
            })
        );
        assert_eq!(password_refused(&http(500, "{}")), None);
        assert_eq!(password_refused(&ApiError::SessionEnded), None);
    }

    #[test]
    fn the_secret_of_an_authenticator_is_never_written_out() {
        let given = Authenticator {
            secret: "JBSWY3DPEHPK3PXP".into(),
            picture: None,
        };
        assert!(!format!("{given:?}").contains("JBSWY"));
    }

    #[test]
    fn a_code_sent_and_refused_is_a_wrong_code() {
        let bad = http(400, r#"{"error":"STEP_UP_PROOF_INVALID"}"#);
        assert_eq!(typed(&bad, true), Trouble::WrongCode);
        assert_eq!(typed(&bad, false), Trouble::WrongPassword);
        assert_eq!(proof("p".into(), Some("  ".into())).code, None);
    }
}
