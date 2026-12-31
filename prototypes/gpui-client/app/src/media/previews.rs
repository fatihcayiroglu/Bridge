//! Small pictures of what could be shared, while somebody chooses. Nothing of it leaves this
//! computer, and everything ends when this is dropped.

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use bridge_voice::video::{I420Frame, VideoKind};
use gpui::RenderImage;

use super::{CaptureTarget, How, Share, size::Size};
use crate::{i18n::Msg, video::render_image};

/// Between two rounds of small pictures: often enough to find a window, rare enough to cost little.
const ROUND: Duration = Duration::from_millis(2500);
/// A window that was not drawn for so long is behind others or put away: nothing is looked at for it.
const AWAY: Duration = Duration::from_secs(6);
/// How large the one that was chosen is shown, and how often.
/// A part is chosen in it, and it can be made large.
const LIVE: (Size, Size) = (Size::new(540, 10), Size::new(540, 15));

#[derive(Default)]
struct Pictures {
    small: HashMap<CaptureTarget, Arc<RenderImage>>,
    signs: HashMap<i32, Option<Arc<RenderImage>>>,
    live: Option<Result<Arc<RenderImage>, String>>,
    /// What there is to say about that picture.
    about: Option<Msg>,
    /// What there should be pictures of.
    wanted: Vec<CaptureTarget>,
    /// When the window was drawn last.
    drawn: Option<Instant>,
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
        // Asked for here, so that it is known when something is chosen. Not in the tests: what this
        // computer encodes is measured once for the whole program, and plans made by it would then
        // depend on which test opened a picker first and on how fast the machine is (media/size.rs tests
        // plans with speeds of their own).
        #[cfg(not(test))]
        {
            let own = inner.clone();
            std::thread::spawn(move || {
                bridge_voice::video::Speeds::measure();
                let _ = own.wake.send(());
            });
        }
        (Self(inner), news)
    }

    /// Only what is on screen: pictures of everything else are let go.
    pub fn want(&self, wanted: Vec<CaptureTarget>) {
        let mut pictures = self.0.pictures.lock().unwrap();
        pictures.small.retain(|target, _| wanted.contains(target));
        pictures.wanted = wanted;
        pictures.drawn = Some(Instant::now());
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

    /// Why there may be nothing to see in it.
    pub fn about(&self) -> Option<Msg> {
        self.0.pictures.lock().unwrap().about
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
        let mut pictures = self.0.pictures.lock().unwrap();
        (pictures.live, pictures.about) = (None, None);
        drop(pictures);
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

/// Whether there is nothing but black in it. A few points are enough to say no.
fn black(frame: &I420Frame) -> bool {
    let dark = frame.y().iter().step_by(7).filter(|y| **y > 20).count();
    // The mouse alone does not make it a picture.
    dark * 1000 < frame.y().len() / 7
}

impl Inner {
    fn over(&self) -> bool {
        self.over.load(Ordering::Acquire)
    }

    /// Whether the window is not drawn any more.
    fn away(&self) -> bool {
        let drawn = self.pictures.lock().unwrap().drawn;
        drawn.is_some_and(|drawn| drawn.elapsed() > AWAY)
    }

    fn rounds(&self) {
        let mut before = vec![];
        while !self.over() {
            if self.away() {
                std::thread::sleep(Duration::from_millis(200));
                continue;
            }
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
        let guarded = super::guarded(&small.target);
        let tell = |picture, black: bool| {
            let mut pictures = self.pictures.lock().unwrap();
            // Looked at under the lock: `show` clears what an older one left.
            if !past() {
                pictures.live = Some(picture);
                pictures.about = match black {
                    true if guarded => Some(Msg::PreviewGuarded),
                    true => Some(Msg::PreviewBlack),
                    false => None,
                };
                let _ = self.wake.send(());
            }
        };
        while !past() {
            let mut source = match super::open(small.clone(), past) {
                Ok(source) => source,
                Err(why) => return tell(Err(why), false),
            };
            while !past() && !self.away() {
                let Some(frame) = source.next_frame() else {
                    return tell(
                        Err(crate::i18n::t(crate::i18n::Msg::CaptureGone).into()),
                        false,
                    );
                };
                let frame = if mirror { frame.mirrored() } else { frame };
                if let Some(image) = render_image(&frame) {
                    tell(Ok(image), black(&frame));
                }
            }
            // Nobody sees it: what it was taken from is let go, also a camera, until it is drawn.
            drop(source);
            while !past() && self.away() {
                std::thread::sleep(Duration::from_millis(200));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn black_is_told_from_a_dark_picture() {
        let mut frame = I420Frame::blank(320, 200);
        frame.y_mut().fill(16);
        assert!(black(&frame));
        frame.y_mut()[320 * 90..320 * 91].fill(200);
        assert!(!black(&frame), "a line of text is something");
    }
}
