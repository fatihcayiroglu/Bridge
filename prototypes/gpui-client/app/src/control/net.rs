//! The worker's network: signaling events and the input path through the media server.

use std::{future::Future, sync::Arc, time::Instant};

use bridge_controller_pass::{GameInput, e2e::ViewerInput};
use bridge_net::Realtime;
use bridge_voice::control::{ControlReceiver, ControlSender};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};

/// Runs until its input ends. Frames are encrypted end to end; there is no other path than the
/// media server, and a refusal there is an error, not a reason to try something else.
pub(crate) trait ControlNet: Send + Sync + 'static {
    fn emit(&self, event: &'static str, payload: Value) -> impl Future<Output = ()> + Send;

    /// The controller's path. `ready` fires when it is open; it closes when `inputs` does.
    fn run_sender(
        &self,
        channel_id: String,
        grant_id: String,
        session: ViewerInput,
        started: Instant,
        ready: oneshot::Sender<()>,
        inputs: mpsc::Receiver<GameInput>,
    ) -> impl Future<Output = Result<(), String>> + Send;

    /// The host's path. `consume` brings the server's `controlpass:input-consume`; it closes when
    /// `frames` or `consume` does.
    fn run_receiver(
        &self,
        channel_id: String,
        grant_id: String,
        consume: oneshot::Receiver<Value>,
        frames: mpsc::Sender<Vec<u8>>,
    ) -> impl Future<Output = Result<(), String>> + Send;
}

pub(crate) struct SfuNet(pub Arc<Realtime>);

impl ControlNet for SfuNet {
    async fn emit(&self, event: &'static str, payload: Value) {
        // A lost connection ends the voice room, and with it control, on its own.
        let _ = self.0.emit(event, payload).await;
    }

    async fn run_sender(
        &self,
        channel_id: String,
        grant_id: String,
        mut session: ViewerInput,
        started: Instant,
        ready: oneshot::Sender<()>,
        mut inputs: mpsc::Receiver<GameInput>,
    ) -> Result<(), String> {
        // Not cancelled half way: the connection must be closed properly.
        let sender = ControlSender::open(self.0.clone(), &channel_id, &grant_id)
            .await
            .map_err(|e| e.to_string())?;
        let _ = ready.send(());
        let mut result = Ok(());
        while let Some(input) = inputs.recv().await {
            let clock = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            if let Err(e) = sender.send(&mut session, &input, clock).await {
                result = Err(e.to_string());
                break;
            }
        }
        session.end();
        sender.close().await;
        result
    }

    async fn run_receiver(
        &self,
        channel_id: String,
        grant_id: String,
        consume: oneshot::Receiver<Value>,
        frames: mpsc::Sender<Vec<u8>>,
    ) -> Result<(), String> {
        let mut receiver = ControlReceiver::open(self.0.clone(), &channel_id, &grant_id)
            .await
            .map_err(|e| e.to_string())?;
        let result = match consume.await {
            Ok(payload) => receiver.attach(&payload).await.map_err(|e| e.to_string()),
            // The grant ended first.
            Err(_) => {
                receiver.close().await;
                return Ok(());
            }
        };
        if result.is_ok() {
            loop {
                tokio::select! {
                    () = frames.closed() => break,
                    frame = receiver.frame() => {
                        let Some(frame) = frame else { break };
                        if frames.send(frame).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
        receiver.close().await;
        result
    }
}
