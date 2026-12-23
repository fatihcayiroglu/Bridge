//! The native end of a call for `tests/fixtures/call-browser.mjs`: signals go over stdin and stdout,
//! one JSON object in a line, as the server would pass them on. `call_peer caller|callee`.

use std::{sync::Arc, time::Duration};

use bridge_voice::{
    MeterSink, ToneSource,
    direct::{CallSignal, DirectCall, IceConfig},
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    sync::mpsc::unbounded_channel,
    time::{Instant, interval},
};

const TONE: f32 = 440.0;
const LIMIT: Duration = Duration::from_secs(40);

fn tell(key: &str, value: Value) {
    println!("{}", json!({ key: value }));
}

#[tokio::main]
async fn main() -> bridge_voice::Result<()> {
    let caller = std::env::args().nth(1).as_deref() == Some("caller");
    let (tx, mut signals) = unbounded_channel();
    let heard = MeterSink::default();
    let source = Box::new(ToneSource::new(TONE, 8000.0));
    let sink = Arc::new(heard.clone());
    let call = DirectCall::new(IceConfig::default(), source, sink, tx).await?;
    if caller {
        tell("offer", call.offer().await?);
    }
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut tick = interval(Duration::from_millis(250));
    let end = Instant::now() + LIMIT;
    while Instant::now() < end {
        tokio::select! {
            line = lines.next_line() => {
                let Ok(Some(line)) = line else { break };
                let signal: Value = serde_json::from_str(&line).expect("a JSON line");
                if signal["offer"].is_object() {
                    tell("answer", call.answer(&signal["offer"]).await?);
                } else if signal["answer"].is_object() {
                    call.answered(&signal["answer"]).await?;
                } else if signal["candidate"].is_object() {
                    call.candidate(&signal["candidate"]).await?;
                }
            }
            Some(signal) = signals.recv() => match signal {
                CallSignal::Candidate(candidate) => tell("candidate", candidate),
                CallSignal::Connected => tell("connected", json!(true)),
                CallSignal::Failed => tell("failed", json!(true)),
            },
            _ = tick.tick() => {
                if let Some(level) = heard.snapshot().get("peer") {
                    let hz = level.estimated_frequency_hz;
                    tell("heard", json!({ "frames": level.frames, "hz": hz }));
                }
            }
        }
    }
    call.close().await;
    Ok(())
}
