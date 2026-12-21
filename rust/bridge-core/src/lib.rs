//! Shell-independent Bridge application services.
//!
//! This crate is a behaviour-equivalent port of the client's local-first
//! modules (`client/js/core/local-first/`). It is additive: nothing in the
//! production Electron or web client calls it yet. See
//! `docs/p7-p10-offline/RUST-SHARED-SERVICES.md` for the inventory, the
//! porting order and the shell-integration options.
//!
//! | Rust module   | JavaScript source                                   |
//! |---------------|-----------------------------------------------------|
//! | [`crypto`]    | `local-first/crypto.ts`                             |
//! | [`record`]    | `local-first/store.ts` (ids, scopes, record shape)  |
//! | [`store`]     | `local-first/store.ts` + `erased-accounts.ts` guard |
//! | [`outbox`]    | `local-first/outbox.ts` (+ `outbox-store.ts` types) |
//! | [`oplog`]     | `local-first/operation-log.ts`                      |
//! | [`drafts`]    | `local-first/drafts.ts`                             |
//! | [`history`]   | `local-first/history.ts`                            |
//! | [`local_search`] | `local-first/local-search.ts`                     |
//! | [`reconcile`] | `local-first/channel-reconcile.ts`                  |
//! | [`protocol`]  | `outboxPayload`, `emitOperation`, server `validateSocketPayload`, `MessageLoader.svelte` handlers |
//! | [`opsync`]    | `local-first/message-operation-sync.ts` (sans-IO)   |
//! | [`service`]   | shell facade: session lifecycle + IPC dispatcher (no JS equivalent) |
//! | [`keystore`]  | OS credential store key provider (Secret Service, Windows Credential Manager/DPAPI) |
//! | `sqlite`      | `client/staging/bridge-core/offline/sqlite-record-backend.ts` |
//! | `device`      | `local-first/erased-accounts.ts` + `account-erasure.ts` (durable marks, startup sweep; feature `sqlite`) |
//!
//! Every API is synchronous. A shell that needs asynchrony (N-API worker
//! threads, a GPUI background executor) wraps the calls; the store itself is
//! `Send + Sync`.

pub mod crypto;
#[cfg(feature = "sqlite")]
pub mod device;
pub mod drafts;
pub mod error;
pub mod history;
pub mod jscompat;
pub mod keystore;
pub mod local_search;
pub mod oplog;
pub mod opsync;
pub mod outbox;
pub mod protocol;
pub mod reconcile;
pub mod record;
pub mod service;
#[cfg(feature = "sqlite")]
pub mod sqlite;
pub mod store;

pub use error::{Error, ErrorKind, Result};

#[cfg(test)]
mod interop_tests;
