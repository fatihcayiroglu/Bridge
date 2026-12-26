//! Signing in on a new device with the consent of one that is signed in. The new device shows a
//! code and keeps a secret; whoever has the account looks the code up, sees which device asks,
//! and proves who they are before it is let in. The server decides how long and how often.

use std::fmt;

use reqwest::Method;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::rest::Api;
use crate::security::ACCOUNT;
use crate::{ApiError, Proof, Result, Session};

/// The letters of a code: no vowels, and nothing that is read as something else.
const LETTERS: &str = "BCDFGHJKLMNPQRSTVWXZ";
const LENGTH: usize = 8;

/// What the new device shows, and the secret with which it alone collects the session.
#[derive(Clone, PartialEq, Eq, Deserialize)]
pub struct PairingOffer {
    secret: String,
    pub code: String,
    /// The same as squares, row by row; `1` is dark.
    pub rows: Vec<String>,
    /// How long it is valid.
    pub seconds: u64,
}

impl fmt::Debug for PairingOffer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PairingOffer(..)")
    }
}

/// What became of an offer.
#[derive(Debug)]
pub enum Pairing {
    /// Nobody has answered yet; the code is valid for so many seconds more.
    Waiting(u64),
    Refused,
    /// Too late, or collected before.
    Over,
    Allowed(Box<Session>),
}

/// The device that asks to be let in.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PairingDevice {
    /// Such as `firefox/linux`.
    pub client: Option<String>,
    /// Names what was looked at, to allow just that.
    pub request: String,
    pub other_network: bool,
}

/// A code as it was typed, or nothing if it cannot be one.
pub fn tidy_pair_code(given: &str) -> Option<String> {
    let kept = given.chars().filter(|c| !c.is_whitespace() && *c != '-');
    let code: String = kept.map(|c| c.to_ascii_uppercase()).collect();
    (code.chars().count() == LENGTH && code.chars().all(|c| LETTERS.contains(c))).then_some(code)
}

/// `BCDF-GHJK`, which is easier to read and to type.
pub fn shown_pair_code(code: &str) -> String {
    match code.split_at_checked(LENGTH / 2) {
        Some((first, rest)) if !rest.is_empty() => format!("{first}-{rest}"),
        _ => code.into(),
    }
}

/// `None` for a code that is not valid, or no longer.
fn known<T>(answer: Result<T>) -> Result<Option<T>> {
    match answer {
        Ok(found) => Ok(Some(found)),
        Err(ApiError::Http { status: 410, .. }) => Ok(None),
        Err(error) => Err(error),
    }
}

impl Api {
    /// A code for this device. The one before it, if any, is worth nothing from then on.
    pub async fn begin_pairing(&self, previous: Option<&PairingOffer>) -> Result<PairingOffer> {
        let path = "/api/v1/pair/begin";
        let body = json!({ "previous": previous.map(|offer| &offer.secret) });
        let sent = self.send(Method::POST, path, None, None, None, Some(body));
        sent.await.map(|(_, offer)| offer)
    }

    /// Whether the other device has answered. The session is handed over once.
    pub async fn collect_pairing(&self, offer: &PairingOffer) -> Result<Pairing> {
        let body = json!({ "secret": offer.secret });
        let path = "/api/v1/pair/collect";
        let sent = self.send::<Value>(Method::POST, path, None, None, None, Some(body));
        match sent.await {
            Ok((status, answer)) if status.as_u16() == 202 => {
                let left = answer.get("seconds").and_then(Value::as_u64);
                Ok(Pairing::Waiting(left.unwrap_or(offer.seconds)))
            }
            Ok((_, answer)) => {
                let session = self.session_from(answer)?;
                Ok(Pairing::Allowed(Box::new(session)))
            }
            Err(ApiError::Http { status: 403, .. }) => Ok(Pairing::Refused),
            Err(ApiError::Http { status: 410, .. }) => Ok(Pairing::Over),
            Err(error) => Err(error),
        }
    }

    /// The code is not wanted any more: nobody can be let in with it.
    pub async fn cancel_pairing(&self, offer: &PairingOffer) -> Result<()> {
        let body = json!({ "secret": offer.secret });
        let path = "/api/v1/pair/cancel";
        let sent = self.send::<Value>(Method::POST, path, None, None, None, Some(body));
        sent.await.map(drop)
    }

    /// Which device asks with `code`.
    pub async fn look_at_pairing(&self, token: &str, code: &str) -> Result<Option<PairingDevice>> {
        let body = json!({ "code": code });
        known(self.mutate(Method::POST, "/pair/look", token, body).await)
    }

    /// Let the device that was looked at into the account.
    pub async fn allow_pairing(
        &self,
        token: &str,
        proof: &Proof,
        code: &str,
        request: &str,
    ) -> Result<Option<PairingDevice>> {
        self.prove(token, proof, ACCOUNT).await?;
        let (post, body) = (Method::POST, json!({ "code": code, "request": request }));
        let sent = self.mutate_scoped(post, "/pair/allow", token, body, Some(ACCOUNT));
        known(sent.await)
    }

    pub async fn refuse_pairing(&self, token: &str, code: &str) -> Result<()> {
        let body = json!({ "code": code });
        self.mutate::<Value>(Method::POST, "/pair/refuse", token, body)
            .await
            .map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_is_read_as_people_type_it() {
        for given in ["bcdf-ghjk", " BCDF GHJK ", "bcdfghjk"] {
            assert_eq!(tidy_pair_code(given).as_deref(), Some("BCDFGHJK"));
        }
        for wrong in ["", "BCDF", "BCDFGHJKL", "ACDFGHJK", "BCDFGHJ1", "ßCDFGHJK"] {
            assert_eq!(tidy_pair_code(wrong), None, "{wrong}");
        }
        assert_eq!(shown_pair_code("BCDFGHJK"), "BCDF-GHJK");
        assert_eq!(shown_pair_code("é"), "é");
    }

    #[test]
    fn the_secret_is_not_printed() {
        let offer = r#"{"secret":"gizli","code":"BCDFGHJK","rows":["10"],"seconds":120}"#;
        let offer: PairingOffer = serde_json::from_str(offer).unwrap();
        assert!(!format!("{offer:?}").contains("gizli"));
    }
}
