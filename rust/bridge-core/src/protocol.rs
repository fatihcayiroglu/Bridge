//! Typed socket protocol for the message paths the local-first core drives.
//!
//! Sources of truth (what the code actually does, not `server/socket/contracts.ts`,
//! which has drifted — see RUST-SHARED-SERVICES.md):
//! - outbound send frame: `client/js/core/message-composer-policy.ts` `outboxPayload`;
//! - outbound edit/delete/react frames: `local-first/message-operation-sync.ts` `emitOperation`;
//! - server acceptance: `server/middleware/validate.ts` `validateSocketPayload` +
//!   `socketSchemas.{sendMessage,editMessage,deleteMessage,reactMessage}`;
//! - inbound confirmations/refusals: `client/js/core/MessageLoader.svelte` socket handlers,
//!   `server/lib/deliveryAck.ts`, `server/lib/messageMutations.ts`.
//!
//! The server drops an invalid payload *silently* (early return, no error
//! event), so a frame that fails [`ClientFrame::server_validation`] would only
//! surface as an ACK timeout. Shells can now refuse it before emitting.

use serde_json::{Map, Value};

use crate::jscompat::{js_number_to_string, js_string, js_to_number, js_trim, utf16_len};
use crate::oplog::{LocalOperation, OperationPayload};
use crate::outbox::OutboxEntry;

/// Per-frame size cap a shell enforces before emitting (Socket.IO default
/// `maxHttpBufferSize` is 1 MB; every schema field is far below this).
pub const MAX_FRAME_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldType {
    String,
    Number,
    Boolean,
}

/// One rule of a server `Schema` (`FieldRules`), restricted to the types the
/// message schemas use.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FieldRule {
    pub name: &'static str,
    pub kind: FieldType,
    pub required: bool,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub one_of: &'static [&'static str],
}

const fn string(name: &'static str, required: bool, min: Option<f64>, max: f64) -> FieldRule {
    FieldRule {
        name,
        kind: FieldType::String,
        required,
        min,
        max: Some(max),
        one_of: &[],
    }
}

/// `socketSchemas.sendMessage`.
pub const SEND_MESSAGE: &[FieldRule] = &[
    string("channelId", true, Some(1.0), 64.0),
    string("serverId", true, Some(1.0), 64.0),
    string("content", false, None, 2000.0),
    FieldRule {
        name: "type",
        kind: FieldType::String,
        required: false,
        min: None,
        max: None,
        one_of: &["normal", "file", "sticker"],
    },
    string("replyToId", false, None, 64.0),
    string("fileUrl", false, None, 512.0),
    string("fileName", false, None, 200.0),
    string("fileType", false, None, 64.0),
    string("stickerPackId", false, None, 64.0),
    string("stickerId", false, None, 64.0),
];

/// `socketSchemas.editMessage`.
pub const EDIT_MESSAGE: &[FieldRule] = &[
    string("messageId", true, Some(1.0), 64.0),
    string("channelId", true, Some(1.0), 64.0),
    string("content", true, Some(1.0), 2000.0),
    string("clientNonce", false, Some(1.0), 64.0),
    FieldRule {
        name: "baseVersion",
        kind: FieldType::Number,
        required: false,
        min: Some(0.0),
        max: None,
        one_of: &[],
    },
];

/// `socketSchemas.reactMessage`.
pub const REACT_MESSAGE: &[FieldRule] = &[
    string("messageId", true, Some(1.0), 64.0),
    string("channelId", true, Some(1.0), 64.0),
    string("emoji", true, Some(1.0), 10.0),
    FieldRule {
        name: "active",
        kind: FieldType::Boolean,
        required: false,
        min: None,
        max: None,
        one_of: &[],
    },
    string("clientNonce", false, Some(1.0), 64.0),
];

/// `socketSchemas.deleteMessage`.
pub const DELETE_MESSAGE: &[FieldRule] = &[
    string("messageId", true, Some(1.0), 64.0),
    string("channelId", true, Some(1.0), 64.0),
    string("clientNonce", false, Some(1.0), 64.0),
];

/// `SocketValidationResult`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SocketValidation {
    pub valid: bool,
    pub errors: Vec<String>,
}

fn validate_field(rule: &FieldRule, value: Option<&Value>, errors: &mut Vec<String>) {
    let path = rule.name;
    let missing =
        matches!(value, None | Some(Value::Null)) || value == Some(&Value::String(String::new()));
    if rule.required && missing {
        errors.push(format!("{path} is required"));
        return;
    }
    let Some(value) = value.filter(|_| !missing) else {
        return;
    };
    let bound = |n: f64| js_number_to_string(n);
    match rule.kind {
        FieldType::Boolean => {
            if !value.is_boolean() {
                errors.push(format!("{path} must be a boolean"));
            }
        }
        FieldType::String => {
            let Value::String(text) = value else {
                errors.push(format!("{path} must be a string"));
                return;
            };
            let trimmed = js_trim(text);
            let length = utf16_len(trimmed) as f64;
            if let Some(min) = rule.min.filter(|min| length < *min) {
                errors.push(format!("{path} must be at least {} characters", bound(min)));
            }
            if let Some(max) = rule.max.filter(|max| length > *max) {
                errors.push(format!("{path} must be at most {} characters", bound(max)));
            }
            if !rule.one_of.is_empty() && !rule.one_of.contains(&trimmed) {
                errors.push(format!("{path} must be one of: {}", rule.one_of.join(", ")));
            }
        }
        FieldType::Number => {
            let Some(number) = value.as_f64().filter(|n| n.is_finite()) else {
                errors.push(format!("{path} must be a number"));
                return;
            };
            if let Some(min) = rule.min.filter(|min| number < *min) {
                errors.push(format!("{path} must be >= {}", bound(min)));
            }
            if let Some(max) = rule.max.filter(|max| number > *max) {
                errors.push(format!("{path} must be <= {}", bound(max)));
            }
        }
    }
}

/// `validateSocketPayload`. Arrays pass the object check in JS
/// (`typeof [] === 'object'`) and then miss every field; mirrored here.
pub fn validate_socket_payload(data: &Value, schema: &[FieldRule]) -> SocketValidation {
    let fields = match data {
        Value::Object(map) => Some(map),
        Value::Array(_) => None,
        _ => {
            return SocketValidation {
                valid: false,
                errors: vec!["payload must be an object".into()],
            };
        }
    };
    let mut errors = Vec::new();
    for rule in schema {
        validate_field(rule, fields.and_then(|map| map.get(rule.name)), &mut errors);
    }
    SocketValidation {
        valid: errors.is_empty(),
        errors,
    }
}

/// Outbound events this core produces.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientEvent {
    MessageSend,
    MessageEdit,
    MessageDelete,
    MessageReact,
}

impl ClientEvent {
    pub fn name(self) -> &'static str {
        match self {
            ClientEvent::MessageSend => "message:send",
            ClientEvent::MessageEdit => "message:edit",
            ClientEvent::MessageDelete => "message:delete",
            ClientEvent::MessageReact => "message:react",
        }
    }

    pub fn schema(self) -> &'static [FieldRule] {
        match self {
            ClientEvent::MessageSend => SEND_MESSAGE,
            ClientEvent::MessageEdit => EDIT_MESSAGE,
            ClientEvent::MessageDelete => DELETE_MESSAGE,
            ClientEvent::MessageReact => REACT_MESSAGE,
        }
    }
}

/// A frame ready for `socket.emit(event, payload)`.
#[derive(Debug, Clone, PartialEq)]
pub struct ClientFrame {
    pub event: ClientEvent,
    pub payload: Value,
}

impl ClientFrame {
    /// What the server's `validateSocketPayload` will decide for this frame.
    pub fn server_validation(&self) -> SocketValidation {
        validate_socket_payload(&self.payload, self.event.schema())
    }

    /// Serialized size of the payload in bytes (bounded-resource check).
    pub fn encoded_len(&self) -> usize {
        crate::crypto::to_json_bytes(&self.payload).len()
    }
}

/// `outboxPayload(entry)`: the `message:send` frame for an outbox entry.
pub fn send_frame(entry: &OutboxEntry) -> ClientFrame {
    let source = entry.as_map();
    let mut payload = Map::new();
    let mut copy = |key: &str| {
        if let Some(value) = source.get(key) {
            payload.insert(key.into(), value.clone());
        }
    };
    copy("channelId");
    copy("serverId");
    copy("content");
    match source.get("messageType").and_then(Value::as_str) {
        Some("file") => {
            payload.insert("type".into(), Value::String("file".into()));
            for key in ["fileUrl", "fileName", "fileType"] {
                if let Some(value) = source.get(key) {
                    payload.insert(key.into(), value.clone());
                }
            }
        }
        Some("sticker") => {
            payload.insert("type".into(), Value::String("sticker".into()));
            for key in ["stickerPackId", "stickerId"] {
                if let Some(value) = source.get(key) {
                    payload.insert(key.into(), value.clone());
                }
            }
        }
        _ => {}
    }
    if crate::jscompat::truthy(source.get("replyToId")) {
        payload.insert("replyToId".into(), source["replyToId"].clone());
    }
    payload.insert("ackId".into(), Value::String(entry.ack_id().into()));
    payload.insert("_tmpId".into(), Value::String(entry.ack_id().into()));
    ClientFrame {
        event: ClientEvent::MessageSend,
        payload: Value::Object(payload),
    }
}

/// `emitOperation(socket, operation)`: the frame for a durable mutation.
pub fn operation_frame(operation: &LocalOperation) -> ClientFrame {
    let mut payload = Map::new();
    payload.insert(
        "messageId".into(),
        Value::String(operation.target_id.clone()),
    );
    payload.insert(
        "channelId".into(),
        Value::String(operation.channel_id.clone()),
    );
    let event = match &operation.payload {
        OperationPayload::Edit {
            content,
            base_version,
        } => {
            payload.insert("content".into(), Value::String(content.clone()));
            payload.insert("clientNonce".into(), Value::String(operation.op_id.clone()));
            payload.insert(
                "baseVersion".into(),
                Value::Number(crate::jscompat::js_number(*base_version)),
            );
            ClientEvent::MessageEdit
        }
        OperationPayload::Delete { .. } => {
            payload.insert("clientNonce".into(), Value::String(operation.op_id.clone()));
            ClientEvent::MessageDelete
        }
        OperationPayload::Reaction { emoji, desired } => {
            payload.insert("emoji".into(), Value::String(emoji.clone()));
            payload.insert("active".into(), Value::Bool(*desired));
            payload.insert("clientNonce".into(), Value::String(operation.op_id.clone()));
            ClientEvent::MessageReact
        }
    };
    ClientFrame {
        event,
        payload: Value::Object(payload),
    }
}

/// Why the server refused a send (`rejectPendingSend` kinds).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendRefusal {
    Rate,
    Slowmode,
    Duplicate,
    Timeout,
}

/// What an inbound server event means for the local-first state. The shell
/// applies UI effects itself; the store effects are the same for every shell.
#[derive(Debug, Clone, PartialEq)]
pub enum InboundEffect {
    /// `message:ack`: the pending send `key` is stored as `message_id`.
    ResolveSend {
        key: String,
        message_id: String,
        ts: Option<f64>,
    },
    /// `error:message` carrying a send key: the send failed with `code`.
    FailSend { key: String, code: Option<String> },
    /// `error:spam|slowmode|timeout`: refused, `amount` is ms or s as sent.
    RejectSend {
        key: String,
        refusal: SendRefusal,
        amount: f64,
    },
    /// A durable operation was confirmed by its echo.
    ResolveOperation { op_id: String },
    /// A durable operation was refused (`code` defaults to `MUTATION_REJECTED`).
    RejectOperation { op_id: String, code: String },
    /// A confirmed message for the history cache.
    AppendHistory { channel_id: String, message: Value },
    /// A partial update (edit/reaction) for the history cache of the open channel.
    UpdateHistory { message: Value },
    /// A deletion marker for the history cache of the open channel.
    TombstoneHistory { message_id: String },
    /// `warn:spam`.
    SpamWarning,
}

fn non_empty(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// `payload?.ackId ?? payload?.tmpId`, then `isNonEmptyString`.
fn send_key(payload: &Value) -> Option<String> {
    let key = match payload.get("ackId") {
        None | Some(Value::Null) => payload.get("tmpId"),
        some => some,
    };
    non_empty(key).map(str::to_string)
}

/// Interpret one inbound event the way `MessageLoader.svelte` does.
/// `open_channel` is the channel the shell has open (`message:new` is
/// recorded only for it, like the JS handler).
pub fn interpret(event: &str, payload: &Value, open_channel: Option<&str>) -> Vec<InboundEffect> {
    let mut effects = Vec::new();
    match event {
        "message:new" => {
            if let (Some(_), Some(channel)) = (
                non_empty(payload.get("_id")),
                non_empty(payload.get("channelId")),
            ) && Some(channel) == open_channel
            {
                effects.push(InboundEffect::AppendHistory {
                    channel_id: channel.to_string(),
                    message: payload.clone(),
                });
            }
        }
        "message:ack" => {
            if let (Some(key), Some(message_id)) =
                (send_key(payload), non_empty(payload.get("messageId")))
            {
                effects.push(InboundEffect::ResolveSend {
                    key,
                    message_id: message_id.to_string(),
                    ts: payload
                        .get("ts")
                        .filter(|ts| crate::jscompat::truthy(Some(ts)))
                        .and_then(Value::as_f64),
                });
            }
        }
        "error:message" => {
            if let Some(key) = send_key(payload) {
                effects.push(InboundEffect::FailSend {
                    key,
                    code: payload
                        .get("code")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                });
            }
            if let Some(nonce) = non_empty(payload.get("clientNonce"))
                && matches!(
                    payload.get("event").and_then(Value::as_str),
                    Some("message:edit" | "message:delete" | "message:react")
                )
            {
                let code = match payload.get("code") {
                    None | Some(Value::Null) => "MUTATION_REJECTED".to_string(),
                    code => js_string(code),
                };
                effects.push(InboundEffect::RejectOperation {
                    op_id: nonce.to_string(),
                    code,
                });
            }
        }
        "error:spam" | "error:slowmode" | "error:timeout" => {
            if let Some(key) = send_key(payload) {
                let (refusal, amount_key) = match event {
                    "error:spam" => {
                        let reason = payload.get("reason").and_then(Value::as_str);
                        let duplicate = matches!(reason, Some("spam_duplicate" | "spam_repeat"));
                        (
                            if duplicate {
                                SendRefusal::Duplicate
                            } else {
                                SendRefusal::Rate
                            },
                            "remainingMs",
                        )
                    }
                    "error:slowmode" => (SendRefusal::Slowmode, "remaining"),
                    _ => (SendRefusal::Timeout, "remaining"),
                };
                effects.push(InboundEffect::RejectSend {
                    key,
                    refusal,
                    amount: js_to_number(payload.get(amount_key)),
                });
            }
        }
        "warn:spam" => effects.push(InboundEffect::SpamWarning),
        "message:edited" => {
            if non_empty(payload.get("_id")).is_some() {
                let mut canonical = payload.as_object().cloned().unwrap_or_default();
                let nonce = canonical.shift_remove("clientNonce");
                if let Some(op_id) = non_empty(nonce.as_ref()) {
                    effects.push(InboundEffect::ResolveOperation {
                        op_id: op_id.to_string(),
                    });
                }
                effects.push(InboundEffect::UpdateHistory {
                    message: Value::Object(canonical),
                });
            }
        }
        "message:deleted" => {
            if let Some(id) = non_empty(payload.get("id")) {
                effects.push(InboundEffect::TombstoneHistory {
                    message_id: id.to_string(),
                });
                if let Some(op_id) = non_empty(payload.get("clientNonce")) {
                    effects.push(InboundEffect::ResolveOperation {
                        op_id: op_id.to_string(),
                    });
                }
            }
        }
        "message:reaction" => {
            if let Some(message_id) = non_empty(payload.get("messageId")) {
                let mut patch = Map::new();
                patch.insert("_id".into(), Value::String(message_id.to_string()));
                if let Some(channel) = open_channel.filter(|c| !c.is_empty()) {
                    patch.insert("channelId".into(), Value::String(channel.to_string()));
                }
                let reactions = match payload.get("reactions") {
                    None | Some(Value::Null) => Value::Object(Map::new()),
                    Some(value) => value.clone(),
                };
                patch.insert("reactions".into(), reactions);
                effects.push(InboundEffect::UpdateHistory {
                    message: Value::Object(patch),
                });
                if let Some(op_id) = non_empty(payload.get("clientNonce")) {
                    effects.push(InboundEffect::ResolveOperation {
                        op_id: op_id.to_string(),
                    });
                }
            }
        }
        _ => {}
    }
    effects
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validation_mirrors_validate_field() {
        let ok = validate_socket_payload(
            &json!({"messageId": "m", "channelId": "c", "content": " x ", "baseVersion": 0}),
            EDIT_MESSAGE,
        );
        assert!(ok.valid, "{ok:?}");
        let bad = validate_socket_payload(
            &json!({"messageId": "", "channelId": 5, "content": "   ", "clientNonce": "x".repeat(65), "baseVersion": -1}),
            EDIT_MESSAGE,
        );
        assert_eq!(
            bad.errors,
            [
                "messageId is required",
                "channelId must be a string",
                "content must be at least 1 characters",
                "clientNonce must be at most 64 characters",
                "baseVersion must be >= 0",
            ]
        );
        assert_eq!(
            validate_socket_payload(&json!(null), DELETE_MESSAGE).errors,
            ["payload must be an object"]
        );
        assert_eq!(
            validate_socket_payload(&json!("x"), DELETE_MESSAGE).errors,
            ["payload must be an object"]
        );
        assert_eq!(
            validate_socket_payload(&json!([]), DELETE_MESSAGE)
                .errors
                .len(),
            2
        );
        let react = validate_socket_payload(
            &json!({"messageId": "m", "channelId": "c", "emoji": "e", "active": 1}),
            REACT_MESSAGE,
        );
        assert_eq!(react.errors, ["active must be a boolean"]);
        let send = validate_socket_payload(
            &json!({"channelId": "c", "serverId": "s", "type": "gif"}),
            SEND_MESSAGE,
        );
        assert_eq!(send.errors, ["type must be one of: normal, file, sticker"]);
        let nan = validate_socket_payload(
            &json!({"messageId": "m", "channelId": "c", "content": "x", "baseVersion": "1"}),
            EDIT_MESSAGE,
        );
        assert_eq!(nan.errors, ["baseVersion must be a number"]);
        for event in [
            ClientEvent::MessageSend,
            ClientEvent::MessageEdit,
            ClientEvent::MessageDelete,
            ClientEvent::MessageReact,
        ] {
            assert!(event.name().starts_with("message:"));
        }
    }

    #[test]
    fn inbound_interpretation() {
        assert_eq!(
            interpret(
                "message:ack",
                &json!({"ackId": null, "tmpId": "t", "messageId": "m", "ts": 5}),
                None
            ),
            [InboundEffect::ResolveSend {
                key: "t".into(),
                message_id: "m".into(),
                ts: Some(5.0)
            }]
        );
        assert!(
            interpret(
                "message:ack",
                &json!({"ackId": "", "tmpId": "t", "messageId": "m"}),
                None
            )
            .is_empty()
        );
        assert_eq!(
            interpret(
                "error:message",
                &json!({"ackId": "a", "clientNonce": "o", "event": "message:react"}),
                None
            ),
            [
                InboundEffect::FailSend {
                    key: "a".into(),
                    code: None
                },
                InboundEffect::RejectOperation {
                    op_id: "o".into(),
                    code: "MUTATION_REJECTED".into()
                },
            ]
        );
        assert_eq!(
            interpret(
                "error:message",
                &json!({"clientNonce": "o", "event": "message:send", "code": "X"}),
                None
            ),
            []
        );
        assert_eq!(
            interpret(
                "error:spam",
                &json!({"ackId": "a", "reason": "spam_repeat", "remainingMs": "7"}),
                None
            ),
            [InboundEffect::RejectSend {
                key: "a".into(),
                refusal: SendRefusal::Duplicate,
                amount: 7.0
            }]
        );
        assert_eq!(
            interpret(
                "error:slowmode",
                &json!({"tmpId": "a", "remaining": 3}),
                None
            ),
            [InboundEffect::RejectSend {
                key: "a".into(),
                refusal: SendRefusal::Slowmode,
                amount: 3.0
            }]
        );
        assert!(interpret("error:timeout", &json!({"remaining": 3}), None).is_empty());
        assert_eq!(
            interpret("warn:spam", &json!({}), None),
            [InboundEffect::SpamWarning]
        );
        let edited = interpret(
            "message:edited",
            &json!({"_id": "m", "content": "x", "clientNonce": "o"}),
            None,
        );
        assert_eq!(
            edited[0],
            InboundEffect::ResolveOperation { op_id: "o".into() }
        );
        assert_eq!(
            edited[1],
            InboundEffect::UpdateHistory {
                message: json!({"_id": "m", "content": "x"})
            }
        );
        assert_eq!(
            interpret(
                "message:deleted",
                &json!({"id": "m", "clientNonce": "o"}),
                None
            ),
            [
                InboundEffect::TombstoneHistory {
                    message_id: "m".into()
                },
                InboundEffect::ResolveOperation { op_id: "o".into() }
            ]
        );
        assert_eq!(
            interpret(
                "message:reaction",
                &json!({"messageId": "m", "reactions": null}),
                Some("c")
            ),
            [InboundEffect::UpdateHistory {
                message: json!({"_id": "m", "channelId": "c", "reactions": {}})
            }]
        );
        assert_eq!(
            interpret(
                "message:new",
                &json!({"_id": "m", "channelId": "c"}),
                Some("d")
            ),
            []
        );
        assert_eq!(
            interpret(
                "message:new",
                &json!({"_id": "m", "channelId": "c"}),
                Some("c")
            )
            .len(),
            1
        );
        assert!(interpret("unknown", &json!({}), None).is_empty());
    }
}
