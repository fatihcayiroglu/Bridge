//! REST half of the client. One `Api` per base URL; it keeps the httpOnly refresh cookie in its own
//! cookie jar, so `refresh()` works exactly like the browser client.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::{Method, StatusCode, header};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::kept::Cookies;
use crate::session::Sessions;
use crate::{
    ApiError, AutomodRule, BanEntry, Channel, ChannelList, DataAccessRequest, DataAccessRequests,
    DiscoverServer, LogReport, MemberRole, Message, MessagePage, ModerationActionResult,
    ModerationAuditLog, ModerationReportResolution, ModerationReports, PortabilityExport, Result,
    Role, RolePreview, Server, Session, USER_AGENT, User,
};

/// Server step-up header (`server/lib/stepUp.ts::STEP_UP_HEADER`).
pub const STEP_UP_HEADER: &str = "x-bridge-step-up";
/// Scope required by the server for `account.export` (all export downloads and
/// personal data access requests).
pub const EXPORT_STEP_UP_SCOPE: &str = "sensitive-export";
/// Every scope the server accepts for `POST /step-up/password`.
pub const STEP_UP_SCOPES: [&str; 4] = [
    "account-security",
    "sensitive-export",
    "destructive-admin",
    "moderation-burst",
];
/// Server caps mirrored client-side; oversized responses are refused before they are stored.
pub const MAX_PERSONAL_EXPORT_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_PORTABLE_IDENTITY_BYTES: usize = 16 * 1024;
pub const MAX_COMMUNITY_STRUCTURE_BYTES: usize = 512 * 1024;
pub const MAX_COMMUNITY_ATTESTED_PAIR_BYTES: usize = 1152 * 1024;
/// Fixed categories accepted by `POST /api/account/data-requests`
/// (`server/routes/personalDataRequests.ts::ACCESS_REQUEST_CATEGORIES`).
pub const ACCESS_REQUEST_CATEGORIES: [&str; 5] = [
    "client_error_metadata",
    "notification_actors",
    "federation_received_content",
    "moderation_records",
    "other",
];
/// Refresh a held grant slightly before its server expiry.
const STEP_UP_EXPIRY_MARGIN_MS: u64 = 5_000;

/// A short-lived step-up grant (`{ scope, token, level, method, expiresAt, ttlMs }`).
/// Kept in process memory only, keyed by the bearer token it was obtained with.
#[derive(Debug, Clone, PartialEq)]
pub struct StepUpGrant {
    pub scope: String,
    pub token: String,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone)]
pub struct Api {
    http: reqwest::Client,
    base: String,
    /// CSRF tokens by bearer token (web `api-fetch.ts` parity: fetch once per session, repair
    /// on a CSRF 403). Without this, every mutation spends the server's 20/min csrf budget —
    /// a 55-reply thread or a 21-chunk upload would 429 before doing any work.
    csrf_tokens: Arc<Mutex<HashMap<String, String>>>,
    /// Step-up grants by bearer token → scope. Never persisted; a new sign-in gets a new
    /// bearer token and therefore a fresh, isolated grant map.
    step_up: Arc<Mutex<HashMap<String, HashMap<String, StepUpGrant>>>>,
    sessions: Arc<Sessions>,
    cookies: Arc<Cookies>,
}

#[derive(Debug, Clone)]
pub enum LoginOutcome {
    Authenticated(Session),
    /// `202 { requiresTwoFactor, tempToken }` — the second step is not implemented in the prototype.
    TwoFactorRequired {
        temp_token: String,
    },
}

#[derive(serde::Deserialize)]
struct MemberRoleIds {
    roles: Vec<String>,
}

/// Is this error body a CSRF refusal? (Web `isCsrfFailure`: a 403 whose JSON `error` mentions
/// csrf.) Only then is a token refresh + one retry warranted.
/// Map a refused `/2fa/check` to whether the same challenge can take another code. The server
/// answers 401 both for a wrong code and for a dead challenge; only its `error` text tells them
/// apart (`server/routes/twoFactor.ts`).
fn two_factor_error(status: u16, body: &str) -> ApiError {
    let msg = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_default();
    let challenge_dead = status == 401 && msg.to_ascii_lowercase().contains("challenge");
    if challenge_dead {
        ApiError::TwoFactorChallengeExpired
    } else if matches!(status, 400 | 401) {
        ApiError::TwoFactorCodeRejected(if msg.is_empty() {
            format!("http {status}")
        } else {
            msg
        })
    } else {
        ApiError::Http {
            status,
            body: body.to_owned(),
        }
    }
}

pub(crate) fn is_csrf_failure_body(body: &str) -> bool {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_string))
        .is_some_and(|e| e.to_ascii_lowercase().contains("csrf"))
}

impl Api {
    /// `base` is the origin, e.g. `http://127.0.0.1:3901` (no `/api`).
    pub fn new(base: &str) -> Result<Self> {
        let mut h = header::HeaderMap::new();
        h.insert(
            header::ACCEPT,
            header::HeaderValue::from_static("application/json, text/plain, */*"),
        );
        h.insert(
            header::ACCEPT_LANGUAGE,
            header::HeaderValue::from_static("tr-TR,tr;q=0.9,en;q=0.8"),
        );
        h.insert(
            header::CONNECTION,
            header::HeaderValue::from_static("keep-alive"),
        );
        let cookies = Arc::<Cookies>::default();
        let http = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .default_headers(h)
            .gzip(true) // also sends Accept-Encoding
            .cookie_provider(cookies.clone())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            // Node closes a connection that is idle for five seconds.
            .pool_idle_timeout(Duration::from_secs(4))
            .build()
            .map_err(|e| ApiError::Transport(e.to_string()))?;
        Ok(Self {
            http,
            base: base.trim_end_matches('/').to_string(),
            csrf_tokens: Arc::new(Mutex::new(HashMap::new())),
            step_up: Arc::new(Mutex::new(HashMap::new())),
            sessions: Arc::default(),
            cookies,
        })
    }

    pub(crate) fn sessions(&self) -> &Sessions {
        &self.sessions
    }

    pub(crate) fn cookies(&self) -> &Cookies {
        &self.cookies
    }

    pub(crate) fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    fn store_step_up(&self, bearer: &str, scope: &str, token: String, expires_at_ms: u64) {
        if let Ok(mut map) = self.step_up.lock() {
            map.entry(bearer.to_string()).or_default().insert(
                scope.to_string(),
                StepUpGrant {
                    scope: scope.to_string(),
                    token,
                    expires_at_ms,
                },
            );
        }
    }

    /// A still-valid grant for `(bearer, scope)`, if one was obtained during this session.
    pub(crate) fn step_up_token(&self, bearer: &str, scope: &str) -> Option<String> {
        let now = Self::now_ms();
        let map = self.step_up.lock().ok()?;
        let grant = map.get(bearer)?.get(scope)?;
        (grant.expires_at_ms > now.saturating_add(STEP_UP_EXPIRY_MARGIN_MS))
            .then(|| grant.token.clone())
    }

    /// Drop every cached grant (e.g. on sign-out). Grants are also partitioned by bearer
    /// token, so a different account can never reuse another account's grant.
    pub fn clear_step_up_grants(&self) {
        if let Ok(mut map) = self.step_up.lock() {
            map.clear();
        }
    }

    /// Drop the grants obtained with one bearer token (revocation / sign-out).
    pub fn clear_step_up_grants_for(&self, bearer: &str) {
        if let Ok(mut map) = self.step_up.lock() {
            map.remove(bearer);
        }
    }

    /// Store the `stepUp` grants minted at sign-in (`mintSignInGrants`):
    /// `{ level, method, expiresAt, ttlMs, grants: { "<scope>": "<jwt>" } }`.
    fn store_sign_in_grants(&self, bearer: &str, v: &Value) {
        let Some(key) = v.get("stepUp") else {
            return;
        };
        let expires_at = key
            .get("expiresAt")
            .and_then(Value::as_u64)
            .unwrap_or(Self::now_ms());
        if let Some(grants) = key.get("grants").and_then(Value::as_object) {
            for (scope, token) in grants {
                if STEP_UP_SCOPES.contains(&scope.as_str())
                    && let Some(token) = token.as_str()
                {
                    self.store_step_up(bearer, scope, token.to_string(), expires_at);
                }
            }
        }
    }

    pub(crate) fn http(&self) -> &reqwest::Client {
        &self.http
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    /// How long the server takes to answer over the connection that everything else uses.
    pub async fn round_trip(&self) -> Result<std::time::Duration> {
        let url = format!("{}/api/health/live", self.base);
        let start = std::time::Instant::now();
        let sent = self.http.get(url).send().await;
        let answer = sent.map_err(|e| ApiError::Transport(e.to_string()))?;
        if !answer.status().is_success() {
            let (status, body) = (answer.status().as_u16(), String::new());
            return Err(ApiError::Http { status, body });
        }
        Ok(start.elapsed())
    }

    /// Sends a request. One that only reads is sent once more when the connection broke before any
    /// answer: the server may close an idle one at the very moment it is used again.
    pub(crate) async fn deliver(
        req: reqwest::RequestBuilder,
    ) -> reqwest::Result<reqwest::Response> {
        let (http, req) = req.build_split();
        let req = req?;
        let again = (*req.method() == Method::GET)
            .then(|| req.try_clone())
            .flatten();
        match (http.execute(req).await, again) {
            (Err(e), Some(again)) if e.is_request() && !e.is_timeout() && !e.is_connect() => {
                http.execute(again).await
            }
            (sent, _) => sent,
        }
    }

    /// As the session `token` signed in with; a refused token is replaced once.
    pub(crate) async fn send<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        csrf: Option<&str>,
        step_up: Option<&str>,
        body: Option<Value>,
    ) -> Result<(StatusCode, T)> {
        let Some(session) = token else {
            return self.send_as(method, path, None, csrf, step_up, body).await;
        };
        let mut bearer = self.in_use(session);
        let first = self
            .send_as(
                method.clone(),
                path,
                Some(&bearer),
                csrf,
                step_up,
                body.clone(),
            )
            .await;
        if !matches!(first, Err(ApiError::Http { status: 401, .. })) {
            return first;
        }
        bearer = self.renew(session, &bearer).await?;
        self.send_as(method, path, Some(&bearer), csrf, step_up, body)
            .await
    }

    pub(crate) async fn send_as<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        csrf: Option<&str>,
        step_up: Option<&str>,
        body: Option<Value>,
    ) -> Result<(StatusCode, T)> {
        let mut req = self.http.request(method, format!("{}{path}", self.base));
        if let Some(t) = token {
            req = req.bearer_auth(t);
        }
        if let Some(c) = csrf {
            req = req.header("X-CSRF-Token", c);
        }
        if let Some(s) = step_up {
            req = req.header(STEP_UP_HEADER, s);
        }
        if let Some(b) = body {
            req = req.json(&b); // sets Content-Type
        }
        let res = Self::deliver(req)
            .await
            .map_err(|e| ApiError::Transport(e.to_string()))?;
        let status = res.status();
        let text = res
            .text()
            .await
            .map_err(|e| ApiError::Transport(e.to_string()))?;
        if !status.is_success() {
            if status == StatusCode::FORBIDDEN {
                return Err(step_up_or_http_error(status, &text));
            }
            return Err(ApiError::Http {
                status: status.as_u16(),
                body: text.chars().take(500).collect(),
            });
        }
        let body = if text.is_empty() { "null" } else { &text };
        // Text typed in JavaScript may hold half of a character (a page typed together, ADR-0020), which JSON writes
        // as a lone escape that serde refuses: it is read as U+FFFD, one unit where it was one.
        let v = serde_json::from_str(body)
            .or_else(|first| serde_json::from_str(&mend_lone_surrogates(body)).map_err(|_| first))
            .map_err(|e| {
                ApiError::Decode(format!(
                    "{path}: {e}: {}",
                    text.chars().take(300).collect::<String>()
                ))
            })?;
        Ok((status, v))
    }

    pub(crate) async fn get<T: DeserializeOwned>(&self, path: &str, token: &str) -> Result<T> {
        Ok(self
            .send(
                Method::GET,
                &format!("/api/v1{path}"),
                Some(token),
                None,
                None,
                None,
            )
            .await?
            .1)
    }

    /// GET request returning raw bytes for a sensitive export. Attaches the cached step-up
    /// grant for `scope` (if held) and refuses responses larger than `max_bytes`.
    async fn get_bytes_limited(
        &self,
        path: &str,
        token: &str,
        scope: &str,
        max_bytes: usize,
    ) -> Result<Vec<u8>> {
        let ask = async |bearer: &str| {
            let mut req = self
                .http
                .request(Method::GET, format!("{}/api/v1{}", self.base, path))
                .bearer_auth(bearer);
            if let Some(grant) = self.step_up_token(token, scope) {
                req = req.header(STEP_UP_HEADER, grant);
            }
            let sent = Self::deliver(req).await;
            sent.map_err(|e| ApiError::Transport(e.to_string()))
        };
        let bearer = self.in_use(token);
        let mut res = ask(&bearer).await?;
        if res.status() == StatusCode::UNAUTHORIZED {
            res = ask(&self.renew(token, &bearer).await?).await?;
        }
        let status = res.status();
        if !status.is_success() {
            let bytes = res
                .bytes()
                .await
                .map_err(|e| ApiError::Transport(e.to_string()))?;
            let text = String::from_utf8_lossy(&bytes);
            if status == StatusCode::FORBIDDEN {
                return Err(step_up_or_http_error(status, &text));
            }
            return Err(ApiError::Http {
                status: status.as_u16(),
                body: text.chars().take(500).collect(),
            });
        }
        if res
            .content_length()
            .is_some_and(|len| len > max_bytes as u64)
        {
            return Err(ApiError::ExportTooLarge { max_bytes });
        }
        let bytes = res
            .bytes()
            .await
            .map_err(|e| ApiError::Transport(e.to_string()))?;
        if bytes.len() > max_bytes {
            return Err(ApiError::ExportTooLarge { max_bytes });
        }
        Ok(bytes.to_vec())
    }

    /// Authenticated mutation with the session's CSRF token (what the web client does): the
    /// cached token is reused, and a CSRF 403 refreshes it and retries the mutation once.
    pub(crate) async fn mutate<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        token: &str,
        body: Value,
    ) -> Result<T> {
        self.mutate_scoped(method, path, token, body, None).await
    }

    /// Like `mutate`, attaching the held step-up grant for `scope` when present.
    pub(crate) async fn mutate_scoped<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        token: &str,
        body: Value,
        scope: Option<&str>,
    ) -> Result<T> {
        for attempt in 0..2 {
            let csrf = self.csrf_token(token).await?;
            let step_up = scope.and_then(|s| self.step_up_token(token, s));
            match self
                .send(
                    method.clone(),
                    &format!("/api/v1{path}"),
                    Some(token),
                    Some(&csrf),
                    step_up.as_deref(),
                    Some(body.clone()),
                )
                .await
            {
                Ok((_, v)) => return Ok(v),
                Err(ApiError::Http {
                    status: 403,
                    body: err_body,
                }) if attempt == 0 && is_csrf_failure_body(&err_body) => {
                    self.invalidate_csrf(token);
                }
                Err(e) => return Err(e),
            }
        }
        unreachable!("attempt 0 always returns or falls through to attempt 1")
    }

    pub(crate) fn session_from(&self, v: Value) -> Result<Session> {
        let token = v
            .get("token")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::Decode("no token".into()))?;
        let user: User = serde_json::from_value(v.get("user").cloned().unwrap_or(Value::Null))
            .map_err(|e| ApiError::Decode(format!("user: {e}")))?;
        self.begin(token);
        Ok(Session {
            token: token.to_string(),
            user,
        })
    }

    pub async fn login(&self, username: &str, password: &str) -> Result<LoginOutcome> {
        let (status, v): (StatusCode, Value) = self
            .send(
                Method::POST,
                "/api/v1/login",
                None,
                None,
                None,
                Some(json!({ "username": username, "password": password })),
            )
            .await?;
        if status == StatusCode::ACCEPTED
            || v.get("requiresTwoFactor").and_then(Value::as_bool) == Some(true)
        {
            let temp_token = v
                .get("tempToken")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            return Ok(LoginOutcome::TwoFactorRequired { temp_token });
        }
        let session = self.session_from(v.clone())?;
        // Sign-in grants are scoped to this bearer token only.
        self.store_sign_in_grants(&session.token, &v);
        Ok(LoginOutcome::Authenticated(session))
    }

    /// Second sign-in step after [`LoginOutcome::TwoFactorRequired`]: `POST /api/v1/2fa/check`
    /// with the opaque challenge and a TOTP or backup code. No bearer token exists yet, so the
    /// server's CSRF check does not apply (as for `/login`). A rejected code keeps the challenge
    /// usable ([`ApiError::TwoFactorCodeRejected`]); a dead challenge needs the password again
    /// ([`ApiError::TwoFactorChallengeExpired`]).
    pub async fn two_factor_check(&self, temp_token: &str, code: &str) -> Result<Session> {
        let code = code.trim();
        if code.is_empty() {
            return Err(ApiError::TwoFactorCodeRejected("empty code".into()));
        }
        let sent = self
            .send::<Value>(
                Method::POST,
                "/api/v1/2fa/check",
                None,
                None,
                None,
                Some(json!({ "tempToken": temp_token, "code": code })),
            )
            .await;
        let v = match sent {
            Ok((_, v)) => v,
            Err(ApiError::Http { status, body }) => {
                return Err(two_factor_error(status, &body));
            }
            Err(e) => return Err(e),
        };
        let session = self.session_from(v.clone())?;
        self.store_sign_in_grants(&session.token, &v);
        Ok(session)
    }

    /// Dev/test fixture creation. Fails in deployments with CAPTCHA enabled (by design).
    pub async fn register(
        &self,
        username: &str,
        password: &str,
        display_name: &str,
    ) -> Result<Session> {
        let (_, v): (StatusCode, Value) = self
            .send(
                Method::POST,
                "/api/v1/register",
                None,
                None,
                None,
                Some(
                    // A fixture account is an adult one; the server's age policy asks every
                    // registration for a date of birth (server/lib/ageAssurance.ts).
                    json!({ "username": username, "password": password, "displayName": display_name,
                              "email": format!("{username}@gpui-client.test"), "birthDate": "1990-01-01" }),
                ),
            )
            .await?;
        let session = self.session_from(v.clone())?;
        self.store_sign_in_grants(&session.token, &v);
        Ok(session)
    }

    /// Rotate the access token with the refresh cookie set by login/register.
    pub async fn refresh(&self) -> Result<String> {
        // Bridge sets its httpOnly refresh cookie with Path=/api/refresh.
        let (_, v): (StatusCode, Value) = self
            .send_as(
                Method::POST,
                "/api/refresh",
                None,
                None,
                None,
                Some(json!({})),
            )
            .await?;
        v.get("token")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| ApiError::Decode("refresh: no token".into()))
    }

    pub async fn me(&self, token: &str) -> Result<User> {
        let v: Value = self.get("/me", token).await?;
        // `/me` returns the user directly or wrapped as `{ user }` depending on version.
        let u = v.get("user").cloned().unwrap_or(v);
        serde_json::from_value(u).map_err(|e| ApiError::Decode(format!("me: {e}")))
    }

    /// The session's CSRF token, fetched once per bearer token and cached (server tokens stay
    /// valid for their TTL and are not single-use; expiry surfaces as a CSRF 403, which
    /// `mutate`/`raw` repair by refetching). Concurrent first fetches may mint two tokens;
    /// both are valid server-side, last store wins.
    pub async fn csrf_token(&self, token: &str) -> Result<String> {
        if let Ok(map) = self.csrf_tokens.lock()
            && let Some(cached) = map.get(token)
        {
            return Ok(cached.clone());
        }
        let v: Value = self.get("/csrf-token", token).await?;
        let fetched = v
            .get("token")
            .or_else(|| v.get("csrfToken"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| ApiError::Decode("csrf-token: no token".into()))?;
        if let Ok(mut map) = self.csrf_tokens.lock() {
            map.insert(token.to_string(), fetched.clone());
        }
        Ok(fetched)
    }

    pub(crate) fn invalidate_csrf(&self, token: &str) {
        if let Ok(mut map) = self.csrf_tokens.lock() {
            map.remove(token);
        }
    }

    pub async fn servers(&self, token: &str) -> Result<Vec<Server>> {
        self.get("/servers", token).await
    }

    pub async fn channels(&self, token: &str, server_id: &str) -> Result<Vec<Channel>> {
        let v: Value = self
            .get(&format!("/servers/{server_id}/channels"), token)
            .await?;
        let list = v.get("channels").cloned().unwrap_or(v);
        let mut channels: Vec<Channel> =
            serde_json::from_value(list).map_err(|e| ApiError::Decode(format!("channels: {e}")))?;
        channels.sort_by(|a, b| a.position.total_cmp(&b.position));
        Ok(channels)
    }

    /// With the categories they are listed under.
    pub async fn channel_list(&self, token: &str, server_id: &str) -> Result<ChannelList> {
        let path = format!("/servers/{}/categories", url_encode(server_id));
        let categories = self.get(&path, token);
        let (channels, categories) = tokio::try_join!(self.channels(token, server_id), categories)?;
        Ok(ChannelList::new(channels, categories))
    }

    /// Newest page when `cursor` is None. Pass `MessagePage::older_cursor()` to go further back.
    pub async fn messages(
        &self,
        token: &str,
        channel_id: &str,
        limit: u32,
        cursor: Option<&str>,
    ) -> Result<MessagePage> {
        let mut path = format!(
            "/channels/{channel_id}/messages?limit={}",
            limit.clamp(1, 100)
        );
        if let Some(c) = cursor {
            path.push_str("&cursor=");
            path.push_str(&url_encode(c));
        }
        self.get(&path, token).await
    }

    // ── dev/test fixtures ───────────────────────────────────────────────────
    pub async fn create_server(&self, token: &str, name: &str) -> Result<Server> {
        self.mutate(Method::POST, "/servers", token, json!({ "name": name }))
            .await
    }

    pub async fn create_channel(
        &self,
        token: &str,
        server_id: &str,
        name: &str,
    ) -> Result<Channel> {
        self.mutate(
            Method::POST,
            &format!("/servers/{server_id}/channels"),
            token,
            json!({ "name": name, "type": "text" }),
        )
        .await
    }

    /// `kind`: "text" | "voice" (server-side channel type).
    pub async fn create_channel_of_kind(
        &self,
        token: &str,
        server_id: &str,
        name: &str,
        kind: &str,
    ) -> Result<Channel> {
        self.mutate(
            Method::POST,
            &format!("/servers/{server_id}/channels"),
            token,
            json!({ "name": name, "type": kind }),
        )
        .await
    }

    pub async fn create_invite(&self, token: &str, server_id: &str) -> Result<String> {
        let v: Value = self
            .mutate(
                Method::POST,
                "/servers/invites",
                token,
                json!({ "serverId": server_id }),
            )
            .await?;
        v.get("code")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| ApiError::Decode("invite: no code".into()))
    }

    pub async fn use_invite(&self, token: &str, code: &str) -> Result<Value> {
        self.mutate(
            Method::POST,
            &format!("/servers/invites/{code}/use"),
            token,
            json!({}),
        )
        .await
    }

    /// REST fallback for history verification in tests.
    pub async fn last_message(&self, token: &str, channel_id: &str) -> Result<Option<Message>> {
        Ok(self
            .messages(token, channel_id, 1, None)
            .await?
            .messages
            .pop())
    }

    /// `POST /messages/:id/report`, or `POST /threads/:tid/messages/:id/report` for a reply.
    /// False when this user already has an open report about the message.
    pub async fn report_message(
        &self,
        token: &str,
        message_id: &str,
        thread_id: Option<&str>,
        reason: &str,
        detail: &str,
    ) -> Result<bool> {
        #[derive(serde::Deserialize)]
        struct Answer {
            reported: bool,
            created: bool,
        }
        let message = crate::rest::url_encode(message_id);
        let path = match thread_id {
            Some(id) => format!(
                "/threads/{}/messages/{message}/report",
                crate::rest::url_encode(id)
            ),
            None => format!("/messages/{message}/report"),
        };
        let body = serde_json::json!({ "reason": reason, "detail": detail });
        let answer: Answer = self.mutate(Method::POST, &path, token, body).await?;
        if !answer.reported {
            return Err(ApiError::Decode(format!("{path}: not reported")));
        }
        Ok(answer.created)
    }

    // ── G7 moderation contracts (mirror server/routes/moderation.ts) ──
    /// `GET /servers/:serverId/reports` — open message reports for a server.
    pub async fn moderation_reports(
        &self,
        token: &str,
        server_id: &str,
    ) -> Result<ModerationReports> {
        let path = format!("/servers/{}/reports", crate::rest::url_encode(server_id));
        self.get(&path, token).await
    }

    /// `PUT /servers/:serverId/reports/:reportId` — resolve or dismiss a report.
    pub async fn moderation_resolve_report(
        &self,
        token: &str,
        server_id: &str,
        report_id: &str,
        resolution: &str,
    ) -> Result<ModerationReportResolution> {
        let path = format!(
            "/servers/{}/reports/{}",
            crate::rest::url_encode(server_id),
            crate::rest::url_encode(report_id),
        );
        self.mutate(
            Method::PUT,
            &path,
            token,
            serde_json::json!({ "resolution": resolution }),
        )
        .await
    }

    /// `GET /servers/:serverId/audit-log` — audit log entries.
    pub async fn moderation_audit_log(
        &self,
        token: &str,
        server_id: &str,
        limit: u32,
        offset: u32,
    ) -> Result<ModerationAuditLog> {
        let path = format!(
            "/servers/{}/audit-log?limit={}&offset={}",
            crate::rest::url_encode(server_id),
            limit,
            offset,
        );
        self.get(&path, token).await
    }

    /// `GET /servers/:serverId/audit-log/verify` — whether the log is still what was written.
    pub async fn moderation_audit_log_verify(
        &self,
        token: &str,
        server_id: &str,
    ) -> Result<LogReport> {
        let path = format!(
            "/servers/{}/audit-log/verify",
            crate::rest::url_encode(server_id),
        );
        self.get(&path, token).await
    }

    /// `POST /servers/:serverId/members/:userId/timeout` — apply or remove timeout.
    pub async fn moderation_timeout(
        &self,
        token: &str,
        server_id: &str,
        user_id: &str,
        duration_ms: u64,
    ) -> Result<ModerationActionResult> {
        let path = format!(
            "/servers/{}/members/{}/timeout",
            crate::rest::url_encode(server_id),
            crate::rest::url_encode(user_id),
        );
        self.mutate(
            Method::POST,
            &path,
            token,
            serde_json::json!({ "durationMs": duration_ms }),
        )
        .await
    }

    /// `POST /servers/:serverId/members/:userId/kick` — kick a member.
    pub async fn moderation_kick(
        &self,
        token: &str,
        server_id: &str,
        user_id: &str,
        reason: &str,
    ) -> Result<ModerationActionResult> {
        let path = format!(
            "/servers/{}/members/{}/kick",
            crate::rest::url_encode(server_id),
            crate::rest::url_encode(user_id),
        );
        self.mutate(
            Method::POST,
            &path,
            token,
            serde_json::json!({ "reason": reason }),
        )
        .await
    }

    /// `POST /servers/:serverId/voice/:channelId/members/:userId/mute` — mute someone for everyone in a
    /// call, or lift it. The server checks MUTE_MEMBERS in that channel and the rank.
    pub async fn moderation_voice_mute(
        &self,
        token: &str,
        server_id: &str,
        channel_id: &str,
        user_id: &str,
        muted: bool,
    ) -> Result<ModerationActionResult> {
        let path = format!(
            "/servers/{}/voice/{}/members/{}/mute",
            crate::rest::url_encode(server_id),
            crate::rest::url_encode(channel_id),
            crate::rest::url_encode(user_id),
        );
        let body = serde_json::json!({ "muted": muted });
        self.mutate(Method::POST, &path, token, body).await
    }

    /// `POST /servers/:serverId/voice/:channelId/members/:userId/remove` — end someone's place in a
    /// call. They may join again. The server checks MOVE_MEMBERS in that channel and the rank.
    pub async fn moderation_voice_remove(
        &self,
        token: &str,
        server_id: &str,
        channel_id: &str,
        user_id: &str,
    ) -> Result<ModerationActionResult> {
        let path = format!(
            "/servers/{}/voice/{}/members/{}/remove",
            crate::rest::url_encode(server_id),
            crate::rest::url_encode(channel_id),
            crate::rest::url_encode(user_id),
        );
        self.mutate(Method::POST, &path, token, serde_json::json!({}))
            .await
    }

    /// `GET /servers/:serverId/bans` — ban list.
    pub async fn moderation_bans(&self, token: &str, server_id: &str) -> Result<Vec<BanEntry>> {
        let path = format!("/servers/{}/bans", crate::rest::url_encode(server_id));
        self.get(&path, token).await
    }

    /// `POST /servers/:serverId/bans` — ban a member.
    pub async fn moderation_ban(
        &self,
        token: &str,
        server_id: &str,
        user_id: &str,
        reason: &str,
    ) -> Result<ModerationActionResult> {
        let path = format!("/servers/{}/bans", crate::rest::url_encode(server_id));
        self.mutate(
            Method::POST,
            &path,
            token,
            serde_json::json!({ "userId": user_id, "reason": reason }),
        )
        .await
    }

    /// `DELETE /servers/:serverId/bans/:userId` — unban a member.
    pub async fn moderation_unban(
        &self,
        token: &str,
        server_id: &str,
        user_id: &str,
    ) -> Result<ModerationActionResult> {
        let path = format!(
            "/servers/{}/bans/{}",
            crate::rest::url_encode(server_id),
            crate::rest::url_encode(user_id),
        );
        self.mutate(Method::DELETE, &path, token, serde_json::json!({}))
            .await
    }

    // ── G7 automod / anti-spam anti-raid contracts (mirror server/routes/automod.ts) ──
    /// `GET /servers/:serverId/automod` — list AutoMod rules (MANAGE_SERVER gated).
    pub async fn automod_list_rules(
        &self,
        token: &str,
        server_id: &str,
    ) -> Result<Vec<AutomodRule>> {
        let path = format!("/servers/{}/automod", crate::rest::url_encode(server_id));
        self.get(&path, token).await
    }

    /// `POST /servers/:serverId/automod` — create an AutoMod rule.
    pub async fn automod_create_rule(
        &self,
        token: &str,
        server_id: &str,
        rule_type: &str,
        config: serde_json::Value,
        enabled: bool,
    ) -> Result<AutomodRule> {
        let path = format!("/servers/{}/automod", crate::rest::url_encode(server_id));
        self.mutate(
            Method::POST,
            &path,
            token,
            serde_json::json!({ "type": rule_type, "config": config, "enabled": enabled }),
        )
        .await
    }

    /// `PATCH /servers/:serverId/automod/:rule_id` — update an AutoMod rule.
    pub async fn automod_update_rule(
        &self,
        token: &str,
        server_id: &str,
        rule_id: &str,
        config: serde_json::Value,
        enabled: bool,
    ) -> Result<AutomodRule> {
        let path = format!(
            "/servers/{}/automod/{}",
            crate::rest::url_encode(server_id),
            crate::rest::url_encode(rule_id),
        );
        self.mutate(
            Method::PATCH,
            &path,
            token,
            serde_json::json!({ "config": config, "enabled": enabled }),
        )
        .await
    }

    /// `DELETE /servers/:serverId/automod/:rule_id` — delete an AutoMod rule.
    pub async fn automod_delete_rule(
        &self,
        token: &str,
        server_id: &str,
        rule_id: &str,
    ) -> Result<bool> {
        let path = format!(
            "/servers/{}/automod/{}",
            crate::rest::url_encode(server_id),
            crate::rest::url_encode(rule_id),
        );
        let v: serde_json::Value = self
            .mutate(Method::DELETE, &path, token, serde_json::json!({}))
            .await?;
        Ok(v.get("deleted").and_then(|d| d.as_bool()).unwrap_or(false))
    }

    /// `GET /servers/:serverId/roles` — list server roles.
    pub async fn list_roles(&self, token: &str, server_id: &str) -> Result<Vec<Role>> {
        let path = format!("/servers/{}/roles", crate::rest::url_encode(server_id));
        self.get(&path, token).await
    }

    /// `POST /servers/:serverId/roles` — create a role.
    pub async fn create_role(
        &self,
        token: &str,
        server_id: &str,
        name: &str,
        color: &str,
        permissions: u64,
    ) -> Result<Role> {
        let path = format!("/servers/{}/roles", crate::rest::url_encode(server_id));
        self.mutate(
            Method::POST,
            &path,
            token,
            serde_json::json!({ "name": name, "color": color, "permissions": permissions }),
        )
        .await
    }

    /// `PATCH /servers/:serverId/roles/:role_id` — update a role.
    pub async fn update_role(
        &self,
        token: &str,
        server_id: &str,
        role_id: &str,
        name: Option<&str>,
        color: Option<&str>,
        permissions: Option<u64>,
    ) -> Result<Role> {
        let path = format!(
            "/servers/{}/roles/{}",
            crate::rest::url_encode(server_id),
            crate::rest::url_encode(role_id),
        );
        // What stays as it is must be left out: the server refuses null.
        let mut body = serde_json::Map::new();
        body.extend(name.map(|v| ("name".to_string(), v.into())));
        body.extend(color.map(|v| ("color".to_string(), v.into())));
        body.extend(permissions.map(|v| ("permissions".to_string(), v.into())));
        self.mutate(Method::PATCH, &path, token, Value::Object(body))
            .await
    }

    /// `DELETE /servers/:serverId/roles/:role_id` — delete a role.
    pub async fn delete_role(&self, token: &str, server_id: &str, role_id: &str) -> Result<bool> {
        let path = format!(
            "/servers/{}/roles/{}",
            crate::rest::url_encode(server_id),
            crate::rest::url_encode(role_id),
        );
        let v: serde_json::Value = self
            .mutate(Method::DELETE, &path, token, serde_json::json!({}))
            .await?;
        Ok(v.get("deleted").and_then(|d| d.as_bool()).unwrap_or(false))
    }

    /// `GET /servers/:serverId/roles/:role_id/preview` — role preview across channels.
    pub async fn preview_role(
        &self,
        token: &str,
        server_id: &str,
        role_id: &str,
    ) -> Result<RolePreview> {
        let path = format!(
            "/servers/{}/roles/{}/preview",
            crate::rest::url_encode(server_id),
            crate::rest::url_encode(role_id),
        );
        self.get(&path, token).await
    }

    /// `GET /servers/:serverId/members/:userId/roles` — member's visible roles.
    pub async fn member_roles(
        &self,
        token: &str,
        server_id: &str,
        user_id: &str,
    ) -> Result<Vec<MemberRole>> {
        let path = format!(
            "/servers/{}/members/{}/roles",
            crate::rest::url_encode(server_id),
            crate::rest::url_encode(user_id),
        );
        self.get(&path, token).await
    }

    /// `POST /servers/:serverId/members/:userId/roles` — give a member a role; their roles after.
    pub async fn assign_role(
        &self,
        token: &str,
        server_id: &str,
        user_id: &str,
        role_id: &str,
    ) -> Result<Vec<String>> {
        let path = format!(
            "/servers/{}/members/{}/roles",
            crate::rest::url_encode(server_id),
            crate::rest::url_encode(user_id),
        );
        let body = serde_json::json!({ "roleId": role_id });
        let answer: MemberRoleIds = self.mutate(Method::POST, &path, token, body).await?;
        Ok(answer.roles)
    }

    /// `DELETE /servers/:serverId/members/:userId/roles/:roleId` — take a role back; the roles
    /// the member has after.
    pub async fn remove_role(
        &self,
        token: &str,
        server_id: &str,
        user_id: &str,
        role_id: &str,
    ) -> Result<Vec<String>> {
        let path = format!(
            "/servers/{}/members/{}/roles/{}",
            crate::rest::url_encode(server_id),
            crate::rest::url_encode(user_id),
            crate::rest::url_encode(role_id),
        );
        let answer: MemberRoleIds = self
            .mutate(Method::DELETE, &path, token, serde_json::json!({}))
            .await?;
        Ok(answer.roles)
    }

    /// `GET /api/discover` — discoverable community servers.
    pub async fn discover(&self, token: &str) -> Result<Vec<DiscoverServer>> {
        self.get("/discover", token).await
    }

    /// `GET /api/account/data-requests` — personal data access requests.
    pub async fn data_access_requests(&self, token: &str) -> Result<DataAccessRequests> {
        self.get("/account/data-requests", token).await
    }

    /// `POST /api/account/data-requests` — create a data access request (step-up
    /// `sensitive-export` authorization; server returns `{ request }`).
    pub async fn create_data_access_request(
        &self,
        token: &str,
        categories: &[String],
    ) -> Result<DataAccessRequest> {
        if categories.is_empty()
            || categories.len() > ACCESS_REQUEST_CATEGORIES.len()
            || categories
                .iter()
                .any(|c| !ACCESS_REQUEST_CATEGORIES.contains(&c.as_str()))
        {
            return Err(ApiError::ExportInvalid(
                "data request: invalid categories".into(),
            ));
        }
        let v: Value = self
            .mutate_scoped(
                Method::POST,
                "/account/data-requests",
                token,
                serde_json::json!({ "categories": categories }),
                Some(EXPORT_STEP_UP_SCOPE),
            )
            .await?;
        let request = v
            .get("request")
            .cloned()
            .ok_or_else(|| ApiError::Decode("data request: missing request".into()))?;
        serde_json::from_value(request).map_err(|e| ApiError::Decode(format!("data request: {e}")))
    }

    /// `POST /api/step-up/password` — obtain (and cache, scoped to `token`) a short-lived
    /// step-up grant. The password is sent only to the server and never stored.
    pub async fn step_up_password(
        &self,
        token: &str,
        password: &str,
        scope: &str,
    ) -> Result<StepUpGrant> {
        if !STEP_UP_SCOPES.contains(&scope) {
            return Err(ApiError::ExportInvalid("unknown step-up scope".into()));
        }
        if password.is_empty() || password.len() > 128 {
            return Err(ApiError::ExportInvalid(
                "password must be 1..=128 bytes".into(),
            ));
        }
        let body = json!({ "password": password, "scope": scope });
        self.step_up(token, "/step-up/password", body, scope).await
    }

    /// The same for an account with two-factor sign-in, whose password alone proves too little: a
    /// code of the authenticator app, or a backup code, which is used up.
    pub async fn step_up_code(&self, token: &str, code: &str, scope: &str) -> Result<StepUpGrant> {
        let body = json!({ "code": code.trim(), "scope": scope });
        self.step_up(token, "/2fa/step-up", body, scope).await
    }

    async fn step_up(
        &self,
        token: &str,
        path: &str,
        body: Value,
        scope: &str,
    ) -> Result<StepUpGrant> {
        let v: Value = self
            .mutate_scoped(Method::POST, path, token, body, None)
            .await?;
        let grant = v
            .get("stepUp")
            .and_then(parse_step_up_grant)
            .ok_or_else(|| ApiError::Decode("step-up: missing grant".into()))?;
        if grant.scope != scope {
            return Err(ApiError::Decode("step-up: scope mismatch".into()));
        }
        self.store_step_up(
            token,
            &grant.scope,
            grant.token.clone(),
            grant.expires_at_ms,
        );
        Ok(grant)
    }

    /// `GET /api/account/export` — validate the full personal archive and return its summary.
    pub async fn portability_export(&self, token: &str) -> Result<PortabilityExport> {
        let bytes = self
            .get_bytes_limited(
                "/account/export",
                token,
                EXPORT_STEP_UP_SCOPE,
                MAX_PERSONAL_EXPORT_BYTES,
            )
            .await?;
        validate_personal_export(&bytes, None)
    }

    /// `GET /api/account/export` — full personal data archive (requires step-up).
    pub async fn portability_download(&self, token: &str) -> Result<Vec<u8>> {
        let bytes = self
            .get_bytes_limited(
                "/account/export",
                token,
                EXPORT_STEP_UP_SCOPE,
                MAX_PERSONAL_EXPORT_BYTES,
            )
            .await?;
        validate_personal_export(&bytes, None)?;
        Ok(bytes)
    }

    /// `GET /api/account/portable-export` — portable identity subset (requires step-up).
    pub async fn portable_identity_download(&self, token: &str) -> Result<Vec<u8>> {
        let bytes = self
            .get_bytes_limited(
                "/account/portable-export",
                token,
                EXPORT_STEP_UP_SCOPE,
                MAX_PORTABLE_IDENTITY_BYTES,
            )
            .await?;
        validate_portable_identity(&bytes)?;
        Ok(bytes)
    }

    /// `GET /api/servers/:serverId/portable-export` — owner-only community structure export.
    pub async fn server_portability_download(
        &self,
        token: &str,
        server_id: &str,
    ) -> Result<Vec<u8>> {
        let path = format!(
            "/servers/{}/portable-export",
            crate::rest::url_encode(server_id)
        );
        let bytes = self
            .get_bytes_limited(
                &path,
                token,
                EXPORT_STEP_UP_SCOPE,
                MAX_COMMUNITY_STRUCTURE_BYTES,
            )
            .await?;
        validate_community_structure(&bytes, server_id)?;
        Ok(bytes)
    }

    /// `GET /api/servers/:serverId/portable-export/attested-pair` — attested server export pair.
    pub async fn server_portability_attested_download(
        &self,
        token: &str,
        server_id: &str,
    ) -> Result<Vec<u8>> {
        let path = format!(
            "/servers/{}/portable-export/attested-pair",
            crate::rest::url_encode(server_id)
        );
        let bytes = self
            .get_bytes_limited(
                &path,
                token,
                EXPORT_STEP_UP_SCOPE,
                MAX_COMMUNITY_ATTESTED_PAIR_BYTES,
            )
            .await?;
        validate_community_attested_pair(&bytes, server_id)?;
        Ok(bytes)
    }

    /// `POST /api/discover/:serverId/join` — join a discoverable community server
    /// (authorization is applied server-side; 400 = already a member).
    pub async fn accept_invite(&self, token: &str, server_id: &str) -> Result<bool> {
        let path = format!("/discover/{}/join", crate::rest::url_encode(server_id));
        let v: serde_json::Value = self
            .mutate(Method::POST, &path, token, serde_json::json!({}))
            .await?;
        Ok(v.get("ok").and_then(|j| j.as_bool()).unwrap_or(false))
    }
}

/// Build the typed error for a 403 response: step-up refusals become
/// `ApiError::StepUpRequired`, everything else stays a plain HTTP error.
fn step_up_or_http_error(status: StatusCode, body: &str) -> ApiError {
    let parsed = serde_json::from_str::<Value>(body).ok();
    let code = parsed
        .as_ref()
        .and_then(|v| v.get("error"))
        .and_then(Value::as_str);
    if code == Some("STEP_UP_REQUIRED") {
        let scope = parsed
            .as_ref()
            .and_then(|v| v.get("scope"))
            .and_then(Value::as_str)
            .unwrap_or(EXPORT_STEP_UP_SCOPE)
            .to_string();
        let action = parsed
            .as_ref()
            .and_then(|v| v.get("action"))
            .and_then(Value::as_str)
            .unwrap_or("account.export")
            .to_string();
        return ApiError::StepUpRequired { action, scope };
    }
    ApiError::Http {
        status: status.as_u16(),
        body: body.chars().take(500).collect(),
    }
}

fn parse_step_up_grant(v: &Value) -> Option<StepUpGrant> {
    let scope = v.get("scope")?.as_str()?.to_string();
    let token = v.get("token")?.as_str()?.to_string();
    let expires_at_ms = v.get("expiresAt").and_then(Value::as_u64).or_else(|| {
        v.get("ttlMs")
            .and_then(Value::as_u64)
            .map(|ttl| Api::now_ms().saturating_add(ttl))
    })?;
    if token.is_empty() {
        return None;
    }
    Some(StepUpGrant {
        scope,
        token,
        expires_at_ms,
    })
}

/// ISO-8601 UTC timestamp with a date/time separator and a `Z` suffix
/// (e.g. `2026-01-02T03:04:05.000Z`).
fn is_iso8601_utc(s: &str) -> bool {
    s.len() >= 20
        && s.ends_with('Z')
        && s.as_bytes()[4] == b'-'
        && s.as_bytes()[7] == b'-'
        && s.as_bytes()[10] == b'T'
        && s.as_bytes()[13] == b':'
        && s.as_bytes()[16] == b':'
        && s.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 | 10 | 13 | 16 => true,
            _ => b.is_ascii_digit() || matches!(b, b'.' | b'Z'),
        })
}

fn parse_json_object(bytes: &[u8], what: &str) -> Result<Value> {
    let v: Value = serde_json::from_slice(bytes)
        .map_err(|e| ApiError::ExportInvalid(format!("{what}: not valid JSON ({e})")))?;
    if !v.is_object() {
        return Err(ApiError::ExportInvalid(format!(
            "{what}: expected a JSON object"
        )));
    }
    Ok(v)
}

fn require_format(v: &Value, what: &str, format: &str, version: u64) -> Result<()> {
    if v.get("format").and_then(Value::as_str) != Some(format) {
        return Err(ApiError::ExportInvalid(format!(
            "{what}: unexpected format"
        )));
    }
    if v.get("version").and_then(Value::as_u64) != Some(version) {
        return Err(ApiError::ExportInvalid(format!(
            "{what}: unsupported version"
        )));
    }
    Ok(())
}

fn id_list(data: &Value, key: &str) -> Vec<String> {
    data.get(key)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    item.as_str().map(str::to_string).or_else(|| {
                        item.get("id")
                            .or_else(|| item.get("_id"))
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Validate a `bridge-personal-export` v1 archive (`GET /api/account/export`) and derive
/// the UI summary. When `expected_user_id` is given, an archive for another account is
/// refused (account isolation).
pub fn validate_personal_export(
    bytes: &[u8],
    expected_user_id: Option<&str>,
) -> Result<PortabilityExport> {
    if bytes.len() > MAX_PERSONAL_EXPORT_BYTES {
        return Err(ApiError::ExportTooLarge {
            max_bytes: MAX_PERSONAL_EXPORT_BYTES,
        });
    }
    let v = parse_json_object(bytes, "personal export")?;
    require_format(&v, "personal export", "bridge-personal-export", 1)?;
    let generated_at = v
        .get("generatedAt")
        .and_then(Value::as_str)
        .filter(|s| is_iso8601_utc(s))
        .ok_or_else(|| ApiError::ExportInvalid("personal export: invalid generatedAt".into()))?
        .to_string();
    let user_id = v
        .get("userId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::ExportInvalid("personal export: missing userId".into()))?
        .to_string();
    if let Some(expected) = expected_user_id
        && expected != user_id
    {
        return Err(ApiError::ExportInvalid(
            "personal export: belongs to another account".into(),
        ));
    }
    let profile = v
        .get("profile")
        .filter(|p| p.is_object())
        .ok_or_else(|| ApiError::ExportInvalid("personal export: missing profile".into()))?;
    let username = profile
        .get("username")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::ExportInvalid("personal export: missing username".into()))?
        .to_string();
    let email = profile
        .get("email")
        .and_then(Value::as_str)
        .map(str::to_string);
    let data = v
        .get("data")
        .filter(|d| d.is_object())
        .ok_or_else(|| ApiError::ExportInvalid("personal export: missing data".into()))?;
    let messages_count = data
        .get("messages")
        .and_then(Value::as_array)
        .map(|a| a.len() as u64)
        .unwrap_or(0);
    let withheld = match v.get("notes").and_then(|n| n.get("withheld")) {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
        Some(Value::String(s)) if !s.is_empty() => vec![s.clone()],
        _ => vec![],
    };
    Ok(PortabilityExport {
        format: "bridge-personal-export".to_string(),
        version: 1,
        generated_at,
        user_id,
        username,
        email,
        servers: id_list(data, "ownedServers"),
        channels: id_list(data, "channels"),
        messages_count,
        withheld,
    })
}

/// Validate a `bridge-portable-identity` v1 export (`GET /api/account/portable-export`).
pub fn validate_portable_identity(bytes: &[u8]) -> Result<()> {
    if bytes.len() > MAX_PORTABLE_IDENTITY_BYTES {
        return Err(ApiError::ExportTooLarge {
            max_bytes: MAX_PORTABLE_IDENTITY_BYTES,
        });
    }
    let v = parse_json_object(bytes, "portable identity")?;
    require_format(&v, "portable identity", "bridge-portable-identity", 1)?;
    let exported_at = v
        .get("exportedAt")
        .and_then(Value::as_str)
        .filter(|s| is_iso8601_utc(s))
        .ok_or_else(|| ApiError::ExportInvalid("portable identity: invalid exportedAt".into()))?;
    let _ = exported_at;
    if !v.get("identity").is_some_and(Value::is_object) {
        return Err(ApiError::ExportInvalid(
            "portable identity: missing identity".into(),
        ));
    }
    let digest = v
        .get("integrity")
        .and_then(|i| i.get("digest"))
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::ExportInvalid("portable identity: missing integrity".into()))?;
    if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(ApiError::ExportInvalid(
            "portable identity: invalid digest".into(),
        ));
    }
    Ok(())
}

/// Validate a `bridge-portable-community-structure` v1 export for `server_id`.
pub fn validate_community_structure(bytes: &[u8], server_id: &str) -> Result<()> {
    if bytes.len() > MAX_COMMUNITY_STRUCTURE_BYTES {
        return Err(ApiError::ExportTooLarge {
            max_bytes: MAX_COMMUNITY_STRUCTURE_BYTES,
        });
    }
    let v = parse_json_object(bytes, "community structure")?;
    require_format(
        &v,
        "community structure",
        "bridge-portable-community-structure",
        1,
    )?;
    validate_structure_source(&v, server_id, "community structure")?;
    for key in ["categories", "roles", "channels"] {
        if !v.get(key).is_some_and(Value::is_array) {
            return Err(ApiError::ExportInvalid(format!(
                "community structure: missing {key}"
            )));
        }
    }
    if !v.get("integrity").is_some_and(Value::is_object) {
        return Err(ApiError::ExportInvalid(
            "community structure: missing integrity".into(),
        ));
    }
    Ok(())
}

fn validate_structure_source(v: &Value, server_id: &str, what: &str) -> Result<()> {
    let source = v
        .get("community")
        .and_then(|c| c.get("sourceServerId"))
        .and_then(Value::as_str);
    if source != Some(server_id) {
        return Err(ApiError::ExportInvalid(format!(
            "{what}: source server mismatch"
        )));
    }
    Ok(())
}

/// Validate a `bridge-community-attested-pair` v1 export for `server_id`: read-only
/// contract flags, nested structure/permissions formats, and an attestation object.
pub fn validate_community_attested_pair(bytes: &[u8], server_id: &str) -> Result<()> {
    if bytes.len() > MAX_COMMUNITY_ATTESTED_PAIR_BYTES {
        return Err(ApiError::ExportTooLarge {
            max_bytes: MAX_COMMUNITY_ATTESTED_PAIR_BYTES,
        });
    }
    let v = parse_json_object(bytes, "attested pair")?;
    if v.get("mode").and_then(Value::as_str) != Some("read-only") {
        return Err(ApiError::ExportInvalid(
            "attested pair: invalid mode".into(),
        ));
    }
    for key in [
        "importSupported",
        "writesPerformed",
        "mappingApproved",
        "approvalReusable",
        "remotelyVerifiedAtomicity",
    ] {
        if v.get(key).and_then(Value::as_bool) != Some(false) {
            return Err(ApiError::ExportInvalid(format!(
                "attested pair: {key} must be false"
            )));
        }
    }
    if v.get("sourceReadIsolation").and_then(Value::as_str) != Some("single-client-repeatable-read")
    {
        return Err(ApiError::ExportInvalid(
            "attested pair: invalid sourceReadIsolation".into(),
        ));
    }
    let structure = v
        .get("structure")
        .ok_or_else(|| ApiError::ExportInvalid("attested pair: missing structure".into()))?;
    require_format(
        structure,
        "attested pair structure",
        "bridge-portable-community-structure",
        1,
    )?;
    validate_structure_source(structure, server_id, "attested pair structure")?;
    let permissions = v
        .get("permissions")
        .ok_or_else(|| ApiError::ExportInvalid("attested pair: missing permissions".into()))?;
    require_format(
        permissions,
        "attested pair permissions",
        "bridge-portable-community-permissions",
        1,
    )?;
    if permissions.get("sourceServerId").and_then(Value::as_str) != Some(server_id) {
        return Err(ApiError::ExportInvalid(
            "attested pair: permissions source server mismatch".into(),
        ));
    }
    if !v.get("attestation").is_some_and(Value::is_object) {
        return Err(ApiError::ExportInvalid(
            "attested pair: missing attestation".into(),
        ));
    }
    Ok(())
}

pub(crate) fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn csrf_failure_detection_mirrors_web() {
        assert!(super::is_csrf_failure_body(
            r#"{"error":"Geçersiz CSRF token"}"#
        ));
        assert!(super::is_csrf_failure_body(
            r#"{"error":"csrf token expired"}"#
        ));
        assert!(!super::is_csrf_failure_body(r#"{"error":"Forbidden"}"#));
        assert!(!super::is_csrf_failure_body("not json"));
        assert!(!super::is_csrf_failure_body(r#"{"code":"NOPE"}"#));
    }

    #[test]
    fn cursor_is_percent_encoded() {
        assert_eq!(super::url_encode("eyJ0Ijo1fQ=="), "eyJ0Ijo1fQ%3D%3D");
        assert_eq!(super::url_encode("a+b/c"), "a%2Bb%2Fc");
    }

    #[test]
    fn personal_export_format_and_account_validation() {
        use serde_json::json;
        let good = serde_json::to_vec(&json!({
            "format": "bridge-personal-export",
            "version": 1,
            "generatedAt": "2026-12-19T00:00:00.000Z",
            "userId": "u1",
            "profile": { "username": "alice", "email": "a@example.com" },
            "data": {
                "messages": [{ "id": "m1" }, { "id": "m2" }],
                "ownedServers": ["s1", { "id": "s2" }],
                "channels": ["c1"]
            },
            "notes": { "withheld": ["email", "tokens"] }
        }))
        .unwrap();
        let summary = super::validate_personal_export(&good, Some("u1")).unwrap();
        assert_eq!(summary.format, "bridge-personal-export");
        assert_eq!(summary.version, 1);
        assert_eq!(summary.generated_at, "2026-12-19T00:00:00.000Z");
        assert_eq!(summary.user_id, "u1");
        assert_eq!(summary.username, "alice");
        assert_eq!(summary.email.as_deref(), Some("a@example.com"));
        assert_eq!(summary.messages_count, 2);
        assert_eq!(summary.servers, vec!["s1", "s2"]);
        assert_eq!(summary.channels, vec!["c1"]);
        assert_eq!(summary.withheld, vec!["email", "tokens"]);

        // Account isolation: an export embedding another userId is refused.
        let err = super::validate_personal_export(&good, Some("u2")).unwrap_err();
        assert!(matches!(err, super::ApiError::ExportInvalid(_)));

        // Format / version / schema / timestamp validation.
        for bad in [
            json!({ "format": "bridge-portable-identity", "version": 1 }),
            json!({ "format": "bridge-personal-export", "version": 2 }),
            json!({ "format": "bridge-personal-export", "version": 1, "userId": "u1", "profile": { "username": "alice" }, "data": {} }),
            json!({ "format": "bridge-personal-export", "version": 1, "generatedAt": "yesterday", "userId": "u1", "profile": { "username": "alice" }, "data": {} }),
            json!({ "format": "bridge-personal-export", "version": 1, "generatedAt": "2026-12-19T00:00:00.000Z", "userId": "", "profile": { "username": "alice" }, "data": {} }),
            json!({ "format": "bridge-personal-export", "version": 1, "generatedAt": "2026-12-19T00:00:00.000Z", "userId": "u1", "profile": {}, "data": {} }),
            json!({ "format": "bridge-personal-export", "version": 1, "generatedAt": "2026-12-19T00:00:00.000Z", "userId": "u1", "profile": { "username": "alice" }, "data": "nope" }),
        ] {
            let bytes = serde_json::to_vec(&bad).unwrap();
            assert!(
                super::validate_personal_export(&bytes, None).is_err(),
                "should reject {bad}"
            );
        }
        assert!(super::validate_personal_export(b"not json", None).is_err());
        assert!(super::validate_personal_export(b"[]", None).is_err());

        // Size cap: one byte over the 64 MiB limit is refused before parsing.
        let oversized = vec![b' '; super::MAX_PERSONAL_EXPORT_BYTES + 1];
        assert!(matches!(
            super::validate_personal_export(&oversized, None),
            Err(super::ApiError::ExportTooLarge { .. })
        ));
    }

    #[test]
    fn portable_identity_size_format_and_digest_validation() {
        use serde_json::json;
        let good = serde_json::to_vec(&json!({
            "format": "bridge-portable-identity",
            "version": 1,
            "exportedAt": "2026-12-19T00:00:00.000Z",
            "identity": { "username": "alice" },
            "integrity": {
                "algorithm": "sha256",
                "digest": "a".repeat(64)
            }
        }))
        .unwrap();
        assert!(super::validate_portable_identity(&good).is_ok());

        let short_digest = serde_json::to_vec(&json!({
            "format": "bridge-portable-identity",
            "version": 1,
            "exportedAt": "2026-12-19T00:00:00.000Z",
            "identity": {},
            "integrity": { "digest": "abc" }
        }))
        .unwrap();
        assert!(super::validate_portable_identity(&short_digest).is_err());

        let wrong_format = serde_json::to_vec(&json!({
            "format": "bridge-personal-export",
            "version": 1,
            "exportedAt": "2026-12-19T00:00:00.000Z",
            "identity": {},
            "integrity": { "digest": "a".repeat(64) }
        }))
        .unwrap();
        assert!(super::validate_portable_identity(&wrong_format).is_err());

        // Size cap: one byte over the 16 KiB limit is refused before parsing.
        let oversized = vec![b' '; super::MAX_PORTABLE_IDENTITY_BYTES + 1];
        assert!(matches!(
            super::validate_portable_identity(&oversized),
            Err(super::ApiError::ExportTooLarge { .. })
        ));
    }

    #[test]
    fn community_structure_and_attested_pair_validation() {
        use serde_json::json;
        let structure = serde_json::to_vec(&json!({
            "format": "bridge-portable-community-structure",
            "version": 1,
            "community": { "sourceServerId": "s1", "name": "Test" },
            "categories": [],
            "roles": [],
            "channels": [],
            "integrity": { "algorithm": "sha256", "digest": "a".repeat(64) },
            "portability": {}
        }))
        .unwrap();
        assert!(super::validate_community_structure(&structure, "s1").is_ok());
        // Server isolation: structure for s1 is refused when s2 was requested.
        assert!(super::validate_community_structure(&structure, "s2").is_err());
        // Oversize structure refused.
        let mut oversized = structure.clone();
        oversized.resize(super::MAX_COMMUNITY_STRUCTURE_BYTES + 1, b' ');
        assert!(matches!(
            super::validate_community_structure(&oversized, "s1"),
            Err(super::ApiError::ExportTooLarge { .. })
        ));

        let pair = serde_json::to_vec(&json!({
            "mode": "read-only",
            "importSupported": false,
            "writesPerformed": false,
            "mappingApproved": false,
            "approvalReusable": false,
            "sourceReadIsolation": "single-client-repeatable-read",
            "remotelyVerifiedAtomicity": false,
            "structure": {
                "format": "bridge-portable-community-structure",
                "version": 1,
                "community": { "sourceServerId": "s1" },
                "categories": [],
                "roles": [],
                "channels": [],
                "integrity": {}
            },
            "permissions": {
                "format": "bridge-portable-community-permissions",
                "version": 1,
                "sourceServerId": "s1",
                "channels": []
            },
            "attestation": { "nonce": "n1" }
        }))
        .unwrap();
        assert!(super::validate_community_attested_pair(&pair, "s1").is_ok());
        assert!(super::validate_community_attested_pair(&pair, "s2").is_err());

        let mut write_pair: serde_json::Value = serde_json::from_slice(&pair).unwrap();
        write_pair["writesPerformed"] = json!(true);
        let bytes = serde_json::to_vec(&write_pair).unwrap();
        assert!(super::validate_community_attested_pair(&bytes, "s1").is_err());

        let mut wrong_perm: serde_json::Value = serde_json::from_slice(&pair).unwrap();
        wrong_perm["permissions"]["sourceServerId"] = json!("s2");
        let bytes = serde_json::to_vec(&wrong_perm).unwrap();
        assert!(super::validate_community_attested_pair(&bytes, "s1").is_err());

        let mut oversized = pair.clone();
        oversized.resize(super::MAX_COMMUNITY_ATTESTED_PAIR_BYTES + 1, b' ');
        assert!(matches!(
            super::validate_community_attested_pair(&oversized, "s1"),
            Err(super::ApiError::ExportTooLarge { .. })
        ));
    }

    #[test]
    fn step_up_errors_and_grant_parsing() {
        let err = super::step_up_or_http_error(
            reqwest::StatusCode::FORBIDDEN,
            r#"{"error":"STEP_UP_REQUIRED","action":"account.export","scope":"sensitive-export"}"#,
        );
        assert!(matches!(
            err,
            super::ApiError::StepUpRequired { ref action, ref scope }
                if action == "account.export" && scope == "sensitive-export"
        ));
        let plain = super::step_up_or_http_error(
            reqwest::StatusCode::FORBIDDEN,
            r#"{"error":"Forbidden"}"#,
        );
        assert!(matches!(plain, super::ApiError::Http { status: 403, .. }));

        let grant = super::parse_step_up_grant(&serde_json::json!({
            "scope": "sensitive-export",
            "token": "tok",
            "expiresAt": 2_000_000u64
        }))
        .unwrap();
        assert_eq!(grant.scope, "sensitive-export");
        assert_eq!(grant.token, "tok");
        assert_eq!(grant.expires_at_ms, 2_000_000);
        assert!(
            super::parse_step_up_grant(&serde_json::json!({
                "scope": "sensitive-export",
                "token": ""
            }))
            .is_none()
        );
        // ttlMs fallback for servers that omit expiresAt.
        let ttl = super::parse_step_up_grant(&serde_json::json!({
            "scope": "sensitive-export",
            "token": "tok",
            "ttlMs": 60_000u64
        }))
        .unwrap();
        assert!(ttl.expires_at_ms > super::Api::now_ms());
    }
}

/// JSON as JavaScript writes it, with each `\uD800`–`\uDFFF` escape that is not one half of a pair written as
/// `\uFFFD`, so that serde reads it; every other byte stays as it was.
pub fn mend_lone_surrogates(json: &str) -> std::borrow::Cow<'_, str> {
    if !json.contains("\\u") {
        return std::borrow::Cow::Borrowed(json);
    }
    let bytes = json.as_bytes();
    let hex = |at: usize| -> Option<u16> {
        let digits = json.get(at..at + 4)?;
        digits
            .bytes()
            .all(|b| b.is_ascii_hexdigit())
            .then(|| u16::from_str_radix(digits, 16).ok())
            .flatten()
    };
    // The unit of an escape `\\uXXXX` starting at `at`, if there is one.
    let escape = |at: usize| -> Option<u16> {
        (bytes.get(at) == Some(&b'\\') && bytes.get(at + 1) == Some(&b'u'))
            .then(|| hex(at + 2))
            .flatten()
    };
    let mut out = String::with_capacity(json.len());
    let mut i = 0;
    let mut changed = false;
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            let next = json[i..].chars().next().expect("inside the text");
            out.push(next);
            i += next.len_utf8();
            continue;
        }
        let Some(unit) = escape(i) else {
            // Another escape: it and the character it escapes stay as they are.
            out.push('\\');
            if let Some(next) = json[i + 1..].chars().next() {
                out.push(next);
                i += 1 + next.len_utf8();
            } else {
                i += 1;
            }
            continue;
        };
        let high = (0xD800..0xDC00).contains(&unit);
        let low = (0xDC00..0xE000).contains(&unit);
        if high && escape(i + 6).is_some_and(|u| (0xDC00..0xE000).contains(&u)) {
            out.push_str(&json[i..i + 12]);
            i += 12;
        } else if high || low {
            out.push_str("\\ufffd");
            changed = true;
            i += 6;
        } else {
            out.push_str(&json[i..i + 6]);
            i += 6;
        }
    }
    if changed {
        std::borrow::Cow::Owned(out)
    } else {
        std::borrow::Cow::Borrowed(json)
    }
}

#[cfg(test)]
mod mend_tests {
    use super::mend_lone_surrogates;

    #[test]
    fn only_a_lone_half_is_mended() {
        let whole = r#"{"s":"a\ud83d\ude00b","t":"\\ud83d","q":"\""}"#;
        assert_eq!(mend_lone_surrogates(whole), whole);
        let lone = r#"["\ud83dx","\ude00","é\ud83d"]"#;
        let mended = mend_lone_surrogates(lone);
        assert_eq!(mended, r#"["\ufffdx","\ufffd","é\ufffd"]"#);
        let v: Vec<String> = serde_json::from_str(&mended).unwrap();
        assert_eq!(v, ["\u{fffd}x", "\u{fffd}", "é\u{fffd}"]);
    }
}
