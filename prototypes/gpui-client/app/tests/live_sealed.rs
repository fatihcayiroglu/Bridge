//! Encrypted conversations between native clients over a REAL Bridge server, through the client's
//! own state and backend. Run explicitly with `BRIDGE_G6_URL` pointing to a disposable loopback
//! lab. Whoever runs it looks afterwards for [`SECRET`] in the database and the log of the
//! server: only [`OPEN`], which was said before, may be there.

use std::{
    collections::HashMap,
    env,
    path::PathBuf,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use bridge_core::{crypto::LocalKey, store::KeyProvider};
use bridge_gpui_client::{
    backend::{BackendLink, Credentials, NetworkRuntime, start_network_with},
    messaging::{AttachmentState, Cmd as MsgCmd, ConvKey, UploadSource},
    notes,
    sealed::{Standing, View, courier::Home, files::Attached},
    state::{AppState, Command, Delivery, NetEvent},
    video::VideoTiles,
};
use bridge_net::{Api, VoiceInfo, random_id};

const OPEN: &str = "readable-marker-7f3a";
const SECRET: &str = "sealed-marker-91cc";

/// Keeps keys for as long as the test runs: the lab has no key store of an operating system.
#[derive(Default)]
struct Keys(Mutex<HashMap<String, Arc<LocalKey>>>);

impl KeyProvider for Keys {
    fn kind(&self) -> &str {
        "test"
    }
    fn durable(&self) -> bool {
        true
    }
    fn get_existing(&self, user: &str) -> bridge_core::Result<Option<Arc<LocalKey>>> {
        Ok(self.0.lock().unwrap().get(user).cloned())
    }
    fn get_or_create(&self, user: &str) -> bridge_core::Result<Arc<LocalKey>> {
        let mut keys = self.0.lock().unwrap();
        let key = keys.entry(user.into());
        Ok(key
            .or_insert_with(|| Arc::new(LocalKey::generate()))
            .clone())
    }
    fn delete(&self, user: &str) -> bridge_core::Result<()> {
        self.0.lock().unwrap().remove(user);
        Ok(())
    }
}

fn home(dir: PathBuf) -> Home {
    let keys = Arc::new(Keys::default());
    Home { dir, keys }
}

struct Client {
    state: AppState,
    link: BackendLink,
    runtime: NetworkRuntime,
}

impl Client {
    fn start(base: &str, name: &str, password: &str, home: &Home) -> Self {
        let credentials = Credentials {
            base_url: base.into(),
            username: name.into(),
            password: password.into(),
        };
        let (tiles, _) = VideoTiles::new();
        let started = start_network_with(credentials, tiles, Some(home.clone()));
        let (link, runtime) = started.unwrap();
        Self {
            state: AppState::default(),
            link,
            runtime,
        }
    }

    fn act(&mut self, action: impl FnOnce(&mut AppState) -> Vec<Command>) {
        let commands = action(&mut self.state);
        assert!(!commands.is_empty(), "the state offers this action");
        self.send(commands);
    }

    fn send(&self, commands: Vec<Command>) {
        for command in commands {
            self.link.commands.send(command).unwrap();
        }
    }

    fn says(&mut self, text: &str) {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        self.act(|s| s.submit(text, now.as_millis() as f64));
    }

    fn count(&self, text: &str) -> usize {
        let log = self.state.current_log();
        let rows = log.iter().flat_map(|l| &l.rows);
        rows.filter(|r| r.content == text && r.delivery == Delivery::Sent)
            .count()
    }

    fn has(&self, text: &str) -> bool {
        self.count(text) == 1
    }

    fn row(&self, text: &str) -> String {
        let log = self.state.current_log().unwrap();
        let row = log.rows.iter().find(|r| r.content == text);
        row.unwrap().id.clone()
    }

    fn view(&self) -> Option<&View> {
        self.state.sealed_view()?.1
    }

    fn active(&self) -> bool {
        self.view().is_some_and(|v| v.standing == Standing::Active)
    }

    /// The newest message, if it has got through and came with a file.
    fn file(&self) -> Option<(&str, &str)> {
        let log = self.state.current_log()?;
        let row = log.rows.last().filter(|r| r.delivery == Delivery::Sent)?;
        let meta = log.meta.get(&row.id)?;
        Some((&meta.attachment.as_ref()?.url, &meta.kind))
    }

    fn picture(&self) -> Option<&[u8]> {
        match self.state.inbox.attachments.get(self.file()?.0)? {
            AttachmentState::Loaded { bytes, .. } => Some(bytes),
            AttachmentState::Loading => None,
            AttachmentState::Failed(why) => panic!("{why}"),
        }
    }

    /// The code that both have to see, once the other is in it.
    fn code(&self) -> Option<&str> {
        let person = self.view()?.people.first()?;
        Some(&person.code)
    }

    fn opened(&self, key: &ConvKey) -> bool {
        self.state.sealed.code.is_some() && self.state.inbox.convs.iter().any(|c| c.key == *key)
    }
}

fn wait(all: &mut [&mut Client], phase: &str, ready: impl Fn(&[&mut Client]) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(25);
    while !ready(all) {
        if Instant::now() >= deadline {
            for c in all.iter() {
                let s = &c.state;
                eprintln!("{:?} {:?} {:?}", s.last_error, s.inbox.notice, s.sealed);
                eprintln!("  {:?}", s.current_log().map(|l| &l.rows));
            }
            panic!("timed out: {phase}");
        }
        for c in all.iter_mut() {
            while let Ok(event) = c.link.events.try_recv() {
                let commands = c.state.apply(event);
                c.send(commands);
            }
        }
        thread::sleep(Duration::from_millis(10));
    }
    println!("SEALED_PHASE_PASS {phase}");
}

fn fixture(base: &str, names: &[String; 2], password: &str) -> [String; 2] {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let api = Api::new(base).unwrap();
        let owner = api.register(&names[0], password, "Ada").await.unwrap();
        let server = api.create_server(&owner.token, "Sealed Fixture").await;
        let server = server.unwrap().id;
        let member = api.register(&names[1], password, "Bora").await.unwrap();
        let invite = api.create_invite(&owner.token, &server);
        let invite = invite.await.unwrap();
        api.use_invite(&member.token, &invite).await.unwrap();
        [owner.user.id, member.user.id]
    })
}

#[test]
fn encrypted_conversations_work_over_a_real_server() {
    let base = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    assert!(base.starts_with("http://127.0.0.1:") || base.starts_with("http://localhost:"));
    let unique = random_id("e1");
    let names = ["e1a", "e1b"].map(|prefix| format!("{prefix}{}", &unique[3..13]));
    let password = random_id("E1test!");
    let ids = fixture(&base, &names, &password);
    let dirs: Vec<_> = (0..3).map(|_| tempfile::tempdir().unwrap()).collect();
    let homes: Vec<Home> = dirs.iter().map(|d| home(d.path().into())).collect();
    let start = |who: usize, at: usize| Client::start(&base, &names[who], &password, &homes[at]);
    let mut a = start(0, 0);
    let mut b = start(1, 1);

    wait(&mut [&mut a, &mut b], "both are ready", |all| {
        all.iter()
            .all(|c| c.state.sealed.code.is_some() && c.state.me.is_some())
    });
    a.act(|s| s.open_dm(&ids[1]));
    wait(&mut [&mut a], "a conversation opens", |all| {
        matches!(all[0].state.inbox.selected, Some(ConvKey::Dm(_)))
    });
    let key = a.state.inbox.selected.clone().unwrap();
    a.says(OPEN);
    wait(&mut [&mut a, &mut b], "a readable message first", |all| {
        all[0].has(OPEN) && all[1].opened(&key)
    });
    b.act(|s| s.select_conversation(&key));
    a.act(|s| s.refresh_sealed());
    wait(&mut [&mut a, &mut b], "both can take part", |all| {
        all[1].has(OPEN) && all[0].view().is_some_and(|v| v.ready)
    });

    a.act(|s| s.begin_sealing());
    wait(
        &mut [&mut a, &mut b],
        "encrypted, with the same code",
        |all| {
            let code = all[0].code();
            all[0].active() && all[1].active() && code.is_some() && code == all[1].code()
        },
    );
    let first = format!("{SECRET}-1");
    let answer = format!("{SECRET}-2");
    a.says(&first);
    wait(&mut [&mut a, &mut b], "a message once on both", |all| {
        all.iter().all(|c| c.has(&first))
    });
    b.says(&answer);
    wait(&mut [&mut a, &mut b], "an answer, after the old", |all| {
        all.iter().all(|c| c.has(&answer) && c.has(OPEN))
    });

    alter(&mut a, &mut b, &answer);
    refuse_readable(&mut a, &key);
    files(&mut a, &mut b, &key);

    // Away, and back with what was kept on that computer.
    b.runtime.shutdown().unwrap();
    let missed = format!("{SECRET}-3");
    a.says(&missed);
    wait(&mut [&mut a], "sent while the other is away", |all| {
        all[0].has(&missed)
    });
    let mut b = start(1, 1);
    wait(&mut [&mut a, &mut b], "the other is back", |all| {
        all[1].opened(&key)
    });
    b.act(|s| s.select_conversation(&key));
    wait(
        &mut [&mut a, &mut b],
        "all is there once, with the same keys",
        |all| {
            let same = all[0].code().is_some() && all[0].code() == all[1].code();
            same && [&first, &missed].iter().all(|t| all[1].has(t)) && all[1].has(OPEN)
        },
    );

    let mut c = start(0, 2);
    second_device(&mut a, &mut b, &mut c, &key);
    group(&mut a, &mut b, &ids[1]);
    for client in [a, b, c] {
        client.runtime.shutdown().unwrap();
    }
}

fn alter(a: &mut Client, b: &mut Client, answer: &str) {
    let edited = format!("{SECRET}-edited");
    let row = b.row(answer);
    assert!(b.state.begin_edit(&row).is_some());
    b.says(&edited);
    wait(&mut [a, b], "an edit", |all| {
        all.iter().all(|c| c.has(&edited) && c.count(answer) == 0)
    });
    let row = b.row(&edited);
    b.act(|s| s.delete_row(&row, 1.0));
    wait(&mut [a, b], "a deletion", |all| {
        all.iter().all(|c| c.count(&edited) == 0)
    });
}

/// Whatever a client does wrong, the server takes nothing readable into it.
fn refuse_readable(a: &mut Client, key: &ConvKey) {
    let text = "downgrade-marker-55d0";
    a.send(vec![Command::Messaging(MsgCmd::SendConv {
        key: key.clone(),
        to_user_id: None,
        content: text.into(),
        nonce: random_id("n"),
    })]);
    let until = Instant::now() + Duration::from_secs(2);
    wait(&mut [a], "nothing readable is taken", |all| {
        assert_eq!(all[0].count(text), 0);
        Instant::now() > until
    });
}

fn files(a: &mut Client, b: &mut Client, key: &ConvKey) {
    let mut png = std::io::Cursor::new(vec![]);
    let picture = image::DynamicImage::new_rgb8(3, 3);
    picture.write_to(&mut png, image::ImageFormat::Png).unwrap();
    let clean = png.into_inner();
    let end = clean.len() - 12;
    // What a camera writes, and the server takes out of other pictures.
    let place = [&[0, 0, 0, 9][..], b"tEXtHere\0home", &[0; 4]].concat();
    let told = [&clean[..end], &place, &clean[end..]].concat();
    let name = format!("{SECRET}.png");
    a.act(|s| s.attach_file(&name, told, 1.0));
    wait(&mut [a, b], "a picture is seen by both", |all| {
        all.iter().all(|c| c.picture() == Some(&clean[..]))
    });

    // Two megabytes from the disk, saved on the other side.
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(format!("{SECRET}.txt"));
    let text = SECRET.repeat(2_000_000 / SECRET.len());
    std::fs::write(&path, &text).unwrap();
    a.act(|s| s.attach_file_path("long.txt", path, text.len() as u64, 1.0));
    wait(&mut [a, b], "a file from the disk", |all| {
        all.iter().all(|c| c.file().is_some_and(|f| f.1 == "file")) && all[1].picture().is_none()
    });
    let url = b.file().unwrap().0.to_string();
    let file_name = "long.txt".into();
    b.send(vec![Command::Messaging(MsgCmd::SaveAttachment {
        url,
        file_name,
    })]);
    let saved = PathBuf::from(env::var("HOME").unwrap()).join("Downloads/long.txt");
    wait(&mut [b], "saved, and the same", |_| {
        std::fs::read_to_string(&saved).is_ok_and(|kept| kept == text)
    });

    let voice = VoiceInfo {
        seconds: 4,
        bars: vec![9, 90, 200],
    };
    let ready = notes::Event::Ready {
        to: key.clone(),
        file: Attached {
            name: "voice.ogg".into(),
            mime: "audio/ogg".into(),
            source: UploadSource::Bytes(SECRET.into()),
            voice: Some(voice),
        },
    };
    a.act(|s| s.apply(NetEvent::Note(ready)));
    wait(&mut [a, b], "a voice message", |all| {
        all.iter()
            .all(|c| c.file().is_some_and(|f| f.1 == "voice_message"))
    });
    let row = a.state.current_log().unwrap().rows.last().unwrap();
    let row = row.id.clone();
    a.act(|s| s.delete_row(&row, 1.0));
    wait(&mut [a, b], "and its deletion", |all| {
        all.iter().all(|c| c.file().is_some_and(|f| f.1 == "file"))
    });
}

fn second_device(a: &mut Client, b: &mut Client, c: &mut Client, key: &ConvKey) {
    wait(&mut [a, b, c], "a second device signs in", |all| {
        all[2].opened(key)
    });
    c.act(|s| s.select_conversation(key));
    wait(&mut [a, b, c], "and is not let in", |all| {
        all[2]
            .view()
            .is_some_and(|v| v.standing == Standing::Outside)
    });
    let code = c.state.sealed.code.clone().unwrap();
    a.act(|s| s.admit_device(&code));
    wait(&mut [a, b, c], "until its code was typed", |all| {
        all[2].active()
    });
    let late = format!("{SECRET}-4");
    b.says(&late);
    wait(
        &mut [a, b, c],
        "it reads what is said from then on",
        |all| all.iter().all(|c| c.has(&late)),
    );
    assert_eq!(c.count(&format!("{SECRET}-1")), 0);
    let theirs = format!("{SECRET}-5");
    c.says(&theirs);
    wait(&mut [a, b, c], "and writes", |all| {
        all.iter().all(|c| c.has(&theirs))
    });
    c.send(vec![Command::SignOut]);
    wait(&mut [a, b, c], "signed out", |all| {
        all[2].state.me.is_none() || all[2].state.sealed.code.is_none()
    });
    let after = format!("{SECRET}-6");
    a.says(&after);
    wait(&mut [a, b], "and is no longer among the devices", |all| {
        let own = all[0].view().map(|v| v.devices.len());
        all.iter().all(|c| c.has(&after)) && own == Some(1)
    });
}

fn group(a: &mut Client, b: &mut Client, other: &String) {
    a.act(|s| s.create_group("Gizli", std::slice::from_ref(other)));
    let key = |c: &Client| {
        let mut keys = c.state.inbox.convs.iter().map(|c| c.key.clone());
        keys.find(|k| matches!(k, ConvKey::Group(_)))
    };
    wait(&mut [a, b], "a group appears", |all| {
        all.iter().all(|c| key(c).is_some())
    });
    let key = key(a).unwrap();
    for c in [&mut *a, &mut *b] {
        if c.state.inbox.selected.as_ref() != Some(&key) {
            c.act(|s| s.select_conversation(&key));
        }
    }
    a.act(|s| s.refresh_sealed());
    wait(&mut [a, b], "the group can be encrypted", |all| {
        all[0].view().is_some_and(|v| v.ready)
    });
    b.act(|s| s.begin_sealing());
    wait(&mut [a, b], "the group is encrypted", |all| {
        all.iter().all(|c| c.active())
    });
    let text = format!("{SECRET}-group");
    a.says(&text);
    wait(&mut [a, b], "a group message once on both", |all| {
        all.iter().all(|c| c.has(&text))
    });
}
