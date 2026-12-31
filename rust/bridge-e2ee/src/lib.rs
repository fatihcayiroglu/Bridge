//! End-to-end encrypted conversations.
//!
//! The protocol is MLS (RFC 9420) and the implementation is OpenMLS. This crate adds what MLS
//! leaves to the application, and no cryptography of its own:
//!
//! - **Who may join.** Every device is a member of its own. Whoever is already in a conversation
//!   gets a further device only from one of their *own* devices, so the server cannot slip one in
//!   ([`Device::receive`]).
//! - **Who somebody is.** The keys of other people are remembered from the first time they are
//!   seen. A key that nobody vouched for is reported, and [`Device::safety_code`] is what two
//!   people compare to be sure ([`Trust`]).
//! - **One order.** The server keeps the messages of a conversation in one order and lets one
//!   change of the members through at a time. Everything, one's own changes too, takes effect
//!   when it is received in that order, never before.
//! - **State that survives.** The ratchets move and the message is kept in one transaction, sealed
//!   with the account's key (`store.rs`). A client that is killed goes on where it was.
//!
//! The server sees who is in a conversation, when something is sent and about how long it is. It
//! never sees what is said. This crate has **not** been reviewed independently.

mod device;
pub mod files;
mod identity;
pub mod photos;
mod store;

pub use device::{
    Change, Conversation, Device, Entry, EntryState, Invitation, MAX_TEXT, Outgoing, Payload,
    Received, Trust,
};
pub use identity::{DeviceId, valid_id};
#[cfg(feature = "sqlite")]
pub use store::SqliteRows;
pub use store::{MemoryRows, RowChange, RowTable, Rows};

use std::fmt;

#[derive(Debug)]
pub enum Error {
    /// The state on this device cannot be read or written.
    Store(String),
    /// OpenMLS refused, or could not go on.
    Mls(String),
    /// What came in breaks a rule of this crate.
    Refused(&'static str),
    /// This device is not in the conversation, or it was stopped after something that must not be.
    Unavailable(&'static str),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Store(why) => write!(f, "encrypted conversations: storage: {why}"),
            Self::Mls(why) => write!(f, "encrypted conversations: protocol: {why}"),
            Self::Refused(why) => write!(f, "encrypted conversations: refused: {why}"),
            Self::Unavailable(why) => write!(f, "encrypted conversations: unavailable: {why}"),
        }
    }
}

impl std::error::Error for Error {}

pub type Result<T> = std::result::Result<T, Error>;
