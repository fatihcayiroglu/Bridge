//! RTP plumbing for video on the voice session's PeerConnections: the paced encoder thread feeding
//! a VP8 track, keyframe requests from the SFU, and the receive loop (depacketize → decode → sink)
//! with PLI when the decoder needs a keyframe. Where the system of a phone writes and reads the pictures
//! (`outside-codec`), what it wrote is sent as it is, and what came is given to it put together.

use std::{
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use bytes::Bytes;
use tokio::sync::mpsc::error::TrySendError;
use webrtc::{
    media::Sample,
    peer_connection::RTCPeerConnection,
    rtcp::payload_feedbacks::{
        full_intra_request::FullIntraRequest, picture_loss_indication::PictureLossIndication,
    },
    rtp_transceiver::rtp_sender::RTCRtpSender,
    track::{
        track_local::track_local_static_sample::TrackLocalStaticSample, track_remote::TrackRemote,
    },
};

#[cfg(feature = "outside-codec")]
use super::outside::WrittenSource;
use super::{Codec, VideoKind, VideoSink, frames::Frames, packets::is_key};
#[cfg(vp8_codec)]
use super::{
    EncoderConfig, VideoSource,
    coder::{Coder, Reader, Told, Written},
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

/// What a sender leaves behind when it ends.
#[derive(Default)]
pub(crate) struct Left {
    /// The pictures still come: somebody else may send them on, in another codec.
    #[cfg(vp8_codec)]
    pub source: Mutex<Option<Box<dyn VideoSource>>>,
    /// Likewise, where the system writes them.
    #[cfg(feature = "outside-codec")]
    pub written: Mutex<Option<Box<dyn WrittenSource>>>,
    /// This computer does not write this codec at this size after all.
    pub refused: AtomicBool,
}

struct VideoSenderExit {
    kind: VideoKind,
    producer: String,
    stop: Arc<AtomicBool>,
    stats: Arc<Mutex<VoiceStats>>,
    left: Arc<Left>,
}

impl Drop for VideoSenderExit {
    fn drop(&mut self) {
        if self.stop.load(Ordering::Acquire) || self.left.refused.load(Ordering::Acquire) {
            return;
        }
        let key = self.kind.producer_key();
        let mut stats = self.stats.lock().unwrap();
        if stats.video_producers.get(key) == Some(&self.producer) {
            stats.video_sources_ended.push(key.to_owned());
        }
    }
}

/// Between two pictures; longer pauses are not told.
const LONGEST: Duration = Duration::from_secs(5);

/// A picture ready for the track: its bytes, whether it stands for itself, and until the next one.
type Ready = (Vec<u8>, bool, Duration);

/// Writes what was encoded to the track until the session or the producer stops.
fn spawn_writer(
    mut rx: tokio::sync::mpsc::Receiver<Ready>,
    track: Arc<TrackLocalStaticSample>,
    (key, own): (&'static str, String),
    stats: Arc<Mutex<VoiceStats>>,
    stop: Arc<AtomicBool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        while let Some((data, keyframe, duration)) = rx.recv().await {
            if stop.load(Ordering::Acquire) {
                break;
            }
            let bytes = data.len() as u64;
            if track
                .write_sample(&Sample {
                    data: Bytes::from(data),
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

/// What the system of a phone wrote → RTP for one producer. The source paces the thread; a source that does not
/// write the codec is refused, and its pictures are left for another.
#[cfg(feature = "outside-codec")]
pub(crate) fn spawn_written_sender(
    (kind, codec): (VideoKind, Codec),
    producer_id: String,
    (mut source, left): (Box<dyn WrittenSource>, Arc<Left>),
    track: Arc<TrackLocalStaticSample>,
    force_keyframe: Arc<AtomicBool>,
    stats: Arc<Mutex<VoiceStats>>,
    stop: Arc<AtomicBool>,
) -> tokio::task::JoinHandle<()> {
    let (tx, rx) = tokio::sync::mpsc::channel::<Ready>(VIDEO_QUEUE);
    let key = kind.producer_key();
    let (stop2, stats2, own) = (stop.clone(), stats.clone(), producer_id.clone());
    std::thread::Builder::new()
        .name(format!("bridge-video-out-{key}"))
        .spawn(move || {
            let id = producer_id.clone();
            let _exit = VideoSenderExit {
                kind,
                producer: producer_id,
                stop: stop2.clone(),
                stats: stats2.clone(),
                left: left.clone(),
            };
            force_keyframe.store(true, Ordering::Release);
            if !source.begin(codec, force_keyframe.clone()) {
                left.refused.store(true, Ordering::Release);
                *left.written.lock().unwrap() = Some(source);
                return;
            }
            while !stop2.load(Ordering::Acquire) {
                let Some(one) = source.next_written_until(&stop2) else {
                    // A codec change cancels the old transport, even when a static screen has no new frame.
                    if stop2.load(Ordering::Acquire) {
                        break;
                    }
                    return;
                };
                if stop2.load(Ordering::Acquire) {
                    break;
                }
                {
                    let mut stats = stats2.lock().unwrap();
                    let flow = stats.flows.entry(id.clone()).or_default();
                    flow.frames += 1;
                    flow.size = source.size();
                    flow.codec = Some(codec);
                }
                let lasts = one.lasts.min(LONGEST);
                if let Err(TrySendError::Full(_)) = tx.try_send((one.data, one.whole, lasts)) {
                    // The reference chain is broken for the receiver: restart it.
                    force_keyframe.store(true, Ordering::Release);
                    let mut stats = stats2.lock().unwrap();
                    *stats.video_frames_dropped.entry(key.into()).or_default() += 1;
                    stats.flows.entry(id.clone()).or_default().skipped += 1;
                }
            }
            *left.written.lock().unwrap() = Some(source);
        })
        .expect("spawn video sender thread");
    spawn_writer(rx, track, (key, own), stats, stop)
}

/// Capture → codec → RTP for one producer. The capture source paces the thread. Gives back the task
/// that writes what was encoded.
#[cfg(vp8_codec)]
pub(crate) fn spawn_video_sender(
    (kind, codec): (VideoKind, Codec),
    producer_id: String,
    (mut source, left): (Box<dyn VideoSource>, Arc<Left>),
    track: Arc<TrackLocalStaticSample>,
    force_keyframe: Arc<AtomicBool>,
    stats: Arc<Mutex<VoiceStats>>,
    stop: Arc<AtomicBool>,
) -> tokio::task::JoinHandle<()> {
    let (tx, rx) = tokio::sync::mpsc::channel::<Ready>(VIDEO_QUEUE);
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
                left: left.clone(),
            };
            let told = || -> Told {
                let (tx, stats) = (tx.clone(), stats2.clone());
                let (id, force_keyframe) = (id.clone(), force_keyframe.clone());
                Box::new(move |one: Written| {
                    {
                        let mut stats = stats.lock().unwrap();
                        let flow = stats.flows.entry(id.clone()).or_default();
                        flow.work += one.work;
                        flow.frames += 1;
                    }
                    let ready = (one.frame.data, one.frame.keyframe, one.lasts);
                    if let Err(TrySendError::Full(_)) = tx.try_send(ready) {
                        // The reference chain is broken for the receiver: restart it.
                        force_keyframe.store(true, Ordering::Release);
                        let mut stats = stats.lock().unwrap();
                        *stats.video_frames_dropped.entry(key.into()).or_default() += 1;
                        stats.flows.entry(id.clone()).or_default().skipped += 1;
                    }
                })
            };
            let mut encoder: Option<Coder> = None;
            let mut before: Option<Instant> = None;
            while !stop2.load(Ordering::Acquire) {
                let Some(frame) = source.next_frame() else {
                    return;
                };
                if stop2.load(Ordering::Acquire) {
                    break;
                }
                // Asked every time: a source may be changed while it is sent.
                let config = EncoderConfig {
                    width: frame.width,
                    height: frame.height,
                    fps: source.fps().max(1),
                    bitrate_kbps: source.bitrate_kbps(codec).unwrap_or(kind.bitrate_kbps()),
                };
                // The clock of the stream is that of the pictures, not of what was hoped for.
                let usual = Duration::from_secs(1) / config.fps;
                let took = before.map(|at| frame.captured.saturating_duration_since(at));
                let took = took.filter(|t| !t.is_zero()).unwrap_or(usual).min(LONGEST);
                before = Some(frame.captured);
                let fits = |e: &mut Coder| e.config() == config || e.retune(config);
                if !encoder.as_mut().is_some_and(fits) {
                    // The one before is let go first: a chip has only so many.
                    drop(encoder.take());
                    match Coder::new(codec, config, told()) {
                        Ok(e) => encoder = Some(e),
                        Err(_) if codec != Codec::Vp8 => {
                            left.refused.store(true, Ordering::Release);
                            break;
                        }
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
                match enc.send(&frame, key_now, took) {
                    Ok(()) => {
                        let mut stats = stats2.lock().unwrap();
                        let flow = stats.flows.entry(id.clone()).or_default();
                        flow.size = (frame.width, frame.height);
                        flow.codec = Some(codec);
                    }
                    Err(_) if codec != Codec::Vp8 => {
                        left.refused.store(true, Ordering::Release);
                        break;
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
            *left.source.lock().unwrap() = Some(source);
        })
        .expect("spawn video encoder thread");
    spawn_writer(rx, track, (key, own), stats, stop)
}

/// What is done with a picture that has arrived.
#[derive(Debug, PartialEq, Eq)]
enum Next {
    Decode,
    Skip,
    AskForWhole,
}

/// A picture is made from the one before it: after a pause only a whole one can be read, and it is asked for
/// once somebody looks again, not while nobody does.
fn next(wanted: bool, keyed: &mut bool, is_key: bool) -> Next {
    if !wanted {
        *keyed = false;
        return Next::Skip;
    }
    match *keyed || is_key {
        true => Next::Decode,
        false => Next::AskForWhole,
    }
}

/// Receive one remote track of pictures until it ends or the session stops.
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
    let codec = Codec::from_mime(&track.codec().capability.mime_type).unwrap_or(Codec::Vp8);
    let need_keyframe = Arc::new(AtomicBool::new(true));
    let mut take = if sink.reads_itself() {
        Take::Itself { keyed: false }
    } else {
        #[cfg(vp8_codec)]
        {
            Take::Decoder(spawn_decoder(
                codec,
                (producer.clone(), kind),
                sink.clone(),
                stats.clone(),
                need_keyframe.clone(),
            ))
        }
        // Nothing here reads them.
        #[cfg(not(vp8_codec))]
        return;
    };
    let mut frames = Frames::new(codec);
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
        frames.push(pkt);
        let now = Instant::now();
        while let Some((data, lost)) = frames.pop(now) {
            // One that stands for itself needs none of those that are lost.
            if lost && !is_key(codec, &data) {
                need_keyframe.store(true, Ordering::Release);
            }
            match &mut take {
                #[cfg(vp8_codec)]
                Take::Decoder(tx) => match tx.try_send((data, now)) {
                    Ok(()) => {}
                    // The decoder is behind: skipping a frame breaks the reference chain.
                    Err(std::sync::mpsc::TrySendError::Full(_)) => {
                        need_keyframe.store(true, Ordering::Release);
                        let mut s = stats.lock().unwrap();
                        s.flows.entry(producer.clone()).or_default().skipped += 1;
                    }
                    Err(std::sync::mpsc::TrySendError::Disconnected(_)) => return,
                },
                Take::Itself { keyed } => {
                    let whole = is_key(codec, &data);
                    match next(sink.wants(&producer), keyed, whole) {
                        Next::Skip => {}
                        Next::AskForWhole => need_keyframe.store(true, Ordering::Release),
                        Next::Decode if sink.on_written(&producer, kind, codec, &data, whole) => {
                            // The ones after it can be read from it on.
                            *keyed = true;
                            let mut s = stats.lock().unwrap();
                            *s.video_frames_decoded.entry(producer.clone()).or_default() += 1;
                            if whole {
                                *s.video_keyframes_received
                                    .entry(producer.clone())
                                    .or_default() += 1;
                            }
                            let flow = s.flows.entry(producer.clone()).or_default();
                            flow.frames += 1;
                            flow.codec = Some(codec);
                        }
                        Next::Decode => {
                            *keyed = false;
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
            }
        }
        if frames.ask(now) {
            need_keyframe.store(true, Ordering::Release);
        }
    }
}

/// Who reads what came: the decoder of this crate on its own thread, or the sink itself.
enum Take {
    #[cfg(vp8_codec)]
    Decoder(std::sync::mpsc::SyncSender<(Vec<u8>, Instant)>),
    Itself {
        keyed: bool,
    },
}

/// Decode on a plain thread: libvpx calls are blocking and CPU-bound.
#[cfg(vp8_codec)]
fn spawn_decoder(
    codec: Codec,
    (producer, kind): (String, VideoKind),
    sink: Arc<dyn VideoSink>,
    stats: Arc<Mutex<VoiceStats>>,
    need_keyframe: Arc<AtomicBool>,
) -> std::sync::mpsc::SyncSender<(Vec<u8>, Instant)> {
    let (tx, rx) = std::sync::mpsc::sync_channel::<(Vec<u8>, Instant)>(VIDEO_QUEUE);
    {
        std::thread::Builder::new()
            .name("bridge-video-dec".into())
            .spawn(move || {
                let Ok(mut dec) = Reader::new(codec) else {
                    return;
                };
                let mut keyed = false;
                while let Ok((data, arrived)) = rx.recv() {
                    let is_key = is_key(codec, &data);
                    match next(sink.wants(&producer), &mut keyed, is_key) {
                        Next::Decode => {}
                        Next::Skip => continue,
                        Next::AskForWhole => {
                            need_keyframe.store(true, Ordering::Release);
                            continue;
                        }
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
                                    flow.codec = Some(codec);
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
    tx
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_nobody_sees_is_not_decoded_and_comes_back_with_a_whole_picture() {
        let mut keyed = false;
        assert_eq!(next(true, &mut keyed, false), Next::AskForWhole);
        assert_eq!(next(true, &mut keyed, true), Next::Decode);
        keyed = true;
        assert_eq!(next(true, &mut keyed, false), Next::Decode);
        // Hidden: neither work nor questions, also for a whole one.
        for is_key in [false, true, false] {
            assert_eq!(next(false, &mut keyed, is_key), Next::Skip);
        }
        // Seen again: what follows a gap would be read as rubbish.
        assert_eq!(next(true, &mut keyed, false), Next::AskForWhole);
        assert_eq!(next(true, &mut keyed, true), Next::Decode);
    }
}
