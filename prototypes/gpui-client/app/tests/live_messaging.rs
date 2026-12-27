//! Text between two native clients and a REAL Bridge server, all through the client's own state
//! and backend: messages, reactions, edits, deletion, threads, files, direct and group
//! conversations, search, notifications and moderation. Run explicitly with `BRIDGE_G6_URL`
//! pointing to a disposable loopback lab, and `HOME` to a folder that may receive downloads.

mod cable;

use std::{
    env, fs, thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use bridge_gpui_client::{
    backend::{BackendLink, Credentials, NetworkRuntime, start_network},
    i18n::{self, Locale, Msg},
    messaging::{ConvKey, report::Reason},
    search::Hit,
    social::{self, FriendChange},
    state::{AppState, ChannelLog, Command, ConnState, Delivery, Panel, Row},
    theme::Theme,
    video::VideoTiles,
};
use bridge_net::{Api, LoginOutcome, PostFlag, TaskPart, random_id};
use cable::Cable;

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
        self.wait_for(15, phase, ready);
    }

    fn wait_for(&mut self, secs: u64, phase: &str, ready: impl Fn(&Client, &Client) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(secs);
        while !ready(&self.0[0], &self.0[1]) {
            if Instant::now() >= deadline {
                for c in &self.0 {
                    let s = &c.state;
                    let errors = s.moderation.as_ref().map(|m| &m.last_action_error);
                    eprintln!(
                        "{:?} {:?} {errors:?} {:?} {:?}",
                        s.last_error, s.inbox.notice, s.inbox.report, s.social.pages.list.error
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

/// The server, its text channel and its forum.
fn fixture(base: &str, names: &[String; 2], password: &str) -> [String; 3] {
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
        let forum = api.create_channel_of_kind(&owner.token, &server.id, "forum-room", "forum");
        let forum = forum.await.unwrap();
        let member = api.register(&names[1], password, "Member").await.unwrap();
        let invite = api.create_invite(&owner.token, &server.id).await.unwrap();
        api.use_invite(&member.token, &invite).await.unwrap();
        [server.id, channel.id, forum.id]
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
    let [server, channel, forum] = fixture(&base, &names, &password);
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
    pins_and_saved(&mut lab, &channel);
    friends(&mut lab, &names, &ids);
    forum_posts(&mut lab, &channel, &forum);
    polls(&mut lab);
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

/// Two devices of one person: what one wears comes to the other over the account.
#[test]
fn a_look_follows_a_person_to_their_other_device() {
    let base = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    assert!(base.starts_with("http://127.0.0.1:") || base.starts_with("http://localhost:"));
    let unique = random_id("m1");
    let names = ["m1a", "m1b"].map(|prefix| format!("{prefix}{}", &unique[3..13]));
    let password = random_id("M1test!");
    fixture(&base, &names, &password);
    let mut lab = Lab([0, 1].map(|_| Client::connect(&base, &names[0], &password)));
    let dir = env::temp_dir().join(&unique);
    fs::create_dir_all(&dir).unwrap();
    for (at, c) in lab.0.iter_mut().enumerate() {
        c.state.keep_looks_in(dir.join(format!("{at}.json")));
    }
    let online = |c: &Client| c.state.conn == Some(ConnState::Online) && c.state.me.is_some();
    lab.wait("both devices are there", |a, b| online(a) && online(b));
    let worn = |c: &Client| c.state.looks.kept().theme;
    let own = worn(&lab.0[1]);
    lab.0[0]
        .state
        .change_look(|l| l.dress(Some(Theme::Midnight)));
    lab.0[0].act(|s| s.share_look(true));
    let due = |lab: &mut Lab| {
        for c in &mut lab.0 {
            let commands = c.state.social_due();
            c.send(commands);
        }
    };
    let settle = |lab: &mut Lab, theme: Theme| {
        let deadline = Instant::now() + Duration::from_secs(15);
        while !lab.0.iter().all(|c| worn(c) == Some(theme)) {
            assert!(
                Instant::now() < deadline,
                "{:?}",
                lab.0.each_ref().map(worn)
            );
            for c in &mut lab.0 {
                c.pump();
            }
            due(lab);
            thread::sleep(Duration::from_millis(10));
        }
    };
    // The first one in the account counts, so the other device comes after it.
    let deadline = Instant::now() + Duration::from_secs(15);
    let kept = || fs::read_to_string(dir.join("0.json")).unwrap_or_default();
    let revision = |text: String| {
        let kept: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
        kept["shared"]["revision"].as_u64()
    };
    while revision(kept()) != Some(1) {
        assert!(Instant::now() < deadline, "{}", kept());
        lab.0[0].pump();
        due(&mut lab);
        thread::sleep(Duration::from_millis(10));
    }
    lab.0[1].act(|s| s.share_look(true));
    settle(&mut lab, Theme::Midnight);
    // The one that was worn there is still among the profiles.
    let profiles = lab.0[1].state.looks.profiles();
    assert!(profiles.iter().any(|l| l.theme == own), "{profiles:?}");
    // No reconnection: the server tells the other device.
    lab.0[1].state.change_look(|l| l.dress(Some(Theme::Amoled)));
    settle(&mut lab, Theme::Amoled);
    lab.0[0].state.change_look(|l| l.dress(Some(Theme::Glass)));
    settle(&mut lab, Theme::Glass);
    // One that stopped is left alone.
    lab.0[1].act(|s| s.share_look(false));
    lab.0[0].state.change_look(|l| l.dress(Some(Theme::Light)));
    let until = Instant::now() + Duration::from_secs(3);
    while Instant::now() < until {
        for c in &mut lab.0 {
            c.pump();
        }
        due(&mut lab);
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(worn(&lab.0[1]), Some(Theme::Glass));
    let _ = fs::remove_dir_all(dir);
    for client in lab.0 {
        assert_eq!(client.state.last_error, None);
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
    let quote = |c: &Client| {
        let row = c.sent("cevabım")?;
        c.state.row_meta(&row)?.quote.clone()
    };
    assert!(lab.0[0].state.begin_answer(&id));
    lab.0[0].act(|s| s.submit("cevabım", now_ms()));
    lab.wait("an answer shows on both sides what it answers", |a, b| {
        [a, b]
            .iter()
            .all(|c| quote(c).is_some_and(|q| q.id == id && q.words == "silinecek" && !q.gone))
    });
    lab.0[1].act(|s| s.delete_row(&id, now_ms()));
    lab.wait("a deleted message is gone from both", |a, b| {
        a.gone("silinecek") && b.gone("silinecek")
    });
    lab.wait("and from what answers it", |a, b| {
        [a, b]
            .iter()
            .all(|c| quote(c).is_some_and(|q| q.gone && q.words.is_empty()))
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

/// What the window asks for by itself after each event.
fn due(lab: &mut Lab) {
    for c in &mut lab.0 {
        let commands = c.state.social_due();
        c.send(commands);
    }
}

/// The owner pins for everybody, the member may not; each keeps messages for themselves.
fn pins_and_saved(lab: &mut Lab, channel: &str) {
    due(lab);
    lab.wait("the owner may pin", |a, _| a.state.can_pin());
    let id = lab.0[0].sent("merhaba yine").unwrap();
    assert!(!lab.0[1].state.can_pin());
    assert!(lab.0[1].state.set_pin(&id, true).is_empty());
    let pinned = |c: &Client| c.state.row_meta(&id).is_some_and(|m| m.pinned);
    lab.0[0].act(|s| s.set_pin(&id, true));
    lab.wait("a pinned message is seen by both", |a, b| {
        pinned(a) && pinned(b)
    });
    let listed = |c: &Client| {
        let pins = c.state.social.pins.items.as_ref()?;
        Some(pins.iter().map(|m| m.content.clone()).collect::<Vec<_>>())
    };
    lab.0[1].act(AppState::load_pins);
    lab.wait("and is in the list", |_, b| {
        listed(b).is_some_and(|l| l == ["merhaba yine"])
    });
    lab.0[0].act(|s| s.set_pin(&id, false));
    lab.wait("until it is unpinned", |a, b| !pinned(a) && !pinned(b));
    lab.0[1].act(AppState::load_pins);
    lab.wait("then the list is empty", |_, b| {
        listed(b).is_some_and(|l| l.is_empty())
    });
    // A refusal is said, though the server says nothing: the server name is not the message's.
    lab.0[0].state.inbox.notice = None;
    let forged = social::Cmd::SetPin {
        server_id: "elsewhere".into(),
        channel_id: channel.into(),
        message_id: id.clone(),
        pinned: true,
    };
    lab.0[0].send(vec![Command::Social(forged)]);
    lab.wait("a refused pin is not kept quiet", |a, _| {
        a.state.inbox.notice.is_some()
    });

    for again in [false, true] {
        lab.0[1].state.inbox.notice = None;
        lab.0[1].act(|s| s.save_row(&id));
        let said = if again {
            Msg::SavedAlready
        } else {
            Msg::SavedAdded
        };
        lab.wait("a message is saved once", |_, b| {
            b.state.inbox.notice.as_deref() == Some(i18n::t(said))
        });
    }
    let conversation = lab.0[1].state.inbox.convs.iter();
    let mut keys = conversation.map(|c| c.key.clone());
    let dm = keys.find(|k| matches!(k, ConvKey::Dm(_))).unwrap();
    lab.0[1].act(|s| s.select_conversation(&dm));
    lab.wait("the direct conversation is open", |_, b| {
        b.sent("özel merhaba").is_some()
    });
    let private = lab.0[1].sent("özel merhaba").unwrap();
    lab.0[1].act(|s| s.save_row(&private));
    lab.0[1].act(AppState::load_saved);
    let items = |c: &Client| c.state.social.saved.items.clone().unwrap_or_default();
    lab.wait("one from a direct conversation too", |_, b| {
        !b.state.social.saved.loading
    });
    if items(&lab.0[1]).len() < 2 {
        // The list was read before the second one was stored.
        lab.0[1].act(AppState::load_saved);
        lab.wait("both are listed", |_, b| items(b).len() == 2);
    }
    let saved = items(&lab.0[1]);
    let find = |text: &str| saved.iter().find(|i| i.preview == text).unwrap().id.clone();
    let (public, private) = (find("merhaba yine"), find("özel merhaba"));
    assert!(items(&lab.0[0]).is_empty());

    let at = now_ms() as i64 + 3_600_000;
    lab.0[1].act(|s| s.remind_saved(&public, Some(at)));
    let reminder = |c: &Client| items(c).iter().find(|i| i.id == public)?.remind_at;
    lab.wait("a reminder is set", |_, b| reminder(b) == Some(at));
    lab.0[1].act(|s| s.remind_saved(&public, None));
    lab.wait("and taken away", |_, b| {
        !b.state.social.saved.loading && reminder(b).is_none()
    });
    lab.0[1].act(|s| s.open_saved(&public));
    lab.wait("a saved message leads to its channel", |_, b| {
        b.state.inbox.selected.is_none() && b.state.selected_channel.as_deref() == Some(channel)
    });
    lab.0[1].act(|s| s.open_saved(&private));
    lab.wait("or to its conversation", |_, b| {
        b.state.inbox.selected.as_ref() == Some(&dm)
    });
    lab.0[1].act(|s| s.remove_saved(&private));
    lab.wait("one is removed", |_, b| items(b).len() == 1);
    lab.0[1].act(|s| s.select_channel(channel));
}

/// Until `ready`. The window asks for what is due after every event; here nobody else does.
fn wait_due(lab: &mut Lab, secs: u64, phase: &str, ready: impl Fn(&Client, &Client) -> bool) {
    let end = Instant::now() + Duration::from_secs(secs);
    loop {
        for c in &mut lab.0 {
            c.pump();
            let due = c.state.social_due();
            c.send(due);
        }
        if ready(&lab.0[0], &lab.0[1]) {
            return println!("MESSAGING_PHASE_PASS {phase}");
        }
        let seen = [&lab.0[0], &lab.0[1]].map(|c| {
            let s = &c.state.social;
            (
                s.polls.list.items.clone(),
                s.later.list.items.clone(),
                c.state.inbox.notice.clone(),
            )
        });
        assert!(Instant::now() < end, "timed out: {phase}: {seen:?}");
        thread::sleep(Duration::from_millis(20));
    }
}

fn polls(lab: &mut Lab) {
    let list = |c: &Client| c.state.social.polls.list.items.clone().unwrap_or_default();
    let votes = |c: &Client| -> Vec<(u32, bool)> {
        let polls = list(c);
        let options = polls.iter().take(1).flat_map(|p| &p.options);
        options.map(|o| (o.vote_count, o.voted_by_me)).collect()
    };
    for c in &mut lab.0 {
        c.state.show_panel(Panel::Polls);
        c.act(|s| s.open_polls(now_ms() as i64));
    }
    wait_due(lab, 15, "no polls yet", |a, b| {
        let none = |c: &Client| {
            c.state
                .social
                .polls
                .list
                .items
                .as_ref()
                .is_some_and(Vec::is_empty)
        };
        none(a) && none(b)
    });
    lab.0[1].state.write_poll(true);
    lab.0[1].act(|s| s.create_poll("Ne zaman?", "bugün\nyarın"));
    wait_due(lab, 15, "a new poll is seen by both", |a, b| {
        list(a).len() == 1 && list(b).len() == 1 && !b.state.social.polls.writing
    });
    let poll = list(&lab.0[1]).remove(0);
    assert!(poll.allow_vote_change && !poll.multi_select && poll.expires_at.is_none());
    // The owner of the server may close it, too.
    assert!(lab.0[0].state.can_manage_poll(&poll) && lab.0[1].state.can_manage_poll(&poll));

    lab.0[0].state.pick(&poll.id, "0");
    lab.0[0].act(|s| s.vote(&poll.id));
    wait_due(
        lab,
        15,
        "a vote is counted, and only its owner knows whose",
        |a, b| votes(a) == [(1, true), (0, false)] && votes(b) == [(1, false), (0, false)],
    );
    lab.0[0].state.pick(&poll.id, "1");
    lab.0[0].act(|s| s.vote(&poll.id));
    wait_due(lab, 15, "a vote is changed", |a, b| {
        votes(a) == [(0, false), (1, true)] && votes(b) == [(0, false), (1, false)]
    });
    lab.0[0].state.pick(&poll.id, "1");
    lab.0[0].act(|s| s.vote(&poll.id));
    wait_due(lab, 15, "and taken back", |a, _| {
        votes(a) == [(0, false), (0, false)]
    });

    let draft = &mut lab.0[0].state.social.polls;
    (draft.multiple, draft.fixed, draft.minutes) = (true, true, 60);
    lab.0[0].act(|s| s.create_poll("Hangileri?", "a\nb\nc"));
    wait_due(lab, 15, "the newest poll comes first", |a, b| {
        [a, b]
            .iter()
            .all(|c| list(c).len() == 2 && list(c)[0].question == "Hangileri?")
    });
    let several = list(&lab.0[1]).remove(0);
    assert!(several.multi_select && !several.allow_vote_change && several.expires_at.is_some());
    for option in ["0", "2"] {
        lab.0[1].state.pick(&several.id, option);
    }
    lab.0[1].act(|s| s.vote(&several.id));
    wait_due(lab, 15, "several choices at once", |_, b| {
        votes(b) == [(1, true), (0, false), (1, true)]
    });
    // The buttons are gone now. The server refuses, too, and nothing changes.
    lab.0[1].state.inbox.notice = None;
    lab.0[1].state.pick(&several.id, "1");
    lab.0[1].act(|s| s.vote(&several.id));
    wait_due(lab, 15, "a final vote stays", |_, b| {
        b.state.inbox.notice.is_some() && votes(b) == [(1, true), (0, false), (1, true)]
    });

    lab.0[0].act(|s| s.close_poll(&poll.id));
    wait_due(lab, 15, "a closed poll", |a, b| {
        [a, b].iter().all(|c| list(c)[1].closed)
    });
    lab.0[1].state.ask_delete_poll(Some(&poll.id));
    lab.0[1].act(AppState::delete_poll);
    wait_due(lab, 15, "a deleted poll", |a, b| {
        list(a).len() == 1 && list(b).len() == 1
    });
    lab.0[1].state.inbox.notice = None;
    lab.0[1].state.ask_delete_poll(Some(&several.id));
    lab.0[1].act(AppState::delete_poll);
    wait_due(lab, 15, "nobody deletes the poll of another", |_, b| {
        b.state.inbox.notice.is_some() && list(b).len() == 1
    });
    for c in &mut lab.0 {
        c.state.show_panel(Panel::None);
    }
}

#[test]
fn a_message_is_sent_later() {
    let base = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    let unique = random_id("s1");
    let names = ["s1a", "s1b"].map(|prefix| format!("{prefix}{}", &unique[3..13]));
    let password = random_id("S1test!");
    let [server, channel, _] = fixture(&base, &names, &password);
    let connect = |name: &String| Client::connect(&base, name, &password);
    let mut lab = Lab(names.each_ref().map(connect));
    lab.wait("both see the channel", |a, b| {
        [a, b].iter().all(|c| c.state.channel(&channel).is_some())
    });
    for c in &mut lab.0 {
        let commands = c.state.select_channel(&channel);
        c.send(commands);
    }
    lab.wait("both opened it", |a, b| {
        let open = |c: &Client| c.state.current_log().is_some_and(|l| l.loaded);
        open(a) && open(b)
    });
    let now = || now_ms() as i64;
    let waiting = |c: &Client| -> Option<Vec<String>> {
        let list = c.state.social.later.list.items.as_ref()?;
        Some(list.iter().map(|m| m.content.clone()).collect())
    };
    let idle = |c: &Client| !c.state.social.later.changing();
    for c in &mut lab.0 {
        c.state.show_panel(Panel::Later);
        c.act(|s| s.open_later(now()));
    }
    wait_due(&mut lab, 15, "nothing waits", |a, b| {
        [a, b]
            .iter()
            .all(|c| waiting(c).is_some_and(|l| l.is_empty()))
    });
    let in_an_hour = chrono::Local::now() + chrono::Duration::hours(1);
    let text_time = in_an_hour.format("%Y-%m-%d %H:%M").to_string();
    lab.0[1].act(|s| s.send_later("vazgeçilen", &text_time, now()));
    wait_due(&mut lab, 15, "it waits, for its author only", |a, b| {
        waiting(b).is_some_and(|l| l == ["vazgeçilen"]) && waiting(a).unwrap().is_empty()
    });
    let item = lab.0[1]
        .state
        .social
        .later
        .list
        .items
        .clone()
        .unwrap()
        .remove(0);
    assert_eq!(
        item.send_at / 60_000,
        in_an_hour.timestamp_millis() / 60_000
    );
    assert_eq!(item.channel_id, channel);
    // Somebody else's message is not theirs to cancel.
    lab.0[0].state.inbox.notice = None;
    lab.0[0].act(|s| {
        s.ask_cancel_later(Some(&item.id));
        s.cancel_later(now())
    });
    wait_due(&mut lab, 15, "nobody cancels for another", |a, _| {
        idle(a) && a.state.inbox.notice.is_some()
    });
    lab.0[1].act(|s| {
        s.ask_cancel_later(Some(&item.id));
        s.cancel_later(now())
    });
    wait_due(&mut lab, 15, "a cancelled message is gone", |_, b| {
        waiting(b).is_some_and(|l| l.is_empty())
    });

    // The form takes nothing sooner than 30 s; the server does. No list waits for this answer.
    let at = now() + 3_000;
    let soon = social::Cmd::Later {
        generation: 0,
        change: Some(social::LaterChange::Add {
            server_id: server,
            channel_id: channel,
            text: "vakti geldi".into(),
            at,
        }),
    };
    lab.0[1].send(vec![Command::Social(soon)]);
    // Before its time, or the message could be gone again.
    thread::sleep(Duration::from_millis(700));
    lab.0[1].act(|s| s.open_later(now()));
    wait_due(&mut lab, 15, "one more waits", |_, b| {
        waiting(b).is_some_and(|l| l == ["vakti geldi"])
    });
    wait_due(
        &mut lab,
        50,
        "both get it, and it waits no longer",
        |a, b| {
            a.sent("vakti geldi").is_some()
                && b.sent("vakti geldi").is_some()
                && waiting(b).is_some_and(|l| l.is_empty())
        },
    );
    assert!(now() >= at, "not before its time");
    for client in lab.0 {
        client.runtime.shutdown().expect("clean shutdown");
    }
}

/// An event is planned, seen by the other person at once, answered, moved, and deleted.
#[test]
fn events_are_planned_and_answered() {
    use bridge_gpui_client::social::{EventChange, EventWriting, event_ref};
    use bridge_net::{Coming, EventScope, Repeat, ServerEvent};
    let base = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    let unique = random_id("s2");
    let names = ["s2a", "s2b"].map(|prefix| format!("{prefix}{}", &unique[3..13]));
    let password = random_id("S2test!");
    let [_, channel, _] = fixture(&base, &names, &password);
    let connect = |name: &String| Client::connect(&base, name, &password);
    let mut lab = Lab(names.each_ref().map(connect));
    lab.wait("both see the channel", |a, b| {
        [a, b].iter().all(|c| c.state.channel(&channel).is_some())
    });
    for c in &mut lab.0 {
        let commands = c.state.select_channel(&channel);
        c.send(commands);
        c.state.show_panel(Panel::Events);
    }
    fn listed(c: &Client) -> &[ServerEvent] {
        let page = c.state.social.events.list.items.as_ref();
        page.map_or(&[], |page| &page.events)
    }
    let idle = |c: &Client| !c.state.social.events.changing();
    wait_due(&mut lab, 15, "nothing is planned", |a, b| {
        let empty = |c: &Client| {
            let list = &c.state.social.events.list;
            list.items.is_some() && !list.loading && listed(c).is_empty()
        };
        empty(a) && empty(b) && a.state.may_plan_events(false)
    });
    assert!(!lab.0[1].state.may_plan_events(true), "a member may not");
    let now = now_ms() as i64;
    let at = |days: i64| {
        let at = chrono::Local::now() + chrono::Duration::days(days);
        at.format("%Y-%m-%d %H:%M").to_string()
    };
    lab.0[0].state.write_event(Some(EventWriting::New));
    lab.0[0].state.social.events.repeat = Some(Repeat::Weekly);
    let end = chrono::Local::now() + chrono::Duration::days(1) + chrono::Duration::hours(2);
    let end = end.format("%Y-%m-%d %H:%M").to_string();
    let texts = ["Turnuva", "Getir", "Kadıköy", &at(1), &end, "3"];
    lab.0[0].act(|s| s.submit_event(texts, now));
    wait_due(&mut lab, 15, "the owner's event is made", |a, _| idle(a));
    let refused = &lab.0[0].state.social.events.refused;
    assert_eq!(refused, &None);
    wait_due(&mut lab, 15, "both see the event", |a, b| {
        [a, b].iter().all(|c| listed(c).len() == 1) && idle(a)
    });
    let event = listed(&lab.0[1])[0].clone();
    assert_eq!(event.recurrence_freq, Some(Repeat::Weekly));
    assert_eq!(event.next_occurrence_at, Some(event.starts_at.clone()));
    let of = event_ref(&event);

    lab.0[1].act(|s| s.change_event(EventChange::Answer(of.clone(), Some(Coming::Going))));
    wait_due(&mut lab, 15, "the answer is counted for both", |a, b| {
        [a, b].iter().all(|c| listed(c)[0].rsvp_count == 1)
            && listed(b)[0].my_rsvp == Some(Coming::Going)
            && listed(a)[0].my_rsvp.is_none()
    });
    lab.0[0].act(|s| s.unfold_event(of.clone()));
    let member = names[1].clone();
    wait_due(&mut lab, 15, "the owner sees who comes", |a, _| {
        let page = a.state.social.events.list.items.as_ref();
        let people = page.and_then(|page| page.people.as_ref());
        people.is_some_and(|(_, people)| people.len() == 1 && people[0].username == member)
    });

    lab.0[0]
        .state
        .write_event(Some(EventWriting::Invite(of.clone())));
    lab.0[0].act(|s| s.invite_to_event(&member));
    wait_due(&mut lab, 15, "the invitation arrives", |a, b| {
        idle(a) && listed(b)[0].my_invitation.as_deref() == Some("pending")
    });
    assert!(lab.0[1].state.inbox.notice.is_some(), "it is said");
    let of_mine = of.clone();
    lab.0[1].act(|s| {
        s.change_event(EventChange::Invitation {
            of: of_mine,
            accept: false,
        })
    });
    wait_due(&mut lab, 15, "declined, and so not coming", |_, b| {
        listed(b)[0].my_invitation.as_deref() == Some("declined")
            && listed(b)[0].my_rsvp == Some(Coming::NotGoing)
    });

    let first = event.starts_at.clone();
    let date = |cancelled| EventChange::Date {
        of: of.clone(),
        at: first.clone(),
        cancelled,
    };
    lab.0[0].act(|s| s.change_event(date(true)));
    wait_due(&mut lab, 15, "the first date is off for both", |a, b| {
        [a, b].iter().all(|c| {
            let event = &listed(c)[0];
            event.recurrence_skips == Some(vec![0])
                && event.next_occurrence_at.as_ref() != Some(&first)
        })
    });
    lab.0[0].act(|s| s.change_event(date(false)));
    wait_due(&mut lab, 15, "and on again", |a, b| {
        [a, b]
            .iter()
            .all(|c| listed(c)[0].next_occurrence_at.as_ref() == Some(&first))
    });

    lab.0[0]
        .state
        .write_event(Some(EventWriting::Edit(of.clone())));
    lab.0[0].state.social.events.repeat = None;
    lab.0[0].act(|s| s.submit_event(["Final", "", "", &at(2), "", ""], now));
    wait_due(&mut lab, 15, "what was removed is gone", |a, b| {
        [a, b].iter().all(|c| {
            let event = &listed(c)[0];
            let empty = |text: &Option<String>| text.as_deref().is_none_or(str::is_empty);
            event.title == "Final"
                && event.ends_at.is_none()
                && event.recurrence_freq.is_none()
                && empty(&event.description)
                && empty(&event.location)
        })
    });

    let title = "Final".to_string();
    let file = social::Cmd::EventFile {
        of: of.clone(),
        title,
    };
    lab.0[1].state.inbox.notice = None;
    lab.0[1].send(vec![Command::Social(file)]);
    wait_due(&mut lab, 15, "the calendar file is written", |_, b| {
        b.state.inbox.notice.is_some()
    });
    let home = env::var("HOME").unwrap();
    let files = std::fs::read_dir(format!("{home}/Downloads")).unwrap();
    let mut files = files.map(|f| std::fs::read_to_string(f.unwrap().path()).unwrap_or_default());
    assert!(files.any(|text| text.contains("BEGIN:VEVENT") && text.contains("Final")));

    lab.0[1].act(|s| s.show_events(EventScope::Everywhere));
    wait_due(&mut lab, 15, "it is among those of all servers", |_, b| {
        listed(b).iter().any(|e| e.id == event.id)
    });
    lab.0[1].act(|s| s.change_event(EventChange::Delete(of.clone())));
    wait_due(&mut lab, 15, "a member deletes nothing", |_, b| {
        idle(b) && listed(b).len() == 1
    });
    lab.0[0].state.ask_event_delete(Some(of));
    lab.0[0].act(AppState::delete_event);
    wait_due(&mut lab, 15, "deleted for both", |a, b| {
        [a, b].iter().all(|c| listed(c).is_empty())
    });
    for client in lab.0 {
        client.runtime.shutdown().expect("clean shutdown");
    }
}

/// Posts are made, answered, sorted, pinned, locked and searched.
fn forum_posts(lab: &mut Lab, channel: &str, forum: &str) {
    let list = |c: &Client| -> Vec<bridge_net::Thread> {
        let items = c.state.social.forum.posts.items.as_ref();
        items.map_or(vec![], |l| l.posts.clone())
    };
    // The window asks for what is due after every event; here nobody else does.
    let wait = |lab: &mut Lab, phase: &str, ready: &dyn Fn(&Client, &Client) -> bool| {
        let end = Instant::now() + Duration::from_secs(15);
        loop {
            for c in &mut lab.0 {
                c.pump();
                let due = c.state.social_due();
                c.send(due);
            }
            if ready(&lab.0[0], &lab.0[1]) {
                return println!("MESSAGING_PHASE_PASS {phase}");
            }
            let seen = [&lab.0[0], &lab.0[1]].map(|c| (list(c), c.state.inbox.notice.clone()));
            assert!(Instant::now() < end, "timed out: {phase}: {seen:?}");
            thread::sleep(Duration::from_millis(20));
        }
    };
    for c in &mut lab.0 {
        c.act(|s| s.select_channel(forum));
    }
    let empty = |c: &Client| {
        let items = c.state.social.forum.posts.items.as_ref();
        items.is_some_and(|l| l.posts.is_empty())
    };
    wait(lab, "an empty forum", &|a, b| empty(a) && empty(b));
    let manage = |c: &Client| {
        c.state
            .social
            .forum
            .posts
            .items
            .as_ref()
            .unwrap()
            .can_manage
    };
    assert!(manage(&lab.0[0]) && !manage(&lab.0[1]));

    lab.0[1].state.write_post(true);
    lab.0[1].act(|s| s.create_post("Öneri", "ilk mesaj", "fikir, hata"));
    let opened = |c: &Client, text: &str| {
        let log = c.thread();
        log.is_some_and(|l| l.rows.iter().any(|r| r.content == text))
    };
    wait(
        lab,
        "a post is created, opens, and the other one sees it",
        &|a, b| opened(b, "ilk mesaj") && list(a).len() == 1 && list(b).len() == 1,
    );
    let post = list(&lab.0[0]).remove(0);
    assert_eq!(
        (post.name.as_str(), post.first_message.as_str()),
        ("Öneri", "ilk mesaj")
    );
    assert_eq!(post.tags, ["fikir", "hata"]);
    lab.0[0].act(|s| s.open_post(&post.id));
    wait(lab, "the other one opens it", &|a, _| {
        opened(a, "ilk mesaj")
    });
    lab.0[0].act(|s| s.submit("yanıt", now_ms()));
    wait(lab, "an answer in the post", &|a, b| {
        opened(a, "yanıt") && opened(b, "yanıt")
    });

    lab.0[0].act(|s| s.create_post("İkinci", "", ""));
    wait(lab, "the newest comes first", &|a, b| {
        [a, b].iter().all(|c| {
            let l = list(c);
            l.len() == 2 && l[0].name == "İkinci"
        })
    });
    lab.0[0].act(|s| s.flag_post(&post.id, PostFlag::Pinned, true));
    wait(lab, "a pinned one before it, for both", &|a, b| {
        [a, b]
            .iter()
            .all(|c| list(c)[0].id == post.id && list(c)[0].pinned)
    });
    lab.0[0].act(|s| s.flag_post(&post.id, PostFlag::Locked, true));
    wait(lab, "and locked", &|_, b| list(b)[0].locked);
    lab.0[1].act(|s| s.submit("artık olmaz", now_ms()));
    wait(lab, "a locked post takes no answer", &|_, b| {
        let mut rows = b.thread().unwrap().rows.iter();
        rows.any(|r| r.content == "artık olmaz" && matches!(r.delivery, Delivery::Failed { .. }))
    });
    lab.0[1].act(|s| s.flag_post(&post.id, PostFlag::Locked, false));
    wait(lab, "only a moderator may unlock", &|_, b| {
        !b.state.social.forum.changing() && b.state.inbox.notice.is_some()
    });
    assert!(list(&lab.0[1])[0].locked);

    lab.0[1].act(|s| s.filter_forum("hata"));
    wait(lab, "one tag", &|_, b| list(b).len() == 1);
    lab.0[1].act(|s| s.filter_forum(""));
    wait(lab, "all tags", &|_, b| list(b).len() == 2);
    lab.0[1].act(|s| s.search_forum("ikinci"));
    wait(lab, "a search", &|_, b| !b.state.social.forum.posts.loading);
    lab.0[1].act(|s| s.search_forum(""));
    wait(lab, "all of them", &|_, b| list(b).len() == 2);

    lab.0[1].state.edit_post(&post.id);
    lab.0[1].act(|s| s.create_post("Öneriler", "", "fikir"));
    wait(lab, "its author gives it another title", &|a, b| {
        [a, b].iter().all(|c| {
            let post = list(c).into_iter().find(|p| p.id == post.id).unwrap();
            post.name == "Öneriler" && post.tags == ["fikir"] && !c.state.social.forum.writing
        })
    });
    let second = list(&lab.0[0]).into_iter().find(|p| p.id != post.id);
    let second = second.unwrap().id;
    assert!(lab.0[0].state.delete_post(&second).is_empty(), "asked");
    lab.0[0].act(|s| s.delete_post(&second));
    wait(lab, "one is deleted for both", &|a, b| {
        list(a).len() == 1 && list(b).len() == 1
    });
    for c in &mut lab.0 {
        c.act(|s| s.select_channel(channel));
    }
    wait(lab, "the post closes with its forum", &|a, b| {
        a.state.inbox.thread.is_none() && b.state.inbox.thread.is_none()
    });
}

/// Asked, declined, asked again, accepted, removed, blocked, unblocked.
fn friends(lab: &mut Lab, names: &[String; 2], ids: &[String; 2]) {
    let lists = |c: &Client| {
        let l = c.state.social.friends.items.as_ref();
        l.map_or([0; 3], |l| {
            [l.friends.len(), l.requests.len(), l.blocked.len()]
        })
    };
    let settle = |lab: &mut Lab, phase: &str, want: [[usize; 3]; 2]| {
        for c in &mut lab.0 {
            c.act(AppState::load_friends);
        }
        lab.wait(phase, |a, b| {
            let loading = |c: &Client| c.state.social.friends.loading;
            !loading(a) && !loading(b) && [lists(a), lists(b)] == want
        });
    };
    let ask = |lab: &mut Lab, by: usize, name: &str| {
        lab.0[by].act(|s| s.request_friend(name));
        lab.wait("the server answered", |a, b| {
            !a.state.social.friends.loading && !b.state.social.friends.loading
        });
        lab.0[by].state.social.friends.error.clone()
    };
    assert!(ask(lab, 0, "nobody-of-this-name").is_some());
    assert_eq!(ask(lab, 0, &names[1]), None);
    assert!(ask(lab, 0, &names[1]).is_some(), "asked already");
    let answer = |lab: &mut Lab, accept: bool| {
        settle(lab, "the request is there", [[0; 3], [0, 1, 0]]);
        let lists = lab.0[1].state.social.friends.items.as_ref().unwrap();
        let request = lists.requests[0].clone();
        assert_eq!(request.sender.unwrap().display_name, "Owner");
        lab.0[1].act(|s| s.answer_friend(&request.id, accept));
        lab.wait("it is answered", |_, b| !b.state.social.friends.loading);
    };
    answer(lab, false);
    settle(lab, "declined: no friends", [[0; 3]; 2]);
    assert_eq!(ask(lab, 0, &names[1]), None, "may ask again");
    answer(lab, true);
    settle(lab, "accepted: friends", [[1, 0, 0]; 2]);

    let change = |lab: &mut Lab, by: usize, change: FriendChange| {
        lab.0[by].state.active_panel = Some(Panel::Friends);
        assert!(lab.0[by].state.ask_friend_change(change, "x").is_empty());
        lab.0[by].act(AppState::confirm_friend_change);
        lab.wait("it is done", |a, b| {
            !a.state.social.friends.loading && !b.state.social.friends.loading
        });
        assert_eq!(lab.0[by].state.social.friends.error, None);
        lab.0[by].state.active_panel = None;
    };
    let user_id = ids[0].clone();
    change(lab, 1, FriendChange::Remove { user_id });
    settle(lab, "removed for both", [[0; 3]; 2]);
    assert_eq!(ask(lab, 0, &names[1]), None);
    answer(lab, true);
    let user_id = ids[0].clone();
    change(lab, 1, FriendChange::Block { user_id });
    settle(lab, "blocking ends the friendship", [[0; 3], [0, 0, 1]]);
    assert!(
        ask(lab, 0, &names[1]).is_some(),
        "a blocked person cannot ask"
    );
    lab.0[1].act(|s| s.unblock(&ids[0]));
    lab.wait("the block is taken back", |_, b| {
        !b.state.social.friends.loading
    });
    settle(lab, "unblocked", [[0; 3]; 2]);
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
    lab.0[0].act(|s| s.verify_audit_log(server));
    lab.wait("and none of it was changed", |a, _| {
        let m = a.state.moderation.as_ref();
        let report = m.and_then(|m| m.audit_report.as_ref());
        report.is_some_and(|r| r.intact && r.sealed >= 3 && r.head.is_some())
    });
}

/// What the panels do, asked of the server: an answer the client cannot read shows here only.
#[test]
fn the_panels_work_on_a_real_server() {
    let base = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    assert!(base.starts_with("http://127.0.0.1:") || base.starts_with("http://localhost:"));
    let unique = random_id("m2");
    let names = ["m2a", "m2b"].map(|prefix| format!("{prefix}{}", &unique[3..13]));
    let password = random_id("M2test!");
    let [server, channel, _] = fixture(&base, &names, &password);
    let second_invite = {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            let api = Api::new(&base).unwrap();
            let session = match api.login(&names[0], &password).await.unwrap() {
                bridge_net::LoginOutcome::Authenticated(session) => session,
                other => panic!("{other:?}"),
            };
            api.create_invite(&session.token, &server).await.unwrap()
        })
    };
    let connect = |name: &String| Client::connect(&base, name, &password);
    let mut lab = Lab(names.each_ref().map(connect));
    lab.wait("both see the channel", |a, b| {
        [a, b].iter().all(|c| c.state.channel(&channel).is_some())
    });
    let member = lab.0[1].me();
    for c in &mut lab.0 {
        if c.state.selected_server.as_ref() != Some(&server) {
            c.act(|s| s.select_server(&server));
        }
    }

    roles(&mut lab, &server, &member);
    reaction_roles(&mut lab, &base, &names[0], &password);
    automod(&mut lab, &server);
    preferences(&mut lab, &server, &channel);
    exports(&mut lab, &server, &password);
    community(&mut lab);
    kick_and_come_back(&mut lab, &server, &member, &second_invite);
    for client in lab.0 {
        client.runtime.shutdown().expect("clean shutdown");
    }
}

fn roles(lab: &mut Lab, server: &str, member: &str) {
    lab.0[0].act(|s| s.create_role(server, "Denetçi", "#5865f2", 1));
    let role = |c: &Client, name: &str| {
        let m = c.state.moderation.as_ref()?;
        let found = m.roles.iter().find(|r| r.name == name)?;
        Some((found.id.clone(), found.color.clone()))
    };
    lab.wait("a role is created and listed", |a, _| {
        role(a, "Denetçi").is_some()
    });
    let (id, _) = role(&lab.0[0], "Denetçi").unwrap();
    assert!(!id.is_empty());
    lab.0[0].act(|s| s.update_role(server, &id, Some("Yardımcı"), Some("#ff0000"), None));
    lab.wait("and changed", |a, _| {
        role(a, "Yardımcı") == Some((id.clone(), "#ff0000".into()))
    });
    for (action, give) in [("assign_role", true), ("remove_role", false)] {
        lab.0[0].state.moderation.as_mut().unwrap().last_action = None;
        lab.0[0].act(|s| match give {
            true => s.assign_role(server, member, &id),
            false => s.remove_role(server, member, &id),
        });
        lab.wait(action, |a, _| {
            let m = a.state.moderation.as_ref().unwrap();
            m.last_action.is_some() && m.last_action_error.is_none()
        });
    }
    // The server decides, whatever a client sends.
    lab.0[1].act(|s| s.create_role(server, "Sahte", "#000000", 8));
    lab.wait("a member creates none", |_, b| {
        let m = b.state.moderation.as_ref().unwrap();
        m.roles_error.is_some() || m.last_action_error.is_some()
    });
    lab.0[0].act(|s| s.load_roles(server));
    lab.0[0].act(|s| s.delete_role(server, &id));
    lab.wait("a role is deleted", |a, _| {
        role(a, "Yardımcı").is_none() && role(a, "Sahte").is_none()
    });
}

/// Two of which only one can be had: chosen by a reaction, seen in what the server says of the member.
fn reaction_roles(lab: &mut Lab, base: &str, owner: &str, password: &str) {
    let server = lab.0[0].state.selected_server.clone().unwrap();
    let member = lab.0[1].me();
    let all = 0x3_9D01; // what a new role starts with
    for name in ["Kırmızı", "Mavi"] {
        lab.0[0].act(|s| s.create_role(&server, name, "#5865f2", all));
        lab.wait(name, |a, _| {
            let m = a.state.moderation.as_ref().unwrap();
            m.roles.iter().any(|role| role.name == name)
        });
    }
    let role = |c: &Client, name: &str| {
        let m = c.state.moderation.as_ref().unwrap();
        let role = m.roles.iter().find(|role| role.name == name);
        role.unwrap().id.clone()
    };
    let ids = ["Kırmızı", "Mavi"].map(|name| role(&lab.0[0], name));
    lab.0[0].act(|s| s.submit("rengini seç", now_ms()));
    lab.wait("the message to react to", |a, b| {
        a.sent("rengini seç").is_some() && b.sent("rengini seç").is_some()
    });
    let message = lab.0[0].sent("rengini seç").unwrap();
    lab.0[0].state.toggle_panel(Panel::Roles);
    wait_due(lab, 15, "the owner may make a rule", |a, _| {
        a.state.can_make_reaction_role()
    });
    for (emoji, id) in ["❤️", "💙"].iter().zip(&ids) {
        assert!(lab.0[0].state.write_reaction_role(&message));
        lab.0[0].state.edit_reaction_role(|draft| {
            (draft.role_id, draft.exclusive) = (Some(id.clone()), true);
        });
        lab.0[0].act(|s| s.submit_reaction_role(emoji));
        lab.wait("a rule is made and works", |a, _| {
            let rules = &a.state.social.reaction_roles;
            let mut of = rules.of(&server);
            of.any(|rule| rule.role_id == *id && rule.exclusive && rule.works == Some(true))
        });
    }
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let api = Api::new(base).unwrap();
    let login = runtime.block_on(api.login(owner, password)).unwrap();
    let LoginOutcome::Authenticated(session) = login else {
        panic!("no second factor here");
    };
    let has = || {
        let roles = runtime.block_on(api.member_roles(&session.token, &server, &member));
        let mut ids: Vec<_> = roles.unwrap().into_iter().map(|role| role.id).collect();
        ids.sort();
        ids
    };
    let [red, blue] = ids.clone();
    // The first; then the other, which gives back the first with its reaction; then none.
    for (emoji, left, then) in [
        ("❤️", (1, 0), vec![red]),
        ("💙", (0, 1), vec![blue]),
        ("💙", (0, 0), vec![]),
    ] {
        lab.0[1].act(|s| s.toggle_reaction(&message, emoji, now_ms()));
        lab.wait("a choice shows for both", |a, b| {
            let seen = |c: &Client| (c.reactions(&message, "❤️"), c.reactions(&message, "💙"));
            seen(a) == left && seen(b) == left
        });
        assert_eq!(has(), then, "{emoji}");
    }
    let rule = {
        let rules = &lab.0[0].state.social.reaction_roles;
        rules.of(&server).next().unwrap().id.clone()
    };
    lab.0[0].act(|s| s.delete_reaction_role(&rule));
    lab.wait("a rule is deleted", |a, _| {
        a.state.social.reaction_roles.of(&server).count() == 1
    });
    lab.0[0].state.toggle_panel(Panel::Roles);
}

fn automod(lab: &mut Lab, server: &str) {
    let words = serde_json::json!({"words": ["yasakkelime"]});
    lab.0[0].act(|s| s.create_automod_rule(server, "blocked_words", words.clone(), true));
    let rule = |c: &Client| {
        let m = c.state.moderation.as_ref()?;
        let rule = m.automod_rules.first()?;
        Some((rule.id.clone(), rule.enabled))
    };
    lab.wait("an AutoMod rule is created", |a, _| {
        rule(a).is_some_and(|r| r.1)
    });
    let (id, _) = rule(&lab.0[0]).unwrap();
    lab.0[1].act(|s| s.submit("bir yasakkelime var", now_ms()));
    lab.wait("and stops a message", |a, b| {
        let row = b.row("bir yasakkelime var");
        row.is_some_and(|r| matches!(r.delivery, Delivery::Failed { .. }))
            && a.gone("bir yasakkelime var")
    });
    lab.0[0].act(|s| s.update_automod_rule(server, &id, words, false));
    lab.wait("a rule is turned off", |a, _| {
        rule(a) == Some((id.clone(), false))
    });
    lab.0[1].act(|s| s.submit("artık yasakkelime serbest", now_ms()));
    lab.wait("and stops nothing any more", |a, _| {
        a.sent("artık yasakkelime serbest").is_some()
    });
    lab.0[0].act(|s| s.delete_automod_rule(server, &id));
    lab.wait("a rule is deleted", |a, _| rule(a).is_none());
}

fn preferences(lab: &mut Lab, server: &str, channel: &str) {
    lab.0[1].act(|s| s.load_notification_prefs(server));
    let settled = |b: &Client| {
        let n = b.state.notifications.as_ref();
        n.is_some_and(|n| !n.prefs_loading && n.prefs_error.is_none() && n.prefs.is_some())
    };
    lab.wait("preferences are read", |_, b| settled(b));
    type Write = fn(&mut AppState, &str, &str) -> Vec<Command>;
    let writes: [(&str, Write); 4] = [
        ("a server is muted", |s, server, _| {
            s.put_server_pref(server, "mute", None)
        }),
        ("a channel is heard", |s, _, channel| {
            s.put_channel_pref(channel, "all", None)
        }),
        ("watch words are kept", |s, server, _| {
            s.put_watch_words(server, vec!["köprü".into(), "bridge".into()])
                .0
        }),
        ("a channel follows the server again", |s, _, channel| {
            s.delete_channel_pref(channel)
        }),
    ];
    for (phase, write) in writes {
        lab.0[1].act(|s| write(s, server, channel));
        lab.wait(phase, |_, b| settled(b));
    }
    let prefs = lab.0[1].state.notifications.as_ref().unwrap();
    let prefs = format!("{:?}", prefs.prefs.as_ref().unwrap());
    assert!(
        prefs.contains("köprü") && prefs.contains("bridge"),
        "{prefs}"
    );
    assert!(prefs.contains("mute"), "{prefs}");
}

fn exports(lab: &mut Lab, server: &str, password: &str) {
    lab.0[0].act(|s| s.load_portability());
    lab.wait("the summary of an export is read", |a, _| {
        let m = a.state.moderation.as_ref();
        m.is_some_and(|m| m.portability.is_some() && m.portability_error.is_none())
    });
    lab.0[0].act(|s| s.download_portability());
    lab.wait("an export asks for the password, or comes", |a, _| {
        let m = a.state.moderation.as_ref().unwrap();
        m.step_up_prompt.is_some() || m.portability_download.is_some()
    });
    if lab.0[0]
        .state
        .moderation
        .as_ref()
        .unwrap()
        .step_up_prompt
        .is_some()
    {
        lab.0[0].act(|s| s.submit_step_up(password));
    }
    lab.wait("a personal export is downloaded", |a, _| {
        let m = a.state.moderation.as_ref().unwrap();
        m.portability_download.is_some()
    });
    lab.0[0].act(|s| s.download_server_portability(server));
    lab.wait("a server export asks, or comes", |a, _| {
        let m = a.state.moderation.as_ref().unwrap();
        m.step_up_prompt.is_some() || m.server_portability_download.is_some()
    });
    if lab.0[0]
        .state
        .moderation
        .as_ref()
        .unwrap()
        .step_up_prompt
        .is_some()
    {
        lab.0[0].act(|s| s.submit_step_up(password));
    }
    lab.wait("a server export is downloaded", |a, _| {
        let m = a.state.moderation.as_ref().unwrap();
        m.server_portability_download.is_some()
    });
    lab.0[0].act(|s| s.load_data_access_requests());
    lab.wait("data requests are read", |a, _| {
        a.state
            .moderation
            .as_ref()
            .unwrap()
            .data_access_error
            .is_none()
    });
}

fn community(lab: &mut Lab) {
    lab.0[1].act(|s| s.load_community());
    lab.wait("the community list is read", |_, b| {
        let m = b.state.moderation.as_ref().unwrap();
        !m.community_loading && m.community_error.is_none()
    });
}

fn kick_and_come_back(lab: &mut Lab, server: &str, member: &str, invite: &str) {
    let inside = |b: &Client| b.state.servers.iter().any(|s| s.id == *server);
    lab.0[1].act(|s| s.kick_member(server, member, "kendini"));
    lab.0[0].state.moderation.as_mut().unwrap().last_action = None;
    lab.0[0].act(|s| s.kick_member(server, member, "deneme"));
    lab.wait("a kicked member loses the server", |_, b| !inside(b));
    lab.0[0].act(|s| s.load_audit_log(server, 50, 0));
    lab.wait("the kick is in the audit log, with its reason", |a, _| {
        let log = &a.state.moderation.as_ref().unwrap().audit_log;
        let kick = log.iter().find(|e| e.action.as_deref() == Some("kick"));
        kick.is_some_and(|e| format!("{e:?}").contains("deneme"))
    });
    let link = bridge_shell::deeplink::DeepLink::Invite {
        code: invite.to_string(),
    };
    lab.0[1].act(|s| s.offer_deep_link(&link));
    lab.wait("and comes back with an invite link", |_, b| {
        inside(b)
            && b.state.selected_server.as_deref() == Some(server)
            && b.state.current_log().is_some_and(|l| l.loaded)
    });
    lab.0[1].act(|s| s.submit("geri geldim", now_ms()));
    lab.wait("and writes again", |a, _| a.sent("geri geldim").is_some());
}

/// Two people write the same page of a channel, and a task goes from one to the other.
#[test]
fn a_page_and_a_task_are_shared() {
    let base = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    let unique = random_id("p1");
    let names = ["p1a", "p1b"].map(|prefix| format!("{prefix}{}", &unique[3..13]));
    let password = random_id("P1test!");
    let [_, channel, _] = fixture(&base, &names, &password);
    let connect = |name: &String| Client::connect(&base, name, &password);
    let mut lab = Lab([connect(&names[0]), connect(&names[1])]);
    let open = |c: &Client| c.state.current_log().is_some_and(|l| l.loaded);
    lab.wait("both see the channel", |a, b| {
        [a, b].iter().all(|c| c.state.channel(&channel).is_some())
    });
    for client in &mut lab.0 {
        client.act(|s| s.select_channel(&channel));
    }
    lab.wait("and open it", |a, b| open(a) && open(b));
    for client in &mut lab.0 {
        client.state.toggle_panel(Panel::Pages);
        client.act(|s| s.open_pages(now_ms() as i64));
    }
    let known = |c: &Client| c.state.social.pages.list.items.is_some();
    lab.wait("both have the panel", |a, b| known(a) && known(b));

    lab.0[0].state.new_page("");
    lab.0[0].act(|s| s.save_page(["Kurallar", "bir"]));
    let body = |c: &Client| {
        let page = c.state.social.pages.open.as_ref()?;
        Some((page.version, page.body.clone()))
    };
    let is = |c: &Client, version: u32, text: &str| body(c) == Some((version, text.into()));
    lab.wait("a page is written", |a, _| is(a, 1, "bir"));
    let id = lab.0[0].state.social.pages.open.clone().unwrap().id;
    // What a tick of the window does: news of others are read.
    fn tick(lab: &mut Lab) {
        thread::sleep(Duration::from_millis(2100));
        for client in &mut lab.0 {
            client.pump();
            let due = client.state.social_due();
            client.send(due);
        }
    }
    tick(&mut lab);
    lab.wait("the other one is told of it", |_, b| {
        b.state.social.pages.page_called("kurallar").is_some()
    });
    lab.0[1].act(|s| s.show_page(&id));
    lab.wait("and reads it", |_, b| is(b, 1, "bir"));

    lab.0[0].state.change_page();
    lab.0[1].state.change_page();
    lab.0[0].act(|s| s.save_page(["Kurallar", "iki"]));
    lab.wait("one is faster", |a, _| is(a, 2, "iki"));
    lab.0[1].act(|s| s.save_page(["Kurallar", "üç"]));
    lab.wait("the other one sees what is there now", |_, b| {
        let pages = &b.state.social.pages;
        pages.draft.is_some() && pages.theirs.as_ref().is_some_and(|p| p.body == "iki")
    });
    lab.0[1].act(|s| s.save_page(["Kurallar", "iki, üç"]));
    lab.wait("and saves over it knowingly", |_, b| is(b, 3, "iki, üç"));
    tick(&mut lab);
    lab.wait("the open page follows", |a, _| is(a, 3, "iki, üç"));
    lab.0[0].act(|s| s.show_page_versions());
    lab.wait("both earlier versions are kept", |a, _| {
        let all = a.state.social.pages.versions.as_ref();
        all.is_some_and(|all| all.iter().map(|v| v.version).eq([2, 1]))
    });
    lab.0[0].act(|s| s.bring_page_back(1));
    lab.wait("the first one is there to be changed", |a, _| {
        a.state.social.pages.draft.is_some()
    });
    lab.0[0].act(|s| s.save_page(["Kurallar", "bir"]));
    lab.wait("and becomes the newest", |a, _| is(a, 4, "bir"));

    lab.0[0].act(|s| s.add_task("süpür"));
    let task = |c: &Client| {
        c.state
            .social
            .pages
            .list
            .items
            .as_ref()?
            .tasks
            .first()
            .cloned()
    };
    lab.wait("a task", |a, _| task(a).is_some());
    let task_id = task(&lab.0[0]).unwrap().id;
    let other = lab.0[1].me();
    lab.0[0].act(|s| s.change_task(&task_id, TaskPart::Assignee(Some(other.clone()))));
    lab.wait("for the other one", |a, _| {
        task(a).is_some_and(|t| t.assignee_id.as_ref() == Some(&other))
    });
    tick(&mut lab);
    lab.wait("who hears of it", |_, b| {
        task(b).is_some_and(|t| t.assignee_id.as_ref() == Some(&other))
    });
    lab.0[1].act(|s| s.change_task(&task_id, TaskPart::Done(true)));
    lab.wait("and does it", |_, b| task(b).is_some_and(|t| t.done));
    // The first one did not hear of it yet: their change names an old version.
    lab.0[0].act(|s| s.change_task(&task_id, TaskPart::Due(Some(4_102_444_800_000))));
    lab.wait("an outdated change is refused and told", |a, _| {
        a.state.inbox.notice.is_some() && task(a).is_some_and(|t| t.done && t.due_at.is_none())
    });
    assert!(!lab.0[1].state.may_remove_note(Some(&lab.0[0].me())));
    lab.0[0]
        .state
        .ask_removal(Some(social::Removal::Page(id.clone())));
    lab.0[0].act(|s| s.remove_note());
    lab.wait("the page is gone", |a, _| {
        let pages = &a.state.social.pages;
        pages.open.is_none() && pages.page_called("Kurallar").is_none()
    });
    for client in lab.0 {
        client.runtime.shutdown().expect("clean shutdown");
    }
}

/// A page is saved while there is no connection, somebody else goes on with it meanwhile, and at the end
/// the channel is closed to the one who wrote it.
#[test]
fn a_page_waits_for_the_connection_and_is_gone_with_the_channel() {
    let base = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    let unique = random_id("w1");
    let names = ["w1a", "w1b"].map(|prefix| format!("{prefix}{}", &unique[3..13]));
    let password = random_id("W1test!");
    let [server, channel, _] = fixture(&base, &names, &password);
    let cable = Cable::default();
    let addresses = [base.clone(), cable.to(&base)];
    let mut lab = Lab([0, 1].map(|i| Client::connect(&addresses[i], &names[i], &password)));
    lab.wait("both see the channel", |a, b| {
        [a, b].iter().all(|c| c.state.channel(&channel).is_some())
    });
    for client in &mut lab.0 {
        client.act(|s| s.select_channel(&channel));
        client.state.toggle_panel(Panel::Pages);
        client.act(|s| s.open_pages(now_ms() as i64));
    }
    lab.wait("both have the panel", |a, b| {
        [a, b]
            .iter()
            .all(|c| c.state.social.pages.list.items.is_some())
    });
    let is = |c: &Client, version: u32, text: &str| {
        let page = c.state.social.pages.open.as_ref();
        page.is_some_and(|page| page.version == version && page.body == text)
    };
    fn tick(lab: &mut Lab) {
        thread::sleep(Duration::from_millis(2100));
        for client in &mut lab.0 {
            client.pump();
            let due = client.state.social_due();
            client.send(due);
        }
    }

    cable.pull();
    lab.0[1].state.new_page("Plan");
    lab.0[1].state.page_written(["Plan", "unterwegs"]);
    lab.0[1].act(|s| s.save_page(["Plan", "unterwegs"]));
    lab.wait_for(60, "it is said that it waits", |_, b| {
        let pages = &b.state.social.pages;
        pages.draft.is_some() && pages.changing() && b.state.conn != Some(ConnState::Online)
    });
    cable.plug_in();
    lab.wait_for(60, "the connection is back", |_, b| {
        b.state.conn == Some(ConnState::Online) && b.state.channel(&channel).is_some()
    });
    tick(&mut lab);
    lab.wait("and the page is there by itself, once", |_, b| {
        is(b, 1, "unterwegs") && b.state.social.pages.draft.is_none()
    });
    tick(&mut lab);
    lab.wait("also for the other one", |a, _| {
        a.state.social.pages.page_called("plan").is_some()
    });

    // What happened while one was away is seen without asking.
    let id = lab.0[1].state.social.pages.open.clone().unwrap().id;
    lab.0[0].act(|s| s.show_page(&id));
    lab.wait("who reads it", |a, _| is(a, 1, "unterwegs"));
    cable.pull();
    lab.wait_for(60, "one is away again", |_, b| {
        b.state.conn != Some(ConnState::Online)
    });
    lab.0[0].state.change_page();
    lab.0[0].act(|s| s.save_page(["Plan", "zu Hause"]));
    lab.wait("the other one goes on", |a, _| is(a, 2, "zu Hause"));
    cable.plug_in();
    lab.wait_for(60, "back again", |_, b| {
        b.state.conn == Some(ConnState::Online) && b.state.channel(&channel).is_some()
    });
    tick(&mut lab);
    lab.wait("the open page is the new one", |_, b| is(b, 2, "zu Hause"));

    let runtime = tokio::runtime::Runtime::new().unwrap();
    let api = Api::new(&base).unwrap();
    runtime.block_on(async {
        let session = match api.login(&names[0], &password).await.unwrap() {
            LoginOutcome::Authenticated(session) => session,
            other => panic!("{other:?}"),
        };
        let rule = bridge_net::ChannelRule {
            role_id: bridge_net::EVERYONE.into(),
            allow: 0,
            // VIEW_CHANNELS
            deny: 1,
        };
        api.set_channel_rule(&session.token, &server, &channel, &rule)
            .await
            .unwrap();
    });
    lab.0[1].act(|s| s.show_page(&id));
    tick(&mut lab);
    lab.wait("nothing is left of it where it may not be seen", |_, b| {
        let pages = &b.state.social.pages;
        pages.open.is_none() && pages.list.items.is_none()
    });
    for client in lab.0 {
        client.runtime.shutdown().expect("clean shutdown");
    }
}

/// The connection breaks in the middle of a large file. The row says so, and one press sends the rest
/// of it: not the parts the server already has.
#[test]
fn an_interrupted_upload_goes_on_where_it_stopped() {
    const MB: u64 = 1024 * 1024;
    let base = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    let unique = random_id("u1");
    let names = ["u1a", "u1b"].map(|prefix| format!("{prefix}{}", &unique[3..13]));
    let password = random_id("U1test!");
    let [_, channel, _] = fixture(&base, &names, &password);
    let cable = Cable::default();
    let addresses = [cable.to(&base), base.clone()];
    let connect = |i: usize| Client::connect(&addresses[i], &names[i], &password);
    let mut lab = Lab([0, 1].map(connect));
    lab.wait("both see the channel", |a, b| {
        [a, b].iter().all(|c| c.state.channel(&channel).is_some())
    });
    for client in &mut lab.0 {
        client.act(|s| s.select_channel(&channel));
    }
    lab.wait("and open it", |a, b| {
        let open = |c: &Client| c.state.current_log().is_some_and(|l| l.loaded);
        open(a) && open(b)
    });

    let source = env::temp_dir().join(format!("{unique}.txt"));
    // No two parts are the same.
    let text: Vec<u8> = (0..24 * MB).map(|i| b'a' + (i % 251 % 26) as u8).collect();
    fs::write(&source, &text).unwrap();
    // Three parts of 8 MB; the second one is under way.
    cable.pull_after(12 * MB);
    let (path, size) = (source.clone(), text.len() as u64);
    lab.0[0].act(|s| s.attach_file_path("yarim.txt", path, size, now_ms()));
    let failed = |c: &Client| {
        let rows = &c.state.current_log()?.rows;
        rows.iter().find_map(|r| match &r.delivery {
            Delivery::Failed { ack_id, .. } => Some(ack_id.clone()),
            _ => None,
        })
    };
    // A short break heals by itself: a part is tried again for half a minute.
    lab.wait_for(50, "the row says that it was interrupted", |a, _| {
        failed(a).is_some()
    });
    let ack = failed(&lab.0[0]).unwrap();

    cable.plug_in();
    lab.wait_for(60, "the connection is back, the row still there", |a, _| {
        a.state.conn == Some(ConnState::Online)
            && a.state.channel(&channel).is_some()
            && failed(a).is_some()
    });
    let before = cable.sent();
    lab.0[0].act(|s| s.retry(&ack));
    let url = |c: &Client| {
        let log = c.state.current_log()?;
        let mut files = log.meta.values().filter_map(|m| m.attachment.as_ref());
        files
            .find(|a| a.file_name == "yarim.txt")
            .map(|a| a.url.clone())
    };
    lab.wait("the other one gets the file", |a, b| {
        url(b).is_some() && failed(a).is_none()
    });
    let again = cable.sent() - before;
    assert!(
        (16 * MB..18 * MB).contains(&again),
        "sent {again} bytes for the last two parts"
    );
    let api = Api::new(&base).unwrap();
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let received = runtime.block_on(async {
        let session = match api.login(&names[1], &password).await.unwrap() {
            LoginOutcome::Authenticated(session) => session,
            other => panic!("{other:?}"),
        };
        let url = url(&lab.0[1]).unwrap();
        api.download(&session.token, &url).await.unwrap().1
    });
    assert!(received == text, "the same bytes");
    let _ = fs::remove_file(source);
    for client in lab.0 {
        client.runtime.shutdown().expect("clean shutdown");
    }
}
