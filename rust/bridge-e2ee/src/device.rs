//! One device of one account: its conversations, what it sends and what it takes in.

use std::collections::{BTreeMap, BTreeSet};
#[cfg(feature = "sqlite")]
use std::path::Path;
use std::sync::Arc;

use bridge_core::crypto::LocalKey;
use openmls::prelude::tls_codec::Deserialize as _;
use openmls::prelude::*;
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::{MemoryStorage, RustCrypto};
use openmls_traits::OpenMlsProvider;
use openmls_traits::random::OpenMlsRand;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::files::FileKey;
use crate::identity::{digits, key_set};
use crate::store::{Store, Write};
use crate::{DeviceId, Error, Result, valid_id};

const SUITE: Ciphersuite = Ciphersuite::MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519;
/// Messages are filled up to a multiple of this, so that their length says less.
const PADDING: usize = 128;
/// The longest text of one message, in bytes.
pub const MAX_TEXT: usize = 64 * 1024;
/// After so much of its own, a device replaces its keys.
const REFRESH_AFTER_MESSAGES: u32 = 200;
const REFRESH_AFTER_MS: i64 = 7 * 24 * 60 * 60 * 1000;

fn mls(error: impl std::fmt::Debug) -> Error {
    // The kinds of OpenMLS errors name a rule, never content.
    Error::Mls(format!("{error:?}").chars().take(200).collect())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn mark(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

#[derive(Default)]
struct Provider {
    crypto: RustCrypto,
    storage: MemoryStorage,
}

impl OpenMlsProvider for Provider {
    type CryptoProvider = RustCrypto;
    type RandProvider = RustCrypto;
    type StorageProvider = MemoryStorage;

    fn storage(&self) -> &MemoryStorage {
        &self.storage
    }
    fn crypto(&self) -> &RustCrypto {
        &self.crypto
    }
    fn rand(&self) -> &RustCrypto {
        &self.crypto
    }
}

/// What a message says. It exists only inside the encryption and in the sealed store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Payload {
    Text {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reply_to: Option<String>,
        /// Files that were encrypted before they were uploaded, with their keys.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        files: Vec<FileKey>,
    },
    /// Replaces the text of one's own message.
    Edit { target: String, text: String },
    /// Takes back one's own message.
    Delete { target: String },
}

impl Payload {
    pub fn text(text: impl Into<String>) -> Self {
        Self::Text {
            text: text.into(),
            reply_to: None,
            files: vec![],
        }
    }

    fn check(&self) -> Result<()> {
        let (text, id) = match self {
            Self::Text { text, reply_to, .. } => (text.as_str(), reply_to.as_deref()),
            Self::Edit { target, text } => (text.as_str(), Some(target.as_str())),
            Self::Delete { target } => ("", Some(target.as_str())),
        };
        let files = match self {
            Self::Text { files, .. } => &files[..],
            _ => &[],
        };
        // One file each: a second one would be there and not be seen.
        let wrong = files.len() > 1 || !files.iter().all(FileKey::has_good_shape);
        if text.len() > MAX_TEXT || id.is_some_and(|id| !valid_id(id)) || wrong {
            return Err(Error::Refused("a message that is too long or misshapen"));
        }
        Ok(())
    }
}

#[derive(Serialize, Deserialize)]
struct Envelope {
    v: u32,
    id: String,
    payload: Payload,
}

/// Something that happened to the members of a conversation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "what", rename_all = "lowercase")]
pub enum Change {
    Added { device: DeviceId, by: DeviceId },
    Removed { device: DeviceId, by: DeviceId },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum EntryState {
    Said {
        text: String,
        #[serde(default)]
        reply_to: Option<String>,
        #[serde(default)]
        files: Vec<FileKey>,
        #[serde(default)]
        edited: bool,
    },
    Deleted,
    /// Something was here that this device cannot read. It is shown, never passed over.
    Unreadable,
    Members {
        changes: Vec<Change>,
    },
}

/// One line of a conversation as this device keeps it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entry {
    pub id: String,
    pub sender: Option<DeviceId>,
    /// When the server says it came, in milliseconds. The server can be wrong about it.
    pub at: i64,
    #[serde(flatten)]
    pub state: EntryState,
}

/// How far the keys of a person in a conversation can be relied on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trust {
    /// The codes were compared, and every device since was added by one that was compared.
    Verified,
    /// Nobody compared codes; the keys are the ones that were there from the start.
    Unverified,
    /// There is a key that no known device of this person vouched for. Nothing is sent until the
    /// user has decided.
    Changed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
enum Standing {
    First,
    Verified,
    Changed,
}

/// What is known of one person's devices.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct Person {
    devices: BTreeMap<String, (String, Standing)>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Waiting {
    id: String,
    payload: Payload,
    epoch: u64,
    bytes: Vec<u8>,
    /// Every form it was encrypted in; whichever of them the server took is this message.
    marks: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Planned {
    epoch: u64,
    bytes: Vec<u8>,
    welcome: Option<Vec<u8>>,
    welcomed: Vec<DeviceId>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Room {
    group: String,
    /// The only people who may ever be in it; `None` for a group that takes further people.
    people: Option<BTreeSet<String>>,
    /// The last message of the server's order that was handled.
    position: i64,
    planned: Option<Planned>,
    waiting: Vec<Waiting>,
    stopped: Option<String>,
    left: bool,
    /// Since this device last replaced its keys.
    sent: u32,
    refreshed: Option<i64>,
}

/// Something for the server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outgoing {
    /// A change of the members. The server lets one through for each epoch.
    Change {
        /// The same as long as it is the same change, so that the server takes it once.
        id: String,
        epoch: u64,
        bytes: Vec<u8>,
        welcome: Option<Vec<u8>>,
        welcomed: Vec<DeviceId>,
    },
    Message {
        id: String,
        epoch: u64,
        bytes: Vec<u8>,
    },
}

/// What came of one message of the server's order.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Received {
    /// New or altered lines, with their positions.
    pub entries: Vec<(i64, Entry)>,
    /// A change of one's own did not get through, and is to be made again if still wanted.
    pub superseded: bool,
}

/// An invitation the server kept for this device.
#[derive(Debug, Clone, Copy)]
pub struct Invitation<'a> {
    /// The position of the change that added this device.
    pub position: i64,
    pub at: i64,
    pub bytes: &'a [u8],
}

/// How a conversation stands on this device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Conversation {
    pub group: String,
    pub epoch: u64,
    pub position: i64,
    pub members: Vec<DeviceId>,
    pub planned: bool,
    /// Why nothing more is taken in or sent, if so.
    pub stopped: Option<String>,
    /// This device was removed.
    pub left: bool,
}

#[derive(Serialize, Deserialize)]
struct Own {
    id: DeviceId,
    public: Vec<u8>,
}

#[derive(Clone)]
struct Seat {
    index: LeafNodeIndex,
    id: DeviceId,
    key: Vec<u8>,
}

pub struct Device {
    own: Own,
    signer: SignatureKeyPair,
    provider: Provider,
    store: Store,
}

impl std::fmt::Debug for Device {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Device")
            .field("id", &self.own.id)
            .finish_non_exhaustive()
    }
}

/// Where a message stands in the server's order.
#[derive(Clone, Copy)]
struct Place<'a> {
    conversation: &'a str,
    position: i64,
    at: i64,
}

fn room_key(conversation: &str) -> String {
    format!("room:{conversation}")
}
fn person_key(user: &str) -> String {
    format!("person:{user}")
}
fn message_key(conversation: &str, user: &str, id: &str) -> String {
    format!("message:{conversation}:{user}:{id}")
}

fn join_config() -> MlsGroupJoinConfig {
    MlsGroupJoinConfig::builder()
        .wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
        .padding_size(PADDING)
        // The server's order leaves nothing of an epoch behind its end.
        .max_past_epochs(0)
        .sender_ratchet_configuration(SenderRatchetConfiguration::new(32, 1000))
        .use_ratchet_tree_extension(true)
        .build()
}

fn seats(members: impl Iterator<Item = Member>) -> Result<Vec<Seat>> {
    members
        .map(|m| {
            Ok(Seat {
                index: m.index,
                id: DeviceId::of(&m.credential)?,
                key: m.signature_key,
            })
        })
        .collect()
}

/// Who is in the conversation after a change, or why the change must not be.
///
/// The server hands out key packages and carries the changes, so this is what keeps it from
/// putting a device of its own into a conversation: devices of a person who is in it come only
/// from that person.
fn after(
    before: &[Seat],
    by: &DeviceId,
    removed: &[LeafNodeIndex],
    added: &[(DeviceId, Vec<u8>)],
    people: Option<&BTreeSet<String>>,
) -> Result<BTreeSet<DeviceId>> {
    let rest: Vec<&DeviceId> = before
        .iter()
        .filter(|seat| !removed.contains(&seat.index))
        .map(|seat| &seat.id)
        .collect();
    let mut all: BTreeSet<DeviceId> = rest.iter().map(|id| (*id).clone()).collect();
    for (id, _) in added {
        if id.user != by.user && rest.iter().any(|other| other.user == id.user) {
            return Err(Error::Refused(
                "a device was added for a person by somebody else",
            ));
        }
        if !all.insert(id.clone()) {
            return Err(Error::Refused("a device was added twice"));
        }
    }
    if people.is_some_and(|people| all.iter().any(|id| !people.contains(&id.user))) {
        return Err(Error::Refused(
            "a stranger was added to a closed conversation",
        ));
    }
    Ok(all)
}

impl Device {
    /// The device kept at `path`, made if there is none. One process has it at a time: two that
    /// go on from the same state would use the same keys twice.
    #[cfg(feature = "sqlite")]
    pub fn open(path: &Path, key: Arc<LocalKey>, user: &str) -> Result<Self> {
        Self::open_with(Box::new(crate::SqliteRows::open(path)?), key, user)
    }

    /// The same, with the rows kept somewhere else: in a browser, by its page ([`crate::MemoryRows`]).
    pub fn open_with(rows: Box<dyn crate::Rows>, key: Arc<LocalKey>, user: &str) -> Result<Self> {
        let (mut store, storage) = Store::open(rows, key, user)?;
        let provider = Provider {
            crypto: RustCrypto::default(),
            storage,
        };
        let scheme = SUITE.signature_algorithm();
        if let Some(own) = store.record::<Own>("own")? {
            if own.id.user != user {
                return Err(Error::Refused("the store of another account"));
            }
            let signer = SignatureKeyPair::read(provider.storage(), &own.public, scheme)
                .ok_or_else(|| Error::Store("the key of this device is missing".into()))?;
            return Ok(Self {
                own,
                signer,
                provider,
                store,
            });
        }
        let name: [u8; 16] = provider.rand().random_array().map_err(mls)?;
        let signer = SignatureKeyPair::new(scheme).map_err(mls)?;
        signer.store(provider.storage()).map_err(mls)?;
        let own = Own {
            id: DeviceId::new(user, hex(&name))?,
            public: signer.to_public_vec(),
        };
        store.commit(provider.storage(), vec![Write::record("own".into(), &own)?])?;
        Ok(Self {
            own,
            signer,
            provider,
            store,
        })
    }

    pub fn id(&self) -> &DeviceId {
        &self.own.id
    }

    /// The code of this device alone, which its owner compares before letting it into the
    /// conversations of another of their devices.
    pub fn device_code(&self) -> String {
        Self::code_of(&self.own.id, &self.own.public)
    }

    fn code_of(id: &DeviceId, key: &[u8]) -> String {
        digits(
            &id.user,
            &BTreeSet::from([(id.device.clone(), key.to_vec())]),
        )
    }

    fn credential(&self) -> CredentialWithKey {
        CredentialWithKey {
            credential: self.own.id.credential(),
            signature_key: self.own.public.clone().into(),
        }
    }

    /// Do `work` and keep its outcome, or leave everything as it was.
    fn keep<T>(&mut self, work: impl FnOnce(&Self, &mut Vec<Write>) -> Result<T>) -> Result<T> {
        let mut writes = vec![];
        let done = work(self, &mut writes).and_then(|out| {
            self.store
                .commit(&self.provider.storage, writes)
                .map(|()| out)
        });
        if done.is_err() {
            // What OpenMLS did in memory is undone by reading what is on the disk.
            self.provider.storage = self.store.load()?;
        }
        done
    }

    fn room(&self, conversation: &str) -> Result<Option<Room>> {
        self.store.record(&room_key(conversation))
    }

    fn active(&self, conversation: &str) -> Result<(Room, MlsGroup)> {
        let room = self
            .room(conversation)?
            .ok_or(Error::Unavailable("not in this conversation"))?;
        if room.stopped.is_some() {
            return Err(Error::Unavailable("the conversation was stopped"));
        }
        if room.left {
            return Err(Error::Unavailable("this device was removed"));
        }
        let group = self.group(&room)?;
        Ok((room, group))
    }

    fn group(&self, room: &Room) -> Result<MlsGroup> {
        let id = GroupId::from_slice(room.group.as_bytes());
        MlsGroup::load(self.provider.storage(), &id)
            .map_err(mls)?
            .ok_or_else(|| Error::Store("the state of a conversation is missing".into()))
    }

    /// Key packages for the server to hand out, each used once. The last one stays, for when the
    /// others have run out while this device was away.
    pub fn key_packages(&mut self, count: usize) -> Result<Vec<Vec<u8>>> {
        self.keep(|this, _| {
            (0..count.min(100))
                .map(|i| {
                    let mut builder = KeyPackage::builder();
                    if i + 1 == count {
                        builder = builder.mark_as_last_resort();
                    }
                    let bundle = builder
                        .build(SUITE, &this.provider, &this.signer, this.credential())
                        .map_err(mls)?;
                    MlsMessageOut::from(bundle.into_key_package())
                        .to_bytes()
                        .map_err(mls)
                })
                .collect()
        })
    }

    fn read_key_package(&self, of: &DeviceId, bytes: &[u8]) -> Result<KeyPackage> {
        let message = MlsMessageIn::tls_deserialize_exact(bytes)
            .map_err(|_| Error::Refused("not a key package"))?;
        let MlsMessageBodyIn::KeyPackage(package) = message.extract() else {
            return Err(Error::Refused("not a key package"));
        };
        let package = package
            .validate(self.provider.crypto(), ProtocolVersion::Mls10)
            .map_err(|_| Error::Refused("a key package that is not valid"))?;
        let leaf = package.leaf_node();
        if package.ciphersuite() != SUITE || DeviceId::of(leaf.credential())? != *of {
            return Err(Error::Refused("a key package of another device"));
        }
        Ok(package)
    }

    /// The code of the device a key package belongs to: what [`Device::device_code`] shows there.
    pub fn code_in(&self, of: &DeviceId, key_package: &[u8]) -> Result<String> {
        let package = self.read_key_package(of, key_package)?;
        Ok(Self::code_of(
            of,
            package.leaf_node().signature_key().as_slice(),
        ))
    }

    /// Begin a conversation, for now with this device alone. `people` closes it to all others.
    pub fn begin(&mut self, conversation: &str, people: Option<&[&str]>) -> Result<()> {
        if !valid_id(conversation) {
            return Err(Error::Refused("not an id of a conversation"));
        }
        let people: Option<BTreeSet<String>> =
            people.map(|all| all.iter().map(|user| (*user).to_string()).collect());
        if people
            .as_ref()
            .is_some_and(|all| !all.contains(&self.own.id.user))
        {
            return Err(Error::Refused("a conversation without oneself"));
        }
        if let Some(room) = self.room(conversation)?
            && !room.left
            && room.stopped.is_none()
        {
            return Err(Error::Refused("the conversation has begun already"));
        }
        self.keep(|this, writes| {
            let before = this.room(conversation)?;
            let random: [u8; 16] = this.provider.rand().random_array().map_err(mls)?;
            let group = hex(&random);
            let config = MlsGroupCreateConfig::builder()
                .ciphersuite(SUITE)
                .wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
                .padding_size(PADDING)
                .max_past_epochs(0)
                .sender_ratchet_configuration(SenderRatchetConfiguration::new(32, 1000))
                .use_ratchet_tree_extension(true)
                .build();
            MlsGroup::new_with_group_id(
                &this.provider,
                &this.signer,
                &config,
                GroupId::from_slice(group.as_bytes()),
                this.credential(),
            )
            .map_err(mls)?;
            this.forget_group(before.as_ref())?;
            this.meet(&this.own.id, &this.own.public, Some(&this.own.id), writes)?;
            let room = Room {
                group,
                people,
                position: before.map_or(0, |room| room.position),
                planned: None,
                waiting: vec![],
                stopped: None,
                left: false,
                sent: 0,
                refreshed: None,
            };
            writes.push(Write::record(room_key(conversation), &room)?);
            Ok(())
        })
    }

    /// The server put the beginning of this conversation at `position`; what stands before it
    /// belongs to a group that was given up.
    pub fn begin_after(&mut self, conversation: &str, position: i64) -> Result<()> {
        self.keep(|this, writes| {
            let (mut room, group) = this.active(conversation)?;
            if group.epoch().as_u64() != 0 {
                return Err(Error::Refused("the conversation has gone on already"));
            }
            room.position = position;
            writes.push(Write::record(room_key(conversation), &room)?);
            Ok(())
        })
    }

    fn forget_group(&self, room: Option<&Room>) -> Result<()> {
        let Some(room) = room else { return Ok(()) };
        let id = GroupId::from_slice(room.group.as_bytes());
        if let Some(mut group) = MlsGroup::load(self.provider.storage(), &id).map_err(mls)? {
            group.delete(self.provider.storage()).map_err(mls)?;
        }
        Ok(())
    }

    /// Give up a conversation that did not come to be, because somebody else had begun it.
    /// What was said in it stays.
    pub fn abandon(&mut self, conversation: &str) -> Result<()> {
        self.keep(|this, writes| {
            let room = this.room(conversation)?;
            this.forget_group(room.as_ref())?;
            writes.push(Write::Record {
                key: room_key(conversation),
                value: None,
            });
            Ok(())
        })
    }

    /// Plan a change of the members. It counts once the server has put it in order and
    /// [`Device::receive`] saw it. With nothing to add or remove it replaces this device's keys.
    pub fn plan(
        &mut self,
        conversation: &str,
        add: &[(DeviceId, Vec<u8>)],
        remove: &[DeviceId],
    ) -> Result<()> {
        let packages = add
            .iter()
            .map(|(id, bytes)| self.read_key_package(id, bytes))
            .collect::<Result<Vec<_>>>()?;
        self.keep(|this, writes| {
            let (mut room, mut group) = this.active(conversation)?;
            if room.planned.is_some() {
                return Err(Error::Refused("another change is on its way"));
            }
            let before = seats(group.members())?;
            let removed = remove
                .iter()
                .map(|id| {
                    before
                        .iter()
                        .find(|seat| seat.id == *id && *id != this.own.id)
                })
                .map(|seat| seat.map(|seat| seat.index))
                .collect::<Option<Vec<_>>>()
                .ok_or(Error::Refused("a device that cannot be removed"))?;
            let added: Vec<(DeviceId, Vec<u8>)> = add
                .iter()
                .zip(&packages)
                .map(|((id, _), p)| {
                    (
                        id.clone(),
                        p.leaf_node().signature_key().as_slice().to_vec(),
                    )
                })
                .collect();
            after(
                &before,
                &this.own.id,
                &removed,
                &added,
                room.people.as_ref(),
            )?;
            let epoch = group.epoch().as_u64();
            let bundle = group
                .commit_builder()
                .propose_removals(removed)
                .propose_adds(packages.iter().cloned())
                // Every change also replaces the keys of the device that makes it.
                .force_self_update(true)
                .load_psks(this.provider.storage())
                .map_err(mls)?
                .build(
                    this.provider.rand(),
                    this.provider.crypto(),
                    &this.signer,
                    |_| true,
                )
                .map_err(mls)?
                .stage_commit(&this.provider)
                .map_err(mls)?;
            let (commit, welcome, _) = bundle.into_messages();
            room.planned = Some(Planned {
                epoch,
                bytes: commit.to_bytes().map_err(mls)?,
                welcome: welcome.map(|w| w.to_bytes().map_err(mls)).transpose()?,
                welcomed: add.iter().map(|(id, _)| id.clone()).collect(),
            });
            writes.push(Write::record(room_key(conversation), &room)?);
            Ok(())
        })
    }

    /// Drop a planned change the server did not take.
    pub fn unplan(&mut self, conversation: &str) -> Result<()> {
        self.keep(|this, writes| {
            let (mut room, mut group) = this.active(conversation)?;
            group
                .clear_pending_commit(this.provider.storage())
                .map_err(mls)?;
            room.planned = None;
            writes.push(Write::record(room_key(conversation), &room)?);
            Ok(())
        })
    }

    /// Whether this device should replace its keys, so that somebody who once copied them reads
    /// nothing further.
    pub fn wants_refresh(&self, conversation: &str, now: i64) -> Result<bool> {
        let (room, _) = self.active(conversation)?;
        Ok(room.planned.is_none()
            && (room.sent >= REFRESH_AFTER_MESSAGES
                || room
                    .refreshed
                    .is_none_or(|at| now.saturating_sub(at) >= REFRESH_AFTER_MS)))
    }

    /// Take a message in to be sent. It waits here, sealed, until the server has it; there need
    /// be no connection. Returns its id.
    pub fn send(&mut self, conversation: &str, payload: Payload) -> Result<String> {
        payload.check()?;
        self.keep(|this, writes| {
            let (mut room, mut group) = this.active(conversation)?;
            let random: [u8; 16] = this.provider.rand().random_array().map_err(mls)?;
            let mut message = Waiting {
                id: hex(&random),
                payload,
                epoch: 0,
                bytes: vec![],
                marks: vec![],
            };
            this.encrypt(&mut group, &mut message)?;
            let id = message.id.clone();
            room.waiting.push(message);
            writes.push(Write::record(room_key(conversation), &room)?);
            Ok(id)
        })
    }

    fn encrypt(&self, group: &mut MlsGroup, message: &mut Waiting) -> Result<()> {
        self.check_trusted(group)?;
        let plain = serde_json::to_vec(&Envelope {
            v: 1,
            id: message.id.clone(),
            payload: message.payload.clone(),
        })
        .map_err(|e| Error::Store(e.to_string()))?;
        message.epoch = group.epoch().as_u64();
        message.bytes = if group.pending_commit().is_some() {
            // Encrypted once the change is through.
            vec![]
        } else {
            group
                .create_message(&self.provider, &self.signer, &plain)
                .map_err(mls)?
                .to_bytes()
                .map_err(mls)?
        };
        if !message.bytes.is_empty() {
            message.marks.push(mark(&message.bytes));
        }
        Ok(())
    }

    fn check_trusted(&self, group: &MlsGroup) -> Result<()> {
        for seat in seats(group.members())? {
            if self.standing(&seat)? == Standing::Changed {
                return Err(Error::Refused("the keys of a member changed"));
            }
        }
        Ok(())
    }

    /// Everything that is waiting for the server, in order: first a change of the members.
    /// What was encrypted for keys that have passed since is encrypted anew. Call it after
    /// having taken in all the server had.
    pub fn outgoing(&mut self, conversation: &str) -> Result<Vec<Outgoing>> {
        let (room, group) = self.active(conversation)?;
        if let Some(planned) = room.planned {
            return Ok(vec![Outgoing::Change {
                id: mark(&planned.bytes)[..32].to_string(),
                epoch: planned.epoch,
                bytes: planned.bytes,
                welcome: planned.welcome,
                welcomed: planned.welcomed,
            }]);
        }
        let epoch = group.epoch().as_u64();
        drop(group);
        let stale = |m: &Waiting| m.epoch != epoch || m.bytes.is_empty();
        let waiting = if room.waiting.iter().any(stale) {
            self.keep(|this, writes| {
                let (mut room, mut group) = this.active(conversation)?;
                for message in room.waiting.iter_mut().filter(|m| stale(m)) {
                    this.encrypt(&mut group, message)?;
                }
                writes.push(Write::record(room_key(conversation), &room)?);
                Ok(room.waiting)
            })?
        } else {
            room.waiting
        };
        Ok(waiting
            .into_iter()
            .map(|m| Outgoing::Message {
                id: m.id,
                epoch: m.epoch,
                bytes: m.bytes,
            })
            .collect())
    }

    /// The messages that the server does not have yet.
    pub fn waiting(&self, conversation: &str) -> Result<Vec<(String, Payload)>> {
        let room = self.room(conversation)?;
        Ok(room
            .into_iter()
            .flat_map(|room| room.waiting)
            .map(|m| (m.id, m.payload))
            .collect())
    }

    /// Give up a message that is waiting. If the server took it all the same, this device shows a
    /// line it cannot read, while the others have the message.
    pub fn discard(&mut self, conversation: &str, id: &str) -> Result<()> {
        self.keep(|this, writes| {
            if let Some(mut room) = this.room(conversation)? {
                room.waiting.retain(|m| m.id != id);
                writes.push(Write::record(room_key(conversation), &room)?);
            }
            Ok(())
        })
    }

    /// Take part in a conversation this device was added to. `people` are the only ones it may
    /// have, when the user knows them. An invitation into a conversation that is going on is
    /// refused: only the user can decide to let go of the present one ([`Device::abandon`]).
    pub fn join(
        &mut self,
        conversation: &str,
        people: Option<&[&str]>,
        invitation: Invitation<'_>,
    ) -> Result<Received> {
        if !valid_id(conversation) {
            return Err(Error::Refused("not an id of a conversation"));
        }
        let message = MlsMessageIn::tls_deserialize_exact(invitation.bytes)
            .map_err(|_| Error::Refused("not an invitation"))?;
        let MlsMessageBodyIn::Welcome(welcome) = message.extract() else {
            return Err(Error::Refused("not an invitation"));
        };
        self.keep(|this, writes| {
            let before = this.room(conversation)?;
            if before
                .as_ref()
                .is_some_and(|room| !room.left && room.stopped.is_none())
            {
                return Err(Error::Refused("an invitation into a present conversation"));
            }
            let processed =
                ProcessedWelcome::new_from_welcome(&this.provider, &join_config(), welcome)
                    .map_err(mls)?;
            let staged = JoinBuilder::new(&this.provider, processed)
                // Who was added long ago has keys as old; the one who added them checked them.
                .skip_lifetime_validation()
                .build()
                .map_err(mls)?;
            let by = DeviceId::of(staged.welcome_sender().map_err(mls)?.credential())?;
            let group = String::from_utf8(staged.group_context().group_id().to_vec())
                .ok()
                .filter(|id| valid_id(id))
                .ok_or(Error::Refused("not an id of a group"))?;
            let present = seats(staged.members())?;
            let people: Option<BTreeSet<String>> =
                people.map(|all| all.iter().map(|user| (*user).to_string()).collect());
            let ids = present
                .iter()
                .map(|seat| (seat.id.clone(), vec![]))
                .collect::<Vec<_>>();
            // The same rules as for a change that adds everybody at once.
            let all = after(&[], &by, &[], &ids, people.as_ref())?;
            if !all.contains(&this.own.id) {
                return Err(Error::Refused("an invitation for another device"));
            }
            staged.into_group(&this.provider).map_err(mls)?;
            this.forget_group(before.as_ref())?;
            for seat in &present {
                this.meet(&seat.id, &seat.key, None, writes)?;
            }
            let room = Room {
                group,
                people,
                position: invitation.position,
                planned: None,
                waiting: vec![],
                stopped: None,
                left: false,
                sent: 0,
                refreshed: None,
            };
            writes.push(Write::record(room_key(conversation), &room)?);
            let entry = Entry {
                id: format!("change-{}", invitation.position),
                sender: Some(by.clone()),
                at: invitation.at,
                state: EntryState::Members {
                    changes: vec![Change::Added {
                        device: this.own.id.clone(),
                        by,
                    }],
                },
            };
            writes.push(Write::entry(conversation, invitation.position, &entry)?);
            Ok(Received {
                entries: vec![(invitation.position, entry)],
                superseded: false,
            })
        })
    }

    /// Take in the next message of the server's order. Positions follow one another; one that
    /// was handled before changes nothing.
    pub fn receive(
        &mut self,
        conversation: &str,
        position: i64,
        at: i64,
        bytes: &[u8],
    ) -> Result<Received> {
        let (room, _) = self.active(conversation)?;
        if position <= room.position {
            return Ok(Received::default());
        }
        if position != room.position + 1 {
            return Err(Error::Refused("a message is missing before this one"));
        }
        let first = self.keep(|this, writes| this.take(conversation, position, at, bytes, writes));
        match first {
            Err(Error::Refused(why)) => {
                // Not to be followed, and what comes after would build on it.
                self.stop(conversation, why)?;
                Err(Error::Refused(why))
            }
            Err(Error::Mls(_)) => self.keep(|this, writes| {
                let mut room = this
                    .room(conversation)?
                    .ok_or(Error::Unavailable("not in this conversation"))?;
                room.position = position;
                writes.push(Write::record(room_key(conversation), &room)?);
                let entry = Entry {
                    id: format!("unreadable-{position}"),
                    sender: None,
                    at,
                    state: EntryState::Unreadable,
                };
                writes.push(Write::entry(conversation, position, &entry)?);
                Ok(Received {
                    entries: vec![(position, entry)],
                    superseded: false,
                })
            }),
            other => other,
        }
    }

    fn stop(&mut self, conversation: &str, why: &str) -> Result<()> {
        self.keep(|this, writes| {
            if let Some(mut room) = this.room(conversation)? {
                room.stopped = Some(why.into());
                writes.push(Write::record(room_key(conversation), &room)?);
            }
            Ok(())
        })
    }

    fn take(
        &self,
        conversation: &str,
        position: i64,
        at: i64,
        bytes: &[u8],
        writes: &mut Vec<Write>,
    ) -> Result<Received> {
        let (mut room, mut group) = self.active(conversation)?;
        room.position = position;
        let digest = mark(bytes);
        let place = Place {
            conversation,
            position,
            at,
        };

        // One's own message: MLS has no key left to read it, so it is known by its form.
        if let Some(i) = room.waiting.iter().position(|m| m.marks.contains(&digest)) {
            let message = room.waiting.remove(i);
            room.sent = room.sent.saturating_add(1);
            writes.push(Write::record(room_key(conversation), &room)?);
            let by = self.own.id.clone();
            let entries = self.say(place, by, message.id, message.payload, writes)?;
            return Ok(Received {
                entries,
                superseded: false,
            });
        }

        // One's own change.
        if room
            .planned
            .as_ref()
            .is_some_and(|p| mark(&p.bytes) == digest)
        {
            room.planned = None;
            let before = seats(group.members())?;
            group.merge_pending_commit(&self.provider).map_err(mls)?;
            room.sent = 0;
            room.refreshed = Some(at);
            writes.push(Write::record(room_key(conversation), &room)?);
            let entries = self.changed(
                place,
                &self.own.id,
                &before,
                &seats(group.members())?,
                writes,
            )?;
            return Ok(Received {
                entries,
                superseded: false,
            });
        }

        let message = MlsMessageIn::tls_deserialize_exact(bytes)
            .map_err(mls)?
            .try_into_protocol_message()
            .map_err(mls)?;
        if message.group_id() != group.group_id() || message.is_external() {
            return Err(Error::Mls("a message of another group".into()));
        }
        if message.epoch() > group.epoch() {
            return Err(Error::Refused(
                "the server left out a change of the members",
            ));
        }
        let superseded = message.content_type() == ContentType::Commit
            && message.epoch() == group.epoch()
            && room.planned.is_some();
        let processed = group
            .process_message_with_lifetime_policy(
                &self.provider,
                message,
                LeafNodeLifetimePolicy::Skip,
            )
            .map_err(mls)?;
        let Sender::Member(index) = *processed.sender() else {
            return Err(Error::Mls("a message from outside".into()));
        };
        let before = seats(group.members())?;
        let by = before
            .iter()
            .find(|seat| seat.index == index)
            .cloned()
            .ok_or_else(|| Error::Mls("a sender who is no member".into()))?;
        match processed.into_content() {
            ProcessedMessageContent::ApplicationMessage(said) => {
                let envelope: Envelope =
                    serde_json::from_slice(&said.into_bytes()).map_err(|_| {
                        Error::Mls("a message of a version this device does not know".into())
                    })?;
                if envelope.v != 1 || !valid_id(&envelope.id) || envelope.payload.check().is_err() {
                    return Err(Error::Mls("a message that is misshapen".into()));
                }
                writes.push(Write::record(room_key(conversation), &room)?);
                let entries = self.say(place, by.id, envelope.id, envelope.payload, writes)?;
                Ok(Received {
                    entries,
                    superseded: false,
                })
            }
            ProcessedMessageContent::StagedCommitMessage(staged) => {
                self.check_commit(&staged, &by, &before, &room)?;
                if superseded {
                    group
                        .clear_pending_commit(self.provider.storage())
                        .map_err(mls)?;
                    room.planned = None;
                }
                let gone = staged.self_removed();
                let next: Vec<Seat> = if gone {
                    let removed = removals(&staged);
                    before
                        .iter()
                        .filter(|seat| !removed.contains(&seat.index))
                        .cloned()
                        .collect()
                } else {
                    vec![]
                };
                group
                    .merge_staged_commit(&self.provider, *staged)
                    .map_err(mls)?;
                let next = if gone { next } else { seats(group.members())? };
                room.left = gone;
                writes.push(Write::record(room_key(conversation), &room)?);
                let entries = self.changed(place, &by.id, &before, &next, writes)?;
                Ok(Received {
                    entries,
                    superseded,
                })
            }
            // Proposals are made and committed in one here; loose ones are nobody's.
            _ => Err(Error::Mls("a kind of message that is not used".into())),
        }
    }

    fn check_commit(
        &self,
        staged: &StagedCommit,
        by: &Seat,
        before: &[Seat],
        room: &Room,
    ) -> Result<()> {
        let mut added = vec![];
        for queued in staged.queued_proposals() {
            match queued.proposal() {
                Proposal::Add(add) => {
                    let leaf = add.key_package().leaf_node();
                    added.push((
                        DeviceId::of(leaf.credential())?,
                        leaf.signature_key().as_slice().to_vec(),
                    ));
                }
                Proposal::Remove(_) => {}
                _ => return Err(Error::Refused("a change of a kind that is not used")),
            }
        }
        // Replacing one's keys must not make one somebody else.
        if let Some(leaf) = staged.update_path_leaf_node()
            && (DeviceId::of(leaf.credential())? != by.id
                || leaf.signature_key().as_slice() != by.key)
        {
            return Err(Error::Refused("a member changed who they are"));
        }
        after(
            before,
            &by.id,
            &removals(staged),
            &added,
            room.people.as_ref(),
        )
        .map(drop)
    }

    fn say(
        &self,
        place: Place<'_>,
        by: DeviceId,
        id: String,
        payload: Payload,
        writes: &mut Vec<Write>,
    ) -> Result<Vec<(i64, Entry)>> {
        let Place {
            conversation,
            position,
            at,
        } = place;
        // Only what the same person said can be edited or taken back.
        let find = |target: &str| -> Result<Option<(i64, Entry)>> {
            let key = message_key(conversation, &by.user, target);
            let Some(position) = self.store.record::<i64>(&key)? else {
                return Ok(None);
            };
            let found = self.store.entries::<Entry>(conversation, position + 1, 1)?;
            Ok(found.into_iter().find(|(p, _)| *p == position))
        };
        let altered = match payload {
            Payload::Text {
                text,
                reply_to,
                files,
            } => {
                if find(&id)?.is_some() {
                    // Said before; a second copy is not a second message.
                    return Ok(vec![]);
                }
                writes.push(Write::record(
                    message_key(conversation, &by.user, &id),
                    &position,
                )?);
                Some((
                    position,
                    Entry {
                        id,
                        sender: Some(by.clone()),
                        at,
                        state: EntryState::Said {
                            text,
                            reply_to,
                            files,
                            edited: false,
                        },
                    },
                ))
            }
            Payload::Edit { target, text: new } => find(&target)?.and_then(|(at, mut entry)| {
                let EntryState::Said { text, edited, .. } = &mut entry.state else {
                    return None;
                };
                *text = new;
                *edited = true;
                Some((at, entry))
            }),
            Payload::Delete { target } => find(&target)?.map(|(at, mut entry)| {
                entry.state = EntryState::Deleted;
                (at, entry)
            }),
        };
        let Some((position, entry)) = altered else {
            return Ok(vec![]);
        };
        writes.push(Write::entry(conversation, position, &entry)?);
        Ok(vec![(position, entry)])
    }

    fn changed(
        &self,
        place: Place<'_>,
        by: &DeviceId,
        before: &[Seat],
        next: &[Seat],
        writes: &mut Vec<Write>,
    ) -> Result<Vec<(i64, Entry)>> {
        let Place {
            conversation,
            position,
            at,
        } = place;
        let same = |a: &Seat, b: &Seat| a.id == b.id && a.key == b.key;
        let mut changes = vec![];
        for seat in before.iter().filter(|a| !next.iter().any(|b| same(a, b))) {
            changes.push(Change::Removed {
                device: seat.id.clone(),
                by: by.clone(),
            });
        }
        for seat in next.iter().filter(|a| !before.iter().any(|b| same(a, b))) {
            self.meet(&seat.id, &seat.key, Some(by), writes)?;
            changes.push(Change::Added {
                device: seat.id.clone(),
                by: by.clone(),
            });
        }
        if changes.is_empty() {
            // Somebody replaced their keys: nothing to tell.
            return Ok(vec![]);
        }
        let entry = Entry {
            id: format!("change-{position}"),
            sender: Some(by.clone()),
            at,
            state: EntryState::Members { changes },
        };
        writes.push(Write::entry(conversation, position, &entry)?);
        Ok(vec![(position, entry)])
    }

    /// Remember a key. One that a known device of the same person brought in is as good as that
    /// device; any other new key of a person who had some before is a change.
    fn meet(
        &self,
        id: &DeviceId,
        key: &[u8],
        by: Option<&DeviceId>,
        writes: &mut Vec<Write>,
    ) -> Result<()> {
        let name = person_key(&id.user);
        // Several may come in one change.
        let mut person: Person = writes
            .iter()
            .rev()
            .find_map(|write| match write {
                Write::Record {
                    key,
                    value: Some(value),
                } if *key == name => serde_json::from_slice(value).ok(),
                _ => None,
            })
            .map_or_else(
                || self.store.record(&name).map(Option::unwrap_or_default),
                Ok,
            )?;
        let key = hex(key);
        if person
            .devices
            .get(&id.device)
            .is_some_and(|(known, _)| *known == key)
        {
            return Ok(());
        }
        let standing = if *id == self.own.id {
            Standing::Verified
        } else if person.devices.contains_key(&id.device) {
            Standing::Changed
        } else if let Some(by) = by.filter(|by| by.user == id.user) {
            person
                .devices
                .get(&by.device)
                .map_or(Standing::Changed, |(_, standing)| *standing)
        } else if person.devices.is_empty() || id.user == self.own.id.user {
            // One's own other devices let this one in; they are not a change to it.
            Standing::First
        } else {
            Standing::Changed
        };
        person.devices.insert(id.device.clone(), (key, standing));
        writes.push(Write::record(name, &person)?);
        Ok(())
    }

    fn standing(&self, seat: &Seat) -> Result<Standing> {
        let person: Person = self
            .store
            .record(&person_key(&seat.id.user))?
            .unwrap_or_default();
        Ok(match person.devices.get(&seat.id.device) {
            Some((key, standing)) if *key == hex(&seat.key) => *standing,
            _ => Standing::Changed,
        })
    }

    fn of_person(&self, conversation: &str, user: &str) -> Result<Vec<Seat>> {
        let room = self
            .room(conversation)?
            .ok_or(Error::Unavailable("not in this conversation"))?;
        let mut all = seats(self.group(&room)?.members())?;
        all.retain(|seat| seat.id.user == user);
        if all.is_empty() {
            return Err(Error::Unavailable("not a member"));
        }
        Ok(all)
    }

    /// The code of a device as it is in a conversation, if it is there.
    pub fn code_inside(&self, conversation: &str, of: &DeviceId) -> Result<Option<String>> {
        let Some(room) = self.room(conversation)? else {
            return Ok(None);
        };
        let all = seats(self.group(&room)?.members())?;
        let seat = all.into_iter().find(|seat| seat.id == *of);
        Ok(seat.map(|seat| Self::code_of(of, &seat.key)))
    }

    pub fn trust(&self, conversation: &str, user: &str) -> Result<Trust> {
        let mut trust = Trust::Verified;
        for seat in self.of_person(conversation, user)? {
            match self.standing(&seat)? {
                Standing::Changed => return Ok(Trust::Changed),
                Standing::First => trust = Trust::Unverified,
                Standing::Verified => {}
            }
        }
        Ok(trust)
    }

    /// The code of a conversation with one person: the same on both sides, if and only if both
    /// see the same devices of both. It is compared over another way, best face to face.
    pub fn safety_code(&self, conversation: &str, user: &str) -> Result<String> {
        let half = |user: &str| -> Result<String> {
            let seats = self.of_person(conversation, user)?;
            let keys = seats.into_iter().map(|s| (s.id.device, s.key)).collect();
            Ok(digits(user, &keys))
        };
        let mut halves = [half(&self.own.id.user)?, half(user)?];
        halves.sort();
        Ok(halves.join(" "))
    }

    /// The user compared `code` with the other person's and found it the same. The code is taken
    /// along, so that a device which came in the meantime is not waved through.
    pub fn verify(&mut self, conversation: &str, user: &str, code: &str) -> Result<()> {
        if self.safety_code(conversation, user)? != code {
            return Err(Error::Refused("the code is no longer the present one"));
        }
        self.decide(conversation, user, Standing::Verified)
    }

    /// The user goes on with keys that changed, without having compared codes.
    pub fn accept(&mut self, conversation: &str, user: &str, code: &str) -> Result<()> {
        if self.safety_code(conversation, user)? != code {
            return Err(Error::Refused("the code is no longer the present one"));
        }
        self.decide(conversation, user, Standing::First)
    }

    fn decide(&mut self, conversation: &str, user: &str, standing: Standing) -> Result<()> {
        let seats = self.of_person(conversation, user)?;
        self.keep(|this, writes| {
            let name = person_key(user);
            let mut person: Person = this.store.record(&name)?.unwrap_or_default();
            for seat in seats {
                let known = (hex(&seat.key), standing);
                person.devices.insert(seat.id.device, known);
            }
            writes.push(Write::record(name, &person)?);
            Ok(())
        })
    }

    pub fn conversation(&self, conversation: &str) -> Result<Option<Conversation>> {
        let Some(room) = self.room(conversation)? else {
            return Ok(None);
        };
        let group = self.group(&room)?;
        let members = seats(group.members())?;
        Ok(Some(Conversation {
            group: room.group,
            epoch: group.epoch().as_u64(),
            position: room.position,
            members: members.into_iter().map(|seat| seat.id).collect(),
            planned: room.planned.is_some(),
            stopped: room.stopped,
            left: room.left,
        }))
    }

    /// The `limit` lines before `before`, the oldest first.
    pub fn entries(
        &self,
        conversation: &str,
        before: Option<i64>,
        limit: usize,
    ) -> Result<Vec<(i64, Entry)>> {
        self.store
            .entries(conversation, before.unwrap_or(i64::MAX), limit)
    }

    /// Lines of a backup, put where there is none. Nothing that is here is replaced.
    pub fn restore(&mut self, conversation: &str, entries: &[(i64, Entry)]) -> Result<usize> {
        if !valid_id(conversation) {
            return Err(Error::Refused("not an id of a conversation"));
        }
        self.keep(|this, writes| {
            let here: BTreeSet<i64> = this
                .store
                .entries::<Entry>(conversation, i64::MAX, usize::MAX)?
                .into_iter()
                .map(|(position, _)| position)
                .collect();
            let mut added = 0;
            for (position, entry) in entries.iter().filter(|(p, _)| !here.contains(p)) {
                if let (EntryState::Said { .. }, Some(by)) = (&entry.state, &entry.sender) {
                    let key = message_key(conversation, &by.user, &entry.id);
                    writes.push(Write::record(key, position)?);
                }
                writes.push(Write::entry(conversation, *position, entry)?);
                added += 1;
            }
            Ok(added)
        })
    }

    /// A short name of the devices that are in a conversation, to notice when they change.
    pub fn members_mark(&self, conversation: &str) -> Result<String> {
        let room = self
            .room(conversation)?
            .ok_or(Error::Unavailable("not in this conversation"))?;
        let seats = seats(self.group(&room)?.members())?;
        let keys = seats
            .into_iter()
            .map(|s| (format!("{}/{}", s.id.user, s.id.device), s.key))
            .collect();
        Ok(hex(&key_set(&keys)))
    }
}

fn removals(staged: &StagedCommit) -> Vec<LeafNodeIndex> {
    staged
        .remove_proposals()
        .map(|queued| queued.remove_proposal().removed())
        .collect()
}
