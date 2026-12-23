//! What a call between two people needs from the server besides its socket events
//! (`GET /rtc/ice-config`, `server/lib/turnConfig.ts`).

use std::fmt;

use serde::Deserialize;

use crate::{Api, Result};

/// How two clients may find each other. The credentials are for the caller and for a limited time.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(from = "Answer")]
pub struct IceConfig {
    pub servers: Vec<IceServer>,
    /// The server allows relays only, so that nobody learns the address of the other.
    pub relay_only: bool,
}

#[derive(Clone, PartialEq, Eq)]
pub struct IceServer {
    pub urls: Vec<String>,
    pub username: String,
    pub credential: String,
}

/// Without the credentials, which would end up in a log.
impl fmt::Debug for IceServer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IceServer")
            .field("urls", &self.urls)
            .finish_non_exhaustive()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Answer {
    ice_servers: Vec<Entry>,
    #[serde(default)]
    ice_transport_policy: String,
}

#[derive(Deserialize)]
struct Entry {
    urls: Urls,
    #[serde(default)]
    username: String,
    #[serde(default)]
    credential: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Urls {
    One(String),
    Many(Vec<String>),
}

impl From<Answer> for IceConfig {
    fn from(answer: Answer) -> Self {
        let servers = answer.ice_servers.into_iter().map(|entry| IceServer {
            urls: match entry.urls {
                Urls::One(url) => vec![url],
                Urls::Many(urls) => urls,
            },
            username: entry.username,
            credential: entry.credential,
        });
        IceConfig {
            servers: servers.collect(),
            relay_only: answer.ice_transport_policy == "relay",
        }
    }
}

impl Api {
    pub async fn ice_config(&self, token: &str) -> Result<IceConfig> {
        self.get("/rtc/ice-config", token).await
    }
}
