//! Hermetic Socket.IO tests: `Realtime` against an in-process Engine.IO v4 / Socket.IO v5 stub
//! over a plain websocket on 127.0.0.1 (the same packets the Bridge server sends). They pin the
//! behaviour moved from bridge-api: handshake auth, idempotent `message:ack` by ackId, refusals
//! that echo the ackId, request/response by requestId, timeouts that leave no waiter behind,
//! and room re-join after a reconnect. `tests/live_server.rs` runs the same flows against the
//! real server.

use std::time::Duration;

use bridge_net::{Api, ApiError, Realtime, RealtimeEvent};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc::UnboundedReceiver;
use tokio_tungstenite::tungstenite::Message as Frame;
use tokio_tungstenite::{WebSocketStream, accept_async};

const T: Duration = Duration::from_secs(10);
const SHORT: Duration = Duration::from_millis(300);

/// One accepted Socket.IO connection on the stub server.
struct Peer {
    ws: WebSocketStream<TcpStream>,
}

impl Peer {
    /// Accept, send the Engine.IO open packet, read the Socket.IO CONNECT (with `auth`) and
    /// acknowledge it.
    async fn accept(listener: &TcpListener) -> (Self, Value) {
        let (peer, auth, _) = Self::accept_at(listener).await;
        (peer, auth)
    }

    /// The same, with the address that was asked for.
    async fn accept_at(listener: &TcpListener) -> (Self, Value, String) {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut head = [0; 1024];
        let read = tcp.peek(&mut head).await.unwrap();
        let head = String::from_utf8_lossy(&head[..read]);
        let at = head.split(' ').nth(1).unwrap_or_default().to_string();
        let mut ws = accept_async(tcp).await.unwrap();
        ws.send(Frame::Text(
            r#"0{"sid":"eio-1","upgrades":[],"pingInterval":25000,"pingTimeout":60000,"maxPayload":1000000}"#
                .to_string(),
        ))
        .await
        .unwrap();
        let mut peer = Self { ws };
        let connect = peer.next_message().await;
        let auth = connect
            .strip_prefix("40")
            .map(|rest| serde_json::from_str(rest).unwrap_or(Value::Null))
            .unwrap_or_else(|| panic!("expected a CONNECT packet, got {connect}"));
        peer.send(r#"40{"sid":"sio-1"}"#).await;
        (peer, auth, at)
    }

    async fn send(&mut self, text: &str) {
        self.ws.send(Frame::Text(text.to_string())).await.unwrap();
    }

    /// Emit a server event with one or more arguments.
    async fn emit(&mut self, event: &str, args: &[Value]) {
        let mut packet = vec![json!(event)];
        packet.extend_from_slice(args);
        self.send(&format!("42{}", Value::Array(packet))).await;
    }

    async fn next_text(&mut self) -> String {
        loop {
            match tokio::time::timeout(T, self.ws.next())
                .await
                .expect("client frame")
            {
                Some(Ok(Frame::Text(text))) => return text,
                Some(Ok(_)) => continue,
                other => panic!("connection ended: {other:?}"),
            }
        }
    }

    /// The next Engine.IO MESSAGE (`4…`, i.e. a Socket.IO packet), skipping the transport's own
    /// ping/pong/noop packets (`2`, `3`, `6`).
    async fn next_message(&mut self) -> String {
        loop {
            let text = self.next_text().await;
            match text.as_bytes().first() {
                Some(b'2' | b'3' | b'6') => continue,
                Some(b'4') => return text,
                _ => panic!("unexpected Engine.IO packet {text:?}"),
            }
        }
    }

    /// The next event the client emitted: `(name, first argument)`.
    async fn event(&mut self) -> (String, Value) {
        let text = self.next_message().await;
        let body = text
            .strip_prefix("42")
            .unwrap_or_else(|| panic!("expected an EVENT packet, got {text:?}"));
        let mut packet: Vec<Value> = serde_json::from_str(body).unwrap();
        let name = packet.remove(0).as_str().unwrap().to_string();
        (name, packet.into_iter().next().unwrap_or(Value::Null))
    }
}

async fn bind() -> (TcpListener, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/", listener.local_addr().unwrap());
    (listener, base)
}

async fn next_event(
    events: &mut UnboundedReceiver<RealtimeEvent>,
    mut wanted: impl FnMut(&RealtimeEvent) -> bool,
) -> RealtimeEvent {
    tokio::time::timeout(T, async {
        loop {
            let event = events.recv().await.expect("event stream open");
            if wanted(&event) {
                return event;
            }
        }
    })
    .await
    .expect("event within timeout")
}

fn other_named(name: &'static str) -> impl FnMut(&RealtimeEvent) -> bool {
    move |event| matches!(event, RealtimeEvent::Other { event, .. } if event == name)
}

#[tokio::test(flavor = "multi_thread")]
async fn sends_are_acknowledged_by_ack_id_and_refusals_and_timeouts_leave_no_waiter() {
    let (listener, base) = bind().await;
    let server = tokio::spawn(async move {
        let (mut peer, auth) = Peer::accept(&listener).await;
        assert_eq!(auth, json!({"token": "tok-1"}));
        peer.emit("userAuthenticated", &[json!({"userId": "u1"})])
            .await;

        assert_eq!(peer.event().await, ("channel:join".into(), json!("c1")));
        let (name, send) = peer.event().await;
        assert_eq!(name, "message:send");
        assert_eq!(send["ackId"], "ack-1");
        assert_eq!(
            (&send["channelId"], &send["serverId"], &send["content"]),
            (&json!("c1"), &json!("s1"), &json!("merhaba 👋"))
        );
        assert!(send["_tmpId"].as_str().unwrap().starts_with("tmp-"));
        // An ack for nobody first: ignored.
        peer.emit(
            "message:ack",
            &[json!({"ackId": "unknown", "messageId": "x"})],
        )
        .await;
        peer.emit(
            "message:ack",
            &[json!({"ackId": "ack-1", "messageId": "m1", "channelId": "c1", "tmpId": send["_tmpId"]})],
        )
        .await;
        peer.emit(
            "message:new",
            &[json!({"_id": "m1", "channelId": "c1", "content": "merhaba 👋", "createdAt": 5})],
        )
        .await;
        peer.emit("message:new", &[json!("not a message")]).await;

        let (_, refused) = peer.event().await;
        assert!(
            refused["ackId"].as_str().unwrap().starts_with("gpui-"),
            "a generated ackId"
        );
        peer.emit(
            "error:slowmode",
            &[json!({"ackId": refused["ackId"], "retryAfter": 3})],
        )
        .await;
        peer.emit("error:spam", &[json!({"reason": "no ackId"})])
            .await;
        // A send that is never acknowledged times out on the client.
        assert_eq!(peer.event().await.1["ackId"], "ack-3");
        // A minimal ack: absent fields become empty.
        assert_eq!(peer.event().await.1["ackId"], "ack-4");
        peer.emit("message:ack", &[json!({"ackId": "ack-4"})]).await;
        peer.emit("presence:update", &[json!(1), json!(2)]).await;
        assert_eq!(
            peer.event().await,
            ("typing:start".into(), json!({"channelId": "c1"}))
        );
        assert_eq!(peer.event().await, ("channel:leave".into(), json!("c1")));
        peer
    });

    let (realtime, mut events) = Realtime::connect(&base, "tok-1", T).await.unwrap();
    assert_eq!(realtime.generation(), 1);
    assert_eq!(format!("{realtime:?}"), "Realtime { generation: 1, .. }");
    assert!(matches!(
        next_event(&mut events, |_| true).await,
        RealtimeEvent::Authenticated { generation: 1 }
    ));
    realtime.join_channel("c1").await.unwrap();
    assert_eq!(realtime.joined_channels(), ["c1"]);
    let ack = realtime
        .send_message("s1", "c1", "merhaba 👋", Some("ack-1".into()), T)
        .await
        .unwrap();
    assert_eq!(
        (
            ack.ack_id.as_str(),
            ack.message_id.as_str(),
            ack.channel_id.as_str()
        ),
        ("ack-1", "m1", "c1")
    );
    assert!(ack.tmp_id.unwrap().starts_with("tmp-"));
    match next_event(&mut events, |event| {
        matches!(event, RealtimeEvent::MessageNew(_))
    })
    .await
    {
        RealtimeEvent::MessageNew(message) => assert_eq!(message.content, "merhaba 👋"),
        other => panic!("{other:?}"),
    }
    match next_event(&mut events, other_named("message:new")).await {
        RealtimeEvent::Other { payload, .. } => assert_eq!(payload, "not a message"),
        other => panic!("{other:?}"),
    }

    let refused = realtime
        .send_message("s1", "c1", "hızlı", None, T)
        .await
        .unwrap_err();
    assert!(
        matches!(&refused, ApiError::Refused { event, payload } if event == "error:slowmode" && payload["retryAfter"] == 3),
        "{refused:?}"
    );
    next_event(&mut events, other_named("error:slowmode")).await;
    next_event(&mut events, other_named("error:spam")).await;

    let timed_out = realtime
        .send_message("s1", "c1", "sessiz", Some("ack-3".into()), SHORT)
        .await
        .unwrap_err();
    assert!(matches!(&timed_out, ApiError::Timeout(what) if what == "message:ack ack-3"));
    assert_eq!(
        realtime.pending_sends(),
        0,
        "the waiter is removed on timeout"
    );

    let minimal = realtime
        .send_message("s1", "c1", "x", Some("ack-4".into()), T)
        .await
        .unwrap();
    assert_eq!(
        (
            minimal.message_id.as_str(),
            minimal.channel_id.as_str(),
            minimal.tmp_id
        ),
        ("", "", None)
    );
    match next_event(&mut events, other_named("presence:update")).await {
        RealtimeEvent::Other { payload, .. } => assert_eq!(payload, json!([1, 2])),
        other => panic!("{other:?}"),
    }
    realtime
        .emit("typing:start", json!({"channelId": "c1"}))
        .await
        .unwrap();
    realtime.leave_channel("c1").await.unwrap();
    assert!(realtime.joined_channels().is_empty());
    let _peer = server.await.unwrap();
    realtime.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_duplicate_ack_id_cannot_replace_an_active_send_waiter() {
    let (listener, base) = bind().await;
    let (seen, received) = tokio::sync::oneshot::channel();
    let (finish, allowed) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        let (mut peer, _) = Peer::accept(&listener).await;
        peer.emit("userAuthenticated", &[json!({})]).await;
        let (event, send) = peer.event().await;
        assert_eq!(event, "message:send");
        assert_eq!(send["ackId"], "stable");
        assert_eq!(send["content"], "original");
        seen.send(()).unwrap();
        tokio::time::timeout(T, allowed).await.unwrap().unwrap();
        peer.emit(
            "message:ack",
            &[json!({
                "ackId": "stable", "channelId": "channel", "messageId": "server-row",
            })],
        )
        .await;
        peer
    });
    let (realtime, _events) = Realtime::connect(&base, "synthetic", T).await.unwrap();
    let realtime = std::sync::Arc::new(realtime);
    let first = tokio::spawn({
        let realtime = realtime.clone();
        async move {
            realtime
                .send_message("server", "channel", "original", Some("stable".into()), T)
                .await
        }
    });
    tokio::time::timeout(T, received).await.unwrap().unwrap();
    let duplicate = realtime
        .send_message(
            "server",
            "channel",
            "duplicate",
            Some("stable".into()),
            SHORT,
        )
        .await;
    assert!(matches!(duplicate, Err(ApiError::Socket(_))));
    assert_eq!(realtime.pending_sends(), 1);
    finish.send(()).unwrap();
    assert_eq!(first.await.unwrap().unwrap().message_id, "server-row");
    assert_eq!(realtime.pending_sends(), 0);
    let _peer = server.await.unwrap();
    std::sync::Arc::try_unwrap(realtime).unwrap().close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn voice_activity_list_correlates_empty_replies_and_checks_channel_scope() {
    let (listener, base) = bind().await;
    let server = tokio::spawn(async move {
        let (mut peer, _) = Peer::accept(&listener).await;
        peer.emit("userAuthenticated", &[json!({})]).await;
        let (name, empty_request) = peer.event().await;
        assert_eq!(name, "activity:list");
        assert_eq!(empty_request["channelId"], "empty-voice");
        let empty_id = empty_request["requestId"].as_str().unwrap();
        peer.emit(
            "activity:list_result",
            &[json!({"requestId": empty_id, "session": null})],
        )
        .await;

        let session = |channel: &str| {
            json!({
                "activityId": "chess", "channelId": channel, "serverId": "server",
                "sessionId": "chess-session", "hostUserId": "host", "participants": ["host"],
            })
        };
        let (_, request) = peer.event().await;
        assert_eq!(request["channelId"], "voice");
        assert_ne!(request["requestId"], empty_id);
        peer.emit(
            "activity:list_result",
            &[json!({"requestId": empty_id, "session": null})],
        )
        .await;
        peer.emit(
            "activity:list_result",
            &[json!({"requestId": request["requestId"], "session": session("voice")})],
        )
        .await;

        let (_, request) = peer.event().await;
        peer.emit(
            "activity:list_result",
            &[json!({"requestId": request["requestId"], "session": session("other")})],
        )
        .await;
        peer
    });
    let (realtime, _events) = Realtime::connect(&base, "tok", T).await.unwrap();
    assert_eq!(
        realtime
            .list_voice_activity("empty-voice", T)
            .await
            .unwrap(),
        None
    );
    let active = realtime
        .list_voice_activity("voice", T)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(active.session_id, "chess-session");
    assert_eq!(active.participants, ["host"]);
    assert!(matches!(
        realtime.list_voice_activity("voice", T).await,
        Err(ApiError::Decode(_))
    ));
    assert_eq!(realtime.pending_requests(), 0);
    let _peer = server.await.unwrap();
    realtime.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_room_on_another_server_is_reached_over_a_connection_to_it() {
    let (listener, base) = bind().await;
    let server = tokio::spawn(async move {
        let (mut first, _, at) = Peer::accept_at(&listener).await;
        assert!(!at.contains("bridgeNode"), "{at}");
        first.emit("userAuthenticated", &[json!({})]).await;
        let (_, request) = first.event().await;
        let moved = json!({"requestId": request["requestId"], "ownerNodeId": "bridge-2"});
        first.emit("sfu:redirect", &[moved]).await;
        let (mut second, auth, at) = Peer::accept_at(&listener).await;
        assert_eq!(auth, json!({"token": "tok"}));
        assert!(at.starts_with("/socket.io/?"), "{at}");
        assert_eq!(at.matches("bridgeNode=bridge-2").count(), 1, "{at}");
        second.emit("userAuthenticated", &[json!({})]).await;
        (first, second)
    });
    let (usual, _events) = Realtime::connect(&base, "tok", T).await.unwrap();
    let ask = "sfu:get-rtp-capabilities";
    let asked = usual.request(ask, json!({}), "sfu:rtp-capabilities", T);
    let refused = asked.await.unwrap_err();
    let ApiError::Refused { event, payload } = &refused else {
        panic!("{refused:?}")
    };
    assert_eq!(event, "sfu:redirect");
    let node = payload["ownerNodeId"].as_str().unwrap();
    let (there, _events) = usual.to_node(node, T).await.unwrap();
    assert_eq!((there.generation(), usual.generation()), (1, 1));
    // A name is not a way to write into the address.
    for name in ["", "a&token=b", "a b", &"n".repeat(65)] {
        assert!(usual.to_node(name, T).await.is_err(), "{name}");
    }
    drop(server.await.unwrap());
}

#[tokio::test(flavor = "multi_thread")]
async fn requests_correlate_by_request_id_and_fail_closed() {
    let (listener, base) = bind().await;
    let server = tokio::spawn(async move {
        let (mut peer, _) = Peer::accept(&listener).await;
        peer.emit("userAuthenticated", &[json!({})]).await;
        let (name, request) = peer.event().await;
        assert_eq!(name, "sfu:createTransport");
        assert_eq!(request["direction"], "send");
        let rid = request["requestId"].clone();
        assert!(rid.as_str().unwrap().starts_with("req-"));
        // A response for another request, then the wrong event for this one: neither resolves.
        peer.emit("sfu:transportCreated", &[json!({"requestId": "req-other"})])
            .await;
        peer.emit("sfu:produced", &[json!({"requestId": rid})])
            .await;
        peer.emit(
            "sfu:transportCreated",
            &[json!({"requestId": rid, "id": "t1"})],
        )
        .await;

        let (_, failing) = peer.event().await;
        peer.emit(
            "sfu:error",
            &[json!({"requestId": failing["requestId"], "message": "nope"})],
        )
        .await;
        let (name, _) = peer.event().await;
        assert_eq!(name, "sfu:silent");
        // An event without a requestId is an ordinary event.
        peer.emit("sfu:transportCreated", &[json!({"id": "loose"})])
            .await;
        peer
    });

    let (realtime, mut events) = Realtime::connect(&base, "tok", T).await.unwrap();
    let created = realtime
        .request(
            "sfu:createTransport",
            json!({"direction": "send"}),
            "sfu:transportCreated",
            T,
        )
        .await
        .unwrap();
    assert_eq!(created["id"], "t1");
    for unmatched in ["sfu:transportCreated", "sfu:produced"] {
        next_event(&mut events, other_named(unmatched)).await;
    }

    let refused = realtime
        .request(
            "sfu:connectTransport",
            json!({}),
            "sfu:transportConnected",
            T,
        )
        .await
        .unwrap_err();
    assert!(
        matches!(&refused, ApiError::Refused { event, payload } if event == "sfu:error" && payload["message"] == "nope"),
        "{refused:?}"
    );
    let silent = realtime
        .request("sfu:silent", json!({}), "sfu:never", SHORT)
        .await
        .unwrap_err();
    assert!(matches!(&silent, ApiError::Timeout(what) if what == "sfu:silent: no sfu:never"));
    assert_eq!(
        realtime.pending_requests(),
        0,
        "every exit path releases the waiter"
    );
    let not_object = realtime
        .request("sfu:x", json!([1]), "sfu:y", T)
        .await
        .unwrap_err();
    assert!(
        matches!(&not_object, ApiError::Socket(what) if what == "sfu:x: payload must be an object")
    );
    match next_event(
        &mut events,
        |event| matches!(event, RealtimeEvent::Other { payload, .. } if payload["id"] == "loose"),
    )
    .await
    {
        RealtimeEvent::Other { event, .. } => assert_eq!(event, "sfu:transportCreated"),
        other => panic!("{other:?}"),
    }
    let _peer = server.await.unwrap();
    realtime.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reconnect_reauthenticates_and_rejoins_only_the_rooms_still_joined() {
    let (listener, base) = bind().await;
    let server = tokio::spawn(async move {
        let (mut first, auth) = Peer::accept(&listener).await;
        assert_eq!(auth, json!({"token": "tok-r"}));
        first.emit("userAuthenticated", &[json!({})]).await;
        assert_eq!(first.event().await, ("channel:join".into(), json!("c1")));
        assert_eq!(first.event().await, ("channel:join".into(), json!("c2")));
        assert_eq!(first.event().await, ("channel:leave".into(), json!("c2")));
        // The server goes away without a Socket.IO DISCONNECT.
        drop(first);

        let (mut second, auth) = Peer::accept(&listener).await;
        assert_eq!(auth, json!({"token": "tok-r"}), "the same auth is re-sent");
        second.emit("userAuthenticated", &[json!({})]).await;
        assert_eq!(second.event().await, ("channel:join".into(), json!("c1")));
        second
            .emit(
                "message:new",
                &[json!({"_id": "m2", "channelId": "c1", "content": "geri döndük", "createdAt": 9})],
            )
            .await;
        second
    });

    let (mut realtime, mut events) = Realtime::connect(&base, "tok-r", T).await.unwrap();
    realtime.join_channel("c1").await.unwrap();
    realtime.join_channel("c2").await.unwrap();
    realtime.leave_channel("c2").await.unwrap();
    realtime.wait_authenticated(2, T).await.unwrap();
    assert_eq!(realtime.generation(), 2);
    assert_eq!(realtime.joined_channels(), ["c1"]);
    next_event(&mut events, |event| {
        matches!(event, RealtimeEvent::Authenticated { generation: 2 })
    })
    .await;
    match next_event(&mut events, |event| {
        matches!(event, RealtimeEvent::MessageNew(_))
    })
    .await
    {
        RealtimeEvent::MessageNew(message) => assert_eq!(message.id, "m2"),
        other => panic!("{other:?}"),
    }
    let _peer = server.await.unwrap();
    realtime.close().await;
}

/// `/api/v1/login` and `/api/refresh` for one session: each refresh gives the next token, as many
/// times as `refreshes` says, then the cookie is refused.
async fn sign_in_server(refreshes: usize) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let mut given = 0;
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = vec![0; 8192];
            let read = stream.read(&mut request).await.unwrap();
            let request = String::from_utf8_lossy(&request[..read]).into_owned();
            let (status, body) = if request.starts_with("POST /api/v1/login") {
                (
                    200,
                    json!({"token": "tok-0", "user": {"_id": "u1", "username": "a"}}),
                )
            } else if given < refreshes {
                given += 1;
                (200, json!({"token": format!("tok-{given}")}))
            } else {
                (
                    401,
                    json!({"error": "Session revoked. Please log in again."}),
                )
            };
            let body = body.to_string();
            let answer = format!(
                "HTTP/1.1 {status} X\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(answer.as_bytes()).await.unwrap();
        }
    });
    base
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_connection_comes_back_with_the_next_token_until_the_session_ends() {
    let api = Api::new(&sign_in_server(1).await).unwrap();
    api.login("a", "b").await.unwrap();
    let (listener, base) = bind().await;
    let server = tokio::spawn(async move {
        for token in ["tok-0", "tok-1"] {
            let (mut peer, auth) = Peer::accept(&listener).await;
            assert_eq!(auth, json!({ "token": token }));
            peer.emit("userAuthenticated", &[json!({})]).await;
            if token == "tok-1" {
                let renewed = peer.next_message().await;
                assert!(renewed.ends_with(r#"["auth:renew","tok-2"]"#), "{renewed}");
                // Not trim_start_matches: the number itself may begin with 42.
                let id = renewed[2..].split('[').next().unwrap();
                peer.send(&format!(r#"43{id}[{{"ok":true}}]"#)).await;
            }
            peer.emit("auth:revoked", &[json!({"reason": "logout_all"})])
                .await;
            peer.send("41").await;
        }
        let again = tokio::time::timeout(Duration::from_secs(3), listener.accept()).await;
        assert!(again.is_err(), "there is nothing to come back with");
    });
    let (mut realtime, mut events) = Realtime::connect_through(&api, "tok-0", &base, T)
        .await
        .unwrap();
    realtime.wait_authenticated(2, T).await.unwrap();
    realtime.renew("tok-2", T).await.unwrap();
    next_event(&mut events, |event| {
        matches!(event, RealtimeEvent::SessionEnded)
    })
    .await;
    assert!(matches!(
        api.fresh("tok-0").await,
        Err(ApiError::SessionEnded)
    ));
    server.await.unwrap();
}

/// The numbers of the questions are drawn from 0 to 998, so an old one nobody answered shares its number with a new one
/// sooner or later. The connection has to live on.
#[tokio::test(flavor = "multi_thread")]
async fn a_question_nobody_answered_does_not_end_the_connection() {
    let (listener, base) = bind().await;
    let server = tokio::spawn(async move {
        let (mut peer, _) = Peer::accept(&listener).await;
        peer.emit("userAuthenticated", &[json!({})]).await;
        loop {
            let asked = peer.next_message().await;
            let Some((id, _)) = asked
                .strip_prefix("42")
                .and_then(|rest| rest.split_once('['))
            else {
                break;
            };
            if asked.contains("answered") {
                let n = asked.split("answered").nth(1).unwrap();
                let n: String = n.chars().filter(char::is_ascii_digit).collect();
                peer.send(&format!("43{id}[{n}]")).await;
            }
        }
    });
    let (realtime, _events) = Realtime::connect(&base, "tok", T).await.unwrap();
    for _ in 0..300 {
        let lost = realtime.ask("silent", json!(1), Duration::from_millis(1));
        assert!(lost.await.is_err());
    }
    for n in 0..300 {
        let answer = realtime.ask("answered", json!(n), Duration::from_secs(5));
        assert_eq!(answer.await.unwrap(), json!(n));
    }
    realtime.close().await;
    server.abort();
}

#[tokio::test(flavor = "multi_thread")]
async fn connecting_fails_closed_without_a_server_or_without_authentication() {
    let (listener, base) = bind().await;
    drop(listener);
    let error = Realtime::connect(&base, "tok", T).await.unwrap_err();
    assert!(matches!(error, ApiError::Socket(_)), "{error:?}");

    let (listener, base) = bind().await;
    let server = tokio::spawn(async move {
        // Connected, but the server never confirms the user.
        let (peer, _) = Peer::accept(&listener).await;
        tokio::time::sleep(Duration::from_secs(2)).await;
        drop(peer);
    });
    let error = Realtime::connect(&base, "tok", SHORT).await.unwrap_err();
    assert!(
        matches!(&error, ApiError::Timeout(what) if what == "userAuthenticated #1"),
        "{error:?}"
    );
    server.await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn an_event_without_content_keeps_its_name() {
    use bridge_net::MessagingEvent;
    let (listener, base) = bind().await;
    let server = tokio::spawn(async move {
        let (mut peer, _) = Peer::accept(&listener).await;
        peer.emit("userAuthenticated", &[json!({})]).await;
        peer.emit("server:event:invitation", &[]).await;
        peer
    });
    let (_realtime, mut events) = Realtime::connect(&base, "synthetic", T).await.unwrap();
    let invited = async {
        while let Some(event) = events.recv().await {
            if let RealtimeEvent::Other { event, payload } = event
                && bridge_net::messaging::classify(&event, &payload)
                    == Some(MessagingEvent::EventInvited)
            {
                return true;
            }
        }
        false
    };
    assert!(tokio::time::timeout(T, invited).await.unwrap());
    server.await.unwrap();
}
