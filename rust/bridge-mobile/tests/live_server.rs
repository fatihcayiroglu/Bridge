//! The phones' core against a REAL Bridge server: signing in with and without a second step, the
//! sign-in kept in the vault and back after a restart, a stolen older cookie, the live connection,
//! sending, a message that waits without a connection and is delivered once, editing, deleting,
//! reacting, another person's message, and signing out; the world of a voice channel and a round of
//! Tower Chaos between two phones (the server's world is on: `SOCIAL_WORLD_ENABLED=true`).
//!
//! `test = false` in Cargo.toml: it runs only when named, and panics without a server:
//! `BRIDGE_DEV_URL=http://127.0.0.1:3000 cargo test -p bridge-mobile --test live_server`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bridge_mobile::{
    Answer, Attached, Bridge, CallEnd, Changed, Delivery, Entered, EventRow, GamePress,
    InboxFilter, Line, Link, Opened, OtherWriter, PackageWhole, PageEditStatus, Paired, Picture,
    Place, PlayNotice, PushService, RingEnd, RingPhase, RoundPhase, SealedStanding, SealedTrust,
    Stage, Trouble, Vault, VaultError, VideoCodec, Watcher, opened_notice,
};
use bridge_net::{Api, Realtime, random_id};
use tokio::sync::mpsc;

const T: Duration = Duration::from_secs(20);

fn base() -> String {
    std::env::var("BRIDGE_DEV_URL")
        .ok()
        .filter(|url| !url.trim().is_empty())
        .expect("BRIDGE_DEV_URL must identify the isolated live test server")
}

/// What the Android Keystore or the iOS Keychain would hold.
#[derive(Debug, Default)]
struct Keys(Mutex<HashMap<String, String>>);
impl Vault for Keys {
    fn read(&self, name: String) -> Result<Option<String>, VaultError> {
        Ok(self.0.lock().unwrap().get(&name).cloned())
    }
    fn write(&self, name: String, secret: String) -> Result<(), VaultError> {
        self.0.lock().unwrap().insert(name, secret);
        Ok(())
    }
    fn erase(&self, name: String) -> Result<(), VaultError> {
        self.0.lock().unwrap().remove(&name);
        Ok(())
    }
}
impl Keys {
    fn only(&self) -> Option<String> {
        let all = self.0.lock().unwrap();
        assert!(
            all.len() <= 1,
            "one secret for one server: {:?}",
            all.keys()
        );
        all.values().next().cloned()
    }
}

struct Told(mpsc::UnboundedSender<Changed>);
impl Watcher for Told {
    fn changed(&self, what: Changed) {
        let _ = self.0.send(what);
    }
}

fn phone(base: &str, keys: &Arc<Keys>) -> (Arc<Bridge>, mpsc::UnboundedReceiver<Changed>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let bridge = Bridge::new(base.into(), keys.clone(), Arc::new(Told(tx))).unwrap();
    (bridge, rx)
}

async fn until(rx: &mut mpsc::UnboundedReceiver<Changed>, pred: impl Fn(&Changed) -> bool) {
    tokio::time::timeout(T, async {
        loop {
            if pred(&rx.recv().await.expect("changes go on")) {
                return;
            }
        }
    })
    .await
    .expect("the change within the time");
}

/// Waits until `check` holds, looking again after each change.
async fn eventually(rx: &mut mpsc::UnboundedReceiver<Changed>, check: impl Fn() -> bool) {
    tokio::time::timeout(T, async {
        while !check() {
            let _ = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await;
        }
    })
    .await
    .expect("the state within the time");
}

/// RFC 6238 with the defaults of the server: SHA-1, 6 digits, 30 seconds.
fn totp(secret: &str) -> String {
    let mut bits = 0u64;
    let mut held = 0;
    let mut key = vec![];
    for c in secret.trim_end_matches('=').bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a',
            b'2'..=b'7' => c - b'2' + 26,
            _ => continue,
        };
        bits = bits << 5 | u64::from(v);
        held += 5;
        if held >= 8 {
            held -= 8;
            key.push((bits >> held & 0xff) as u8);
        }
    }
    let step = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
        / 30;
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, &key);
    let mac = ring::hmac::sign(&key, &step.to_be_bytes());
    let mac = mac.as_ref();
    let at = (mac[19] & 0xf) as usize;
    let n = u32::from_be_bytes([mac[at] & 0x7f, mac[at + 1], mac[at + 2], mac[at + 3]]);
    format!("{:06}", n % 1_000_000)
}

struct Person {
    api: Api,
    token: String,
    id: String,
    name: String,
    password: String,
}

async fn person(base: &str, tag: &str) -> Person {
    let api = Api::new(base).unwrap();
    let name = format!("phone_{tag}_{}", &random_id("x")[2..10]);
    let password = format!("Ph-{}!", &random_id("p")[2..18]);
    let s = api
        .register(&name, &password, &format!("{tag} Çağrı"))
        .await
        .expect("register");
    Person {
        api,
        token: s.token,
        id: s.user.id,
        name,
        password,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_signs_in_stays_signed_in_talks_and_signs_out() {
    let base = base();
    let owner = person(&base, "owner").await;
    let other = person(&base, "other").await;
    let server = owner
        .api
        .create_server(&owner.token, "Telefon testi")
        .await
        .unwrap();
    let channel = owner
        .api
        .create_channel(&owner.token, &server.id, "genel-telefon")
        .await
        .unwrap();
    let code = owner
        .api
        .create_invite(&owner.token, &server.id)
        .await
        .unwrap();
    other.api.use_invite(&other.token, &code).await.unwrap();

    let keys = Arc::new(Keys::default());
    let (bridge, mut told) = phone(&base, &keys);
    assert_eq!(bridge.resume().await, Ok(None), "nothing kept yet");
    assert_eq!(
        bridge
            .sign_in(owner.name.clone(), "not-the-password".into())
            .await,
        Err(Trouble::WrongPassword)
    );
    assert_eq!(keys.only(), None);
    let Entered::In { me } = bridge
        .sign_in(format!(" {} ", owner.name), owner.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    assert_eq!(me.id, owner.id);
    assert_eq!(me.name, "owner Çağrı");
    let first_cookie = keys.only().expect("the sign-in is kept in the vault");
    until(&mut told, |c| *c == Changed::Link { link: Link::Online }).await;

    bridge.load_servers().await.unwrap();
    let mine = bridge.servers();
    assert!(mine.iter().any(|s| s.id == server.id && s.mine));
    bridge.load_channels(server.id.clone()).await.unwrap();
    let rows: Vec<_> = bridge
        .channels(server.id.clone())
        .into_iter()
        .flat_map(|s| s.channels)
        .collect();
    assert!(rows.iter().any(|c| c.id == channel.id && c.writes));

    let place = Place::Channel {
        server_id: server.id.clone(),
        channel_id: channel.id.clone(),
    };
    bridge.open(place.clone()).await.unwrap();
    assert!(bridge.talk(place.clone()).loaded);

    // Sent from the phone: once, with the server's id, also after the server's own echo.
    bridge
        .send(place.clone(), "Merhaba, telefondan 👋".into(), None)
        .await
        .unwrap();
    let ours = || {
        bridge
            .talk(place.clone())
            .messages
            .into_iter()
            .filter(|m| m.words == "Merhaba, telefondan 👋")
            .collect::<Vec<_>>()
    };
    eventually(&mut told, || {
        let o = ours();
        o.len() == 1 && o[0].delivery == Delivery::Sent && o[0].mine
    })
    .await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        ours().len(),
        1,
        "the echo of the server is not a second message"
    );
    let sent_id = ours()[0].id.clone();

    // Another person writes: it comes over the live connection.
    let (rt, _events) = Realtime::connect(&base, &other.token, T).await.unwrap();
    rt.join_channel(&channel.id).await.unwrap();
    rt.send_message(&server.id, &channel.id, "Hoş geldin", None, T)
        .await
        .unwrap();
    eventually(&mut told, || {
        bridge.talk(place.clone()).messages.iter().any(|m| {
            m.words == "Hoş geldin" && !m.mine && m.author_id.as_deref() == Some(&other.id)
        })
    })
    .await;

    // Edited, reacted to and deleted, as the server confirms it.
    bridge
        .edit(place.clone(), sent_id.clone(), "Merhaba, düzeltildi".into())
        .await
        .unwrap();
    let row = |id: &str| {
        bridge
            .talk(place.clone())
            .messages
            .into_iter()
            .find(|m| m.id == id)
    };
    assert!(row(&sent_id).is_some_and(|m| m.edited && m.words == "Merhaba, düzeltildi"));
    bridge
        .react(place.clone(), sent_id.clone(), "👍".into())
        .await
        .unwrap();
    assert!(
        row(&sent_id).is_some_and(|m| m.reactions.iter().any(|r| r.emoji == "👍" && r.count == 1))
    );
    bridge.delete(place.clone(), sent_id.clone()).await.unwrap();
    assert!(row(&sent_id).is_none());
    assert_eq!(
        bridge.send(place.clone(), "x".repeat(2001), None).await,
        Err(Trouble::TooLong)
    );

    // Behind other apps there is no connection: what is written waits, and goes once it is back.
    bridge.awake(false);
    until(&mut told, |c| {
        matches!(
            c,
            Changed::Link {
                link: Link::Resting | Link::Offline
            }
        )
    })
    .await;
    let waiting = bridge
        .send(place.clone(), "Yolda bekleyen".into(), None)
        .await;
    let later = || {
        bridge
            .talk(place.clone())
            .messages
            .into_iter()
            .filter(|m| m.words == "Yolda bekleyen")
            .collect::<Vec<_>>()
    };
    assert!(
        waiting.is_ok() || waiting == Err(Trouble::Offline),
        "{waiting:?}"
    );
    assert_eq!(later().len(), 1);
    assert_ne!(
        later()[0].delivery,
        Delivery::Sent,
        "not sent without a connection"
    );
    bridge.awake(true);
    eventually(&mut told, || {
        let l = later();
        l.len() == 1 && l[0].delivery == Delivery::Sent
    })
    .await;
    let page = owner
        .api
        .messages(&owner.token, &channel.id, 50, None)
        .await
        .unwrap();
    assert_eq!(
        page.messages
            .iter()
            .filter(|m| m.content == "Yolda bekleyen")
            .count(),
        1,
        "delivered once"
    );
    bridge.leave().await;
    drop(bridge);

    // The app starts again: back without a password, with a cookie of its own.
    let (again, mut told_again) = phone(&base, &keys);
    let back = again.resume().await.unwrap().expect("signed in again");
    assert_eq!(back.id, owner.id);
    until(&mut told_again, |c| {
        *c == Changed::Link { link: Link::Online }
    })
    .await;
    again.load_servers().await.unwrap();
    assert!(again.servers().iter().any(|s| s.id == server.id));
    let second_cookie = keys.only().expect("still kept");
    assert_ne!(
        second_cookie, first_cookie,
        "every refresh gives a cookie of its own"
    );

    // Whoever copied the first cookie gets nothing with it, and it is not kept.
    let stolen = Arc::new(Keys::default());
    let (thief, _) = phone(&base, &stolen);
    stolen
        .write(format!("sign-in {}", thief.address()), first_cookie)
        .unwrap();
    assert_eq!(thief.resume().await, Ok(None));
    assert_eq!(stolen.only(), None);

    // Signing out: nothing left here, and the server does not take the cookie any more.
    let last_cookie = keys.only();
    match again.sign_out().await {
        // A reused cookie may have ended the family already: then the server says so.
        Ok(()) | Err(Trouble::SignedOut) => {}
        other => panic!("{other:?}"),
    }
    assert_eq!(keys.only(), None);
    assert!(again.me().is_none());
    let replay = Arc::new(Keys::default());
    let (later_phone, _) = phone(&base, &replay);
    if let Some(cookie) = last_cookie {
        replay
            .write(format!("sign-in {}", later_phone.address()), cookie)
            .unwrap();
    }
    assert_eq!(
        later_phone.resume().await,
        Ok(None),
        "a signed-out cookie is dead"
    );
}

/// Five tries of a second factor in five minutes from one address (`RL_2FA_MAX`, unchanged in the
/// test server): the enrolment from a phone takes three, the signing in two; no other test here uses any. Recovery codes, a code used twice and
/// the limit itself are tested on the server (`twoFactor` suites).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_second_step_with_the_code_of_an_app() {
    let base = base();
    let p = person(&base, "twofactor").await;
    // Begun and confirmed from a phone that is signed in, as a person does it in the account's security.
    let setting = Arc::new(Keys::default());
    let (setter, mut told) = phone(&base, &setting);
    setter
        .sign_in(p.name.clone(), p.password.clone())
        .await
        .unwrap();
    eventually(&mut told, || setter.link() == Link::Online).await;
    let enrolment = setter.begin_two_factor(p.password.clone()).await.unwrap();
    assert!(enrolment.secret.len() >= 16, "a secret for the app");
    assert!(
        enrolment
            .picture
            .as_ref()
            .is_some_and(|png| png.starts_with(b"\x89PNG")),
        "and its QR code"
    );
    assert!(
        !setter.security().await.unwrap().two_factor,
        "not on before a code"
    );
    let confirmed_with = totp(&enrolment.secret);
    let recovery = setter
        .confirm_two_factor(confirmed_with.clone())
        .await
        .unwrap();
    assert!(!recovery.is_empty());
    let seen = setter.security().await.unwrap();
    assert!(
        seen.two_factor && seen.codes_left as usize == recovery.len(),
        "{seen:?}"
    );
    setter.sign_out().await.unwrap();

    let keys = Arc::new(Keys::default());
    let (bridge, _) = phone(&base, &keys);
    assert_eq!(
        bridge.second_step("123456".into()).await,
        Err(Trouble::CodeExpired),
        "no code without a first step, and the server is not asked"
    );
    assert_eq!(
        bridge.sign_in(p.name.clone(), p.password.clone()).await,
        Ok(Entered::CodeWanted)
    );
    assert_eq!(keys.only(), None, "nothing kept before the second step");
    assert_eq!(
        bridge.second_step("000000".into()).await,
        Err(Trouble::WrongCode)
    );
    assert_eq!(keys.only(), None);
    // The code that confirmed the factor counts once; the next one of the app is waited for.
    while totp(&enrolment.secret) == confirmed_with {
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    let me = bridge.second_step(totp(&enrolment.secret)).await.unwrap();
    assert_eq!(me.id, p.id);
    assert!(keys.only().is_some(), "kept only now");
    bridge.sign_out().await.unwrap();
    assert_eq!(keys.only(), None);
}

/// One phone lets another into the account by its code (`/api/pair`): wrong password refused,
/// the session handed to the new phone is its own, codes refused, cancelled and run out.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
/// Also marks the phone that was let in as the owner's device: proving the password again is limited per address, and
/// this test runs alone on the iOS job's server.
async fn a_phone_lets_another_in_by_its_code() {
    let base = base();
    let owner = person(&base, "pair").await;

    // The phone where the person is signed in.
    let old_keys = Arc::new(Keys::default());
    let (old, _told) = phone(&base, &old_keys);
    let Entered::In { .. } = old
        .sign_in(owner.name.clone(), owner.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };

    // The new phone shows a code.
    let new_keys = Arc::new(Keys::default());
    let (new, _told_new) = phone(&base, &new_keys);
    let offer = new.pair_begin().await.unwrap();
    assert_eq!(offer.code.len(), 9, "{}", offer.code);
    assert!(offer.rows.len() >= 21 && offer.rows.iter().all(|r| r.len() == offer.rows.len()));
    assert!(
        offer
            .rows
            .iter()
            .all(|r| r.chars().all(|c| c == '0' || c == '1'))
    );
    assert!(matches!(
        new.pair_wait().await.unwrap(),
        Paired::Waiting { read: false, .. }
    ));

    // Not a code at all, and a code nobody shows.
    assert_eq!(old.pair_look("12".into()).await, Err(Trouble::WrongCode));
    assert_eq!(old.pair_look("BCDF-GHJK".into()).await, Err(Trouble::Gone));

    let typed = offer.code.to_lowercase().replace('-', " ");
    let ask = old.pair_look(typed.clone()).await.unwrap();
    assert_eq!(ask.code, offer.code);
    assert!(!ask.other_network, "the same machine");
    assert!(matches!(
        new.pair_wait().await.unwrap(),
        Paired::Waiting { read: true, .. }
    ));
    assert_eq!(
        old.pair_allow(typed.clone(), "not-the-password".into(), None)
            .await,
        Err(Trouble::WrongPassword)
    );
    assert_eq!(new_keys.only(), None, "nothing handed over yet");
    old.pair_allow(typed, owner.password.clone(), None)
        .await
        .unwrap();
    let Paired::In { me } = new.pair_wait().await.unwrap() else {
        panic!("let in")
    };
    assert_eq!(me.id, owner.id);
    let theirs = new_keys
        .only()
        .expect("the new phone keeps its own sign-in");
    assert_ne!(
        Some(theirs.clone()),
        old_keys.only(),
        "no token went from one to the other"
    );
    assert_eq!(new.me().map(|p| p.id), Some(owner.id.clone()));
    // Used once.
    assert_eq!(new.pair_wait().await, Err(Trouble::Gone));

    // The phone that was let in is marked as the owner's device from the old one: a name that is no short line is
    // refused before anything is proved, then the password again.
    let theirs_now = new.sessions().await.unwrap();
    let new_session = theirs_now
        .sessions
        .iter()
        .find(|s| s.current)
        .unwrap()
        .id
        .clone();
    assert!(matches!(
        old.trust_session(
            new_session.clone(),
            "x".repeat(41),
            owner.password.clone(),
            None
        )
        .await,
        Err(Trouble::Refused { .. })
    ));
    let marked = old
        .trust_session(
            new_session.clone(),
            " New phone ".into(),
            owner.password.clone(),
            None,
        )
        .await
        .unwrap();
    let row = marked
        .sessions
        .iter()
        .find(|s| s.id == new_session)
        .unwrap();
    assert!(row.trusted && !row.current);
    assert_eq!(row.name, "New phone");
    // The new phone sees its own mark.
    let seen = new.sessions().await.unwrap();
    assert!(seen.sessions[0].current && seen.sessions[0].trusted);
    // Ending only the unmarked sessions leaves the marked phone; the mark then comes off without asking again.
    let left = old.end_other_sessions(true).await.unwrap();
    assert!(left.sessions.iter().any(|s| s.id == new_session));
    assert_eq!(left.unmarked_others, 0);
    let unmarked = old.untrust_session(new_session.clone()).await.unwrap();
    assert_eq!(unmarked.unmarked_others, 1);

    // A code that is refused, and one that is cancelled.
    let third = phone(&base, &Arc::new(Keys::default())).0;
    let offer = third.pair_begin().await.unwrap();
    old.pair_look(offer.code.clone()).await.unwrap();
    old.pair_refuse(offer.code.clone()).await.unwrap();
    assert_eq!(third.pair_wait().await, Ok(Paired::Refused));
    let offer = third.pair_begin().await.unwrap();
    third.pair_cancel().await.unwrap();
    assert_eq!(old.pair_look(offer.code).await, Err(Trouble::Gone));

    new.sign_out().await.unwrap();
    old.sign_out().await.unwrap();
}

/// Friends, requests and blocked people (NATIVE-PARITY A6 and A10): a phone asks somebody by name, the other side
/// sees the request and accepts it, both are friends, a friendship ends, a block hides them and is taken back.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_keeps_friends_requests_and_blocked_people() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;

    let keys = Arc::new(Keys::default());
    let (phone_a, mut told) = phone(&base, &keys);
    phone_a
        .sign_in(ada.name.clone(), ada.password.clone())
        .await
        .unwrap();
    assert!(
        !phone_a.people().loaded,
        "nothing is shown before it was read"
    );
    phone_a.load_people().await.unwrap();
    until(&mut told, |c| *c == Changed::People).await;
    let empty = phone_a.people();
    assert!(empty.loaded && empty.friends.is_empty() && empty.asking.is_empty());

    assert!(matches!(
        phone_a.ask_friend("two words".into()).await,
        Err(Trouble::Refused { .. })
    ));
    phone_a
        .ask_friend(format!(" @{} ", ben.name))
        .await
        .unwrap();

    let other_keys = Arc::new(Keys::default());
    let (phone_b, _told_b) = phone(&base, &other_keys);
    phone_b
        .sign_in(ben.name.clone(), ben.password.clone())
        .await
        .unwrap();
    phone_b.load_people().await.unwrap();
    let asking = phone_b.people().asking;
    assert_eq!(asking.len(), 1);
    assert_eq!(asking[0].person.id, ada.id);
    phone_b
        .answer_friend(asking[0].request_id.clone(), true)
        .await
        .unwrap();
    assert!(phone_b.people().asking.is_empty());
    assert_eq!(phone_b.people().friends[0].person.id, ada.id);

    phone_a.load_people().await.unwrap();
    assert_eq!(phone_a.people().friends[0].person.id, ben.id);

    phone_a.remove_friend(ben.id.clone()).await.unwrap();
    assert!(phone_a.people().friends.is_empty());

    phone_a.block(ben.id.clone()).await.unwrap();
    let blocked = phone_a.people().blocked;
    assert_eq!(blocked.len(), 1);
    assert_eq!(blocked[0].user_id, ben.id);
    assert_eq!(
        blocked[0].person.as_ref().map(|p| p.id.clone()),
        Some(ben.id.clone())
    );
    phone_a.unblock(ben.id.clone()).await.unwrap();
    assert!(phone_a.people().blocked.is_empty());

    phone_a.sign_out().await.unwrap();
    phone_b.sign_out().await.unwrap();
    assert_eq!(phone_a.load_people().await, Err(Trouble::SignedOut));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_lists_the_sessions_and_ends_the_others() {
    let base = base();
    let ada = person(&base, "devices").await;
    // A second way in for Ada, as a laptop would be.
    let laptop_api = Api::new(&base).unwrap();
    let laptop = match laptop_api
        .login(&ada.name, &ada.password)
        .await
        .expect("a second session")
    {
        bridge_net::LoginOutcome::Authenticated(session) => session,
        other => panic!("no second step was set up: {other:?}"),
    };

    let keys = Arc::new(Keys::default());
    let (phone_a, _told) = phone(&base, &keys);
    phone_a
        .sign_in(ada.name.clone(), ada.password.clone())
        .await
        .unwrap();
    let all = phone_a.sessions().await.unwrap();
    assert!(all.known);
    assert!(all.sessions.len() >= 3, "{:?}", all.sessions);
    assert!(all.sessions[0].current, "this phone first");
    assert_eq!(all.unmarked_others as usize, all.sessions.len() - 1);
    let others: Vec<String> = all
        .sessions
        .iter()
        .filter(|s| !s.current)
        .map(|s| s.id.clone())
        .collect();
    let this = all.sessions[0].id.clone();

    // This phone's own session ends by signing out, not from the list.
    assert_eq!(
        phone_a.end_session(this.clone()).await,
        Err(Trouble::Refused {
            code: "THIS_SESSION".into()
        })
    );
    // Marking a device proves the password again, which shares the server's limit of five tries in five minutes
    // per address with the other tests here; it is tested with letting a device in, on the iOS job's server
    // (`a_phone_lets_another_in_by_its_code`). Without a mark, "only the unmarked ones" ends one of them…
    let first = others[0].clone();
    let fewer = phone_a.end_session(first.clone()).await.unwrap();
    assert!(fewer.sessions.iter().all(|s| s.id != first));
    assert_eq!(fewer.unmarked_others as usize, others.len() - 1);
    // …and every other one, as nothing is marked.
    let alone = phone_a.end_other_sessions(true).await.unwrap();
    assert_eq!(alone.sessions.len(), 1);
    assert!(alone.sessions[0].current);
    assert_eq!(alone.unmarked_others, 0);
    assert_eq!(
        phone_a
            .end_other_sessions(false)
            .await
            .unwrap()
            .sessions
            .len(),
        1
    );
    // The ended sessions cannot be used any more.
    assert!(laptop_api.account_sessions(&laptop.token).await.is_err());
    assert!(ada.api.account_sessions(&ada.token).await.is_err());

    phone_a.sign_out().await.unwrap();
    assert_eq!(phone_a.sessions().await, Err(Trouble::SignedOut));
}

/// Signing out everywhere ends this phone's sign-in and every other one of the account, and keeps nothing.
#[tokio::test]
async fn a_phone_signs_out_everywhere() {
    let base = base();
    let owner = person(&base, "everywhere").await;
    let other = Api::new(&base).expect("the address");
    let Ok(bridge_net::LoginOutcome::Authenticated(laptop)) =
        other.login(&owner.name, &owner.password).await
    else {
        panic!("the other device signs in");
    };
    let keys = Arc::new(Keys::default());
    let (phone_a, _told) = phone(&base, &keys);
    let Entered::In { .. } = phone_a
        .sign_in(owner.name.clone(), owner.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    assert!(phone_a.sessions().await.unwrap().sessions.len() >= 2);
    phone_a.sign_out_everywhere().await.unwrap();
    assert_eq!(phone_a.sessions().await, Err(Trouble::SignedOut));
    assert!(
        keys.0.lock().unwrap().is_empty(),
        "nothing of it is kept on the phone"
    );
    assert!(
        other.account_sessions(&laptop.token).await.is_err(),
        "the other device is signed out too"
    );
}

/// The smallest true picture: a PNG of one grey point, as a camera's would be checked.
fn one_point_png() -> Vec<u8> {
    fn crc(bytes: &[u8]) -> u32 {
        let mut c = !0u32;
        for b in bytes {
            c ^= u32::from(*b);
            for _ in 0..8 {
                c = if c & 1 == 1 {
                    0xedb8_8320 ^ (c >> 1)
                } else {
                    c >> 1
                };
            }
        }
        !c
    }
    fn adler(bytes: &[u8]) -> u32 {
        let (mut a, mut b) = (1u32, 0u32);
        for x in bytes {
            a = (a + u32::from(*x)) % 65521;
            b = (b + a) % 65521;
        }
        (b << 16) | a
    }
    fn chunk(out: &mut Vec<u8>, kind: &[u8], data: &[u8]) {
        out.extend((data.len() as u32).to_be_bytes());
        let mut body = kind.to_vec();
        body.extend(data);
        out.extend(&body);
        out.extend(crc(&body).to_be_bytes());
    }
    let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
    let mut head = 1u32.to_be_bytes().to_vec();
    head.extend(1u32.to_be_bytes());
    head.extend([8, 0, 0, 0, 0]);
    chunk(&mut png, b"IHDR", &head);
    // One row: no filter, one grey byte; stored without packing.
    let row = [0u8, 0x80];
    let mut data = vec![0x78, 0x01, 1, 2, 0, 0xfd, 0xff];
    data.extend(row);
    data.extend(adler(&row).to_be_bytes());
    chunk(&mut png, b"IDAT", &data);
    chunk(&mut png, b"IEND", &[]);
    png
}

/// A phone sends two pictures to a channel with words under the first; both come back as pictures, and what is not
/// a picture, or more than ten, or a picture in a direct message, is refused before anything goes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_sends_pictures_to_a_channel() {
    let base = base();
    let owner = person(&base, "pictures").await;
    let server = owner
        .api
        .create_server(&owner.token, "Resim")
        .await
        .unwrap();
    let channel = owner
        .api
        .create_channel(&owner.token, &server.id, "resimler")
        .await
        .unwrap();
    let keys = Arc::new(Keys::default());
    let (bridge, mut told) = phone(&base, &keys);
    let Entered::In { .. } = bridge
        .sign_in(owner.name.clone(), owner.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    until(&mut told, |c| *c == Changed::Link { link: Link::Online }).await;
    let place = Place::Channel {
        server_id: server.id.clone(),
        channel_id: channel.id.clone(),
    };
    bridge.open(place.clone()).await.unwrap();
    let picture = |name: &str| Picture {
        name: name.into(),
        kind: "image/png".into(),
        bytes: one_point_png(),
    };
    let sent = bridge
        .send_pictures(
            place.clone(),
            vec![picture("/DCIM/first.png"), picture("second")],
            "deniz kenari".into(),
        )
        .await
        .unwrap();
    assert_eq!(sent, 2);
    eventually(&mut told, || {
        let talk = bridge.talk(place.clone());
        talk.messages
            .iter()
            .filter(|m| m.attached.as_ref().is_some_and(|a| a.picture))
            .count()
            == 2
    })
    .await;
    let talk = bridge.talk(place.clone());
    let pictures: Vec<_> = talk
        .messages
        .iter()
        .filter(|m| m.attached.is_some())
        .collect();
    assert!(pictures.iter().any(|m| m.words == "deniz kenari"));
    for m in &pictures {
        let attached = m.attached.as_ref().unwrap();
        assert!(attached.url.starts_with("/uploads/"), "{}", attached.url);
        assert!(attached.kind.starts_with("image/"), "{}", attached.kind);
        // The phone opens what it sent: a picture it can draw, under a name a file system keeps.
        let opened = bridge.open_attachment(attached.clone()).await.unwrap();
        assert!(opened.picture, "{}", opened.kind);
        assert!(!opened.bytes.is_empty());
        assert!(!opened.name.contains('/'), "{}", opened.name);
    }
    let elsewhere = Attached {
        url: "https://elsewhere.example/uploads/a.png".into(),
        name: "a.png".into(),
        kind: "image/png".into(),
        picture: true,
    };
    assert_eq!(
        bridge.open_attachment(elsewhere).await.unwrap_err(),
        Trouble::Refused {
            code: "NOT_AN_UPLOAD".into()
        }
    );

    let video = Picture {
        name: "clip.mp4".into(),
        kind: "video/mp4".into(),
        bytes: vec![1; 16],
    };
    let refused = bridge
        .send_pictures(place.clone(), vec![picture("a"), video], String::new())
        .await;
    assert!(
        matches!(refused, Err(Trouble::Refused { .. })),
        "{refused:?}"
    );
    let many = (0..11).map(|n| picture(&n.to_string())).collect();
    let refused = bridge
        .send_pictures(place.clone(), many, String::new())
        .await;
    assert_eq!(refused, Err(Trouble::TooLong));
    // Nothing of what was refused went out.
    let after = bridge.talk(place.clone());
    assert_eq!(
        after
            .messages
            .iter()
            .filter(|m| m.attached.is_some())
            .count(),
        2
    );
    let direct = Place::Direct {
        dm_id: "x".into(),
        user_id: owner.id.clone(),
    };
    let refused = bridge
        .send_pictures(direct, vec![picture("a")], String::new())
        .await;
    assert!(
        matches!(refused, Err(Trouble::Refused { .. })),
        "{refused:?}"
    );
}

/// A phone reads the catalog's bots for its community with what each asks to be allowed. One that only describes a
/// bot is not added, by the phone or, asked anyway, by the server; nor by a member who may not change the community.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_reads_the_bots_of_the_catalog_and_adds_none_that_cannot_be() {
    let base = base();
    let owner = person(&base, "bots").await;
    let server = owner
        .api
        .create_server(&owner.token, "Botlar")
        .await
        .unwrap();

    let keys = Arc::new(Keys::default());
    let (bridge, mut told) = phone(&base, &keys);
    let Entered::In { .. } = bridge
        .sign_in(owner.name.clone(), owner.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    until(&mut told, |c| *c == Changed::Link { link: Link::Online }).await;
    let bots = bridge
        .bots_for(server.id.clone(), String::new())
        .await
        .unwrap();
    // The server's own examples describe a bot; none is bound to one that runs.
    let Some(example) = bots.iter().find(|b| !b.may_add).cloned() else {
        panic!("the catalog has its examples: {bots:?}")
    };
    assert!(example.asks.iter().any(|a| a == "commands"), "{example:?}");
    assert!(!example.here);
    let found = bridge
        .bots_for(server.id.clone(), example.name.clone())
        .await
        .unwrap();
    assert!(
        found.iter().any(|b| b.id == example.id),
        "found by its name"
    );
    assert_eq!(
        bridge.add_bot(server.id.clone(), example.clone()).await,
        Err(Trouble::Refused {
            code: "BOT_NOT_INSTALLABLE".into()
        })
    );
    let mut forced = example.clone();
    forced.may_add = true;
    assert!(
        bridge.add_bot(server.id.clone(), forced).await.is_err(),
        "the server does not add it either"
    );
    let bots = bridge
        .bots_for(server.id.clone(), String::new())
        .await
        .unwrap();
    assert!(bots.iter().all(|b| !b.here));
}

/// A phone reads the packages of the marketplace and looks into one before anybody is asked. Against a server with
/// packages that staff let through (`PHONE_PACKAGE_THEME`, `PHONE_PACKAGE_GAME` and `PHONE_PACKAGE_TEMPLATE`, ids
/// published by another account), a theme is installed with exactly what it asks and taken off again, a game where
/// games are off is refused, and a template makes a community.
/// Without them only the listing and the refusals are read: the test server has no staff to let a package through.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_looks_into_a_package_before_it_is_installed() {
    let base = base();
    let owner = person(&base, "packages").await;
    let keys = Arc::new(Keys::default());
    let (bridge, mut told) = phone(&base, &keys);
    let Entered::In { .. } = bridge
        .sign_in(owner.name.clone(), owner.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    until(&mut told, |c| *c == Changed::Link { link: Link::Online }).await;
    for kind in ["theme", "game", "template"] {
        let shelf = bridge
            .packages(kind.into(), String::new(), String::new(), 0)
            .await
            .unwrap();
        assert!(shelf.rows.iter().all(|row| row.kind == kind), "{shelf:?}");
        assert_eq!(shelf.more, (shelf.rows.len() as u64) < shelf.total);
        let categories = bridge.package_categories(kind.into()).await.unwrap();
        assert!(!categories.is_empty(), "{kind} has categories");
    }
    assert_eq!(
        bridge.package_of("nobody.nothing".into()).await,
        Err(Trouble::Gone)
    );

    let named = |name: &str| std::env::var(name).unwrap_or_default();
    let (theme, game, template) = (
        named("PHONE_PACKAGE_THEME"),
        named("PHONE_PACKAGE_GAME"),
        named("PHONE_PACKAGE_TEMPLATE"),
    );
    if theme.is_empty() || game.is_empty() || template.is_empty() {
        return;
    }
    // Where the server has games of others switched off, the phone offers none, and refuses one asked anyway.
    let maze = bridge.package_of(game).await.unwrap();
    assert_eq!(maze.whole, PackageWhole::Whole, "checked on the phone");
    if maze.halted.is_some() {
        assert_eq!(
            bridge.install_package(maze, false).await,
            Err(Trouble::Refused {
                code: "NOT_INSTALLABLE".into()
            })
        );
    }
    let shown = bridge.package_of(theme.clone()).await.unwrap();
    assert_eq!(shown.whole, PackageWhole::Whole, "checked on the phone");
    assert_eq!(
        (shown.halted.as_deref(), shown.mine.is_none()),
        (None, true),
        "{shown:?}"
    );
    let found = bridge
        .packages("theme".into(), shown.name.clone(), String::new(), 0)
        .await
        .unwrap();
    assert!(found.rows.iter().any(|row| row.id == theme && !row.mine));
    // Its category holds it, another one does not.
    let within = bridge
        .packages(
            "theme".into(),
            shown.name.clone(),
            shown.category.clone(),
            0,
        )
        .await
        .unwrap();
    assert!(within.rows.iter().any(|row| row.id == theme));
    let other = bridge
        .packages("theme".into(), shown.name.clone(), "light".into(), 0)
        .await
        .unwrap();
    assert!(other.rows.iter().all(|row| row.id != theme));
    // What was shown is what is agreed to: asking for something else is refused.
    let mut more = shown.clone();
    more.asks.push("messages:read".into());
    assert_eq!(
        bridge.install_package(more, false).await,
        Err(Trouble::Refused {
            code: "NOT_AVAILABLE".into()
        })
    );
    let installed = bridge.install_package(shown, false).await.unwrap();
    let mine = installed.mine.clone().expect("installed");
    assert_eq!(mine.version, installed.version);
    let found = bridge
        .packages("theme".into(), installed.name.clone(), String::new(), 0)
        .await
        .unwrap();
    assert!(found.rows.iter().any(|row| row.id == theme && row.mine));
    let removed = bridge.remove_package(installed).await.unwrap();
    assert!(removed.mine.is_none());

    let club = bridge.package_of(template).await.unwrap();
    assert_eq!(
        (club.kind.as_str(), club.halted.as_deref()),
        ("template", None)
    );
    let name = format!("Kulüp {}", &random_id("c")[2..8]);
    bridge.use_template(club, name.clone()).await.unwrap();
    let servers = owner.api.servers(&owner.token).await.unwrap();
    let made = servers
        .iter()
        .find(|s| s.name == name)
        .expect("the community was made");
    assert!(
        !owner
            .api
            .channels(&owner.token, &made.id)
            .await
            .unwrap()
            .is_empty()
    );
}

/// A phone answers a message in its thread, and begins and answers a forum post; a locked post is not written in.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_answers_in_threads_and_the_forum() {
    let base = base();
    let owner = person(&base, "threads").await;
    let server = owner
        .api
        .create_server(&owner.token, "Konular")
        .await
        .unwrap();
    let channel = owner
        .api
        .create_channel(&owner.token, &server.id, "genel")
        .await
        .unwrap();
    let forum = owner
        .api
        .create_channel_of_kind(&owner.token, &server.id, "sorular", "forum")
        .await
        .unwrap();
    let (writer, _events) = Realtime::connect(&base, &owner.token, T).await.unwrap();
    writer.join_channel(&channel.id).await.unwrap();
    let parent = writer
        .send_message(&server.id, &channel.id, "Cuma kim geliyor?", None, T)
        .await
        .unwrap();

    let keys = Arc::new(Keys::default());
    let (bridge, mut told) = phone(&base, &keys);
    let Entered::In { .. } = bridge
        .sign_in(owner.name.clone(), owner.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    until(&mut told, |c| *c == Changed::Link { link: Link::Online }).await;

    let answers = bridge.answers_to(parent.message_id.clone()).await.unwrap();
    assert!(answers.rows.is_empty() && !answers.locked);
    let nonce = Some("phone-thread-answer-1".to_string());
    let answered = bridge
        .answer_in(answers.thread_id.clone(), " Ben ".into(), nonce.clone())
        .await
        .unwrap();
    assert_eq!(
        answered
            .rows
            .iter()
            .map(|r| r.words.as_str())
            .collect::<Vec<_>>(),
        ["Ben"]
    );
    assert!(answered.rows[0].mine);
    let again = bridge
        .answer_in(answers.thread_id.clone(), "Ben".into(), nonce)
        .await
        .unwrap();
    assert_eq!(again.rows.len(), 1, "the same answer is not written twice");
    let opened_again = bridge.answers_to(parent.message_id.clone()).await.unwrap();
    assert_eq!(
        opened_again.thread_id, answers.thread_id,
        "the answers are one thread"
    );

    let post = bridge
        .new_post(
            forum.id.clone(),
            "Sunucu kuralları".into(),
            "Nereden okunur?".into(),
        )
        .await
        .unwrap();
    assert_eq!(post.title, "Sunucu kuralları");
    assert!(post.rows.iter().any(|r| r.words == "Nereden okunur?"));
    let posts = bridge.forum(forum.id.clone()).await.unwrap();
    let listed = posts
        .iter()
        .find(|p| p.thread_id == post.thread_id)
        .expect("the post is listed");
    assert_eq!(listed.start, "Nereden okunur?");
    assert!(listed.can_manage);
    let second = bridge
        .new_post(forum.id.clone(), "İkinci gönderi".into(), "".into())
        .await
        .unwrap();
    for _ in 0..2 {
        bridge
            .set_post_pinned(post.thread_id.clone(), true)
            .await
            .unwrap();
    }
    let pinned = bridge.forum(forum.id.clone()).await.unwrap();
    assert_eq!(pinned[0].thread_id, post.thread_id);
    assert!(pinned[0].pinned);
    assert!(
        pinned
            .iter()
            .any(|p| p.thread_id == second.thread_id && !p.pinned)
    );

    // A normal member sees the posts but cannot change either moderation flag.
    let guest = person(&base, "forumguest").await;
    let guest_keys = Arc::new(Keys::default());
    let (guest_phone, mut guest_told) = phone(&base, &guest_keys);
    let Entered::In { .. } = guest_phone
        .sign_in(guest.name.clone(), guest.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    until(&mut guest_told, |c| {
        *c == Changed::Link { link: Link::Online }
    })
    .await;
    let invite = bridge.make_invite(server.id.clone()).await.unwrap();
    assert_eq!(guest_phone.join_by_invite(invite).await.unwrap(), server.id);
    let guest_posts = guest_phone.forum(forum.id.clone()).await.unwrap();
    assert!(!guest_posts.is_empty());
    assert!(guest_posts.iter().all(|p| !p.can_manage));
    assert!(
        guest_phone
            .set_post_pinned(post.thread_id.clone(), false)
            .await
            .is_err()
    );
    assert!(
        guest_phone
            .set_post_locked(post.thread_id.clone(), true)
            .await
            .is_err()
    );
    let unchanged = bridge.forum(forum.id.clone()).await.unwrap();
    let still = unchanged
        .iter()
        .find(|p| p.thread_id == post.thread_id)
        .unwrap();
    assert!(still.pinned && !still.locked);
    bridge
        .set_post_pinned(post.thread_id.clone(), false)
        .await
        .unwrap();
    bridge
        .set_post_locked(post.thread_id.clone(), true)
        .await
        .unwrap();
    let locked = bridge.thread_of(post.thread_id.clone()).await.unwrap();
    assert!(locked.locked);
    bridge
        .set_post_locked(post.thread_id.clone(), false)
        .await
        .unwrap();
    assert!(
        !bridge
            .thread_of(post.thread_id.clone())
            .await
            .unwrap()
            .locked
    );
    let unpinned = bridge.forum(forum.id.clone()).await.unwrap();
    assert!(unpinned.iter().all(|p| !p.pinned));
    let answered = bridge
        .answer_in(post.thread_id.clone(), "#kurallar kanalında".into(), None)
        .await
        .unwrap();
    assert!(
        answered
            .rows
            .iter()
            .any(|r| r.words == "#kurallar kanalında")
    );

    owner
        .api
        .forum_flag(
            &owner.token,
            &post.thread_id,
            bridge_net::PostFlag::Locked,
            true,
        )
        .await
        .unwrap();
    assert!(
        bridge
            .thread_of(post.thread_id.clone())
            .await
            .unwrap()
            .locked
    );
    let refused = bridge
        .answer_in(post.thread_id.clone(), "bir şey daha".into(), None)
        .await;
    assert_eq!(
        refused,
        Err(Trouble::Refused {
            code: "THREAD_LOCKED".into()
        })
    );
    writer.close().await;
}

/// A phone reads a channel's page, adds a task and ticks it off; a tick on a task changed meanwhile changes nothing
/// over the other change.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_reads_pages_and_ticks_tasks() {
    let base = base();
    let owner = person(&base, "notes").await;
    let server = owner
        .api
        .create_server(&owner.token, "Notlar")
        .await
        .unwrap();
    let channel = owner
        .api
        .create_channel(&owner.token, &server.id, "plan")
        .await
        .unwrap();
    let page = owner
        .api
        .page_save(&owner.token, &channel.id, None, "Kurallar", "Saygılı ol.")
        .await
        .unwrap();

    let keys = Arc::new(Keys::default());
    let (bridge, mut told) = phone(&base, &keys);
    let Entered::In { .. } = bridge
        .sign_in(owner.name.clone(), owner.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    until(&mut told, |c| *c == Changed::Link { link: Link::Online }).await;
    let notes = bridge.notes(channel.id.clone()).await.unwrap();
    assert!(notes.may_write);
    assert!(
        notes
            .pages
            .iter()
            .any(|p| p.id == page.id && p.title == "Kurallar")
    );
    let read = bridge
        .page_of(channel.id.clone(), page.id.clone())
        .await
        .unwrap();
    assert_eq!(
        (read.title.as_str(), read.text.as_str()),
        ("Kurallar", "Saygılı ol.")
    );

    let notes = bridge
        .add_task(channel.id.clone(), "  Masaları kur ".into())
        .await
        .unwrap();
    let task = notes
        .tasks
        .iter()
        .find(|t| t.title == "Masaları kur")
        .expect("the task is added")
        .clone();
    assert!(!task.done);
    let notes = bridge
        .tick_task(channel.id.clone(), task.clone(), true)
        .await
        .unwrap();
    assert!(notes.tasks.iter().any(|t| t.id == task.id && t.done));

    // The old version: somebody else was faster. Nothing is changed over them.
    let notes = bridge
        .tick_task(channel.id.clone(), task.clone(), false)
        .await
        .unwrap();
    assert!(
        notes.tasks.iter().any(|t| t.id == task.id && t.done),
        "a stale tick changes nothing"
    );
}

/// A phone votes in a channel's poll, sees the count, and takes the vote back where the poll allows it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_votes_in_a_poll() {
    let base = base();
    let owner = person(&base, "polls").await;
    let server = owner
        .api
        .create_server(&owner.token, "Anket")
        .await
        .unwrap();
    let channel = owner
        .api
        .create_channel(&owner.token, &server.id, "oylama")
        .await
        .unwrap();
    let made = owner
        .api
        .poll_create(
            &owner.token,
            &channel.id,
            &bridge_net::NewPoll {
                question: "Ne zaman buluşalım?".into(),
                options: vec!["Cuma".into(), "Cumartesi".into()],
                multi_select: false,
                allow_vote_change: true,
                minutes: 0,
            },
        )
        .await
        .unwrap();

    let keys = Arc::new(Keys::default());
    let (bridge, mut told) = phone(&base, &keys);
    let Entered::In { .. } = bridge
        .sign_in(owner.name.clone(), owner.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    until(&mut told, |c| *c == Changed::Link { link: Link::Online }).await;
    let created = bridge
        .create_poll(
            channel.id.clone(),
            " Which days? ".into(),
            "Monday\n\nTuesday ".into(),
            true,
            false,
            60,
        )
        .await
        .unwrap();
    assert_eq!(created.question, "Which days?");
    assert_eq!(created.choices[1].words, "Tuesday");
    assert!(created.several && !created.changeable && created.closes.is_some());
    let polls = bridge.polls(channel.id.clone()).await.unwrap();
    assert!(polls.iter().any(|p| p.id == created.id));
    let poll = polls
        .iter()
        .find(|p| p.id == made.id)
        .expect("the poll is listed");
    assert!(poll.may_vote && !poll.closed && poll.votes == 0);
    let saturday = poll.choices[1].id.clone();

    let polls = bridge
        .vote(channel.id.clone(), made.id.clone(), saturday.clone())
        .await
        .unwrap();
    let poll = polls.iter().find(|p| p.id == made.id).unwrap();
    let chosen = poll.choices.iter().find(|c| c.id == saturday).unwrap();
    assert!(chosen.mine && chosen.votes == 1, "{poll:?}");
    assert!(poll.may_vote, "the vote can still change");

    let polls = bridge
        .unvote(channel.id.clone(), made.id.clone())
        .await
        .unwrap();
    let poll = polls.iter().find(|p| p.id == made.id).unwrap();
    assert_eq!(poll.votes, 0, "taken back");
    assert!(poll.choices.iter().all(|c| !c.mine));
}

/// A phone reads the inbox: a mention leads to its channel and leaves the inbox once it is read.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_reads_its_inbox() {
    let base = base();
    let owner = person(&base, "inbox").await;
    let other = person(&base, "mentioner").await;
    let server = owner
        .api
        .create_server(&owner.token, "Gelen kutusu")
        .await
        .unwrap();
    let channel = owner
        .api
        .create_channel(&owner.token, &server.id, "genel")
        .await
        .unwrap();
    let code = owner
        .api
        .create_invite(&owner.token, &server.id)
        .await
        .unwrap();
    other.api.use_invite(&other.token, &code).await.unwrap();
    let (writer, _events) = Realtime::connect(&base, &other.token, T).await.unwrap();
    writer.join_channel(&channel.id).await.unwrap();
    writer
        .send_message(
            &server.id,
            &channel.id,
            &format!("<@{}> bakar misin", owner.id),
            None,
            T,
        )
        .await
        .unwrap();

    let keys = Arc::new(Keys::default());
    let (bridge, mut told) = phone(&base, &keys);
    let Entered::In { .. } = bridge
        .sign_in(owner.name.clone(), owner.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    until(&mut told, |c| *c == Changed::Link { link: Link::Online }).await;
    // What is noticed is written after the message is taken.
    let mut inbox = bridge.inbox(InboxFilter::Mentions).await.unwrap();
    for _ in 0..50 {
        if !inbox.rows.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        inbox = bridge.inbox(InboxFilter::Mentions).await.unwrap();
    }
    let mention = inbox
        .rows
        .iter()
        .find(|r| r.kind == "mention")
        .expect("the mention is in the inbox")
        .clone();
    assert!(inbox.mentions >= 1);
    assert_eq!(
        mention.place,
        Some(Place::Channel {
            server_id: server.id.clone(),
            channel_id: channel.id.clone(),
        })
    );
    assert!(mention.words.contains("bakar misin"), "{}", mention.words);
    assert!(
        mention
            .said_in
            .as_deref()
            .is_some_and(|s| s.contains("genel"))
    );

    let after = bridge
        .inbox_read(mention.id.clone(), InboxFilter::Mentions)
        .await
        .unwrap();
    assert!(
        after.rows.iter().all(|r| r.id != mention.id),
        "read, it leaves the inbox"
    );
}

/// A phone gives the server its push token and takes it back, clears the number on the icon, and a tapped notice of a
/// group conversation leads into that group (S1). Tokens the services would never make are not sent at all.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_registers_for_pushed_notices_and_a_tap_leads_to_the_conversation() {
    let base = base();
    let me = person(&base, "push").await;
    let friend = person(&base, "pushfriend").await;
    let keys = Arc::new(Keys::default());
    let (bridge, mut told) = phone(&base, &keys);
    let Entered::In { .. } = bridge
        .sign_in(me.name.clone(), me.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    until(&mut told, |c| *c == Changed::Link { link: Link::Online }).await;

    let token = format!("phone-test-{}", &random_id("t")[2..18]);
    bridge
        .register_push(PushService::Android, token.clone())
        .await
        .expect("the server keeps the token");
    // Once more is the same row, not a second one.
    bridge
        .register_push(PushService::Ios, token.clone())
        .await
        .expect("the same token again");
    assert_eq!(
        bridge
            .register_push(PushService::Android, "two words".into())
            .await,
        Err(Trouble::Unexpected),
        "never sent"
    );
    bridge.clear_badge().await.expect("the number is cleared");
    bridge
        .forget_push(token)
        .await
        .expect("the token is taken back");

    // A group of the friend's with this person in it: the notice of it leads there, with its name above.
    let group = friend
        .api
        .gdm_create(
            &friend.token,
            "Bildirim grubu",
            "",
            std::slice::from_ref(&me.id),
        )
        .await
        .expect("a group");
    let notice: HashMap<String, String> = [("type", "gdm"), ("groupId", group.id.as_str())]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
    let opened = opened_notice(notice).expect("a group's notice leads somewhere");
    let led = bridge
        .place_of_link(opened)
        .await
        .unwrap()
        .expect("into the group");
    assert_eq!(
        led.place,
        Place::Group {
            group_id: group.id.clone()
        }
    );
    // A group this person is not in leads nowhere.
    let elsewhere = opened_notice(
        [("type", "gdm"), ("groupId", "not-a-group-of-mine")]
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .collect(),
    )
    .unwrap();
    assert_eq!(bridge.place_of_link(elsewhere).await.unwrap(), None);
}

/// A phone lists a server's events, answers one, changes the answer and takes it back, as the server keeps it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_answers_an_event() {
    let base = base();
    let owner = person(&base, "events").await;
    let server = owner
        .api
        .create_server(&owner.token, "Etkinlik")
        .await
        .unwrap();
    let in_a_week = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 7 * 86_400;
    let (days, rest) = (in_a_week / 86_400, in_a_week % 86_400);
    // The date of `days` since 1970, in the civil calendar.
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let hour = rest / 3_600;
    let starts = format!("{year:04}-{month:02}-{day:02}T{hour:02}:00:00.000Z");
    let ends = format!("{year:04}-{month:02}-{day:02}T{hour:02}:59:00.000Z");
    owner
        .api
        .event_create(
            &owner.token,
            &server.id,
            None,
            &bridge_net::EventDraft {
                title: "Satranç gecesi".into(),
                description: "Tahtanı getir".into(),
                location: "Kütüphane".into(),
                starts_at: starts.clone(),
                ends_at: Some(ends),
                repeat: None,
            },
        )
        .await
        .unwrap();

    let keys = Arc::new(Keys::default());
    let (bridge, mut told) = phone(&base, &keys);
    let Entered::In { .. } = bridge
        .sign_in(owner.name.clone(), owner.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    until(&mut told, |c| *c == Changed::Link { link: Link::Online }).await;
    let listed = bridge.events(server.id.clone()).await.unwrap();
    let event = listed
        .iter()
        .find(|e| e.title == "Satranç gecesi")
        .expect("the event is listed");
    assert_eq!(event.place.as_deref(), Some("Kütüphane"));
    assert_eq!(event.about.as_deref(), Some("Tahtanı getir"));
    assert_eq!(event.mine, None);
    assert!(event.ends.unwrap() > event.starts);
    let id = event.id.clone();
    let mine = |rows: &[EventRow]| rows.iter().find(|e| e.id == id).map(|e| (e.mine, e.coming));

    let rows = bridge
        .answer_event(server.id.clone(), id.clone(), Some(Answer::Going))
        .await
        .unwrap();
    assert_eq!(mine(&rows), Some((Some(Answer::Going), 1)));
    let rows = bridge
        .answer_event(server.id.clone(), id.clone(), Some(Answer::Interested))
        .await
        .unwrap();
    assert_eq!(mine(&rows).unwrap().0, Some(Answer::Interested));
    let rows = bridge
        .answer_event(server.id.clone(), id.clone(), None)
        .await
        .unwrap();
    assert_eq!(mine(&rows), Some((None, 0)), "the answer is taken back");
}

/// A phone marks the channels where somebody else wrote while it looked elsewhere: live, from the server's watch, and
/// from the server's snapshot on another phone; the channel looked at stays read, and opening one reads it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_marks_the_channels_with_something_not_read() {
    let base = base();
    let owner = person(&base, "unread").await;
    let other = person(&base, "writer").await;
    let server = owner
        .api
        .create_server(&owner.token, "Okunmamis")
        .await
        .unwrap();
    let general = owner
        .api
        .create_channel(&owner.token, &server.id, "genel")
        .await
        .unwrap();
    let side = owner
        .api
        .create_channel(&owner.token, &server.id, "yan")
        .await
        .unwrap();
    let code = owner
        .api
        .create_invite(&owner.token, &server.id)
        .await
        .unwrap();
    other.api.use_invite(&other.token, &code).await.unwrap();
    let (writer, _events) = Realtime::connect(&base, &other.token, T).await.unwrap();

    let keys = Arc::new(Keys::default());
    let (bridge, mut told) = phone(&base, &keys);
    let Entered::In { .. } = bridge
        .sign_in(owner.name.clone(), owner.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    until(&mut told, |c| *c == Changed::Link { link: Link::Online }).await;
    let unread = |bridge: &Bridge, id: &str| {
        bridge
            .channels(server.id.clone())
            .into_iter()
            .flat_map(|s| s.channels)
            .find(|c| c.id == id)
            .is_some_and(|c| c.unread)
    };
    bridge.load_channels(server.id.clone()).await.unwrap();
    let in_general = Place::Channel {
        server_id: server.id.clone(),
        channel_id: general.id.clone(),
    };
    bridge.open(in_general.clone()).await.unwrap();
    assert!(!unread(&bridge, &side.id));

    // Somebody writes in the channel not looked at: it is marked, live.
    writer
        .send_message(&server.id, &side.id, "yandan selam", None, T)
        .await
        .unwrap();
    eventually(&mut told, || unread(&bridge, &side.id)).await;
    let server_marked = |bridge: &Bridge| {
        bridge
            .servers()
            .iter()
            .any(|s| s.id == server.id && s.unread)
    };
    assert!(
        server_marked(&bridge),
        "the server of a marked channel is marked"
    );
    // In the channel looked at, nothing is marked.
    writer
        .send_message(&server.id, &general.id, "buradayim", None, T)
        .await
        .unwrap();
    eventually(&mut told, || {
        bridge
            .talk(in_general.clone())
            .messages
            .iter()
            .any(|m| m.words == "buradayim")
    })
    .await;
    assert!(!unread(&bridge, &general.id));

    // Opened, so read.
    let in_side = Place::Channel {
        server_id: server.id.clone(),
        channel_id: side.id.clone(),
    };
    bridge.open(in_side).await.unwrap();
    assert!(!unread(&bridge, &side.id));
    assert!(!server_marked(&bridge));

    // What comes while the phone is elsewhere is in the server's snapshot, which another phone reads.
    bridge.open(in_general).await.unwrap();
    writer
        .send_message(&server.id, &side.id, "sonra geldi", None, T)
        .await
        .unwrap();
    let other_keys = Arc::new(Keys::default());
    let (second, mut second_told) = phone(&base, &other_keys);
    let Entered::In { .. } = second
        .sign_in(owner.name.clone(), owner.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    until(&mut second_told, |c| {
        *c == Changed::Link { link: Link::Online }
    })
    .await;
    second.load_servers().await.unwrap();
    assert!(server_marked(&second), "known before any channel is listed");
    second.load_channels(server.id.clone()).await.unwrap();
    assert!(unread(&second, &side.id));
}

/// A phone pins a message of a channel and finds it in the pinned list, finds it again by its words in the
/// server, takes the pin away, and saves the message for later.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_pins_and_finds_a_message() {
    let base = base();
    let owner = person(&base, "pinning").await;
    let server = owner
        .api
        .create_server(&owner.token, "Bulma")
        .await
        .unwrap();
    let channel = owner
        .api
        .create_channel(&owner.token, &server.id, "bulunan")
        .await
        .unwrap();
    let keys = Arc::new(Keys::default());
    let (bridge, mut told) = phone(&base, &keys);
    let Entered::In { .. } = bridge
        .sign_in(owner.name.clone(), owner.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    until(&mut told, |c| *c == Changed::Link { link: Link::Online }).await;
    let place = Place::Channel {
        server_id: server.id.clone(),
        channel_id: channel.id.clone(),
    };
    bridge.open(place.clone()).await.unwrap();
    let words = format!("pusula{} yolu", owner.id);
    bridge
        .send(place.clone(), words.clone(), None)
        .await
        .unwrap();
    eventually(&mut told, || {
        bridge
            .talk(place.clone())
            .messages
            .iter()
            .any(|m| m.words == words && m.delivery == Delivery::Sent)
    })
    .await;
    let id = bridge
        .talk(place.clone())
        .messages
        .into_iter()
        .find(|m| m.words == words)
        .unwrap()
        .id;

    assert!(bridge.pinned(channel.id.clone()).await.unwrap().is_empty());
    bridge
        .pin(server.id.clone(), channel.id.clone(), id.clone(), true)
        .await
        .unwrap();
    let pinned = bridge.pinned(channel.id.clone()).await.unwrap();
    assert_eq!(
        pinned.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        [id.as_str()]
    );
    assert!(pinned[0].mine);

    assert!(
        bridge
            .search(server.id.clone(), " p ".into())
            .await
            .unwrap()
            .is_empty(),
        "one letter finds nothing"
    );
    let mut found = vec![];
    for _ in 0..20 {
        found = bridge
            .search(server.id.clone(), format!("pusula{}", owner.id))
            .await
            .unwrap();
        if !found.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let hit = found
        .iter()
        .find(|f| f.row.id == id)
        .expect("the words are found");
    assert_eq!(hit.channel_id, channel.id);

    bridge
        .pin(server.id.clone(), channel.id.clone(), id.clone(), false)
        .await
        .unwrap();
    assert!(bridge.pinned(channel.id.clone()).await.unwrap().is_empty());

    // Saved for later: once, with a few of its words; taken away again, the message stays.
    assert!(bridge.saved().await.unwrap().is_empty());
    assert!(bridge.save(place.clone(), id.clone()).await.unwrap());
    assert!(
        !bridge.save(place.clone(), id.clone()).await.unwrap(),
        "saved already"
    );
    let saved = bridge.saved().await.unwrap();
    assert_eq!(saved.len(), 1);
    assert!(saved[0].preview.contains("pusula"), "{:?}", saved[0]);
    assert_eq!(saved[0].kind, "channel");
    assert!(!saved[0].unavailable);
    assert_eq!(saved[0].remind_at, None);
    // Brought back to mind in an hour, then not at all.
    let asked_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as f64;
    let reminded = bridge
        .remind_saved(saved[0].id.clone(), Some(60))
        .await
        .unwrap();
    let at = reminded[0].remind_at.expect("a reminder is set");
    assert!(
        (at - asked_at - 3_600_000.0).abs() < 60_000.0,
        "an hour from now: {at}"
    );
    assert_eq!(
        bridge
            .remind_saved(saved[0].id.clone(), Some(0))
            .await
            .unwrap_err(),
        Trouble::TooLong
    );
    let cleared = bridge
        .remind_saved(saved[0].id.clone(), None)
        .await
        .unwrap();
    assert_eq!(cleared[0].remind_at, None);
    bridge.unsave(saved[0].id.clone()).await.unwrap();
    assert!(bridge.saved().await.unwrap().is_empty());
    assert!(
        bridge
            .talk(place.clone())
            .messages
            .iter()
            .any(|m| m.id == id)
    );
}

/// A phone changes its own profile and privacy, and the server keeps them: another sign-in reads the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_changes_its_profile_and_privacy() {
    use bridge_mobile::DmFrom;
    let base = base();
    let owner = person(&base, "profile").await;
    let keys = Arc::new(Keys::default());
    let (bridge, _told) = phone(&base, &keys);
    let Entered::In { .. } = bridge
        .sign_in(owner.name.clone(), owner.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    let first = bridge.profile().await.unwrap();
    assert_eq!(first.dm_from, DmFrom::Everyone);
    assert!(!first.hidden);
    assert_eq!(
        bridge
            .save_profile("Yeni Ad".into(), "x".repeat(181), String::new())
            .await,
        Err(Trouble::TooLong),
        "refused here rather than cut by the server"
    );
    let saved = bridge
        .save_profile(
            " Yeni Ad ".into(),
            "Köprüden selam".into(),
            "o/onlar".into(),
        )
        .await
        .unwrap();
    assert_eq!(
        (
            saved.name.as_str(),
            saved.bio.as_str(),
            saved.pronouns.as_str()
        ),
        ("Yeni Ad", "Köprüden selam", "o/onlar")
    );
    assert_eq!(
        bridge.set_dm_from(DmFrom::Friends).await.unwrap().dm_from,
        DmFrom::Friends
    );
    assert!(bridge.set_hidden(true).await.unwrap().hidden);
    let again = bridge.profile().await.unwrap();
    assert_eq!(again.name, "Yeni Ad");
    assert_eq!(again.bio, "Köprüden selam");
    assert_eq!(again.dm_from, DmFrom::Friends);
    assert!(again.hidden);
    assert_eq!(bridge.me().map(|me| me.name), Some("Yeni Ad".into()));
    assert_eq!(
        bridge.set_dm_from(DmFrom::Nobody).await.unwrap().dm_from,
        DmFrom::Nobody
    );
    assert!(!bridge.set_hidden(false).await.unwrap().hidden);

    // The profile's picture: given from the phone's photos, shown at the server's place, and taken away.
    assert_eq!(bridge.profile().await.unwrap().picture, None);
    let refused = bridge
        .set_profile_picture(Some(Picture {
            name: "not.txt".into(),
            kind: "text/plain".into(),
            bytes: b"hello".to_vec(),
        }))
        .await;
    assert!(refused.is_err(), "only a picture");
    let given = bridge
        .set_profile_picture(Some(Picture {
            name: "IMG_0001.PNG".into(),
            kind: "image/png".into(),
            bytes: one_point_png(),
        }))
        .await
        .unwrap();
    let at = given.picture.expect("the server keeps it");
    assert!(at.starts_with("/uploads/avatars/"), "{at}");
    assert_eq!(
        bridge.profile().await.unwrap().picture.as_deref(),
        Some(at.as_str())
    );
    let gone = bridge.set_profile_picture(None).await.unwrap();
    assert_eq!(gone.picture, None);
}

/// A phone makes an invite that another phone joins by; the owner renames the server, the other leaves it, and the
/// owner cannot leave.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_invites_renames_and_leaves() {
    let base = base();
    let host = person(&base, "host").await;
    let guest = person(&base, "guest").await;
    let server = host
        .api
        .create_server(&host.token, "Eski Ad")
        .await
        .unwrap();
    let keys_a = Arc::new(Keys::default());
    let (phone_a, _a) = phone(&base, &keys_a);
    let keys_b = Arc::new(Keys::default());
    let (phone_b, _b) = phone(&base, &keys_b);
    for (bridge, who) in [(&phone_a, &host), (&phone_b, &guest)] {
        let Entered::In { .. } = bridge
            .sign_in(who.name.clone(), who.password.clone())
            .await
            .unwrap()
        else {
            panic!("no second step on this account")
        };
    }
    let link = phone_a.make_invite(server.id.clone()).await.unwrap();
    assert!(link.starts_with(&format!("{base}/invite/")), "{link}");
    assert_eq!(phone_b.join_by_invite(link).await.unwrap(), server.id);

    assert_eq!(
        phone_b
            .rename_server(server.id.clone(), "Başkası".into())
            .await
            .map_err(|_| ()),
        Err(()),
        "only its owner may"
    );
    assert_eq!(
        phone_a
            .rename_server(server.id.clone(), "x".repeat(51))
            .await,
        Err(Trouble::TooLong)
    );
    phone_a
        .rename_server(server.id.clone(), " Yeni Ad ".into())
        .await
        .unwrap();
    assert!(
        phone_a
            .servers()
            .iter()
            .any(|s| s.id == server.id && s.name == "Yeni Ad")
    );
    phone_b.load_servers().await.unwrap();
    assert!(
        phone_b
            .servers()
            .iter()
            .any(|s| s.id == server.id && s.name == "Yeni Ad")
    );

    phone_b.leave_server(server.id.clone()).await.unwrap();
    assert!(!phone_b.servers().iter().any(|s| s.id == server.id));
    assert!(
        phone_a.leave_server(server.id.clone()).await.is_err(),
        "the owner cannot leave"
    );
    assert!(phone_a.servers().iter().any(|s| s.id == server.id));
}

/// A phone reads the results of the games and joins and leaves a tournament someone who manages them made.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_reads_results_and_joins_a_tournament() {
    use bridge_mobile::Round;
    let base = base();
    let host = person(&base, "cup_host").await;
    let guest = person(&base, "cup_guest").await;
    let server = host.api.create_server(&host.token, "Kupa").await.unwrap();
    let code = host
        .api
        .create_invite(&host.token, &server.id)
        .await
        .unwrap();
    guest.api.use_invite(&guest.token, &code).await.unwrap();
    let cup = host
        .api
        .tournament_create(&host.token, &server.id, "Kış Kupası", "tower-chaos", 4)
        .await
        .expect("a tournament");
    let keys = Arc::new(Keys::default());
    let (bridge, _told) = phone(&base, &keys);
    let Entered::In { .. } = bridge
        .sign_in(guest.name.clone(), guest.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    let results = bridge.game_results(server.id.clone()).await.unwrap();
    assert!(results.mine.iter().all(|g| g.won <= g.played));
    let listed = bridge.tournaments(server.id.clone()).await.unwrap();
    let row = listed
        .iter()
        .find(|t| t.id == cup.id)
        .expect("the tournament is listed");
    assert_eq!(
        (row.name.as_str(), row.places, row.round),
        ("Kış Kupası", 4, Round::Open)
    );
    assert_eq!(
        row.game, "Tower Chaos 3D",
        "named as in the shared catalogue"
    );
    assert!(!row.you_in_it);
    let joined = bridge
        .join_tournament(server.id.clone(), cup.id.clone())
        .await
        .unwrap();
    let row = joined.iter().find(|t| t.id == cup.id).unwrap();
    assert!(row.you_in_it);
    assert_eq!(row.taken, 1);
    let left = bridge
        .leave_tournament(server.id.clone(), cup.id.clone())
        .await
        .unwrap();
    assert!(!left.iter().find(|t| t.id == cup.id).unwrap().you_in_it);
}

/// A phone joins a server by the link of an invite that someone else made, and finds it among its servers;
/// a code nobody made is no invite.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_joins_a_server_by_an_invite() {
    let base = base();
    let host = person(&base, "inviting").await;
    let guest = person(&base, "invited").await;
    let server = host
        .api
        .create_server(&host.token, "Davetli")
        .await
        .expect("a server");
    let code = host
        .api
        .create_invite(&host.token, &server.id)
        .await
        .expect("an invite");
    let keys = Arc::new(Keys::default());
    let (phone_b, _told) = phone(&base, &keys);
    let Entered::In { .. } = phone_b
        .sign_in(guest.name.clone(), guest.password.clone())
        .await
        .unwrap()
    else {
        panic!("no second step on this account")
    };
    assert_eq!(
        phone_b.join_by_invite("no such code!".into()).await,
        Err(Trouble::Gone)
    );
    assert!(
        phone_b
            .join_by_invite("zz00nobodymadethis".into())
            .await
            .is_err()
    );
    let joined = phone_b
        .join_by_invite(format!(" {base}/invite/{code}?from=chat "))
        .await
        .expect("the invite is used");
    assert_eq!(joined, server.id);
    assert!(phone_b.servers().iter().any(|row| row.id == server.id));

    // A link that names only a channel leads to it among this person's servers; one of a stranger's server leads
    // nowhere, and a link to a person with no conversation yet starts none.
    let channel = host
        .api
        .create_channel(&host.token, &server.id, "baglanti")
        .await
        .unwrap();
    let link =
        bridge_mobile::opened_link(&format!("com.bridge.app://channel/{}", channel.id)).unwrap();
    let led = phone_b
        .place_of_link(link)
        .await
        .unwrap()
        .expect("the channel is found");
    assert_eq!(
        led.place,
        Place::Channel {
            server_id: server.id.clone(),
            channel_id: channel.id.clone()
        }
    );
    assert_eq!(led.title, "# baglanti");
    let elsewhere = host
        .api
        .create_server(&host.token, "Yabancı")
        .await
        .unwrap();
    let theirs = host
        .api
        .create_channel(&host.token, &elsewhere.id, "kapali")
        .await
        .unwrap();
    let link = bridge_mobile::opened_link(&format!(
        "bridge://server/{}/channel/{}",
        elsewhere.id, theirs.id
    ))
    .unwrap();
    assert_eq!(phone_b.place_of_link(link).await, Ok(None));
    let link = bridge_mobile::opened_link(&format!("bridge://dm/{}", host.id)).unwrap();
    assert_eq!(phone_b.place_of_link(link).await, Ok(None));
    // How much the server tells: every message until chosen otherwise, kept by the server for every device.
    use bridge_mobile::Notices;
    assert_eq!(
        phone_b.server_notices(server.id.clone()).await,
        Ok(Notices::Every)
    );
    for chosen in [Notices::OnlyMentions, Notices::Silent, Notices::Every] {
        phone_b
            .set_server_notices(server.id.clone(), chosen)
            .await
            .unwrap();
        assert_eq!(phone_b.server_notices(server.id.clone()).await, Ok(chosen));
    }
    assert!(
        phone_b.server_notices(elsewhere.id.clone()).await.is_err(),
        "not a member there"
    );

    // One channel's own rule, and back to its server's.
    let rule = |phone: Arc<Bridge>| {
        let (server, channel) = (server.id.clone(), channel.id.clone());
        async move { phone.channel_notices(server, channel).await }
    };
    assert_eq!(
        rule(phone_b.clone()).await,
        Ok(None),
        "as the server says, at first"
    );
    for chosen in [Notices::Silent, Notices::OnlyMentions, Notices::Every] {
        phone_b
            .set_channel_notices(channel.id.clone(), Some(chosen))
            .await
            .unwrap();
        assert_eq!(rule(phone_b.clone()).await, Ok(Some(chosen)));
    }
    phone_b
        .set_channel_notices(channel.id.clone(), None)
        .await
        .unwrap();
    assert_eq!(
        rule(phone_b.clone()).await,
        Ok(None),
        "back to the server's"
    );
}

/// End-to-end encrypted direct messages between two phones (ADR-0016): one begins encryption, the other is let in,
/// both write and read, the safety codes are the same on both sides, and a phone that starts again reads what it had.
/// The server keeps none of the words.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_phones_write_end_to_end_encrypted() {
    let base = base();
    let ada = person(&base, "seal_a").await;
    let bora = person(&base, "seal_b").await;
    ada.api
        .friend_request(&ada.token, &bora.name)
        .await
        .unwrap();
    let asked = bora.api.friend_requests(&bora.token).await.unwrap();
    let request = asked
        .iter()
        .find(|r| r.user_id == ada.id)
        .expect("the request");
    bora.api
        .friend_answer(&bora.token, &request.id, true)
        .await
        .unwrap();
    let dm = ada.api.dm_open(&ada.token, &bora.id).await.unwrap();

    let home = |who: &str| {
        let dir =
            std::env::temp_dir().join(format!("bridge-sealed-{who}-{}", &random_id("d")[2..14]));
        dir.to_string_lossy().to_string()
    };
    let (dir_a, dir_b) = (home("a"), home("b"));
    let keys_a = Arc::new(Keys::default());
    let (phone_a, mut told_a) = phone(&base, &keys_a);
    phone_a.keep_sealed_in(dir_a.clone());
    phone_a
        .sign_in(ada.name.clone(), ada.password.clone())
        .await
        .unwrap();
    let keys_b = Arc::new(Keys::default());
    let (phone_b, mut told_b) = phone(&base, &keys_b);
    phone_b.keep_sealed_in(dir_b.clone());
    phone_b
        .sign_in(bora.name.clone(), bora.password.clone())
        .await
        .unwrap();
    // Each phone is registered once its courier is free: its code is there then.
    assert!(phone_a.sealed_code().await.is_some());
    assert!(phone_b.sealed_code().await.is_some());

    phone_a.load_directs().await.unwrap();
    let place_a = phone_a
        .directs()
        .into_iter()
        .find(|d| {
            d.place
                == Place::Direct {
                    dm_id: dm.id.clone(),
                    user_id: bora.id.clone(),
                }
        })
        .unwrap()
        .place;
    phone_a.open(place_a.clone()).await.unwrap();
    assert!(!phone_a.talk(place_a.clone()).sealed);
    assert_eq!(phone_a.sealed_begin(place_a.clone()).await, None);
    // The phone that began it shows the conversation as encrypted at once.
    let begun = phone_a.talk(place_a.clone());
    assert!(begun.sealed && begun.standing == Some(SealedStanding::Active));

    phone_b.load_directs().await.unwrap();
    let place_b = Place::Direct {
        dm_id: dm.id.clone(),
        user_id: ada.id.clone(),
    };
    phone_b.open(place_b.clone()).await.unwrap();
    eventually(&mut told_b, || {
        phone_b.talk(place_b.clone()).standing == Some(SealedStanding::Active)
    })
    .await;
    assert!(phone_b.talk(place_b.clone()).sealed);

    let words = format!("gizli merhaba {}", &random_id("w")[2..10]);
    phone_a.open(place_a.clone()).await.unwrap();
    eventually(&mut told_a, || {
        phone_a.talk(place_a.clone()).standing == Some(SealedStanding::Active)
    })
    .await;
    phone_a
        .send(place_a.clone(), words.clone(), None)
        .await
        .unwrap();
    eventually(&mut told_b, || {
        phone_b
            .talk(place_b.clone())
            .messages
            .iter()
            .any(|m| m.words == words && !m.mine)
    })
    .await;
    phone_b
        .send(place_b.clone(), "and back".into(), None)
        .await
        .unwrap();
    eventually(&mut told_a, || {
        phone_a
            .talk(place_a.clone())
            .messages
            .iter()
            .any(|m| m.words == "and back")
    })
    .await;
    let mine = phone_a
        .talk(place_a.clone())
        .messages
        .into_iter()
        .find(|m| m.words == words)
        .unwrap();
    assert!(mine.mine && mine.delivery == Delivery::Sent);
    // A reply to a quote is not carried in an encrypted conversation yet: nothing goes the plain way instead.
    assert_eq!(
        phone_a
            .send(place_a.clone(), "quoted".into(), Some(mine.id.clone()))
            .await,
        Err(Trouble::Sealed)
    );

    // An edit and a deletion reach the other phone encrypted too; the deleted line stays, said as deleted.
    phone_a
        .edit(place_a.clone(), mine.id.clone(), format!("{words} (fixed)"))
        .await
        .unwrap();
    eventually(&mut told_b, || {
        phone_b
            .talk(place_b.clone())
            .messages
            .iter()
            .any(|m| m.words == format!("{words} (fixed)") && m.edited)
    })
    .await;
    let back = phone_b
        .talk(place_b.clone())
        .messages
        .into_iter()
        .find(|m| m.words == "and back")
        .unwrap();
    phone_b
        .delete(place_b.clone(), back.id.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || {
        phone_a
            .talk(place_a.clone())
            .messages
            .iter()
            .any(|m| m.id == back.id && m.line == Line::Deleted && m.words.is_empty())
    })
    .await;

    // The server keeps no word of it.
    let kept = ada
        .api
        .dm_messages(&ada.token, &dm.id, 50, None)
        .await
        .unwrap();
    assert!(
        kept.iter()
            .all(|m| !m.content.contains("gizli") && !m.content.contains("and back"))
    );

    // The same safety code on both sides; compared, it is marked so.
    let code = phone_a.safety_code(place_a.clone()).await.unwrap();
    assert_eq!(phone_b.safety_code(place_b.clone()).await.unwrap(), code);
    assert_eq!(
        phone_a.sealed_trust(place_a.clone()).await,
        Some(SealedTrust::Unverified)
    );
    assert_eq!(
        phone_a.sealed_decide(place_a.clone(), code, true).await,
        None
    );
    assert_eq!(
        phone_a.sealed_trust(place_a.clone()).await,
        Some(SealedTrust::Verified)
    );

    // The phone starts again: the same device, from its file and the key in the vault, reads what it had.
    drop(phone_a);
    let (again, _told) = phone(&base, &keys_a);
    again.keep_sealed_in(dir_a.clone());
    assert!(again.resume().await.unwrap().is_some());
    again.load_directs().await.unwrap();
    again.open(place_a.clone()).await.unwrap();
    assert!(
        again
            .talk(place_a.clone())
            .messages
            .iter()
            .any(|m| m.words == format!("{words} (fixed)"))
    );
    assert_eq!(
        again.sealed_trust(place_a.clone()).await,
        Some(SealedTrust::Verified)
    );

    again.sign_out().await.unwrap();
    phone_b.sign_out().await.unwrap();
    let _ = std::fs::remove_dir_all(&dir_a);
    let _ = std::fs::remove_dir_all(&dir_b);
}

/// Waits longer than [`eventually`]: walking to a portal takes some seconds.
async fn after_walking(rx: &mut mpsc::UnboundedReceiver<Changed>, check: impl Fn() -> bool) {
    tokio::time::timeout(Duration::from_secs(90), async {
        while !check() {
            let _ = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await;
        }
    })
    .await
    .expect("there within the time");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_phones_walk_into_the_world_and_play_a_round_of_tower_chaos() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;
    let server = ada
        .api
        .create_server(&ada.token, "Oyun gecesi")
        .await
        .unwrap();
    let voice = ada
        .api
        .create_channel_of_kind(&ada.token, &server.id, "Dünya", "voice")
        .await
        .unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();

    let (phone_a, mut told_a) = phone(&base, &Arc::new(Keys::default()));
    let (phone_b, mut told_b) = phone(&base, &Arc::new(Keys::default()));
    phone_a
        .sign_in(ada.name.clone(), ada.password.clone())
        .await
        .unwrap();
    phone_b
        .sign_in(ben.name.clone(), ben.password.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.link() == Link::Online).await;
    eventually(&mut told_b, || phone_b.link() == Link::Online).await;
    phone_a.set_play_language("tr-TR".into());

    assert_eq!(phone_a.game_catalog().len(), 10);
    assert_eq!(phone_a.play().stage, Stage::Out);
    assert!(
        phone_a.picture(320, 180, false).is_none(),
        "nothing to draw outside the world"
    );

    // The world of a community this person is not in stays closed.
    let other = ben.api.create_server(&ben.token, "Başka").await.unwrap();
    let closed = ben
        .api
        .create_channel_of_kind(&ben.token, &other.id, "Ses", "voice")
        .await
        .unwrap();
    phone_a
        .enter_world(other.id.clone(), closed.id.clone())
        .await
        .unwrap();
    assert_eq!(phone_a.play().notice, Some(PlayNotice::Forbidden));
    assert_eq!(phone_a.play().stage, Stage::Out);

    phone_a
        .enter_world(server.id.clone(), voice.id.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.play().stage == Stage::World).await;
    phone_b
        .enter_world(server.id.clone(), voice.id.clone())
        .await
        .unwrap();
    eventually(&mut told_b, || phone_b.play().stage == Stage::World).await;
    eventually(&mut told_a, || phone_a.play().people == 2).await;
    let frame = phone_a.picture(640, 360, true).unwrap();
    assert_eq!((frame.width, frame.height), (640, 360));
    assert_eq!(frame.rgba.len(), 640 * 360 * 4);
    assert!(frame.lines.is_empty(), "the world has no game lines");

    // Each sees the other by name; a gesture is seen as made, and a report reaches the moderators.
    use bridge_mobile::{Gesture, ReportWhy};
    assert_eq!(
        phone_a
            .play()
            .others
            .iter()
            .map(|p| p.user_id.as_str())
            .collect::<Vec<_>>(),
        [ben.id.as_str()]
    );
    assert!(phone_a.play().can_remove, "the owner may take somebody out");
    assert!(!phone_b.play().can_remove);
    phone_b.gesture(Gesture::Wave);
    eventually(&mut told_b, || phone_b.play().gesture == Gesture::Wave).await;
    phone_b.gesture(Gesture::None);
    eventually(&mut told_b, || phone_b.play().gesture == Gesture::None).await;
    phone_b.report_in_world(ada.id.clone(), ReportWhy::Other);
    eventually(&mut told_b, || {
        phone_b.play().notice == Some(PlayNotice::Reported)
    })
    .await;
    // A part of the look goes to its next choice, and the account keeps it.
    use bridge_mobile::LookPart;
    let hat =
        |p: &bridge_mobile::PlayView| p.look.iter().find(|c| c.part == LookPart::Hat).copied();
    let before = hat(&phone_b.play()).expect("the look is shown in the world");
    assert!((1..=before.of).contains(&before.chosen));
    phone_b.change_look(LookPart::Hat);
    let next = before.chosen % before.of + 1;
    eventually(&mut told_b, || {
        hat(&phone_b.play()).is_some_and(|c| c.chosen == next)
    })
    .await;
    phone_b.remove_from_world(ada.id.clone());
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        phone_a.play().stage,
        Stage::World,
        "only who may, takes somebody out"
    );

    // Both walk to the tower's portal; the first one there opens the match and is its host.
    phone_a.go_to_game("tower-chaos".into(), false);
    assert_eq!(
        phone_a.play().heading.map(|g| g.id),
        Some("tower-chaos".to_owned())
    );
    after_walking(&mut told_a, || phone_a.play().stage == Stage::Game).await;
    phone_b.go_to_game("tower-chaos".into(), false);
    after_walking(&mut told_b, || phone_b.play().stage == Stage::Game).await;
    eventually(&mut told_a, || {
        phone_a
            .play()
            .playing
            .is_some_and(|m| m.players.len() == 2 && m.can_start)
    })
    .await;
    let lobby = phone_a.play().playing.unwrap();
    assert_eq!(lobby.phase, RoundPhase::Lobby);
    assert!(lobby.players.iter().any(|p| p.you && p.host));
    assert!(
        !phone_b.play().playing.unwrap().can_start,
        "only the host starts"
    );

    phone_a.start_round();
    eventually(&mut told_a, || {
        phone_a
            .play()
            .playing
            .is_some_and(|m| m.phase == RoundPhase::Playing)
    })
    .await;
    let frame = phone_a.picture(480, 270, false).unwrap();
    assert!(!frame.lines.is_empty(), "the tower's own lines");
    assert!(
        frame.lines.iter().any(|l| l.contains("(sen)")),
        "in Turkish: {:?}",
        frame.lines
    );

    // Whoever's turn it is drops; the turn then moves on.
    let dropper = if phone_a.play().playing.unwrap().can_drop {
        &phone_a
    } else {
        &phone_b
    };
    let rx = if std::ptr::eq(dropper, &phone_a) {
        &mut told_a
    } else {
        &mut told_b
    };
    eventually(rx, || dropper.play().playing.is_some_and(|m| m.can_drop)).await;
    dropper.press(GamePress::Main);
    eventually(rx, || dropper.play().playing.is_some_and(|m| !m.can_drop)).await;

    phone_b.leave_game();
    eventually(&mut told_b, || phone_b.play().stage == Stage::World).await;
    // From a thread of the app's own, as the apps call it: no runtime is there.
    let leaving = phone_b.clone();
    std::thread::spawn(move || leaving.leave_world())
        .join()
        .expect("the world is left from the app's own thread");
    assert_eq!(phone_b.play().stage, Stage::Out);
    assert_eq!(phone_b.play().notice, None, "leaving is no trouble");
    eventually(&mut told_a, || {
        phone_a
            .play()
            .playing
            .is_some_and(|m| m.players.iter().filter(|p| p.connected).count() == 1)
    })
    .await;
    phone_a.leave_world();
    phone_a.sign_out().await.unwrap();
    phone_b.sign_out().await.unwrap();
}

fn samples(pcm: &[u8]) -> Vec<i16> {
    let (pairs, _) = pcm.as_chunks::<2>();
    pairs.iter().map(|b| i16::from_le_bytes(*b)).collect()
}

/// Lets what is still on its way of the others' voices play out: until the speaker has been silent for 300 ms.
async fn until_silent(phone: &Bridge) {
    tokio::time::timeout(T, async {
        let mut quiet = 0;
        while quiet < 15 {
            let pcm = samples(&phone.speaker(960));
            quiet = if pcm.iter().all(|&s| s.unsigned_abs() < 200) {
                quiet + 1
            } else {
                0
            };
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the speaker falls silent");
}

/// How high a tone is, from how often it crosses zero.
fn pitch(pcm: &[i16]) -> f64 {
    let crossings = pcm.windows(2).filter(|w| (w[0] < 0) != (w[1] < 0)).count();
    crossings as f64 / 2.0 / (pcm.len() as f64 / 48_000.0)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_phones_talk_in_the_call_of_a_voice_channel() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;
    let server = ada.api.create_server(&ada.token, "Sohbet").await.unwrap();
    let voice = ada
        .api
        .create_channel_of_kind(&ada.token, &server.id, "Ses", "voice")
        .await
        .unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();
    let (phone_a, mut told_a) = phone(&base, &Arc::new(Keys::default()));
    let (phone_b, mut told_b) = phone(&base, &Arc::new(Keys::default()));
    phone_a
        .sign_in(ada.name.clone(), ada.password.clone())
        .await
        .unwrap();
    phone_b
        .sign_in(ben.name.clone(), ben.password.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.link() == Link::Online).await;
    eventually(&mut told_b, || phone_b.link() == Link::Online).await;
    assert!(phone_a.call().is_none());
    assert_eq!(
        phone_a.speaker(960),
        vec![0; 1_920],
        "out of a call the speaker is silent"
    );

    // A channel of a community this person is not in stays closed.
    let other = ben.api.create_server(&ben.token, "Başka").await.unwrap();
    let closed = ben
        .api
        .create_channel_of_kind(&ben.token, &other.id, "Ses", "voice")
        .await
        .unwrap();
    phone_a
        .join_call(other.id.clone(), closed.id.clone())
        .await
        .unwrap();
    assert!(phone_a.call().is_none());
    assert_eq!(phone_a.call_ended(), Some(CallEnd::Forbidden));
    assert_eq!(phone_a.call_ended(), None, "read once");

    phone_a
        .join_call(server.id.clone(), voice.id.clone())
        .await
        .unwrap();
    phone_b
        .join_call(server.id.clone(), voice.id.clone())
        .await
        .unwrap();
    let joined = |phone: &Bridge, other: &str| {
        phone
            .call()
            .is_some_and(|call| !call.joining && call.people.iter().any(|p| p.user_id == other))
    };
    eventually(&mut told_a, || joined(&phone_a, &ben.id)).await;
    eventually(&mut told_b, || joined(&phone_b, &ada.id)).await;

    // The app's microphone thread hands over 20 ms at a time; the speaker's asks for 20 ms at a time.
    let speaking = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let mouth = {
        let (phone, speaking) = (phone_a.clone(), speaking.clone());
        std::thread::spawn(move || {
            let mut at = 0u64;
            while speaking.load(std::sync::atomic::Ordering::Relaxed) {
                let frame: Vec<i16> = (0..960)
                    .map(|i| {
                        let t = (at + i) as f64 / 48_000.0;
                        (8_000.0 * (2.0 * std::f64::consts::PI * 440.0 * t).sin()) as i16
                    })
                    .collect();
                at += 960;
                phone.microphone(frame.iter().flat_map(|s| s.to_le_bytes()).collect());
                std::thread::sleep(Duration::from_millis(20));
            }
        })
    };
    let ear = {
        let phone = phone_b.clone();
        std::thread::spawn(move || {
            let mut heard = Vec::new();
            let until = std::time::Instant::now() + Duration::from_secs(20);
            while std::time::Instant::now() < until {
                let pcm = samples(&phone.speaker(960));
                if pcm.iter().any(|&s| s.unsigned_abs() > 1_000) {
                    heard.extend(pcm);
                    if heard.len() >= 48_000 {
                        break;
                    }
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            heard
        })
    };
    let heard = tokio::task::spawn_blocking(move || ear.join().unwrap())
        .await
        .unwrap();
    assert!(
        heard.len() >= 48_000,
        "a second of the other's voice came: {} samples",
        heard.len()
    );
    let hz = pitch(&heard);
    assert!(
        (400.0..480.0).contains(&hz),
        "what came is the 440 Hz said: {hz:.0} Hz"
    );
    eventually(&mut told_b, || {
        phone_b
            .call()
            .is_some_and(|call| call.people.iter().any(|p| p.user_id == ada.id && p.talking))
    })
    .await;

    // Behind other apps the connection stays for the call (and only for it).
    phone_b.awake(false);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(
        phone_b.link(),
        Link::Online,
        "a call keeps the connection behind other apps"
    );
    // A direct message that comes meanwhile is shown as the system's own notice, and a tap on it leads to who
    // wrote, as a pushed one's does.
    let (rt, _events) = Realtime::connect(&base, &ada.token, T).await.unwrap();
    rt.dm_send(&ben.id, "Kapıdayım", &random_id("n"), T)
        .await
        .unwrap();
    let mut notice = None;
    tokio::time::timeout(T, async {
        while notice.is_none() {
            if let Some(Changed::Notice { from, words, data }) = told_b.recv().await {
                notice = Some((from, words, data));
            }
        }
    })
    .await
    .expect("a notice within the time");
    let (from, words, data) = notice.unwrap();
    assert_eq!(words, "Kapıdayım");
    assert!(!from.is_empty());
    assert_eq!(
        opened_notice(data),
        Some(Opened::Direct {
            user_id: ada.id.clone()
        })
    );

    // Muted, nothing more of the voice comes, and the other sees the microphone off.
    phone_a.set_call_quiet(true, false).await.unwrap();
    assert!(phone_a.call().is_some_and(|c| c.muted && !c.deafened));
    eventually(&mut told_b, || {
        phone_b
            .call()
            .is_some_and(|call| call.people.iter().any(|p| p.user_id == ada.id && p.muted))
    })
    .await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    let _ = phone_b.speaker(4_800);
    let mut later = Vec::new();
    for _ in 0..25 {
        later.extend(samples(&phone_b.speaker(960)));
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        later.iter().all(|&s| s.unsigned_abs() < 1_000),
        "a muted microphone sends silence"
    );
    speaking.store(false, std::sync::atomic::Ordering::Relaxed);
    mouth.join().unwrap();

    phone_b.leave_call().await;
    assert!(phone_b.call().is_none());
    assert_eq!(phone_b.call_ended(), None, "leaving is no trouble");
    eventually(&mut told_b, || phone_b.link() == Link::Resting).await;
    phone_b.awake(true);
    eventually(&mut told_b, || phone_b.link() == Link::Online).await;
    eventually(&mut told_a, || {
        phone_a.call().is_some_and(|call| call.people.is_empty())
    })
    .await;
    phone_a.sign_out().await.unwrap();
    assert!(phone_a.call().is_none(), "signing out ends the call");
    phone_b.sign_out().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_phone_calls_another_and_they_talk_until_one_hangs_up() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;
    // A community in common: whoever is in one may call the others.
    let server = ada
        .api
        .create_server(&ada.token, "Arkadaşlar")
        .await
        .unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();
    let (phone_a, mut told_a) = phone(&base, &Arc::new(Keys::default()));
    let (phone_b, mut told_b) = phone(&base, &Arc::new(Keys::default()));
    phone_a
        .sign_in(ada.name.clone(), ada.password.clone())
        .await
        .unwrap();
    phone_b
        .sign_in(ben.name.clone(), ben.password.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.link() == Link::Online).await;
    eventually(&mut told_b, || phone_b.link() == Link::Online).await;

    // Declined: the caller is told.
    phone_a
        .ring_person(ben.id.clone(), ben.name.clone(), false)
        .await
        .unwrap();
    assert_eq!(phone_a.ring().map(|r| r.phase), Some(RingPhase::Calling));
    eventually(&mut told_b, || {
        phone_b
            .ring()
            .is_some_and(|r| r.phase == RingPhase::Ringing)
    })
    .await;
    let rang = phone_b.ring().unwrap();
    assert!(rang.incoming);
    assert_eq!(rang.user_id, ada.id);
    phone_b.hang_up().await;
    assert!(phone_b.ring().is_none());
    assert_eq!(
        phone_b.ring_ended(),
        None,
        "declining here is no trouble here"
    );
    eventually(&mut told_a, || phone_a.ring().is_none()).await;
    assert_eq!(phone_a.ring_ended(), Some(RingEnd::Declined));

    // Answered: the two find each other and hear each other.
    phone_a
        .ring_person(ben.id.clone(), ben.name.clone(), false)
        .await
        .unwrap();
    eventually(&mut told_b, || {
        phone_b
            .ring()
            .is_some_and(|r| r.phase == RingPhase::Ringing)
    })
    .await;
    phone_b.answer_ring().await;
    let talking = |phone: &Bridge| phone.ring().is_some_and(|r| r.phase == RingPhase::Talking);
    eventually(&mut told_a, || talking(&phone_a)).await;
    eventually(&mut told_b, || talking(&phone_b)).await;
    // Behind other apps the call keeps the connection.
    phone_b.awake(false);
    let speaking = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let mouth = {
        let (phone, speaking) = (phone_a.clone(), speaking.clone());
        std::thread::spawn(move || {
            let mut at = 0u64;
            while speaking.load(std::sync::atomic::Ordering::Relaxed) {
                let frame: Vec<i16> = (0..960)
                    .map(|i| {
                        let t = (at + i) as f64 / 48_000.0;
                        (8_000.0 * (2.0 * std::f64::consts::PI * 330.0 * t).sin()) as i16
                    })
                    .collect();
                at += 960;
                phone.microphone(frame.iter().flat_map(|s| s.to_le_bytes()).collect());
                std::thread::sleep(Duration::from_millis(20));
            }
        })
    };
    let ear = {
        let phone = phone_b.clone();
        std::thread::spawn(move || {
            let mut heard = Vec::new();
            let until = std::time::Instant::now() + Duration::from_secs(20);
            while std::time::Instant::now() < until && heard.len() < 48_000 {
                let pcm = samples(&phone.speaker(960));
                if pcm.iter().any(|&s| s.unsigned_abs() > 1_000) {
                    heard.extend(pcm);
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            heard
        })
    };
    let heard = tokio::task::spawn_blocking(move || ear.join().unwrap())
        .await
        .unwrap();
    speaking.store(false, std::sync::atomic::Ordering::Relaxed);
    mouth.join().unwrap();
    assert!(
        heard.len() >= 48_000,
        "a second of the caller came: {} samples",
        heard.len()
    );
    let hz = pitch(&heard);
    assert!(
        (300.0..360.0).contains(&hz),
        "what came is the 330 Hz said: {hz:.0} Hz"
    );
    assert_eq!(
        phone_b.link(),
        Link::Online,
        "a call keeps the connection behind other apps"
    );

    phone_a.hang_up().await;
    assert!(phone_a.ring().is_none());
    eventually(&mut told_b, || phone_b.ring().is_none()).await;
    assert_eq!(phone_b.ring_ended(), Some(RingEnd::Ended));
    eventually(&mut told_b, || phone_b.link() == Link::Resting).await;
    phone_a.sign_out().await.unwrap();
    phone_b.awake(true);
    phone_b.sign_out().await.unwrap();
}

/// A relay in front of the server, which can be cut as a lost network is: the phone's connections end and no new one
/// gets through, until it is mended.
struct Relay {
    at: String,
    cut: Arc<std::sync::atomic::AtomicBool>,
    open: Arc<std::sync::Mutex<Vec<std::net::TcpStream>>>,
}

impl Relay {
    fn start(to: &str) -> Relay {
        let target = to
            .trim_start_matches("http://")
            .trim_end_matches('/')
            .to_string();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let at = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let cut = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let open = Arc::new(std::sync::Mutex::new(Vec::new()));
        let (gone, kept) = (cut.clone(), open.clone());
        std::thread::spawn(move || {
            loop {
                let Ok((client, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(10));
                    continue;
                };
                if gone.load(std::sync::atomic::Ordering::Relaxed) {
                    // No network: the connection ends at once.
                    let _ = client.shutdown(std::net::Shutdown::Both);
                    continue;
                }
                client.set_nonblocking(false).unwrap();
                let Ok(server) = std::net::TcpStream::connect(&target) else {
                    continue;
                };
                let pairs = [
                    (client.try_clone().unwrap(), server.try_clone().unwrap()),
                    (server.try_clone().unwrap(), client.try_clone().unwrap()),
                ];
                kept.lock().unwrap().extend([client, server]);
                for (mut from, mut to) in pairs {
                    std::thread::spawn(move || {
                        let _ = std::io::copy(&mut from, &mut to);
                        let _ = to.shutdown(std::net::Shutdown::Both);
                    });
                }
            }
        });
        Relay { at, cut, open }
    }

    fn cut(&self) {
        self.cut.store(true, std::sync::atomic::Ordering::Relaxed);
        for stream in self.open.lock().unwrap().drain(..) {
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
    }

    fn mend(&self) {
        self.cut.store(false, std::sync::atomic::Ordering::Relaxed);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn with_no_network_at_all_the_app_opens_as_it_was_and_goes_on_once_it_can() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;
    let server = ada.api.create_server(&ada.token, "Kıyı").await.unwrap();
    let channel = ada
        .api
        .create_channel(&ada.token, &server.id, "liman")
        .await
        .unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();
    let (rt, _events) = Realtime::connect(&base, &ben.token, T).await.unwrap();
    rt.join_channel(&channel.id).await.unwrap();
    rt.send_message(&server.id, &channel.id, "Vapur 9'da", None, T)
        .await
        .unwrap();

    let relay = Relay::start(&base);
    let dir = std::env::temp_dir()
        .join(format!("bridge-offline-{}", &random_id("d")[2..14]))
        .to_string_lossy()
        .to_string();
    let keys = Arc::new(Keys::default());
    let place = Place::Channel {
        server_id: server.id.clone(),
        channel_id: channel.id.clone(),
    };
    {
        // Used the day before: the lists and the conversation read.
        let (phone, mut told) = phone(&relay.at, &keys);
        phone.keep_sealed_in(dir.clone());
        phone
            .sign_in(ada.name.clone(), ada.password.clone())
            .await
            .unwrap();
        eventually(&mut told, || phone.link() == Link::Online).await;
        phone.load_servers().await.unwrap();
        phone.load_channels(server.id.clone()).await.unwrap();
        phone.load_directs().await.unwrap();
        phone.open(place.clone()).await.unwrap();
        phone.leave().await;
    }
    let kept_sign_in = keys
        .0
        .lock()
        .unwrap()
        .iter()
        .find(|(name, _)| name.starts_with("sign-in "))
        .map(|(name, value)| (name.clone(), value.clone()))
        .expect("the sign-in is in the vault");

    // The next morning there is no network at all.
    relay.cut();
    let (early, _) = crate_phone(&relay.at, &keys, &dir);
    let me = early
        .resume()
        .await
        .unwrap()
        .expect("opened on the grant of yesterday's sign-in");
    assert_eq!(me.id, ada.id);
    assert_eq!(early.link(), Link::Offline);
    let servers = early.servers();
    assert!(
        servers
            .iter()
            .any(|s| s.id == server.id && s.name == "Kıyı")
    );
    let channels = early.channels(server.id.clone());
    assert!(
        channels
            .iter()
            .flat_map(|s| &s.channels)
            .any(|c| c.id == channel.id && c.name == "liman")
    );
    assert_eq!(early.load_servers().await, Err(Trouble::Offline));
    assert_eq!(
        early.servers().len(),
        servers.len(),
        "the kept list stays when the server cannot be asked"
    );
    assert_eq!(early.open(place.clone()).await, Err(Trouble::Offline));
    let talk = early.talk(place.clone());
    assert!(talk.kept, "said to be as it was when last read here");
    assert!(talk.messages.iter().any(|m| m.words == "Vapur 9'da"));
    assert_eq!(
        early
            .send(place.clone(), "Geliyorum".into(), None)
            .await
            .err(),
        Some(Trouble::Offline),
        "not sent while the server cannot be reached"
    );
    early.leave().await;

    // Another sign-in in the vault than the one the grant was given for opens nothing.
    drop(early);
    keys.0
        .lock()
        .unwrap()
        .insert(kept_sign_in.0.clone(), "another".into());
    let (other, _) = crate_phone(&relay.at, &keys, &dir);
    assert_eq!(other.resume().await, Err(Trouble::Offline));
    assert!(other.me().is_none());
    drop(other);
    keys.0
        .lock()
        .unwrap()
        .insert(kept_sign_in.0.clone(), kept_sign_in.1.clone());

    // Opened again with no network, then the network comes back: the server is read again by itself.
    let (phone, mut told) = crate_phone(&relay.at, &keys, &dir);
    assert!(phone.resume().await.unwrap().is_some());
    assert_eq!(phone.link(), Link::Offline);
    relay.mend();
    eventually(&mut told, || phone.link() == Link::Online).await;
    phone.load_servers().await.unwrap();
    phone.open(place.clone()).await.unwrap();
    assert!(!phone.talk(place.clone()).kept, "from the server again");
    phone.leave().await;

    // Signed out here: nothing opens without the network any more.
    phone.sign_out().await.unwrap();
    relay.cut();
    let (gone, _) = crate_phone(&relay.at, &keys, &dir);
    assert_eq!(gone.resume().await, Ok(None), "nobody is signed in here");
    assert!(
        !keys
            .0
            .lock()
            .unwrap()
            .keys()
            .any(|n| n.starts_with("offline ")),
        "the grant's pointer is gone from the vault"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// A phone at `base` with `keys`, keeping its copies in `dir`.
fn crate_phone(
    base: &str,
    keys: &Arc<Keys>,
    dir: &str,
) -> (Arc<Bridge>, mpsc::UnboundedReceiver<Changed>) {
    let (phone, told) = phone(base, keys);
    phone.keep_sealed_in(dir.to_owned());
    (phone, told)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_conversation_read_before_is_read_again_without_the_server() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;
    let server = ada.api.create_server(&ada.token, "Yolda").await.unwrap();
    let channel = ada
        .api
        .create_channel(&ada.token, &server.id, "genel")
        .await
        .unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();
    let (rt, _events) = Realtime::connect(&base, &ben.token, T).await.unwrap();
    rt.join_channel(&channel.id).await.unwrap();
    rt.send_message(&server.id, &channel.id, "Tren 8'de kalkıyor", None, T)
        .await
        .unwrap();

    let relay = Relay::start(&base);
    let dir = std::env::temp_dir()
        .join(format!("bridge-kept-{}", &random_id("d")[2..14]))
        .to_string_lossy()
        .to_string();
    let keys = Arc::new(Keys::default());
    let place = Place::Channel {
        server_id: server.id.clone(),
        channel_id: channel.id.clone(),
    };
    {
        // Read once, the day before.
        let (phone, mut told) = phone(&relay.at, &keys);
        phone.keep_sealed_in(dir.clone());
        phone
            .sign_in(ada.name.clone(), ada.password.clone())
            .await
            .unwrap();
        eventually(&mut told, || phone.link() == Link::Online).await;
        phone.open(place.clone()).await.unwrap();
        assert!(
            !phone.talk(place.clone()).kept,
            "from the server, not the copy"
        );
        // What comes while it is open is kept too.
        rt.send_message(&server.id, &channel.id, "Peron 3", None, T)
            .await
            .unwrap();
        eventually(&mut told, || {
            phone
                .talk(place.clone())
                .messages
                .iter()
                .any(|m| m.words == "Peron 3")
        })
        .await;
        phone.leave().await;
    }

    // The next day the app starts again, signs in by itself, and then the network goes.
    let (phone, mut told) = phone(&relay.at, &keys);
    phone.keep_sealed_in(dir.clone());
    assert!(phone.resume().await.unwrap().is_some());
    // The conversation open last is the one the app opens again.
    assert_eq!(
        phone.last_place(),
        Some(Opened::Channel {
            server_id: Some(server.id.clone()),
            channel_id: channel.id.clone()
        })
    );
    eventually(&mut told, || phone.link() == Link::Online).await;
    relay.cut();
    eventually(&mut told, || phone.link() != Link::Online).await;
    let failed = phone.open(place.clone()).await;
    assert!(failed.is_err(), "the server cannot be reached");
    let talk = phone.talk(place.clone());
    assert!(talk.kept, "said to be as it was when last read here");
    let words: Vec<_> = talk.messages.iter().map(|m| m.words.as_str()).collect();
    assert_eq!(words, ["Tren 8'de kalkıyor", "Peron 3"]);

    // Signing out here erases the copy and its key.
    let file = std::path::Path::new(&dir).join(format!("{}.kept", ada.id));
    assert!(file.exists());
    let _ = phone.sign_out().await;
    assert_eq!(phone.last_place(), None);
    let place_file = std::path::Path::new(&dir).join(format!("{}.place", ada.id));
    assert!(
        !place_file.exists(),
        "where the person was is forgotten too"
    );
    let left = keys
        .0
        .lock()
        .unwrap()
        .keys()
        .any(|name| name.starts_with("bridge-kept:"));
    assert!(!left, "the key of the copy is gone");
    let _ = std::fs::remove_dir_all(&dir);
}

/// The account's security from a phone: the password changed (refused when the current one is wrong or the new one
/// breaks a rule of the server's), the phone still signed in afterwards and again after a restart. The second step is
/// begun and confirmed from a phone in `a_second_step_with_the_code_of_an_app`: the server allows five tries of a second
/// factor in five minutes from one address, and that test needs all five.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_changes_its_password() {
    let base = base();
    let p = person(&base, "guvenlik").await;
    let keys = Arc::new(Keys::default());
    let (bridge, mut told) = phone(&base, &keys);
    bridge
        .sign_in(p.name.clone(), p.password.clone())
        .await
        .unwrap();
    eventually(&mut told, || bridge.link() == Link::Online).await;
    let seen = bridge.security().await.unwrap();
    assert!(!seen.two_factor && seen.passkeys.is_empty());

    assert_eq!(
        bridge
            .change_password("not it".into(), "Yeni-parola-2027!".into())
            .await,
        Err(Trouble::WrongPassword)
    );
    assert_eq!(
        bridge
            .change_password(p.password.clone(), "kısa".into())
            .await,
        Err(Trouble::Refused {
            code: "PASSWORD_SHORT".into()
        })
    );
    let new = format!("Yeni-{}!", &random_id("p")[2..14]);
    bridge
        .change_password(p.password.clone(), new.clone())
        .await
        .unwrap();
    // Still signed in, and so after a restart.
    assert!(bridge.security().await.is_ok());
    let (again, _) = phone(&base, &keys);
    assert!(
        again.resume().await.unwrap().is_some(),
        "the replaced sign-in was kept"
    );
    let (other, _) = phone(&base, &Arc::new(Keys::default()));
    assert_eq!(
        other.sign_in(p.name.clone(), p.password.clone()).await,
        Err(Trouble::WrongPassword),
        "the old password no longer lets in"
    );

    assert!(
        bridge
            .rename_passkey("nope".into(), "x".repeat(65))
            .await
            .is_err()
    );
    bridge.sign_out().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_phones_on_a_stage_raise_a_hand_speak_and_hear_the_soundboard() {
    use bridge_mobile::{StageAct, StageSaid};
    let base = base();
    let ada = person(&base, "host").await;
    let ben = person(&base, "crowd").await;
    let server = ada.api.create_server(&ada.token, "Sahne").await.unwrap();
    let stage = ada
        .api
        .create_channel_of_kind(&ada.token, &server.id, "Sahne", "stage")
        .await
        .unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();
    let (phone_a, mut told_a) = phone(&base, &Arc::new(Keys::default()));
    let (phone_b, mut told_b) = phone(&base, &Arc::new(Keys::default()));
    phone_a
        .sign_in(ada.name.clone(), ada.password.clone())
        .await
        .unwrap();
    phone_b
        .sign_in(ben.name.clone(), ben.password.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.link() == Link::Online).await;
    eventually(&mut told_b, || phone_b.link() == Link::Online).await;
    assert!(phone_a.stage().is_none());

    // Both are let on as listeners, and hear the stage without a microphone; the owner manages it.
    phone_a
        .enter_stage(server.id.clone(), stage.id.clone())
        .await
        .unwrap();
    phone_b
        .enter_stage(server.id.clone(), stage.id.clone())
        .await
        .unwrap();
    let a = phone_a.stage().expect("on the stage");
    assert!(a.entered && a.manages && !a.i_speak, "{a:?}");
    let b = phone_b.stage().expect("on the stage");
    assert!(b.entered && !b.manages, "{b:?}");
    assert!(
        phone_b.call().is_some_and(|call| call.listening),
        "a listener's call opens no microphone"
    );
    assert_eq!(
        phone_b.stage_act(StageAct::Live { live: true }).await,
        Err(Trouble::NotAllowed),
        "only who manages says when it is live"
    );

    // The listener raises a hand; who manages sees it and makes them a speaker.
    phone_b
        .stage_act(StageAct::Hand { raised: true })
        .await
        .unwrap();
    eventually(&mut told_a, || {
        phone_a.stage().is_some_and(|s| {
            s.listeners
                .iter()
                .any(|p| p.user_id == ben.id && p.hand_raised)
        })
    })
    .await;
    eventually(&mut told_b, || {
        phone_b
            .stage()
            .is_some_and(|s| s.my_hand && s.refused.is_none())
    })
    .await;
    phone_a
        .stage_act(StageAct::Promote {
            user_id: ben.id.clone(),
        })
        .await
        .unwrap();
    let said = std::cell::Cell::new(None);
    eventually(&mut told_b, || {
        let now = phone_b.stage();
        if let Some(s) = now.as_ref().and_then(|s| s.said) {
            said.set(Some(s));
        }
        said.get().is_some() && now.is_some_and(|s| s.i_speak)
    })
    .await;
    assert_eq!(said.get(), Some(StageSaid::YouSpeak));
    // Made a speaker by somebody else: connected again with the microphone, muted.
    eventually(&mut told_b, || {
        phone_b
            .call()
            .is_some_and(|c| !c.joining && !c.listening && c.muted)
    })
    .await;
    eventually(&mut told_a, || {
        phone_a
            .stage()
            .is_some_and(|s| s.speakers.iter().any(|p| p.user_id == ben.id && p.muted))
    })
    .await;

    // Unmuted and speaking: who listens hears it, and sees who speaks.
    phone_b.set_call_quiet(false, false).await.unwrap();
    let speaking = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let mouth = {
        let (phone, speaking) = (phone_b.clone(), speaking.clone());
        std::thread::spawn(move || {
            let mut at = 0u64;
            while speaking.load(std::sync::atomic::Ordering::Relaxed) {
                let frame: Vec<i16> = (0..960)
                    .map(|i| {
                        let t = (at + i) as f64 / 48_000.0;
                        (8_000.0 * (2.0 * std::f64::consts::PI * 300.0 * t).sin()) as i16
                    })
                    .collect();
                at += 960;
                phone.microphone(frame.iter().flat_map(|s| s.to_le_bytes()).collect());
                std::thread::sleep(Duration::from_millis(20));
            }
        })
    };
    eventually(&mut told_a, || {
        phone_a.stage().is_some_and(|s| {
            s.speakers
                .iter()
                .any(|p| p.user_id == ben.id && p.speaking && !p.muted)
        })
    })
    .await;
    let ear = {
        let phone = phone_a.clone();
        std::thread::spawn(move || {
            let mut heard = Vec::new();
            let until = std::time::Instant::now() + Duration::from_secs(20);
            while std::time::Instant::now() < until && heard.len() < 24_000 {
                let pcm = samples(&phone.speaker(960));
                if pcm.iter().any(|&s| s.unsigned_abs() > 1_000) {
                    heard.extend(pcm);
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            heard
        })
    };
    let heard = tokio::task::spawn_blocking(move || ear.join().unwrap())
        .await
        .unwrap();
    assert!(
        heard.len() >= 24_000,
        "half a second of the speaker came: {}",
        heard.len()
    );
    let hz = pitch(&heard);
    assert!(
        (270.0..330.0).contains(&hz),
        "what came is the 300 Hz said: {hz:.0} Hz"
    );
    speaking.store(false, std::sync::atomic::Ordering::Relaxed);
    mouth.join().unwrap();

    // The topic and being live reach the listener's... and the speaker's phone.
    phone_a
        .stage_act(StageAct::Topic {
            topic: "  Açılış konuşması ".into(),
        })
        .await
        .unwrap();
    phone_a
        .stage_act(StageAct::Live { live: true })
        .await
        .unwrap();
    eventually(&mut told_b, || {
        phone_b
            .stage()
            .is_some_and(|s| s.live && s.topic == "Açılış konuşması")
    })
    .await;
    assert_eq!(
        phone_a
            .stage_act(StageAct::Topic {
                topic: "x".repeat(201)
            })
            .await,
        Err(Trouble::TooLong)
    );

    // The soundboard: a sound every server has, played by the speaker, is heard by the listener, with who played it.
    let sounds = phone_b
        .sounds(server.id.clone(), String::new())
        .await
        .unwrap();
    let pop = sounds
        .iter()
        .find(|s| s.id == "global:pop")
        .expect("the sounds every server has");
    assert!(
        pop.built_in && !pop.locked,
        "a speaker may play it: {pop:?}"
    );
    // The speaker's voice, still on its way in, is let play out first.
    until_silent(&phone_a).await;
    phone_b.play_sound(pop.id.clone()).await.unwrap();
    let mut sounded = Vec::new();
    tokio::time::timeout(T, async {
        loop {
            let pcm = samples(&phone_a.speaker(960));
            if pcm.iter().any(|&s| s.unsigned_abs() > 1_000) {
                sounded.extend(pcm);
            } else if !sounded.is_empty() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the sound within the time");
    // Its first note is 740 Hz.
    let hz = pitch(&sounded[..2_880.min(sounded.len())]);
    assert!(
        (690.0..790.0).contains(&hz),
        "what came is the pop's first note: {hz:.0} Hz"
    );
    assert!(
        sounded.len() >= 4_800,
        "the pop is heard: {} samples",
        sounded.len()
    );
    let heard = phone_a.sound_heard().expect("who played it is said");
    assert_eq!(
        (heard.user_id.as_str(), heard.name.as_str()),
        (ben.id.as_str(), "Pop")
    );
    assert!(!heard.hushed);
    assert!(phone_a.sound_heard().is_none(), "said once");
    let players = phone_a.sound_players();
    assert_eq!(players.len(), 1);
    assert_eq!(
        (players[0].user_id.as_str(), players[0].hushed),
        (ben.id.as_str(), false)
    );
    // Somebody whose sounds are hushed is said, not heard.
    phone_a.hush_sounds_of(ben.id.clone(), true);
    assert!(phone_a.sound_players()[0].hushed);
    until_silent(&phone_a).await;
    phone_b.play_sound(pop.id.clone()).await.unwrap();
    eventually(&mut told_a, || {
        phone_a.sound_heard().is_some_and(|h| h.hushed)
    })
    .await;
    let mut quiet = Vec::new();
    for _ in 0..25 {
        quiet.extend(samples(&phone_a.speaker(960)));
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        quiet.iter().all(|&s| s.unsigned_abs() < 1_000),
        "a hushed person's sound is not heard"
    );
    let listener_sounds = phone_a
        .sounds(server.id.clone(), "pop".into())
        .await
        .unwrap();
    assert!(
        listener_sounds
            .iter()
            .all(|s| s.id != "global:pop" || !s.locked),
        "the owner may play everywhere"
    );

    // Back to listening: the microphone goes with it.
    phone_b
        .stage_act(StageAct::Speak { on: false })
        .await
        .unwrap();
    eventually(&mut told_b, || {
        phone_b.call().is_some_and(|c| !c.joining && c.listening)
            && phone_b.stage().is_some_and(|s| !s.i_speak)
    })
    .await;

    phone_b.leave_stage().await;
    assert!(phone_b.stage().is_none() && phone_b.call().is_none());
    eventually(&mut told_a, || {
        phone_a.stage().is_some_and(|s| {
            s.speakers
                .iter()
                .chain(&s.listeners)
                .all(|p| p.user_id != ben.id)
        })
    })
    .await;
    // Joining a voice call leaves the stage.
    let voice = ada
        .api
        .create_channel_of_kind(&ada.token, &server.id, "Ses", "voice")
        .await
        .unwrap();
    phone_a
        .join_call(server.id.clone(), voice.id.clone())
        .await
        .unwrap();
    assert!(
        phone_a.stage().is_none(),
        "a call elsewhere leaves the stage"
    );
    phone_a.leave_call().await;
    phone_a.sign_out().await.unwrap();
    phone_b.sign_out().await.unwrap();
}

#[tokio::test]
async fn two_phones_play_mini_golf_on_a_course_their_community_drew() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;
    let server = ada.api.create_server(&ada.token, "Parkur").await.unwrap();
    let voice = ada
        .api
        .create_channel_of_kind(&ada.token, &server.id, "Yeşil", "voice")
        .await
        .unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();
    let hole = serde_json::json!({
        "name": "Dog Leg", "w": 18, "d": 14, "par": 3, "tee": { "x": 2, "z": 2 }, "cup": { "x": 15, "z": 12 },
        "walls": [{ "x": 0, "z": 6, "w": 12, "d": 1 }], "slopes": [],
    });
    // A cup walled off from its tee is refused; one that can be reached is kept, for the members to see.
    let mut closed = hole.clone();
    closed["walls"] = serde_json::json!([{ "x": 0, "z": 6, "w": 18, "d": 1 }]);
    assert!(
        ada.api
            .create_game_course(
                &ada.token,
                &server.id,
                &serde_json::json!({ "name": "Shut", "holes": [closed] })
            )
            .await
            .is_err()
    );
    assert!(
        ben.api
            .create_game_course(
                &ben.token,
                &server.id,
                &serde_json::json!({ "name": "Not his", "holes": [hole] })
            )
            .await
            .is_err(),
        "only who may manage the community draws courses"
    );
    let course = ada
        .api
        .create_game_course(
            &ada.token,
            &server.id,
            &serde_json::json!({ "name": "Harbour", "holes": [hole] }),
        )
        .await
        .unwrap();

    let (phone_a, mut told_a) = phone(&base, &Arc::new(Keys::default()));
    let (phone_b, mut told_b) = phone(&base, &Arc::new(Keys::default()));
    phone_a
        .sign_in(ada.name.clone(), ada.password.clone())
        .await
        .unwrap();
    phone_b
        .sign_in(ben.name.clone(), ben.password.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.link() == Link::Online).await;
    eventually(&mut told_b, || phone_b.link() == Link::Online).await;
    let courses = phone_b.game_courses(server.id.clone()).await.unwrap();
    assert_eq!(
        courses,
        [bridge_mobile::CourseRow {
            id: course.id.clone(),
            name: "Harbour".into(),
            holes: 1,
            pars: 3
        }]
    );

    phone_a
        .enter_world(server.id.clone(), voice.id.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.play().stage == Stage::World).await;
    phone_b
        .enter_world(server.id.clone(), voice.id.clone())
        .await
        .unwrap();
    eventually(&mut told_b, || phone_b.play().stage == Stage::World).await;
    phone_a.go_to_game("mini-golf".into(), false);
    after_walking(&mut told_a, || phone_a.play().stage == Stage::Game).await;
    phone_b.go_to_game("mini-golf".into(), false);
    after_walking(&mut told_b, || phone_b.play().stage == Stage::Game).await;
    eventually(&mut told_a, || {
        phone_a
            .play()
            .playing
            .is_some_and(|m| m.players.len() == 2 && m.can_choose_course)
    })
    .await;
    assert!(
        !phone_b.play().playing.unwrap().can_choose_course,
        "only the host chooses"
    );

    phone_a.start_round_on(Some(course.id.clone()));
    eventually(&mut told_b, || {
        phone_b.play().playing.is_some_and(|m| {
            m.phase == RoundPhase::Playing && m.course.as_deref() == Some("Harbour")
        })
    })
    .await;
    let frame = phone_b.picture(480, 270, false).unwrap();
    assert!(
        frame
            .lines
            .iter()
            .any(|l| l.contains("Dog Leg") && l.contains("1/1")),
        "the hole of the course is drawn: {:?}",
        frame.lines
    );
    phone_a.leave_world();
    phone_b.leave_world();
    phone_a.sign_out().await.unwrap();
    phone_b.sign_out().await.unwrap();
}

#[tokio::test]
async fn two_phones_play_parkour_on_a_course_their_community_drew() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;
    let server = ada.api.create_server(&ada.token, "Parkur").await.unwrap();
    let voice = ada
        .api
        .create_channel_of_kind(&ada.token, &server.id, "Yeşil", "voice")
        .await
        .unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();
    let route = serde_json::json!({
        "game": "parkour-party", "name": "Roofs",
        "platforms": [
            {"x":-4,"z":-2,"w":5,"d":4,"top":0,"kind":"checkpoint","move":null},
            {"x":3,"z":-2,"w":5,"d":4,"top":1,"kind":"plain","move":null},
            {"x":10,"z":-2,"w":5,"d":4,"top":1,"kind":"finish","move":null}
        ]
    });
    let course = ada
        .api
        .create_game_course(&ada.token, &server.id, &route)
        .await
        .unwrap();
    let (phone_a, mut told_a) = phone(&base, &Arc::new(Keys::default()));
    let (phone_b, mut told_b) = phone(&base, &Arc::new(Keys::default()));
    phone_a
        .sign_in(ada.name.clone(), ada.password.clone())
        .await
        .unwrap();
    phone_b
        .sign_in(ben.name.clone(), ben.password.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.link() == Link::Online).await;
    eventually(&mut told_b, || phone_b.link() == Link::Online).await;
    assert!(
        phone_b
            .game_courses(server.id.clone())
            .await
            .unwrap()
            .is_empty()
    );
    let courses = phone_b
        .courses_for_game(server.id.clone(), "parkour-party".into())
        .await
        .unwrap();
    assert_eq!(courses.len(), 1);
    assert_eq!(courses[0].id, course.id);
    assert_eq!(courses[0].name, "Roofs");

    phone_a
        .enter_world(server.id.clone(), voice.id.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.play().stage == Stage::World).await;
    phone_b
        .enter_world(server.id.clone(), voice.id.clone())
        .await
        .unwrap();
    eventually(&mut told_b, || phone_b.play().stage == Stage::World).await;
    phone_a.go_to_game("parkour-party".into(), false);
    after_walking(&mut told_a, || phone_a.play().stage == Stage::Game).await;
    phone_b.go_to_game("parkour-party".into(), false);
    after_walking(&mut told_b, || phone_b.play().stage == Stage::Game).await;
    eventually(&mut told_a, || {
        phone_a
            .play()
            .playing
            .is_some_and(|m| m.players.len() == 2 && m.can_choose_course)
    })
    .await;
    assert!(
        !phone_b.play().playing.unwrap().can_choose_course,
        "only the host chooses"
    );

    phone_a.start_round_on(Some(course.id.clone()));
    eventually(&mut told_b, || {
        phone_b
            .play()
            .playing
            .is_some_and(|m| m.phase == RoundPhase::Playing && m.course.as_deref() == Some("Roofs"))
    })
    .await;
    phone_a.leave_world();
    phone_b.leave_world();
    phone_a.sign_out().await.unwrap();
    phone_b.sign_out().await.unwrap();
}

#[tokio::test]
async fn two_phones_race_mini_karts_on_a_track_their_community_drew() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;
    let server = ada.api.create_server(&ada.token, "Pist").await.unwrap();
    let voice = ada
        .api
        .create_channel_of_kind(&ada.token, &server.id, "Yeşil", "voice")
        .await
        .unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();
    let route = serde_json::json!({
        "game": "mini-kart-racing", "name": "Harbour",
        "points": [{"x":0,"z":0},{"x":40,"z":0},{"x":40,"z":30},{"x":0,"z":30}]
    });
    let course = ada
        .api
        .create_game_course(&ada.token, &server.id, &route)
        .await
        .unwrap();
    let (phone_a, mut told_a) = phone(&base, &Arc::new(Keys::default()));
    let (phone_b, mut told_b) = phone(&base, &Arc::new(Keys::default()));
    phone_a
        .sign_in(ada.name.clone(), ada.password.clone())
        .await
        .unwrap();
    phone_b
        .sign_in(ben.name.clone(), ben.password.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.link() == Link::Online).await;
    eventually(&mut told_b, || phone_b.link() == Link::Online).await;
    assert!(
        phone_b
            .game_courses(server.id.clone())
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        phone_b
            .courses_for_game(server.id.clone(), "parkour-party".into())
            .await
            .unwrap()
            .is_empty(),
        "a track is no Parkour Party course"
    );
    let courses = phone_b
        .courses_for_game(server.id.clone(), "mini-kart-racing".into())
        .await
        .unwrap();
    assert_eq!(courses.len(), 1);
    assert_eq!(courses[0].id, course.id);
    assert_eq!(courses[0].name, "Harbour");

    phone_a
        .enter_world(server.id.clone(), voice.id.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.play().stage == Stage::World).await;
    phone_b
        .enter_world(server.id.clone(), voice.id.clone())
        .await
        .unwrap();
    eventually(&mut told_b, || phone_b.play().stage == Stage::World).await;
    phone_a.go_to_game("mini-kart-racing".into(), false);
    after_walking(&mut told_a, || phone_a.play().stage == Stage::Game).await;
    phone_b.go_to_game("mini-kart-racing".into(), false);
    after_walking(&mut told_b, || phone_b.play().stage == Stage::Game).await;
    eventually(&mut told_a, || {
        phone_a
            .play()
            .playing
            .is_some_and(|m| m.players.len() == 2 && m.can_choose_course)
    })
    .await;
    assert!(
        !phone_b.play().playing.unwrap().can_choose_course,
        "only the host chooses"
    );

    phone_a.start_round_on(Some(course.id.clone()));
    eventually(&mut told_b, || {
        phone_b.play().playing.is_some_and(|m| {
            m.phase == RoundPhase::Playing && m.course.as_deref() == Some("Harbour")
        })
    })
    .await;
    phone_a.leave_world();
    phone_b.leave_world();
    phone_a.sign_out().await.unwrap();
    phone_b.sign_out().await.unwrap();
}

/// D10-20-02: a community builds a Last One Standing floor with gaps from the start; a phone lists it for that game only,
/// and two phones run a round on it against a real server.
#[tokio::test]
async fn two_phones_run_last_one_standing_on_a_floor_their_community_built() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;
    let server = ada.api.create_server(&ada.token, "Zemin").await.unwrap();
    let voice = ada
        .api
        .create_channel_of_kind(&ada.token, &server.id, "Mavi", "voice")
        .await
        .unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();
    // Twelve rows, the four corners cut out: a cross of eighty tiles.
    let rows: Vec<String> = (0..12)
        .map(|j| {
            (0..12)
                .map(|i| {
                    let cut = (i < 4 || i > 7) && (j < 4 || j > 7);
                    if cut { '.' } else { '#' }
                })
                .collect()
        })
        .collect();
    let floor =
        serde_json::json!({ "game": "last-one-standing", "name": "Crossroads", "rows": rows });
    let course = ada
        .api
        .create_game_course(&ada.token, &server.id, &floor)
        .await
        .unwrap();
    let cut = serde_json::json!({ "game": "last-one-standing", "name": "Cut", "rows": rows.iter().enumerate()
        .map(|(j, r)| if j == 5 { ".".repeat(12) } else { r.clone() }).collect::<Vec<_>>() });
    assert!(
        ada.api
            .create_game_course(&ada.token, &server.id, &cut)
            .await
            .is_err(),
        "a floor cut in two is refused"
    );
    let (phone_a, mut told_a) = phone(&base, &Arc::new(Keys::default()));
    let (phone_b, mut told_b) = phone(&base, &Arc::new(Keys::default()));
    phone_a
        .sign_in(ada.name.clone(), ada.password.clone())
        .await
        .unwrap();
    phone_b
        .sign_in(ben.name.clone(), ben.password.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.link() == Link::Online).await;
    eventually(&mut told_b, || phone_b.link() == Link::Online).await;
    assert!(
        phone_b
            .courses_for_game(server.id.clone(), "mini-kart-racing".into())
            .await
            .unwrap()
            .is_empty(),
        "a floor is no track"
    );
    let courses = phone_b
        .courses_for_game(server.id.clone(), "last-one-standing".into())
        .await
        .unwrap();
    assert_eq!(courses.len(), 1);
    assert_eq!(courses[0].id, course.id);
    assert_eq!(courses[0].name, "Crossroads");

    phone_a
        .enter_world(server.id.clone(), voice.id.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.play().stage == Stage::World).await;
    phone_b
        .enter_world(server.id.clone(), voice.id.clone())
        .await
        .unwrap();
    eventually(&mut told_b, || phone_b.play().stage == Stage::World).await;
    phone_a.go_to_game("last-one-standing".into(), false);
    after_walking(&mut told_a, || phone_a.play().stage == Stage::Game).await;
    phone_b.go_to_game("last-one-standing".into(), false);
    after_walking(&mut told_b, || phone_b.play().stage == Stage::Game).await;
    eventually(&mut told_a, || {
        phone_a
            .play()
            .playing
            .is_some_and(|m| m.players.len() == 2 && m.can_choose_course)
    })
    .await;
    assert!(
        !phone_b.play().playing.unwrap().can_choose_course,
        "only the host chooses"
    );

    phone_a.start_round_on(Some(course.id.clone()));
    eventually(&mut told_b, || {
        phone_b.play().playing.is_some_and(|m| {
            m.phase == RoundPhase::Playing && m.course.as_deref() == Some("Crossroads")
        })
    })
    .await;
    eventually(&mut told_a, || {
        phone_a
            .play()
            .playing
            .is_some_and(|m| m.course.as_deref() == Some("Crossroads"))
    })
    .await;
    phone_a.leave_world();
    phone_b.leave_world();
    phone_a.sign_out().await.unwrap();
    phone_b.sign_out().await.unwrap();
}

/// D10-20-02: a community builds a Hide & Seek maze; a phone lists it for that game only, and three phones (the fewest a
/// round takes) play in it against a real server, the maze's walls in what each is sent.
#[tokio::test]
async fn three_phones_play_hide_and_seek_in_a_maze_their_community_built() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;
    let cem = person(&base, "cem").await;
    let server = ada.api.create_server(&ada.token, "Bahçe").await.unwrap();
    let voice = ada
        .api
        .create_channel_of_kind(&ada.token, &server.id, "Mor", "voice")
        .await
        .unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();
    cem.api.use_invite(&cem.token, &code).await.unwrap();
    let wall = |x: f64, z: f64, w: f64, d: f64| serde_json::json!({"kind": "wall", "x": x, "z": z, "w": w, "d": d});
    let maze = serde_json::json!({ "game": "hide-and-seek", "name": "Courtyard", "pieces": [
        {"kind": "seeker", "x": 4, "z": 4}, {"kind": "hiders", "x": 20, "z": 36},
        wall(8.0, 8.0, 24.0, 1.0), wall(14.0, 15.0, 12.0, 10.0),
    ]});
    let course = ada
        .api
        .create_game_course(&ada.token, &server.id, &maze)
        .await
        .unwrap();
    let cut = serde_json::json!({ "game": "hide-and-seek", "name": "Cut", "pieces": [
        {"kind": "seeker", "x": 4, "z": 4}, {"kind": "hiders", "x": 20, "z": 36}, wall(0.0, 16.0, 40.0, 1.0),
    ]});
    assert!(
        ada.api
            .create_game_course(&ada.token, &server.id, &cut)
            .await
            .is_err(),
        "a maze whose hiders cannot be walked to is refused"
    );
    let phones: Vec<_> = (0..3)
        .map(|_| phone(&base, &Arc::new(Keys::default())))
        .collect();
    let mut phones = phones;
    for ((p, told), who) in phones.iter_mut().zip([&ada, &ben, &cem]) {
        p.sign_in(who.name.clone(), who.password.clone())
            .await
            .unwrap();
        eventually(told, || p.link() == Link::Online).await;
    }
    let courses = phones[1]
        .0
        .courses_for_game(server.id.clone(), "hide-and-seek".into())
        .await
        .unwrap();
    assert_eq!(courses.len(), 1);
    assert_eq!(courses[0].id, course.id);
    assert_eq!(courses[0].name, "Courtyard");
    assert!(
        phones[1]
            .0
            .courses_for_game(server.id.clone(), "last-one-standing".into())
            .await
            .unwrap()
            .is_empty(),
        "a maze is no floor"
    );

    for (p, told) in &mut phones {
        p.enter_world(server.id.clone(), voice.id.clone())
            .await
            .unwrap();
        eventually(told, || p.play().stage == Stage::World).await;
    }
    for (p, told) in &mut phones {
        p.go_to_game("hide-and-seek".into(), false);
        after_walking(told, || p.play().stage == Stage::Game).await;
    }
    {
        let (host, told) = &mut phones[0];
        eventually(told, || {
            host.play()
                .playing
                .is_some_and(|m| m.players.len() == 3 && m.can_choose_course)
        })
        .await;
    }
    assert!(
        !phones[2].0.play().playing.unwrap().can_choose_course,
        "only the host chooses"
    );
    phones[0].0.start_round_on(Some(course.id.clone()));
    for (p, told) in &mut phones {
        eventually(told, || {
            p.play().playing.is_some_and(|m| {
                m.phase == RoundPhase::Playing && m.course.as_deref() == Some("Courtyard")
            })
        })
        .await;
    }
    for (p, _) in &phones {
        p.leave_world();
    }
    for (p, _) in &phones {
        p.sign_out().await.unwrap();
    }
}

/// D10-20-02: a community builds a Mini Football pitch; a phone lists it for that game only, and two phones play a
/// match on it against a real server, the pitch's measures in what each is sent.
#[tokio::test]
async fn two_phones_play_mini_football_on_a_pitch_their_community_built() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;
    let server = ada.api.create_server(&ada.token, "Çayır").await.unwrap();
    let voice = ada
        .api
        .create_channel_of_kind(&ada.token, &server.id, "Yeşil", "voice")
        .await
        .unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();
    let yard =
        serde_json::json!({ "game": "mini-football", "name": "Backyard", "pitch": [24, 14, 4] });
    let course = ada
        .api
        .create_game_course(&ada.token, &server.id, &yard)
        .await
        .unwrap();
    let wide_goal =
        serde_json::json!({ "game": "mini-football", "name": "Wide", "pitch": [24, 12, 9] });
    assert!(
        ada.api
            .create_game_course(&ada.token, &server.id, &wide_goal)
            .await
            .is_err(),
        "a goal not narrower than the pitch is refused"
    );
    let mut phones: Vec<_> = (0..2)
        .map(|_| phone(&base, &Arc::new(Keys::default())))
        .collect();
    for ((p, told), who) in phones.iter_mut().zip([&ada, &ben]) {
        p.sign_in(who.name.clone(), who.password.clone())
            .await
            .unwrap();
        eventually(told, || p.link() == Link::Online).await;
    }
    let courses = phones[1]
        .0
        .courses_for_game(server.id.clone(), "mini-football".into())
        .await
        .unwrap();
    assert_eq!(courses.len(), 1);
    assert_eq!(courses[0].id, course.id);
    assert_eq!(courses[0].name, "Backyard");
    assert!(
        phones[1]
            .0
            .courses_for_game(server.id.clone(), "hide-and-seek".into())
            .await
            .unwrap()
            .is_empty(),
        "a pitch is no maze"
    );

    for (p, told) in &mut phones {
        p.enter_world(server.id.clone(), voice.id.clone())
            .await
            .unwrap();
        eventually(told, || p.play().stage == Stage::World).await;
    }
    for (p, told) in &mut phones {
        p.go_to_game("mini-football".into(), false);
        after_walking(told, || p.play().stage == Stage::Game).await;
    }
    {
        let (host, told) = &mut phones[0];
        eventually(told, || {
            host.play()
                .playing
                .is_some_and(|m| m.players.len() == 2 && m.can_choose_course)
        })
        .await;
    }
    assert!(
        !phones[1].0.play().playing.unwrap().can_choose_course,
        "only the host chooses"
    );
    phones[0].0.start_round_on(Some(course.id.clone()));
    for (p, told) in &mut phones {
        eventually(told, || {
            p.play().playing.is_some_and(|m| {
                m.phase == RoundPhase::Playing && m.course.as_deref() == Some("Backyard")
            })
        })
        .await;
    }
    for (p, _) in &phones {
        p.leave_world();
    }
    for (p, _) in &phones {
        p.sign_out().await.unwrap();
    }
}

/// D10-20-02: a community builds a Dodgeball Arena court; a phone lists it for that game only, and two phones play
/// on it against a real server, the court's measures in what each is sent.
#[tokio::test]
async fn two_phones_play_dodgeball_on_a_court_their_community_built() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;
    let server = ada.api.create_server(&ada.token, "Salon").await.unwrap();
    let voice = ada
        .api
        .create_channel_of_kind(&ada.token, &server.id, "Top", "voice")
        .await
        .unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();
    let gym = serde_json::json!({ "game": "dodgeball-arena", "name": "Gym", "court": [16, 12, 3] });
    let course = ada
        .api
        .create_game_course(&ada.token, &server.id, &gym)
        .await
        .unwrap();
    let crowded =
        serde_json::json!({ "game": "dodgeball-arena", "name": "Crowded", "court": [24, 12, 6] });
    assert!(
        ada.api
            .create_game_course(&ada.token, &server.id, &crowded)
            .await
            .is_err(),
        "more balls than lie along the centre line are refused"
    );
    let mut phones: Vec<_> = (0..2)
        .map(|_| phone(&base, &Arc::new(Keys::default())))
        .collect();
    for ((p, told), who) in phones.iter_mut().zip([&ada, &ben]) {
        p.sign_in(who.name.clone(), who.password.clone())
            .await
            .unwrap();
        eventually(told, || p.link() == Link::Online).await;
    }
    let courses = phones[1]
        .0
        .courses_for_game(server.id.clone(), "dodgeball-arena".into())
        .await
        .unwrap();
    assert_eq!(courses.len(), 1);
    assert_eq!(courses[0].id, course.id);
    assert_eq!(courses[0].name, "Gym");
    assert!(
        phones[1]
            .0
            .courses_for_game(server.id.clone(), "mini-football".into())
            .await
            .unwrap()
            .is_empty(),
        "a court is no pitch"
    );

    for (p, told) in &mut phones {
        p.enter_world(server.id.clone(), voice.id.clone())
            .await
            .unwrap();
        eventually(told, || p.play().stage == Stage::World).await;
    }
    for (p, told) in &mut phones {
        p.go_to_game("dodgeball-arena".into(), false);
        after_walking(told, || p.play().stage == Stage::Game).await;
    }
    {
        let (host, told) = &mut phones[0];
        eventually(told, || {
            host.play()
                .playing
                .is_some_and(|m| m.players.len() == 2 && m.can_choose_course)
        })
        .await;
    }
    assert!(
        !phones[1].0.play().playing.unwrap().can_choose_course,
        "only the host chooses"
    );
    phones[0].0.start_round_on(Some(course.id.clone()));
    for (p, told) in &mut phones {
        eventually(told, || {
            p.play().playing.is_some_and(|m| {
                m.phase == RoundPhase::Playing && m.course.as_deref() == Some("Gym")
            })
        })
        .await;
    }
    for (p, _) in &phones {
        p.leave_world();
    }
    for (p, _) in &phones {
        p.sign_out().await.unwrap();
    }
}

/// A picture as libvpx would write it, the frame's number inside: one that stands for itself begins with the key
/// frame's start code and size, as the server's reader looks for them.
fn vp8_picture(n: u32, whole: bool) -> Vec<u8> {
    let mut data = Vec::with_capacity(3_000);
    // Frame tag: a key frame has bit 0 clear; shown; the first part's size.
    let size = 2_000u32;
    let tag = u32::from(!whole) | (1 << 4) | (size << 5);
    data.extend_from_slice(&tag.to_le_bytes()[..3]);
    if whole {
        data.extend_from_slice(&[0x9d, 0x01, 0x2a]);
        data.extend_from_slice(&320u16.to_le_bytes());
        data.extend_from_slice(&240u16.to_le_bytes());
    }
    data.extend_from_slice(&n.to_be_bytes());
    // Long enough to go in more than one packet.
    data.extend((0..2_800u32).map(|i| (i.wrapping_mul(31).wrapping_add(n)) as u8));
    data
}

/// A picture as a chip writes H.264, Annex B: the parameter sets before one that stands for itself.
fn h264_picture(n: u32, whole: bool) -> Vec<u8> {
    let mut data = Vec::new();
    let start = [0, 0, 0, 1];
    if whole {
        data.extend_from_slice(&start);
        data.extend_from_slice(&[0x67, 0x42, 0xe0, 0x1f, 0x8d, 0x68, 0x0a, 0x03, 0xda, 0x10]);
        data.extend_from_slice(&start);
        data.extend_from_slice(&[0x68, 0xce, 0x3c, 0x80]);
    }
    data.extend_from_slice(&start);
    data.push(if whole { 0x65 } else { 0x41 });
    data.extend_from_slice(&n.to_be_bytes());
    // No zero pairs, so that nothing inside reads as a start code; long enough for more than one packet.
    data.extend((0..2_800u32).map(|i| 1 + (i.wrapping_mul(7).wrapping_add(n) % 250) as u8));
    data
}

/// The number written inside a picture.
fn picture_number(codec: VideoCodec, data: &[u8]) -> Option<u32> {
    let at = match codec {
        VideoCodec::Vp8 => match data.first()? & 1 {
            0 => 10,
            _ => 3,
        },
        VideoCodec::H264 => {
            // After the last start code, the slice's header byte.
            let last = data.windows(3).rposition(|w| w == [0, 0, 1])?;
            last + 4
        }
    };
    Some(u32::from_be_bytes(data.get(at..at + 4)?.try_into().ok()?))
}

/// The units of an H.264 picture in Annex B: what is sent over RTP, whatever the length of its start codes.
fn h264_units(d: &[u8]) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    let mut i = 0;
    let mut begin = None;
    while i + 3 <= d.len() {
        if d[i..i + 3] == [0, 0, 1] {
            if let Some(b) = begin {
                let mut end = i;
                while end > b && d[end - 1] == 0 {
                    end -= 1;
                }
                out.push(d[b..end].to_vec());
            }
            begin = Some(i + 3);
            i += 3;
        } else {
            i += 1;
        }
    }
    if let Some(b) = begin {
        out.push(d[b..].to_vec());
    }
    out
}

/// What a camera writer took, by number: how it was written, whether it stands for itself, and its bytes.
type Written = HashMap<u32, (VideoCodec, bool, Vec<u8>)>;

/// The app's writer of a camera: about 30 pictures a second in what is asked, one that stands for itself when asked
/// and every two seconds; gives back what was taken, by number.
fn camera_writer(
    phone: Arc<Bridge>,
    writing: Arc<std::sync::atomic::AtomicBool>,
) -> std::thread::JoinHandle<Written> {
    std::thread::spawn(move || {
        let mut n = 0u32;
        let mut sent = HashMap::new();
        while writing.load(std::sync::atomic::Ordering::Relaxed) {
            if let Some(ask) = phone.camera_ask() {
                let whole = ask.whole || n.is_multiple_of(60);
                let data = match ask.codec {
                    VideoCodec::Vp8 => vp8_picture(n, whole),
                    VideoCodec::H264 => h264_picture(n, whole),
                };
                if phone.camera_written(ask.codec, data.clone(), whole, 33) {
                    sent.insert(n, (ask.codec, whole, data));
                }
                n += 1;
            }
            std::thread::sleep(Duration::from_millis(33));
        }
        sent
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn in_a_video_call_between_two_phones_each_sees_the_camera_of_the_other() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;
    let server = ada.api.create_server(&ada.token, "Yüz yüze").await.unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();
    let (phone_a, mut told_a) = phone(&base, &Arc::new(Keys::default()));
    let (phone_b, mut told_b) = phone(&base, &Arc::new(Keys::default()));
    // Both systems write H.264 alone, as an iPhone's does, and read both (one process: the list is shared).
    phone_a.set_video_codecs(
        vec![VideoCodec::Vp8, VideoCodec::H264],
        vec![VideoCodec::H264],
    );
    phone_a
        .sign_in(ada.name.clone(), ada.password.clone())
        .await
        .unwrap();
    phone_b
        .sign_in(ben.name.clone(), ben.password.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.link() == Link::Online).await;
    eventually(&mut told_b, || phone_b.link() == Link::Online).await;

    phone_a
        .ring_person(ben.id.clone(), ben.name.clone(), true)
        .await
        .unwrap();
    let rang = |phone: &Bridge| phone.ring().is_some_and(|r| r.phase == RingPhase::Ringing);
    eventually(&mut told_b, || rang(&phone_b)).await;
    assert!(
        phone_b.ring().unwrap().video,
        "the other is rung for a video call"
    );
    assert_eq!(
        phone_b.start_camera(320, 240).await.unwrap(),
        None,
        "no camera before the call is answered"
    );
    phone_b.answer_ring().await;
    let talking = |phone: &Bridge| phone.ring().is_some_and(|r| r.phase == RingPhase::Talking);
    eventually(&mut told_a, || talking(&phone_a)).await;
    eventually(&mut told_b, || talking(&phone_b)).await;

    // Ada's camera, in what her system writes.
    assert_eq!(
        phone_a.start_camera(320, 240).await.unwrap(),
        Some(VideoCodec::H264)
    );
    assert!(phone_a.ring().is_some_and(|r| r.camera));
    let writing = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let writer_a = camera_writer(phone_a.clone(), writing.clone());
    let seen = |phone: &Bridge, whose: &str| {
        phone
            .ring()
            .and_then(|r| r.videos.into_iter().find(|v| v.user_id == whose))
    };
    eventually(&mut told_b, || seen(&phone_b, &ada.id).is_some()).await;
    let video = seen(&phone_b, &ada.id).unwrap();
    assert!(!video.unreadable && !video.screen);
    let mut came = Vec::new();
    let until = std::time::Instant::now() + Duration::from_secs(20);
    while std::time::Instant::now() < until && came.len() < 45 {
        came.extend(
            phone_b
                .call_pictures()
                .into_iter()
                .filter(|p| p.producer_id == video.producer_id),
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Ben's camera as well: each sees the other.
    assert_eq!(
        phone_b.start_camera(320, 240).await.unwrap(),
        Some(VideoCodec::H264)
    );
    let writer_b = camera_writer(phone_b.clone(), writing.clone());
    eventually(&mut told_a, || seen(&phone_a, &ben.id).is_some()).await;
    let back = seen(&phone_a, &ben.id).unwrap();
    let mut came_back = Vec::new();
    let until = std::time::Instant::now() + Duration::from_secs(20);
    while std::time::Instant::now() < until && came_back.len() < 15 {
        came_back.extend(
            phone_a
                .call_pictures()
                .into_iter()
                .filter(|p| p.producer_id == back.producer_id),
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    writing.store(false, std::sync::atomic::Ordering::Relaxed);
    let sent_a = tokio::task::spawn_blocking(move || writer_a.join().unwrap())
        .await
        .unwrap();
    let sent_b = tokio::task::spawn_blocking(move || writer_b.join().unwrap())
        .await
        .unwrap();

    for (came, sent, least) in [(&came, &sent_a, 45), (&came_back, &sent_b, 15)] {
        assert!(
            came.len() >= least,
            "pictures came: {} of {least}",
            came.len()
        );
        assert!(came[0].whole, "the first that came stands for itself");
        for picture in came {
            assert_eq!(picture.codec, VideoCodec::H264);
            let n = picture_number(picture.codec, &picture.data).expect("a number inside");
            let (codec, whole, data) = sent.get(&n).expect("a picture that was written");
            assert_eq!(
                (*codec, *whole),
                (picture.codec, picture.whole),
                "picture {n}"
            );
            assert_eq!(h264_units(&picture.data), h264_units(data), "picture {n}");
        }
    }

    // Turned off, nothing more is asked of the writer.
    phone_a.stop_camera().await;
    assert!(phone_a.ring().is_some_and(|r| !r.camera));
    assert!(phone_a.camera_ask().is_none());
    assert!(!phone_a.camera_written(VideoCodec::H264, h264_picture(1, true), true, 33));

    phone_a.hang_up().await;
    eventually(&mut told_b, || phone_b.ring().is_none()).await;
    assert!(
        phone_b.camera_ask().is_none(),
        "the camera ends with the call"
    );
    assert!(phone_b.call_pictures().is_empty());
    phone_a.sign_out().await.unwrap();
    phone_b.sign_out().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_camera_of_one_phone_is_seen_on_another_as_its_system_wrote_it() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;
    let server = ada.api.create_server(&ada.token, "Görüntü").await.unwrap();
    let voice = ada
        .api
        .create_channel_of_kind(&ada.token, &server.id, "Ses", "voice")
        .await
        .unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();
    let (phone_a, mut told_a) = phone(&base, &Arc::new(Keys::default()));
    let (phone_b, mut told_b) = phone(&base, &Arc::new(Keys::default()));
    // Both systems read and write VP8 and H.264, VP8 rather (one process: the list is shared).
    phone_a.set_video_codecs(
        vec![VideoCodec::Vp8, VideoCodec::H264],
        vec![VideoCodec::Vp8, VideoCodec::H264],
    );
    phone_a
        .sign_in(ada.name.clone(), ada.password.clone())
        .await
        .unwrap();
    phone_b
        .sign_in(ben.name.clone(), ben.password.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.link() == Link::Online).await;
    eventually(&mut told_b, || phone_b.link() == Link::Online).await;
    assert_eq!(
        phone_a.start_camera(320, 240).await.unwrap(),
        None,
        "no camera out of a call"
    );
    assert!(phone_a.camera_ask().is_none());
    assert!(phone_a.prepare_screen().is_none());
    assert!(!phone_a.camera_written(VideoCodec::Vp8, vec![1], true, 33));

    phone_a
        .join_call(server.id.clone(), voice.id.clone())
        .await
        .unwrap();
    phone_b
        .join_call(server.id.clone(), voice.id.clone())
        .await
        .unwrap();
    let joined = |phone: &Bridge, other: &str| {
        phone
            .call()
            .is_some_and(|call| !call.joining && call.people.iter().any(|p| p.user_id == other))
    };
    eventually(&mut told_a, || joined(&phone_a, &ben.id)).await;
    eventually(&mut told_b, || joined(&phone_b, &ada.id)).await;

    for (rather, write) in [
        (VideoCodec::Vp8, vec![VideoCodec::Vp8, VideoCodec::H264]),
        (VideoCodec::H264, vec![VideoCodec::H264, VideoCodec::Vp8]),
    ] {
        phone_a.set_video_codecs(vec![VideoCodec::Vp8, VideoCodec::H264], write);
        let codec = phone_a.start_camera(320, 240).await.unwrap();
        assert_eq!(
            codec,
            Some(rather),
            "written in what the system would rather"
        );
        assert!(phone_a.call().is_some_and(|call| call.camera));

        // The app's writer: about 30 pictures a second, one that stands for itself when asked.
        let writing = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let writer = {
            let (phone, writing) = (phone_a.clone(), writing.clone());
            std::thread::spawn(move || {
                let mut n = 0u32;
                let mut sent = HashMap::new();
                while writing.load(std::sync::atomic::Ordering::Relaxed) {
                    if let Some(ask) = phone.camera_ask() {
                        let whole = ask.whole || n.is_multiple_of(60);
                        let data = match ask.codec {
                            VideoCodec::Vp8 => vp8_picture(n, whole),
                            VideoCodec::H264 => h264_picture(n, whole),
                        };
                        if phone.camera_written(ask.codec, data.clone(), whole, 33) {
                            sent.insert(n, (ask.codec, whole, data));
                        }
                        n += 1;
                    }
                    std::thread::sleep(Duration::from_millis(33));
                }
                sent
            })
        };
        let seen = |phone: &Bridge| {
            phone.call().and_then(|call| {
                call.videos
                    .into_iter()
                    .find(|v| v.user_id == ada.id && !v.screen)
            })
        };
        eventually(&mut told_b, || seen(&phone_b).is_some()).await;
        let video = seen(&phone_b).unwrap();
        assert!(!video.unreadable, "this phone reads what came");

        let mut came = Vec::new();
        let until = std::time::Instant::now() + Duration::from_secs(20);
        while std::time::Instant::now() < until && came.len() < 45 {
            came.extend(
                phone_b
                    .call_pictures()
                    .into_iter()
                    .filter(|p| p.producer_id == video.producer_id),
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        writing.store(false, std::sync::atomic::Ordering::Relaxed);
        let sent = tokio::task::spawn_blocking(move || writer.join().unwrap())
            .await
            .unwrap();
        assert!(
            came.len() >= 45,
            "a second and a half of pictures came: {}",
            came.len()
        );
        assert!(came[0].whole, "the first that came stands for itself");
        let mut matched = 0;
        for picture in &came {
            assert_eq!(picture.codec, rather);
            let n = picture_number(picture.codec, &picture.data).expect("a number inside");
            let (codec, whole, data) = sent.get(&n).expect("a picture that was written");
            assert_eq!(
                (*codec, *whole),
                (picture.codec, picture.whole),
                "picture {n}"
            );
            match picture.codec {
                // VP8 comes back byte for byte.
                VideoCodec::Vp8 => assert_eq!(&picture.data, data, "picture {n}"),
                // H.264 comes back with the same units; a start code may be shorter.
                VideoCodec::H264 => {
                    let units = |d: &[u8]| -> Vec<Vec<u8>> {
                        let mut out = Vec::new();
                        let mut i = 0;
                        let mut begin = None;
                        while i + 3 <= d.len() {
                            if d[i..i + 3] == [0, 0, 1] {
                                if let Some(b) = begin {
                                    let mut end = i;
                                    while end > b && d[end - 1] == 0 {
                                        end -= 1;
                                    }
                                    out.push(d[b..end].to_vec());
                                }
                                begin = Some(i + 3);
                                i += 3;
                            } else {
                                i += 1;
                            }
                        }
                        if let Some(b) = begin {
                            out.push(d[b..].to_vec());
                        }
                        out
                    };
                    assert_eq!(units(&picture.data), units(data), "picture {n}");
                }
            }
            matched += 1;
        }
        assert!(matched >= 45);

        // Turned off, the other sees it go.
        phone_a.stop_camera().await;
        assert!(phone_a.call().is_some_and(|call| !call.camera));
        assert!(phone_a.camera_ask().is_none());
        eventually(&mut told_b, || seen(&phone_b).is_none()).await;
    }

    // The screen is a distinct producer and the consent handle is bound to this exact call.
    let share = phone_a.prepare_screen().expect("joined call");
    assert!(share.ask().is_none(), "preparing must not publish");
    let unused = phone_a.prepare_screen().expect("unused consent");
    assert!(phone_a.start_camera(320, 240).await.unwrap().is_some());
    assert!(share.start(320, 240).await.unwrap());
    assert!(
        !unused.start(320, 240).await.unwrap(),
        "cannot replace an active share"
    );
    assert!(
        phone_a
            .call()
            .is_some_and(|call| call.screen && call.camera)
    );
    let ask = share.ask().unwrap();
    let data = |n| match ask.codec {
        VideoCodec::Vp8 => vp8_picture(n, true),
        VideoCodec::H264 => h264_picture(n, true),
    };
    assert!(!share.written(ask.codec, ask.turn.wrapping_add(1), data(0), true, 33));
    let found = |phone: &Bridge| {
        phone.call().and_then(|call| {
            call.videos
                .into_iter()
                .find(|v| v.user_id == ada.id && v.screen)
        })
    };
    let until = std::time::Instant::now() + Duration::from_secs(20);
    let mut n = 0;
    let mut received = false;
    while std::time::Instant::now() < until {
        assert!(share.written(ask.codec, ask.turn, data(n), true, 33));
        n += 1;
        if let Some(video) = found(&phone_b)
            && phone_b.call_pictures().iter().any(|p| {
                p.producer_id == video.producer_id
                    && p.whole
                    && p.codec == ask.codec
                    && picture_number(p.codec, &p.data).is_some()
            })
        {
            received = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(33)).await;
    }
    assert!(received, "the other phone receives screen pictures");
    share.stop().await;
    assert!(share.ask().is_none());
    assert!(!share.written(ask.codec, ask.turn, data(0), true, 33));
    assert!(
        phone_a
            .call()
            .is_some_and(|call| !call.screen && call.camera)
    );
    eventually(&mut told_b, || found(&phone_b).is_none()).await;
    phone_a.stop_camera().await;
    let stale = phone_a
        .prepare_screen()
        .expect("consent requested before leaving");
    phone_a.leave_call().await;
    phone_a
        .join_call(server.id.clone(), voice.id.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || joined(&phone_a, &ben.id)).await;
    assert!(
        !stale.start(320, 240).await.unwrap(),
        "old consent must not cross calls"
    );
    assert!(phone_a.call().is_some_and(|call| !call.screen));
    phone_a.leave_call().await;
    phone_b.leave_call().await;
    phone_a.set_video_codecs(vec![], vec![]);
    phone_a.sign_out().await.unwrap();
    phone_b.sign_out().await.unwrap();
}

/// How loud each ear is, as the root of the mean square.
fn ears_of(stereo: &[i16]) -> (f64, f64) {
    let (mut left, mut right, mut n) = (0.0, 0.0, 0.0);
    for &[l, r] in stereo.as_chunks::<2>().0 {
        left += f64::from(l).powi(2);
        right += f64::from(r).powi(2);
        n += 1.0;
    }
    ((left / n).sqrt(), (right / n).sqrt())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn in_the_world_a_voice_is_heard_as_near_as_its_speaker_stands() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;
    let server = ada.api.create_server(&ada.token, "Meydan").await.unwrap();
    let voice = ada
        .api
        .create_channel_of_kind(&ada.token, &server.id, "Ses", "voice")
        .await
        .unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();
    let (phone_a, mut told_a) = phone(&base, &Arc::new(Keys::default()));
    let (phone_b, mut told_b) = phone(&base, &Arc::new(Keys::default()));
    phone_a
        .sign_in(ada.name.clone(), ada.password.clone())
        .await
        .unwrap();
    phone_b
        .sign_in(ben.name.clone(), ben.password.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.link() == Link::Online).await;
    eventually(&mut told_b, || phone_b.link() == Link::Online).await;
    for phone in [&phone_a, &phone_b] {
        phone
            .enter_world(server.id.clone(), voice.id.clone())
            .await
            .unwrap();
        phone
            .join_call(server.id.clone(), voice.id.clone())
            .await
            .unwrap();
    }
    eventually(&mut told_a, || phone_a.play().people == 2).await;
    eventually(&mut told_b, || {
        phone_b.play().stage == Stage::World
            && phone_b.call().is_some_and(|call| {
                !call.joining && call.people.iter().any(|p| p.user_id == ada.id)
            })
    })
    .await;

    // Ada says 440 Hz the whole time.
    let speaking = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let mouth = {
        let (phone, speaking) = (phone_a.clone(), speaking.clone());
        std::thread::spawn(move || {
            let mut at = 0u64;
            while speaking.load(std::sync::atomic::Ordering::Relaxed) {
                let frame: Vec<i16> = (0..960)
                    .map(|i| {
                        let t = (at + i) as f64 / 48_000.0;
                        (8_000.0 * (2.0 * std::f64::consts::PI * 440.0 * t).sin()) as i16
                    })
                    .collect();
                at += 960;
                phone.microphone(frame.iter().flat_map(|s| s.to_le_bytes()).collect());
                std::thread::sleep(Duration::from_millis(20));
            }
        })
    };
    // Ben's screen draws the world, which moves the others along, and his speaker plays both ears.
    let listen = |phone: Arc<Bridge>| async move {
        let mut heard = Vec::new();
        let until = std::time::Instant::now() + Duration::from_secs(20);
        while std::time::Instant::now() < until && heard.len() < 2 * 48_000 {
            let _ = phone.picture(320, 180, true);
            let pcm = samples(&phone.speaker_stereo(960));
            if pcm.iter().any(|&s| s.unsigned_abs() > 200) {
                heard.extend(pcm);
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        heard
    };
    let ada_seen = |phone: &Bridge| {
        phone
            .play()
            .others
            .into_iter()
            .find(|p| p.user_id == ada.id)
    };
    let close = listen(phone_b.clone()).await;
    let near = ada_seen(&phone_b).expect("Ada is seen");
    assert!(
        close.len() >= 2 * 48_000,
        "a second of Ada came: {}",
        close.len() / 2
    );
    let (left, right) = ears_of(&close);
    assert!(left + right > 1_500.0, "she is heard: {left:.0} {right:.0}");
    if near.side.abs() >= 30 {
        assert_eq!(
            right > left,
            near.side > 0,
            "heard from her side: {left:.0} {right:.0}, {near:?}"
        );
    }

    // She walks to a portal; Ben's view says how near she is, and his ears agree.
    phone_a.go_to_game("tower-chaos".into(), true);
    after_walking(&mut told_b, || {
        let _ = phone_b.picture(320, 180, true);
        ada_seen(&phone_b).is_some_and(|p| p.heard + 30 <= near.heard)
    })
    .await;
    after_walking(&mut told_a, || phone_a.play().heading.is_none()).await;
    let far = ada_seen(&phone_b).expect("Ada is still seen");
    let away = listen(phone_b.clone()).await;
    let after = ada_seen(&phone_b).expect("Ada is still seen");
    speaking.store(false, std::sync::atomic::Ordering::Relaxed);
    mouth.join().unwrap();
    assert!(
        far.heard.abs_diff(after.heard) <= 2,
        "she stood about still while Ben listened: {far:?} {after:?}"
    );
    let (far_left, far_right) = ears_of(&away);
    let louder = (left + right) / (far_left + far_right);
    // What the view says, from 10 percent steps; the sides of a stereo pair count both ears.
    let expected = |p: &bridge_mobile::WorldPerson| {
        let (gain, pan) = (f64::from(p.heard) / 100.0, f64::from(p.side) / 100.0);
        gain * ((1.0 - pan).min(1.0) + (1.0 + pan).min(1.0))
    };
    let said = expected(&near) / ((expected(&far) + expected(&after)) / 2.0);
    assert!(
        (louder / said - 1.0).abs() < 0.35,
        "as much louder near as the view says: heard {louder:.2}, said {said:.2} ({near:?} → {far:?})"
    );
    if far.side.abs() >= 30 {
        assert_eq!(
            far_right > far_left,
            far.side > 0,
            "heard from her side: {far_left:.0} {far_right:.0}, {far:?}"
        );
    }

    phone_a.leave_call().await;
    phone_b.leave_call().await;
    phone_a.sign_out().await.unwrap();
    phone_b.sign_out().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_and_another_device_write_one_page_together() {
    let base = base();
    let ada = person(&base, "ada").await;
    let ben = person(&base, "ben").await;
    let server = ada.api.create_server(&ada.token, "Sayfa").await.unwrap();
    let channel = ada
        .api
        .create_channel(&ada.token, &server.id, "notlar")
        .await
        .unwrap();
    let code = ada.api.create_invite(&ada.token, &server.id).await.unwrap();
    ben.api.use_invite(&ben.token, &code).await.unwrap();
    let page = ada
        .api
        .page_save(&ada.token, &channel.id, None, "Plan", "Merhaba")
        .await
        .unwrap();

    let (phone_a, mut told_a) = phone(&base, &Arc::new(Keys::default()));
    phone_a
        .sign_in(ada.name.clone(), ada.password.clone())
        .await
        .unwrap();
    eventually(&mut told_a, || phone_a.link() == Link::Online).await;
    let opened = phone_a
        .open_page(channel.id.clone(), page.id.clone())
        .await
        .unwrap();
    assert_eq!(
        (opened.title.as_str(), opened.text.as_str()),
        ("Plan", "Merhaba")
    );
    assert!(opened.may_write);

    // Ben types at the start on another device, as the desktop does, while the phone types at the end.
    let mut desk =
        bridge_net::live_page::LivePage::open(&ben.api, &ben.token, &channel.id, &page.id)
            .await
            .unwrap();
    phone_a
        .edit_page("Merhaba dünya 🌍".into(), Some(16))
        .await
        .unwrap();
    assert!(desk.edit(">> Merhaba"));
    let (sent, _) = desk.flush(&ben.api, &ben.token).await;
    assert_eq!(sent, bridge_net::live_page::LiveStatus::Saved);

    eventually(&mut told_a, || {
        phone_a.page_editing().is_some_and(|v| {
            v.text == ">> Merhaba dünya 🌍" && v.status == PageEditStatus::Saved && v.pending == 0
        })
    })
    .await;
    // The phone's caret stayed after the globe, three further on.
    assert_eq!(phone_a.page_editing().unwrap().caret, Some(19));

    desk.heard(&ben.api, &ben.token, u64::MAX).await.unwrap();
    assert_eq!(desk.text(), ">> Merhaba dünya 🌍");
    let kept = ada
        .api
        .page(&ada.token, &channel.id, &page.id)
        .await
        .unwrap();
    assert_eq!(kept.body, ">> Merhaba dünya 🌍");

    // D10-04-05: Ben's caret, after "Merhaba" on the other device, is shown on the phone by line and column; the
    // phone's own caret reaches the room too.
    desk.tell_caret(&ben.api, &ben.token, Some(desk.anchor(10).as_ref()))
        .await
        .unwrap();
    eventually(&mut told_a, || {
        phone_a.page_editing().is_some_and(|v| {
            v.others
                == [OtherWriter {
                    name: "ben Çağrı".into(),
                    line: 1,
                    column: 11,
                }]
        })
    })
    .await;
    // Text typed before it moves the caret along with its letter.
    assert!(desk.edit("🙂\n>> Merhaba dünya 🌍"));
    // The room says the page changed: the phone, which sent nothing since, takes it in from there.
    let (sent, _) = desk.flush(&ben.api, &ben.token).await;
    assert_eq!(sent, bridge_net::live_page::LiveStatus::Saved);
    eventually(&mut told_a, || {
        phone_a.page_editing().is_some_and(|v| {
            v.text == "🙂\n>> Merhaba dünya 🌍"
                && v.others
                    .first()
                    .is_some_and(|w| (w.line, w.column) == (2, 11))
        })
    })
    .await;
    // The phone's caret is told half a second after it rests: Ben's device reads it from the room as a third device.
    let (phone_c, mut told_c) = phone(&base, &Arc::new(Keys::default()));
    phone_c
        .sign_in(ben.name.clone(), ben.password.clone())
        .await
        .unwrap();
    eventually(&mut told_c, || phone_c.link() == Link::Online).await;
    phone_c
        .open_page(channel.id.clone(), page.id.clone())
        .await
        .unwrap();
    let text = phone_a.page_editing().unwrap().text;
    phone_a.edit_page(text, Some(3)).await.unwrap();
    eventually(&mut told_c, || {
        phone_c.page_editing().is_some_and(|v| {
            v.others
                .iter()
                .any(|w| w.name == "ada Çağrı" && (w.line, w.column) == (2, 1))
        })
    })
    .await;
    desk.tell_caret(&ben.api, &ben.token, None).await.unwrap();
    eventually(&mut told_a, || {
        phone_a.page_editing().is_some_and(|v| v.others.is_empty())
    })
    .await;
    phone_c.close_page().await;
    phone_c.sign_out().await.unwrap();

    // A new title goes after the words; Ben reads it.
    phone_a.retitle_page("Plan 2027".into()).await.unwrap();
    let left = phone_a.close_page().await.unwrap();
    assert_eq!((left.pending, left.status), (0, PageEditStatus::Saved));
    assert!(phone_a.page_editing().is_none());
    let kept = ben
        .api
        .page(&ben.token, &channel.id, &page.id)
        .await
        .unwrap();
    assert_eq!(kept.title, "Plan 2027");
    phone_a.sign_out().await.unwrap();
}
