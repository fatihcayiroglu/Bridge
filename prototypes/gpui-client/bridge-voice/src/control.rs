//! Controller Pass input through the media server: a data-only WebRTC transport per grant.
//!
//! Only end-to-end encrypted frames travel here. [`ControlSender`] takes an input event together
//! with the [`ViewerInput`] that seals it, so there is no way to send plaintext, and the host opens
//! frames with `HostInput::receive`. Both ends connect to the SFU the call already uses; when the
//! server refuses (no grant, or a call that is not on the media server) the open fails with that
//! refusal. There is deliberately no direct-connection fallback.

use std::{sync::Arc, time::Duration};

use bridge_controller_pass::{
    GameInput,
    e2e::{MAX_FRAME_BYTES, ViewerInput},
};
use bridge_net::Realtime;
use bytes::Bytes;
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};
use webrtc::{
    data_channel::{
        RTCDataChannel, data_channel_init::RTCDataChannelInit,
        data_channel_message::DataChannelMessage,
    },
    peer_connection::{RTCPeerConnection, sdp::session_description::RTCSessionDescription},
};

use crate::{
    Result, VoiceError, sdp,
    session::{local_sdp, new_pc, wait_connected},
};

const T: Duration = Duration::from_secs(15);
const LABEL: &str = "controller-pass";
/// The controller's only stream on its own transport.
const STREAM_ID: u16 = 1;
/// More than a second of input at the host's rate limit; anything beyond is dropped.
const QUEUE: usize = 256;

fn channel_init(stream_id: u16) -> RTCDataChannelInit {
    // Ordered and reliable: a key release must not be lost or overtaken.
    RTCDataChannelInit {
        ordered: Some(true),
        negotiated: Some(stream_id),
        ..Default::default()
    }
}

/// One end's transport for one grant.
struct Link {
    rt: Arc<Realtime>,
    channel_id: String,
    grant_id: String,
    pc: Arc<RTCPeerConnection>,
}

impl Link {
    async fn call(&self, event: &str, mut payload: Value, response: &str) -> Result<Value> {
        payload["channelId"] = json!(self.channel_id);
        payload["grantId"] = json!(self.grant_id);
        Ok(self.rt.request(event, payload, response, T).await?)
    }

    /// Asks for the transport, then runs `connect`; a failure closes the local connection.
    async fn open(
        rt: Arc<Realtime>,
        channel_id: &str,
        grant_id: &str,
        role: &str,
    ) -> Result<(Self, Value)> {
        let link = Self {
            rt,
            channel_id: channel_id.to_owned(),
            grant_id: grant_id.to_owned(),
            pc: new_pc().await?,
        };
        let transport = link
            .call(
                "controlpass:input-open",
                json!({}),
                "controlpass:input-transport",
            )
            .await;
        match transport {
            Ok(t) if t["role"] == role => Ok((link, t)),
            other => {
                link.close().await;
                Err(other.err().unwrap_or_else(|| {
                    VoiceError::Protocol("control transport for the other role".into())
                }))
            }
        }
    }

    async fn connect(&self, local: &str) -> Result<()> {
        self.call(
            "controlpass:input-connect",
            json!({ "dtlsParameters": sdp::local_dtls_parameters(local)? }),
            "controlpass:input-connected",
        )
        .await?;
        Ok(())
    }

    async fn close(&self) {
        let _ = tokio::time::timeout(Duration::from_secs(2), self.pc.close()).await;
    }
}

/// The controller's end.
pub struct ControlSender {
    link: Link,
    channel: Arc<RTCDataChannel>,
}

impl ControlSender {
    /// Opens the input path of a grant this connection holds as the controller.
    pub async fn open(rt: Arc<Realtime>, channel_id: &str, grant_id: &str) -> Result<Self> {
        let (link, transport) = Link::open(rt, channel_id, grant_id, "controller").await?;
        match Self::set_up(&link, &transport).await {
            Ok(channel) => Ok(Self { link, channel }),
            Err(e) => {
                link.close().await;
                Err(e)
            }
        }
    }

    async fn set_up(link: &Link, transport: &Value) -> Result<Arc<RTCDataChannel>> {
        let channel = link
            .pc
            .create_data_channel(LABEL, Some(channel_init(STREAM_ID)))
            .await?;
        let (opened, mut is_open) = watch::channel(false);
        channel.on_open(Box::new(move || {
            let _ = opened.send(true);
            Box::pin(async {})
        }));
        let offer = link.pc.create_offer(None).await?;
        let local = local_sdp(&link.pc, offer).await?;
        let mid = sdp::sdp_attr(&local, "a=mid:").unwrap_or("0").to_owned();
        link.connect(&local).await?;
        link.pc
            .set_remote_description(RTCSessionDescription::answer(sdp::data_section(
                transport, &mid, "passive",
            )?)?)
            .await?;
        wait_connected(&link.pc).await?;
        link.call(
            "controlpass:input-produce",
            json!({ "sctpStreamParameters": { "streamId": STREAM_ID, "ordered": true } }),
            "controlpass:input-produced",
        )
        .await?;
        tokio::time::timeout(T, is_open.wait_for(|open| *open))
            .await
            .map_err(|_| VoiceError::Timeout("control channel".into()))?
            .map_err(|_| VoiceError::WebRtc("control channel closed".into()))?;
        Ok(channel)
    }

    /// Seals and sends one event. Fails before the code is confirmed and once control has ended.
    pub async fn send(
        &self,
        session: &mut ViewerInput,
        input: &GameInput,
        clock_ms: u64,
    ) -> Result<()> {
        let frame = session
            .seal(input, clock_ms)
            .map_err(|e| VoiceError::Protocol(e.to_string()))?;
        self.channel.send(&Bytes::from(frame)).await?;
        Ok(())
    }

    pub async fn close(&self) {
        self.link.close().await;
    }
}

/// The host's end.
pub struct ControlReceiver {
    link: Link,
    frames: Option<(Arc<RTCDataChannel>, mpsc::Receiver<Vec<u8>>)>,
}

impl ControlReceiver {
    /// Opens the input path of a grant this connection issued as the host.
    pub async fn open(rt: Arc<Realtime>, channel_id: &str, grant_id: &str) -> Result<Self> {
        let (link, transport) = Link::open(rt, channel_id, grant_id, "host").await?;
        match Self::set_up(&link, &transport).await {
            Ok(()) => Ok(Self { link, frames: None }),
            Err(e) => {
                link.close().await;
                Err(e)
            }
        }
    }

    async fn set_up(link: &Link, transport: &Value) -> Result<()> {
        link.pc
            .set_remote_description(RTCSessionDescription::offer(sdp::data_section(
                transport, "0", "actpass",
            )?)?)
            .await?;
        let answer = link.pc.create_answer(None).await?;
        let local = local_sdp(&link.pc, answer).await?;
        link.connect(&local).await?;
        wait_connected(&link.pc).await
    }

    /// `controlpass:input-consume`: the controller's channel exists; start receiving it.
    pub async fn attach(&mut self, consume: &Value) -> Result<()> {
        if consume["grantId"] != self.link.grant_id.as_str() || self.frames.is_some() {
            return Err(VoiceError::Protocol("unexpected control channel".into()));
        }
        let stream_id = consume["sctpStreamParameters"]["streamId"]
            .as_u64()
            .and_then(|id| u16::try_from(id).ok())
            .ok_or_else(|| VoiceError::Protocol("control channel without a stream".into()))?;
        let channel = self
            .link
            .pc
            .create_data_channel(LABEL, Some(channel_init(stream_id)))
            .await?;
        let (tx, rx) = mpsc::channel(QUEUE);
        channel.on_message(Box::new(move |message: DataChannelMessage| {
            // Never blocks the connection: the host's gate drops an excess anyway.
            if message.data.len() <= MAX_FRAME_BYTES {
                let _ = tx.try_send(message.data.to_vec());
            }
            Box::pin(async {})
        }));
        self.frames = Some((channel, rx));
        Ok(())
    }

    /// The next encrypted frame, for `HostInput::receive`. Pending until one arrives.
    pub async fn frame(&mut self) -> Option<Vec<u8>> {
        self.frames.as_mut()?.1.recv().await
    }

    pub async fn close(&self) {
        self.link.close().await;
    }
}
