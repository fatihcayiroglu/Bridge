//! Messaging contracts beyond channel send (workstream G2, 10 December 2026): direct and group
//! conversations, threads, attachments, read cursors, and the typed view of the server's messaging
//! broadcasts. Every route and event name is the server's own; see the contract table in
//! `.evren-handoff/codex-20261122/continuation/WORKSTREAM-G2.md`.
//!
//! * DMs: `GET /dm`, `POST /dm/:userId`, `GET /dm/:dmId/messages?limit&before&beforeId`
//!   (`server/routes/dm.ts`); send with `dm:send` (`socket/handlers/dm.ts`).
//! * Group DMs: `GET|POST /gdm`, `GET /gdm/:gid/messages` (`routes/groupDm.ts`); send `gdm:send`.
//! * Threads: `POST /threads {parentMessageId}` (200 new, 409 `{thread}` existing),
//!   `GET /threads/:id/messages`, `POST /threads/:id/messages {content, clientNonce}`.
//! * Attachments: multipart `POST /upload` field `file` → `{url, fileName, fileType, size}`;
//!   `GET <url>` with the bearer token (`middleware/uploadAuthz.ts`).

use std::time::Duration;

use reqwest::{Method, StatusCode};
use serde_json::{Value, json};

use crate::{
    Api, ApiError, DmConversation, GroupDm, Message, Reactions, Result, Thread, UploadedFile,
    reactions_from,
};

/// Files at or below this size go through the single `POST /upload` (the web client's
/// `CHUNK_THRESHOLD_BYTES`, `client/js/core/uploads/attachment-upload.ts`). Larger files go
/// through the server's resumable chunk protocol (`POST /upload/chunk`, see
/// [`Api::upload_chunked`]) with the same threshold and chunk size the web client uses.
pub const SINGLE_UPLOAD_MAX_BYTES: u64 = 8 * 1024 * 1024;

/// Bytes per chunk (the web client's `DEFAULT_CHUNK_BYTES`); the server cap is 10 MiB.
pub const CHUNK_BYTES: u64 = 8 * 1024 * 1024;
/// The web client's total-chunk cap (`MAX_TOTAL_CHUNKS`); the server stays authoritative on size.
pub const MAX_TOTAL_CHUNKS: u64 = 2048;
// Whole-file SHA-256 binding: the web client only binds at or below 25 MiB
// (`MAX_FILE_HASH_BYTES`) because Web Crypto reads the whole input at once. Native computes
// it streamed (path) or from the in-memory source (bytes) at ANY size, so resume identity
// holds above 25 MiB too; the server verifies the assembled file against it regardless.

/// Number of chunks `size` bytes needs at `chunk_bytes` per chunk (0 for an empty file).
pub fn plan_chunks(size: u64, chunk_bytes: u64) -> u64 {
    if size == 0 || chunk_bytes == 0 {
        return 0;
    }
    size.div_ceil(chunk_bytes)
}

/// Lowercase hex SHA-256 of `bytes` (the `x-chunk-sha256` / `x-file-sha256` header values).
pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// Streaming SHA-256 of the file at `path` (64 KiB buffer, never whole-file in RAM):
/// the immutable identity persisted in durable upload-session records at dispatch time.
pub fn stream_file_sha256_hex(path: &std::path::Path) -> std::io::Result<String> {
    stream_sha256_hex(&mut std::fs::File::open(path)?)
}

/// Streaming SHA-256 of a whole file (64 KiB buffer): the `x-file-sha256` binding for path
/// uploads without ever holding the file in memory.
fn stream_sha256_hex(file: &mut std::fs::File) -> std::io::Result<String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let mut out = String::with_capacity(64);
    for b in hasher.finalize() {
        out.push_str(&format!("{b:02x}"));
    }
    Ok(out)
}

/// Header-safe file name (web `headerSafeName`): headers must be Latin-1 printable; anything
/// else, path separators included, becomes `_`. The server shows the real name from its metadata.
pub fn header_safe_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if (c.is_ascii_graphic() && c != '/' && c != '\\') || c == ' ' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim();
    let base = if trimmed.is_empty() { "file" } else { trimmed };
    base.chars().take(200).collect()
}

/// The server's allow-list (`routes/upload.ts` `ALLOWED_TYPES`). The server stays the authority
/// (magic bytes, scan, boost-tier size); this only avoids uploading what it will certainly refuse.
pub const ALLOWED_UPLOAD_TYPES: &[&str] = &[
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
    "image/svg+xml",
    "image/tiff",
    "image/bmp",
    "application/pdf",
    "text/plain",
    "text/markdown",
    "text/csv",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/zip",
    "application/x-rar-compressed",
    "application/x-7z-compressed",
    "application/x-tar",
    "application/gzip",
    "application/json",
    "text/xml",
    "application/xml",
    "audio/mpeg",
    "audio/ogg",
    "audio/wav",
    "audio/flac",
    "audio/aac",
    "audio/webm",
    "audio/mp4",
    "video/mp4",
    "video/webm",
    "video/ogg",
    "video/quicktime",
    "video/x-msvideo",
];

/// MIME type from a file name's extension, restricted to [`ALLOWED_UPLOAD_TYPES`].
pub fn mime_for_file_name(name: &str) -> Option<&'static str> {
    let ext = name.rsplit_once('.')?.1.to_ascii_lowercase();
    Some(match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "tif" | "tiff" => "image/tiff",
        "bmp" => "image/bmp",
        "pdf" => "application/pdf",
        "txt" | "log" => "text/plain",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "zip" => "application/zip",
        "rar" => "application/x-rar-compressed",
        "7z" => "application/x-7z-compressed",
        "tar" => "application/x-tar",
        "gz" | "tgz" => "application/gzip",
        "json" => "application/json",
        "xml" => "application/xml",
        "mp3" => "audio/mpeg",
        "ogg" | "oga" => "audio/ogg",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        "aac" => "audio/aac",
        "weba" => "audio/webm",
        "m4a" => "audio/mp4",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "ogv" => "video/ogg",
        "mov" => "video/quicktime",
        "avi" => "video/x-msvideo",
        _ => return None,
    })
}

/// Why a file was refused before any byte was sent.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum UploadRefusal {
    #[error("dosya boş")]
    Empty,
    #[error("dosya {size} bayt; parçalı yükleme sınırı {max} bayt")]
    TooLarge { size: u64, max: u64 },
    #[error("dosya türü sunucunun izin listesinde değil: {0}")]
    TypeNotAllowed(String),
    #[error("dosya adı geçersiz")]
    BadName,
}

/// Local pre-flight for [`Api::upload`] (single-request and chunked alike): the same checks the
/// server makes first, in its order. Size is bounded by the chunk plan the web client uses
/// (`MAX_TOTAL_CHUNKS` at `CHUNK_BYTES`); the server's boost-tier limit stays authoritative.
pub fn check_upload(
    file_name: &str,
    mime: &str,
    size: u64,
) -> std::result::Result<(), UploadRefusal> {
    if file_name.trim().is_empty() || file_name.contains(['/', '\\', '"', '\r', '\n']) {
        return Err(UploadRefusal::BadName);
    }
    if size == 0 {
        return Err(UploadRefusal::Empty);
    }
    if plan_chunks(size, CHUNK_BYTES) > MAX_TOTAL_CHUNKS {
        return Err(UploadRefusal::TooLarge {
            size,
            max: MAX_TOTAL_CHUNKS * CHUNK_BYTES,
        });
    }
    if !ALLOWED_UPLOAD_TYPES.contains(&mime) {
        return Err(UploadRefusal::TypeNotAllowed(mime.to_string()));
    }
    Ok(())
}

/// One multipart/form-data body with a single `file` part (what `FormData.append('file', f)`
/// produces). Built by hand so the crate needs no new reqwest feature.
pub fn multipart_body(boundary: &str, file_name: &str, mime: &str, bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len() + 256);
    out.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{file_name}\"\r\nContent-Type: {mime}\r\n\r\n"
        )
        .as_bytes(),
    );
    out.extend_from_slice(bytes);
    out.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    out
}

/// History cursor for DM, group and thread pages: the oldest row's `(createdAt, _id)` (the
/// server's composite cursor, `before` + `beforeId`).
#[derive(Debug, Clone, PartialEq)]
pub struct BeforeCursor {
    pub created_at: f64,
    pub id: String,
}

impl BeforeCursor {
    pub fn of(oldest: &Message) -> Self {
        Self {
            created_at: oldest.created_at,
            id: oldest.id.clone(),
        }
    }

    fn query(cursor: Option<&BeforeCursor>, with_id: bool) -> String {
        match cursor {
            None => String::new(),
            Some(c) if with_id => format!(
                "&before={}&beforeId={}",
                c.created_at.max(0.0) as u64,
                crate::rest::url_encode(&c.id)
            ),
            Some(c) => format!("&before={}", c.created_at.max(0.0) as u64),
        }
    }
}

#[derive(Clone)]
pub(crate) enum RawBody {
    None,
    Json(Value),
    Bytes {
        content_type: String,
        bytes: Vec<u8>,
    },
    /// Raw bytes plus explicit headers (chunked upload's `x-chunk-*` metadata).
    BytesWithHeaders {
        content_type: String,
        bytes: Vec<u8>,
        headers: Vec<(String, String)>,
    },
}

pub(crate) type RawResponse = (StatusCode, reqwest::header::HeaderMap, Vec<u8>);

/// Server-held state of one chunked-upload session (see [`Api::chunk_resume_state`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChunkResumeState {
    /// The finished upload, when the session completed server-side.
    pub done: Option<UploadedFile>,
    /// Declared chunk count (0 when `done`).
    pub total_chunks: u64,
    /// Chunk indexes the server holds.
    pub received: Vec<u64>,
    /// Recorded per-chunk SHA-256 digests by index (chunks sent without one are absent).
    pub digests: std::collections::HashMap<u64, String>,
    /// The whole-file SHA-256 the session was bound to, when the uploader sent one.
    pub file_sha256: Option<String>,
}

/// Server upload-id shape (`CHUNK_UPLOAD_ID` in `server/lib/chunkUploadSafety.ts`):
/// 1–64 chars, first alphanumeric, rest `[A-Za-z0-9_-]`. Invalid ids never reach the wire.
pub fn valid_upload_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .as_bytes()
            .first()
            .is_some_and(|b| b.is_ascii_alphanumeric())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// Strictly decode one resume-state body. Unsafe metadata is a hard `Decode` error (the
/// caller refuses the resume) — never silently sanitised: chunk indexes must be unique and
/// below `totalChunks`, digests must be lowercase SHA-256 hex, `fileSha256` well-formed.
pub fn parse_chunk_resume_state(v: &Value) -> Result<ChunkResumeState> {
    let decode_err = || ApiError::Decode("chunk state: unexpected shape".into());
    let sha_of = |obj: &Value| -> Result<Option<String>> {
        match obj.get("fileSha256") {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) if is_sha256_hex(s) => Ok(Some(s.clone())),
            _ => Err(decode_err()),
        }
    };
    match v.get("state").and_then(Value::as_str) {
        Some("done") => {
            let result = v.get("result").ok_or_else(decode_err)?;
            let file: UploadedFile =
                serde_json::from_value(result.clone()).map_err(|_| decode_err())?;
            if file.url.is_empty() {
                return Err(decode_err());
            }
            Ok(ChunkResumeState {
                file_sha256: sha_of(result)?,
                done: Some(file),
                total_chunks: 0,
                received: Vec::new(),
                digests: std::collections::HashMap::new(),
            })
        }
        Some("partial") => {
            let total_chunks = v
                .get("totalChunks")
                .and_then(Value::as_u64)
                .ok_or_else(decode_err)?;
            if total_chunks == 0 || total_chunks > MAX_TOTAL_CHUNKS {
                return Err(decode_err());
            }
            let raw_received = v
                .get("received")
                .and_then(Value::as_array)
                .ok_or_else(decode_err)?;
            let mut received: Vec<u64> = Vec::with_capacity(raw_received.len());
            for item in raw_received {
                let i = item.as_u64().ok_or_else(decode_err)?;
                if i >= total_chunks || received.contains(&i) {
                    return Err(decode_err());
                }
                received.push(i);
            }
            let mut digests = std::collections::HashMap::new();
            if let Some(obj) = v.get("digests") {
                let obj = obj.as_object().ok_or_else(decode_err)?;
                for (k, val) in obj {
                    let i: u64 = k.parse().map_err(|_| decode_err())?;
                    let d = val
                        .as_str()
                        .filter(|s| is_sha256_hex(s))
                        .ok_or_else(decode_err)?;
                    if i >= total_chunks {
                        return Err(decode_err());
                    }
                    digests.insert(i, d.to_string());
                }
            }
            Ok(ChunkResumeState {
                file_sha256: sha_of(v)?,
                done: None,
                total_chunks,
                received,
                digests,
            })
        }
        _ => Err(decode_err()),
    }
}

/// Outcome of one chunk request, classified exactly as the web client's `classify`
/// (`client/js/core/uploads/chunk-uploader.ts`): digest mismatch and transient failures retry,
/// everything else fails with the server's own status/body.
#[derive(Debug, Clone, PartialEq, Eq)]
enum ChunkOutcome {
    /// The server finished the upload and returned the registered file.
    Done(UploadedFile),
    /// Chunk committed; more chunks (or finalisation) remain.
    Partial,
    /// Retry the same chunk after the hinted/backoff delay. The failing response is kept so
    /// exhausting the retry budget surfaces the server's own last answer, not a paraphrase.
    Retry {
        delay_ms: Option<u64>,
        status: u16,
        body: Vec<u8>,
    },
    /// Terminal refusal; `status` 0 means the request never reached the server (transport).
    Fail { status: u16, body: Vec<u8> },
}

fn classify_chunk(status: u16, body: &[u8], retry_after_secs: Option<u64>) -> ChunkOutcome {
    let fail = || ChunkOutcome::Fail {
        status,
        body: body.to_vec(),
    };
    if (200..300).contains(&status) {
        let v: std::result::Result<Value, _> = serde_json::from_slice(body);
        let Ok(v) = v else {
            return fail();
        };
        if v.get("done").and_then(Value::as_bool) == Some(true) {
            return match serde_json::from_value::<UploadedFile>(v) {
                Ok(file) if !file.url.is_empty() => ChunkOutcome::Done(file),
                _ => fail(),
            };
        }
        return ChunkOutcome::Partial;
    }
    let code = serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|v| v.get("code").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_default();
    let retry_after_ms = retry_after_secs
        .filter(|s| *s > 0)
        .map(|s| s.min(60) * 1000);
    let retry = |delay_ms| ChunkOutcome::Retry {
        delay_ms,
        status,
        body: body.to_vec(),
    };
    match status {
        // The server received different bytes than were hashed: re-send the chunk.
        422 if code == "CHUNK_DIGEST_MISMATCH" => retry(None),
        408 | 425 | 429 => retry(retry_after_ms),
        500..=599 => retry(retry_after_ms),
        _ => fail(),
    }
}

/// Backoff for retry `attempt` (1-based): the server's Retry-After hint wins, else exponential
/// from 1 s capped at 30 s (web parity).
fn retry_delay_ms(attempt: u32, hint: Option<u64>) -> u64 {
    hint.unwrap_or_else(|| {
        1_000u64
            .saturating_mul(1 << (attempt - 1).min(5))
            .min(30_000)
    })
}

/// A connection that says nothing for this long is taken for broken.
const QUIET: Duration = if cfg!(test) {
    Duration::from_millis(500)
} else {
    Duration::from_secs(30)
};
/// The slowest connection a file still goes through on, in bytes per second. The time limit of a
/// request follows the size of what it carries: with one limit of 30 s for everything, nobody below
/// about 2 Mbit/s could send or fetch a large file, however often it was tried again.
const SLOWEST: u64 = 16 * 1024;

fn time_for(bytes: u64) -> Duration {
    QUIET + Duration::from_secs(bytes / SLOWEST)
}

impl Api {
    /// A request whose status and full body the caller interprets itself.
    pub(crate) async fn raw(
        &self,
        method: Method,
        path: &str,
        token: &str,
        body: RawBody,
    ) -> Result<RawResponse> {
        // Web parity: cached CSRF token; a CSRF 403 refreshes it and retries once (the body is
        // cloned for the retry — chunk bodies are ≤8 MiB, the clone is the request itself).
        let mut bearer = self.in_use(token);
        let (mut new_token, mut new_csrf) = (false, false);
        loop {
            let csrf = if method == Method::GET {
                None
            } else {
                Some(self.csrf_token(token).await?)
            };
            let mut req = self
                .http()
                .request(method.clone(), format!("{}{path}", self.base()))
                .bearer_auth(&bearer);
            if let Some(c) = csrf {
                req = req.header("X-CSRF-Token", c);
            }
            req = match body.clone() {
                RawBody::None => req,
                RawBody::Json(v) => req.json(&v),
                RawBody::Bytes {
                    content_type,
                    bytes,
                } => req
                    .header(reqwest::header::CONTENT_TYPE, content_type)
                    .body(bytes),
                RawBody::BytesWithHeaders {
                    content_type,
                    bytes,
                    headers,
                } => {
                    let mut req = req.header(reqwest::header::CONTENT_TYPE, content_type);
                    for (name, value) in headers {
                        req = req.header(name, value);
                    }
                    req.body(bytes)
                }
            };
            let carried = match &body {
                RawBody::Bytes { bytes, .. } | RawBody::BytesWithHeaders { bytes, .. } => {
                    bytes.len() as u64
                }
                RawBody::None | RawBody::Json(_) => 0,
            };
            // How large a download is, is not known before it answers.
            let answered = if path.starts_with("/uploads/") {
                CHUNK_BYTES * MAX_TOTAL_CHUNKS
            } else {
                0
            };
            let transport = |e: reqwest::Error| ApiError::Transport(e.to_string());
            let quiet = |_| ApiError::Transport("the server stopped answering".into());
            let sending = Self::deliver(req.timeout(time_for(carried + answered)));
            let mut res = tokio::time::timeout(time_for(carried), sending)
                .await
                .map_err(quiet)?
                .map_err(transport)?;
            let status = res.status();
            let headers = res.headers().clone();
            let mut bytes = Vec::new();
            while let Some(piece) = tokio::time::timeout(QUIET, res.chunk())
                .await
                .map_err(quiet)?
                .map_err(transport)?
            {
                bytes.extend_from_slice(&piece);
            }
            if status == StatusCode::UNAUTHORIZED && !new_token {
                new_token = true;
                bearer = self.renew(token, &bearer).await?;
                continue;
            }
            if !new_csrf
                && method != Method::GET
                && status == StatusCode::FORBIDDEN
                && crate::rest::is_csrf_failure_body(&String::from_utf8_lossy(&bytes))
            {
                new_csrf = true;
                self.invalidate_csrf(token);
                continue;
            }
            return Ok((status, headers, bytes));
        }
    }

    pub(crate) fn http_error(status: StatusCode, body: &[u8]) -> ApiError {
        ApiError::Http {
            status: status.as_u16(),
            body: String::from_utf8_lossy(body).chars().take(500).collect(),
        }
    }

    // ── direct messages ────────────────────────────────────────────────────
    pub async fn dm_list(&self, token: &str) -> Result<Vec<DmConversation>> {
        self.get("/dm", token).await
    }

    /// Open (or create) the conversation with `user_id`. Refused with 403 by the recipient's DM
    /// privacy or a block, and with 429 when the new-conversation budget is spent.
    pub async fn dm_open(&self, token: &str, user_id: &str) -> Result<DmConversation> {
        self.mutate(
            Method::POST,
            &format!("/dm/{}", crate::rest::url_encode(user_id)),
            token,
            json!({}),
        )
        .await
    }

    /// Oldest → newest. Loading a page also advances the caller's read cursor (server side).
    pub async fn dm_messages(
        &self,
        token: &str,
        dm_id: &str,
        limit: u32,
        before: Option<&BeforeCursor>,
    ) -> Result<Vec<Message>> {
        let path = format!(
            "/dm/{}/messages?limit={}{}",
            crate::rest::url_encode(dm_id),
            limit.clamp(1, 100),
            BeforeCursor::query(before, true)
        );
        self.get(&path, token).await
    }

    // ── group conversations ────────────────────────────────────────────────
    pub async fn gdm_list(&self, token: &str) -> Result<Vec<GroupDm>> {
        self.get("/gdm", token).await
    }

    pub async fn gdm_create(
        &self,
        token: &str,
        name: &str,
        icon: &str,
        member_ids: &[String],
    ) -> Result<GroupDm> {
        self.mutate(
            Method::POST,
            "/gdm",
            token,
            json!({ "name": name, "icon": icon, "memberIds": member_ids }),
        )
        .await
    }

    pub async fn gdm_get(&self, token: &str, group_id: &str) -> Result<GroupDm> {
        let path = format!("/gdm/{}", crate::rest::url_encode(group_id));
        self.get(&path, token).await
    }

    /// No icon is written as an empty one.
    pub async fn gdm_rename(
        &self,
        token: &str,
        group_id: &str,
        name: &str,
        icon: &str,
    ) -> Result<()> {
        let path = format!("/gdm/{}", crate::rest::url_encode(group_id));
        let body = json!({ "name": name, "icon": icon });
        let done = self.mutate::<serde_json::Value>(Method::PATCH, &path, token, body);
        done.await.map(drop)
    }

    pub async fn gdm_add(&self, token: &str, group_id: &str, user_id: &str) -> Result<()> {
        let path = format!("/gdm/{}/members", crate::rest::url_encode(group_id));
        let body = json!({ "userId": user_id });
        let done = self.mutate::<serde_json::Value>(Method::POST, &path, token, body);
        done.await.map(drop)
    }

    /// Somebody else, or oneself: then it is leaving.
    pub async fn gdm_remove(&self, token: &str, group_id: &str, user_id: &str) -> Result<()> {
        let [group, user] = [group_id, user_id].map(crate::rest::url_encode);
        let path = format!("/gdm/{group}/members/{user}");
        let done = self.mutate::<serde_json::Value>(Method::DELETE, &path, token, json!({}));
        done.await.map(drop)
    }

    pub async fn gdm_delete(&self, token: &str, group_id: &str) -> Result<()> {
        let path = format!("/gdm/{}", crate::rest::url_encode(group_id));
        let done = self.mutate::<serde_json::Value>(Method::DELETE, &path, token, json!({}));
        done.await.map(drop)
    }

    pub async fn gdm_messages(
        &self,
        token: &str,
        group_id: &str,
        limit: u32,
        before: Option<&BeforeCursor>,
    ) -> Result<Vec<Message>> {
        let path = format!(
            "/gdm/{}/messages?limit={}{}",
            crate::rest::url_encode(group_id),
            limit.clamp(1, 100),
            BeforeCursor::query(before, true)
        );
        self.get(&path, token).await
    }

    // ── threads ────────────────────────────────────────────────────────────
    /// The thread of `parent_message_id`, created on first use. The server answers 409 with the
    /// existing thread when one is already there; both outcomes open it.
    pub async fn thread_open(&self, token: &str, parent_message_id: &str) -> Result<Thread> {
        let (status, _, body) = self
            .raw(
                Method::POST,
                "/api/v1/threads",
                token,
                RawBody::Json(json!({ "parentMessageId": parent_message_id })),
            )
            .await?;
        if !status.is_success() && status != StatusCode::CONFLICT {
            return Err(Self::http_error(status, &body));
        }
        let v: Value =
            serde_json::from_slice(&body).map_err(|e| ApiError::Decode(format!("threads: {e}")))?;
        let thread = if status == StatusCode::CONFLICT {
            v.get("thread")
                .cloned()
                .ok_or_else(|| Self::http_error(status, &body))?
        } else {
            v
        };
        serde_json::from_value(thread).map_err(|e| ApiError::Decode(format!("thread: {e}")))
    }

    pub async fn thread_messages(
        &self,
        token: &str,
        thread_id: &str,
        limit: u32,
        before: Option<&BeforeCursor>,
    ) -> Result<Vec<Message>> {
        // The thread route takes only `before` (no composite id), `routes/threads.ts`.
        let path = format!(
            "/threads/{}/messages?limit={}{}",
            crate::rest::url_encode(thread_id),
            limit.clamp(1, 100),
            BeforeCursor::query(before, false)
        );
        self.get(&path, token).await
    }

    /// Reply in a thread. `client_nonce` (8..=128 chars) makes a retry return the stored row.
    pub async fn thread_reply(
        &self,
        token: &str,
        thread_id: &str,
        content: &str,
        client_nonce: &str,
    ) -> Result<Message> {
        self.mutate(
            Method::POST,
            &format!("/threads/{}/messages", crate::rest::url_encode(thread_id)),
            token,
            json!({ "content": content, "clientNonce": client_nonce }),
        )
        .await
    }

    // ── read state ─────────────────────────────────────────────────────────
    /// `POST /channels/:cid/read {messageId}` → 204: the viewer saw `message_id` live.
    pub async fn mark_channel_read(
        &self,
        token: &str,
        channel_id: &str,
        message_id: &str,
    ) -> Result<()> {
        let (status, _, body) = self
            .raw(
                Method::POST,
                &format!(
                    "/api/v1/channels/{}/read",
                    crate::rest::url_encode(channel_id)
                ),
                token,
                RawBody::Json(json!({ "messageId": message_id })),
            )
            .await?;
        if status.is_success() {
            Ok(())
        } else {
            Err(Self::http_error(status, &body))
        }
    }

    // ── attachments ────────────────────────────────────────────────────────
    /// Upload one file: the single-request contract at or below
    /// [`SINGLE_UPLOAD_MAX_BYTES`], the resumable chunk protocol above it (the web client's
    /// split, `attachment-upload.ts`). [`check_upload`] runs first either way; the server's
    /// answer (413 boost limit, 415 type, 400 magic bytes, 422 scan) is returned as is.
    pub async fn upload(
        &self,
        token: &str,
        file_name: &str,
        mime: &str,
        bytes: Vec<u8>,
    ) -> Result<UploadedFile> {
        check_upload(file_name, mime, bytes.len() as u64).map_err(|r| ApiError::Refused {
            event: "upload:preflight".into(),
            payload: json!({ "reason": r.to_string() }),
        })?;
        if bytes.len() as u64 > SINGLE_UPLOAD_MAX_BYTES {
            return self.upload_chunked(token, file_name, mime, bytes).await;
        }
        let boundary = format!("----bridge-gpui-{}", &crate::random_id("b")[2..26]);
        let body = multipart_body(&boundary, file_name, mime, &bytes);
        let (status, _, body) = self
            .raw(
                Method::POST,
                "/api/v1/upload",
                token,
                RawBody::Bytes {
                    content_type: format!("multipart/form-data; boundary={boundary}"),
                    bytes: body,
                },
            )
            .await?;
        if !status.is_success() {
            return Err(Self::http_error(status, &body));
        }
        serde_json::from_slice(&body).map_err(|e| ApiError::Decode(format!("upload: {e}")))
    }

    /// Chunked upload from memory (`POST /api/v1/upload/chunk`): one chunk in flight at a time,
    /// each with its SHA-256 (`x-chunk-sha256`, verified by the server before commit — the web
    /// client's integrity model), bounded retries with backoff / Retry-After (digest mismatch,
    /// 429, 408/425, 5xx and transport errors), and idempotent re-send of the last chunk while
    /// the server finalises. The whole file is bound by `x-file-sha256` at every size (the web
    /// composer only binds ≤25 MiB; native has no such gate). A fresh session id is minted per call.
    async fn upload_chunked(
        &self,
        token: &str,
        file_name: &str,
        mime: &str,
        bytes: Vec<u8>,
    ) -> Result<UploadedFile> {
        let total_bytes = bytes.len() as u64;
        let total = plan_chunks(total_bytes, CHUNK_BYTES);
        let file_sha256 = Some(sha256_hex(&bytes));
        let mut read_chunk = |index: u64| -> std::result::Result<Vec<u8>, String> {
            let start = (index * CHUNK_BYTES) as usize;
            let end = ((index + 1) * CHUNK_BYTES).min(total_bytes) as usize;
            bytes
                .get(start..end)
                .map(<[u8]>::to_vec)
                .ok_or_else(|| "chunk index out of range".to_string())
        };
        self.upload_chunked_core(
            token,
            file_name,
            mime,
            total,
            file_sha256,
            &crate::random_id("u"),
            false,
            &mut read_chunk,
        )
        .await
    }

    /// Upload a file by path, reading one chunk at a time (bounded memory: a single chunk
    /// buffer plus one streaming hash pass at any size — the file is never held whole).
    /// At or below [`SINGLE_UPLOAD_MAX_BYTES`] this is the single
    /// request exactly like [`Api::upload`]; above it, the chunk protocol above.
    pub async fn upload_file(
        &self,
        token: &str,
        file_name: &str,
        mime: &str,
        path: &std::path::Path,
    ) -> Result<UploadedFile> {
        self.upload_file_with_id(
            token,
            file_name,
            mime,
            path,
            &crate::random_id("u"),
            false,
            None,
        )
        .await
    }

    /// [`Api::upload_file`] with a caller-chosen session id: with `resume`, the server's
    /// held state for `upload_id` is read first (`GET /upload/chunk/:id`) — chunks it already
    /// holds whose recorded SHA-256 matches this file's own chunk are skipped, a finished
    /// session returns its file, and any identity mismatch (different chunk count, different
    /// file digest, different held bytes) is a conflict refusal, never a mixed file (web
    /// `readResumeState` parity). Unavailable state (5xx/transport) falls back to sending all
    /// chunks; per-chunk server idempotency makes duplicates safe.
    ///
    /// `expected_sha256` is the immutable identity recorded when the upload session was
    /// created (durable session record): when present, the file's streamed whole-file
    /// SHA-256 must match it exactly — checked before any chunk is sent, at every size.
    #[allow(clippy::too_many_arguments)] // one parameter per wire/session concern; see docs
    pub async fn upload_file_with_id(
        &self,
        token: &str,
        file_name: &str,
        mime: &str,
        path: &std::path::Path,
        upload_id: &str,
        resume: bool,
        expected_sha256: Option<&str>,
    ) -> Result<UploadedFile> {
        use std::io::{Read, Seek, SeekFrom};
        if !valid_upload_id(upload_id) {
            return Err(Self::resume_conflict());
        }
        let size = std::fs::metadata(path)
            .map_err(|e| ApiError::Transport(e.to_string()))?
            .len();
        check_upload(file_name, mime, size).map_err(|r| ApiError::Refused {
            event: "upload:preflight".into(),
            payload: json!({ "reason": r.to_string() }),
        })?;
        if size <= SINGLE_UPLOAD_MAX_BYTES {
            let bytes = std::fs::read(path).map_err(|e| ApiError::Transport(e.to_string()))?;
            if let Some(expected) = expected_sha256
                && sha256_hex(&bytes) != expected
            {
                return Err(Self::resume_conflict());
            }
            return self.upload(token, file_name, mime, bytes).await;
        }
        let mut file = std::fs::File::open(path).map_err(|e| ApiError::Transport(e.to_string()))?;
        // Bound the upload to the whole-file digest (web `bindFile`) without holding the file:
        // one streaming pass, then seek back for the chunk pass. A file mutated between the
        // passes fails a per-chunk digest or the server's final whole-file check — it can
        // never silently become a different file.
        let file_sha256 = {
            let digest = stream_sha256_hex(&mut file)
                .map_err(|e| ApiError::Transport(format!("chunk upload read: {e}")))?;
            file.seek(SeekFrom::Start(0))
                .map_err(|e| ApiError::Transport(e.to_string()))?;
            Some(digest)
        };
        if let Some(expected) = expected_sha256
            && file_sha256.as_deref() != Some(expected)
        {
            return Err(Self::resume_conflict());
        }
        let total = plan_chunks(size, CHUNK_BYTES);
        let mut read_chunk = |index: u64| -> std::result::Result<Vec<u8>, String> {
            let start = index * CHUNK_BYTES;
            let len = CHUNK_BYTES.min(size - start) as usize;
            let mut buf = vec![0u8; len];
            file.seek(SeekFrom::Start(start))
                .map_err(|e| e.to_string())?;
            file.read_exact(&mut buf).map_err(|e| e.to_string())?;
            Ok(buf)
        };
        self.upload_chunked_core(
            token,
            file_name,
            mime,
            total,
            file_sha256,
            upload_id,
            resume,
            &mut read_chunk,
        )
        .await
    }

    /// (validates `upload_id` before any network use; see `valid_upload_id`.)
    /// What the server holds for a chunked-upload session: finished (`done`), partially
    /// received (`received` indexes with their recorded SHA-256 digests), or `None` when the
    /// session is unknown (404). Server errors surface as `Err`.
    pub async fn chunk_resume_state(
        &self,
        token: &str,
        upload_id: &str,
    ) -> Result<Option<ChunkResumeState>> {
        if !valid_upload_id(upload_id) {
            return Err(Self::resume_conflict());
        }
        let (status, _, body) = self
            .raw(
                Method::GET,
                &format!("/api/v1/upload/chunk/{upload_id}"),
                token,
                RawBody::None,
            )
            .await?;
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(Self::http_error(status, &body));
        }
        let v: Value = serde_json::from_slice(&body)
            .map_err(|e| ApiError::Decode(format!("chunk state: {e}")))?;
        parse_chunk_resume_state(&v).map(Some)
    }

    fn resume_conflict() -> ApiError {
        ApiError::Refused {
            event: "upload:resume".into(),
            payload: json!({ "reason": "upload session conflict" }),
        }
    }

    /// Shared chunk loop for the in-memory and path uploads. `read_chunk(index)` must return
    /// exactly that chunk's bytes (re-read on every call: digests always cover what is sent).
    #[allow(clippy::too_many_arguments)]
    async fn upload_chunked_core(
        &self,
        token: &str,
        file_name: &str,
        mime: &str,
        total: u64,
        file_sha256: Option<String>,
        upload_id: &str,
        resume: bool,
        read_chunk: &mut (dyn FnMut(u64) -> std::result::Result<Vec<u8>, String> + Send),
    ) -> Result<UploadedFile> {
        let safe_name = header_safe_name(file_name);
        // Resume: skip chunks the server already holds for THIS file (digest-verified).
        let mut have: std::collections::HashSet<u64> = std::collections::HashSet::new();
        // Unknown session (404) or unavailable state (5xx/transport): send every chunk —
        // per-chunk server idempotency makes duplicates safe (web parity). Malformed resume
        // metadata (Decode) is NOT unavailable: refuse rather than guess from unsafe state.
        if resume {
            match self.chunk_resume_state(token, upload_id).await {
                Ok(Some(state)) => {
                    if let (Some(bound), Some(held)) = (&file_sha256, &state.file_sha256)
                        && bound != held
                    {
                        return Err(Self::resume_conflict());
                    }
                    if let Some(file) = state.done {
                        return Ok(file);
                    }
                    if state.total_chunks != total {
                        return Err(Self::resume_conflict());
                    }
                    for index in &state.received {
                        let Some(recorded) = state.digests.get(index) else {
                            continue;
                        };
                        let slice = read_chunk(*index)
                            .map_err(|e| ApiError::Transport(format!("chunk upload read: {e}")))?;
                        if &sha256_hex(&slice) != recorded {
                            return Err(Self::resume_conflict());
                        }
                        have.insert(*index);
                    }
                }
                Err(e @ ApiError::Decode(_)) => return Err(e),
                Ok(None) | Err(_) => {}
            }
        }
        let chunk_parts = |index: u64, slice: Vec<u8>| -> (Vec<u8>, Vec<(String, String)>) {
            let mut headers = vec![
                ("x-upload-id".to_string(), upload_id.to_string()),
                ("x-chunk-index".to_string(), index.to_string()),
                ("x-total-chunks".to_string(), total.to_string()),
                ("x-file-name".to_string(), safe_name.clone()),
                ("x-file-type".to_string(), mime.to_string()),
                ("x-chunk-sha256".to_string(), sha256_hex(&slice)),
            ];
            if let Some(digest) = &file_sha256 {
                headers.push(("x-file-sha256".to_string(), digest.clone()));
            }
            (slice, headers)
        };

        let mut final_file: Option<UploadedFile> = None;
        for index in 0..total {
            if have.contains(&index) {
                continue;
            }
            let slice = read_chunk(index)
                .map_err(|e| ApiError::Transport(format!("chunk upload read: {e}")))?;
            let (slice, headers) = chunk_parts(index, slice);
            match self.send_chunk(token, slice, headers).await {
                ChunkOutcome::Done(file) => final_file = Some(file),
                ChunkOutcome::Partial | ChunkOutcome::Retry { .. } => {}
                ChunkOutcome::Fail { status, body } => {
                    return Err(Self::chunk_fail_error(status, &body));
                }
            }
        }
        // The last chunk committed but finalisation was still running elsewhere: re-sending it
        // replays the finished result idempotently (bounded, web parity).
        for extra in 0..3u32 {
            if final_file.is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(1_000 * (extra as u64 + 1))).await;
            let slice = read_chunk(total - 1)
                .map_err(|e| ApiError::Transport(format!("chunk upload read: {e}")))?;
            let (slice, headers) = chunk_parts(total - 1, slice);
            match self.send_chunk(token, slice, headers).await {
                ChunkOutcome::Done(file) => final_file = Some(file),
                ChunkOutcome::Partial | ChunkOutcome::Retry { .. } => {}
                ChunkOutcome::Fail { status, body } => {
                    return Err(Self::chunk_fail_error(status, &body));
                }
            }
        }
        final_file.ok_or_else(|| {
            ApiError::Decode("chunk upload: finalising chunk never completed".into())
        })
    }

    /// Send one chunk with bounded retries (5 retries after the first send, web parity).
    /// A `Retry` outcome only escapes as `Fail` once the budget is spent, so callers never see it.
    async fn send_chunk(
        &self,
        token: &str,
        bytes: Vec<u8>,
        headers: Vec<(String, String)>,
    ) -> ChunkOutcome {
        let mut attempt: u32 = 0;
        loop {
            let outcome = match self
                .raw(
                    Method::POST,
                    "/api/v1/upload/chunk",
                    token,
                    RawBody::BytesWithHeaders {
                        content_type: "application/octet-stream".to_string(),
                        bytes: bytes.clone(),
                        headers: headers.clone(),
                    },
                )
                .await
            {
                Ok((status, resp_headers, body)) => {
                    let retry_after = resp_headers
                        .get(reqwest::header::RETRY_AFTER)
                        .and_then(|v| v.to_str().ok())
                        .and_then(|v| v.trim().parse::<u64>().ok());
                    classify_chunk(status.as_u16(), &body, retry_after)
                }
                Err(e) => ChunkOutcome::Retry {
                    delay_ms: None,
                    status: 0,
                    body: e.to_string().into_bytes(),
                },
            };
            match outcome {
                ChunkOutcome::Retry {
                    delay_ms,
                    status,
                    body,
                } => {
                    attempt += 1;
                    if attempt > 5 {
                        return ChunkOutcome::Fail { status, body };
                    }
                    let wait = retry_delay_ms(attempt, delay_ms);
                    tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
                }
                other => return other,
            }
        }
    }

    fn chunk_fail_error(status: u16, body: &[u8]) -> ApiError {
        if status == 0 {
            return ApiError::Transport(String::from_utf8_lossy(body).to_string());
        }
        Self::http_error(
            reqwest::StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
            body,
        )
    }

    /// Fetch an attachment (`/uploads/<name>`) with the bearer token. Returns its content type
    /// and bytes. Only same-origin `/uploads/` paths are accepted.
    pub async fn download(&self, token: &str, url: &str) -> Result<(String, Vec<u8>)> {
        if !url.starts_with("/uploads/") || url.contains("..") {
            return Err(ApiError::Refused {
                event: "download".into(),
                payload: json!({ "url": url }),
            });
        }
        let (status, headers, body) = self.raw(Method::GET, url, token, RawBody::None).await?;
        if !status.is_success() {
            return Err(Self::http_error(status, &body));
        }
        let ct = headers
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_string();
        Ok((ct, body))
    }
}

/// Typed view of the server's messaging broadcasts (they reach [`crate::RealtimeEvent::Other`]).
#[derive(Debug, Clone, PartialEq)]
pub enum MessagingEvent {
    /// `dm:message` (own echo carries `client_nonce`).
    Dm(Message),
    /// `gdm:message`.
    Group(Message),
    /// `message:edited` (full message).
    Edited(Message),
    /// `message:deleted { id }`.
    Deleted { id: String },
    /// `message:reaction { messageId, reactions }`.
    Reaction {
        message_id: String,
        reactions: Reactions,
    },
    /// `message:pinned { messageId, pinned }`.
    Pinned { message_id: String, pinned: bool },
    /// `message:transcript { messageId, transcript }`: what is said in a voice message.
    Transcript { message_id: String, text: String },
    /// `dm:reaction { messageId, dmId, reactions }`.
    DmReaction {
        dm_id: String,
        message_id: String,
        reactions: Reactions,
    },
    /// `thread:message:new { threadId, msg }`.
    ThreadMessage { thread_id: String, message: Message },
    /// `forum:thread:{created,updated,deleted}`: the posts of the joined channel changed.
    ForumChanged { deleted: Option<String> },
    /// `poll:{created,updated,deleted}`: the polls of a channel changed.
    PollsChanged { channel_id: String },
    /// `channel:pages`: a page or a task of a channel, `id`, changed or is gone.
    PagesChanged { channel_id: String, id: String },
    /// `soundboard:{created,updated,deleted}`: the sounds of a server changed.
    SoundsChanged { server_id: String },
    /// Somebody else in the voice channel played a sound.
    SoundPlayed {
        channel_id: String,
        url: String,
        name: String,
        by: Option<(String, String)>,
    },
    /// Something about the events of a server or channel this person sees.
    EventsChanged,
    /// This person was invited to an event.
    EventInvited,
    /// `gdm:created` (full group).
    GroupCreated(GroupDm),
    /// Its name, its owner, or who is in it.
    GroupUpdated(GroupDm),
    /// `gdm:deleted { groupId }`: the group is gone or the user was removed.
    GroupRemoved { group_id: String },
    /// `inbox:changed { reason }`: unread counters should be refreshed.
    InboxChanged { reason: String },
    /// `mention:received` (payload kept as sent).
    Mention(Value),
}

pub fn classify(event: &str, v: &Value) -> Option<MessagingEvent> {
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    let msg = |v: &Value| serde_json::from_value::<Message>(v.clone()).ok();
    Some(match event {
        "dm:message" => MessagingEvent::Dm(msg(v)?),
        "gdm:message" => MessagingEvent::Group(msg(v)?),
        "message:edited" => MessagingEvent::Edited(msg(v)?),
        "message:deleted" => MessagingEvent::Deleted { id: s("id")? },
        "message:reaction" => MessagingEvent::Reaction {
            message_id: s("messageId")?,
            reactions: reactions_from(v.get("reactions")),
        },
        "message:pinned" => MessagingEvent::Pinned {
            message_id: s("messageId")?,
            pinned: v.get("pinned")?.as_bool()?,
        },
        "message:transcript" => MessagingEvent::Transcript {
            message_id: s("messageId")?,
            text: s("transcript")?,
        },
        "dm:reaction" => MessagingEvent::DmReaction {
            dm_id: s("dmId")?,
            message_id: s("messageId")?,
            reactions: reactions_from(v.get("reactions")),
        },
        "thread:message:new" => MessagingEvent::ThreadMessage {
            thread_id: s("threadId")?,
            message: msg(v.get("msg")?)?,
        },
        "forum:thread:created" | "forum:thread:updated" => {
            MessagingEvent::ForumChanged { deleted: None }
        }
        "forum:thread:deleted" => MessagingEvent::ForumChanged {
            deleted: Some(s("threadId")?),
        },
        "poll:created" | "poll:updated" | "poll:deleted" => MessagingEvent::PollsChanged {
            channel_id: s("channelId")?,
        },
        "channel:pages" => MessagingEvent::PagesChanged {
            channel_id: s("channelId")?,
            id: s("id")?,
        },
        "soundboard:created" | "soundboard:updated" | "soundboard:deleted" => {
            MessagingEvent::SoundsChanged {
                server_id: s("serverId")?,
            }
        }
        "soundboard:play" => {
            let by = v.get("playedBy");
            let text = |k: &str| Some(by?.get(k)?.as_str()?.to_string());
            MessagingEvent::SoundPlayed {
                channel_id: s("channelId")?,
                url: s("soundUrl")?,
                name: s("soundName").unwrap_or_default(),
                by: text("id").zip(text("displayName")),
            }
        }
        "server:event:created"
        | "server:event:updated"
        | "server:event:deleted"
        | "server:event:rsvp" => MessagingEvent::EventsChanged,
        "server:event:invitation" => MessagingEvent::EventInvited,
        "gdm:created" => MessagingEvent::GroupCreated(serde_json::from_value(v.clone()).ok()?),
        "gdm:updated" => MessagingEvent::GroupUpdated(serde_json::from_value(v.clone()).ok()?),
        "gdm:deleted" => MessagingEvent::GroupRemoved {
            group_id: s("groupId")?,
        },
        "inbox:changed" => MessagingEvent::InboxChanged {
            reason: s("reason").unwrap_or_default(),
        },
        "mention:received" => MessagingEvent::Mention(v.clone()),
        _ => return None,
    })
}

/// The deterministic DM id used by `DmRepository::buildDmId`: both ids sorted and joined with `_`.
pub fn dm_id(a: &str, b: &str) -> String {
    let (x, y) = if a <= b { (a, b) } else { (b, a) };
    format!("{x}_{y}")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Answers one download with `pieces` bytes, one every 100 ms, and then keeps still.
    async fn slow_download(pieces: usize, announced: usize) -> Result<(String, Vec<u8>)> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let _ = stream.read(&mut [0; 4096]).await;
            let head = format!("HTTP/1.1 200 OK\r\ncontent-length: {announced}\r\n\r\n");
            stream.write_all(head.as_bytes()).await.unwrap();
            for _ in 0..pieces {
                stream.write_all(b"x").await.unwrap();
                stream.flush().await.unwrap();
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            std::future::pending::<()>().await;
        });
        let api = Api::new(&base).unwrap();
        let got = api.download("token", "/uploads/a.txt").await;
        server.abort();
        got
    }

    #[tokio::test]
    async fn a_slow_file_arrives_and_a_silent_server_is_given_up() {
        // Twice as long as the server may be silent: only silence ends it.
        assert_eq!(slow_download(10, 10).await.unwrap().1, b"xxxxxxxxxx");
        let began = std::time::Instant::now();
        let cut = slow_download(2, 10).await;
        assert!(matches!(cut, Err(ApiError::Transport(_))), "{cut:?}");
        assert!(began.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn the_time_limit_follows_the_size() {
        assert_eq!(time_for(0), QUIET);
        // One part at 150 kbit/s.
        assert!(time_for(CHUNK_BYTES) > Duration::from_secs(8 * 1024 * 8 / 150));
    }

    #[test]
    fn upload_preflight_mirrors_server_order() {
        assert_eq!(check_upload("a.png", "image/png", 10), Ok(()));
        assert_eq!(
            check_upload("", "image/png", 10),
            Err(UploadRefusal::BadName)
        );
        assert_eq!(
            check_upload("a\"b.png", "image/png", 10),
            Err(UploadRefusal::BadName)
        );
        assert_eq!(
            check_upload("a.png", "image/png", 0),
            Err(UploadRefusal::Empty)
        );
        // Above the single-request threshold the chunk path takes over (web parity); only the
        // chunk plan bounds the size locally, and the server's boost tier stays authoritative.
        assert_eq!(
            check_upload("a.png", "image/png", SINGLE_UPLOAD_MAX_BYTES + 1),
            Ok(())
        );
        assert_eq!(
            check_upload("a.png", "image/png", SINGLE_UPLOAD_MAX_BYTES),
            Ok(())
        );
        assert!(matches!(
            check_upload("a.png", "image/png", MAX_TOTAL_CHUNKS * CHUNK_BYTES + 1),
            Err(UploadRefusal::TooLarge { .. })
        ));
        assert_eq!(
            check_upload("x.html", "text/html", 5),
            Err(UploadRefusal::TypeNotAllowed("text/html".into()))
        );
        assert_eq!(mime_for_file_name("Foto.JPG"), Some("image/jpeg"));
        assert_eq!(mime_for_file_name("index.html"), None);
        assert_eq!(mime_for_file_name("noext"), None);
        for ext in ["png", "pdf", "docx", "mp4", "gz"] {
            let m = mime_for_file_name(&format!("f.{ext}")).unwrap();
            assert!(ALLOWED_UPLOAD_TYPES.contains(&m), "{m}");
        }
    }

    #[test]
    fn chunk_plan_and_hash_vectors() {
        assert_eq!(plan_chunks(0, CHUNK_BYTES), 0);
        assert_eq!(plan_chunks(1, CHUNK_BYTES), 1);
        assert_eq!(plan_chunks(CHUNK_BYTES, CHUNK_BYTES), 1);
        assert_eq!(plan_chunks(CHUNK_BYTES + 1, CHUNK_BYTES), 2);
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn header_safe_name_mirrors_web() {
        assert_eq!(header_safe_name("a/b\\c.txt"), "a_b_c.txt");
        assert_eq!(header_safe_name("Fotoğraf.png"), "Foto_raf.png");
        assert_eq!(header_safe_name(""), "file");
        assert_eq!(header_safe_name("  x.txt  "), "x.txt");
        assert_eq!(header_safe_name(&"a".repeat(250)).chars().count(), 200);
    }

    #[test]
    fn classify_chunk_mirrors_web_outcomes() {
        let done = br#"{"done":true,"url":"/uploads/x.txt","fileName":"x.txt","fileType":"text/plain","size":3}"#;
        assert_eq!(
            classify_chunk(200, done, None),
            ChunkOutcome::Done(UploadedFile {
                url: "/uploads/x.txt".into(),
                file_name: "x.txt".into(),
                file_type: "text/plain".into(),
                size: 3,
            })
        );
        // A done answer without the file fields is a bad response, never a success.
        assert!(matches!(
            classify_chunk(200, br#"{"done":true}"#, None),
            ChunkOutcome::Fail { status: 200, .. }
        ));
        assert_eq!(
            classify_chunk(200, br#"{"done":false}"#, None),
            ChunkOutcome::Partial
        );
        assert!(matches!(
            classify_chunk(422, br#"{"code":"CHUNK_DIGEST_MISMATCH"}"#, None),
            ChunkOutcome::Retry {
                delay_ms: None,
                status: 422,
                ..
            }
        ));
        // Retry-After is honoured but capped at 60 s (web parity).
        assert!(matches!(
            classify_chunk(429, br#"{"code":"CHUNK_QUOTA_EXCEEDED"}"#, Some(3600)),
            ChunkOutcome::Retry {
                delay_ms: Some(60_000),
                ..
            }
        ));
        assert!(matches!(
            classify_chunk(503, b"{}", None),
            ChunkOutcome::Retry {
                delay_ms: None,
                status: 503,
                ..
            }
        ));
        for status in [401u16, 403, 409, 413, 415] {
            assert!(matches!(
                classify_chunk(status, b"{}", None),
                ChunkOutcome::Fail { status: s, .. } if s == status
            ));
        }
        assert_eq!(retry_delay_ms(1, None), 1_000);
        assert_eq!(retry_delay_ms(3, None), 4_000);
        assert_eq!(retry_delay_ms(99, None), 30_000);
        assert_eq!(retry_delay_ms(1, Some(7_500)), 7_500);
    }

    #[test]
    fn resume_state_validation_rejects_unsafe_metadata() {
        let good_digest = "a".repeat(64);
        let ok = parse_chunk_resume_state(&json!({
            "state": "partial", "totalChunks": 3, "received": [0, 2],
            "digests": {"0": good_digest, "2": good_digest}, "fileSha256": good_digest,
        }))
        .unwrap();
        assert_eq!(ok.received, vec![0, 2]);
        assert_eq!(ok.digests.len(), 2);
        // index >= total, duplicate index, bad digest shapes, bogus total, uppercase digest
        for bad in [
            json!({"state":"partial","totalChunks":2,"received":[2]}),
            json!({"state":"partial","totalChunks":3,"received":[1,1]}),
            json!({"state":"partial","totalChunks":3,"received":[0],"digests":{"0":"XYZ"}}),
            json!({"state":"partial","totalChunks":3,"received":[0],"digests":{"0":good_digest.to_uppercase()}}),
            json!({"state":"partial","totalChunks":3,"received":[0],"digests":{"3":good_digest}}),
            json!({"state":"partial","totalChunks":0,"received":[]}),
            json!({"state":"partial","totalChunks":99999,"received":[]}),
            json!({"state":"partial","totalChunks":3,"received":["0"]}),
            json!({"state":"partial","totalChunks":3,"received":[],"fileSha256":"zz"}),
            json!({"state":"weird"}),
            json!({"state":"done","result":{"fileName":"x","fileType":"text/plain"}}),
        ] {
            assert!(
                parse_chunk_resume_state(&bad).is_err(),
                "must reject: {bad}"
            );
        }
        let done = parse_chunk_resume_state(&json!({
            "state": "done",
            "result": {"done": true, "url": "/uploads/x.txt", "fileName": "x.txt", "fileType": "text/plain", "fileSha256": good_digest},
        }))
        .unwrap();
        assert!(done.done.is_some());
        assert_eq!(done.file_sha256.as_deref(), Some(good_digest.as_str()));
    }

    #[test]
    fn upload_id_shape_matches_server_pattern() {
        assert!(valid_upload_id("u-abc123"));
        assert!(valid_upload_id("up-0123456789abcdef0123456789abcdef"));
        assert!(valid_upload_id("a"));
        assert!(valid_upload_id(&"a".repeat(64)));
        assert!(!valid_upload_id(""));
        assert!(!valid_upload_id("-lead"));
        assert!(!valid_upload_id("_lead"));
        assert!(!valid_upload_id(&"a".repeat(65)));
        assert!(!valid_upload_id("has space"));
        assert!(!valid_upload_id("slash/x"));
        assert!(!valid_upload_id("ünïcode"));
    }

    #[test]
    fn multipart_layout() {
        let b = multipart_body("XYZ", "a.txt", "text/plain", b"hello");
        let s = String::from_utf8(b).unwrap();
        assert_eq!(
            s,
            "--XYZ\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.txt\"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--XYZ--\r\n"
        );
    }

    #[test]
    fn cursor_queries() {
        let c = BeforeCursor {
            created_at: 1700.0,
            id: "a:b".into(),
        };
        assert_eq!(
            BeforeCursor::query(Some(&c), true),
            "&before=1700&beforeId=a%3Ab"
        );
        assert_eq!(BeforeCursor::query(Some(&c), false), "&before=1700");
        assert_eq!(BeforeCursor::query(None, true), "");
        assert_eq!(dm_id("b", "a"), "a_b");
        assert_eq!(dm_id("a", "b"), "a_b");
    }

    #[test]
    fn classifies_server_broadcasts() {
        let m = json!({"_id": "m1", "dmId": "a:b", "userId": "a", "content": "x", "createdAt": 1});
        assert!(matches!(classify("dm:message", &m), Some(MessagingEvent::Dm(x)) if x.id == "m1"));
        assert!(matches!(
            classify("gdm:message", &m),
            Some(MessagingEvent::Group(_))
        ));
        assert_eq!(
            classify("message:deleted", &json!({"id": "m1", "clientNonce": null})),
            Some(MessagingEvent::Deleted { id: "m1".into() })
        );
        match classify(
            "message:reaction",
            &json!({"messageId": "m1", "reactions": {"👍": ["u"]}}),
        ) {
            Some(MessagingEvent::Reaction {
                message_id,
                reactions,
            }) => {
                assert_eq!(message_id, "m1");
                assert_eq!(reactions["👍"], vec!["u".to_string()]);
            }
            other => panic!("{other:?}"),
        }
        match classify("thread:message:new", &json!({"threadId": "t", "msg": m})) {
            Some(MessagingEvent::ThreadMessage { thread_id, message }) => {
                assert_eq!(thread_id, "t");
                assert_eq!(message.id, "m1");
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(
            classify("gdm:deleted", &json!({"groupId": "g"})),
            Some(MessagingEvent::GroupRemoved {
                group_id: "g".into()
            })
        );
        assert_eq!(
            classify("message:deleted", &json!({})),
            None,
            "malformed payloads are not guessed"
        );
        assert_eq!(classify("typing:update", &json!({})), None);
    }
}
