//! Text between two native clients and a REAL Bridge server, all through the client's own state
//! and backend: messages, reactions, edits, deletion, threads, files, direct and group
//! conversations, search, notifications and moderation. Run explicitly with `BRIDGE_G6_URL`
//! pointing to a disposable loopback lab, and `HOME` to a folder that may receive downloads.

use std::{
    env, fs, thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use bridge_gpui_client::{
    backend::{BackendLink, Credentials, NetworkRuntime, start_network},
    i18n::Locale,
    messaging::{ConvKey, report::Reason},
    search::Hit,
    state::{AppState, ChannelLog, Command, Delivery, Row},
    video::VideoTiles,
};
use bridge_net::{Api, random_id};

fn now_ms() -> f64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    now.as_millis() as f64
}

struct Client {
    state: AppState,
    link: BackendLink,
    runtime: NetworkRuntime,
}

impl Client {
    fn connect(base: &str, username: &str, password: &str) -> Self {
        let credentials = Credentials {
            base_url: base.to_owned(),
            username: username.to_owned(),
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

    /// What a click or a key does: the state decides which commands follow.
    fn act(&mut self, action: impl FnOnce(&mut AppState) -> Vec<Command>) {
        let commands = action(&mut self.state);
        assert!(!commands.is_empty(), "the state offers this action");
        self.send(commands);
    }

    fn send(&self, commands: Vec<Command>) {
        for command in commands {
            self.link.commands.send(command).expect("command channel");
        }
    }

    fn pump(&mut self) {
        while let Ok(event) = self.link.events.try_recv() {
            let commands = self.state.apply(event);
            self.send(commands);
        }
    }

    fn log(&self) -> &ChannelLog {
        self.state.current_log().expect("an open log")
    }

    /// The one row with this text. Between the broadcast and the private ack the sender has two
    /// (the broadcast does not say whose send it answers): that is not settled yet, and a second
    /// one that stays runs into the time-out.
    fn row(&self, text: &str) -> Option<&Row> {
        let rows = &self.state.current_log()?.rows;
        let mut found = rows.iter().filter(|r| r.content == text);
        let row = found.next();
        row.filter(|_| found.next().is_none())
    }

    fn gone(&self, text: &str) -> bool {
        let log = self.state.current_log();
        log.is_some_and(|log| log.rows.iter().all(|r| r.content != text))
    }

    fn sent(&self, text: &str) -> Option<String> {
        let row = self.row(text)?;
        (row.delivery == Delivery::Sent).then(|| row.id.clone())
    }

    fn reactions(&self, row: &str, emoji: &str) -> usize {
        let meta = self.state.row_meta(row);
        meta.and_then(|m| m.reactions.get(emoji))
            .map_or(0, Vec::len)
    }

    fn thread(&self) -> Option<&ChannelLog> {
        let pane = self.state.inbox.thread.as_ref()?;
        pane.thread.as_ref().map(|_| &pane.log)
    }

    fn me(&self) -> String {
        self.state.me.as_ref().expect("signed in").id.clone()
    }
}

struct Lab([Client; 2]);

impl Lab {
    fn wait(&mut self, phase: &str, ready: impl Fn(&Client, &Client) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(15);
        while !ready(&self.0[0], &self.0[1]) {
            if Instant::now() >= deadline {
                for c in &self.0 {
                    let s = &c.state;
                    let errors = s.moderation.as_ref().map(|m| &m.last_action_error);
                    eprintln!(
                        "{:?} {:?} {errors:?} {:?}",
                        s.last_error, s.inbox.notice, s.inbox.report
                    );
                    eprintln!("  {:?}", s.current_log().map(|l| &l.rows));
                }
                panic!("timed out: {phase}");
            }
            for client in &mut self.0 {
                client.pump();
            }
            thread::sleep(Duration::from_millis(10));
        }
        println!("MESSAGING_PHASE_PASS {phase}");
    }
}

fn fixture(base: &str, names: &[String; 2], password: &str) -> (String, String) {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let api = Api::new(base).expect("isolated fixture endpoint");
        let owner = api.register(&names[0], password, "Owner").await.unwrap();
        let server = api.create_server(&owner.token, "Text Fixture").await;
        let server = server.unwrap();
        let channel = api.create_channel(&owner.token, &server.id, "text-room");
        let channel = channel.await.unwrap();
        let member = api.register(&names[1], password, "Member").await.unwrap();
        let invite = api.create_invite(&owner.token, &server.id).await.unwrap();
        api.use_invite(&member.token, &invite).await.unwrap();
        (server.id, channel.id)
    })
}

/// A valid one-pixel PNG.
const PIXEL: &[u8] = &[
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0,
    1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 13, 0x49, 0x44, 0x41, 0x54,
    0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0, 0x1f, 0, 5, 0, 1, 0xff, 0x89, 0x99, 0x3d, 0x1d, 0, 0,
    0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
];

#[test]
fn two_native_clients_talk() {
    let base = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    assert!(base.starts_with("http://127.0.0.1:") || base.starts_with("http://localhost:"));
    let unique = random_id("m1");
    let names = ["m1a", "m1b"].map(|prefix| format!("{prefix}{}", &unique[3..13]));
    let password = random_id("M1test!");
    let (server, channel) = fixture(&base, &names, &password);
    let connect = |name: &String| Client::connect(&base, name, &password);
    let mut lab = Lab(names.each_ref().map(connect));
    lab.wait("both see the channel", |a, b| {
        [a, b].iter().all(|c| c.state.channel(&channel).is_some())
    });
    let ids = [lab.0[0].me(), lab.0[1].me()];
    for c in &mut lab.0 {
        if c.state.selected_server.as_ref() != Some(&server) {
            c.act(|s| s.select_server(&server));
        }
        if c.state.selected_channel.as_ref() != Some(&channel) {
            c.act(|s| s.select_channel(&channel));
        }
    }
    lab.wait("both opened it", |a, b| {
        [a, b].iter().all(|c| {
            let log = c.state.current_log();
            log.is_some_and(|l| l.loaded)
        })
    });

    messages(&mut lab);
    threads(&mut lab);
    files(&mut lab);
    conversations(&mut lab, &ids);
    lab.0[0].act(|s| s.select_channel(&channel));
    lab.0[1].act(|s| s.select_channel(&channel));
    search_and_notifications(&mut lab, &server, &ids);
    reports(&mut lab, &server);
    moderation(&mut lab, &server, &ids[1], &password);
    // Long enough for an unanswered request to give up: none may have been.
    let settled = Instant::now();
    lab.wait("nothing failed quietly", |a, b| {
        for c in [a, b] {
            assert_eq!(c.state.last_error, None);
        }
        settled.elapsed() > Duration::from_secs(11)
    });
    for client in lab.0 {
        client.runtime.shutdown().expect("clean shutdown");
    }
}

fn messages(lab: &mut Lab) {
    lab.0[0].act(|s| s.submit("merhaba dünya", now_ms()));
    assert!(lab.0[0].row("merhaba dünya").is_some(), "shown at once");
    lab.wait("a message arrives once on both sides", |a, b| {
        a.sent("merhaba dünya").is_some() && a.sent("merhaba dünya") == b.sent("merhaba dünya")
    });
    let id = lab.0[0].sent("merhaba dünya").unwrap();
    lab.0[1].act(|s| s.toggle_reaction(&id, "👍", now_ms()));
    lab.wait("a reaction is seen by both", |a, b| {
        a.reactions(&id, "👍") == 1 && b.reactions(&id, "👍") == 1
    });
    lab.0[0].act(|s| s.toggle_reaction(&id, "👍", now_ms()));
    lab.wait("a second one adds up", |a, b| {
        a.reactions(&id, "👍") == 2 && b.reactions(&id, "👍") == 2
    });
    lab.0[1].act(|s| s.toggle_reaction(&id, "👍", now_ms()));
    lab.wait("and is taken back", |a, b| {
        a.reactions(&id, "👍") == 1 && b.reactions(&id, "👍") == 1
    });

    assert_eq!(lab.0[1].state.begin_edit(&id), None, "not one's own");
    assert!(lab.0[1].state.delete_row(&id, now_ms()).is_empty());
    let draft = lab.0[0].state.begin_edit(&id);
    assert_eq!(draft.as_deref(), Some("merhaba dünya"));
    lab.0[0].act(|s| s.submit("merhaba evren", now_ms()));
    lab.wait("an edit replaces the text on both sides", |a, b| {
        [a, b].iter().all(|c| {
            let edited = c.state.row_meta(&id).is_some_and(|m| m.edited);
            edited && c.sent("merhaba evren").as_ref() == Some(&id)
        })
    });
    // The new version is the base of the next edit.
    assert!(lab.0[0].state.begin_edit(&id).is_some());
    lab.0[0].act(|s| s.submit("merhaba yine", now_ms()));
    lab.wait("a second edit works too", |a, b| {
        a.sent("merhaba yine").is_some() && b.sent("merhaba yine").is_some()
    });

    lab.0[1].act(|s| s.submit("silinecek", now_ms()));
    lab.wait("the member writes", |a, b| {
        a.sent("silinecek").is_some() && b.sent("silinecek").is_some()
    });
    let id = lab.0[1].sent("silinecek").unwrap();
    lab.0[1].act(|s| s.delete_row(&id, now_ms()));
    lab.wait("a deleted message is gone from both", |a, b| {
        a.gone("silinecek") && b.gone("silinecek")
    });
    lab.0[1].act(|s| s.submit("sahibin sildiği", now_ms()));
    lab.wait("the member writes again", |a, b| {
        a.sent("sahibin sildiği").is_some() && b.sent("sahibin sildiği").is_some()
    });
    let id = lab.0[0].sent("sahibin sildiği").unwrap();
    lab.0[0].act(|s| s.delete_row(&id, now_ms()));
    lab.wait("the owner deletes another's message", |a, b| {
        a.gone("sahibin sildiği") && b.gone("sahibin sildiği")
    });
}

fn threads(lab: &mut Lab) {
    let id = lab.0[0].sent("merhaba yine").unwrap();
    for c in &mut lab.0 {
        c.act(|s| s.open_thread(&id));
    }
    lab.wait("both open the thread", |a, b| {
        a.thread().is_some() && b.thread().is_some()
    });
    lab.0[1].state.set_composer_target(true);
    lab.0[1].act(|s| s.submit("konuda yanıt", now_ms()));
    let replies = |c: &Client| {
        let rows = c.thread().map_or(&[][..], |l| &l.rows[..]);
        let sent = |r: &&Row| r.content == "konuda yanıt" && r.delivery == Delivery::Sent;
        rows.iter().filter(sent).count()
    };
    lab.wait("a reply appears once in both panes", |a, b| {
        replies(a) == 1 && replies(b) == 1
    });
    assert!(lab.0[0].gone("konuda yanıt"), "not in the channel");
    lab.wait("the channel row counts it", |a, b| {
        let count = |c: &Client| c.state.row_meta(&id).map_or(0, |m| m.thread_count);
        count(a) == 1 && count(b) == 1
    });
    for c in &mut lab.0 {
        c.act(AppState::close_thread);
    }
}

fn files(lab: &mut Lab) {
    let attached = |c: &Client, name: &str| {
        let log = c.log();
        let mut rows = log.rows.iter().filter(|r| r.delivery == Delivery::Sent);
        let row = rows.find(|r| {
            let file = log.meta.get(&r.id).and_then(|m| m.attachment.as_ref());
            file.is_some_and(|a| a.file_name == name)
        });
        row.map(|r| r.id.clone())
    };
    lab.0[0].act(|s| s.attach_file("nokta.png", PIXEL.to_vec(), now_ms()));
    lab.wait("a picture arrives and is loaded for display", |a, b| {
        attached(a, "nokta.png").is_some()
            && attached(b, "nokta.png").is_some_and(|id| {
                let meta = b.state.row_meta(&id).unwrap();
                let url = &meta.attachment.as_ref().unwrap().url;
                b.state.attachment_bytes(url).is_some()
            })
    });

    // Above the single-request limit: sent in parts, from disk.
    let home = std::path::PathBuf::from(env::var("HOME").expect("a scratch HOME"));
    let line = b"Bridge parca parca gonderilen dosya.\n";
    let big: Vec<u8> = line.iter().copied().cycle().take(9 * 1024 * 1024).collect();
    let source = home.join("kaynak.txt");
    fs::write(&source, &big).unwrap();
    lab.0[1].act(|s| s.attach_file_path("uzun.txt", source, big.len() as u64, now_ms()));
    lab.wait("a large file arrives", |a, b| {
        attached(a, "uzun.txt").is_some() && attached(b, "uzun.txt").is_some()
    });
    let id = attached(&lab.0[0], "uzun.txt").unwrap();
    lab.0[0].state.inbox.notice = None;
    lab.0[0].act(|s| s.save_attachment(&id));
    lab.wait("and is saved", |a, _| a.state.inbox.notice.is_some());
    let notice = lab.0[0].state.inbox.notice.clone().unwrap();
    let saved = fs::read_dir(&home)
        .unwrap()
        .chain(fs::read_dir(home.join("Downloads")).into_iter().flatten());
    let saved = saved.map(|f| f.unwrap().path());
    let saved = saved.filter(|p| p.file_name().is_some_and(|n| n == "uzun.txt"));
    let saved: Vec<_> = saved.collect();
    assert_eq!(saved.len(), 1, "{notice}");
    assert!(fs::read(&saved[0]).unwrap() == big, "the same bytes");
}

fn conversations(lab: &mut Lab, ids: &[String; 2]) {
    lab.0[0].act(|s| s.open_dm(&ids[1]));
    lab.wait("a direct conversation opens", |a, _| {
        matches!(a.state.inbox.selected, Some(ConvKey::Dm(_)))
    });
    lab.0[0].act(|s| s.submit("özel merhaba", now_ms()));
    lab.wait("the other side hears of it", |a, b| {
        a.sent("özel merhaba").is_some() && b.state.inbox.convs.iter().any(|c| c.unread == 1)
    });
    let key = lab.0[0].state.inbox.selected.clone().unwrap();
    lab.0[1].act(|s| s.select_conversation(&key));
    lab.wait("and reads it", |_, b| {
        let unread = b.state.inbox.convs.iter().any(|c| c.unread > 0);
        b.sent("özel merhaba").is_some() && !unread
    });
    let id = lab.0[1].sent("özel merhaba").unwrap();
    lab.0[1].act(|s| s.toggle_reaction(&id, "❤️", now_ms()));
    lab.wait("a reaction in a direct conversation", |a, b| {
        a.reactions(&id, "❤️") == 1 && b.reactions(&id, "❤️") == 1
    });
    lab.0[1].act(|s| s.submit("özel yanıt", now_ms()));
    lab.wait("an answer, once on both sides", |a, b| {
        a.sent("özel yanıt").is_some() && b.sent("özel yanıt").is_some()
    });

    lab.0[1].act(|s| s.create_group("Üçlü", std::slice::from_ref(&ids[0])));
    let group = |c: &Client| {
        let mut keys = c.state.inbox.convs.iter().map(|c| c.key.clone());
        keys.find(|k| matches!(k, ConvKey::Group(_)))
    };
    lab.wait("a group appears for both", |a, b| {
        group(a).is_some() && group(b).is_some()
    });
    let key = group(&lab.0[0]).unwrap();
    for c in &mut lab.0 {
        if c.state.inbox.selected.as_ref() != Some(&key) {
            c.act(|s| s.select_conversation(&key));
        }
    }
    lab.0[0].act(|s| s.submit("gruba merhaba", now_ms()));
    lab.wait("a group message, once on both sides", |a, b| {
        a.sent("gruba merhaba").is_some() && b.sent("gruba merhaba").is_some()
    });
}

fn search_and_notifications(lab: &mut Lab, server: &str, ids: &[String; 2]) {
    lab.0[1].act(|s| s.submit("/ara yine", now_ms()));
    lab.wait("search finds the edited message", |_, b| {
        let hits = b.state.search.as_ref().map_or(&[][..], |s| &s.hits[..]);
        let text = |h: &Hit| matches!(h, Hit::Message { message } if message.message.content == "merhaba yine");
        hits.iter().any(text)
    });
    lab.0[1].act(|s| s.submit("/ara silinecek", now_ms()));
    lab.wait("and not a deleted one", |_, b| {
        let search = b.state.search.as_ref();
        search.is_some_and(|s| !s.loading && s.error.is_none() && s.hits.is_empty())
    });

    // Whoever has the channel open has read it: the member looks elsewhere.
    let channel = lab.0[1].state.selected_channel.clone().unwrap();
    let elsewhere = lab.0[1].state.inbox.convs[0].key.clone();
    lab.0[1].act(|s| s.select_conversation(&elsewhere));
    let mention = format!("<@{}> bakar mısın", ids[1]);
    lab.0[0].act(|s| s.submit(&mention, now_ms()));
    lab.wait("a mention elsewhere is counted", |a, b| {
        a.sent(&mention).is_some() && b.state.inbox.mentions == 1
    });
    let mentioned = |c: &Client| {
        let items = c.state.notifications.as_ref().map_or(&[][..], |n| &n.items);
        items.iter().any(|i| i.kind == "mention")
    };
    lab.0[1].act(|s| s.load_inbox("all"));
    lab.wait("and is in the notifications", |_, b| mentioned(b));
    lab.0[1].act(|s| s.select_channel(&channel));
    lab.wait("the channel shows it", |_, b| b.sent(&mention).is_some());
    lab.0[1].act(|s| s.load_inbox("all"));
    lab.wait("which makes it read", |_, b| {
        let n = b.state.notifications.as_ref();
        n.is_some_and(|n| !n.loading) && !mentioned(b)
    });
    lab.0[1].act(|s| s.load_notification_prefs(server));
    lab.wait("preferences load", |_, b| {
        let n = b.state.notifications.as_ref();
        n.is_some_and(|n| n.prefs.is_some())
    });
    let muted = |c: &Client| {
        let prefs = c
            .state
            .notifications
            .as_ref()
            .and_then(|n| n.prefs.as_ref());
        prefs.is_some_and(|p| p.channels.iter().any(|c| c.level == "mute"))
    };
    lab.0[1].act(|s| s.submit("/sessiz", now_ms()));
    lab.wait("a channel is muted", |_, b| muted(b));
    lab.0[1].act(|s| s.submit("/sessiz", now_ms()));
    lab.wait("and heard again", |_, b| !muted(b));
}

/// The owner reports what the member wrote, sees what was reported even though the member
/// changed it, and handles the reports.
fn reports(lab: &mut Lab, server: &str) {
    lab.0[1].act(|s| s.submit("kötü söz", now_ms()));
    lab.wait("something to report", |a, b| {
        a.sent("kötü söz").is_some() && b.sent("kötü söz").is_some()
    });
    let id = lab.0[0].sent("kötü söz").unwrap();
    assert!(!lab.0[1].state.begin_report(&id, false), "one's own");
    let report = |lab: &mut Lab, id: &str, in_thread: bool, reason: Reason| {
        lab.0[0].state.inbox.notice = None;
        assert!(lab.0[0].state.begin_report(id, in_thread));
        lab.0[0].state.choose_report_reason(reason);
        lab.0[0].act(|s| s.submit_report("canlı deneme"));
        lab.wait("a report is accepted", |a, _| {
            a.state.inbox.report.is_none() && a.state.inbox.notice.is_some()
        });
        lab.0[0].state.inbox.notice.clone().unwrap()
    };
    let first = report(lab, &id, false, Reason::Harassment);
    let again = report(lab, &id, false, Reason::Harassment);
    assert_ne!(first, again, "the second says there was one already");

    assert!(lab.0[1].state.begin_edit(&id).is_some());
    lab.0[1].act(|s| s.submit("iyi söz", now_ms()));
    lab.wait("the author changes it", |a, _| a.sent("iyi söz").is_some());
    let parent = lab.0[0].sent("merhaba yine").unwrap();
    lab.0[0].act(|s| s.open_thread(&parent));
    let reply = |c: &Client| {
        let rows = &c.thread()?.rows;
        let reply = rows.iter().find(|r| r.content == "konuda yanıt")?;
        c.state
            .can_report(&reply.id, true)
            .then(|| reply.id.clone())
    };
    lab.wait("the reply can be reported", |a, _| reply(a).is_some());
    let reply = reply(&lab.0[0]).unwrap();
    report(lab, &reply, true, Reason::Spam);
    lab.0[0].act(AppState::close_thread);

    lab.0[0].act(|s| s.load_reports(server));
    lab.wait("both are in the queue", |a, _| {
        let m = a.state.moderation.as_ref();
        m.is_some_and(|m| m.reports.len() == 2)
    });
    let rows = lab.0[0].state.moderation.as_ref().unwrap().reports.clone();
    let of = |id: &str| rows.iter().find(|r| r.message_id == id).unwrap();
    assert!(of(&reply).in_thread);
    let lines = of(&id).lines(Locale::En);
    assert!(lines[0].starts_with("Harassment"), "{lines:?}");
    assert_eq!(lines[1], "Member: kötü söz");
    assert!(lines.contains(&"Now: iyi söz".to_string()), "{lines:?}");
    assert!(lines.contains(&"Report note: canlı deneme".to_string()));

    for (row, resolution) in rows.iter().zip(["resolved", "dismissed"]) {
        lab.0[0].act(|s| s.resolve_report(server, &row.id, resolution));
        lab.wait("a report is handled", |a, _| {
            let m = a.state.moderation.as_ref().unwrap();
            m.reports.iter().all(|r| r.id != row.id)
        });
    }
    lab.0[0].act(|s| s.load_reports(server));
    lab.wait("and stays so", |a, _| {
        let m = a.state.moderation.as_ref().unwrap();
        !m.reports_loading && m.reports_error.is_none() && m.reports.is_empty()
    });
}

fn moderation(lab: &mut Lab, server: &str, member: &str, password: &str) {
    // What the owner may do and the member may not.
    lab.0[1].act(|s| s.load_bans(server));
    lab.wait("a member gets no ban list", |_, b| {
        let m = b.state.moderation.as_ref();
        m.is_some_and(|m| m.bans_error.is_some())
    });
    lab.0[0].act(|s| s.load_reports(server));
    lab.wait("the owner reads the reports", |a, _| {
        let m = a.state.moderation.as_ref();
        m.is_some_and(|m| !m.reports_loading && m.reports_error.is_none())
    });
    // The reports before left their own outcome.
    lab.0[0].state.moderation.as_mut().unwrap().last_action = None;
    lab.0[0].act(|s| s.timeout_member(server, member, 60_000));
    lab.wait("a member is timed out", |a, _| {
        let m = a.state.moderation.as_ref();
        m.is_some_and(|m| m.last_action.is_some() && m.last_action_error.is_none())
    });
    lab.0[1].act(|s| s.submit("susturuldum", now_ms()));
    lab.wait("and cannot write, which the row says", |a, b| {
        let failed = b.row("susturuldum");
        let failed = failed.is_some_and(|r| matches!(r.delivery, Delivery::Failed { .. }));
        failed && a.gone("susturuldum")
    });

    lab.0[0].act(|s| s.ban_member(server, member, "test"));
    let gone = |b: &Client| !b.state.servers.iter().any(|s| s.id == *server);
    lab.wait("a ban goes through, or asks for the password", |a, b| {
        let m = a.state.moderation.as_ref();
        gone(b) || m.is_some_and(|m| m.step_up_prompt.is_some())
    });
    if !gone(&lab.0[1]) {
        lab.0[0].act(|s| s.submit_step_up(password));
        lab.wait("the password is accepted", |a, _| {
            let m = a.state.moderation.as_ref();
            m.is_some_and(|m| m.step_up_prompt.is_none())
        });
        lab.0[0].act(|s| s.ban_member(server, member, "test"));
    }
    lab.wait("a banned member loses the server", |_, b| gone(b));
    lab.0[0].act(|s| s.load_bans(server));
    lab.wait("the ban is listed", |a, _| {
        let m = a.state.moderation.as_ref();
        m.is_some_and(|m| {
            m.bans
                .iter()
                .any(|b| b.user_id == *member && b.name() == "Member")
        })
    });
    // The list follows by itself.
    lab.0[0].act(|s| s.unban_member(server, member));
    lab.wait("and lifted", |a, _| {
        let m = a.state.moderation.as_ref();
        m.is_some_and(|m| !m.bans_loading && m.bans.is_empty())
    });
    lab.0[0].act(|s| s.load_audit_log(server, 50, 0));
    lab.wait("the audit log has the actions", |a, _| {
        let m = a.state.moderation.as_ref();
        m.is_some_and(|m| m.audit_log.len() >= 3)
    });
}
