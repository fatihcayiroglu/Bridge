//! Hermetic REST tests: `Api` against an in-process HTTP/1.1 stub on 127.0.0.1. They pin the wire
//! behaviour moved from bridge-api (headers, `/api/refresh` cookie scoping, CSRF on mutations,
//! `prevCursor` paging, error mapping). The live suite (`tests/live_server.rs`) checks the same
//! flows against the real server.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use bridge_net::{
    Api, ApiError, ChannelList, ChannelPlace, ChannelRule, ChannelSetting, EVERYONE, LoginOutcome,
    Runtime, USER_AGENT, random_id,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

#[derive(Debug, Clone)]
struct Request {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    body: Value,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }
    fn bearer(&self) -> &str {
        self.header("authorization")
            .and_then(|value| value.strip_prefix("Bearer "))
            .unwrap_or("")
    }
}

type Reply = (u16, Vec<(&'static str, String)>, String);

fn ok(body: Value) -> Reply {
    (200, vec![], body.to_string())
}

fn stub_role() -> Value {
    json!({"_id": "r1", "serverId": "s1", "name": "Denetçi", "color": "#5865f2",
        "permissions": 1, "position": 1, "displayOnProfile": true, "createdAt": 1})
}

/// The stub server's routes: a small model of the Bridge endpoints the client calls.
fn route(request: &Request) -> Reply {
    let path = request.target.split('?').next().unwrap();
    let csrf_ok = request.header("x-csrf-token") == Some("csrf-1");
    match (request.method.as_str(), path) {
        ("POST", "/api/v1/login") => match request.body["username"].as_str().unwrap() {
            "twofa" => (
                202,
                vec![],
                json!({"requiresTwoFactor": true, "tempToken": "tmp-1"}).to_string(),
            ),
            "twofa-flag" => ok(json!({"requiresTwoFactor": true})),
            "no-token" => ok(json!({"user": {"_id": "u1"}})),
            "bad-user" => ok(json!({"token": "t", "user": {"name": "no id"}})),
            "wrong" => (401, vec![], "é".repeat(600)),
            _ => (
                200,
                vec![(
                    "Set-Cookie",
                    "bridge_refresh=r1; Path=/api/refresh; HttpOnly".to_string(),
                )],
                json!({"token": "acc-1", "user": {"_id": "u1", "username": "ayse"}}).to_string(),
            ),
        },
        // Like /login: no bearer token, so the server's CSRF check does not apply.
        ("POST", "/api/v1/2fa/check") => {
            let err = |status, msg: &str| (status, vec![], json!({ "error": msg }).to_string());
            match (
                request.body["tempToken"].as_str(),
                request.body["code"].as_str(),
            ) {
                (Some("tmp-1"), Some("123456")) => (
                    200,
                    vec![(
                        "Set-Cookie",
                        "bridge_refresh=r1; Path=/api/refresh; HttpOnly".to_string(),
                    )],
                    json!({"ok": true, "token": "acc-2fa", "user": {"_id": "u7", "username": "iki"}})
                        .to_string(),
                ),
                (Some("tmp-1"), Some("000000")) => err(401, "Invalid 2FA code"),
                (Some("tmp-1"), Some("111111")) => err(401, "TOTP code was already used"),
                (Some("tmp-1"), Some("222222")) => err(429, "Too many attempts"),
                (Some("used"), _) => err(401, "Two-factor challenge already used or expired"),
                _ => err(401, "Invalid or expired two-factor challenge"),
            }
        }
        ("POST", "/api/v1/register") => ok(json!({
            "token": "acc-r",
            "user": {"_id": "u9", "username": request.body["username"], "displayName": request.body["displayName"]},
        })),
        ("POST", "/api/refresh") => match request.header("cookie") {
            Some(cookie) if cookie.contains("bridge_refresh=kept-1") => (
                200,
                vec![(
                    "Set-Cookie",
                    "bridge_refresh=kept-2; Path=/api/refresh; HttpOnly".to_string(),
                )],
                json!({"token": "acc-k"}).to_string(),
            ),
            Some(cookie) if cookie.contains("bridge_refresh=dead") => (401, vec![], "{}".into()),
            Some(cookie) if cookie.contains("bridge_refresh=r1") => ok(json!({"token": "acc-2"})),
            Some(_) => ok(json!({"ok": true})),
            None => (401, vec![], "no refresh cookie".to_string()),
        },
        // The first token has ended.
        ("GET", "/api/v1/dm" | "/api/v1/account/export") if request.bearer() == "acc-1" => {
            (401, vec![], json!({"error": "Unauthorized"}).to_string())
        }
        ("GET", "/api/v1/dm") => ok(json!([])),
        ("POST", "/api/refresh/logout") => ok(json!({"ok": true})),
        ("GET", "/api/v1/me") => match request.bearer() {
            "direct" => ok(json!({"_id": "u2", "username": "direct"})),
            "bad" => ok(json!({"user": {"username": "no id"}})),
            _ => ok(json!({"user": {"_id": "u1", "username": "ayse"}})),
        },
        ("GET", "/api/v1/csrf-token") => match request.bearer() {
            "alt" => ok(json!({"csrfToken": "csrf-2"})),
            "none" => ok(json!({})),
            _ => ok(json!({"token": "csrf-1"})),
        },
        ("GET", "/api/v1/servers") => match request.bearer() {
            "garbage" => (200, vec![], "<html>".to_string()),
            _ => ok(json!([{"_id": "s1", "name": "Sunucu"}])),
        },
        ("GET", "/api/v1/servers/s1/channels") => ok(json!({"channels": [
            {"_id": "c2", "name": "ikinci", "position": 2},
            {"_id": "c1", "name": "birinci", "position": 1},
        ]})),
        ("GET", "/api/v1/servers/s2/channels") => {
            ok(json!([{"_id": "c3", "name": "tek", "type": "voice"}]))
        }
        ("GET", "/api/v1/servers/s1/categories") => ok(json!([
            {"_id": "k2", "name": "OYUN", "position": 1}, {"_id": "k1", "name": "İŞ", "position": 0},
        ])),
        ("GET", "/api/v1/servers/s1/channels/c1/permissions") => ok(json!({
            "overrides": [{"_id": "o1", "roleId": "__everyone__", "allow": 0, "deny": 256}],
            "roles": [stub_role()],
        })),
        (
            "POST" | "PATCH" | "PUT" | "DELETE",
            "/api/v1/servers/s1/channels/arrange"
            | "/api/v1/servers/s1/categories"
            | "/api/v1/servers/s1/categories/k1"
            | "/api/v1/servers/s1/categories/reorder"
            | "/api/v1/servers/s1/channels/c1/permissions/r1",
        ) if csrf_ok => ok(json!({"ok": true})),
        ("GET", "/api/v1/servers/s3/channels") => ok(json!({"channels": [{"name": "no id"}]})),
        ("GET", "/api/v1/channels/c1/messages") => ok(json!({
            "messages": [
                {"_id": "m1", "channelId": "c1", "content": "eski", "createdAt": 1},
                {"_id": "m2", "channelId": "c1", "content": "yeni", "createdAt": 2},
            ],
            "hasMore": true, "prevCursor": "older-1", "nextCursor": null,
        })),
        ("GET", "/api/v1/channels/empty/messages") => ok(json!({"messages": []})),
        ("POST", _) if !csrf_ok => (403, vec![], "csrf".to_string()),
        ("POST", "/api/v1/servers") => ok(json!({"_id": "s9", "name": request.body["name"]})),
        ("POST", "/api/v1/servers/s1/channels") => ok(json!({
            "_id": "c9", "name": request.body["name"], "type": request.body["type"],
        })),
        ("POST", "/api/v1/servers/invites") => match request.body["serverId"].as_str() {
            Some("s1") => ok(json!({"code": "inv-1"})),
            _ => ok(json!({})),
        },
        ("POST", "/api/v1/servers/invites/inv-1/use") => (200, vec![], String::new()),
        // As server/routes/{roles,automod,discover}.ts answer.
        ("GET", "/api/v1/servers/s1/roles") => ok(json!([stub_role()])),
        ("POST", "/api/v1/servers/s1/members/u2/roles") => match request.body["roleId"].as_str() {
            Some(role) => ok(json!({ "roles": [role] })),
            None => (400, vec![], "roleId required".to_string()),
        },
        ("DELETE", "/api/v1/servers/s1/members/u2/roles/r1") => ok(json!({"roles": []})),
        ("PATCH", "/api/v1/servers/s1/roles/r1") => {
            let body = request.body.as_object().unwrap();
            match body.values().any(Value::is_null) {
                true => (400, vec![], "Role name must be a string".to_string()),
                false => ok(stub_role()),
            }
        }
        ("GET", "/api/v1/servers/s1/members/u2/roles") => ok(json!([
            {"_id": "r1", "name": "Denetçi", "color": "#5865f2", "position": 1},
        ])),
        ("GET", "/api/v1/servers/s1/automod") => ok(json!([{
            "_id": "a1", "serverId": "s1", "type": "blocked_words", "enabled": true,
            "config": {"action": "delete", "words": ["x"]}, "createdBy": "u1",
            "createdAt": 1, "updatedAt": 2,
        }])),
        ("GET", "/api/v1/discover") => ok(json!([{
            "_id": "s1", "name": "Sunucu", "icon": null, "iconUrl": null, "bannerUrl": null,
            "description": "", "tags": [], "category": "gaming", "memberCount": 3,
            "onlineCount": 1, "channelCount": 2, "createdAt": 1, "featured": false,
            "featuredAt": null,
        }])),
        ("GET", "/api/v1/threads/channel/f1") => (
            200,
            vec![("X-Bridge-Forum-Can-Manage", "1".into())],
            json!([{"_id": "t1", "channelId": "f1", "serverId": "s1", "name": "Öneri",
                "parentMessageId": null, "firstMessage": "ilk", "tags": ["a"], "pinned": 1,
                "locked": 0, "messageCount": 2, "createdAt": 1, "lastMessageAt": 9}])
            .to_string(),
        ),
        ("POST", "/api/v1/threads") if csrf_ok && request.body.get("channelId").is_some() => (
            201,
            vec![],
            json!({"thread": {"_id": "t2", "channelId": "f1", "name": "Yeni", "tags": "[\"a\"]"}})
                .to_string(),
        ),
        ("PATCH", "/api/v1/threads/t1/pin" | "/api/v1/threads/t1/lock") if csrf_ok => {
            ok(json!({"ok": true}))
        }
        ("GET", "/api/v1/servers/s1/tournaments") => ok(json!({"manages": true,
            "tournaments": [{"id": "t1", "name": "Cup", "game": "mini-golf", "places": 4,
                "state": "running", "createdBy": "u1", "createdAt": 1, "startedAt": 2,
                "endedAt": null, "winnerId": null,
                "players": [{"userId": "u1", "name": "Ada", "inIt": true}],
                "pairings": [{"round": 0, "slot": 0, "a": "u1", "b": null, "winner": "u1",
                    "state": "done"}]}]})),
        ("POST", "/api/v1/servers/s1/tournaments") if csrf_ok => ok(
            json!({"id": "t2", "name": "Cup", "game": "mini-golf", "places": 8,
                "state": "open", "winnerId": null, "players": [], "pairings": []}),
        ),
        ("POST", "/api/v1/servers/s1/tournaments/t1/start")
        | ("POST", "/api/v1/servers/s1/tournaments/t1/players")
        | ("DELETE", "/api/v1/servers/s1/tournaments/t1/players/u1")
        | ("DELETE", "/api/v1/servers/s1/tournaments/t1")
            if csrf_ok =>
        {
            ok(json!({"ok": true}))
        }
        ("GET", "/api/v1/channels/c1/polls") => ok(json!([{"_id": "p1", "channelId": "c1",
            "serverId": "s1", "createdBy": "u1", "question": "Ne zaman?", "multiSelect": true,
            "allowVoteChange": false, "expiresAt": 9, "closed": false, "createdAt": 1,
            "options": [{"id": "0", "text": "Bugün", "voteCount": 2, "votedByMe": true},
                {"id": "1", "text": "Yarın", "voteCount": 0, "votedByMe": false}]}])),
        ("POST", "/api/v1/channels/c1/polls") if csrf_ok => ok(json!({"_id": "p2",
            "question": "?", "options": [], "expiresAt": null})),
        ("POST" | "DELETE", "/api/v1/polls/p1/vote")
        | ("POST", "/api/v1/polls/p1/close")
        | ("DELETE", "/api/v1/polls/p1")
        | ("DELETE", "/api/v1/scheduled/m1")
            if csrf_ok =>
        {
            ok(json!({"ok": true}))
        }
        ("GET", "/api/v1/rtc/ice-config") => ok(json!({"iceTransportPolicy": "relay",
            "iceServers": [{"urls": "stun:a:1"},
                {"urls": ["turn:b:2", "turns:b:3"], "username": "u", "credential": "gizli"}]})),
        ("PATCH", "/api/v1/servers/s1") if csrf_ok => ok(json!({"_id": "s1", "name": "Yeni"})),
        ("PATCH", "/api/v1/servers/s1/channels/c1") if csrf_ok => {
            ok(json!({"id": "c1", "name": "sohbet", "topic": "her şey"}))
        }
        ("DELETE", "/api/v1/servers/s1/channels/c1") => (
            403,
            vec![],
            json!({"error": "STEP_UP_REQUIRED",
                "action": "channel.delete", "scope": "destructive-admin"})
            .to_string(),
        ),
        ("PATCH", "/api/v1/me") if csrf_ok => {
            ok(json!({"_id": "u1", "username": "ben", "displayName": "Ben", "dmPrivacy": "none"}))
        }
        ("GET", "/api/v1/account/look") if request.bearer() == "none" => {
            ok(json!({"revision": 0, "look": null}))
        }
        ("GET", "/api/v1/account/look") => ok(json!({"revision": 3, "look": {"name": "Gece"}})),
        ("PUT", "/api/v1/account/look") if csrf_ok => match request.body["revision"].as_u64() {
            Some(3) => ok(json!({"revision": 4})),
            Some(9) => ok(json!({"ok": true})),
            _ => (
                409,
                vec![],
                json!({"error": "LOOK_CHANGED", "revision": 3}).to_string(),
            ),
        },
        ("DELETE", "/api/v1/account/look") if csrf_ok => ok(json!({"ok": true})),
        ("POST", "/api/v1/servers/s%2F1/leave") if csrf_ok => ok(json!({"ok": true})),
        ("GET", "/api/v1/scheduled") => ok(json!([{"_id": "m1", "channelId": "c1",
            "serverId": "s1", "content": "günaydın", "sendAt": 5, "sent": false}])),
        ("POST", "/api/v1/scheduled") if csrf_ok => ok(json!({"_id": "m2"})),
        ("GET", "/api/v1/friends") => {
            ok(json!([{"_id": "u2", "username": "zeynep", "displayName": "Zeynep"}]))
        }
        ("GET", "/api/v1/friends/pending") => {
            ok(json!([{"_id": "f1", "userId": "u3", "friendId": "u1",
            "status": "pending", "sender": {"_id": "u3", "username": "can"}}]))
        }
        ("GET", "/api/v1/friends/blocks") => {
            ok(json!({"blocks": [{"userId": "u9", "createdAt": 1, "user": null}]}))
        }
        ("GET", "/api/v1/servers/s1/me/permissions") => ok(json!({"permissions": 1u64 << 30})),
        ("GET", "/api/v1/channels/c1/pins") => {
            ok(json!([{"_id": "m1", "channelId": "c1", "content": "duyuru", "pinned": true}]))
        }
        ("GET", "/api/v1/saved") => ok(json!({"count": 3, "items": [
            {"id": "v1", "savedAt": 1, "unavailable": false, "remindAt": 9, "remindedAt": null, "preview": "selam",
             "sender": {"_id": "u2", "displayName": "Zeynep"},
             "destination": {"type": "dm", "messageId": "d1", "dmId": "u1_u2", "user": {"_id": "u2", "username": "zeynep"}}},
            {"id": "v2", "destination": {"type": "later"}},
            {"id": "v3", "savedAt": 1, "unavailable": true, "remindAt": null, "remindedAt": 7},
        ]})),
        ("POST", "/api/v1/saved") if csrf_ok => (
            201,
            vec![],
            json!({"id": "v1", "saved": true, "created": true}).to_string(),
        ),
        ("DELETE", "/api/v1/saved/v1") if csrf_ok => (204, vec![], String::new()),
        ("PUT", "/api/v1/saved/v1/reminder")
        | ("POST", "/api/v1/friends/request" | "/api/v1/friends/f%2F1/decline")
            if csrf_ok =>
        {
            ok(json!({"ok": true}))
        }
        _ => (404, vec![], format!("no route {path}")),
    }
}

/// A server that closes the connection instead of answering, as one does with an idle connection.
#[tokio::test]
async fn a_read_survives_a_connection_that_breaks_before_the_answer() {
    async fn asked(stream: &mut BufReader<tokio::net::TcpStream>) -> String {
        let mut first = String::new();
        stream.read_line(&mut first).await.unwrap();
        let mut line = String::new();
        while line != "\r\n" {
            line.clear();
            stream.read_line(&mut line).await.unwrap();
        }
        first
    }
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = Api::new(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
    let server = tokio::spawn(async move {
        let mut seen = Vec::new();
        for answer in [false, true, false, false, false] {
            let (stream, _) = listener.accept().await.unwrap();
            let mut stream = BufReader::new(stream);
            seen.push(asked(&mut stream).await);
            if answer {
                let text = "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\n[]";
                stream.write_all(text.as_bytes()).await.unwrap();
            }
        }
        seen
    });
    assert!(api.servers("t").await.unwrap().is_empty());
    // Once more, not for ever; and what changes something is never sent twice.
    let failed = |e| matches!(e, ApiError::Transport(_));
    assert!(failed(api.servers("t").await.unwrap_err()));
    assert!(failed(api.login("anna", "secret").await.unwrap_err()));
    let seen = server.await.unwrap();
    let methods: Vec<_> = seen.iter().map(|l| l.split(' ').next().unwrap()).collect();
    assert_eq!(methods, ["GET", "GET", "GET", "GET", "POST"]);
}

/// Serve `route` on a fresh port; every request is recorded.
async fn stub() -> (String, Arc<Mutex<Vec<Request>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let log = Arc::new(Mutex::new(Vec::new()));
    let seen = log.clone();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let seen = seen.clone();
            tokio::spawn(async move {
                let (read, mut write) = stream.into_split();
                let mut read = BufReader::new(read);
                loop {
                    let mut line = String::new();
                    if read.read_line(&mut line).await.unwrap_or(0) == 0 {
                        return;
                    }
                    let mut parts = line.split_whitespace();
                    let method = parts.next().unwrap().to_string();
                    let target = parts.next().unwrap().to_string();
                    let mut headers = HashMap::new();
                    loop {
                        let mut header = String::new();
                        read.read_line(&mut header).await.unwrap();
                        let header = header.trim_end();
                        if header.is_empty() {
                            break;
                        }
                        let (name, value) = header.split_once(':').unwrap();
                        headers.insert(name.to_ascii_lowercase(), value.trim().to_string());
                    }
                    let length: usize = headers
                        .get("content-length")
                        .map_or(0, |value| value.parse().unwrap());
                    let mut body = vec![0; length];
                    read.read_exact(&mut body).await.unwrap();
                    let request = Request {
                        method,
                        target,
                        headers,
                        body: serde_json::from_slice(&body).unwrap_or(Value::Null),
                    };
                    let (status, extra, body) = route(&request);
                    seen.lock().unwrap().push(request);
                    let mut response = format!(
                        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
                        body.len()
                    );
                    for (name, value) in extra {
                        response.push_str(&format!("{name}: {value}\r\n"));
                    }
                    response.push_str("\r\n");
                    response.push_str(&body);
                    if write.write_all(response.as_bytes()).await.is_err() {
                        return;
                    }
                }
            });
        }
    });
    (base, log)
}

fn requests_to(log: &Mutex<Vec<Request>>, path: &str) -> Vec<Request> {
    log.lock()
        .unwrap()
        .iter()
        .filter(|request| request.target.split('?').next() == Some(path))
        .cloned()
        .collect()
}

#[tokio::test]
async fn login_sends_honest_headers_and_the_refresh_cookie_only_to_its_path() {
    let (base, log) = stub().await;
    let api = Api::new(&format!("{base}/")).unwrap();
    assert_eq!(api.base(), base, "a trailing slash is trimmed");
    let LoginOutcome::Authenticated(session) = api.login("ayse", "parola").await.unwrap() else {
        panic!("expected a session");
    };
    assert_eq!(
        (session.token.as_str(), session.user.id.as_str()),
        ("acc-1", "u1")
    );
    let login = &requests_to(&log, "/api/v1/login")[0];
    assert_eq!(login.header("user-agent"), Some(USER_AGENT));
    let system = std::env::consts::OS;
    let expected = format!("BridgeDesktop-GPUI/0.1.0 (native; {system}; +prototype)");
    assert_eq!(USER_AGENT, expected);
    assert_eq!(
        login.header("accept"),
        Some("application/json, text/plain, */*")
    );
    assert_eq!(
        login.header("accept-language"),
        Some("tr-TR,tr;q=0.9,en;q=0.8")
    );
    assert!(login.header("accept-encoding").unwrap().contains("gzip"));
    assert_eq!(login.header("content-type"), Some("application/json"));
    assert_eq!(
        login.body,
        json!({"username": "ayse", "password": "parola"})
    );
    assert!(login.header("authorization").is_none());

    let me = api.me("acc-1").await.unwrap();
    assert_eq!(me.username, "ayse");
    let me_request = &requests_to(&log, "/api/v1/me")[0];
    assert_eq!(me_request.header("authorization"), Some("Bearer acc-1"));
    assert!(
        me_request.header("cookie").is_none(),
        "the refresh cookie is scoped to /api/refresh"
    );
    assert_eq!(api.refresh().await.unwrap(), "acc-2");
    let refresh = &requests_to(&log, "/api/refresh")[0];
    assert!(refresh.header("authorization").is_none());
    assert_eq!(refresh.body, json!({}));

    // Without the cookie the server refuses the refresh.
    let fresh = Api::new(&base).unwrap();
    let error = fresh.refresh().await.unwrap_err();
    assert_eq!(error.status(), Some(401));
    assert!(matches!(&error, ApiError::Http { body, .. } if body == "no refresh cookie"));
}

#[tokio::test]
async fn a_token_that_ended_is_replaced_once_for_everybody_who_waits() {
    let (base, log) = stub().await;
    let api = Api::new(&base).unwrap();
    api.login("ayse", "parola").await.unwrap();
    let (one, two) = tokio::join!(api.dm_list("acc-1"), api.dm_list("acc-1"));
    assert!(one.unwrap().is_empty() && two.unwrap().is_empty());
    assert_eq!(requests_to(&log, "/api/refresh").len(), 1);
    api.dm_list("acc-1").await.unwrap();
    let bearers = |path| -> Vec<String> {
        let sent = requests_to(&log, path);
        sent.iter().map(|r| r.bearer().to_string()).collect()
    };
    assert_eq!(bearers("/api/v1/dm").last().unwrap(), "acc-2");
    assert_eq!(bearers("/api/refresh"), [""]);

    api.sign_out("acc-1").await.unwrap();
    let logout = &requests_to(&log, "/api/refresh/logout")[0];
    assert!(logout.header("cookie").unwrap().contains("bridge_refresh"));
    let after = api.fresh("acc-1").await;
    assert!(matches!(after, Err(ApiError::SessionEnded)));

    // A sign-in without the cookie cannot go on.
    let other = Api::new(&base).unwrap();
    let ended = other.dm_list("acc-1").await;
    assert!(matches!(ended, Err(ApiError::SessionEnded)), "{ended:?}");
}

#[tokio::test]
async fn login_variants_and_errors_map_to_typed_outcomes() {
    let (base, _) = stub().await;
    let api = Api::new(&base).unwrap();
    match api.login("twofa", "p").await.unwrap() {
        LoginOutcome::TwoFactorRequired { temp_token } => assert_eq!(temp_token, "tmp-1"),
        other => panic!("{other:?}"),
    }
    match api.login("twofa-flag", "p").await.unwrap() {
        LoginOutcome::TwoFactorRequired { temp_token } => assert_eq!(temp_token, ""),
        other => panic!("{other:?}"),
    }
    let decode = |error: ApiError| match error {
        ApiError::Decode(message) => message,
        other => panic!("{other:?}"),
    };
    assert_eq!(
        decode(api.login("no-token", "p").await.unwrap_err()),
        "no token"
    );
    assert!(decode(api.login("bad-user", "p").await.unwrap_err()).starts_with("user: "));
    let error = api.login("wrong", "p").await.unwrap_err();
    assert_eq!(error.status(), Some(401));
    match &error {
        ApiError::Http { body, .. } => assert_eq!(body.chars().count(), 500, "bounded by chars"),
        other => panic!("{other:?}"),
    }
    assert!(error.to_string().starts_with("http 401: é"));

    let session = api.register("yeni", "Parola-1", "Çağrı").await.unwrap();
    assert_eq!(
        (session.token.as_str(), session.user.display_name.as_str()),
        ("acc-r", "Çağrı")
    );

    assert_eq!(api.me("direct").await.unwrap().id, "u2");
    assert!(decode(api.me("bad").await.unwrap_err()).starts_with("me: "));
    let garbage = decode(api.servers("garbage").await.unwrap_err());
    assert!(
        garbage.starts_with("/api/v1/servers: ") && garbage.ends_with("<html>"),
        "{garbage}"
    );

    let unreachable = Api::new("http://127.0.0.1:1").unwrap();
    let error = unreachable.servers("t").await.unwrap_err();
    assert!(matches!(error, ApiError::Transport(_)), "{error:?}");
    assert_eq!(error.status(), None);
}

#[tokio::test]
async fn mutations_fetch_a_csrf_token_and_listings_decode_server_shapes() {
    let (base, log) = stub().await;
    let api = Api::new(&base).unwrap();
    assert_eq!(api.csrf_token("acc-1").await.unwrap(), "csrf-1");
    assert_eq!(api.csrf_token("alt").await.unwrap(), "csrf-2");
    assert!(matches!(
        api.csrf_token("none").await.unwrap_err(),
        ApiError::Decode(message) if message == "csrf-token: no token"
    ));

    let server = api.create_server("acc-1", "Yeni").await.unwrap();
    assert_eq!((server.id.as_str(), server.name.as_str()), ("s9", "Yeni"));
    let create = &requests_to(&log, "/api/v1/servers")
        .into_iter()
        .find(|request| request.method == "POST")
        .unwrap();
    assert_eq!(create.header("x-csrf-token"), Some("csrf-1"));
    assert_eq!(create.header("authorization"), Some("Bearer acc-1"));
    // A CSRF token from another session is refused by the server.
    assert_eq!(
        api.create_server("alt", "x").await.unwrap_err().status(),
        Some(403)
    );

    let text = api.create_channel("acc-1", "s1", "genel").await.unwrap();
    assert_eq!(text.kind, "text");
    assert!(text.is_text());
    let voice = api
        .create_channel_of_kind("acc-1", "s1", "ses", "voice")
        .await
        .unwrap();
    assert_eq!(voice.kind, "voice");
    assert!(!voice.is_text());
    assert_eq!(api.create_invite("acc-1", "s1").await.unwrap(), "inv-1");
    assert!(matches!(
        api.create_invite("acc-1", "nocode").await.unwrap_err(),
        ApiError::Decode(message) if message == "invite: no code"
    ));
    assert_eq!(api.use_invite("acc-1", "inv-1").await.unwrap(), Value::Null);

    let servers = api.servers("acc-1").await.unwrap();
    assert_eq!(servers[0].name, "Sunucu");
    let channels = api.channels("acc-1", "s1").await.unwrap();
    let ids: Vec<_> = channels.iter().map(|channel| channel.id.as_str()).collect();
    assert_eq!(ids, ["c1", "c2"], "sorted by position");
    assert_eq!(api.channels("acc-1", "s2").await.unwrap()[0].kind, "voice");
    assert!(matches!(
        api.channels("acc-1", "s3").await.unwrap_err(),
        ApiError::Decode(message) if message.starts_with("channels: ")
    ));
}

#[tokio::test]
async fn message_pages_clamp_the_limit_and_encode_the_prev_cursor() {
    let (base, log) = stub().await;
    let api = Api::new(&base).unwrap();
    let page = api.messages("acc-1", "c1", 0, None).await.unwrap();
    assert!(page.has_more);
    assert_eq!(page.older_cursor(), Some("older-1"));
    let older = api
        .messages("acc-1", "c1", 500, page.older_cursor())
        .await
        .unwrap();
    assert_eq!(older.messages.len(), 2);
    api.messages("acc-1", "c1", 50, Some("a+b/c=ç"))
        .await
        .unwrap();
    let targets: Vec<String> = requests_to(&log, "/api/v1/channels/c1/messages")
        .into_iter()
        .map(|request| request.target)
        .collect();
    assert_eq!(
        targets,
        [
            "/api/v1/channels/c1/messages?limit=1",
            "/api/v1/channels/c1/messages?limit=100&cursor=older-1",
            "/api/v1/channels/c1/messages?limit=50&cursor=a%2Bb%2Fc%3D%C3%A7",
        ]
    );
    let last = api.last_message("acc-1", "c1").await.unwrap().unwrap();
    assert_eq!(last.content, "yeni");
    assert!(api.last_message("acc-1", "empty").await.unwrap().is_none());
}

#[test]
fn the_network_runtime_runs_futures_for_non_tokio_shells() {
    let runtime = Runtime::new().unwrap();
    let task = runtime.spawn(async { 40 + 2 });
    assert_eq!(runtime.handle().block_on(task).unwrap(), 42);
    assert_eq!(format!("{runtime:?}"), "Runtime { .. }");
    let id = random_id("gpui");
    assert_eq!(id.len(), "gpui-".len() + 32);
    assert!(id.starts_with("gpui-"));
    assert!(id[5..].bytes().all(|byte| byte.is_ascii_hexdigit()));
    assert_ne!(random_id("gpui"), id);
}

#[tokio::test]
async fn two_factor_check_completes_the_sign_in_with_the_challenge_only() {
    let (base, log) = stub().await;
    let api = Api::new(&base).unwrap();
    let LoginOutcome::TwoFactorRequired { temp_token } = api.login("twofa", "p").await.unwrap()
    else {
        panic!("expected the two-factor step");
    };
    // Spaces around the code are trimmed (authenticator apps show "123 456"-style groups; the
    // server strips inner whitespace itself).
    let session = api
        .two_factor_check(&temp_token, "  123456 ")
        .await
        .unwrap();
    assert_eq!(
        (session.token.as_str(), session.user.id.as_str()),
        ("acc-2fa", "u7")
    );
    let check = &requests_to(&log, "/api/v1/2fa/check")[0];
    assert_eq!(check.body, json!({"tempToken": "tmp-1", "code": "123456"}));
    assert_eq!(
        check.header("authorization"),
        None,
        "no bearer before sign-in"
    );
    assert_eq!(check.header("x-csrf-token"), None);
    // The refresh cookie from the 2FA response is kept, as after a password-only login.
    assert_eq!(api.refresh().await.unwrap(), "acc-2");
}

#[tokio::test]
async fn two_factor_failures_say_whether_the_same_challenge_can_be_retried() {
    let (base, _log) = stub().await;
    let api = Api::new(&base).unwrap();
    for code in ["000000", "111111"] {
        let e = api.two_factor_check("tmp-1", code).await.unwrap_err();
        assert!(
            matches!(&e, ApiError::TwoFactorCodeRejected(msg) if !msg.is_empty()),
            "{code}: {e:?}"
        );
    }
    // Too many: the answer says how long to wait, and the challenge is not over either.
    let e = api.two_factor_check("tmp-1", "222222").await.unwrap_err();
    assert!(matches!(&e, ApiError::Http { status: 429, .. }), "{e:?}");
    for token in ["used", "expired"] {
        let e = api.two_factor_check(token, "123456").await.unwrap_err();
        assert!(
            matches!(e, ApiError::TwoFactorChallengeExpired),
            "{token}: {e:?}"
        );
    }
    // An empty code is refused locally: nothing is sent and the challenge stays usable.
    let e = api.two_factor_check("tmp-1", "   ").await.unwrap_err();
    assert!(matches!(e, ApiError::TwoFactorCodeRejected(_)), "{e:?}");
}

/// The panels of roles, AutoMod and community servers could read none of these answers.
#[tokio::test]
async fn roles_automod_and_community_follow_the_routes_of_the_server() {
    let (base, log) = stub().await;
    let api = Api::new(&base).unwrap();
    let roles = api.list_roles("acc-1", "s1").await.unwrap();
    assert_eq!((roles[0].id.as_str(), roles[0].permissions), ("r1", 1));
    let given = api.assign_role("acc-1", "s1", "u2", "r1").await.unwrap();
    assert_eq!(given, ["r1"]);
    let left = api.remove_role("acc-1", "s1", "u2", "r1").await.unwrap();
    assert!(left.is_empty());
    let shown = api.member_roles("acc-1", "s1", "u2").await.unwrap();
    assert_eq!(shown[0].id, "r1");

    let name = Some("Yardımcı");
    let update = api.update_role("acc-1", "s1", "r1", name, None, None);
    assert_eq!(update.await.unwrap().id, "r1");
    let sent = &requests_to(&log, "/api/v1/servers/s1/roles/r1")[0];
    assert_eq!(sent.body, json!({"name": "Yardımcı"}));

    let rules = api.automod_list_rules("acc-1", "s1").await.unwrap();
    assert_eq!((rules[0].id.as_str(), rules[0].enabled), ("a1", true));
    let servers = api.discover("acc-1").await.unwrap();
    assert_eq!((servers[0].id.as_str(), servers[0].member_count), ("s1", 3));
}

#[tokio::test]
async fn forum_posts_use_the_servers_contract() {
    use bridge_net::{ForumQuery, ForumSort, NewPost, PostFlag};
    let (base, log) = stub().await;
    let api = Api::new(&base).unwrap();
    let query = ForumQuery {
        sort: ForumSort::Top,
        tag: "a&b".into(),
        search: "ö".into(),
    };
    let list = api.forum_posts("t", "f1", &query).await.unwrap();
    assert!(list.can_manage);
    let post = &list.posts[0];
    assert!(post.pinned && !post.locked && post.parent_message_id.is_none());
    assert_eq!(
        (post.first_message.as_str(), &post.tags[..]),
        ("ilk", &["a".to_string()][..])
    );
    let asked = requests_to(&log, "/api/v1/threads/channel/f1");
    assert!(
        asked[0]
            .target
            .ends_with("?sort=top&tag=a%26b&search=%C3%B6"),
        "{}",
        asked[0].target
    );
    let refused = api.forum_posts("t", "gone", &query).await;
    assert!(matches!(refused, Err(ApiError::Http { status: 404, .. })));

    let new = NewPost {
        title: "Yeni".into(),
        text: String::new(),
        tags: vec!["a".into()],
    };
    let created = api.forum_post("t", "f1", &new).await.unwrap();
    assert_eq!((created.id.as_str(), &created.tags), ("t2", &new.tags));
    api.forum_flag("t", "t1", PostFlag::Pinned, true)
        .await
        .unwrap();
    api.forum_flag("t", "t1", PostFlag::Locked, false)
        .await
        .unwrap();
    let body = |path: &str| requests_to(&log, path).pop().unwrap().body;
    assert_eq!(
        body("/api/v1/threads"),
        json!({"channelId": "f1", "name": "Yeni", "firstMessage": "", "tags": ["a"]})
    );
    assert_eq!(body("/api/v1/threads/t1/pin"), json!({"pinned": true}));
    assert_eq!(body("/api/v1/threads/t1/lock"), json!({"locked": false}));
}

#[tokio::test]
async fn settings_are_changed_and_deleting_asks_for_the_password() {
    let (base, log) = stub().await;
    let api = Api::new(&base).unwrap();
    let server = api.rename_server("t", "s1", "Yeni", "🎲").await.unwrap();
    assert_eq!(server.name, "Yeni");
    let channel = api.edit_channel("t", "s1", "c1", "sohbet", "her şey").await;
    assert_eq!(channel.unwrap().topic.as_deref(), Some("her şey"));
    for setting in [
        ChannelSetting::Slow(30),
        ChannelSetting::Category(None),
        ChannelSetting::AgeLimit(true),
        ChannelSetting::Bitrate(96_000),
    ] {
        api.set_channel("t", "s1", "c1", &setting).await.unwrap();
    }
    let refused = api.delete_channel("t", "s1", "c1").await.unwrap_err();
    assert!(
        matches!(&refused, ApiError::StepUpRequired { scope, .. } if scope == "destructive-admin"),
        "{refused:?}"
    );
    let me = api.edit_me("t", json!({"dmPrivacy": "none"})).await;
    assert_eq!(me.unwrap().extra["dmPrivacy"], "none");
    let sent = requests_to(&log, "/api/v1/servers/s1/channels/c1");
    for body in [
        json!({"slowmode": 30}),
        json!({"categoryId": null}),
        json!({"nsfw": true}),
        json!({"bitrate": 96_000}),
    ] {
        assert!(sent.iter().any(|r| r.body == body), "{body}");
    }
}

#[tokio::test]
async fn the_look_of_an_account_is_replaced_only_by_who_knew_it() {
    let (base, log) = stub().await;
    let api = Api::new(&base).unwrap();
    let look = json!({"name": "Gece"});
    let kept = api.saved_look("t").await.unwrap();
    assert_eq!(kept, (3, Some(look.clone())));
    assert_eq!(api.saved_look("none").await.unwrap(), (0, None));
    assert_eq!(api.keep_look("t", 3, look.clone()).await.unwrap(), 4);
    let late = api.keep_look("t", 2, look.clone()).await.unwrap_err();
    assert!(
        matches!(late, ApiError::Http { status: 409, .. }),
        "{late:?}"
    );
    let odd = api.keep_look("t", 9, look.clone()).await.unwrap_err();
    assert!(matches!(odd, ApiError::Decode(_)), "{odd:?}");
    api.remove_look("t").await.unwrap();
    let sent = requests_to(&log, "/api/v1/account/look");
    let first = json!({"revision": 3, "look": look});
    assert!(sent.iter().any(|r| r.method == "PUT" && r.body == first));
    assert!(sent.iter().any(|r| r.method == "DELETE"));
}

#[tokio::test]
async fn channels_are_arranged_and_have_their_own_rules() {
    let (base, log) = stub().await;
    let api = Api::new(&base).unwrap();
    let list = api.channel_list("t", "s1").await.unwrap();
    let names: Vec<_> = list.categories.iter().map(|c| &c.name[..]).collect();
    assert_eq!(names, ["İŞ", "OYUN"]);
    let places = [ChannelPlace {
        id: "c2".into(),
        order: 0,
        category_id: Some("k1".into()),
    }];
    api.arrange_channels("t", "s1", &places).await.unwrap();
    api.create_category("t", "s1", "yeni").await.unwrap();
    api.rename_category("t", "s1", "k1", "ev").await.unwrap();
    api.delete_category("t", "s1", "k1").await.unwrap();
    let order = ["k2", "k1"].map(String::from);
    api.arrange_categories("t", "s1", &order).await.unwrap();
    let rules = api.channel_rules("t", "s1", "c1").await.unwrap();
    assert_eq!(rules.overrides[0].role_id, EVERYONE);
    assert_eq!((rules.overrides[0].deny, rules.roles.len()), (256, 1));
    for allow in [1, 0] {
        let rule = ChannelRule {
            role_id: "r1".into(),
            allow,
            deny: 0,
        };
        api.set_channel_rule("t", "s1", "c1", &rule).await.unwrap();
    }
    let sent = |path: &str| {
        let sent = requests_to(&log, path);
        let sent = sent.into_iter().map(|r| (r.method, r.body));
        sent.collect::<Vec<_>>()
    };
    let one = |method: &str, body| (method.to_string(), body);
    assert_eq!(
        sent("/api/v1/servers/s1/channels/arrange"),
        [one(
            "POST",
            json!({"channels": [{"id": "c2", "order": 0, "categoryId": "k1"}]})
        )]
    );
    assert_eq!(
        sent("/api/v1/servers/s1/categories/reorder"),
        [one(
            "POST",
            json!({"order": [{"id": "k2", "position": 0}, {"id": "k1", "position": 1}]})
        )]
    );
    assert_eq!(
        sent("/api/v1/servers/s1/categories/k1"),
        [
            one("PATCH", json!({"name": "ev"})),
            one("DELETE", json!({}))
        ]
    );
    assert_eq!(
        sent("/api/v1/servers/s1/channels/c1/permissions/r1"),
        [
            one("PUT", json!({"allow": 1, "deny": 0})),
            one("DELETE", json!({}))
        ]
    );
}

#[test]
fn channels_are_listed_under_their_categories() {
    let list = |channels: Value, categories: Value| {
        let channels = serde_json::from_value(channels).unwrap();
        let list = ChannelList::new(channels, serde_json::from_value(categories).unwrap());
        let shown = list
            .channels
            .iter()
            .map(|c| format!("{}:{}", c.section, c.id));
        shown.collect::<Vec<_>>().join(" ")
    };
    let channels = json!([
        {"_id": "a", "position": 0, "categoryId": "k2", "category": "X"},
        {"_id": "b", "position": 1, "categoryId": "k1"},
        {"_id": "c", "position": 2, "categoryId": "gone", "category": "X"},
        {"_id": "d", "position": 3, "categoryId": "k1"},
    ]);
    let categories = json!([
        {"_id": "k2", "name": "OYUN", "position": 1}, {"_id": "k1", "name": "EV", "position": 0},
    ]);
    assert_eq!(list(channels.clone(), categories), ":c EV:b EV:d OYUN:a");
    assert_eq!(list(channels, json!([])), "X:a X:c GENERAL:b GENERAL:d");
    let same = json!([{"_id": "a", "category": "X"}, {"_id": "b", "category": "X"}]);
    assert_eq!(
        list(same, json!([])),
        ":a :b",
        "one heading over everything says nothing"
    );
}

#[tokio::test]
async fn calls_learn_how_to_connect_and_a_server_is_left() {
    let (base, _) = stub().await;
    let api = Api::new(&base).unwrap();
    let ice = api.ice_config("t").await.unwrap();
    assert!(ice.relay_only);
    let urls: Vec<_> = ice.servers.iter().map(|s| s.urls.join(" ")).collect();
    assert_eq!(urls, ["stun:a:1", "turn:b:2 turns:b:3"]);
    let turn = &ice.servers[1];
    assert_eq!((&turn.username[..], &turn.credential[..]), ("u", "gizli"));
    assert!(!format!("{ice:?}").contains("gizli"), "not in a log");
    api.leave_server("t", "s/1").await.unwrap();
}

#[tokio::test]
async fn tournaments_use_the_servers_contract() {
    use bridge_net::{PairingState, TournamentState};
    let (base, log) = stub().await;
    let api = Api::new(&base).unwrap();
    let read = api.tournaments("t", "s1").await.unwrap();
    let cup = &read.tournaments[0];
    assert!(read.manages && cup.players[0].in_it);
    assert_eq!(cup.state, TournamentState::Running);
    assert_eq!(cup.pairings[0].state, PairingState::Done);
    let made = api
        .tournament_create("t", "s1", "Cup", "mini-golf", 8)
        .await;
    assert_eq!(made.unwrap().id, "t2");
    api.tournament_join("t", "s1", "t1").await.unwrap();
    api.tournament_start("t", "s1", "t1").await.unwrap();
    api.tournament_leave("t", "s1", "t1", "u1").await.unwrap();
    api.tournament_remove("t", "s1", "t1").await.unwrap();
    let sent = requests_to(&log, "/api/v1/servers/s1/tournaments");
    assert_eq!(
        sent[1].body,
        json!({"name": "Cup", "game": "mini-golf", "places": 8})
    );
}

#[tokio::test]
async fn polls_and_scheduled_messages_use_the_servers_contract() {
    use bridge_net::NewPoll;
    let (base, log) = stub().await;
    let api = Api::new(&base).unwrap();
    let poll = api.polls("t", "c1").await.unwrap().remove(0);
    assert!(poll.multi_select && !poll.allow_vote_change && !poll.closed);
    assert_eq!(poll.expires_at, Some(9));
    assert_eq!(poll.created_by.as_deref(), Some("u1"));
    let votes: Vec<_> = (poll.options.iter())
        .map(|o| (o.id.as_str(), o.vote_count, o.voted_by_me))
        .collect();
    assert_eq!(votes, [("0", 2, true), ("1", 0, false)]);

    let new = NewPoll {
        question: "?".into(),
        options: vec!["a".into(), "b".into()],
        multi_select: true,
        allow_vote_change: false,
        minutes: 60,
    };
    assert_eq!(api.poll_create("t", "c1", &new).await.unwrap().id, "p2");
    api.poll_vote("t", "p1", &["1".into()]).await.unwrap();
    api.poll_unvote("t", "p1").await.unwrap();
    api.poll_close("t", "p1").await.unwrap();
    api.poll_delete("t", "p1").await.unwrap();
    let last = |path: &str| requests_to(&log, path).pop().unwrap();
    assert_eq!(
        last("/api/v1/channels/c1/polls").body,
        json!({"question": "?", "options": ["a", "b"], "multiSelect": true,
            "allowVoteChange": false, "duration": 60})
    );
    let votes = requests_to(&log, "/api/v1/polls/p1/vote");
    assert_eq!(votes[0].body, json!({"optionIds": ["1"]}));
    assert_eq!(votes[1].method, "DELETE");

    let waiting = api.scheduled("t").await.unwrap().remove(0);
    assert_eq!(
        (waiting.channel_id.as_str(), waiting.content.as_str()),
        ("c1", "günaydın")
    );
    assert_eq!(waiting.send_at, 5);
    let at = "2027-01-01T09:00:00+00:00";
    api.schedule("t", "s1", "c1", "x", at).await.unwrap();
    assert_eq!(
        last("/api/v1/scheduled").body,
        json!({"serverId": "s1", "channelId": "c1", "content": "x", "sendAt": at})
    );
    api.schedule_cancel("t", "m1").await.unwrap();
    assert!(api.schedule_cancel("t", "gone").await.is_err());
}

#[tokio::test]
async fn friends_pins_and_saved_messages_use_the_servers_contract() {
    use bridge_net::{SavedDestination, SavedKind};
    let (base, log) = stub().await;
    let api = Api::new(&base).unwrap();
    assert_eq!(api.friends("t").await.unwrap()[0].display_name, "Zeynep");
    let requests = api.friend_requests("t").await.unwrap();
    assert_eq!(
        (requests[0].id.as_str(), requests[0].user_id.as_str()),
        ("f1", "u3")
    );
    let blocked = api.blocked_users("t").await.unwrap();
    assert!(blocked[0].user.is_none(), "an account that is gone");
    assert_eq!(api.my_permissions("t", "s1").await.unwrap(), 1 << 30);
    assert_eq!(api.pinned_messages("t", "c1").await.unwrap()[0].id, "m1");

    let saved = api.saved_messages("t").await.unwrap();
    assert!(
        matches!(&saved[0].destination, Some(SavedDestination::Dm { user }) if user.id == "u2")
    );
    assert!(matches!(
        &saved[1].destination,
        Some(SavedDestination::Unknown)
    ));
    assert!(saved[2].unavailable && saved[2].destination.is_none());
    assert_eq!(saved[2].reminded_at, Some(7));

    assert!(
        api.save_message("t", SavedKind::Group, "g1", "m1")
            .await
            .unwrap()
    );
    api.friend_request("t", "zeynep").await.unwrap();
    api.friend_answer("t", "f/1", false).await.unwrap();
    api.saved_remind("t", "v1", None).await.unwrap();
    api.saved_remove("t", "v1").await.unwrap(); // 204 without a body
    let body = |path: &str| requests_to(&log, path).pop().unwrap().body;
    assert_eq!(
        body("/api/v1/saved"),
        json!({"destinationType": "gdm", "destinationId": "g1", "messageId": "m1"})
    );
    assert_eq!(
        body("/api/v1/friends/request"),
        json!({"username": "zeynep"})
    );
    assert_eq!(
        requests_to(&log, "/api/v1/friends/f%2F1/decline")[0].method,
        "POST"
    );
    assert_eq!(
        body("/api/v1/saved/v1/reminder"),
        json!({"remindAt": null}),
        "null takes the reminder away; a missing field would be refused"
    );
    let removed = &requests_to(&log, "/api/v1/saved/v1")[0];
    assert_eq!(removed.header("x-csrf-token"), Some("csrf-1"));
}

#[tokio::test]
async fn a_kept_sign_in_goes_on_and_whoever_keeps_it_is_told_the_next_cookie() {
    let (base, log) = stub().await;
    let api = Api::new(&base).unwrap();
    let told: Arc<Mutex<Vec<Option<String>>>> = Arc::default();
    let keep = told.clone();
    api.keep_sign_in(Arc::new(move |cookie| {
        keep.lock().unwrap().push(cookie.map(str::to_string));
    }));
    let session = api.resume("kept-1").await.unwrap();
    assert_eq!(
        (session.token.as_str(), session.user.id.as_str()),
        ("acc-k", "u1")
    );
    assert_eq!(*told.lock().unwrap(), [Some("kept-2".to_string())]);

    for refused in ["dead", "", "a; Path=/", "a\nb"] {
        let answer = Api::new(&base).unwrap().resume(refused).await;
        assert!(matches!(answer, Err(ApiError::SessionEnded)), "{refused:?}");
    }
    // What cannot be a cookie is not sent.
    assert_eq!(requests_to(&log, "/api/refresh").len(), 2);
    let nobody = Api::new("http://127.0.0.1:1").unwrap().resume("r").await;
    assert!(matches!(nobody, Err(ApiError::Transport(_))));
}
