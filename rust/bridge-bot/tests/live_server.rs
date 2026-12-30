//! The Rust SDK against a REAL Bridge server: the bot reads itself, registers its commands, connects, hears only
//! its own command, answers it, and is refused what it may not do. `test = false` in Cargo.toml: it runs only when
//! named, and panics without a server:
//! `BRIDGE_DEV_URL=http://127.0.0.1:3000 cargo test -p bridge-bot --test live_server`.

use std::time::Duration;

use bridge_bot::{Bot, BotError, BotEvent, Command};
use bridge_net::{Api, Realtime, random_id};

const T: Duration = Duration::from_secs(20);

fn base() -> String {
    std::env::var("BRIDGE_DEV_URL")
        .ok()
        .filter(|url| !url.trim().is_empty())
        .expect("BRIDGE_DEV_URL must identify the isolated live test server")
}

async fn next_command(events: &mut bridge_bot::Events) -> bridge_bot::Invocation {
    tokio::time::timeout(T, async {
        loop {
            match events.next().await.expect("the connection stays") {
                BotEvent::Command(call) => return call,
                BotEvent::Disconnected { reason } => panic!("disconnected: {reason}"),
                _ => {}
            }
        }
    })
    .await
    .expect("the command within the time")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_bot_hears_its_command_and_answers_it() {
    let base = base();
    let api = Api::new(&base).unwrap();
    let name = format!("sdk_{}", &random_id("x")[2..10]);
    let password = format!("Sd-{}!", &random_id("p")[2..18]);
    let owner = api
        .register(&name, &password, "SDK Ayşe")
        .await
        .expect("register");
    let server = api.create_server(&owner.token, "SDK").await.unwrap();
    let channel = api
        .create_channel(&owner.token, &server.id, "genel")
        .await
        .unwrap();
    let token = api
        .new_bot(&owner.token, &server.id, "zar", "Zar atar")
        .await
        .unwrap();

    let bot = Bot::new(&base, token.clone()).unwrap();
    let me = bot.me().await.unwrap();
    assert_eq!(me.server_id, server.id);
    let registered = bot
        .register_commands(&[
            Command::new("roll", "Rolls a die").usage("[sides]"),
            Command::new("ban", "Looks administrative"),
        ])
        .await
        .unwrap();
    assert_eq!(registered.count, 2);
    assert!(
        registered.warnings.iter().any(|w| w.name == "ban"),
        "{:?}",
        registered.warnings
    );
    assert!(matches!(
        bot.register_commands(&[Command::new("Roll", "")]).await,
        Err(BotError::Invalid(_))
    ));

    let mut events = bot.connect().await.unwrap();
    let ready = tokio::time::timeout(T, events.next()).await.unwrap();
    assert_eq!(
        ready,
        Some(BotEvent::Ready {
            bot_id: me.id.clone(),
            server_id: server.id.clone()
        })
    );

    let (person, _rx) = Realtime::connect(&base, &owner.token, T).await.unwrap();
    person.join_channel(&channel.id).await.unwrap();
    // Not a command of this bot: it does not hear it, nor the ordinary message.
    person
        .send_message(&server.id, &channel.id, "hello there", None, T)
        .await
        .unwrap();
    person
        .send_message(&server.id, &channel.id, "/weather now", None, T)
        .await
        .unwrap();
    let sent = person
        .send_message(&server.id, &channel.id, "/roll 20", None, T)
        .await
        .unwrap();
    let call = next_command(&mut events).await;
    assert_eq!(
        (call.name.as_str(), call.args.clone()),
        ("roll", vec!["20".to_owned()])
    );
    assert_eq!(
        (
            call.message_id.as_str(),
            call.channel_id.as_str(),
            call.user_id.as_str()
        ),
        (
            sent.message_id.as_str(),
            channel.id.as_str(),
            owner.user.id.as_str()
        )
    );

    let reply = bot.reply(&call.message_id, "🎲 17").await.unwrap();
    assert_eq!(
        (reply.channel_id.as_str(), reply.content.as_str()),
        (channel.id.as_str(), "🎲 17")
    );
    let page = api
        .messages(&owner.token, &channel.id, 20, None)
        .await
        .unwrap();
    assert!(
        page.messages.iter().any(|m| m.content == "🎲 17"),
        "the person sees the reply"
    );

    // A message that invoked nothing is not the bot's to answer.
    let other = person
        .send_message(&server.id, &channel.id, "no command", None, T)
        .await
        .unwrap();
    match bot.reply(&other.message_id, "sneaky").await {
        Err(BotError::Refused { status, .. }) => assert!((400..500).contains(&status), "{status}"),
        other => panic!("{other:?}"),
    }

    // A new token ends the old one.
    let fresh = api
        .new_bot_token(&owner.token, &server.id, &me.id)
        .await
        .unwrap();
    assert!(matches!(
        bot.me().await,
        Err(BotError::Refused { status: 401, .. })
    ));
    assert_eq!(
        Bot::new(&base, fresh).unwrap().me().await.unwrap().id,
        me.id
    );
    events.close().await;
    person.close().await;
}
