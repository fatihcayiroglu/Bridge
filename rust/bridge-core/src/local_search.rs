//! Read-only search over the account's encrypted confirmed-message cache.

use std::borrow::Cow;
use std::cmp::Ordering;

use serde::Serialize;
use serde_json::Value;

use crate::Result;
use crate::history::{EncryptedHistoryRepository, LocalHistorySnapshot};
use crate::jscompat::{
    finite_number, is_js_whitespace, js_string_or_empty, js_to_number, js_trim, locale_compare,
    truthy, utf16_len,
};
use crate::record::serialize_js_number;
use crate::store::EncryptedLocalStore;

pub const LOCAL_SEARCH_MAX_PAGE: usize = 100;
pub const LOCAL_SEARCH_DEFAULT_PAGE: usize = 40;
const LOCAL_CONTEXT_MAX_RADIUS: usize = 5;

/// The shell normalizes a date filter to an inclusive epoch millisecond bound.
/// A date filter that failed to parse matches no messages.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum DateBound {
    TimestampMs(f64),
    Invalid,
}

#[derive(Debug, Default, Clone, Copy)]
pub struct LocalSearchFilters<'a> {
    pub channel_id: Option<&'a str>,
    pub from: Option<&'a str>,
    pub in_channel: Option<&'a str>,
    pub has: Option<&'a str>,
    pub after: Option<DateBound>,
    pub before: Option<DateBound>,
}

#[derive(Debug, Default, Clone, Copy)]
pub struct LocalSearchOptions<'a> {
    pub filters: LocalSearchFilters<'a>,
    pub limit: Option<f64>,
    pub offset: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchSource {
    Channel,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSearchHit {
    pub id: String,
    pub source: SearchSource,
    pub content: String,
    #[serde(serialize_with = "serialize_js_number")]
    pub content_format: f64,
    pub highlight: &'static str,
    pub author_name: String,
    pub author_id: String,
    #[serde(serialize_with = "serialize_js_number")]
    pub created_at: f64,
    pub score: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSearchResponse {
    pub hits: Vec<LocalSearchHit>,
    pub has_more: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalContextMessage {
    #[serde(rename = "_id")]
    pub id: String,
    pub user_id: String,
    pub display_name: Option<String>,
    pub content: String,
    #[serde(serialize_with = "serialize_js_number")]
    pub content_format: f64,
    #[serde(serialize_with = "serialize_js_number")]
    pub created_at: f64,
    pub is_anchor: bool,
}

/// Search and context over a single account's history. Every request reads the
/// live cache through its authenticated repository. Holds no search state.
#[derive(Debug)]
pub struct EncryptedLocalSearch<'a> {
    history: EncryptedHistoryRepository<'a>,
}

impl<'a> EncryptedLocalSearch<'a> {
    pub fn new(store: &'a EncryptedLocalStore) -> Self {
        Self {
            history: EncryptedHistoryRepository::new(store),
        }
    }

    pub fn search(
        &self,
        query: &str,
        options: LocalSearchOptions<'_>,
        now: f64,
    ) -> Result<LocalSearchResponse> {
        let query = PreparedQuery::new(query);
        if !query.is_searchable() {
            return Ok(LocalSearchResponse::default());
        }
        Ok(query.search(&self.history.list_all(now)?, options))
    }

    /// A bounded neighborhood of the specified anchor from the exact channel.
    pub fn context(
        &self,
        channel_id: &str,
        message_id: &str,
        radius: f64,
        now: f64,
    ) -> Result<Vec<LocalContextMessage>> {
        if channel_id.is_empty() || channel_id != js_trim(channel_id) || message_id.is_empty() {
            return Ok(Vec::new());
        }
        let snapshot = self.history.read(channel_id, now)?;
        Ok(snapshot.as_ref().map_or_else(Vec::new, |row| {
            context_for_snapshot(row, message_id, radius)
        }))
    }
}

/// Search an already-authorized set of history snapshots, for shells that
/// obtain snapshots from their own cache adapter.
pub fn search_history_snapshots(
    snapshots: &[LocalHistorySnapshot],
    query: &str,
    options: LocalSearchOptions<'_>,
) -> LocalSearchResponse {
    let query = PreparedQuery::new(query);
    if !query.is_searchable() {
        return LocalSearchResponse::default();
    }
    query.search(snapshots, options)
}

fn finite_or_zero(value: f64) -> f64 {
    if value.is_finite() { value } else { 0.0 }
}

fn message_number(message: &Value, field: &str) -> f64 {
    finite_or_zero(js_to_number(message.get(field)))
}

fn author_name(message: &Value) -> String {
    let display_name = message.get("displayName");
    js_string_or_empty(if truthy(display_name) {
        display_name
    } else {
        message.get("username")
    })
}

fn nonempty(value: String) -> Option<String> {
    (!value.is_empty()).then_some(value)
}

fn output_metadata(message: &Value, field: &str) -> Option<String> {
    nonempty(js_string_or_empty(message.get(field)))
}

fn normalized(value: &str) -> String {
    js_trim(value).to_lowercase()
}

fn decode_entity(entity: &str) -> Option<char> {
    if let Some(number) = entity.strip_prefix('#') {
        let code = if let Some(hex) = number.strip_prefix(['x', 'X']) {
            if !(1..=6).contains(&hex.len()) || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return None;
            }
            u32::from_str_radix(hex, 16).ok()?
        } else {
            if !(1..=7).contains(&number.len()) || !number.bytes().all(|byte| byte.is_ascii_digit())
            {
                return None;
            }
            number.parse().ok()?
        };
        return (code != 0).then(|| char::from_u32(code)).flatten();
    }
    [
        ("amp", '&'),
        ("lt", '<'),
        ("gt", '>'),
        ("quot", '"'),
        ("apos", '\''),
        ("nbsp", '\u{a0}'),
    ]
    .into_iter()
    .find_map(|(name, decoded)| entity.eq_ignore_ascii_case(name).then_some(decoded))
}

fn decode_stored_text(text: &str) -> Cow<'_, str> {
    let mut output = String::new();
    let mut copied = 0;
    for (start, _) in text.match_indices('&') {
        let tail = &text[start + 1..];
        let Some(length) = tail.bytes().take(9).position(|byte| byte == b';') else {
            continue;
        };
        if let Some(decoded) = decode_entity(&tail[..length]) {
            output.push_str(&text[copied..start]);
            output.push(decoded);
            copied = start + length + 2;
        }
    }
    if copied == 0 {
        return Cow::Borrowed(text);
    }
    output.push_str(&text[copied..]);
    Cow::Owned(output)
}

fn message_text(message: &Value) -> Cow<'_, str> {
    let content = message
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if finite_number(message.get("contentFormat")) == Some(1.0) {
        Cow::Borrowed(content)
    } else {
        decode_stored_text(content)
    }
}

#[derive(Clone, Copy)]
enum AttachmentFilter {
    File,
    Image,
    Link,
    Unknown,
}

impl AttachmentFilter {
    fn parse(value: &str) -> Self {
        match normalized(value).as_str() {
            "file" => Self::File,
            "image" => Self::Image,
            "link" => Self::Link,
            _ => Self::Unknown,
        }
    }

    fn matches(self, message: &Value, content: &str) -> bool {
        match self {
            Self::File => !js_string_or_empty(message.get("fileUrl")).is_empty(),
            Self::Image => {
                let file_url = js_string_or_empty(message.get("fileUrl"));
                !file_url.is_empty()
                    && (js_string_or_empty(message.get("fileType"))
                        .to_lowercase()
                        .starts_with("image/")
                        || has_image_extension(&file_url))
            }
            Self::Link => has_link(content),
            Self::Unknown => false,
        }
    }
}

fn has_image_extension(value: &str) -> bool {
    value.split(['?', '#']).any(|part| {
        part.rsplit_once('.').is_some_and(|(_, extension)| {
            ["png", "jpg", "jpeg", "gif", "webp", "avif", "svg"]
                .iter()
                .any(|candidate| extension.eq_ignore_ascii_case(candidate))
        })
    })
}

fn has_link(content: &str) -> bool {
    content.match_indices("://").any(|(index, _)| {
        let scheme_end = &content.as_bytes()[..index];
        let scheme_matches = [b"https".as_slice(), b"http"].iter().any(|scheme| {
            scheme_end
                .len()
                .checked_sub(scheme.len())
                .is_some_and(|start| scheme_end[start..].eq_ignore_ascii_case(scheme))
        });
        scheme_matches
            && content[index + 3..].starts_with(|ch: char| {
                !is_js_whitespace(ch) && !matches!(ch, '<' | '>' | '"' | '\'')
            })
    })
}

struct PreparedFilters<'a> {
    channel_id: Option<&'a str>,
    author: Option<String>,
    channel_name: Option<String>,
    attachment: Option<AttachmentFilter>,
    after: Option<DateBound>,
    before: Option<DateBound>,
}

fn strip_channel_prefix(value: &str) -> &str {
    value.strip_prefix('#').unwrap_or(value)
}

fn after_matches(bound: DateBound, time: f64) -> bool {
    matches!(bound, DateBound::TimestampMs(min) if min.is_finite() && time >= min)
}

fn before_matches(bound: DateBound, time: f64) -> bool {
    matches!(bound, DateBound::TimestampMs(max) if max.is_finite() && time <= max)
}

impl<'a> PreparedFilters<'a> {
    fn new(source: LocalSearchFilters<'a>) -> Self {
        let present = |value: &&str| !value.is_empty();
        Self {
            channel_id: source.channel_id.filter(present),
            author: source.from.filter(present).map(normalized),
            channel_name: source
                .in_channel
                .filter(present)
                .map(|value| strip_channel_prefix(&normalized(value)).to_string()),
            attachment: source.has.filter(present).map(AttachmentFilter::parse),
            after: source.after,
            before: source.before,
        }
    }

    fn matches(&self, message: &Value, time: f64) -> bool {
        self.channel_id
            .is_none_or(|id| js_string_or_empty(message.get("channelId")) == id)
            && self.author.as_ref().is_none_or(|author| {
                !author.is_empty()
                    && ["userId", "username", "displayName"].iter().any(|key| {
                        normalized(&js_string_or_empty(message.get(key))).contains(author.as_str())
                    })
            })
            && self.channel_name.as_ref().is_none_or(|name| {
                !name.is_empty()
                    && strip_channel_prefix(&normalized(&js_string_or_empty(
                        message.get("channelName"),
                    )))
                    .contains(name.as_str())
            })
            && self.after.is_none_or(|bound| after_matches(bound, time))
            && self.before.is_none_or(|bound| before_matches(bound, time))
    }
}

struct PreparedQuery(String);

impl PreparedQuery {
    fn new(query: &str) -> Self {
        Self(normalized(query))
    }

    fn is_searchable(&self) -> bool {
        utf16_len(&self.0) >= 2
    }

    fn search(
        &self,
        snapshots: &[LocalHistorySnapshot],
        options: LocalSearchOptions<'_>,
    ) -> LocalSearchResponse {
        let filters = PreparedFilters::new(options.filters);
        let terms: Vec<_> = self
            .0
            .split(is_js_whitespace)
            .filter(|term| !term.is_empty())
            .collect();
        let mut candidates = Vec::new();
        for message in snapshots.iter().flat_map(|snapshot| &snapshot.messages) {
            let Some(id) = message.get("_id").and_then(Value::as_str) else {
                continue;
            };
            let created_at = message_number(message, "createdAt");
            if !filters.matches(message, created_at) {
                continue;
            }
            let content = message_text(message);
            if content.is_empty()
                || filters
                    .attachment
                    .is_some_and(|filter| !filter.matches(message, &content))
            {
                continue;
            }
            let lower = content.to_lowercase();
            if !terms.iter().all(|&term| lower.contains(term)) {
                continue;
            }
            let score = usize::from(lower.contains(&self.0)) * 100
                + terms
                    .iter()
                    .map(|&term| lower.match_indices(term).count() * 10)
                    .sum::<usize>();
            candidates.push(Candidate {
                id,
                message,
                score,
                created_at,
            });
        }
        candidates.sort_by(|a, b| {
            b.score
                .cmp(&a.score)
                .then_with(|| {
                    b.created_at
                        .partial_cmp(&a.created_at)
                        .unwrap_or(Ordering::Equal)
                })
                .then_with(|| locale_compare(a.id, b.id))
        });

        let offset = finite_or_zero(options.offset.unwrap_or_default()) as usize;
        let limit = match finite_or_zero(options.limit.unwrap_or_default()) {
            0.0 => LOCAL_SEARCH_DEFAULT_PAGE,
            requested => (requested as usize).clamp(1, LOCAL_SEARCH_MAX_PAGE),
        };
        LocalSearchResponse {
            has_more: offset.saturating_add(limit) < candidates.len(),
            hits: candidates
                .into_iter()
                .skip(offset)
                .take(limit)
                .map(Candidate::into_hit)
                .collect(),
        }
    }
}

struct Candidate<'a> {
    id: &'a str,
    message: &'a Value,
    score: usize,
    created_at: f64,
}

impl Candidate<'_> {
    fn into_hit(self) -> LocalSearchHit {
        LocalSearchHit {
            id: self.id.to_string(),
            source: SearchSource::Channel,
            content: message_text(self.message).into_owned(),
            content_format: message_number(self.message, "contentFormat"),
            highlight: "",
            author_name: author_name(self.message),
            author_id: js_string_or_empty(self.message.get("userId")),
            created_at: self.created_at,
            score: self.score,
            channel_id: output_metadata(self.message, "channelId"),
            channel_name: output_metadata(self.message, "channelName"),
            server_id: output_metadata(self.message, "serverId"),
            thread_id: output_metadata(self.message, "threadId"),
        }
    }
}

pub fn local_context_from_snapshots(
    snapshots: &[LocalHistorySnapshot],
    channel_id: &str,
    message_id: &str,
    radius: f64,
) -> Vec<LocalContextMessage> {
    snapshots
        .iter()
        .find(|snapshot| snapshot.channel_id == channel_id)
        .map_or_else(Vec::new, |snapshot| {
            context_for_snapshot(snapshot, message_id, radius)
        })
}

fn context_for_snapshot(
    snapshot: &LocalHistorySnapshot,
    message_id: &str,
    radius: f64,
) -> Vec<LocalContextMessage> {
    let Some(anchor) = snapshot
        .messages
        .iter()
        .position(|message| message.get("_id").and_then(Value::as_str) == Some(message_id))
    else {
        return Vec::new();
    };
    let radius = (finite_or_zero(radius) as usize).min(LOCAL_CONTEXT_MAX_RADIUS);
    let end = snapshot.messages.len().min(anchor + radius + 1);
    snapshot.messages[anchor.saturating_sub(radius)..end]
        .iter()
        .filter_map(|message| {
            let id = message.get("_id")?.as_str()?;
            Some(LocalContextMessage {
                id: id.to_string(),
                user_id: js_string_or_empty(message.get("userId")),
                display_name: nonempty(author_name(message)),
                content: message_text(message).into_owned(),
                content_format: message_number(message, "contentFormat"),
                created_at: message_number(message, "createdAt"),
                is_anchor: id == message_id,
            })
        })
        .collect()
}
