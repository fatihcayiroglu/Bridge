//! Small pictures of what could be shared, while somebody chooses. Nothing of it leaves this
//! computer, and everything ends when this is dropped.

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use bridge_voice::video::VideoKind;
use gpui::RenderImage;

use super::{CaptureTarget, How, Share, Size};
use crate::video::render_image;

/// Between two rounds of small pictures: often enough to find a window, rare enough to cost little.
const ROUND: Duration = Duration::from_millis(2500);
/// How large the one that was chosen is shown, and how often.
const LIVE: (Size, Size) = (Size { high: 360, fps: 10 }, Size { high: 540, fps: 15 });

#[derive(Default)]
struct Pictures {
    small: HashMap<CaptureTarget, Arc<RenderImage>>,
    signs: HashMap<i32, Option<Arc<RenderImage>>>,
    live: Option<Result<Arc<RenderImage>, String>>,
    /// What there should be pictures of.
    wanted: Vec<CaptureTarget>,
}

struct Inner {
    pictures: Mutex<Pictures>,
    over: AtomicBool,
    /// Which live picture is meant; an older one stops.
    turn: AtomicU64,
    wake: tokio::sync::mpsc::UnboundedSender<()>,
}

pub(crate) struct Previews(Arc<Inner>);

impl Previews {
    /// The receiver hears of every new picture.
    pub fn new() -> (Self, tokio::sync::mpsc::UnboundedReceiver<()>) {
        let (wake, news) = tokio::sync::mpsc::unbounded_channel();
        let inner = Arc::new(Inner {
            pictures: Mutex::default(),
            over: AtomicBool::new(false),
            turn: AtomicU64::new(0),
            wake,
        });
        let own = inner.clone();
        // It ends with the first round after the window was closed.
        std::thread::spawn(move || own.rounds());
        (Self(inner), news)
    }

    /// Only what is on screen: pictures of everything else are let go.
    pub fn want(&self, wanted: Vec<CaptureTarget>) {
        let mut pictures = self.0.pictures.lock().unwrap();
        pictures.small.retain(|target, _| wanted.contains(target));
        pictures.wanted = wanted;
    }

    pub fn small(&self, target: &CaptureTarget) -> Option<Arc<RenderImage>> {
        self.0.pictures.lock().unwrap().small.get(target).cloned()
    }

    /// The sign of a program. It is read once.
    pub fn sign(&self, pid: i32) -> Option<Arc<RenderImage>> {
        let mut pictures = self.0.pictures.lock().unwrap();
        let sign = pictures.signs.entry(pid);
        sign.or_insert_with(|| super::sign(pid)).clone()
    }

    /// The chosen one, or why there is none.
    pub fn live(&self) -> Option<Result<Arc<RenderImage>, String>> {
        self.0.pictures.lock().unwrap().live.clone()
    }

    /// Every picture there is, by name.
    pub fn all(&self) -> Vec<(String, Arc<RenderImage>)> {
        let pictures = self.0.pictures.lock().unwrap();
        let small = pictures.small.iter();
        let small = small.map(|(target, image)| (format!("{target:?}"), image.clone()));
        let signs = pictures.signs.iter();
        let signs = signs.filter_map(|(pid, image)| Some((format!("sign-{pid}"), image.clone()?)));
        let live = pictures.live.iter().flatten();
        let live = live.map(|image| ("live".to_string(), image.clone()));
        small.chain(signs).chain(live).collect()
    }

    /// Shows this one as it moves; `None`: nothing any more, and a camera goes off.
    pub fn show(&self, share: Option<Share>) {
        let turn = self.0.turn.fetch_add(1, Ordering::AcqRel) + 1;
        self.0.pictures.lock().unwrap().live = None;
        let Some(share) = share else { return };
        let inner = self.0.clone();
        std::thread::spawn(move || inner.play(turn, share));
    }
}

impl Drop for Previews {
    fn drop(&mut self) {
        self.0.over.store(true, Ordering::Release);
    }
}

impl Inner {
    fn over(&self) -> bool {
        self.over.load(Ordering::Acquire)
    }

    fn rounds(&self) {
        let mut before = vec![];
        while !self.over() {
            let wanted = self.pictures.lock().unwrap().wanted.clone();
            let taken = super::stills(&wanted);
            let mut pictures = self.pictures.lock().unwrap();
            for (target, frame) in wanted.iter().zip(taken) {
                if let Some(image) = frame.as_ref().and_then(render_image)
                    && pictures.wanted.contains(target)
                {
                    pictures.small.insert(target.clone(), image);
                }
            }
            drop(pictures);
            let _ = self.wake.send(());
            before.clone_from(&wanted);
            // Another list is looked at soon, the same one later.
            let mut waited = Duration::ZERO;
            while waited < ROUND && !self.over() && self.pictures.lock().unwrap().wanted == before {
                std::thread::sleep(Duration::from_millis(100));
                waited += Duration::from_millis(100);
            }
        }
    }

    fn play(&self, turn: u64, share: Share) {
        let past = || self.over() || self.turn.load(Ordering::Acquire) != turn;
        let mirror = share.how.mirror && share.target.kind() == VideoKind::Camera;
        let how = How {
            screen: LIVE.0,
            camera: LIVE.1,
            ..share.how
        };
        let small = Share {
            how,
            part: None,
            ..share
        };
        let tell = |picture| {
            let mut pictures = self.pictures.lock().unwrap();
            // Looked at under the lock: `show` clears what an older one left.
            if !past() {
                pictures.live = Some(picture);
                let _ = self.wake.send(());
            }
        };
        let mut source = match super::open(small, past) {
            Ok(source) => source,
            Err(why) => return tell(Err(why)),
        };
        while !past() {
            let Some(frame) = source.next_frame() else {
                return tell(Err(crate::i18n::t(crate::i18n::Msg::CaptureGone).into()));
            };
            let frame = if mirror { frame.mirrored() } else { frame };
            if let Some(image) = render_image(&frame) {
                tell(Ok(image));
            }
        }
    }
}
