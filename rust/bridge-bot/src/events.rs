//! The bot's live connection. The server puts a bot only in its own room: it hears the invocations of its own
//! commands and the interactions with its own components, never a channel as a whole.

use futures_util::FutureExt;
use rust_socketio::{
    Event, Payload, TransportType,
    asynchronous::{Client, ClientBuilder},
};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::api::{Bot, BotError, SDK};

/// Somebody called one of this bot's slash commands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invocation {
    /// What [`Bot::reply`] answers.
    pub message_id: String,
    pub server_id: String,
    pub channel_id: String,
    pub user_id: String,
    /// The command, in lower case, without the slash.
    pub name: String,
    /// The words after it.
    pub args: Vec<String>,
    pub content: String,
}

impl Invocation {
    /// Reads a `message:new` the server sent to this bot; `None` for anything that is not a slash command.
    pub fn from_message(message: &Value) -> Option<Self> {
        let text = |key: &str| {
            message
                .get(key)
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
        };
        let content = text("content")?;
        // As the server reads it: the name right after the slash.
        let rest = content.trim().strip_prefix('/')?;
        if rest.starts_with(char::is_whitespace) {
            return None;
        }
        let mut words = rest.split_whitespace();
        let name = words.next()?.to_lowercase();
        let named = (1..=32).contains(&name.len())
            && name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-');
        if !named {
            return None;
        }
        Some(Invocation {
            message_id: text("_id")?,
            server_id: text("serverId")?,
            channel_id: text("channelId")?,
            user_id: text("userId")?,
            name,
            args: words.map(str::to_owned).collect(),
            content,
        })
    }
}

/// A press on one of this bot's buttons, a choice in its menu, a context command or a submitted form.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Interaction {
    /// `button`, `select`, `user_command`, `message_command` or `modal_submit`.
    pub kind: String,
    pub custom_id: Option<String>,
    pub value: Option<String>,
    pub message_id: Option<String>,
    pub channel_id: Option<String>,
    pub server_id: Option<String>,
    pub user_id: String,
    pub target_user_id: Option<String>,
    pub target_message_id: Option<String>,
    /// What a submitted form held, as the server passed it on.
    pub modal_data: Option<Value>,
}

impl Interaction {
    pub fn from_payload(payload: &Value) -> Option<Self> {
        let text = |key: &str| {
            payload
                .get(key)
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
        };
        Some(Interaction {
            kind: text("type")?,
            custom_id: text("customId"),
            value: text("value"),
            message_id: text("messageId"),
            channel_id: text("channelId"),
            server_id: text("serverId"),
            user_id: text("userId")?,
            target_user_id: text("targetUserId"),
            target_message_id: text("targetMessageId"),
            modal_data: payload.get("modalData").filter(|v| !v.is_null()).cloned(),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BotEvent {
    /// The server let the bot in: the bot and the community it belongs to. Again after each reconnection.
    Ready {
        bot_id: String,
        server_id: String,
    },
    Command(Invocation),
    Interaction(Interaction),
    /// The connection went; it comes back by itself, with [`BotEvent::Ready`] again.
    Disconnected {
        reason: String,
    },
}

/// The events of one connection. Dropping it, or [`Events::close`], ends the connection.
pub struct Events {
    client: Option<Client>,
    receiver: mpsc::UnboundedReceiver<BotEvent>,
}

impl std::fmt::Debug for Events {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Events")
            .field("open", &self.client.is_some())
            .finish()
    }
}

impl Events {
    /// The next event; `None` once the connection was closed.
    pub async fn next(&mut self) -> Option<BotEvent> {
        self.receiver.recv().await
    }

    pub async fn close(mut self) {
        if let Some(client) = self.client.take() {
            let _ = client.disconnect().await;
        }
    }
}

impl Drop for Events {
    fn drop(&mut self) {
        let runtime = tokio::runtime::Handle::try_current();
        if let (Some(client), Ok(runtime)) = (self.client.take(), runtime) {
            runtime.spawn(async move {
                let _ = client.disconnect().await;
            });
        }
    }
}

fn payload_value(payload: Payload) -> Value {
    #[allow(deprecated)]
    match payload {
        Payload::Text(mut values) if values.len() == 1 => values.pop().unwrap_or_default(),
        Payload::Text(values) => Value::Array(values),
        Payload::String(text) => serde_json::from_str(&text).unwrap_or(Value::String(text)),
        Payload::Binary(_) => Value::Null,
    }
}

/// What a server message means to a bot; `None` for what it does not use.
pub(crate) fn heard(event: &str, payload: &Value) -> Option<BotEvent> {
    match event {
        "botAuthenticated" => Some(BotEvent::Ready {
            bot_id: payload.get("botId")?.as_str()?.to_owned(),
            server_id: payload.get("serverId")?.as_str()?.to_owned(),
        }),
        "message:new" => Invocation::from_message(payload).map(BotEvent::Command),
        "interaction" => Interaction::from_payload(payload).map(BotEvent::Interaction),
        _ => None,
    }
}

impl Bot {
    /// Opens the bot's live connection; it reconnects by itself.
    pub async fn connect(&self) -> Result<Events, BotError> {
        let (sender, receiver) = mpsc::unbounded_channel();
        let (on_any, on_close, on_error) = (sender.clone(), sender.clone(), sender);
        let client = ClientBuilder::new(self.base.clone())
            .transport_type(TransportType::Websocket)
            .opening_header("User-Agent", SDK)
            .auth(json!({ "token": self.token, "isBot": true }))
            .reconnect(true)
            .reconnect_on_disconnect(true)
            .reconnect_delay(1_000, 30_000)
            .on_any(move |event, payload, _| {
                let sender = on_any.clone();
                async move {
                    let name = match event {
                        Event::Custom(name) => name,
                        other => other.as_str().to_owned(),
                    };
                    if let Some(event) = heard(&name, &payload_value(payload)) {
                        let _ = sender.send(event);
                    }
                }
                .boxed()
            })
            .on(Event::Close, move |_, _| {
                let sender = on_close.clone();
                async move {
                    let _ = sender.send(BotEvent::Disconnected {
                        reason: "closed".into(),
                    });
                }
                .boxed()
            })
            .on(Event::Error, move |payload, _| {
                let sender = on_error.clone();
                async move {
                    // The words of a transport error, never the handshake (which holds the token).
                    let reason = match payload_value(payload) {
                        Value::String(text) => text.chars().take(200).collect(),
                        _ => "error".into(),
                    };
                    let _ = sender.send(BotEvent::Disconnected { reason });
                }
                .boxed()
            })
            .connect()
            .await
            .map_err(|e| BotError::Network(e.to_string().replace(&self.token, "<token>")))?;
        Ok(Events {
            client: Some(client),
            receiver,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_slash_command_becomes_an_invocation() {
        let message = |content: &str| json!({ "_id": "m1", "serverId": "s1", "channelId": "c1", "userId": "u1", "content": content, "extra": 1 });
        let call = Invocation::from_message(&message("/Roll  2d6   fast")).unwrap();
        assert_eq!(
            (call.name.as_str(), call.args.clone()),
            ("roll", vec!["2d6".to_owned(), "fast".to_owned()])
        );
        assert_eq!(
            (call.message_id.as_str(), call.channel_id.as_str()),
            ("m1", "c1")
        );
        for not in ["hello /roll", "/", "/ roll", "/çay", "/a!b"] {
            assert_eq!(Invocation::from_message(&message(not)), None, "{not:?}");
        }
        assert_eq!(
            Invocation::from_message(&json!({ "content": "/roll" })),
            None,
            "no ids"
        );
    }

    #[test]
    fn the_server_messages_a_bot_uses_and_nothing_else() {
        assert_eq!(
            heard(
                "botAuthenticated",
                &json!({ "botId": "b1", "serverId": "s1" })
            ),
            Some(BotEvent::Ready {
                bot_id: "b1".into(),
                server_id: "s1".into()
            })
        );
        let pressed = heard(
            "interaction",
            &json!({
                "type": "button", "customId": "yes", "value": null, "messageId": "m2", "channelId": "c1",
                "serverId": "s1", "userId": "u2", "botId": "b1", "modalData": null,
            }),
        );
        let Some(BotEvent::Interaction(pressed)) = pressed else {
            panic!("{pressed:?}")
        };
        assert_eq!(
            (
                pressed.kind.as_str(),
                pressed.custom_id.as_deref(),
                pressed.value
            ),
            ("button", Some("yes"), None)
        );
        assert_eq!(pressed.modal_data, None);
        assert_eq!(
            heard("interaction", &json!({ "type": "button" })),
            None,
            "nobody pressed it"
        );
        assert_eq!(heard("message:edit", &json!({})), None);
        assert_eq!(heard("presence", &json!({})), None);
    }
}
