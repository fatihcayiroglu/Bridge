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

use bridge_voice::video::{I420Frame, VideoKind, VideoSink, VideoSource};
use gpui::{ObjectFit, RenderImage, Window, div, prelude::*, px};

/// The newest picture of one remote producer.
pub struct Tile {
    pub kind: VideoKind,
    pub image: Arc<RenderImage>,
    pub size: (u32, u32),
    pub frames: u64,
}

#[derive(Default)]
struct Shared {
    generation: u64,
    tiles: BTreeMap<String, Tile>,
    /// Who it is, where that is known.
    names: HashMap<String, String>,
    ended: HashSet<String>,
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

pub(crate) struct VideoSessionSink {
    tiles: VideoTiles,
    generation: u64,
}

impl VideoSessionSink {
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
        let Some(image) = render_image(frame) else {
            return;
        };
        {
            let mut shared = self.tiles.shared.lock().unwrap();
            if shared.generation != self.generation || shared.ended.contains(producer_id) {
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
    pictures: u64,
}

impl Preview {
    pub(crate) fn new(
        source: Box<dyn VideoSource>,
        to: Arc<VideoSessionSink>,
        kind: VideoKind,
    ) -> Self {
        // A picture that has ended does not come back under the same name. '~' sorts after the
        // names that the server gives.
        static SHOWN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        Self {
            source,
            to,
            id: format!("~me-{}", SHOWN.fetch_add(1, Ordering::Relaxed)),
            kind,
            pictures: 0,
        }
    }
}

impl VideoSource for Preview {
    fn next_frame(&mut self) -> Option<I420Frame> {
        let frame = self.source.next_frame()?;
        // A third of them is enough to see oneself.
        if self.pictures.is_multiple_of(3) {
            self.to.on_video_frame(&self.id, self.kind, &frame);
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

impl Render for VideoGrid {
    fn render(&mut self, window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        self.tiles.dirty.store(false, Ordering::Release);
        let mut tiles: Vec<_> = {
            let shared = self.tiles.shared.lock().unwrap();
            shared
                .tiles
                .iter()
                .map(|(producer, tile)| {
                    let name = match producer.starts_with('~') {
                        true => Some(crate::i18n::t(crate::i18n::Msg::PictureOfYou).to_string()),
                        false => shared.names.get(producer).cloned(),
                    };
                    (producer.clone(), tile.kind, tile.image.clone(), name)
                })
                .collect()
        };
        tiles.sort_by(|(a, ak, ..), (b, bk, ..)| {
            (ak != &VideoKind::Screen, a).cmp(&(bk != &VideoKind::Screen, b))
        });
        let next = tiles
            .iter()
            .map(|(producer, _, image, _)| (producer.clone(), image.clone()))
            .collect::<BTreeMap<_, _>>();
        for (producer, image) in std::mem::replace(&mut self.painted, next) {
            if !self
                .painted
                .get(&producer)
                .is_some_and(|current| Arc::ptr_eq(current, &image))
            {
                let _ = window.drop_image(image);
            }
        }
        // A screen is there to be read: it gets the room, faces stand below it.
        let screens = tiles
            .iter()
            .filter(|(_, kind, ..)| *kind == VideoKind::Screen);
        let screens = screens.count();
        let faces = tiles.split_off(screens);
        let room = f32::from(window.viewport_size().height);
        let (large, small) = match (screens, faces.len()) {
            (0, 0) => (0., 0.),
            (0, _) => (0., room * 0.42),
            (_, 0) => (room * 0.5, 0.),
            _ => (room * 0.42, (room * 0.16).max(96.)),
        };
        let one_line = screens > 0;
        div()
            .id("remote-video-grid")
            .when(large + small > 0., |grid| {
                grid.w_full()
                    .flex_none()
                    .flex()
                    .flex_col()
                    .gap(px(GAP))
                    .p(px(GAP))
                    .children((!tiles.is_empty()).then(|| lines(tiles, large, false)))
                    .children((!faces.is_empty()).then(|| lines(faces, small, one_line)))
            })
    }
}

const GAP: f32 = 8.;

type Shown = (String, VideoKind, Arc<RenderImage>, Option<String>);

/// How many stand in a line, so that the pictures become as large as they can.
fn columns(count: usize, one_line: bool) -> usize {
    match count {
        _ if one_line => count.max(1),
        0 | 1 => 1,
        n => (n as f32).sqrt().ceil() as usize,
    }
}

/// Pictures in lines of the same length that share `height`.
fn lines(tiles: Vec<Shown>, height: f32, one_line: bool) -> gpui::Div {
    let across = columns(tiles.len(), one_line);
    let down = tiles.len().div_ceil(across) as f32;
    let high = ((height - GAP * (down - 1.)) / down).max(1.);
    let mut left = tiles.into_iter().peekable();
    let mut all = div().w_full().h(px(height)).flex().flex_col().gap(px(GAP));
    while left.peek().is_some() {
        let line = left.by_ref().take(across).map(|shown| tile(shown, high));
        all = all.child(
            div()
                .flex_none()
                .h(px(high))
                .flex()
                .gap(px(GAP))
                .children(line.collect::<Vec<_>>()),
        );
    }
    all
}

fn tile((producer, _, image, name): Shown, high: f32) -> impl IntoElement {
    let round = crate::kit::corner(crate::kit::ROUND);
    div()
        .id(gpui::SharedString::from(format!("video-{producer}")))
        .flex_1()
        .min_w_0()
        .h(px(high))
        .rounded(round)
        .overflow_hidden()
        .bg(gpui::rgb(0x000000))
        .relative()
        .child(
            // Not `img`: that takes the height of the picture's own shape and is cut off.
            gpui::canvas(
                |_, _, _| {},
                move |bounds, _, window, _| {
                    let whole = ObjectFit::Contain.get_bounds(bounds, image.size(0));
                    let _ = window.paint_image(whole, gpui::Corners::default(), image, 0, false);
                },
            )
            .size_full(),
        )
        .children(name.map(|name| {
            div()
                .absolute()
                .left_2()
                .bottom_2()
                .max_w(gpui::relative(0.9))
                .truncate()
                .px_2()
                .py_0p5()
                .rounded(crate::kit::corner(crate::kit::SMALL))
                .bg(gpui::rgba(0x000000c0))
                .text_color(gpui::rgb(0xffffff))
                .text_size(crate::kit::text(crate::kit::LABEL))
                .child(name)
        }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pictures_share_the_room() {
        let across = |n| super::columns(n, false);
        assert_eq!([1, 2, 3, 4, 5, 9, 10].map(across), [1, 2, 2, 2, 3, 3, 4]);
        assert_eq!(
            super::columns(5, true),
            5,
            "faces below a screen stand in one line"
        );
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
