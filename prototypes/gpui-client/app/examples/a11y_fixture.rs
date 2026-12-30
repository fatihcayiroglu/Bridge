//! a11y_fixture: TEST HARNESS (workstream G4), not a product mode. It is not built into `bridge-gpui`.
//!
//! It opens the real `ClientView` in a real window with the real AccessKit adapter. The network backend is
//! replaced by the same kind of scripted peer the headless tests use (`backend::link`), answering the client's
//! commands with fixed fixture data. Screen-reader probes (UIA on Windows, AT-SPI on Linux) can then see a
//! populated channel list, a message list with right-to-left rows, and periodic incoming messages that drive
//! the live announcement node, without a Bridge server on the probe host. Evidence produced with it is labelled
//! fixture evidence. The real client against a real server is probed separately.
//!
//!   cargo run --example a11y_fixture -- [--exit-after SECS] [--log FILE] [--arrivals N] [--arrival-every SECS] [--no-activate]
//! On Windows, `--no-activate` leaves the window hidden for the probe to show without taking the foreground.
//! The log names commands and text lengths only, never message text.

use std::{
    io::Write,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use bridge_gpui_client::{
    backend,
    i18n::{self, Msg},
    spawn_event_pump,
    state::{Command, ConnState, NetEvent},
    ui,
};
use bridge_net::{Channel, Message, MessagePage, Server, User};
use gpui::{
    App, Application, Bounds, TitlebarOptions, WindowBounds, WindowOptions, prelude::*, px, size,
};
use serde_json::json;

type Log = Arc<Mutex<Box<dyn Write + Send>>>;

fn log(l: &Log, start: Instant, line: &str) {
    let mut w = l.lock().unwrap();
    let _ = writeln!(w, "{:>8.3} {line}", start.elapsed().as_secs_f64());
    let _ = w.flush();
}

const CHANNEL: &str = "fx-c1";

fn server() -> Server {
    serde_json::from_value(json!({"_id": "fx-s1", "name": "Fixture sunucusu"})).unwrap()
}
fn channels() -> Vec<Channel> {
    [
        (CHANNEL, "genel", "text"),
        ("fx-c2", "duyurular", "text"),
        ("fx-v1", "Sohbet", "voice"),
    ]
    .into_iter()
    .map(|(id, name, kind)| {
        serde_json::from_value(json!({"_id": id, "serverId": "fx-s1", "name": name, "type": kind}))
            .unwrap()
    })
    .collect()
}
fn message(id: &str, channel: &str, author: &str, user: &str, at: f64, text: &str) -> Message {
    serde_json::from_value(json!({"_id": id, "channelId": channel, "userId": user, "displayName": author, "content": text, "createdAt": at})).unwrap()
}
/// Fixed fixture history: Turkish, English, Arabic and Hebrew rows (the RTL rows exercise text direction).
fn history(channel: &str) -> Vec<Message> {
    let texts = [
        ("Ece", "u2", "#0 Günaydın, bugün toplantı var mı?"),
        ("Ali", "u3", "#1 Yes, at 14:00 in the voice room."),
        ("Leyla", "u4", "مرحبا بالجميع #2"),
        ("Noa", "u5", "שלום לכולם #3"),
        ("Ece", "u2", "#4 Sunumu paylaşacağım 👩‍🔬"),
    ];
    texts
        .iter()
        .enumerate()
        .map(|(i, (a, u, t))| {
            message(
                &format!("{channel}-h{i}"),
                channel,
                a,
                u,
                1_000.0 + i as f64,
                t,
            )
        })
        .collect()
}
/// Fixed incoming messages, sent one at a time after the history is shown.
fn arrival(n: u32) -> Message {
    let (author, user, text) = match n % 3 {
        0 => ("Ece", "u2", format!("Yeni fixture mesajı {n}")),
        1 => ("Leyla", "u4", format!("رسالة جديدة {n}")),
        _ => ("Ali", "u3", format!("New fixture message {n}")),
    };
    message(
        &format!("{CHANNEL}-a{n}"),
        CHANNEL,
        author,
        user,
        2_000.0 + n as f64,
        &text,
    )
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let arg = |n: &str| {
        args.iter()
            .position(|a| a == n)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    let no_activate = args.iter().any(|arg| arg == "--no-activate");
    let exit_after: Option<u64> = arg("--exit-after").and_then(|s| s.parse().ok());
    let arrivals: u32 = arg("--arrivals").and_then(|s| s.parse().ok()).unwrap_or(3);
    let every = Duration::from_secs(
        arg("--arrival-every")
            .and_then(|s| s.parse().ok())
            .unwrap_or(5),
    );
    let start = Instant::now();
    let sink: Box<dyn Write + Send> = match arg("--log") {
        Some(path) => Box::new(std::fs::File::create(path).expect("fixture log")),
        None => Box::new(std::io::stderr()),
    };
    let flog: Log = Arc::new(Mutex::new(sink));
    log(
        &flog,
        start,
        &format!(
            "fixture_start locale={} pid={} no_activate={no_activate}",
            i18n::locale().code(),
            std::process::id()
        ),
    );

    let (link, mut peer) = backend::link();
    let backend::BackendLink { commands, events } = link;
    let (history_tx, history_rx) = std::sync::mpsc::channel::<()>();

    // Scripted peer: answers like the server contract (bridge-net) would, on its own thread.
    let tx = peer.events.clone();
    let plog = flog.clone();
    std::thread::spawn(move || {
        let me: User = serde_json::from_value(
            json!({"_id": "u1", "username": "fixture", "displayName": "Ben"}),
        )
        .unwrap();
        let _ = tx.send(NetEvent::LoggedIn { user: me });
        let _ = tx.send(NetEvent::Connection(ConnState::Online));
        let mut acks = 0u32;
        while let Some(cmd) = peer.commands.blocking_recv() {
            match cmd {
                Command::LoadServers { query } => {
                    log(&plog, start, "cmd LoadServers");
                    let _ = tx.send(NetEvent::Servers {
                        query,
                        result: Ok(vec![server()]),
                    });
                }
                Command::LoadChannels { query, server_id } => {
                    log(&plog, start, "cmd LoadChannels");
                    let _ = tx.send(NetEvent::Channels {
                        query,
                        server_id,
                        result: Ok(bridge_net::ChannelList::new(channels(), vec![])),
                    });
                }
                Command::LoadHistory { channel_id, cursor } => {
                    log(
                        &plog,
                        start,
                        &format!("cmd LoadHistory older={}", cursor.is_some()),
                    );
                    let messages = if cursor.is_some() {
                        vec![]
                    } else {
                        history(&channel_id)
                    };
                    let first = cursor.is_none() && channel_id == CHANNEL;
                    let page = MessagePage {
                        messages,
                        has_more: false,
                        next_cursor: None,
                        prev_cursor: None,
                    };
                    let _ = tx.send(NetEvent::History {
                        channel_id,
                        page,
                        older: cursor.is_some(),
                    });
                    log(&plog, start, "fixture_history_delivered");
                    if first {
                        let _ = history_tx.send(());
                    }
                }
                Command::Send {
                    channel_id,
                    content,
                    ack_id,
                    ..
                } => {
                    acks += 1;
                    // Text length only: the probe's typed text is never written to the log.
                    log(
                        &plog,
                        start,
                        &format!("cmd Send len={} (acked)", content.chars().count()),
                    );
                    let id = format!("{channel_id}-sent{acks}");
                    let _ = tx.send(NetEvent::SendAcked {
                        ack_id,
                        message_id: id.clone(),
                    });
                    let _ = tx.send(NetEvent::Message(message(
                        &id,
                        &channel_id,
                        "Ben",
                        "u1",
                        5_000.0 + acks as f64,
                        &content,
                    )));
                }
                Command::Shutdown => break,
                other => {
                    let name = format!("{other:?}");
                    log(
                        &plog,
                        start,
                        &format!("cmd {}", name.split([' ', '{', '(']).next().unwrap_or("?")),
                    );
                }
            }
        }
    });

    // Incoming messages from other users while the channel is open (they drive the live announcement node).
    let atx = peer.events.clone();
    let alog = flog.clone();
    std::thread::spawn(move || {
        if history_rx.recv_timeout(Duration::from_secs(60)).is_err() {
            log(&alog, start, "fixture_no_history_no_arrivals");
            return;
        }
        for n in 0..arrivals {
            std::thread::sleep(every);
            if atx.send(NetEvent::Message(arrival(n))).is_err() {
                break;
            }
            log(&alog, start, &format!("fixture_arrival n={n}"));
        }
    });

    Application::new().run(move |cx: &mut App| {
        ui::bind_keys(cx);
        let bounds = Bounds::centered(None, size(px(1100.), px(720.)), cx);
        let cmd = commands.clone();
        let title = format!("{} — a11y fixture", i18n::t(Msg::AppWindowTitle));
        let window = cx
            .open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(bounds)),
                    titlebar: Some(TitlebarOptions {
                        title: Some(title.into()),
                        ..Default::default()
                    }),
                    app_id: Some("bridge-gpui-a11y-fixture".into()),
                    focus: !no_activate,
                    show: !cfg!(target_os = "windows") || !no_activate,
                    ..Default::default()
                },
                move |window, cx| cx.new(|cx| ui::ClientView::new(cmd, window, cx)),
            )
            .unwrap();
        let view = window
            .update(cx, |_, _, cx| cx.entity().downgrade())
            .unwrap();
        spawn_event_pump(view, events, cx);
        if !no_activate {
            cx.activate(true);
        }
        if let Some(secs) = exit_after {
            cx.spawn(async move |cx| {
                cx.background_executor()
                    .timer(Duration::from_secs(secs))
                    .await;
                let _ = cx.update(|cx| cx.quit());
            })
            .detach();
        }
    });
    log(&flog, start, "fixture_exit");
}
