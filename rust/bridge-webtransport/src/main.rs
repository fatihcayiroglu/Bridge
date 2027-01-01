//! The WebTransport door beside Bridge's Node server (D10-05-02). Run it with the `BRIDGE_WEBTRANSPORT_*` settings
//! described in docs/WEBTRANSPORT.md; without them it does not start.

use std::process::ExitCode;

#[tokio::main]
async fn main() -> ExitCode {
    let config = match bridge_webtransport::Config::from_env(|name| std::env::var(name).ok()) {
        Ok(config) => config,
        Err(error) => {
            eprintln!("bridge-webtransport: {error}");
            return ExitCode::from(2);
        }
    };
    eprintln!(
        "bridge-webtransport: listening on udp {} for {} page(s), relaying to {}",
        config.listen,
        config.origins.len(),
        config.relay
    );
    tokio::select! {
        result = bridge_webtransport::run(config) => match result {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("bridge-webtransport: {error}");
                ExitCode::FAILURE
            }
        },
        _ = tokio::signal::ctrl_c() => ExitCode::SUCCESS,
    }
}
