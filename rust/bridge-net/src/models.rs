//! Wire models. Lenient by design: the server returns `_id` (and often `id`), optional fields vary
//! between routes, and unknown fields are kept in `extra` so nothing is silently lost.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::voice_messages::{VoiceInfo, voice_from};

fn id_from(map: &Map<String, Value>) -> Option<String> {
    ["_id", "id"].iter().find_map(|k| match map.get(*k) {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    })
}

fn str_field(map: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|k| map.get(*k).and_then(Value::as_str).map(str::to_string))
}

fn num_field(map: &Map<String, Value>, keys: &[&str]) -> Option<f64> {
    keys.iter().find_map(|k| match map.get(*k) {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.parse().ok(),
        _ => None,
    })
}

macro_rules! lenient {
    ($name:ident { $($field:ident : $ty:ty = $expr:expr),* $(,)? }) => {
        #[derive(Debug, Clone, PartialEq, Serialize)]
        pub struct $name {
            pub id: String,
            $(pub $field: $ty,)*
            #[serde(skip)]
            pub extra: Map<String, Value>,
        }
        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                let map = Map::<String, Value>::deserialize(d)?;
                let id = id_from(&map).ok_or_else(|| serde::de::Error::custom(concat!(stringify!($name), " without _id/id")))?;
                #[allow(unused_variables)]
                let m = &map;
                Ok(Self { id, $($field: { let f: fn(&Map<String, Value>) -> $ty = $expr; f(m) },)* extra: map.clone() })
            }
        }
    };
}

lenient!(User {
    username: String = |m| str_field(m, &["username"]).unwrap_or_default(),
    display_name: String = |m| str_field(m, &["displayName", "username"]).unwrap_or_default(),
    avatar_color: Option<String> = |m| str_field(m, &["avatarColor"]),
    avatar_url: Option<String> = |m| str_field(m, &["avatarUrl"]),
});

lenient!(Server {
    name: String = |m| str_field(m, &["name"]).unwrap_or_default(),
    owner_id: Option<String> = |m| str_field(m, &["ownerId", "owner"]),
    icon: Option<String> = |m| str_field(m, &["icon"]),
    icon_url: Option<String> = |m| str_field(m, &["iconUrl"]),
});

lenient!(Channel {
    server_id: Option<String> = |m| str_field(m, &["serverId"]),
    name: String = |m| str_field(m, &["name"]).unwrap_or_default(),
    kind: String = |m| str_field(m, &["type"]).unwrap_or_else(|| "text".into()),
    position: f64 = |m| num_field(m, &["position"]).unwrap_or(0.0),
    topic: Option<String> = |m| str_field(m, &["topic"]),
    category_id: Option<String> = |m| str_field(m, &["categoryId"]),
    // The heading it is listed under; see `ChannelList::new`.
    section: String = |m| str_field(m, &["category"]).unwrap_or_else(|| "GENERAL".into()),
});

lenient!(Category {
    name: String = |m| str_field(m, &["name"]).unwrap_or_default(),
    position: f64 = |m| num_field(m, &["position"]).unwrap_or(0.0),
});

/// The channels of a server in the order they are shown in.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ChannelList {
    pub channels: Vec<Channel>,
    pub categories: Vec<Category>,
}

impl ChannelList {
    /// Channels without a category come first and have no heading. A server that has no categories
    /// may still have an older kind, a mere text on each channel; one such text for all of them
    /// says nothing.
    pub fn new(mut channels: Vec<Channel>, mut categories: Vec<Category>) -> Self {
        channels.sort_by(|a, b| a.position.total_cmp(&b.position));
        categories.sort_by(|a, b| a.position.total_cmp(&b.position));
        if categories.is_empty() {
            let mut texts: Vec<String> = vec![];
            for channel in &channels {
                if !texts.contains(&channel.section) {
                    texts.push(channel.section.clone());
                }
            }
            channels.sort_by_key(|c| texts.iter().position(|text| *text == c.section));
            if texts.len() < 2 {
                channels.iter_mut().for_each(|c| c.section.clear());
            }
        } else {
            let place = |channel: &Channel| {
                let id = channel.category_id.as_ref()?;
                categories.iter().position(|category| &category.id == id)
            };
            for channel in &mut channels {
                let name = place(channel).map(|at| categories[at].name.clone());
                channel.section = name.unwrap_or_default();
            }
            channels.sort_by_key(place);
        }
        ChannelList {
            channels,
            categories,
        }
    }
}

lenient!(Message {
    channel_id: String = |m| str_field(m, &["channelId"]).unwrap_or_default(),
    author_id: Option<String> = |m| str_field(m, &["userId", "authorId", "author"]),
    author_name: String = |m| str_field(m, &["displayName", "username", "authorName"]).unwrap_or_default(),
    content: String = |m| str_field(m, &["content"]).unwrap_or_default(),
    created_at: f64 = |m| num_field(m, &["createdAt", "timestamp"]).unwrap_or(0.0),
    edited: bool = |m| m.get("editedAt").is_some_and(|v| !v.is_null()) || m.get("edited").and_then(Value::as_bool).unwrap_or(false),
    kind: String = |m| str_field(m, &["type"]).unwrap_or_else(|| "text".into()),
    edited_at: Option<f64> = |m| num_field(m, &["editedAt"]),
    dm_id: Option<String> = |m| str_field(m, &["dmId"]),
    group_id: Option<String> = |m| str_field(m, &["groupId"]),
    thread_id: Option<String> = |m| str_field(m, &["threadId"]),
    server_id: Option<String> = |m| str_field(m, &["serverId"]),
    reply_to_id: Option<String> = |m| str_field(m, &["replyToId"]),
    thread_count: u32 = |m| num_field(m, &["threadCount"]).map(|n| n.max(0.0) as u32).unwrap_or(0),
    reactions: Reactions = |m| reactions_from(m.get("reactions")),
    attachment: Option<Attachment> = attachment_from,
    client_nonce: Option<String> = |m| str_field(m, &["clientNonce"]),
    voice: Option<VoiceInfo> = voice_from,
    transcript: Option<String> = |m| str_field(m, &["transcript"]).filter(|t| !t.is_empty()),
    sticker: Option<Sticker> = sticker_from,
});

/// `emoji → user ids`, as every reaction broadcast and stored message carries it. Ordered by
/// emoji so a re-render never reorders chips.
pub type Reactions = std::collections::BTreeMap<String, Vec<String>>;

/// Reactions arrive as an object, or as a JSON string from older rows (`messages-edit.ts`).
pub fn reactions_from(v: Option<&Value>) -> Reactions {
    let obj = match v {
        Some(Value::Object(o)) => o.clone(),
        Some(Value::String(s)) => match serde_json::from_str::<Value>(s) {
            Ok(Value::Object(o)) => o,
            _ => return Reactions::new(),
        },
        _ => return Reactions::new(),
    };
    obj.into_iter()
        .filter_map(|(emoji, users)| {
            let users: Vec<String> = users
                .as_array()?
                .iter()
                .filter_map(|u| u.as_str().map(str::to_string))
                .collect();
            (!users.is_empty()).then_some((emoji, users))
        })
        .collect()
}

/// A file message (`type: 'file'`, `messages-send.ts`): the protected `/uploads/<name>` URL.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attachment {
    pub url: String,
    pub file_name: String,
    pub file_type: String,
}

impl Attachment {
    pub fn is_sound(&self) -> bool {
        self.file_type.starts_with("audio/")
    }

    pub fn is_image(&self) -> bool {
        matches!(
            self.file_type.as_str(),
            "image/jpeg" | "image/png" | "image/gif" | "image/webp" | "image/bmp" | "image/tiff"
        )
    }
}

fn attachment_from(m: &Map<String, Value>) -> Option<Attachment> {
    let url = str_field(m, &["fileUrl"]).filter(|u| !u.is_empty())?;
    Some(Attachment {
        file_name: str_field(m, &["fileName"]).unwrap_or_else(|| "dosya".into()),
        file_type: str_field(m, &["fileType"]).unwrap_or_default(),
        url,
    })
}

/// A sticker as it was when it was sent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Sticker {
    pub name: String,
    pub url: String,
}

fn sticker_from(m: &Map<String, Value>) -> Option<Sticker> {
    let sticker = m.get("sticker")?.as_object()?;
    Some(Sticker {
        name: str_field(sticker, &["name"]).unwrap_or_default(),
        url: str_field(sticker, &["url"]).filter(|url| !url.is_empty())?,
    })
}

fn user_from(v: Option<&Value>) -> Option<User> {
    v.and_then(|v| serde_json::from_value(v.clone()).ok())
}

lenient!(DmConversation {
    other: Option<User> = |m| user_from(m.get("other")),
    participants: Vec<String> = |m| m.get("participants").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default(),
    unread_count: u64 = |m| num_field(m, &["unreadCount"]).map(|n| n.max(0.0) as u64).unwrap_or(0),
    last_message_at: f64 = |m| num_field(m, &["lastMessageAt", "createdAt"]).unwrap_or(0.0),
    encrypted: bool = |m| m.get("encrypted").and_then(Value::as_bool) == Some(true),
});

lenient!(GroupDm {
    name: String = |m| str_field(m, &["name"]).unwrap_or_default(),
    icon: Option<String> = |m| str_field(m, &["icon"]),
    owner_id: Option<String> = |m| str_field(m, &["ownerId"]),
    members: Vec<User> = |m| m.get("members").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| serde_json::from_value(v.clone()).ok()).collect()).unwrap_or_default(),
    unread_count: u64 = |m| num_field(m, &["unreadCount"]).map(|n| n.max(0.0) as u64).unwrap_or(0),
    last_message_at: f64 = |m| num_field(m, &["lastMessageAt", "createdAt"]).unwrap_or(0.0),
    encrypted: bool = |m| m.get("encrypted").and_then(Value::as_bool) == Some(true),
});

lenient!(Thread {
    channel_id: String = |m| str_field(m, &["channelId"]).unwrap_or_default(),
    server_id: String = |m| str_field(m, &["serverId"]).unwrap_or_default(),
    parent_message_id: Option<String> = |m| str_field(m, &["parentMessageId"]),
    name: String = |m| str_field(m, &["name"]).unwrap_or_default(),
    message_count: u64 = |m| num_field(m, &["messageCount"]).map(|n| n.max(0.0) as u64).unwrap_or(0),
    created_by: Option<String> = |m| str_field(m, &["createdBy"]),
    locked: bool = |m| flag(m, "locked"),
    pinned: bool = |m| flag(m, "pinned"),
    first_message: String = |m| str_field(m, &["firstMessage"]).unwrap_or_default(),
    tags: Vec<String> = |m| tags_from(m.get("tags")),
    last_message_at: f64 = |m| num_field(m, &["lastMessageAt", "createdAt"]).unwrap_or(0.0),
});

/// Booleans of threads are stored as 0 and 1.
fn flag(m: &Map<String, Value>, name: &str) -> bool {
    m.get(name)
        .is_some_and(|v| v.as_bool() == Some(true) || v.as_i64() == Some(1))
}

/// A list of the forum has them as an array, a single thread as the stored JSON text.
fn tags_from(v: Option<&Value>) -> Vec<String> {
    match v {
        Some(Value::String(s)) => serde_json::from_str(s).unwrap_or_default(),
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(|t| t.as_str().map(str::to_string))
            .collect(),
        _ => vec![],
    }
}

/// `POST /upload` answer (`routes/upload.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadedFile {
    pub url: String,
    pub file_name: String,
    pub file_type: String,
    #[serde(default)]
    pub size: u64,
}

impl Message {
    /// Version an edit is based on (`messageMutations.ts`: `editedAt ?? createdAt`).
    pub fn version(&self) -> f64 {
        self.edited_at.unwrap_or(self.created_at)
    }
}

impl Channel {
    pub fn is_text(&self) -> bool {
        matches!(self.kind.as_str(), "text" | "announcement" | "forum")
    }

    pub fn age_limited(&self) -> bool {
        flag(&self.extra, "nsfw")
    }

    /// Bits of sound a second, for each speaker.
    pub fn bitrate(&self) -> Option<u32> {
        let bits = self.extra.get("bitrate")?.as_u64()?;
        u32::try_from(bits).ok()
    }

    /// Has posts, each with its own thread, instead of messages.
    pub fn is_forum(&self) -> bool {
        self.kind == "forum"
    }
}

/// `GET /channels/:cid/messages` page. The server sorts oldest → newest within a page.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePage {
    pub messages: Vec<Message>,
    #[serde(default)]
    pub has_more: bool,
    #[serde(default)]
    pub next_cursor: Option<Value>,
    #[serde(default)]
    pub prev_cursor: Option<Value>,
}

impl MessagePage {
    pub fn older_cursor(&self) -> Option<&str> {
        self.prev_cursor.as_ref()?.as_str()
    }
}

/// Authenticated session returned by login/register.
#[derive(Debug, Clone)]
pub struct Session {
    pub token: String,
    pub user: User,
}

/// The server's active session on an admitted voice channel.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySession {
    pub activity_id: String,
    pub channel_id: String,
    pub server_id: String,
    pub session_id: String,
    pub host_user_id: String,
    pub participants: Vec<String>,
}

/// `GET /servers/:serverId/reports` answer.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationReports {
    pub reports: Vec<ModerationReport>,
    pub count: u64,
}

/// One open report row.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationReport {
    pub id: String,
    pub message_id: String,
    pub channel_id: String,
    pub thread_id: Option<String>,
    pub reason: String,
    pub detail: String,
    pub created_at: f64,
    pub channel: ModerationReportChannel,
    pub message: ModerationReportMessage,
    pub evidence: ModerationReportEvidence,
    /// What became of the message since: `unchanged`, `edited`, `deleted`, `removed` or `unknown`.
    #[serde(default)]
    pub current_state: String,
    pub reporter: ModerationReportReporter,
}

/// Channel context of a report.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationReportChannel {
    #[serde(rename = "_id")]
    pub id: String,
    pub name: Option<String>,
    pub available: bool,
}

/// Message context of a report.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationReportMessage {
    pub display_name: String,
    pub preview: String,
}

/// Evidence captured at report time.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationReportEvidence {
    /// `captured`, `scrubbed` (after the retention period) or `not_captured`.
    pub state: String,
    #[serde(default)]
    pub author_name: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub message_type: Option<String>,
    #[serde(default)]
    pub file_name: Option<String>,
}

/// Reporter of a report.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationReportReporter {
    #[serde(rename = "_id")]
    pub id: String,
    pub display_name: String,
}

/// `PUT /servers/:serverId/reports/:reportId` answer.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationReportResolution {
    pub resolved: bool,
    pub resolution: String,
    pub report: ResolvedReport,
}

/// The stored row of a report that was handled, of which the client needs the id.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ResolvedReport {
    #[serde(rename = "_id")]
    pub id: String,
}

/// `GET /servers/:serverId/audit-log` answer.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationAuditLog {
    pub entries: Vec<ModerationAuditEntry>,
    pub total: u64,
}

/// `GET /servers/:serverId/audit-log/verify`: whether the log is still what was written.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogReport {
    pub intact: bool,
    pub sealed: u64,
    pub before_seals: u64,
    pub let_go: u64,
    /// Seals from outside the database; with none, a missing end does not show.
    pub heads_compared: u64,
    pub head: Option<LogHead>,
    pub problem_count: u64,
}

/// The newest row of a sealed log.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct LogHead {
    pub seq: u64,
    pub seal: String,
}

/// One audit log entry.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationAuditEntry {
    #[serde(rename = "_id")]
    pub id: Option<String>,
    pub created_at: Option<f64>,
    pub actor_name: Option<String>,
    pub action: Option<String>,
    pub target_name: Option<String>,
    pub detail: Option<String>,
    pub channel_name: Option<String>,
    pub undo: Option<ModerationUndoAssessment>,
}

/// Whether a permission change can be undone.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationUndoAssessment {
    pub supported: bool,
    pub can_undo: bool,
    pub reason: Option<String>,
}

/// Answer of a moderation action (timeout/kick/ban/unban).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationActionResult {
    pub ok: bool,
    /// When a timeout ends, as an ISO 8601 date (`routes/moderation.ts`).
    #[serde(default)]
    pub until: Option<String>,
}

/// AutoMod rule (wire type mirroring server/db entities).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomodRule {
    #[serde(rename = "_id")]
    pub id: String,
    pub server_id: String,
    #[serde(rename = "type")]
    pub rule_type: String,
    pub enabled: bool,
    pub config: serde_json::Value,
    pub created_by: String,
    pub updated_at: u64,
}

/// One ban list entry.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BanEntry {
    pub user_id: String,
    /// Missing from older servers, and when the account no longer exists.
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default, rename = "banReason")]
    pub reason: Option<String>,
}

impl BanEntry {
    /// What to call the banned person: the id when the server gave no name.
    pub fn name(&self) -> &str {
        let given = |n: &'_ Option<String>| n.as_deref().is_some_and(|n| !n.is_empty());
        match (&self.display_name, &self.username) {
            (Some(name), _) if given(&self.display_name) => name,
            (_, Some(name)) if given(&self.username) => name,
            _ => &self.user_id,
        }
    }
}

/// One server role.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Role {
    #[serde(rename = "_id")]
    pub id: String,
    pub server_id: String,
    pub name: String,
    pub color: String,
    pub permissions: u64,
    pub position: i32,
    #[serde(default)]
    pub display_on_profile: bool,
}

/// Role assigned to a member (display-only; permissions never leak).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberRole {
    #[serde(rename = "_id")]
    pub id: String,
    pub name: String,
    pub color: String,
    pub position: i32,
}

/// One channel permission override.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelPermission {
    pub channel_id: String,
    pub channel_name: String,
    pub visible: bool,
    pub capabilities: ChannelCapabilities,
}

/// Capabilities for one channel.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelCapabilities {
    pub send_messages: bool,
    pub attach_files: bool,
    pub manage_messages: bool,
    pub connect: bool,
    pub speak: bool,
}

/// Role preview across channels (GET /servers/:sid/roles/:rid/preview).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RolePreview {
    pub simulation: bool,
    pub role: RolePreviewRole,
    pub summary: RolePreviewSummary,
    pub channels: Vec<ChannelPermission>,
}

/// Role info in preview.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RolePreviewRole {
    pub id: String,
    pub name: String,
}

/// Preview summary.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RolePreviewSummary {
    pub total_channels: u32,
    pub visible_channels: u32,
    pub sendable_channels: u32,
    pub attachable_channels: u32,
    pub manageable_channels: u32,
}

/// Community server for discovery.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverServer {
    #[serde(rename = "_id")]
    pub id: String,
    pub name: String,
    pub icon: Option<String>,
    pub icon_url: Option<String>,
    pub banner_url: Option<String>,
    pub description: Option<String>,
    pub tags: Vec<String>,
    pub category: Option<String>,
    pub member_count: u32,
    pub featured: bool,
}

/// Personal data access request.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataAccessRequest {
    #[serde(alias = "_id")]
    pub id: String,
    pub categories: Vec<String>,
    pub status: String,
    pub resolution: Option<String>,
    /// Epoch milliseconds.
    pub created_at: u64,
    /// Epoch milliseconds.
    pub due_at: u64,
    /// Epoch milliseconds.
    pub closed_at: Option<u64>,
}

/// Answer of GET /api/account/data-requests.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataAccessRequests {
    pub requests: Vec<DataAccessRequest>,
}

/// Validated summary of `GET /api/account/export` (`bridge-personal-export` v1).
/// Built by `rest::validate_personal_export`; never deserialized from an unvalidated body.
#[derive(Debug, Clone, PartialEq)]
pub struct PortabilityExport {
    /// Always `bridge-personal-export` after validation.
    pub format: String,
    /// Always `1` after validation.
    pub version: u32,
    /// ISO-8601 UTC timestamp string (`YYYY-MM-DDTHH:MM:SS.sssZ`).
    pub generated_at: String,
    pub user_id: String,
    pub username: String,
    pub email: Option<String>,
    /// Owned server ids (`data.ownedServers`).
    pub servers: Vec<String>,
    /// Channel ids (`data.channels`, when present).
    pub channels: Vec<String>,
    /// Number of rows in `data.messages`.
    pub messages_count: u64,
    /// Withheld categories named by `notes.withheld`.
    pub withheld: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_accepts_server_shapes() {
        let m: Message = serde_json::from_value(serde_json::json!({
            "_id": "m1", "channelId": "c1", "userId": "u1", "displayName": "Ayşe",
            "content": "Günaydın 👋", "createdAt": 1764660000000u64, "editedAt": null, "reactions": []
        }))
        .unwrap();
        assert_eq!(m.id, "m1");
        assert_eq!(m.author_name, "Ayşe");
        assert!(!m.edited);
        assert!(m.extra.contains_key("reactions"));
        let numeric_id: Server =
            serde_json::from_value(serde_json::json!({"id": 7, "name": "x"})).unwrap();
        assert_eq!(numeric_id.id, "7");
        assert!(serde_json::from_value::<Channel>(serde_json::json!({"name": "no id"})).is_err());
    }

    #[test]
    fn message_messaging_fields() {
        let m: Message = serde_json::from_value(serde_json::json!({
            "_id": "m2", "channelId": "c1", "content": "", "type": "file", "createdAt": 10, "editedAt": 20,
            "fileUrl": "/uploads/a.png", "fileName": "a.png", "fileType": "image/png", "threadCount": 3,
            "reactions": "{\"👍\":[\"u1\",\"u2\"],\"x\":[]}", "clientNonce": "n1"
        }))
        .unwrap();
        assert!(m.edited);
        assert_eq!(m.version(), 20.0);
        assert_eq!(m.thread_count, 3);
        assert_eq!(m.reactions.get("👍").map(Vec::len), Some(2));
        assert!(
            !m.reactions.contains_key("x"),
            "empty reaction lists are dropped"
        );
        let a = m.attachment.unwrap();
        assert!(a.is_image());
        assert_eq!(a.url, "/uploads/a.png");
        assert_eq!(m.client_nonce.as_deref(), Some("n1"));
        let dm: Message = serde_json::from_value(serde_json::json!({
            "_id": "d1", "dmId": "a:b", "userId": "a", "content": "hi", "createdAt": 1,
            "reactions": {"🎉": ["b"]}
        }))
        .unwrap();
        assert_eq!(dm.dm_id.as_deref(), Some("a:b"));
        assert!(dm.attachment.is_none());
        assert_eq!(dm.reactions["🎉"], vec!["b".to_string()]);
    }

    #[test]
    fn conversation_shapes() {
        let c: DmConversation = serde_json::from_value(serde_json::json!({
            "_id": "a:b", "participants": ["a", "b"], "lastMessageAt": 5, "unreadCount": 2,
            "other": {"_id": "b", "username": "bob", "displayName": "Bob"}
        }))
        .unwrap();
        assert_eq!(c.other.unwrap().display_name, "Bob");
        assert_eq!(c.unread_count, 2);
        let g: GroupDm = serde_json::from_value(serde_json::json!({
            "_id": "g1", "name": "Ekip", "members": [{"_id": "a"}, {"_id": "b"}], "memberCount": 2
        }))
        .unwrap();
        assert_eq!(g.members.len(), 2);
        let t: Thread = serde_json::from_value(serde_json::json!({
            "_id": "t1", "channelId": "c", "serverId": "s", "parentMessageId": "m", "name": "x", "locked": 0
        }))
        .unwrap();
        assert!(!t.locked);
    }

    #[test]
    fn page_shape() {
        let p: MessagePage = serde_json::from_value(serde_json::json!({
            "messages": [{"_id": "a", "channelId": "c", "content": "x", "createdAt": "5"}],
            "hasMore": true, "nextCursor": "newer", "prevCursor": "older", "limit": 50, "count": 1
        }))
        .unwrap();
        assert!(p.has_more);
        assert_eq!(p.older_cursor(), Some("older"));
        assert_eq!(p.messages[0].created_at, 5.0);
    }

    /// As `routes/moderation.ts` answers. The state of the message is a word and a handled
    /// report comes back as its stored row: read otherwise, one report closed the whole queue.
    #[test]
    fn reports_and_their_resolution_are_read_as_the_server_sends_them() {
        let list = r##"{"count":1,"reports":[{"id":"r1","messageId":"m1","channelId":"c1",
            "threadId":null,"reason":"hate","detail":"","createdAt":5,
            "channel":{"_id":"c1","name":"genel","available":true},
            "message":{"displayName":"Ada","preview":"changed"},
            "evidence":{"state":"captured","capturedAt":5,"text":"as it was","truncated":false,
                "authorId":"u1","authorName":"Ada","messageType":"normal","messageCreatedAt":1,
                "messageEditedAt":null,"fileName":null,"fileType":null},
            "currentState":"edited","reporter":{"_id":"u2","displayName":"Can"}}]}"##;
        let list: super::ModerationReports = serde_json::from_str(list).unwrap();
        let report = &list.reports[0];
        assert_eq!(report.current_state, "edited");
        assert_eq!(
            (report.channel.id.as_str(), report.reporter.id.as_str()),
            ("c1", "u2")
        );
        assert_eq!(report.evidence.text.as_deref(), Some("as it was"));
        let cleared = r#"{"state":"scrubbed","capturedAt":1,"scrubbedAt":2}"#;
        let cleared: super::ModerationReportEvidence = serde_json::from_str(cleared).unwrap();
        assert_eq!((cleared.text, cleared.truncated), (None, false));
        let done = r#"{"resolved":true,"resolution":"resolved",
            "report":{"_id":"r1","serverId":"s1","status":"resolved","evidenceText":"x"}}"#;
        let done: super::ModerationReportResolution = serde_json::from_str(done).unwrap();
        assert_eq!(done.report.id, "r1");
    }

    /// Its id is `_id`; read under another name it was silently missing.
    #[test]
    fn an_audit_entry_has_its_id() {
        let entry = r#"{"_id":"a1","action":"ban","createdAt":5}"#;
        let entry: super::ModerationAuditEntry = serde_json::from_str(entry).unwrap();
        assert_eq!(
            (entry.id.as_deref(), entry.created_at),
            (Some("a1"), Some(5.0))
        );
    }

    /// A ban is a membership row: `banReason`, and a name only when the server adds one.
    #[test]
    fn a_ban_list_row_is_read_with_or_without_a_name() {
        let read = |s: &str| serde_json::from_str::<super::BanEntry>(s).unwrap();
        let bare = read(r#"{"userId":"u1","serverId":"s","banned":true,"banReason":"spam"}"#);
        assert_eq!((bare.name(), bare.reason.as_deref()), ("u1", Some("spam")));
        let named = read(r#"{"userId":"u1","username":"ada","displayName":null}"#);
        assert_eq!((named.name(), named.reason.as_deref()), ("ada", None));
        let shown = read(r#"{"userId":"u1","username":"ada","displayName":"Ada"}"#);
        assert_eq!(shown.name(), "Ada");
    }

    /// The timeout route answers with a date, not a number: reading it as one reported a
    /// timeout that had worked as failed.
    #[test]
    fn a_timeout_answer_carries_a_date() {
        let read = |s: &str| serde_json::from_str::<super::ModerationActionResult>(s).unwrap();
        let r = read(r#"{"ok":true,"until":"2026-12-22T20:09:03.269Z"}"#);
        assert_eq!(r.until.as_deref(), Some("2026-12-22T20:09:03.269Z"));
        assert_eq!(read(r#"{"ok":true,"until":null}"#).until, None);
        assert!(read(r#"{"ok":true}"#).ok);
    }
}
