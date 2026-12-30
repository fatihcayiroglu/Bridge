//! The security of one's own account: password, second factor, recovery address, passkeys, every
//! session at once, and the end of the account. What changes any of them needs a fresh [`Proof`]
//! of who is asking; the server checks it, and this client does not keep it.

use std::fmt;

use reqwest::Method;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::rest::{Api, url_encode};
use crate::{ApiError, Result};

pub(crate) const ACCOUNT: &str = "account-security";
const DESTRUCTIVE: &str = "destructive-admin";
pub const PASSWORD_MIN: usize = 8;
pub const PASSWORD_MAX: usize = 128;

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TwoFactor {
    pub enabled: bool,
    pub backup_remaining: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Passkey {
    pub id: String,
    /// Empty when its owner has given it none.
    pub name: String,
    /// `device`, `phone`, `security_key`, `password_manager`, or something this client does not know.
    pub kind: String,
    /// Which product made it, when that is known for certain.
    pub product: Option<String>,
    pub created_at: Option<i64>,
    pub last_used_at: Option<i64>,
}

/// One sign-in of this account.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountSession {
    pub id: String,
    /// Such as `firefox/linux`; the server keeps nothing that tells more.
    pub client: Option<String>,
    pub started_at: Option<i64>,
    pub used_at: Option<i64>,
    pub current: bool,
    /// Marked by the owner as their own device; a record only, no rule of signing in changes.
    pub trusted: bool,
    /// What the owner calls it, when it is marked and named.
    pub name: Option<String>,
    pub trusted_at: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountActivity {
    pub kind: String,
    pub client: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct AccountSessions {
    pub sessions: Vec<AccountSession>,
    /// What happened lately, the newest first.
    pub activity: Vec<AccountActivity>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct ActivityPage {
    pub activity: Vec<AccountActivity>,
    pub more: bool,
}

/// What an authenticator app needs. Whoever has it has the second factor.
#[derive(Clone, PartialEq, Eq)]
pub struct Enrolment {
    pub secret: String,
    /// A PNG of the same as a QR code, if the server can draw one.
    pub picture: Option<Vec<u8>>,
}

impl fmt::Debug for Enrolment {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Enrolment(..)")
    }
}

/// That this is still the person the account belongs to: the password, and with two-factor
/// sign-in a code of the authenticator app or a backup code.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Proof {
    pub password: String,
    pub code: Option<String>,
}

impl fmt::Debug for Proof {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Proof(..)")
    }
}

fn backup_codes(answer: &Value) -> Result<Vec<String>> {
    let codes = answer.get("backupCodes").cloned().unwrap_or_default();
    serde_json::from_value(codes).map_err(|e| ApiError::Decode(format!("backup codes: {e}")))
}

/// The bytes of `data:image/png;base64,…`.
fn png(uri: &str) -> Option<Vec<u8>> {
    let text = uri.strip_prefix("data:image/png;base64,")?;
    let text = text.trim_end_matches('=').replace('+', "-");
    crate::session::base64_url(&text.replace('/', "_"))
}

impl Api {
    pub async fn two_factor(&self, token: &str) -> Result<TwoFactor> {
        self.get("/2fa/status", token).await
    }

    pub async fn passkeys(&self, token: &str) -> Result<Vec<Passkey>> {
        self.get("/webauthn/credentials", token).await
    }

    /// Obtain the server's leave for one group of changes. What was typed is always checked, also
    /// while the session has such leave from its sign-in: a wrong password must not pass as right.
    pub(crate) async fn prove(&self, token: &str, proof: &Proof, scope: &str) -> Result<()> {
        match &proof.code {
            Some(code) => self.step_up_code(token, code, scope).await,
            None => self.step_up_password(token, &proof.password, scope).await,
        }
        .map(drop)
    }

    /// Every other session ends.
    pub async fn change_password(&self, token: &str, old: &str, new: &str) -> Result<()> {
        let body = json!({ "currentPassword": old, "newPassword": new });
        self.mutate_and_rotate("/change-password", token, body, None)
            .await
            .map(drop)
    }

    /// The second factor counts only after [`Self::confirm_two_factor`].
    pub async fn begin_two_factor(&self, token: &str, proof: &Proof) -> Result<Enrolment> {
        self.prove(token, proof, ACCOUNT).await?;
        let post = Method::POST;
        let answer: Value = self
            .mutate_scoped(post, "/2fa/setup", token, json!({}), Some(ACCOUNT))
            .await?;
        let text = |key| answer.get(key).and_then(Value::as_str);
        let secret = text("secret").filter(|secret| !secret.is_empty());
        Ok(Enrolment {
            secret: secret
                .ok_or_else(|| ApiError::Decode("2fa: no secret".into()))?
                .into(),
            picture: text("qrCode").and_then(png),
        })
    }

    /// The backup codes, which the server says only now.
    pub async fn confirm_two_factor(&self, token: &str, code: &str) -> Result<Vec<String>> {
        let body = json!({ "code": code.trim() });
        let answer = self
            .mutate_and_rotate("/2fa/verify", token, body, Some(ACCOUNT))
            .await?;
        backup_codes(&answer)
    }

    pub async fn end_two_factor(&self, token: &str, proof: &Proof) -> Result<()> {
        self.prove(token, proof, ACCOUNT).await?;
        let body = json!({ "password": proof.password });
        self.mutate_and_rotate("/2fa/disable", token, body, Some(ACCOUNT))
            .await
            .map(drop)
    }

    pub async fn new_backup_codes(&self, token: &str, proof: &Proof) -> Result<Vec<String>> {
        self.prove(token, proof, ACCOUNT).await?;
        let body = json!({ "password": proof.password });
        let path = "/2fa/backup-codes/regenerate";
        let answer = self.mutate_and_rotate(path, token, body, Some(ACCOUNT));
        backup_codes(&answer.await?)
    }

    /// Where a forgotten password is reset, once the address is confirmed.
    pub async fn set_email(&self, token: &str, proof: &Proof, address: &str) -> Result<()> {
        self.prove(token, proof, ACCOUNT).await?;
        let body = json!({ "email": address });
        self.mutate_scoped::<Value>(Method::POST, "/email/add", token, body, Some(ACCOUNT))
            .await
            .map(drop)
    }

    pub async fn resend_email(&self, token: &str) -> Result<()> {
        self.mutate::<Value>(Method::POST, "/email/resend", token, json!({}))
            .await
            .map(drop)
    }

    pub async fn rename_passkey(&self, token: &str, id: &str, name: &str) -> Result<()> {
        let path = format!("/webauthn/credentials/{}", url_encode(id));
        self.mutate::<Value>(Method::PATCH, &path, token, json!({ "name": name }))
            .await
            .map(drop)
    }

    /// False when it stays because it is the only way into the account.
    pub async fn delete_passkey(&self, token: &str, proof: &Proof, id: &str) -> Result<bool> {
        self.prove(token, proof, ACCOUNT).await?;
        let path = format!("/webauthn/credentials/{}", url_encode(id));
        let gone =
            self.mutate_scoped::<Value>(Method::DELETE, &path, token, json!({}), Some(ACCOUNT));
        match gone.await {
            Ok(_) => Ok(true),
            Err(ApiError::Http { status: 409, body }) if body.contains("LAST_WAY_IN") => Ok(false),
            Err(error) => Err(error),
        }
    }

    /// What happened before `before`, and whether there is more of it.
    pub async fn older_activity(&self, token: &str, before: i64) -> Result<ActivityPage> {
        self.get(&format!("/me/activity?before={before}"), token)
            .await
    }

    /// `None` from a server that cannot tell the sessions apart yet.
    pub async fn account_sessions(&self, token: &str) -> Result<Option<AccountSessions>> {
        match self.get("/me/sessions", token).await {
            Ok(sessions) => Ok(Some(sessions)),
            Err(ApiError::Http { status: 404, .. }) => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub async fn end_session(&self, token: &str, id: &str) -> Result<()> {
        let path = format!("/me/sessions/{}", url_encode(id));
        self.mutate::<Value>(Method::DELETE, &path, token, json!({}))
            .await
            .map(drop)
    }

    /// Marks one session as the owner's own device, under a name or none. The server wants a
    /// fresh proof for it and tells every open session.
    pub async fn trust_session(
        &self,
        token: &str,
        proof: &Proof,
        id: &str,
        name: Option<&str>,
    ) -> Result<()> {
        self.prove(token, proof, ACCOUNT).await?;
        let path = format!("/me/sessions/{}/trust", url_encode(id));
        let body = json!({ "name": name });
        self.mutate_scoped::<Value>(Method::PUT, &path, token, body, Some(ACCOUNT))
            .await
            .map(drop)
    }

    /// Takes the mark off; no proof is wanted for that.
    pub async fn untrust_session(&self, token: &str, id: &str) -> Result<()> {
        let path = format!("/me/sessions/{}/trust", url_encode(id));
        self.mutate::<Value>(Method::DELETE, &path, token, json!({}))
            .await
            .map(drop)
    }

    /// Every session but this one that is not marked as the owner's device.
    pub async fn end_untrusted_sessions(&self, token: &str) -> Result<()> {
        self.mutate::<Value>(Method::DELETE, "/me/sessions?untrusted=1", token, json!({}))
            .await
            .map(drop)
    }

    /// Every session but this one.
    pub async fn end_other_sessions(&self, token: &str) -> Result<()> {
        self.mutate::<Value>(Method::DELETE, "/me/sessions", token, json!({}))
            .await
            .map(drop)
    }

    /// This session ends too.
    pub async fn sign_out_everywhere(&self, token: &str) -> Result<()> {
        self.mutate::<Value>(Method::POST, "/logout-all", token, json!({}))
            .await
            .map(drop)
    }

    pub async fn delete_account(&self, token: &str, proof: &Proof) -> Result<()> {
        self.prove(token, proof, DESTRUCTIVE).await?;
        let body = json!({ "password": proof.password, "confirm": "DELETE" });
        self.mutate_scoped::<Value>(Method::DELETE, "/account", token, body, Some(DESTRUCTIVE))
            .await
            .map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_says_whether_its_owner_marked_it_and_older_servers_say_nothing() {
        let marked: AccountSessions = serde_json::from_value(json!({ "sessions": [
            { "id": "a", "client": "firefox/linux", "current": true, "trusted": true, "name": "Work laptop", "trustedAt": 7 },
            { "id": "b", "client": null, "current": false }
        ] }))
        .unwrap();
        let [a, b] = &marked.sessions[..] else {
            panic!()
        };
        assert_eq!(
            (a.trusted, a.name.as_deref(), a.trusted_at),
            (true, Some("Work laptop"), Some(7))
        );
        assert_eq!(
            (b.trusted, b.name.as_deref(), b.trusted_at),
            (false, None, None)
        );
    }

    #[test]
    fn a_picture_is_read_and_a_secret_is_not_printed() {
        assert_eq!(
            png("data:image/png;base64,iVBORw0KGgo="),
            Some(b"\x89PNG\r\n\x1a\n".to_vec())
        );
        assert_eq!(png("https://example.org/qr.png"), None);
        let enrolment = Enrolment {
            secret: "JBSW".into(),
            picture: None,
        };
        let proof = Proof {
            password: "parola".into(),
            code: Some("123456".into()),
        };
        let printed = format!("{enrolment:?} {proof:?}");
        assert!(!printed.contains("JBSW") && !printed.contains("parola"));
    }
}
