# bridge-bot: Bridge's Rust SDK

Bots and integrations for Bridge in Rust, on the same contract as the TypeScript SDK (`bot-sdk/`) and nothing the
server does not offer. A bot is made in a community's settings (Integrations, Bots), which shows its token once.

```rust
use bridge_bot::{Bot, BotEvent, Command};

let bot = Bot::new("https://bridge.example", std::env::var("BRIDGE_BOT_TOKEN")?)?;
bot.register_commands(&[Command::new("roll", "Rolls a die").usage("[sides]")]).await?;
let mut events = bot.connect().await?;
while let Some(event) = events.next().await {
    if let BotEvent::Command(call) = event {
        bot.reply(&call.message_id, "🎲 4").await?;
    }
}
```

What it does:

- `Bot::me`: the bot's own account.
- `Bot::register_commands`, `Bot::register_context_commands`: the commands it answers, all of them. A command that
  looks administrative and asks for no `permission` comes back as a warning: everybody who may use the bot can
  call it. With a permission, the server checks the invoker before the invocation reaches the bot.
- `Bot::connect`: its live connection. A bot hears only the invocations of its own commands and the interactions
  with its own components, never a channel as a whole; it reconnects by itself.
- `Bot::reply`: answers an invocation, the one message a bot may write (at most five, within 15 minutes; the
  community's automatic moderation reads it).
- `webhook::Verifier`: checks a delivery of an outgoing webhook (`X-Bridge-Signature`), as
  `server/lib/webhookSignature.ts` does: the HMAC over the raw body first, then the time, then a replay.

A refusal is `BotError::Refused { status, code }` with the server's code. A server that asks to wait (429) is
waited for, at most three times and at most a minute. The token is sent only over `https://` (or `http://` to this
computer) and is never in an address, an error or `Debug`.

Not here, because the server has no such rights for bots: writing other messages, editing, deleting, reacting,
reading a channel's history, members, roles and moderation (as in the TypeScript SDK, where these say so).

Example: `cargo run -p bridge-bot --example dice` with `BRIDGE_URL` and `BRIDGE_BOT_TOKEN` set.
Tests against a real server: `BRIDGE_DEV_URL=http://127.0.0.1:3000 cargo test -p bridge-bot --test live_server`.
