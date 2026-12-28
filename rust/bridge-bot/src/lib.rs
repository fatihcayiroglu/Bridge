//! Bridge's Rust SDK for bots and integrations (D10-40-02).
//!
//! The same contract as the TypeScript SDK (`bot-sdk/`), and nothing the server does not offer:
//!
//! * [`Bot::me`] reads the bot's own account (`GET /api/v1/bots/me`);
//! * [`Bot::register_commands`] and [`Bot::register_context_commands`] say which commands it answers;
//! * [`Bot::connect`] opens its live connection: the server sends it only the invocations of its own commands
//!   and the interactions with its own buttons and menus, never a whole channel;
//! * [`Bot::reply`] answers an invocation, the one message a bot may write;
//! * [`webhook::Verifier`] checks a delivery of an outgoing webhook before anything of it is believed.
//!
//! What the server refuses arrives as [`BotError::Refused`] with its status and code; a server that asks
//! to wait (429) is waited for, at most three times. The token travels only in the `Authorization` header
//! and the connection's handshake, never in an address or a log.
//!
//! ```no_run
//! use bridge_bot::{Bot, BotEvent, Command};
//!
//! # async fn run() -> Result<(), bridge_bot::BotError> {
//! let bot = Bot::new("https://bridge.example", std::env::var("BRIDGE_BOT_TOKEN").unwrap())?;
//! bot.register_commands(&[Command::new("ping", "Answers pong")]).await?;
//! let mut events = bot.connect().await?;
//! while let Some(event) = events.next().await {
//!     if let BotEvent::Command(call) = event {
//!         if call.name == "ping" {
//!             bot.reply(&call.message_id, "pong").await?;
//!         }
//!     }
//! }
//! # Ok(())
//! # }
//! ```

mod api;
mod events;
pub mod webhook;

pub use api::{
    Bot, BotError, BotInfo, Command, ContextCommand, ContextKind, Registered, Reply, Warning,
};
pub use events::{BotEvent, Events, Interaction, Invocation};
