//! RTP plumbing for video on the voice session's PeerConnections: the paced encoder thread feeding
//! a VP8 track, keyframe requests from the SFU, and the receive loop (depacketize → decode → sink)
//! with PLI when the decoder needs a keyframe.

use std::{
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use bytes::Bytes;
use webrtc::{
    media::{Sample, io::sample_builder::SampleBuilder},
    peer_connection::RTCPeerConnection,
    rtcp::payload_feedbacks::{
        full_intra_request::FullIntraRequest, picture_loss_indication::PictureLossIndication,
    },
    rtp::codecs::vp8::Vp8Packet,
    rtp_transceiver::rtp_sender::RTCRtpSender,
    track::{
        track_local::track_local_static_sample::TrackLocalStaticSample, track_remote::TrackRemote,
    },
};

use super::{
    EncodedFrame, EncoderConfig, VideoKind, VideoSink, VideoSource, Vp8Decoder, Vp8Encoder,
};
use crate::session::{Gaps, Jitter, VoiceStats};

/// Encoded frames buffered between the encoder thread and the RTP writer. Small: a frame that
/// cannot be queued is dropped and the next one is forced to a keyframe, so latency never grows.
const VIDEO_QUEUE: usize = 4;
/// Minimum gap between two PLIs for one consumer (mediasoup also rate-limits keyframe requests).
const PLI_INTERVAL: Duration = Duration::from_millis(500);

/// Forward keyframe requests (PLI/FIR) the SFU sends for our producer to the encoder thread.
/// Reading RTCP also drives webrtc-rs's sender interceptors (NACK responder, sender reports).
pub(crate) fn spawn_rtcp_reader(
    sender: Arc<RTCRtpSender>,
    force_keyframe: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        while !stop.load(Ordering::Relaxed) {
            let Ok((packets, _)) = sender.read_rtcp().await else {
                break;
            };
            for p in packets {
                let any = p.as_any();
                if any.downcast_ref::<PictureLossIndication>().is_some()
                    || any.downcast_ref::<FullIntraRequest>().is_some()
                {
                    force_keyframe.store(true, Ordering::Release);
                }
            }
        }
    })
}

struct VideoSenderExit {
    kind: VideoKind,
    producer: String,
    stop: Arc<AtomicBool>,
    stats: Arc<Mutex<VoiceStats>>,
}

impl Drop for VideoSenderExit {
    fn drop(&mut self) {
        if self.stop.load(Ordering::Acquire) {
            return;
        }
        let key = self.kind.producer_key();
        let mut stats = self.stats.lock().unwrap();
        if stats.video_producers.get(key) == Some(&self.producer) {
            stats.video_sources_ended.push(key.to_owned());
        }
    }
}

/// A picture of 8K that stands for itself takes thousands of packets, and none of it is of use before
/// the last one is there. What is missing is waited for by time, so that a small picture does not
/// stand still until thousands of others came.
const MOST_PACKETS: u16 = 8192;
const LATE: Duration = Duration::from_millis(600);
/// Between two pictures; longer pauses are not told.
const LONGEST: Duration = Duration::from_secs(5);

/// Capture → VP8 → RTP for one producer. The capture source paces the thread. Gives back the task
/// that writes what was encoded.
pub(crate) fn spawn_video_sender(
    kind: VideoKind,
    producer_id: String,
    mut source: Box<dyn VideoSource>,
    track: Arc<TrackLocalStaticSample>,
    force_keyframe: Arc<AtomicBool>,
    stats: Arc<Mutex<VoiceStats>>,
    stop: Arc<AtomicBool>,
) -> tokio::task::JoinHandle<()> {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<(EncodedFrame, Duration)>(VIDEO_QUEUE);
    let key = kind.producer_key();
    let stop2 = stop.clone();
    let stats2 = stats.clone();
    let own = producer_id.clone();
    std::thread::Builder::new()
        .name(format!("bridge-video-enc-{key}"))
        .spawn(move || {
            let id = producer_id.clone();
            let _exit = VideoSenderExit {
                kind,
                producer: producer_id,
                stop: stop2.clone(),
                stats: stats2.clone(),
            };
            let mut encoder: Option<Vp8Encoder> = None;
            let mut before: Option<Instant> = None;
            while !stop2.load(Ordering::Acquire) {
                let Some(frame) = source.next_frame() else {
                    return;
                };
                if stop2.load(Ordering::Acquire) {
                    return;
                }
                // Asked every time: a source may be changed while it is sent.
                let config = EncoderConfig {
                    width: frame.width,
                    height: frame.height,
                    fps: source.fps().max(1),
                    bitrate_kbps: source.bitrate_kbps().unwrap_or(kind.bitrate_kbps()),
                };
                // The clock of the stream is that of the pictures, not of what was hoped for.
                let usual = Duration::from_secs(1) / config.fps;
                let took = before.map(|at| frame.captured.saturating_duration_since(at));
                let took = took.filter(|t| !t.is_zero()).unwrap_or(usual).min(LONGEST);
                before = Some(frame.captured);
                if encoder.as_ref().is_none_or(|e| e.config() != config) {
                    match Vp8Encoder::new(config) {
                        Ok(e) => encoder = Some(e),
                        Err(e) => {
                            stats2
                                .lock()
                                .unwrap()
                                .video_errors
                                .push(format!("{key} encoder: {e}"));
                            return;
                        }
                    }
                }
                let enc = encoder.as_mut().expect("encoder");
                let key_now = force_keyframe.swap(false, Ordering::AcqRel);
                let began = Instant::now();
                match enc.encode(&frame, key_now) {
                    Ok(packets) => {
                        {
                            let mut stats = stats2.lock().unwrap();
                            let flow = stats.flows.entry(id.clone()).or_default();
                            flow.work += began.elapsed();
                            flow.frames += 1;
                            flow.size = (frame.width, frame.height);
                        }
                        for pkt in packets {
                            match tx.try_send((pkt, took)) {
                                Ok(()) => {}
                                Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => {
                                    // The reference chain is broken for the receiver: restart it.
                                    force_keyframe.store(true, Ordering::Release);
                                    let mut stats = stats2.lock().unwrap();
                                    *stats.video_frames_dropped.entry(key.into()).or_default() += 1;
                                    stats.flows.entry(id.clone()).or_default().skipped += 1;
                                }
                                Err(_) => return,
                            }
                        }
                    }
                    Err(e) => {
                        stats2
                            .lock()
                            .unwrap()
                            .video_errors
                            .push(format!("{key} encode: {e}"));
                        return;
                    }
                }
            }
        })
        .expect("spawn video encoder thread");
    tokio::spawn(async move {
        while let Some((pkt, duration)) = rx.recv().await {
            if stop.load(Ordering::Acquire) {
                break;
            }
            let (keyframe, bytes) = (pkt.keyframe, pkt.data.len() as u64);
            if track
                .write_sample(&Sample {
                    data: Bytes::from(pkt.data),
                    duration,
                    ..Default::default()
                })
                .await
                .is_ok()
            {
                let mut s = stats.lock().unwrap();
                *s.video_frames_sent.entry(key.into()).or_default() += 1;
                s.flows.entry(own.clone()).or_default().bytes += bytes;
                if keyframe {
                    *s.video_keyframes_sent.entry(key.into()).or_default() += 1;
                }
            }
        }
    })
}

/// Receive one remote VP8 track until it ends or the session stops.
pub(crate) async fn receive_video(
    track: Arc<TrackRemote>,
    producer: String,
    kind: VideoKind,
    pc: Weak<RTCPeerConnection>,
    sink: Arc<dyn VideoSink>,
    stats: Arc<Mutex<VoiceStats>>,
    stop: Arc<AtomicBool>,
) {
    let ssrc = track.ssrc();
    let need_keyframe = Arc::new(AtomicBool::new(true));
    // Decode on a plain thread: libvpx calls are blocking and CPU-bound.
    let (tx, rx) = std::sync::mpsc::sync_channel::<(Bytes, Instant)>(VIDEO_QUEUE);
    {
        let (producer, sink, stats, need_keyframe) = (
            producer.clone(),
            sink.clone(),
            stats.clone(),
            need_keyframe.clone(),
        );
        std::thread::Builder::new()
            .name("bridge-video-dec".into())
            .spawn(move || {
                let Ok(mut dec) = Vp8Decoder::new() else {
                    return;
                };
                let mut keyed = false;
                while let Ok((data, arrived)) = rx.recv() {
                    // A VP8 keyframe has bit 0 of the first payload byte clear.
                    let is_key = data.first().is_some_and(|b| b & 1 == 0);
                    if !keyed && !is_key {
                        need_keyframe.store(true, Ordering::Release);
                        continue;
                    }
                    let began = Instant::now();
                    match dec.decode(&data, arrived) {
                        Ok(frames) => {
                            keyed = true;
                            let took = began.elapsed();
                            for f in frames {
                                {
                                    let mut s = stats.lock().unwrap();
                                    *s.video_frames_decoded.entry(producer.clone()).or_default() +=
                                        1;
                                    s.video_last_size
                                        .insert(producer.clone(), (f.width, f.height));
                                    let flow = s.flows.entry(producer.clone()).or_default();
                                    flow.frames += 1;
                                    flow.work += took;
                                    flow.size = (f.width, f.height);
                                    if is_key {
                                        *s.video_keyframes_received
                                            .entry(producer.clone())
                                            .or_default() += 1;
                                    }
                                }
                                sink.on_video_frame(&producer, kind, &f);
                            }
                        }
                        Err(_) => {
                            keyed = false;
                            need_keyframe.store(true, Ordering::Release);
                            *stats
                                .lock()
                                .unwrap()
                                .video_decode_errors
                                .entry(producer.clone())
                                .or_default() += 1;
                        }
                    }
                }
            })
            .expect("spawn video decoder thread");
    }
    let mut builder =
        SampleBuilder::new(MOST_PACKETS, Vp8Packet::default(), 90_000).with_max_time_delay(LATE);
    let mut last_pli: Option<Instant> = None;
    let (mut gaps, mut jitter) = (Gaps::default(), Jitter::new(90_000));
    while !stop.load(Ordering::Relaxed) {
        if need_keyframe.load(Ordering::Acquire)
            && last_pli.is_none_or(|t| t.elapsed() >= PLI_INTERVAL)
            && let Some(pc) = pc.upgrade()
        {
            let pli = PictureLossIndication {
                sender_ssrc: 0,
                media_ssrc: ssrc,
            };
            if pc.write_rtcp(&[Box::new(pli)]).await.is_ok() {
                need_keyframe.store(false, Ordering::Release);
                last_pli = Some(Instant::now());
                *stats
                    .lock()
                    .unwrap()
                    .video_plis_sent
                    .entry(producer.clone())
                    .or_default() += 1;
            }
        }
        let read = tokio::time::timeout(PLI_INTERVAL, track.read_rtp()).await;
        let pkt = match read {
            Err(_) => continue, // no RTP for a while: loop to re-check stop / PLI
            Ok(Ok((pkt, _))) => pkt,
            Ok(Err(_)) => break,
        };
        let lost = gaps.after(pkt.header.sequence_number);
        let jitter = jitter.after(Instant::now(), pkt.header.timestamp);
        {
            let mut s = stats.lock().unwrap();
            *s.received_rtp.entry(producer.clone()).or_default() += 1;
            s.lost_rtp.insert(producer.clone(), lost);
            let flow = s.flows.entry(producer.clone()).or_default();
            flow.bytes += pkt.payload.len() as u64;
            flow.jitter = jitter;
        }
        builder.push(pkt);
        while let Some(sample) = builder.pop() {
            if sample.prev_dropped_packets > 0 {
                need_keyframe.store(true, Ordering::Release);
            }
            match tx.try_send((sample.data, Instant::now())) {
                Ok(()) => {}
                // The decoder is behind: skipping a frame breaks the reference chain.
                Err(std::sync::mpsc::TrySendError::Full(_)) => {
                    need_keyframe.store(true, Ordering::Release);
                    let mut s = stats.lock().unwrap();
                    s.flows.entry(producer.clone()).or_default().skipped += 1;
                }
                Err(std::sync::mpsc::TrySendError::Disconnected(_)) => return,
            }
        }
    }
}
