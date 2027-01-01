//! Pictures in a call on the phones: the camera, and the others' cameras and screens. The phone's own system writes
//! and reads them (Android's MediaCodec, iOS's VideoToolbox); this crate only carries what it wrote, over the
//! desktop's media session (`bridge-voice`, feature `outside-codec`), and hands back what came, whole pictures put
//! together from their packets.
//!
//! * Before a call the app tells which codecs its system reads and writes ([`Bridge::set_video_codecs`]).
//! * [`Bridge::start_camera`] publishes the camera; the app then asks [`Bridge::camera_ask`] as often as it writes,
//!   to know the codec and whether a picture that stands for itself is wanted, and hands each written picture to
//!   [`Bridge::camera_written`]: VP8 as libvpx writes it, H.264 in Annex B with the parameter sets before a picture
//!   that stands for itself.
//! * The others' pictures are taken with [`Bridge::call_pictures`], as they came; [`crate::CallView`] lists whose
//!   pictures there are, and which of them this phone cannot read.
//! * The same camera and the same pictures serve a call between two people with pictures (`ring.rs`), whose
//!   connection goes straight to the other side; [`crate::RingView`] lists the other's pictures there.

use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Condvar, Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bridge_voice::video::{
    Codec, I420Frame, VideoKind, VideoSink,
    outside::{self, Written, WrittenSource},
};

use crate::{Bridge, Changed, Trouble, bridge::Inner};

/// The most written pictures kept for sending: a stalled sender does not make the call late, it skips.
const WRITTEN_KEPT: usize = 8;
/// The most pictures kept of each producer until the app takes them; past that the oldest go and a picture that
/// stands for itself is asked for, since the chain of references is broken.
const PICTURES_KEPT: usize = 30;
/// The most bytes of a picture taken.
pub const PICTURE_AT_MOST: usize = 4 * 1024 * 1024;
/// The longest a picture is said to last.
const LASTS_AT_MOST: Duration = Duration::from_secs(1);

/// A codec of pictures.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum VideoCodec {
    Vp8,
    H264,
}

impl From<VideoCodec> for Codec {
    fn from(codec: VideoCodec) -> Self {
        match codec {
            VideoCodec::Vp8 => Codec::Vp8,
            VideoCodec::H264 => Codec::H264,
        }
    }
}

impl From<Codec> for VideoCodec {
    fn from(codec: Codec) -> Self {
        match codec {
            Codec::Vp8 => VideoCodec::Vp8,
            Codec::H264 => VideoCodec::H264,
        }
    }
}

/// What the camera's writer is asked for now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct CameraAsk {
    /// The codec to write in. It can change during a call (somebody came who cannot show the other).
    pub codec: VideoCodec,
    /// The next picture should stand for itself.
    pub whole: bool,
    /// How many times the codec was chosen: a new one asks for the writer to be set up again.
    pub turn: u32,
}

/// One of the others' pictures, as it was written.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct CallPicture {
    pub producer_id: String,
    pub codec: VideoCodec,
    /// It stands for itself: a reader can begin with it.
    pub whole: bool,
    pub data: Vec<u8>,
}

/// Whose pictures there are in the call.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct CallVideo {
    pub producer_id: String,
    pub user_id: String,
    /// A screen, not a camera.
    pub screen: bool,
    /// They come in a codec that this phone's system does not read.
    pub unreadable: bool,
}

/// The camera as the session sees it: the app's writer hands its pictures over here.
#[derive(Debug, Default)]
pub(crate) struct Camera {
    state: Mutex<CameraState>,
    came: Condvar,
}

#[derive(Debug, Default)]
pub(crate) struct CameraState {
    codec: Option<Codec>,
    whole: Option<Arc<AtomicBool>>,
    turn: u32,
    pub(crate) size: (u32, u32),
    kept: VecDeque<Written>,
    ended: bool,
}

impl Camera {
    pub(crate) fn state(&self) -> std::sync::MutexGuard<'_, CameraState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn ask(&self) -> Option<CameraAsk> {
        let state = self.state();
        if state.ended {
            return None;
        }
        Some(CameraAsk {
            codec: state.codec?.into(),
            whole: state
                .whole
                .as_ref()
                .is_some_and(|whole| whole.load(Ordering::Acquire)),
            turn: state.turn,
        })
    }

    /// A picture the app wrote. `false`: not in the codec asked for, or the camera ended; it goes.
    fn written(&self, codec: Codec, data: Vec<u8>, whole: bool, lasts: Duration) -> bool {
        self.written_at(None, codec, data, whole, lasts)
    }

    fn written_at(
        &self,
        turn: Option<u32>,
        codec: Codec,
        data: Vec<u8>,
        whole: bool,
        lasts: Duration,
    ) -> bool {
        let mut state = self.state();
        if state.ended
            || turn.is_some_and(|turn| turn != state.turn)
            || state.codec != Some(codec)
            || data.is_empty()
            || data.len() > PICTURE_AT_MOST
        {
            return false;
        }
        if whole && let Some(asked) = &state.whole {
            asked.store(false, Ordering::Release);
        }
        state.kept.push_back(Written {
            data,
            whole,
            lasts: lasts.min(LASTS_AT_MOST),
        });
        if state.kept.len() > WRITTEN_KEPT {
            state.kept.pop_front();
            // What follows refers to what went.
            if let Some(asked) = &state.whole {
                asked.store(true, Ordering::Release);
            }
        }
        drop(state);
        self.came.notify_all();
        true
    }

    pub(crate) fn end(&self) {
        let mut state = self.state();
        state.ended = true;
        state.kept.clear();
        drop(state);
        self.came.notify_all();
    }
}

/// The session's side of the camera.
pub(crate) struct CameraFeed(pub(crate) Arc<Camera>);

impl WrittenSource for CameraFeed {
    fn begin(&mut self, codec: Codec, whole: Arc<AtomicBool>) -> bool {
        let mut state = self.0.state();
        if state.ended {
            return false;
        }
        state.codec = Some(codec);
        state.whole = Some(whole);
        state.turn = state.turn.wrapping_add(1);
        // What was written in another codec is of no use now.
        state.kept.clear();
        true
    }

    fn next_written(&mut self) -> Option<Written> {
        self.next_written_until(&AtomicBool::new(false))
    }

    fn next_written_until(&mut self, stop: &AtomicBool) -> Option<Written> {
        let mut state = self.0.state();
        loop {
            if state.ended || stop.load(Ordering::Acquire) {
                return None;
            }
            if let Some(one) = state.kept.pop_front() {
                return Some(one);
            }
            state = self
                .0
                .came
                .wait_timeout(state, Duration::from_millis(50))
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }

    fn size(&self) -> (u32, u32) {
        self.0.state().size
    }
}

/// The others' pictures, until the app takes them.
#[derive(Debug, Default)]
pub(crate) struct Pictures {
    kept: Mutex<HashMap<String, Kept>>,
}

#[derive(Debug, Default)]
struct Kept {
    kind: Option<VideoKind>,
    codec: Option<Codec>,
    pictures: VecDeque<CallPicture>,
    /// The app's reader lost its way: a picture that stands for itself is asked for with the next one.
    lost: bool,
}

impl Pictures {
    fn kept(&self) -> std::sync::MutexGuard<'_, HashMap<String, Kept>> {
        self.kept.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Takes what came, oldest first.
    pub(crate) fn take(&self) -> Vec<CallPicture> {
        let mut kept = self.kept();
        kept.values_mut()
            .flat_map(|one| one.pictures.drain(..))
            .collect()
    }

    /// Whose pictures came, and in which codec.
    pub(crate) fn seen(&self) -> Vec<(String, VideoKind, Codec)> {
        self.kept()
            .iter()
            .filter_map(|(producer, one)| Some((producer.clone(), one.kind?, one.codec?)))
            .collect()
    }
}

/// The session's side of the others' pictures.
pub(crate) struct PictureSink {
    pictures: Arc<Pictures>,
    inner: std::sync::Weak<Inner>,
    /// What the screen is told when somebody's pictures begin or end: the call's, or the call between two people's.
    changed: Changed,
}

impl PictureSink {
    pub(crate) fn new(inner: &Arc<Inner>, pictures: Arc<Pictures>, changed: Changed) -> Self {
        Self {
            pictures,
            inner: Arc::downgrade(inner),
            changed,
        }
    }
}

impl VideoSink for PictureSink {
    fn on_video_frame(&self, _: &str, _: VideoKind, _: &I420Frame) {
        // The phone's system reads them itself; nothing is decoded here.
    }

    fn reads_itself(&self) -> bool {
        true
    }

    fn on_written(
        &self,
        producer_id: &str,
        kind: VideoKind,
        codec: Codec,
        data: &[u8],
        whole: bool,
    ) -> bool {
        let first = {
            let mut kept = self.pictures.kept();
            let one = kept.entry(producer_id.to_owned()).or_default();
            let first = one.kind.is_none() || one.codec != Some(codec);
            one.kind = Some(kind);
            one.codec = Some(codec);
            // What the system does not read is kept out; asking again for it would not help.
            if outside::reads(codec) && data.len() <= PICTURE_AT_MOST {
                one.pictures.push_back(CallPicture {
                    producer_id: producer_id.to_owned(),
                    codec: codec.into(),
                    whole,
                    data: data.to_vec(),
                });
            }
            if one.pictures.len() > PICTURES_KEPT {
                // The app does not keep up: begin again from one that stands for itself.
                one.pictures.clear();
                return false;
            }
            if std::mem::take(&mut one.lost) && !whole {
                return false;
            }
            first
        };
        if let Some(inner) = self.inner.upgrade() {
            inner.tell(match first {
                true => self.changed.clone(),
                false => Changed::CallPicture,
            });
        }
        true
    }

    fn on_video_ended(&self, producer_id: &str) {
        self.pictures.kept().remove(producer_id);
        if let Some(inner) = self.inner.upgrade() {
            inner.tell(self.changed.clone());
        }
    }
}

/// The session of the call now, its pictures, and the camera, if it is on.
type CallVideoParts = (
    Arc<bridge_voice::VoiceSession>,
    Arc<Pictures>,
    Option<Arc<Camera>>,
);

impl Inner {
    /// The pictures of the call now, and the camera, if it is on.
    fn call_video(&self) -> Option<CallVideoParts> {
        let calls = self.calls();
        let call = calls.now.as_ref()?;
        Some((
            call.session.clone()?,
            call.pictures.clone(),
            call.camera.clone(),
        ))
    }

    /// Starts taking the others' pictures once the call is set up.
    pub(crate) fn watch_pictures(
        self: &Arc<Self>,
        session: Arc<bridge_voice::VoiceSession>,
        pictures: Arc<Pictures>,
    ) {
        let sink = Arc::new(PictureSink::new(self, pictures, Changed::Call));
        crate::spawn(async move {
            let _ = session.attach_video(sink).await;
        });
    }

    /// The camera on now: the call's, or else the call between two people's.
    fn camera_now(&self) -> Option<Arc<Camera>> {
        let camera = self.call_video().and_then(|(_, _, camera)| camera);
        camera.or_else(|| self.ring_camera())
    }

    /// The others' pictures now: the call's, or else the call between two people's.
    fn pictures_now(&self) -> Option<Arc<Pictures>> {
        self.call_video()
            .map(|(_, pictures, _)| pictures)
            .or_else(|| self.ring_pictures())
    }

    /// Whose pictures there are, for [`crate::CallView`].
    pub(crate) fn call_videos(
        &self,
        stats: &bridge_voice::VoiceStats,
        pictures: &Pictures,
    ) -> Vec<CallVideo> {
        let mut videos: Vec<CallVideo> = pictures
            .seen()
            .into_iter()
            .filter_map(|(producer, kind, codec)| {
                Some(CallVideo {
                    user_id: stats.owners.get(&producer)?.clone(),
                    producer_id: producer,
                    screen: kind == VideoKind::Screen,
                    unreadable: !outside::reads(codec),
                })
            })
            .collect();
        videos.sort_by(|a, b| (&a.user_id, a.screen).cmp(&(&b.user_id, b.screen)));
        videos
    }
}

/// A single-use screen sharing capability, bound to the exact voice session in which the person
/// requested the system's capture permission. The platform must ask for permission before starting it.
#[derive(uniffi::Object)]
pub struct ScreenShare {
    inner: std::sync::Weak<Inner>,
    session: Arc<bridge_voice::VoiceSession>,
    feed: Arc<Camera>,
    lifecycle: tokio::sync::Mutex<()>,
    used: AtomicBool,
}

impl std::fmt::Debug for ScreenShare {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ScreenShare")
            .field("used", &self.used.load(Ordering::Relaxed))
            .finish_non_exhaustive()
    }
}

impl ScreenShare {
    fn current(&self, inner: &Inner) -> bool {
        inner.calls().now.as_ref().is_some_and(|call| {
            !call.listening
                && call
                    .session
                    .as_ref()
                    .is_some_and(|s| Arc::ptr_eq(s, &self.session))
                && call
                    .screen
                    .as_ref()
                    .is_some_and(|s| Arc::ptr_eq(s, &self.feed))
        })
    }

    // The slot stays occupied until the transport has stopped, so late cleanup cannot stop a newer share.
    async fn clear(inner: Arc<Inner>, session: Arc<bridge_voice::VoiceSession>, feed: Arc<Camera>) {
        let owns = |call: &crate::call::Call| {
            call.session
                .as_ref()
                .is_some_and(|s| Arc::ptr_eq(s, &session))
                && call.screen.as_ref().is_some_and(|s| Arc::ptr_eq(s, &feed))
        };
        if !inner.calls().now.as_ref().is_some_and(&owns) {
            return;
        }
        let _ = session.stop_video(VideoKind::Screen).await;
        {
            let mut calls = inner.calls();
            if let Some(call) = calls.now.as_mut().filter(|c| owns(c)) {
                call.screen = None;
            }
        }
        inner.tell(Changed::Call);
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl ScreenShare {
    /// Start only after the system returned capture consent. No source can be moved to a different call.
    pub async fn start(&self, width: u32, height: u32) -> Result<bool, Trouble> {
        let _serial = self.lifecycle.lock().await;
        if self.used.swap(true, Ordering::AcqRel)
            || self.feed.state().ended
            || !(16..=1920).contains(&width)
            || !(16..=1920).contains(&height)
        {
            return Ok(false);
        }
        let Some(inner) = self.inner.upgrade() else {
            return Ok(false);
        };
        self.feed.state().size = (width, height);
        {
            let mut calls = inner.calls();
            let Some(call) = calls.now.as_mut() else {
                return Ok(false);
            };
            if call.listening
                || call.screen.is_some()
                || !call
                    .session
                    .as_ref()
                    .is_some_and(|s| Arc::ptr_eq(s, &self.session))
            {
                return Ok(false);
            }
            call.screen = Some(self.feed.clone());
        }
        let started = self
            .session
            .start_written_video_until(
                VideoKind::Screen,
                Box::new(CameraFeed(self.feed.clone())),
                || self.feed.state().ended || !self.current(&inner),
            )
            .await;
        if matches!(&started, Ok(Some(_))) {
            let until = std::time::Instant::now() + Duration::from_secs(2);
            while std::time::Instant::now() < until
                && self.current(&inner)
                && !self.feed.state().ended
            {
                if self.feed.ask().is_some() {
                    inner.tell(Changed::Call);
                    return Ok(true);
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
        self.feed.end();
        Self::clear(inner, self.session.clone(), self.feed.clone()).await;
        if started.is_err() {
            Err(Trouble::Unexpected)
        } else {
            Ok(false)
        }
    }

    /// The codec and keyframe requested, or None once this share has ended.
    pub fn ask(&self) -> Option<CameraAsk> {
        let inner = self.inner.upgrade()?;
        if !self.current(&inner)
            || self
                .session
                .stats()
                .video_sources_ended
                .iter()
                .any(|key| key == "screen")
        {
            return None;
        }
        self.feed.ask()
    }

    /// Reject pictures from a stopped share, a previous codec, or a different call.
    pub fn written(
        &self,
        codec: VideoCodec,
        turn: u32,
        data: Vec<u8>,
        whole: bool,
        lasts_ms: u32,
    ) -> bool {
        let Some(inner) = self.inner.upgrade() else {
            return false;
        };
        if !self.current(&inner) {
            return false;
        }
        self.feed.written_at(
            Some(turn),
            codec.into(),
            data,
            whole,
            Duration::from_millis(u64::from(lasts_ms)),
        )
    }

    /// Revoking capture immediately rejects any later frames, even if transport cleanup takes longer.
    pub fn revoke(&self) {
        self.feed.end();
    }

    /// Release the transport after revocation.
    pub async fn stop(&self) {
        self.revoke();
        let _serial = self.lifecycle.lock().await;
        if let Some(inner) = self.inner.upgrade() {
            Self::clear(inner, self.session.clone(), self.feed.clone()).await;
        }
    }
}

impl Drop for ScreenShare {
    fn drop(&mut self) {
        self.feed.end();
        if let Some(inner) = self.inner.upgrade() {
            let session = self.session.clone();
            let feed = self.feed.clone();
            crate::spawn(Self::clear(inner, session, feed));
        }
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// Prepare for the system's capture dialog, without publishing anything. A later consent result
    /// is useless if the call changed while the dialog was open.
    pub fn prepare_screen(&self) -> Option<Arc<ScreenShare>> {
        let inner = self.inner_arc();
        let calls = inner.calls();
        let call = calls.now.as_ref()?;
        if call.listening || call.screen.is_some() {
            return None;
        }
        Some(Arc::new(ScreenShare {
            inner: Arc::downgrade(inner),
            session: call.session.clone()?,
            feed: Arc::new(Camera::default()),
            lifecycle: tokio::sync::Mutex::new(()),
            used: AtomicBool::new(false),
        }))
    }

    /// Which codecs this phone's system reads and writes; `write` in the order it would rather write them, a chip's
    /// H.264 first where it has one. Told once, before a call; until it is, the phone neither shows nor sends
    /// pictures.
    pub fn set_video_codecs(&self, read: Vec<VideoCodec>, write: Vec<VideoCodec>) {
        let read: Vec<Codec> = read.into_iter().map(Codec::from).collect();
        let write: Vec<Codec> = write.into_iter().map(Codec::from).collect();
        outside::set_codecs(&read, &write);
    }

    /// Turns the camera on in the call, its pictures `width` by `height`. Gives the codec to begin writing in;
    /// `None` when there is no call. The writer then follows [`Bridge::camera_ask`].
    pub async fn start_camera(
        &self,
        width: u32,
        height: u32,
    ) -> Result<Option<VideoCodec>, Trouble> {
        let inner = self.inner_arc().clone();
        let camera = Arc::new(Camera::default());
        camera.state().size = (width.clamp(16, 4096), height.clamp(16, 4096));
        let session = {
            let mut calls = inner.calls();
            calls.now.as_mut().and_then(|call| {
                let session = call.session.clone()?;
                if let Some(old) = call.camera.replace(camera.clone()) {
                    old.end();
                }
                Some(session)
            })
        };
        let Some(session) = session else {
            // No call in a channel: the call between two people, if it has pictures.
            return Ok(inner.start_ring_camera(camera).await);
        };
        let ours = {
            let inner = inner.clone();
            let camera = camera.clone();
            move || {
                !inner
                    .calls()
                    .now
                    .as_ref()
                    .and_then(|call| call.camera.as_ref())
                    .is_some_and(|now| Arc::ptr_eq(now, &camera))
            }
        };
        let started = session
            .start_written_video_until(
                VideoKind::Camera,
                Box::new(CameraFeed(camera.clone())),
                ours,
            )
            .await;
        inner.tell(Changed::Call);
        match started {
            Ok(Some(_)) => {
                // The sender begins on its own thread, just after.
                let until = std::time::Instant::now() + Duration::from_secs(2);
                loop {
                    if let Some(ask) = camera.ask() {
                        return Ok(Some(ask.codec));
                    }
                    if std::time::Instant::now() > until {
                        return Ok(None);
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            }
            Ok(None) => Ok(None),
            Err(_) => {
                camera.end();
                let mut calls = inner.calls();
                if let Some(call) = calls.now.as_mut()
                    && call
                        .camera
                        .as_ref()
                        .is_some_and(|now| Arc::ptr_eq(now, &camera))
                {
                    call.camera = None;
                }
                Err(Trouble::Unexpected)
            }
        }
    }

    /// Turns the camera off.
    pub async fn stop_camera(&self) {
        let inner = self.inner_arc().clone();
        let (session, camera) = {
            let mut calls = inner.calls();
            let Some(call) = calls.now.as_mut() else {
                drop(calls);
                inner.stop_ring_camera();
                return;
            };
            (call.session.clone(), call.camera.take())
        };
        if let Some(camera) = camera {
            camera.end();
        }
        if let Some(session) = session {
            let _ = session.stop_video(VideoKind::Camera).await;
        }
        inner.tell(Changed::Call);
    }

    /// What the camera's writer is asked for now; `None` when the camera is off or not yet sending.
    pub fn camera_ask(&self) -> Option<CameraAsk> {
        self.inner_arc().camera_now()?.ask()
    }

    /// A picture the camera's writer wrote, in the codec [`Bridge::camera_ask`] gave; `lasts_ms` until the next one.
    /// `false`: it was not taken (another codec is asked for, or the camera is off).
    pub fn camera_written(
        &self,
        codec: VideoCodec,
        data: Vec<u8>,
        whole: bool,
        lasts_ms: u32,
    ) -> bool {
        let Some(camera) = self.inner_arc().camera_now() else {
            return false;
        };
        camera.written(
            codec.into(),
            data,
            whole,
            Duration::from_millis(u64::from(lasts_ms)),
        )
    }

    /// The others' pictures that came since this was last asked, as they were written, oldest first. A reader
    /// begins with one that stands for itself.
    pub fn call_pictures(&self) -> Vec<CallPicture> {
        self.inner_arc()
            .pictures_now()
            .map(|pictures| pictures.take())
            .unwrap_or_default()
    }

    /// Asks the sender of these pictures for one that stands for itself: the reader lost its way.
    pub fn ask_whole_picture(&self, producer_id: String) {
        let Some(pictures) = self.inner_arc().pictures_now() else {
            return;
        };
        if let Some(one) = pictures.kept().get_mut(&producer_id) {
            one.lost = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_camera_keeps_only_what_was_asked_for_and_asks_again_when_it_skips() {
        let camera = Arc::new(Camera::default());
        let mut feed = CameraFeed(camera.clone());
        assert!(
            !camera.written(Codec::Vp8, vec![1], true, Duration::ZERO),
            "nothing is asked before it begins"
        );
        let whole = Arc::new(AtomicBool::new(true));
        assert!(feed.begin(Codec::H264, whole.clone()));
        let ask = camera.ask().unwrap();
        assert_eq!(
            (ask.codec, ask.whole, ask.turn),
            (VideoCodec::H264, true, 1)
        );
        assert!(
            !camera.written(Codec::Vp8, vec![1], true, Duration::ZERO),
            "another codec goes"
        );
        assert!(camera.written(Codec::H264, vec![1, 2], true, Duration::from_secs(9)));
        assert!(!whole.load(Ordering::Acquire), "a whole one was written");
        let one = feed.next_written().unwrap();
        assert_eq!(
            (one.data, one.whole, one.lasts),
            (vec![1, 2], true, LASTS_AT_MOST)
        );
        for n in 0..=WRITTEN_KEPT {
            assert!(camera.written(Codec::H264, vec![n as u8], false, Duration::ZERO));
        }
        assert!(
            whole.load(Ordering::Acquire),
            "one went: a whole one is asked for"
        );
        assert_eq!(
            feed.next_written().unwrap().data,
            vec![1],
            "the oldest went"
        );
        assert!(feed.begin(Codec::Vp8, whole));
        assert_eq!(camera.ask().unwrap().turn, 2);
        assert!(!camera.written_at(Some(1), Codec::Vp8, vec![2], true, Duration::ZERO));
        assert!(camera.written_at(Some(2), Codec::Vp8, vec![3], true, Duration::ZERO));
        camera.end();
        assert!(camera.ask().is_none());
        assert!(
            feed.next_written().is_none(),
            "what was kept in H.264 is of no use, and it ended"
        );
        assert!(!feed.begin(Codec::Vp8, Arc::new(AtomicBool::new(false))));
    }

    #[test]
    fn a_static_screen_can_change_codec_without_a_new_picture() {
        let screen = Arc::new(Camera::default());
        let stopping = Arc::new(AtomicBool::new(false));
        let mut feed = CameraFeed(screen.clone());
        assert!(feed.begin(Codec::H264, Arc::new(AtomicBool::new(true))));
        let (entered, waiting) = std::sync::mpsc::channel();
        let (returned, ready) = std::sync::mpsc::channel();
        let stop = stopping.clone();
        let thread = std::thread::spawn(move || {
            entered.send(()).unwrap();
            assert!(feed.next_written_until(&stop).is_none());
            returned.send(feed).unwrap();
        });
        waiting.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(
            ready.recv_timeout(Duration::from_millis(100)).is_err(),
            "no picture yet"
        );
        stopping.store(true, Ordering::Release);
        let mut recovered = ready
            .recv_timeout(Duration::from_secs(1))
            .expect("cancelled without a frame");
        thread.join().unwrap();
        assert!(recovered.begin(Codec::Vp8, Arc::new(AtomicBool::new(true))));
        assert_eq!(screen.ask().unwrap().codec, VideoCodec::Vp8);
        assert!(screen.written(Codec::Vp8, vec![1], true, Duration::from_millis(67)));
        assert_eq!(recovered.next_written().unwrap().data, vec![1]);
    }

    #[test]
    fn pictures_the_system_cannot_read_are_listed_but_not_kept() {
        outside::set_codecs(&[Codec::H264], &[Codec::H264]);
        let pictures = Arc::new(Pictures::default());
        let sink = PictureSink {
            pictures: pictures.clone(),
            inner: std::sync::Weak::new(),
            changed: Changed::Call,
        };
        assert!(sink.reads_itself());
        assert!(sink.on_written("p1", VideoKind::Camera, Codec::Vp8, &[1], true));
        assert!(sink.on_written("p2", VideoKind::Screen, Codec::H264, &[2], true));
        let taken = pictures.take();
        assert_eq!(taken.len(), 1);
        assert_eq!(
            (taken[0].producer_id.as_str(), taken[0].codec),
            ("p2", VideoCodec::H264)
        );
        assert_eq!(pictures.seen().len(), 2, "the one in VP8 is still listed");
        for _ in 0..PICTURES_KEPT {
            assert!(sink.on_written("p2", VideoKind::Screen, Codec::H264, &[3], false));
        }
        assert!(
            !sink.on_written("p2", VideoKind::Screen, Codec::H264, &[3], false),
            "the app fell behind"
        );
        assert!(pictures.take().is_empty(), "begun again");
        pictures.kept().get_mut("p2").unwrap().lost = true;
        assert!(
            !sink.on_written("p2", VideoKind::Screen, Codec::H264, &[4], false),
            "asked again"
        );
        assert!(
            sink.on_written("p2", VideoKind::Screen, Codec::H264, &[5], false),
            "once"
        );
        sink.on_video_ended("p1");
        assert_eq!(pictures.seen().len(), 1);
        outside::set_codecs(&[], &[]);
    }
}
