//! Whole conversations between devices, over a server that only keeps what it is given in order.

use std::collections::HashMap;
use std::sync::Arc;

use bridge_core::crypto::LocalKey;
use bridge_e2ee::files::{open_backup, seal_backup, seal_file};
use bridge_e2ee::{
    Change, Device, DeviceId, Entry, EntryState, Error, Invitation, Outgoing, Payload, Trust,
};
use tempfile::TempDir;

const ROOM: &str = "dm-1";
const PAIR: Option<&[&str]> = Some(&["ada", "bora"]);

/// The delivery service: an ordered log per conversation, one change per epoch, invitations.
#[derive(Default)]
struct Server {
    log: Vec<Vec<u8>>,
    epoch: u64,
    invitations: HashMap<DeviceId, (i64, Vec<u8>)>,
}

impl Server {
    /// Everything a device has to send, as long as it is up to date.
    fn take(&mut self, from: &mut Device) {
        for out in from.outgoing(ROOM).unwrap() {
            assert!(self.put(out), "sent for an old epoch");
        }
    }

    fn put(&mut self, out: Outgoing) -> bool {
        match out {
            Outgoing::Change {
                epoch,
                bytes,
                welcome,
                welcomed,
                ..
            } => {
                if epoch != self.epoch {
                    return false;
                }
                self.log.push(bytes);
                self.epoch += 1;
                for id in welcomed {
                    let at = self.log.len() as i64;
                    self.invitations.insert(id, (at, welcome.clone().unwrap()));
                }
            }
            Outgoing::Message { epoch, bytes, .. } => {
                if epoch != self.epoch {
                    return false;
                }
                self.log.push(bytes);
            }
        }
        true
    }

    /// Give a device all it has not had. Returns whether a change of its own was superseded.
    fn give(&self, to: &mut Device) -> bool {
        let mut position = to.conversation(ROOM).unwrap().unwrap().position;
        let mut superseded = false;
        while let Some(bytes) = self.log.get(position as usize) {
            position += 1;
            superseded |= to
                .receive(ROOM, position, position * 1000, bytes)
                .unwrap()
                .superseded;
        }
        superseded
    }
}

struct Home {
    dir: TempDir,
    key: Arc<LocalKey>,
    user: &'static str,
}

impl Home {
    fn new(user: &'static str) -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
            key: Arc::new(LocalKey::generate()),
            user,
        }
    }
    fn open(&self) -> Device {
        Device::open(
            &self.dir.path().join("e2ee.db"),
            self.key.clone(),
            self.user,
        )
        .unwrap()
    }
    fn raw(&self) -> Vec<u8> {
        std::fs::read(self.dir.path().join("e2ee.db")).unwrap()
    }
}

fn package(of: &mut Device) -> (DeviceId, Vec<u8>) {
    (of.id().clone(), of.key_packages(1).unwrap().remove(0))
}

fn add(server: &mut Server, by: &mut Device, who: &mut Device, people: Option<&[&str]>) {
    let packages = [package(who)];
    by.plan(ROOM, &packages, &[]).unwrap();
    server.take(by);
    server.give(by);
    join(server, who, people).unwrap();
}

fn join(server: &Server, who: &mut Device, people: Option<&[&str]>) -> bridge_e2ee::Result<()> {
    let (position, bytes) = &server.invitations[who.id()];
    who.join(
        ROOM,
        people,
        Invitation {
            position: *position,
            at: 1,
            bytes,
        },
    )
    .map(drop)
}

fn said(device: &Device) -> Vec<String> {
    device
        .entries(ROOM, None, 1000)
        .unwrap()
        .into_iter()
        .filter_map(|(_, entry)| match entry.state {
            EntryState::Said { text, .. } => Some(text),
            EntryState::Unreadable => Some("?".into()),
            EntryState::Deleted => Some("-".into()),
            EntryState::Members { .. } => None,
        })
        .collect()
}

fn pair() -> (Server, Home, Device, Home, Device) {
    pair_of(["ada", "bora"])
}

fn pair_of(names: [&'static str; 2]) -> (Server, Home, Device, Home, Device) {
    let (ada_home, bora_home) = (Home::new(names[0]), Home::new(names[1]));
    let (mut ada, mut bora) = (ada_home.open(), bora_home.open());
    let mut server = Server::default();
    ada.begin(ROOM, Some(&names)).unwrap();
    add(&mut server, &mut ada, &mut bora, Some(&names));
    (server, ada_home, ada, bora_home, bora)
}

fn contains(all: &[u8], part: &[u8]) -> bool {
    all.windows(part.len()).any(|w| w == part)
}

#[test]
fn two_people_talk_and_the_server_reads_nothing() {
    // Names that nothing random can spell: the id of a conversation is public and hexadecimal, and one in
    // 140 of them has "ada" in it.
    const NAMES: [&str; 2] = ["ada-lovelace-1815", "bora-yildiz-1990"];
    let (mut server, home, mut ada, _b, mut bora) = pair_of(NAMES);
    ada.send(ROOM, Payload::text("gizli bir söz")).unwrap();
    server.take(&mut ada);
    server.give(&mut bora);
    bora.send(ROOM, Payload::text("anladım")).unwrap();
    server.take(&mut bora);
    server.give(&mut ada);
    server.give(&mut bora);
    for device in [&ada, &bora] {
        assert_eq!(said(device), ["gizli bir söz", "anladım"]);
    }
    for part in [
        "gizli", "anlad", "kind", "lovelace", "bora-", NAMES[0], NAMES[1],
    ] {
        let seen = server.log.iter().any(|m| contains(m, part.as_bytes()));
        // The names stand in the first message only if it were not encrypted; it is.
        assert!(!seen, "{part} is readable on the server");
    }
    // Nor does the disk show it, not even that it is about these people.
    drop(ada);
    for part in ["gizli", "lovelace", "bora-", ROOM, "SignatureKeyPair"] {
        assert!(!contains(&home.raw(), part.as_bytes()), "{part}");
    }
    assert!(ada_waits_for_nothing(&home));
}

fn ada_waits_for_nothing(home: &Home) -> bool {
    home.open().waiting(ROOM).unwrap().is_empty()
}

#[test]
fn lengths_are_rounded_up() {
    let (mut server, _a, mut ada, _b, _bora) = pair();
    for text in ["a", "a somewhat longer text"] {
        ada.send(ROOM, Payload::text(text)).unwrap();
        server.take(&mut ada);
        server.give(&mut ada);
    }
    let [.., one, two] = &server.log[..] else {
        panic!()
    };
    assert_eq!(one.len(), two.len());
}

#[test]
fn a_killed_client_goes_on_where_it_was() {
    let (mut server, ada_home, mut ada, bora_home, mut bora) = pair();
    // Written without a connection, and killed before anything was sent.
    ada.send(ROOM, Payload::text("bir")).unwrap();
    ada.send(ROOM, Payload::text("iki")).unwrap();
    let before = ada.outgoing(ROOM).unwrap();
    drop(ada);
    let mut ada = ada_home.open();
    assert_eq!(ada.waiting(ROOM).unwrap().len(), 2);
    assert_eq!(ada.outgoing(ROOM).unwrap(), before, "the same bytes again");
    server.take(&mut ada);
    // Killed after the server had it and before its answer came.
    drop(ada);
    let mut ada = ada_home.open();
    server.give(&mut ada);
    server.give(&mut bora);
    drop(bora);
    let mut bora = bora_home.open();
    // The same again changes nothing.
    let again = bora.receive(ROOM, 2, 0, &server.log[1]).unwrap();
    assert!(again.entries.is_empty());
    assert_eq!(said(&ada), ["bir", "iki"]);
    assert_eq!(said(&bora), ["bir", "iki"]);
    assert!(ada.waiting(ROOM).unwrap().is_empty());
}

#[test]
fn a_store_is_open_once_and_only_with_its_key() {
    let home = Home::new("ada");
    let device = home.open();
    let path = home.dir.path().join("e2ee.db");
    assert!(matches!(
        Device::open(&path, home.key.clone(), "ada"),
        Err(Error::Store(_))
    ));
    drop(device);
    assert!(Device::open(&path, Arc::new(LocalKey::generate()), "ada").is_err());
    assert!(Device::open(&path, home.key.clone(), "bora").is_err());
    home.open();
}

#[test]
fn keys_that_were_used_are_gone() {
    let (mut server, _a, mut ada, bora_home, mut bora) = pair();
    ada.send(ROOM, Payload::text("eski")).unwrap();
    server.take(&mut ada);
    server.give(&mut ada);
    server.give(&mut bora);
    // Somebody copies everything Bora's device has, and removes the line itself.
    let copy = Home {
        dir: tempfile::tempdir().unwrap(),
        key: bora_home.key.clone(),
        user: "bora",
    };
    drop(bora);
    std::fs::write(copy.dir.path().join("e2ee.db"), bora_home.raw()).unwrap();
    let mut thief = copy.open();
    // Forward secrecy: what was read before cannot be decrypted with what is there now. The
    // position is behind it, so ask the protocol for it under a new one.
    let mut bora = bora_home.open();
    let next = server.log.len() as i64 + 1;
    let old = thief.receive(ROOM, next, 0, &server.log[1]).unwrap();
    assert_eq!(old.entries[0].1.state, EntryState::Unreadable);

    // Healing: once Bora has replaced the keys, the copy reads nothing further.
    let copy = Home {
        dir: tempfile::tempdir().unwrap(),
        key: bora_home.key.clone(),
        user: "bora",
    };
    drop(bora);
    std::fs::write(copy.dir.path().join("e2ee.db"), bora_home.raw()).unwrap();
    let mut thief = copy.open();
    bora = bora_home.open();
    assert!(bora.wants_refresh(ROOM, 5).unwrap());
    bora.plan(ROOM, &[], &[]).unwrap();
    server.take(&mut bora);
    server.give(&mut bora);
    assert!(!bora.wants_refresh(ROOM, 5).unwrap());
    server.give(&mut ada);
    ada.send(ROOM, Payload::text("yeni")).unwrap();
    server.take(&mut ada);
    server.give(&mut bora);
    assert_eq!(said(&bora), ["eski", "yeni"]);
    let mut position = thief.conversation(ROOM).unwrap().unwrap().position;
    let mut stopped = false;
    for bytes in &server.log[position as usize..] {
        position += 1;
        stopped |= thief.receive(ROOM, position, 0, bytes).is_err();
    }
    assert!(stopped);
    assert_eq!(said(&thief), ["eski", "?"]);
}

#[test]
fn a_further_device_comes_from_its_owner_only() {
    let (mut server, _a, mut ada, _b, mut bora) = pair();
    let phone_home = Home::new("bora");
    let mut phone = phone_home.open();
    // Ada's client refuses to do it even if told to by the server.
    let packages = [package(&mut phone)];
    assert!(matches!(
        ada.plan(ROOM, &packages, &[]),
        Err(Error::Refused(_))
    ));
    // Bora compares the code on the phone with the one of the package, then lets it in.
    assert_eq!(
        bora.code_in(phone.id(), &packages[0].1).unwrap(),
        phone.device_code()
    );
    ada.send(ROOM, Payload::text("önce")).unwrap();
    server.take(&mut ada);
    server.give(&mut ada);
    server.give(&mut bora);
    add(&mut server, &mut bora, &mut phone, PAIR);
    server.give(&mut ada);
    assert_eq!(ada.trust(ROOM, "bora").unwrap(), Trust::Unverified);
    ada.send(ROOM, Payload::text("sonra")).unwrap();
    server.take(&mut ada);
    for device in [&mut ada, &mut bora, &mut phone] {
        server.give(device);
    }
    assert_eq!(said(&ada), ["önce", "sonra"]);
    assert_eq!(said(&bora), ["önce", "sonra"]);
    // A new device starts where it came in.
    assert_eq!(said(&phone), ["sonra"]);
    let (_, last) = ada
        .entries(ROOM, None, 100)
        .unwrap()
        .into_iter()
        .rfind(|(_, e)| matches!(e.state, EntryState::Members { .. }))
        .unwrap();
    assert_eq!(
        last.state,
        EntryState::Members {
            changes: vec![Change::Added {
                device: phone.id().clone(),
                by: bora.id().clone()
            }]
        }
    );
}

#[test]
fn a_removed_device_reads_nothing_more() {
    let (mut server, _a, mut ada, _b, mut bora) = pair();
    let phone_home = Home::new("bora");
    let mut phone = phone_home.open();
    add(&mut server, &mut bora, &mut phone, PAIR);
    server.give(&mut ada);
    let lost = phone.id().clone();
    bora.plan(ROOM, &[], &[lost]).unwrap();
    server.take(&mut bora);
    for device in [&mut ada, &mut bora, &mut phone] {
        server.give(device);
    }
    assert!(phone.conversation(ROOM).unwrap().unwrap().left);
    ada.send(ROOM, Payload::text("telefonsuz")).unwrap();
    server.take(&mut ada);
    server.give(&mut bora);
    assert_eq!(said(&bora), ["telefonsuz"]);
    let position = server.log.len() as i64;
    assert!(matches!(
        phone.receive(ROOM, position, 0, &server.log[position as usize - 1]),
        Err(Error::Unavailable(_))
    ));
    assert!(phone.send(ROOM, Payload::text("x")).is_err());
    assert!(said(&phone).is_empty());
}

#[test]
fn a_key_nobody_vouched_for_is_noticed_and_stops_sending() {
    let (mut server, _a, mut ada, _b, mut bora) = pair();
    // The codes are the same on both sides.
    let code = ada.safety_code(ROOM, "bora").unwrap();
    assert_eq!(code, bora.safety_code(ROOM, "ada").unwrap());
    assert_eq!(code.split(' ').count(), 12);
    assert_eq!(ada.trust(ROOM, "bora").unwrap(), Trust::Unverified);
    assert!(ada.verify(ROOM, "bora", "00000").is_err());
    ada.verify(ROOM, "bora", &code).unwrap();
    assert_eq!(ada.trust(ROOM, "bora").unwrap(), Trust::Verified);

    // A second device let in by the verified one stays verified, with another code.
    let phone_home = Home::new("bora");
    let mut phone = phone_home.open();
    add(&mut server, &mut bora, &mut phone, PAIR);
    server.give(&mut ada);
    assert_eq!(ada.trust(ROOM, "bora").unwrap(), Trust::Verified);
    assert_ne!(ada.safety_code(ROOM, "bora").unwrap(), code);
    assert_eq!(
        ada.safety_code(ROOM, "bora").unwrap(),
        phone.safety_code(ROOM, "ada").unwrap()
    );

    // Bora lost everything. Ada takes the old devices out and a new one in, knowingly.
    let new_home = Home::new("bora");
    let mut new = new_home.open();
    let packages = [package(&mut new)];
    let old = [bora.id().clone(), phone.id().clone()];
    ada.plan(ROOM, &packages, &old).unwrap();
    server.take(&mut ada);
    server.give(&mut ada);
    join(&server, &mut new, PAIR).unwrap();
    assert_eq!(ada.trust(ROOM, "bora").unwrap(), Trust::Changed);
    assert!(matches!(
        ada.send(ROOM, Payload::text("kimsin")),
        Err(Error::Refused(_))
    ));
    let code = ada.safety_code(ROOM, "bora").unwrap();
    ada.accept(ROOM, "bora", &code).unwrap();
    assert_eq!(ada.trust(ROOM, "bora").unwrap(), Trust::Unverified);
    ada.send(ROOM, Payload::text("merhaba yine")).unwrap();
    server.take(&mut ada);
    server.give(&mut new);
    assert_eq!(said(&new), ["merhaba yine"]);
}

#[test]
fn a_stranger_cannot_be_put_into_a_closed_conversation() {
    let (_server, _a, mut ada, _b, _bora) = pair();
    let home = Home::new("eve");
    let mut eve = home.open();
    let packages = [package(&mut eve)];
    assert!(matches!(
        ada.plan(ROOM, &packages, &[]),
        Err(Error::Refused(_))
    ));
    // A package under another name is refused as well.
    let wrong = [(
        DeviceId::new("bora", "other").unwrap(),
        packages[0].1.clone(),
    )];
    assert!(matches!(
        ada.plan(ROOM, &wrong, &[]),
        Err(Error::Refused(_))
    ));

    // An open conversation offered as one with Bora only.
    let mut server = Server::default();
    eve.begin(ROOM, None).unwrap();
    let home = Home::new("bora");
    let mut bora = home.open();
    let packages = [package(&mut bora)];
    eve.plan(ROOM, &packages, &[]).unwrap();
    server.take(&mut eve);
    assert!(join(&server, &mut bora, PAIR).is_err());
    assert!(bora.conversation(ROOM).unwrap().is_none());
}

#[test]
fn what_breaks_the_rules_is_not_followed_even_if_it_is_in_order() {
    // The same conversation, but Eve's client does not know it is closed: it stands in for a
    // client that was altered.
    let (ada_home, eve_home) = (Home::new("ada"), Home::new("eve"));
    let (mut ada, mut eve) = (ada_home.open(), eve_home.open());
    let mut server = Server::default();
    ada.begin(ROOM, Some(&["ada", "eve"])).unwrap();
    let packages = [package(&mut eve)];
    ada.plan(ROOM, &packages, &[]).unwrap();
    server.take(&mut ada);
    server.give(&mut ada);
    join(&server, &mut eve, None).unwrap();

    let home = Home::new("mallory");
    let mut mallory = home.open();
    let packages = [package(&mut mallory)];
    eve.plan(ROOM, &packages, &[]).unwrap();
    server.take(&mut eve);
    let position = server.log.len() as i64;
    assert!(matches!(
        ada.receive(ROOM, position, 0, server.log.last().unwrap()),
        Err(Error::Refused(_))
    ));
    let state = ada.conversation(ROOM).unwrap().unwrap();
    assert!(state.stopped.is_some());
    assert_eq!(state.members.len(), 2, "Mallory is not in it for Ada");
    assert!(ada.send(ROOM, Payload::text("x")).is_err());
    // It stays so after a restart.
    drop(ada);
    assert!(ada_home.open().send(ROOM, Payload::text("x")).is_err());
}

#[test]
fn of_two_changes_at_once_one_gets_through() {
    let (mut server, _a, mut ada, _b, mut bora) = pair();
    let homes = [Home::new("ada"), Home::new("bora")];
    let (mut ada2, mut bora2) = (homes[0].open(), homes[1].open());
    let (for_ada, for_bora) = ([package(&mut ada2)], [package(&mut bora2)]);
    ada.plan(ROOM, &for_ada, &[]).unwrap();
    bora.plan(ROOM, &for_bora, &[]).unwrap();
    // Bora writes something while the change is on its way: it waits for it.
    bora.send(ROOM, Payload::text("bu arada")).unwrap();
    let late = bora.outgoing(ROOM).unwrap();
    assert!(matches!(late[..], [Outgoing::Change { .. }]));
    server.take(&mut ada);
    assert!(!server.put(late.into_iter().next().unwrap()));
    assert!(server.give(&mut bora), "told that it did not get through");
    server.give(&mut ada);
    bora.plan(ROOM, &for_bora, &[]).unwrap();
    server.take(&mut bora);
    server.give(&mut bora);
    server.take(&mut bora);
    join(&server, &mut ada2, PAIR).unwrap();
    join(&server, &mut bora2, PAIR).unwrap();
    for device in [&mut ada, &mut bora, &mut ada2, &mut bora2] {
        server.give(device);
        assert_eq!(said(device), ["bu arada"]);
        assert_eq!(device.conversation(ROOM).unwrap().unwrap().members.len(), 4);
    }
}

#[test]
fn a_message_that_came_too_late_is_encrypted_anew() {
    let (mut server, _a, mut ada, _b, mut bora) = pair();
    ada.send(ROOM, Payload::text("geç")).unwrap();
    let old = ada.outgoing(ROOM).unwrap().remove(0);
    bora.plan(ROOM, &[], &[]).unwrap();
    server.take(&mut bora);
    server.give(&mut bora);
    assert!(!server.put(old.clone()));
    server.give(&mut ada);
    let new = ada.outgoing(ROOM).unwrap().remove(0);
    let (
        Outgoing::Message {
            id: a, bytes: x, ..
        },
        Outgoing::Message {
            id: b, bytes: y, ..
        },
    ) = (&old, &new)
    else {
        panic!()
    };
    assert_eq!(a, b, "it is the same message");
    assert_ne!(x, y);
    server.take(&mut ada);
    server.give(&mut ada);
    server.give(&mut bora);
    assert_eq!(said(&ada), ["geç"]);
    assert_eq!(said(&bora), ["geç"]);
}

#[test]
fn altered_and_missing_messages_are_told() {
    let (mut server, _a, mut ada, _b, mut bora) = pair();
    for text in ["bir", "iki", "üç"] {
        ada.send(ROOM, Payload::text(text)).unwrap();
        server.take(&mut ada);
        server.give(&mut ada);
    }
    // One was altered on the way: it is shown as unreadable and the rest goes on.
    let last = server.log[1].len() - 1;
    server.log[1][last] ^= 1;
    assert!(matches!(
        bora.receive(ROOM, 3, 0, &server.log[2]),
        Err(Error::Refused(_))
    ));
    assert!(bora.conversation(ROOM).unwrap().unwrap().stopped.is_none());
    server.give(&mut bora);
    assert_eq!(said(&bora), ["?", "iki", "üç"]);
    // Noise is no message either.
    server.log.push(b"noise".to_vec());
    server.give(&mut bora);
    assert_eq!(said(&bora), ["?", "iki", "üç", "?"]);
}

#[test]
fn a_change_the_server_hides_stops_the_conversation() {
    let (mut server, _a, mut ada, _b, mut bora) = pair();
    ada.plan(ROOM, &[], &[]).unwrap();
    server.take(&mut ada);
    server.give(&mut ada);
    ada.send(ROOM, Payload::text("sonra")).unwrap();
    server.take(&mut ada);
    // Only what came after it is passed on, under its place.
    let error = bora.receive(ROOM, 2, 0, &server.log[2]).unwrap_err();
    assert!(matches!(error, Error::Refused(_)));
    assert!(bora.conversation(ROOM).unwrap().unwrap().stopped.is_some());
}

#[test]
fn only_ones_own_words_are_edited_or_taken_back() {
    let (mut server, _a, mut ada, _b, mut bora) = pair();
    let id = ada.send(ROOM, Payload::text("yanlis")).unwrap();
    server.take(&mut ada);
    server.give(&mut ada);
    server.give(&mut bora);
    let edit = |text: &str| Payload::Edit {
        target: id.clone(),
        text: text.into(),
    };
    bora.send(ROOM, edit("uydurma")).unwrap();
    server.take(&mut bora);
    server.give(&mut bora);
    server.give(&mut ada);
    assert_eq!(said(&ada), ["yanlis"]);
    ada.send(ROOM, edit("doğru")).unwrap();
    server.take(&mut ada);
    server.give(&mut ada);
    server.give(&mut bora);
    assert_eq!(said(&bora), ["doğru"]);
    ada.send(ROOM, Payload::Delete { target: id }).unwrap();
    server.take(&mut ada);
    server.give(&mut ada);
    server.give(&mut bora);
    assert_eq!(said(&ada), ["-"]);
    assert_eq!(said(&bora), ["-"]);
}

#[test]
fn a_group_of_several_people() {
    let homes = ["ada", "bora", "cem", "dila"].map(Home::new);
    let mut all: Vec<Device> = homes.iter().map(Home::open).collect();
    let mut server = Server::default();
    all[0].begin(ROOM, None).unwrap();
    let packages: Vec<_> = all[1..].iter_mut().map(package).collect();
    all[0].plan(ROOM, &packages, &[]).unwrap();
    server.take(&mut all[0]);
    server.give(&mut all[0]);
    for device in &mut all[1..] {
        join(&server, device, None).unwrap();
    }
    for i in 0..4 {
        all[i]
            .send(ROOM, Payload::text(format!("ben {i}")))
            .unwrap();
        let (one, server) = (&mut all[i], &mut server);
        server.take(one);
        for device in &mut all {
            server.give(device);
        }
    }
    for device in &all {
        assert_eq!(said(device), ["ben 0", "ben 1", "ben 2", "ben 3"]);
        assert_eq!(
            device.members_mark(ROOM).unwrap(),
            all[0].members_mark(ROOM).unwrap()
        );
    }
}

#[test]
fn files_and_backups_open_with_their_key_alone() {
    let (mut server, _a, mut ada, _b, mut bora) = pair();
    let plain = vec![7u8; 5000];
    let (sealed, mut key) = seal_file("rapor.pdf", "application/pdf", &plain).unwrap();
    assert!(!contains(&sealed, &plain[..64]) && !contains(&sealed, b"rapor"));
    let with = |files| Payload::Text {
        text: "ek".into(),
        reply_to: None,
        files,
    };
    // Without what the server calls it, or with an address of one's own choice, it goes nowhere.
    assert!(ada.send(ROOM, with(vec![key.clone()])).is_err());
    key.id = "../uploads/other-file-0123456789".into();
    assert!(ada.send(ROOM, with(vec![key.clone()])).is_err());
    key.id = "0123456789abcdef".repeat(2);
    assert!(
        ada.send(ROOM, with(vec![key.clone(), key.clone()]))
            .is_err()
    );
    ada.send(ROOM, with(vec![key.clone()])).unwrap();
    server.take(&mut ada);
    server.give(&mut bora);
    let entries = bora.entries(ROOM, None, 100).unwrap();
    let EntryState::Said { files, .. } = &entries.last().unwrap().1.state else {
        panic!()
    };
    assert_eq!(files[0].open(&sealed).unwrap(), plain);
    let mut altered = sealed.clone();
    altered[40] ^= 1;
    assert!(files[0].open(&altered).is_err());
    assert!(!format!("{files:?}").contains("rapor"));

    let (backup, recovery) = seal_backup("bora", vec![(ROOM.into(), entries.clone())]).unwrap();
    assert!(
        open_backup("bora", &backup, &recovery.replace('A', "B")).is_err()
            || !recovery.contains('A')
    );
    assert!(open_backup("ada", &backup, &recovery).is_err());
    let opened = open_backup("bora", &backup, &recovery.to_lowercase()).unwrap();
    let home = Home::new("bora");
    let mut new = home.open();
    let lines: &[(i64, Entry)] = &opened[0].1;
    assert_eq!(new.restore(ROOM, lines).unwrap(), entries.len());
    assert_eq!(new.restore(ROOM, lines).unwrap(), 0, "nothing twice");
    assert_eq!(said(&new), ["ek"]);
    // The past does not make it a member.
    assert!(new.conversation(ROOM).unwrap().is_none());
}

#[test]
fn an_invitation_does_not_replace_what_is_going_on() {
    let (_server, _a, mut ada, _b, mut bora) = pair();
    let packages = [package(&mut bora)];
    let home = Home::new("ada");
    let mut other = home.open();
    other.begin(ROOM, PAIR).unwrap();
    let mut second = Server::default();
    other.plan(ROOM, &packages, &[]).unwrap();
    second.take(&mut other);
    assert!(join(&second, &mut bora, PAIR).is_err());
    assert!(ada.begin(ROOM, PAIR).is_err());
    let mark = ada.members_mark(ROOM).unwrap();
    assert_eq!(bora.members_mark(ROOM).unwrap(), mark);
    // The one who lost the race for the first change lets go of theirs and joins.
    other.abandon(ROOM).unwrap();
    assert!(other.conversation(ROOM).unwrap().is_none());
}
