//! A bot that rolls dice: `/roll` or `/roll 20`.
//! `BRIDGE_URL=https://bridge.example BRIDGE_BOT_TOKEN=brg_bot_... cargo run -p bridge-bot --example dice`

use bridge_bot::{Bot, BotEvent, Command};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let url = std::env::var("BRIDGE_URL")?;
    let bot = Bot::new(&url, std::env::var("BRIDGE_BOT_TOKEN")?)?;
    let me = bot.me().await?;
    let registered = bot
        .register_commands(&[Command::new("roll", "Rolls a die").usage("[sides]")])
        .await?;
    println!("{} answers {} command(s)", me.username, registered.count);
    let mut events = bot.connect().await?;
    let mut seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_nanos() as u64;
    while let Some(event) = events.next().await {
        match event {
            BotEvent::Command(call) if call.name == "roll" => {
                let sides = call
                    .args
                    .first()
                    .and_then(|s| s.parse::<u64>().ok())
                    .filter(|n| (2..=1000).contains(n))
                    .unwrap_or(6);
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                let rolled = seed % sides + 1;
                if let Err(error) = bot
                    .reply(&call.message_id, &format!("🎲 {rolled} (d{sides})"))
                    .await
                {
                    eprintln!("not answered: {error}");
                }
            }
            BotEvent::Disconnected { reason } => {
                eprintln!("connection lost ({reason}), coming back")
            }
            _ => {}
        }
    }
    Ok(())
}
