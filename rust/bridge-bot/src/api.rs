//! The bot API over HTTPS: who the bot is, its commands and its replies.

use std::time::Duration;

use reqwest::{Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// Sent with every request, so that a server's logs can tell SDKs apart.
pub(crate) const SDK: &str = concat!("bridge-bot-rust/", env!("CARGO_PKG_VERSION"));
/// How often a request that the server asked to wait for is sent again.
const RETRIES: u32 = 3;
/// The longest wait a server may ask for before the SDK gives up instead.
const MAX_WAIT: Duration = Duration::from_secs(60);
const TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, thiserror::Error)]
pub enum BotError {
    /// The address is not `https://`, or `http://` to this computer only.
    #[error("not a server address: {0}")]
    BadAddress(String),
    /// A bot token starts with `brg_bot_`.
    #[error("not a bot token")]
    BadToken,
    /// What the SDK refuses before asking the server, such as a command name the server would not take.
    #[error("invalid: {0}")]
    Invalid(String),
    /// The server answered with an error: its status and the code it gave (`error` of its answer).
    #[error("refused ({status}): {code}")]
    Refused { status: u16, code: String },
    /// The server asked to wait longer than the SDK waits, or more often.
    #[error("too many requests; again in {seconds} s")]
    RateLimited { seconds: u64 },
    #[error("network: {0}")]
    Network(String),
    #[error("the server answered something else: {0}")]
    Unexpected(String),
}

/// The bot's own account, as `GET /api/v1/bots/me` shows it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct BotInfo {
    #[serde(rename = "_id")]
    pub id: String,
    pub username: String,
    #[serde(rename = "serverId")]
    pub server_id: String,
    #[serde(default)]
    pub description: Option<String>,
}

/// A slash command: `/name args`. Names are 1 to 32 of `a-z 0-9 _ -`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Command {
    pub name: String,
    pub description: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub usage: String,
    /// The permission an invoker must hold in the channel (`MANAGE_MESSAGES`, `KICK_MEMBERS`, ...); the server
    /// checks it before the invocation reaches the bot. A bot never learns what the invoker may do.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission: Option<String>,
}

impl Command {
    pub fn new(name: impl Into<String>, description: impl Into<String>) -> Self {
        Command {
            name: name.into(),
            description: description.into(),
            usage: String::new(),
            permission: None,
        }
    }

    pub fn usage(mut self, usage: impl Into<String>) -> Self {
        self.usage = usage.into();
        self
    }

    pub fn permission(mut self, permission: impl Into<String>) -> Self {
        self.permission = Some(permission.into());
        self
    }

    fn check(&self) -> Result<(), BotError> {
        let name_ok = (1..=32).contains(&self.name.len())
            && self
                .name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-');
        if !name_ok {
            return Err(BotError::Invalid(format!("command name {:?}", self.name)));
        }
        if self.description.trim().chars().count() > 100 || self.usage.trim().chars().count() > 200
        {
            return Err(BotError::Invalid(format!(
                "/{}: description or usage too long",
                self.name
            )));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum ContextKind {
    /// On a person.
    #[serde(rename = "USER_COMMAND")]
    User,
    /// On a message.
    #[serde(rename = "MESSAGE_COMMAND")]
    Message,
}

/// An entry of the menu of a person or a message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ContextCommand {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: ContextKind,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission: Option<String>,
}

/// A command that looks administrative and asks for no permission: everybody who may use the bot can call it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Warning {
    pub name: String,
    pub code: String,
    /// The permission the server suggests.
    pub suggested: String,
}

/// What the server took, and what it warns about.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Registered {
    pub count: usize,
    pub warnings: Vec<Warning>,
}

/// The message a reply became.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Reply {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(rename = "channelId")]
    pub channel_id: String,
    pub content: String,
}

/// A bot, signed in by its token. Cheap to clone: clones share one connection pool.
#[derive(Clone)]
pub struct Bot {
    pub(crate) base: String,
    pub(crate) token: String,
    http: reqwest::Client,
}

impl std::fmt::Debug for Bot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never the token.
        f.debug_struct("Bot")
            .field("base", &self.base)
            .finish_non_exhaustive()
    }
}

/// `https://` anywhere, `http://` only to this computer: a token never crosses a network unencrypted.
pub(crate) fn server_base(address: &str) -> Result<String, BotError> {
    let base = address.trim().trim_end_matches('/');
    let bad = || BotError::BadAddress(base.to_owned());
    let (scheme, rest) = base.split_once("://").ok_or_else(bad)?;
    let host_port = rest.split('/').next().unwrap_or("");
    if host_port.is_empty() || host_port.contains('@') || rest.contains(['?', '#', ' ']) {
        return Err(bad());
    }
    let host = match host_port.strip_prefix('[') {
        Some(v6) => v6.split(']').next().unwrap_or(""),
        None => host_port.rsplit_once(':').map_or(host_port, |(h, _)| h),
    };
    let loopback = matches!(host, "localhost" | "127.0.0.1" | "::1");
    match scheme.to_ascii_lowercase().as_str() {
        "https" => Ok(base.to_owned()),
        "http" if loopback => Ok(base.to_owned()),
        _ => Err(bad()),
    }
}

impl Bot {
    /// A bot of the server at `address`, with the token its owner made for it.
    pub fn new(address: &str, token: impl Into<String>) -> Result<Self, BotError> {
        let token = token.into();
        let shaped = token.starts_with("brg_bot_")
            && token.len() < 512
            && token.bytes().all(|b| b.is_ascii_graphic());
        if !shaped {
            return Err(BotError::BadToken);
        }
        let http = reqwest::Client::builder()
            .timeout(TIMEOUT)
            .user_agent(SDK)
            .build()
            .map_err(|e| BotError::Network(e.to_string()))?;
        Ok(Bot {
            base: server_base(address)?,
            token,
            http,
        })
    }

    pub(crate) async fn call<T: serde::de::DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<T, BotError> {
        let url = format!("{}{path}", self.base);
        for attempt in 0..=RETRIES {
            let mut request = self
                .http
                .request(method.clone(), &url)
                .header("Authorization", format!("Bot {}", self.token))
                .header("X-Bridge-SDK", SDK);
            if let Some(body) = &body {
                request = request.json(body);
            }
            let answer = request
                .send()
                .await
                .map_err(|e| BotError::Network(e.without_url().to_string()))?;
            let status = answer.status();
            if status == StatusCode::TOO_MANY_REQUESTS {
                let seconds = retry_after(
                    answer
                        .headers()
                        .get("retry-after")
                        .and_then(|v| v.to_str().ok()),
                );
                if attempt == RETRIES || seconds > MAX_WAIT.as_secs_f64() {
                    return Err(BotError::RateLimited {
                        seconds: seconds.ceil() as u64,
                    });
                }
                tokio::time::sleep(Duration::from_secs_f64(seconds)).await;
                continue;
            }
            let text = answer
                .text()
                .await
                .map_err(|e| BotError::Network(e.without_url().to_string()))?;
            if !status.is_success() {
                return Err(refusal(status.as_u16(), &text));
            }
            let text = if text.trim().is_empty() {
                "null"
            } else {
                &text
            };
            return serde_json::from_str(text).map_err(|e| BotError::Unexpected(e.to_string()));
        }
        unreachable!("the last attempt returns")
    }

    /// The bot's own account.
    pub async fn me(&self) -> Result<BotInfo, BotError> {
        self.call(Method::GET, "/api/v1/bots/me", None).await
    }

    /// The slash commands this bot answers, all of them: what is not in the list is no longer its command.
    pub async fn register_commands(&self, commands: &[Command]) -> Result<Registered, BotError> {
        commands.iter().try_for_each(Command::check)?;
        let mut seen = std::collections::BTreeSet::new();
        if let Some(twice) = commands.iter().find(|c| !seen.insert(c.name.as_str())) {
            return Err(BotError::Invalid(format!("/{} twice", twice.name)));
        }
        let body = json!({ "commands": commands });
        registered(
            self.call(Method::PATCH, "/api/v1/bots/me/slash-commands", Some(body))
                .await?,
        )
    }

    /// The entries this bot adds to the menus of people and messages.
    pub async fn register_context_commands(
        &self,
        commands: &[ContextCommand],
    ) -> Result<Registered, BotError> {
        for command in commands {
            let name = command.name.trim();
            if name.is_empty() || name.chars().count() > 32 {
                return Err(BotError::Invalid(format!("context command {name:?}")));
            }
        }
        let body = json!({ "commands": commands });
        registered(
            self.call(
                Method::PATCH,
                "/api/v1/bots/me/context-commands",
                Some(body),
            )
            .await?,
        )
    }

    /// Answers an invocation of one of this bot's commands, by the id of the message that invoked it. The server
    /// checks again that the invocation is this bot's, at most 15 minutes old and answered at most five times,
    /// and lets the community's automatic moderation read the reply.
    pub async fn reply(
        &self,
        invocation_message_id: &str,
        content: &str,
    ) -> Result<Reply, BotError> {
        if invocation_message_id.is_empty() || invocation_message_id.len() > 128 {
            return Err(BotError::Invalid("invocation id".into()));
        }
        if content.trim().is_empty() {
            return Err(BotError::Invalid("an empty reply".into()));
        }
        #[derive(Deserialize)]
        struct Answer {
            message: Reply,
        }
        let path = format!(
            "/api/v1/bots/interactions/{}/reply",
            encode(invocation_message_id)
        );
        let answer: Answer = self
            .call(Method::POST, &path, Some(json!({ "content": content })))
            .await?;
        Ok(answer.message)
    }
}

fn registered(answer: Value) -> Result<Registered, BotError> {
    let count = answer
        .get("commands")
        .and_then(Value::as_array)
        .map(Vec::len);
    let count = count.ok_or_else(|| BotError::Unexpected("no commands in the answer".into()))?;
    let warnings = answer
        .get("warnings")
        .cloned()
        .map(serde_json::from_value)
        .transpose();
    let warnings = warnings.map_err(|e| BotError::Unexpected(e.to_string()))?;
    Ok(Registered {
        count,
        warnings: warnings.unwrap_or_default(),
    })
}

/// The seconds of a `Retry-After` header; one second when it says nothing usable.
pub(crate) fn retry_after(header: Option<&str>) -> f64 {
    let seconds = header.and_then(|h| h.trim().parse::<f64>().ok());
    seconds
        .filter(|s| s.is_finite() && *s >= 0.0)
        .unwrap_or(1.0)
}

/// The server's code for a refusal: `error` of its JSON answer, else the status's own reason. Never more than 200
/// characters of what the server wrote.
pub(crate) fn refusal(status: u16, body: &str) -> BotError {
    let code = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_owned));
    let reason = StatusCode::from_u16(status)
        .ok()
        .and_then(|s| s.canonical_reason().map(str::to_owned));
    let code = code.or(reason).unwrap_or_else(|| "error".into());
    BotError::Refused {
        status,
        code: code.chars().take(200).collect(),
    }
}

/// A path segment, percent-encoded.
pub(crate) fn encode(segment: &str) -> String {
    segment
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_token_is_sent_only_encrypted_or_to_this_computer() {
        assert_eq!(
            server_base("https://bridge.example/").unwrap(),
            "https://bridge.example"
        );
        assert_eq!(
            server_base(" http://127.0.0.1:3000 ").unwrap(),
            "http://127.0.0.1:3000"
        );
        assert_eq!(
            server_base("http://localhost:3000").unwrap(),
            "http://localhost:3000"
        );
        assert_eq!(
            server_base("http://[::1]:3000").unwrap(),
            "http://[::1]:3000"
        );
        for bad in [
            "http://bridge.example",
            "http://localhost.evil.example",
            "ftp://bridge.example",
            "bridge.example",
            "https://",
            "https://user:pw@bridge.example",
            "https://bridge.example/?x=1",
        ] {
            assert!(server_base(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn only_a_bot_token_is_taken_and_it_is_never_shown() {
        assert!(matches!(
            Bot::new("https://b.example", "user-token"),
            Err(BotError::BadToken)
        ));
        assert!(matches!(
            Bot::new("https://b.example", "brg_bot_a b"),
            Err(BotError::BadToken)
        ));
        let bot = Bot::new("https://b.example", "brg_bot_secret123").unwrap();
        assert!(!format!("{bot:?}").contains("secret123"));
    }

    #[test]
    fn commands_are_checked_as_the_server_checks_them() {
        assert!(Command::new("ping", "pong").check().is_ok());
        assert!(
            Command::new("ban-user_2", "x")
                .permission("BAN_MEMBERS")
                .check()
                .is_ok()
        );
        for bad in ["", "Ping", "with space", "çay", &"x".repeat(33)] {
            assert!(Command::new(bad, "x").check().is_err(), "{bad:?}");
        }
        assert!(Command::new("a", "x".repeat(101)).check().is_err());
        let wire = serde_json::to_value(
            Command::new("kick", "Kicks")
                .usage("@who")
                .permission("KICK_MEMBERS"),
        )
        .unwrap();
        assert_eq!(
            wire,
            json!({ "name": "kick", "description": "Kicks", "usage": "@who", "permission": "KICK_MEMBERS" })
        );
        let plain = serde_json::to_value(Command::new("ping", "")).unwrap();
        assert_eq!(plain, json!({ "name": "ping", "description": "" }));
        let menu = ContextCommand {
            name: "Report".into(),
            kind: ContextKind::Message,
            description: String::new(),
            permission: None,
        };
        assert_eq!(
            serde_json::to_value(menu).unwrap(),
            json!({ "name": "Report", "type": "MESSAGE_COMMAND" })
        );
    }

    #[test]
    fn refusals_keep_the_servers_code_and_no_more() {
        let refused = |status, body: &str| match refusal(status, body) {
            BotError::Refused { status, code } => (status, code),
            other => panic!("{other:?}"),
        };
        assert_eq!(
            refused(403, r#"{"error":"MISSING_SCOPE"}"#),
            (403, "MISSING_SCOPE".into())
        );
        assert_eq!(refused(404, "<html>"), (404, "Not Found".into()));
        assert_eq!(
            refused(400, &format!(r#"{{"error":"{}"}}"#, "x".repeat(500)))
                .1
                .len(),
            200
        );
        assert_eq!(retry_after(Some(" 2.5 ")), 2.5);
        assert_eq!(retry_after(Some("soon")), 1.0);
        assert_eq!(retry_after(Some("-3")), 1.0);
        assert_eq!(retry_after(None), 1.0);
        assert_eq!(encode("m/1 ç"), "m%2F1%20%C3%A7");
    }

    #[test]
    fn what_the_server_registered_is_read_with_its_warnings() {
        let answer = json!({ "commands": [{ "name": "ban" }], "warnings": [{ "name": "ban", "code": "COMMAND_WITHOUT_PERMISSION", "suggested": "BAN_MEMBERS" }] });
        let got = registered(answer).unwrap();
        assert_eq!(got.count, 1);
        assert_eq!(got.warnings[0].suggested, "BAN_MEMBERS");
        assert_eq!(
            registered(json!({ "commands": [] })).unwrap(),
            Registered::default()
        );
        assert!(registered(json!({})).is_err());
    }
}
