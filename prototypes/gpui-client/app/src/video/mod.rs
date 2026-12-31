//! Remote video in the GPUI client (workstream G3): one tile per remote camera or screen producer.
//!
//! Path per picture: the decode thread (bridge-voice) hands an I420 frame to [`VideoTiles`], which
//! converts it ONCE to BGRA on that same thread and wraps it in an `Arc<RenderImage>`. The view
//! paints the newest image. It releases images it previously
//! presented from the atlas. Unpresented frames can be dropped immediately.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

use bridge_voice::Want;
use bridge_voice::video::{Codec, I420Frame, VideoKind, VideoSink, VideoSource};
use gpui::{ObjectFit, RenderImage, Window, prelude::*};

/// The newest picture of one remote producer.
pub struct Tile {
    pub kind: VideoKind,
    pub image: Arc<RenderImage>,
    size: (u32, u32),
    pub frames: u64,
}

#[derive(Default)]
struct Shared {
    generation: u64,
    tiles: BTreeMap<String, Tile>,
    /// Who it is, where that is known.
    names: HashMap<String, String>,
    /// Which account it is, where that is known.
    users: HashMap<String, String>,
    ended: HashSet<String>,
    /// How much of each picture the view needs, and what the server was told last.
    wants: HashMap<String, Want>,
    told: HashMap<String, Want>,
}

/// One picture as the view gets it.
#[derive(Clone)]
pub(crate) struct Shown {
    pub producer: String,
    /// The same person's camera, or screen, also after it was off and on again.
    pub key: String,
    pub user: Option<String>,
    pub kind: VideoKind,
    pub image: Arc<RenderImage>,
    pub name: Option<String>,
    /// What this person sends.
    pub own: bool,
}

/// Latest remote pictures shared between the one active voice session and the view.
#[derive(Clone)]
pub struct VideoTiles {
    shared: Arc<Mutex<Shared>>,
    dirty: Arc<AtomicBool>,
    wake: tokio::sync::mpsc::UnboundedSender<()>,
}

impl VideoTiles {
    pub fn new() -> (Self, tokio::sync::mpsc::UnboundedReceiver<()>) {
        let (wake, rx) = tokio::sync::mpsc::unbounded_channel();
        (
            Self {
                shared: Arc::default(),
                dirty: Arc::default(),
                wake,
            },
            rx,
        )
    }

    pub(crate) fn start_session(&self) -> VideoSessionSink {
        let mut shared = self.shared.lock().unwrap();
        shared.generation = shared.generation.wrapping_add(1);
        let had_tiles = !shared.tiles.is_empty();
        shared.tiles.clear();
        shared.names.clear();
        shared.users.clear();
        shared.wants.clear();
        shared.told.clear();
        shared.ended.clear();
        let generation = shared.generation;
        drop(shared);
        if had_tiles {
            self.mark_dirty();
        }
        VideoSessionSink {
            tiles: self.clone(),
            generation,
        }
    }

    fn mark_dirty(&self) {
        // Coalesce: one wake per paint, however many pictures arrive meanwhile.
        if !self.dirty.swap(true, Ordering::AcqRel) {
            let _ = self.wake.send(());
        }
    }

    /// Says how much of each picture is needed. Pictures of what is not needed are let go.
    /// Whether nothing is fetched of it now.
    pub(crate) fn rests(&self, producer: &str) -> bool {
        self.shared.lock().unwrap().wants.get(producer) == Some(&Want::Nothing)
    }

    pub(crate) fn want(&self, wants: HashMap<String, Want>) {
        let mut shared = self.shared.lock().unwrap();
        for (producer, want) in &wants {
            if *want == Want::Nothing
                && let Some(tile) = shared.tiles.get_mut(producer)
                && tile.image.size(0).width.0 > 2
                && let Some(nothing) = render_image(&I420Frame::blank(2, 2))
            {
                tile.image = nothing;
            }
        }
        shared.wants = wants;
    }

    /// The same for a view that draws them on its own.
    pub(crate) fn look(&self) -> Vec<Shown> {
        self.dirty.store(false, Ordering::Release);
        self.shown()
    }

    /// The pictures there are: screens first, everything in an order that does not change.
    pub(crate) fn shown(&self) -> Vec<Shown> {
        let shared = self.shared.lock().unwrap();
        let mut shown: Vec<_> = (shared.tiles.iter())
            .map(|(producer, tile)| {
                let own = producer.starts_with('~');
                let user = shared.users.get(producer).cloned();
                let kind = tile.kind.producer_key();
                Shown {
                    key: match (&user, own) {
                        (Some(user), _) => format!("{user}/{kind}"),
                        (None, true) => format!("~me/{kind}"),
                        (None, false) => producer.clone(),
                    },
                    name: match own {
                        true => Some(crate::i18n::t(crate::i18n::Msg::PictureOfYou).to_string()),
                        false => shared.names.get(producer).cloned(),
                    },
                    producer: producer.clone(),
                    user,
                    kind: tile.kind,
                    image: tile.image.clone(),
                    own,
                }
            })
            .collect();
        let order = |s: &Shown| (s.kind != VideoKind::Screen, s.own, s.key.clone());
        shown.sort_by_key(order);
        shown
    }

    /// (producer, kind, size, frames), screen shares first (they get the big slots).
    pub fn producers(&self) -> Vec<(String, VideoKind, (u32, u32), u64)> {
        let s = self.shared.lock().unwrap();
        let mut v: Vec<_> = s
            .tiles
            .iter()
            .map(|(p, t)| (p.clone(), t.kind, t.size, t.frames))
            .collect();
        v.sort_by_key(|(p, k, _, _)| (*k != VideoKind::Screen, p.clone()));
        v
    }
}

/// BGRA picture for GPUI (RenderImage stores BGRA, see gpui::assets).
pub fn render_image(frame: &I420Frame) -> Option<Arc<RenderImage>> {
    let mut bgra = Vec::new();
    frame.to_bgra(&mut bgra);
    let buffer = image::RgbaImage::from_raw(frame.width, frame.height, bgra)?;
    Some(Arc::new(RenderImage::new(vec![image::Frame::new(buffer)])))
}

/// How high a picture is kept that is shown small: at most 200 points, with two dots for each.
const SMALL_HIGH: u32 = 400;

/// A large picture for a small place. A screen comes in one size only, so it is made smaller here: what is kept for
/// drawing, and carried to the graphics card for every picture, falls from 33 MB in 4K to 1 MB.
fn for_a_small_one(frame: &I420Frame) -> Option<I420Frame> {
    let wide = u64::from(frame.width) * u64::from(SMALL_HIGH) / u64::from(frame.height.max(1));
    frame.reduced(wide as u32, SMALL_HIGH)
}

pub(crate) struct VideoSessionSink {
    tiles: VideoTiles,
    generation: u64,
}

impl Shared {
    /// Whether a picture of it is of any use now.
    fn takes(&self, generation: u64, producer_id: &str) -> bool {
        // On its way still, or from somebody who cannot be told to stop.
        let unwanted = self.wants.get(producer_id) == Some(&Want::Nothing);
        self.generation == generation
            && !self.ended.contains(producer_id)
            && !(unwanted && self.tiles.contains_key(producer_id))
    }
}

impl VideoSessionSink {
    /// How much is needed of a picture that comes now; none if nobody sees it.
    fn takes(&self, producer_id: &str) -> Option<Want> {
        let shared = self.tiles.shared.lock().unwrap();
        let want = shared.wants.get(producer_id).copied().unwrap_or(Want::All);
        (shared.takes(self.generation, producer_id)).then_some(want)
    }

    /// Whose pictures these are.
    pub(crate) fn name(&self, id: &str, name: &str) {
        let mut shared = self.tiles.shared.lock().unwrap();
        let known = shared.names.get(id).is_some_and(|known| known == name);
        if shared.generation == self.generation && !known {
            shared.names.insert(id.into(), name.into());
            drop(shared);
            self.tiles.mark_dirty();
        }
    }

    /// Whose pictures these are, with the account.
    pub(crate) fn of(&self, id: &str, user: &str, name: &str) {
        {
            let mut shared = self.tiles.shared.lock().unwrap();
            if shared.generation == self.generation && !shared.users.contains_key(id) {
                shared.users.insert(id.into(), user.into());
            }
        }
        self.name(id, name);
    }

    /// What the server has to hear about the pictures that are needed now.
    pub(crate) fn news(&self) -> Vec<(String, Want)> {
        let mut shared = self.tiles.shared.lock().unwrap();
        let Shared { wants, told, .. } = &mut *shared;
        let mut news = vec![];
        for (producer, want) in wants.iter().filter(|(p, _)| !p.starts_with('~')) {
            let before = told.insert(producer.clone(), *want).unwrap_or(Want::All);
            if before != *want {
                news.push((producer.clone(), *want));
            }
        }
        news
    }

    pub(crate) fn close(&self) {
        let mut shared = self.tiles.shared.lock().unwrap();
        if shared.generation != self.generation {
            return;
        }
        shared.generation = shared.generation.wrapping_add(1);
        shared.tiles.clear();
        shared.ended.clear();
        drop(shared);
        self.tiles.mark_dirty();
    }
}

impl VideoSink for VideoSessionSink {
    fn on_video_frame(&self, producer_id: &str, kind: VideoKind, frame: &I420Frame) {
        // Asked before the colours are worked out: that is 33 MB for one picture in 4K. In a call of two the other
        // side goes on sending what is hidden here.
        let Some(want) = self.takes(producer_id) else {
            return;
        };
        let little = match want {
            Want::Small => for_a_small_one(frame),
            _ => None,
        };
        let Some(image) = render_image(little.as_ref().unwrap_or(frame)) else {
            return;
        };
        {
            let mut shared = self.tiles.shared.lock().unwrap();
            // It may have ended or been hidden meanwhile.
            if !shared.takes(self.generation, producer_id) {
                return;
            }
            let frames = shared
                .tiles
                .get(producer_id)
                .map_or(1, |tile| tile.frames + 1);
            shared.tiles.insert(
                producer_id.to_string(),
                Tile {
                    kind,
                    image,
                    size: (frame.width, frame.height),
                    frames,
                },
            );
        }
        self.tiles.mark_dirty();
    }

    fn wants(&self, producer_id: &str) -> bool {
        self.takes(producer_id).is_some()
    }

    fn on_video_ended(&self, producer_id: &str) {
        {
            let mut shared = self.tiles.shared.lock().unwrap();
            if shared.generation != self.generation {
                return;
            }
            shared.ended.insert(producer_id.to_owned());
            if shared.tiles.remove(producer_id).is_none() {
                return;
            }
        }
        self.tiles.mark_dirty();
    }
}

/// What this person shows, next to what the others show. It ends with the source.
pub(crate) struct Preview {
    source: Box<dyn VideoSource>,
    to: Arc<VideoSessionSink>,
    id: String,
    kind: VideoKind,
    mirror: Box<dyn Fn() -> bool + Send>,
    pictures: u64,
}

impl Preview {
    pub(crate) fn new(
        source: Box<dyn VideoSource>,
        to: Arc<VideoSessionSink>,
        kind: VideoKind,
        mirror: impl Fn() -> bool + Send + 'static,
    ) -> Self {
        // A picture that has ended does not come back under the same name. '~' sorts after the
        // names that the server gives.
        static SHOWN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        Self {
            source,
            to,
            id: format!("~me-{}", SHOWN.fetch_add(1, Ordering::Relaxed)),
            kind,
            mirror: Box::new(mirror),
            pictures: 0,
        }
    }
}

impl VideoSource for Preview {
    fn next_frame(&mut self) -> Option<I420Frame> {
        let frame = self.source.next_frame()?;
        // A third of them is enough to see oneself.
        if self.pictures.is_multiple_of(3) {
            match self.kind == VideoKind::Camera && (self.mirror)() {
                true => (self.to).on_video_frame(&self.id, self.kind, &frame.clone().mirrored()),
                false => self.to.on_video_frame(&self.id, self.kind, &frame),
            }
        }
        self.pictures += 1;
        Some(frame)
    }
    fn fps(&self) -> u32 {
        self.source.fps()
    }
    fn size(&self) -> (u32, u32) {
        self.source.size()
    }
    fn bitrate_kbps(&self, codec: Codec) -> Option<u32> {
        self.source.bitrate_kbps(codec)
    }
}

impl Drop for Preview {
    fn drop(&mut self) {
        self.to.on_video_ended(&self.id);
    }
}

/// Grid of remote video tiles.
pub struct VideoGrid {
    tiles: VideoTiles,
    painted: BTreeMap<String, Arc<RenderImage>>,
}

impl VideoGrid {
    /// Create the grid and repaint it whenever a new picture arrives.
    pub fn new(
        tiles: VideoTiles,
        mut wake: tokio::sync::mpsc::UnboundedReceiver<()>,
        cx: &mut Context<Self>,
    ) -> Self {
        cx.spawn(async move |this, cx| {
            while wake.recv().await.is_some() {
                if this.update(cx, |_, cx| cx.notify()).is_err() {
                    break;
                }
            }
        })
        .detach();
        Self {
            tiles,
            painted: BTreeMap::new(),
        }
    }
}

impl VideoGrid {
    /// The pictures to draw into `window` now; those drawn before that are no more leave its memory.
    pub(crate) fn take(&mut self, window: &mut Window) -> Vec<Shown> {
        let shown = self.tiles.look();
        forget(&mut self.painted, &shown, window);
        shown
    }

    pub(crate) fn tiles(&self) -> &VideoTiles {
        &self.tiles
    }
}

/// Lets go of what `window` held of the pictures before `shown`.
pub(crate) fn forget(
    painted: &mut BTreeMap<String, Arc<RenderImage>>,
    shown: &[Shown],
    window: &mut Window,
) {
    let next = shown.iter().map(|s| (s.producer.clone(), s.image.clone()));
    for (producer, image) in std::mem::replace(painted, next.collect()) {
        let still = painted.get(&producer);
        if !still.is_some_and(|current| Arc::ptr_eq(current, &image)) {
            let _ = window.drop_image(image);
        }
    }
}

/// A picture, whole, in the middle of the place it is given.
pub(crate) fn picture(image: Arc<RenderImage>, round: f32) -> impl IntoElement {
    picture_in(image, round, ObjectFit::Contain)
}

/// `Cover`: no edges, but what does not fit is cut off by whoever holds it.
pub(crate) fn picture_in(image: Arc<RenderImage>, round: f32, fit: ObjectFit) -> impl IntoElement {
    // Not `img`: that takes the height of the picture's own shape and is cut off.
    gpui::canvas(
        |_, _, _| {},
        move |bounds, _, window, _| {
            let whole = fit.get_bounds(bounds, image.size(0));
            let _ = window.paint_image(whole, gpui::Corners::all(gpui::px(round)), image, 0, false);
        },
    )
    .size_full()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_nobody_sees_is_sent_away_once_and_fetched_again() {
        let (tiles, _wake) = VideoTiles::new();
        let sink = tiles.start_session();
        let f = I420Frame::blank(64, 32);
        for (producer, user) in [("p1", "u1"), ("p2", "u2")] {
            sink.on_video_frame(producer, VideoKind::Camera, &f);
            sink.of(producer, user, "Ada");
        }
        assert_eq!(sink.news(), [], "all of it is what the server sends anyway");
        let want = |one| tiles.want([("p1".into(), one), ("p2".into(), Want::All)].into());
        want(Want::Nothing);
        assert_eq!(sink.news(), [("p1".to_string(), Want::Nothing)]);
        assert_eq!(sink.news(), []);
        assert!(!sink.wants("p1") && sink.wants("p2"), "nor is it decoded");
        // One that was on its way changes nothing, and nothing large is kept.
        sink.on_video_frame("p1", VideoKind::Camera, &f);
        let shown = tiles.shown();
        assert_eq!(shown[0].image.size(0).width.0, 2);
        assert_eq!(shown[0].key, "u1/video");
        want(Want::Small);
        assert_eq!(sink.news(), [("p1".to_string(), Want::Small)]);
        assert!(sink.wants("p1"));
        sink.on_video_frame("p1", VideoKind::Camera, &f);
        assert_eq!(tiles.shown()[0].image.size(0).width.0, 64);
    }

    #[test]
    fn only_this_person_sees_their_own_camera_as_in_a_mirror() {
        struct Half(I420Frame);
        impl VideoSource for Half {
            fn next_frame(&mut self) -> Option<I420Frame> {
                Some(self.0.clone())
            }
            fn fps(&self) -> u32 {
                30
            }
            fn size(&self) -> (u32, u32) {
                (self.0.width, self.0.height)
            }
        }
        // Dark on the left, light on the right.
        let mut picture = I420Frame::blank(64, 32);
        let luma = (picture.width * picture.height) as usize;
        let (rows, _) = picture.data[..luma].as_chunks_mut::<64>();
        for row in rows {
            row[32..].fill(235);
        }
        for (kind, mirror, seen_light_on_the_left) in [
            (VideoKind::Camera, true, true),
            (VideoKind::Camera, false, false),
            (VideoKind::Screen, true, false),
        ] {
            let (tiles, _wake) = VideoTiles::new();
            let sink = Arc::new(tiles.start_session());
            let mut preview =
                Preview::new(Box::new(Half(picture.clone())), sink, kind, move || mirror);
            let sent = preview.next_frame().expect("a picture");
            assert_eq!(
                sent.data, picture.data,
                "what goes to the others is never turned"
            );
            let shown = tiles.shown();
            let own = shown
                .iter()
                .find(|s| s.own)
                .expect("the own picture is shown");
            let bgra = own.image.as_bytes(0).unwrap();
            let (left, right) = (bgra[1], bgra[(64 - 1) * 4 + 1]);
            assert_eq!(
                left > right,
                seen_light_on_the_left,
                "{kind:?} mirror {mirror}"
            );
        }
    }

    #[test]
    fn a_large_picture_in_a_small_place_is_kept_small() {
        let (tiles, _wake) = VideoTiles::new();
        let sink = tiles.start_session();
        let size = |f: &I420Frame| {
            sink.on_video_frame("p1", VideoKind::Screen, f);
            let size = tiles.shown()[0].image.size(0);
            (size.width.0, size.height.0)
        };
        let large = I420Frame::blank(1920, 1080);
        assert_eq!(size(&large), (1920, 1080), "nobody said how it is shown");
        tiles.want([("p1".into(), Want::Small)].into());
        assert_eq!(size(&large), (710, 400));
        assert_eq!(tiles.producers()[0].2, (1920, 1080), "what is sent is told");
        assert_eq!(size(&I420Frame::blank(320, 180)), (320, 180));
        assert_eq!(size(&I420Frame::blank(1080, 1920)), (224, 400));
        tiles.want([("p1".into(), Want::All)].into());
        assert_eq!(size(&large), (1920, 1080));
    }

    #[test]
    fn tiles_drop_unpainted_pictures_as_soon_as_they_are_replaced() {
        let (tiles, mut wake) = VideoTiles::new();
        let sink = tiles.start_session();
        let f = I420Frame::blank(64, 32);
        sink.on_video_frame("p1", VideoKind::Camera, &f);
        let replaced = Arc::downgrade(&tiles.shared.lock().unwrap().tiles["p1"].image);
        for _ in 0..4 {
            sink.on_video_frame("p1", VideoKind::Camera, &f);
        }
        assert!(wake.try_recv().is_ok(), "first picture wakes the view");
        assert!(
            wake.try_recv().is_err(),
            "later pictures coalesce until the next paint"
        );
        let s = tiles.shared.lock().unwrap();
        assert_eq!(s.tiles["p1"].frames, 5);
        assert!(
            replaced.upgrade().is_none(),
            "unpainted frames do not accumulate"
        );
        let img = &s.tiles["p1"].image;
        assert_eq!(img.as_bytes(0).unwrap().len(), 64 * 32 * 4);
        // Black (Y=16) converts to BGRA 0,0,0,255.
        assert_eq!(&img.as_bytes(0).unwrap()[..4], &[0, 0, 0, 255]);
    }

    #[test]
    fn ended_producer_loses_its_tile_and_screens_sort_first() {
        let (tiles, _wake) = VideoTiles::new();
        let sink = tiles.start_session();
        let f = I420Frame::blank(64, 32);
        sink.on_video_frame("cam", VideoKind::Camera, &f);
        sink.on_video_frame("scr", VideoKind::Screen, &f);
        assert_eq!(tiles.producers()[0].0, "scr");
        sink.on_video_ended("scr");
        sink.on_video_frame("scr", VideoKind::Screen, &f);
        assert_eq!(tiles.producers().len(), 1);
        assert!(!tiles.shared.lock().unwrap().tiles.contains_key("scr"));
    }

    #[test]
    fn closed_and_replaced_sessions_cannot_repopulate_the_grid() {
        let (tiles, _) = VideoTiles::new();
        let first = tiles.start_session();
        let f = I420Frame::blank(16, 16);
        first.on_video_frame("old", VideoKind::Camera, &f);
        first.close();
        first.on_video_frame("old", VideoKind::Camera, &f);
        assert!(tiles.producers().is_empty());

        let next = tiles.start_session();
        next.on_video_frame("new", VideoKind::Camera, &f);
        first.close();
        first.on_video_frame("old", VideoKind::Camera, &f);
        assert_eq!(tiles.producers()[0].0, "new");
        assert_eq!(tiles.producers().len(), 1);
    }
}
