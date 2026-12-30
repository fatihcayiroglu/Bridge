//! Delivery of end-to-end encrypted conversations (`server/routes/e2ee.ts`). What passes here is
//! sealed already: this module knows bytes, their order and who sent them, never what they say.

use reqwest::{Method, StatusCode};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Value, json};

use crate::rest::{Api, is_csrf_failure_body, url_encode};
use crate::{ApiError, Result};

const DEVICE_HEADER: &str = "X-Bridge-Device";

/// Bytes, base64 on the way.
#[derive(Clone, PartialEq, Eq, Default)]
pub struct Sealed(pub Vec<u8>);

impl std::fmt::Debug for Sealed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Sealed({} bytes)", self.0.len())
    }
}

impl Serialize for Sealed {
    fn serialize<S: Serializer>(&self, to: S) -> std::result::Result<S::Ok, S::Error> {
        to.serialize_str(&base64(&self.0))
    }
}

impl<'de> Deserialize<'de> for Sealed {
    fn deserialize<D: Deserializer<'de>>(from: D) -> std::result::Result<Self, D::Error> {
        let text = String::deserialize(from)?;
        let text = text.trim_end_matches('=').replace('+', "-");
        crate::session::base64_url(&text.replace('/', "_"))
            .map(Sealed)
            .ok_or_else(|| serde::de::Error::custom("not base64"))
    }
}

fn base64(bytes: &[u8]) -> String {
    const SIGNS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for part in bytes.chunks(3) {
        let bits = part
            .iter()
            .fold(0u32, |all, byte| all << 8 | u32::from(*byte))
            << (8 * (3 - part.len()));
        for i in 0..4 {
            if i <= part.len() {
                out.push(char::from(SIGNS[(bits >> (18 - 6 * i) & 63) as usize]));
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Where a conversation stands on the server.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct SealedState {
    pub group: String,
    pub epoch: u64,
    pub head: i64,
    /// The position at which this group began.
    pub since: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealedDevice {
    pub id: String,
    pub user_id: String,
    /// Told only of one's own devices.
    #[serde(default)]
    pub client: Option<String>,
    #[serde(default)]
    pub created_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct SealedConversation {
    pub state: Option<SealedState>,
    pub participants: Vec<String>,
    /// Every signed-in device of theirs that can take part.
    pub devices: Vec<SealedDevice>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealedInvitation {
    pub conversation_id: String,
    pub position: i64,
    pub at: i64,
    pub bytes: Sealed,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct SealedLine {
    pub position: i64,
    pub at: i64,
    pub bytes: Sealed,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct SealedLog {
    pub lines: Vec<SealedLine>,
    pub state: Option<SealedState>,
}

/// A change of the members that goes with what is added to the log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SealedChange {
    pub welcome: Option<Sealed>,
    pub devices: Vec<String>,
    /// The group that is given up for this one.
    pub replaces: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SealedAppend {
    pub group: String,
    pub epoch: u64,
    /// The same again is taken once.
    pub id: String,
    pub bytes: Sealed,
    pub change: Option<SealedChange>,
}

/// The `code` of a refusal, such as `STALE`.
pub fn refusal(error: &ApiError) -> Option<String> {
    let ApiError::Http { body, .. } = error else {
        return None;
    };
    let body: Value = serde_json::from_str(body).ok()?;
    body.get("code")?.as_str().map(str::to_string)
}

enum Body {
    None,
    Json(Value),
    File(Vec<u8>),
}

/// More than the largest file is on its way for, before it is given up.
const FILE_TIME: std::time::Duration = std::time::Duration::from_secs(600);

impl Api {
    async fn sealed<T: serde::de::DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        token: &str,
        device: &str,
        body: Option<Value>,
    ) -> Result<T> {
        let body = body.map_or(Body::None, Body::Json);
        let bytes = self.sealed_raw(method, path, token, device, body).await?;
        serde_json::from_slice(&bytes).map_err(|e| ApiError::Decode(format!("{path}: {e}")))
    }

    async fn sealed_raw(
        &self,
        method: Method,
        path: &str,
        token: &str,
        device: &str,
        body: Body,
    ) -> Result<Vec<u8>> {
        let url = format!("{}/api/v1/e2ee{path}", self.base());
        let mut bearer = self.in_use(token);
        let (mut renewed, mut proved) = (false, false);
        loop {
            let mut ask = self
                .http()
                .request(method.clone(), &url)
                .bearer_auth(&bearer)
                .header(DEVICE_HEADER, device);
            if method != Method::GET {
                ask = ask.header("X-CSRF-Token", self.csrf_token(token).await?);
            }
            ask = match &body {
                Body::None => ask,
                Body::Json(body) => ask.json(body),
                Body::File(bytes) => ask
                    .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
                    .body(bytes.clone()),
            };
            if path.contains("/files") {
                ask = ask.timeout(FILE_TIME);
            }
            let broken = |e: reqwest::Error| ApiError::Transport(e.to_string());
            let answer = Self::deliver(ask).await.map_err(broken)?;
            let status = answer.status();
            let bytes = answer.bytes().await.map_err(broken)?;
            if status.is_success() {
                return Ok(bytes.into());
            }
            let text = String::from_utf8_lossy(&bytes);
            if status == StatusCode::UNAUTHORIZED && !renewed {
                renewed = true;
                bearer = self.renew(token, &bearer).await?;
            } else if status == StatusCode::FORBIDDEN && is_csrf_failure_body(&text) && !proved {
                proved = true;
                self.invalidate_csrf(token);
            } else {
                return Err(ApiError::Http {
                    status: status.as_u16(),
                    body: text.chars().take(500).collect(),
                });
            }
        }
    }

    /// Register this device for the session, and hand in key packages. Returns how many the
    /// server has now, the last resort not counted.
    pub async fn sealed_register(
        &self,
        token: &str,
        device: &str,
        packages: &[Sealed],
        last_resort: Option<&Sealed>,
    ) -> Result<usize> {
        let body = json!({ "packages": packages, "lastResort": last_resort });
        let path = format!("/devices/{}", url_encode(device));
        let answer: Value = self
            .sealed(Method::PUT, &path, token, device, Some(body))
            .await?;
        let count = answer.get("packages").and_then(Value::as_u64);
        Ok(count.unwrap_or(0) as usize)
    }

    pub async fn sealed_invitations(
        &self,
        token: &str,
        device: &str,
    ) -> Result<Vec<SealedInvitation>> {
        #[derive(Deserialize)]
        struct Answer {
            invitations: Vec<SealedInvitation>,
        }
        let answer: Answer = self
            .sealed(Method::GET, "/invitations", token, device, None)
            .await?;
        Ok(answer.invitations)
    }

    pub async fn sealed_invitation_done(
        &self,
        token: &str,
        device: &str,
        conversation: &str,
    ) -> Result<()> {
        let path = format!("/invitations/{}", url_encode(conversation));
        self.sealed::<Value>(Method::DELETE, &path, token, device, None)
            .await
            .map(drop)
    }

    pub async fn sealed_conversation(
        &self,
        token: &str,
        device: &str,
        conversation: &str,
    ) -> Result<SealedConversation> {
        let path = format!("/conversations/{}", url_encode(conversation));
        self.sealed(Method::GET, &path, token, device, None).await
    }

    /// One key package of each device, as `(device, package)`.
    pub async fn sealed_packages(
        &self,
        token: &str,
        device: &str,
        conversation: &str,
        of: &[String],
    ) -> Result<Vec<(String, Sealed)>> {
        #[derive(Deserialize)]
        struct One {
            #[serde(rename = "deviceId")]
            device: String,
            package: Sealed,
        }
        #[derive(Deserialize)]
        struct Answer {
            packages: Vec<One>,
        }
        let path = format!("/conversations/{}/packages", url_encode(conversation));
        let body = Some(json!({ "devices": of }));
        let answer: Answer = self
            .sealed(Method::POST, &path, token, device, body)
            .await?;
        let all = answer.packages.into_iter();
        Ok(all.map(|one| (one.device, one.package)).collect())
    }

    pub async fn sealed_log(
        &self,
        token: &str,
        device: &str,
        conversation: &str,
        after: i64,
    ) -> Result<SealedLog> {
        let conversation = url_encode(conversation);
        let path = format!("/conversations/{conversation}/log?after={after}");
        self.sealed(Method::GET, &path, token, device, None).await
    }

    /// Add to the end of the log. Returns the position.
    pub async fn sealed_append(
        &self,
        token: &str,
        device: &str,
        conversation: &str,
        what: &SealedAppend,
    ) -> Result<i64> {
        #[derive(Deserialize)]
        struct Answer {
            position: i64,
        }
        let path = format!("/conversations/{}/log", url_encode(conversation));
        let body = serde_json::to_value(what).map_err(|e| ApiError::Decode(e.to_string()))?;
        let answer: Answer = self
            .sealed(Method::POST, &path, token, device, Some(body))
            .await?;
        Ok(answer.position)
    }

    /// Hand in a file that was sealed. Returns the name the server gave it.
    pub async fn sealed_keep_file(
        &self,
        token: &str,
        device: &str,
        conversation: &str,
        sealed: Vec<u8>,
    ) -> Result<String> {
        #[derive(Deserialize)]
        struct Answer {
            id: String,
        }
        let path = format!("/conversations/{}/files", url_encode(conversation));
        let body = Body::File(sealed);
        let answer = self
            .sealed_raw(Method::POST, &path, token, device, body)
            .await?;
        let answer: Answer =
            serde_json::from_slice(&answer).map_err(|e| ApiError::Decode(e.to_string()))?;
        Ok(answer.id)
    }

    pub async fn sealed_file(
        &self,
        token: &str,
        device: &str,
        conversation: &str,
        file: &str,
    ) -> Result<Vec<u8>> {
        let (conversation, file) = (url_encode(conversation), url_encode(file));
        let path = format!("/conversations/{conversation}/files/{file}");
        self.sealed_raw(Method::GET, &path, token, device, Body::None)
            .await
    }

    /// Take back a file of one's own.
    pub async fn sealed_drop_file(
        &self,
        token: &str,
        device: &str,
        conversation: &str,
        file: &str,
    ) -> Result<()> {
        let (conversation, file) = (url_encode(conversation), url_encode(file));
        let path = format!("/conversations/{conversation}/files/{file}");
        self.sealed_raw(Method::DELETE, &path, token, device, Body::None)
            .await
            .map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bytes_go_as_base64_and_come_back() {
        for (plain, coded) in [("", ""), ("f", "Zg=="), ("fo", "Zm8="), ("foo", "Zm9v")] {
            assert_eq!(base64(plain.as_bytes()), coded);
        }
        let all = Sealed((0..=255).collect());
        let text = serde_json::to_string(&all).unwrap();
        assert!(text.contains('+') && text.contains('/'));
        assert_eq!(serde_json::from_str::<Sealed>(&text).unwrap(), all);
        assert!(serde_json::from_str::<Sealed>("\"*\"").is_err());
        assert_eq!(format!("{all:?}"), "Sealed(256 bytes)");
    }

    #[test]
    fn a_change_and_a_message_are_told_apart() {
        let mut what = SealedAppend {
            group: "g".into(),
            epoch: 0,
            id: "i".into(),
            bytes: Sealed(vec![1]),
            change: None,
        };
        // The server takes only an explicit null for a message.
        assert!(serde_json::to_value(&what).unwrap()["change"].is_null());
        what.change = Some(SealedChange {
            welcome: None,
            devices: vec![],
            replaces: None,
        });
        assert!(serde_json::to_value(&what).unwrap()["change"].is_object());
    }

    #[test]
    fn a_refusal_says_which() {
        let http = |body: &str| ApiError::Http {
            status: 409,
            body: body.into(),
        };
        let code = refusal(&http(r#"{"error":"x","code":"STALE"}"#));
        assert_eq!(code.as_deref(), Some("STALE"));
        assert_eq!(refusal(&http("<html>")), None);
        assert_eq!(refusal(&ApiError::SessionEnded), None);
    }
}
