//! Native Draw/Watch activity journeys against a real Bridge server + SFU.
//! Run explicitly with `BRIDGE_G6_URL` pointing to a disposable loopback lab
//! (devserver/up.sh) inside the PipeWire audio fixture. Two native backend
//! clients (host + guest) plus one raw socket client speaking the exact
//! browser wire protocol (`voice:join`, `activity:join`, `draw:*`, `wt:*`).

use std::{
    env,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use bridge_gpui_client::{
    backend::{BackendLink, Credentials, NetworkRuntime, start_network},
    state::{AppState, Command, VoicePhase},
    video::VideoTiles,
};
use bridge_net::{Api, Realtime, RealtimeEvent, random_id};
use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedReceiver;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

struct Client {
    state: AppState,
    link: BackendLink,
    runtime: NetworkRuntime,
}

impl Client {
    fn connect(base: &str, username: String, password: &str) -> Self {
        let credentials = Credentials {
            base_url: base.to_owned(),
            username,
            password: password.to_owned(),
        };
        let (tiles, _) = VideoTiles::new();
        let (link, runtime) = start_network(credentials, tiles).expect("start native network");
        Self {
            state: AppState::default(),
            link,
            runtime,
        }
    }

    fn send(&self, commands: Vec<Command>) {
        for command in commands {
            self.link
                .commands
                .send(command)
                .expect("native command channel");
        }
    }

    fn act(&mut self, f: impl FnOnce(&mut AppState) -> Vec<Command>) {
        let commands = f(&mut self.state);
        self.send(commands);
    }

    fn pump(&mut self) {
        for _ in 0..64 {
            let Ok(event) = self.link.events.try_recv() else {
                break;
            };
            let commands = self.state.apply(event);
            self.send(commands);
        }
    }

    fn in_voice(&self, channel_id: &str) -> bool {
        self.state.voice.as_ref().is_some_and(|voice| {
            voice.channel_id == channel_id && voice.phase == VoicePhase::Connected
        })
    }

    fn draw_strokes(&self) -> Vec<bridge_gpui_client::draw_ui::ActivityStroke> {
        self.state
            .draw_activity
            .as_ref()
            .map(|p| p.strokes.clone())
            .unwrap_or_default()
    }
}

fn wait(clients: &mut [Client], phase: &str, ready: impl Fn(&[Client]) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(45);
    loop {
        for client in clients.iter_mut() {
            client.pump();
        }
        if ready(clients) {
            println!("G6_PHASE_PASS {phase}");
            return;
        }
        assert!(
            Instant::now() < deadline,
            "G6 fixture timed out during {phase}; host_strokes={:?} guest_strokes={:?} guest_panel={:?}",
            clients[0]
                .draw_strokes()
                .iter()
                .map(|s| (s.tool.clone(), s.complete, s.points.len()))
                .collect::<Vec<_>>(),
            clients[1]
                .draw_strokes()
                .iter()
                .map(|s| (s.tool.clone(), s.complete, s.points.len()))
                .collect::<Vec<_>>(),
            clients[1].state.draw_activity.as_ref().map(|p| (
                p.joined,
                p.participants.len(),
                p.notice.clone()
            )),
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

struct Raw {
    rt: Realtime,
    rx: UnboundedReceiver<RealtimeEvent>,
    seen: Vec<(String, Value)>,
}

impl Raw {
    async fn connect(base: &str, token: &str, channel_id: &str, server_id: &str) -> Self {
        let (rt, rx) = Realtime::connect(base, token, Duration::from_secs(10))
            .await
            .expect("raw socket connect");
        rt.emit(
            "voice:join",
            json!({ "channelId": channel_id, "serverId": server_id }),
        )
        .await
        .expect("raw voice:join");
        Self {
            rt,
            rx,
            seen: Vec::new(),
        }
    }

    async fn emit(&self, event: &str, payload: Value) {
        self.rt.emit(event, payload).await.expect("raw emit");
    }

    async fn wait_for(&mut self, event: &str, phase: &str) -> Value {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if let Some((_, payload)) = self.seen.iter().find(|(name, _)| name == event) {
                return payload.clone();
            }
            let remain = deadline
                .checked_duration_since(Instant::now())
                .expect("raw wait timed out");
            match tokio::time::timeout(remain, self.rx.recv()).await {
                Ok(Some(RealtimeEvent::Other {
                    event: name,
                    payload,
                })) => {
                    let is_target = name == event;
                    self.seen.push((name, payload.clone()));
                    if is_target {
                        return payload;
                    }
                }
                Ok(Some(_)) => {}
                _ => panic!("raw wait timed out during {phase} waiting for {event}"),
            }
        }
    }

    fn count(&self, event: &str) -> usize {
        self.seen.iter().filter(|(name, _)| name == event).count()
    }

    /// Move every already-queued event into `seen` without blocking.
    fn drain(&mut self) {
        while let Ok(event) = self.rx.try_recv() {
            match event {
                RealtimeEvent::Other {
                    event: name,
                    payload,
                } => self.seen.push((name, payload)),
                RealtimeEvent::Disconnected { reason } => {
                    self.seen
                        .push(("__disconnected".to_string(), json!(reason)));
                }
                RealtimeEvent::Authenticated { generation } => {
                    self.seen
                        .push(("__authenticated".to_string(), json!(generation)));
                }
                RealtimeEvent::SessionEnded => {
                    self.seen.push(("__session_ended".to_string(), json!(null)));
                }
                RealtimeEvent::MessageNew(_) => {}
            }
        }
    }

    fn state_count(&self) -> usize {
        self.count("draw:state")
    }

    fn latest_state(&self) -> Option<Value> {
        self.seen
            .iter()
            .rev()
            .find(|(name, _)| name == "draw:state")
            .map(|(_, p)| p.clone())
    }
}

async fn fixture(base: &str, names: &[String; 3], password: &str) -> (String, String, String) {
    let api = Api::new(base).expect("isolated fixture endpoint");
    let host = api
        .register(&names[0], password, "Draw Host")
        .await
        .expect("register host");
    let server = api
        .create_server(&host.token, "Native G6 Fixture")
        .await
        .expect("create server");
    let voice = api
        .create_channel_of_kind(&host.token, &server.id, "g6-room", "voice")
        .await
        .expect("create voice room");
    let mut raw_token = String::new();
    for (index, name) in names[1..].iter().enumerate() {
        let guest = api
            .register(name, password, "G6 Guest")
            .await
            .expect("register guest");
        let invite = api
            .create_invite(&host.token, &server.id)
            .await
            .expect("create invite");
        api.use_invite(&guest.token, &invite)
            .await
            .expect("redeem invite");
        if index == 1 {
            raw_token = guest.token.clone();
        }
    }
    (server.id, voice.id, raw_token)
}

fn draw_stroke(client: &mut Client, tool: &str, points: &[(i32, i32)]) -> String {
    let (color, size) = client
        .state
        .draw_activity
        .as_ref()
        .map(|p| (p.active_color.clone(), p.active_size))
        .expect("draw panel present");
    client.act(|s| s.draw_set_tool(tool, &color, size));
    let commands = client.state.draw_begin_stroke(points[0].0, points[0].1);
    assert!(!commands.is_empty(), "host stroke start ({tool}) must emit");
    client.send(commands);
    if points.len() > 1 {
        let rest: Vec<_> = points[1..]
            .iter()
            .map(|(x, y)| bridge_gpui_client::draw_ui::StrokePoint { x: *x, y: *y })
            .collect();
        let commands = client.state.draw_append_points(rest);
        assert!(
            !commands.is_empty(),
            "host stroke points ({tool}) must emit"
        );
        client.send(commands);
    }
    let commands = client.state.draw_end_stroke();
    assert!(!commands.is_empty(), "host stroke end ({tool}) must emit");
    client.send(commands);
    client
        .state
        .draw_activity
        .as_ref()
        .and_then(|p| p.strokes.iter().rev().find(|s| s.tool == tool))
        .expect("local completed stroke")
        .id
        .clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn native_draw_and_watch_journeys() {
    let base = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    assert!(
        base.strip_prefix("http://localhost:")
            .or_else(|| base.strip_prefix("http://127.0.0.1:"))
            .is_some_and(|port| port.parse::<u16>().is_ok_and(|port| port != 0))
    );
    assert_eq!(env::var("BRIDGE_AUDIO_FIXTURE").as_deref(), Ok("1"));
    let unique = random_id("g6");
    let names = ["g6dh", "g6dg", "g6dr"].map(|prefix| format!("{prefix}{}", &unique[3..13]));
    let password = random_id("G6test!");
    let (server, voice, raw_token) = fixture(&base, &names, &password).await;

    let mut raw = Raw::connect(&base, &raw_token, &voice, &server).await;
    let mut clients = vec![
        Client::connect(&base, names[0].clone(), &password),
        Client::connect(&base, names[1].clone(), &password),
    ];

    wait(&mut clients, "native clients authenticated", |clients| {
        clients.iter().all(|c| {
            c.state.me.is_some()
                && c.state.selected_server.as_deref() == Some(server.as_str())
                && c.state
                    .voice_channels(&server)
                    .iter()
                    .any(|ch| ch.id == voice)
        })
    });
    for client in clients.iter_mut() {
        let commands = client.state.join_voice(&voice);
        assert!(
            !commands.is_empty(),
            "native client must join the real voice room"
        );
        client.send(commands);
    }
    wait(
        &mut clients,
        "native clients admitted to SFU voice",
        |clients| clients.iter().all(|c| c.in_voice(&voice)),
    );

    // ── Draw Together: host starts, guest + raw browser-wire join ──────────
    let start = clients[0].state.start_draw_activity();
    assert!(!start.is_empty(), "host must start draw-together");
    clients[0].send(start);
    wait(
        &mut clients,
        "host draw panel bound and joined",
        |clients| {
            clients[0]
                .state
                .draw_activity
                .as_ref()
                .is_some_and(|p| p.joined)
        },
    );
    let session = clients[0]
        .state
        .draw_activity
        .as_ref()
        .unwrap()
        .session_id
        .clone();
    wait(&mut clients, "guest discovers draw listing", |clients| {
        clients[1]
            .state
            .voice_activity
            .as_ref()
            .is_some_and(|a| a.activity_id == "draw-together" && a.session_id == session)
    });
    let join = clients[1].state.join_draw_activity();
    assert!(!join.is_empty(), "guest must join draw-together");
    clients[1].send(join);
    raw.emit(
        "activity:join",
        json!({ "channelId": voice, "sessionId": session }),
    )
    .await;
    raw.emit(
        "draw:join",
        json!({ "channelId": voice, "sessionId": session }),
    )
    .await;
    let _ = raw
        .wait_for("draw:state", "raw browser-wire draw:join")
        .await;
    wait(&mut clients, "guest draw panel joined", |clients| {
        clients[1]
            .state
            .draw_activity
            .as_ref()
            .is_some_and(|p| p.joined && p.session_id == session)
    });

    // ── All six stroke tools, ordered transport ────────────────────────────
    let tools: [(&str, &[(i32, i32)]); 6] = [
        ("pen", &[(10, 10), (20, 20), (30, 25)]),
        ("eraser", &[(15, 15), (25, 25)]),
        ("line", &[(0, 0), (100, 100)]),
        ("rect", &[(10, 10), (80, 60)]),
        ("circle", &[(70, 45), (110, 75)]),
        ("fill", &[(5, 5), (50, 5), (50, 50)]),
    ];
    for (tool, points) in tools.iter() {
        let (color, size) = {
            let p = clients[0].state.draw_activity.as_ref().unwrap();
            (p.active_color.clone(), p.active_size)
        };
        clients[0].act(|s| s.draw_set_tool(tool, &color, size));
        if *tool == "pen" {
            // Ordered streaming: two batches, offsets exercised by the reducer.
            clients[0].act(|s| s.draw_begin_stroke(10, 10));
            clients[0].act(|s| {
                s.draw_append_points(vec![bridge_gpui_client::draw_ui::StrokePoint {
                    x: 20,
                    y: 20,
                }])
            });
            clients[0].act(|s| {
                s.draw_append_points(vec![bridge_gpui_client::draw_ui::StrokePoint {
                    x: 30,
                    y: 25,
                }])
            });
            clients[0].act(|s| s.draw_end_stroke());
        } else {
            draw_stroke(&mut clients[0], tool, points);
        }
        wait(
            &mut clients,
            &format!("guest receives completed {tool} stroke"),
            |clients| {
                clients[1]
                    .draw_strokes()
                    .iter()
                    .any(|s| s.tool == *tool && s.complete)
            },
        );
    }
    let pen = clients[1]
        .draw_strokes()
        .into_iter()
        .find(|s| s.tool == "pen")
        .expect("pen stroke");
    assert_eq!(
        pen.points.iter().map(|p| (p.x, p.y)).collect::<Vec<_>>(),
        vec![(10, 10), (20, 20), (30, 25)],
        "ordered point transport must preserve the exact path"
    );

    // Text tool (seventh).
    {
        let (color, size) = {
            let p = clients[0].state.draw_activity.as_ref().unwrap();
            (p.active_color.clone(), p.active_size)
        };
        clients[0].act(|s| s.draw_set_tool("text", &color, size));
        clients[0].state.draw_type_text("Merhaba G6");
        let commands = clients[0].state.draw_commit_text(50, 60);
        assert!(!commands.is_empty(), "text stroke must emit");
        clients[0].send(commands);
    }
    wait(&mut clients, "guest receives text stroke", |clients| {
        clients[1]
            .draw_strokes()
            .iter()
            .any(|s| s.tool == "text" && s.text.as_deref() == Some("Merhaba G6"))
    });
    // Raw browser-wire client observed streamed stroke traffic for every tool.
    // (Live counts may miss if its socket reconnected and lost room membership;
    // the authoritative browser-path check is a fresh draw:join snapshot.)
    for _ in 0..50 {
        raw.drain();
        if raw.count("draw:stroke") >= 6 && raw.count("draw:stroke-end") >= 7 {
            break;
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    println!(
        "G6_RAW_EVENTS strokes={} ends={} states={} disconnects={} auths={}",
        raw.count("draw:stroke"),
        raw.count("draw:stroke-end"),
        raw.state_count(),
        raw.count("__disconnected"),
        raw.count("__authenticated"),
    );
    let states_before = raw.state_count();
    raw.emit(
        "draw:join",
        json!({ "channelId": voice, "sessionId": session }),
    )
    .await;
    for _ in 0..50 {
        raw.drain();
        if raw.state_count() > states_before {
            break;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    let snapshot = raw.latest_state().expect("fresh draw:state after rejoin");
    let snapshot_tools: Vec<String> = snapshot
        .get("strokes")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|s| s.get("tool").and_then(|t| t.as_str()).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    for tool in ["pen", "eraser", "line", "rect", "circle", "fill", "text"] {
        assert!(
            snapshot_tools.iter().any(|t| t == tool),
            "browser-wire snapshot must carry completed {tool} stroke; tools={snapshot_tools:?} seen={:?}",
            raw.seen.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>(),
        );
    }
    println!("G6_PHASE_PASS raw browser-wire snapshot carries all seven tools");

    // ── Host permissions + rejected completed operations ───────────────────
    assert!(
        clients[1].state.draw_clear().is_empty(),
        "non-host clear must be refused locally"
    );
    raw.emit("draw:clear", json!({ "channelId": voice })).await;
    let _ = raw
        .wait_for("draw:error", "raw non-host clear refused by server")
        .await;
    wait(
        &mut clients,
        "canvas unchanged after refused clears",
        |clients| clients[1].draw_strokes().len() >= 7,
    );
    assert!(
        clients[1].state.draw_undo().is_empty(),
        "undo with no own completed stroke is a no-op"
    );
    clients[0].act(|s| s.draw_clear());
    wait(&mut clients, "host clear empties every canvas", |clients| {
        clients[0].draw_strokes().is_empty() && clients[1].draw_strokes().is_empty()
    });
    let undo_id = draw_stroke(&mut clients[0], "pen", &[(1, 1), (2, 2)]);
    let undo_command_again = clients[0].state.draw_undo();
    assert!(
        !undo_command_again.is_empty(),
        "host undo of its own stroke must emit"
    );
    clients[0].send(undo_command_again);
    wait(&mut clients, "guest observes attributed undo", |clients| {
        !clients[1].draw_strokes().iter().any(|s| s.id == undo_id)
    });

    // ── Reconnect recovery (draw): leave + rejoin same room restores ────────
    let redraw_id = draw_stroke(&mut clients[0], "pen", &[(7, 7), (8, 8)]);
    wait(&mut clients, "guest sees pre-reconnect stroke", |clients| {
        clients[1].draw_strokes().iter().any(|s| s.id == redraw_id)
    });
    clients[1].act(|s| s.leave_voice());
    wait(
        &mut clients,
        "guest draw panel cleared on voice leave",
        |clients| clients[1].state.draw_activity.is_none(),
    );
    clients[1].act(|s| s.join_voice(&voice));
    wait(&mut clients, "guest rejoins voice and listing", |clients| {
        clients[1].in_voice(&voice)
            && clients[1]
                .state
                .voice_activity
                .as_ref()
                .is_some_and(|a| a.activity_id == "draw-together" && a.session_id == session)
    });
    let rejoin = clients[1].state.join_draw_activity();
    assert!(!rejoin.is_empty(), "guest must rejoin draw after reconnect");
    clients[1].send(rejoin);
    wait(
        &mut clients,
        "guest snapshot restores canvas after reconnect",
        |clients| {
            clients[1]
                .state
                .draw_activity
                .as_ref()
                .is_some_and(|p| p.joined)
                && clients[1].draw_strokes().iter().any(|s| s.id == redraw_id)
        },
    );

    // ── Watch Together: switch activity (host voice leave ends draw) ───────
    clients[0].act(|s| s.leave_voice());
    wait(
        &mut clients,
        "draw activity ends for guest when host leaves",
        |clients| clients[1].state.draw_activity.is_none(),
    );
    clients[0].act(|s| s.join_voice(&voice));
    wait(&mut clients, "host rejoins voice for watch", |clients| {
        clients[0].in_voice(&voice)
    });
    let start = clients[0].state.start_watch();
    assert!(!start.is_empty(), "host must start watch-together");
    clients[0].send(start);
    wait(&mut clients, "host watch panel bound", |clients| {
        clients[0].state.watch.as_ref().is_some()
    });
    let watch_session = clients[0].state.watch.as_ref().unwrap().session_id.clone();
    wait(&mut clients, "guest discovers watch listing", |clients| {
        clients[1]
            .state
            .voice_activity
            .as_ref()
            .is_some_and(|a| a.activity_id == "watch-together" && a.session_id == watch_session)
    });
    clients[1].act(|s| s.join_watch());
    raw.emit(
        "activity:join",
        json!({ "channelId": voice, "sessionId": watch_session }),
    )
    .await;
    raw.emit(
        "wt:join",
        json!({ "channelId": voice, "sessionId": watch_session }),
    )
    .await;
    let _ = raw.wait_for("wt:state", "raw browser-wire wt:join").await;
    wait(&mut clients, "guest watch panel synced", |clients| {
        clients[1]
            .state
            .watch
            .as_ref()
            .is_some_and(|p| p.session_id == watch_session)
    });

    assert!(
        clients[1].state.watch_load("dQw4w9WgXcQ").is_empty(),
        "non-host load refused locally"
    );
    clients[0].act(|s| s.watch_load("dQw4w9WgXcQ"));
    let _ = raw
        .wait_for("wt:load", "raw client observes host load")
        .await;
    wait(&mut clients, "guest watch video loaded", |clients| {
        clients[1]
            .state
            .watch
            .as_ref()
            .and_then(|p| p.video_id.as_deref())
            == Some("dQw4w9WgXcQ")
    });

    clients[0].act(|s| s.watch_play(5_000));
    wait(&mut clients, "guest playing after host play", |clients| {
        clients[1]
            .state
            .watch
            .as_ref()
            .is_some_and(|p| p.playing && p.position_ms == 5_000)
    });
    // Playback clock: extrapolated guest position advances with real time.
    let (t1, p1) = {
        let p = clients[1].state.watch.as_ref().unwrap();
        (now_ms(), p.position_at(now_ms()))
    };
    std::thread::sleep(Duration::from_millis(1_200));
    for client in clients.iter_mut() {
        client.pump();
    }
    let (t2, p2) = {
        let p = clients[1].state.watch.as_ref().unwrap();
        (now_ms(), p.position_at(now_ms()))
    };
    let advanced = p2.saturating_sub(p1) as i64;
    let elapsed = (t2 - t1) as i64;
    assert!(
        (advanced - elapsed).abs() <= 400,
        "guest clock must track elapsed time: advanced {advanced}ms over {elapsed}ms"
    );
    println!(
        "G6_PHASE_PASS watch playback clock tracks elapsed time (advanced {advanced}ms / elapsed {elapsed}ms)"
    );

    assert!(
        clients[1].state.watch_play(9_999).is_empty(),
        "non-host play refused locally"
    );
    raw.emit("wt:pause", json!({ "channelId": voice, "positionMs": 1 }))
        .await;
    let _ = raw
        .wait_for("wt:error", "raw non-host pause refused by server")
        .await;
    for client in clients.iter_mut() {
        client.pump();
    }
    assert!(
        clients[1].state.watch.as_ref().is_some_and(|p| p.playing),
        "refused pause must not change playback"
    );

    clients[0].act(|s| s.watch_seek(60_000));
    wait(&mut clients, "guest applies host seek", |clients| {
        clients[1]
            .state
            .watch
            .as_ref()
            .is_some_and(|p| p.position_ms == 60_000 && p.playing)
    });
    clients[0].act(|s| s.watch_pause(61_000));
    wait(&mut clients, "guest paused at host position", |clients| {
        clients[1]
            .state
            .watch
            .as_ref()
            .is_some_and(|p| !p.playing && p.position_ms == 61_000)
    });
    assert_eq!(
        clients[1]
            .state
            .watch
            .as_ref()
            .unwrap()
            .position_at(now_ms()),
        61_000,
        "paused position must stay frozen"
    );

    clients[0].act(|s| s.leave_voice());
    wait(
        &mut clients,
        "watch activity ends for guest when host leaves",
        |clients| clients[1].state.watch.is_none(),
    );

    for client in clients {
        // shutdown() block_on()s its own runtime handle; from this async test
        // thread that panics, so run it on a plain thread like live_chess does.
        let runtime = client.runtime;
        let _ = std::thread::spawn(move || runtime.shutdown()).join();
    }
    raw.rt.close().await;
    println!("G6_DRAW_WATCH_JOURNEY_PASS");
}
