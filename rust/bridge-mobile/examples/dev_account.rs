//! A fresh account on a test server for the native phones' own live tests (Kotlin and Swift): a person, a
//! server, a text channel and a voice channel (whose world the Swift test walks into). Prints `BRIDGE_DEV_USER=` and `BRIDGE_DEV_PASSWORD=` lines for `$GITHUB_ENV`.
//!
//! `BRIDGE_DEV_URL=http://127.0.0.1:3000 cargo run -q -p bridge-mobile --example dev_account`
//!
//! Registration is a test fixture: it fails on a server with CAPTCHA, by design.

use bridge_net::{Api, random_id};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let base = std::env::var("BRIDGE_DEV_URL")
        .ok()
        .filter(|url| !url.trim().is_empty())
        .expect("BRIDGE_DEV_URL must name the isolated test server");
    let api = Api::new(&base).expect("the address");
    let name = format!("native_{}", &random_id("x")[2..12]);
    let password = format!("Nt-{}!", &random_id("p")[2..18]);
    let me = api
        .register(&name, &password, "Telefon Çağrı")
        .await
        .expect("registered");
    let server = api
        .create_server(&me.token, "Telefon")
        .await
        .expect("a server");
    api.create_channel(&me.token, &server.id, "genel")
        .await
        .expect("a channel");
    api.create_channel_of_kind(&me.token, &server.id, "Dünya", "voice")
        .await
        .expect("a voice channel");
    println!("BRIDGE_DEV_USER={name}");
    println!("BRIDGE_DEV_PASSWORD={password}");
}
