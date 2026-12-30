//! What somebody shares, behind one door: the others keep one and the same stream while the source
//! behind it is changed, is given another quality or rests. While it rests nothing is captured.

use std::{
    sync::{Arc, Condvar, Mutex, MutexGuard},
    time::{Duration, Instant},
};

use bridge_voice::video::{Codec, I420Frame, VideoSource};

use super::Share;

/// While it rests, a still picture is sent this often, so that who comes later sees it as well.
const REST: Duration = Duration::from_secs(1);

type Source = Box<dyn VideoSource>;

struct Line {
    next: Option<Source>,
    share: Share,
    paused: bool,
}

/// Held by who may change it.
#[derive(Clone)]
pub(crate) struct Relay(Arc<(Mutex<Line>, Condvar)>);

/// Held by who sends it.
pub(crate) struct Relayed {
    line: Relay,
    now: Option<Source>,
    still: Option<I420Frame>,
    fps: u32,
    size: (u32, u32),
    /// For each of `Codec::ALL`.
    kbps: [Option<u32>; 2],
}

fn rates(of: &dyn VideoSource) -> [Option<u32>; 2] {
    Codec::ALL.map(|codec| of.bitrate_kbps(codec))
}

impl Relay {
    pub fn new(source: Source, share: Share) -> (Self, Relayed) {
        let (fps, size, kbps) = (source.fps(), source.size(), rates(&*source));
        let line = Line {
            next: Some(source),
            share,
            paused: false,
        };
        let line = Self(Arc::new((Mutex::new(line), Condvar::new())));
        let relayed = Relayed {
            line: line.clone(),
            now: None,
            still: None,
            fps,
            size,
            kbps,
        };
        (line, relayed)
    }

    fn line(&self) -> MutexGuard<'_, Line> {
        self.0.0.lock().unwrap()
    }

    /// Sends this from now on, also if the one before rested.
    pub fn change(&self, source: Source, share: Share) {
        let mut line = self.line();
        line.next = Some(source);
        line.share = share;
        line.paused = false;
        self.0.1.notify_all();
    }

    /// Lets go of the source. `change` brings one back.
    pub fn pause(&self) {
        let mut line = self.line();
        line.paused = true;
        line.next = None;
        self.0.1.notify_all();
    }

    pub fn now(&self) -> (Share, bool) {
        let line = self.line();
        (line.share.clone(), line.paused)
    }

    pub fn mirrored(&self) -> bool {
        self.line().share.how.mirror
    }
}

/// Dark, with the sign for a pause. Nothing of what was shared is in it.
fn resting(size: (u32, u32)) -> I420Frame {
    let mut frame = I420Frame::blank(size.0.max(2) & !1, size.1.max(2) & !1);
    let (wide, high) = (frame.width as usize, frame.height as usize);
    let (bar, tall) = ((high / 24).max(2), (high / 5).max(2));
    let bars = [wide / 2 - (2 * bar).min(wide / 2), wide / 2 + bar];
    let luma = frame.y_mut();
    luma.fill(24);
    for row in (high - tall) / 2..(high + tall) / 2 {
        for left in bars {
            let end = (left + bar).min(wide);
            luma[row * wide + left.min(end)..row * wide + end].fill(220);
        }
    }
    frame
}

impl VideoSource for Relayed {
    fn next_frame(&mut self) -> Option<I420Frame> {
        loop {
            let (next, paused) = {
                let mut line = self.line.line();
                (line.next.take(), line.paused)
            };
            if let Some(next) = next {
                (self.fps, self.size, self.kbps) = (next.fps(), next.size(), rates(&*next));
                // The one before ends here, on the thread that used it.
                self.now = Some(next);
                self.still = None;
            }
            if paused {
                if self.now.take().is_some() || self.still.is_none() {
                    self.still = Some(resting(self.size));
                } else {
                    let line = self.line.line();
                    let rests = |line: &mut Line| line.paused && line.next.is_none();
                    drop(self.line.0.1.wait_timeout_while(line, REST, rests).unwrap());
                    if !self.line.line().paused {
                        continue;
                    }
                }
                let mut still = self.still.clone()?;
                still.captured = Instant::now();
                return Some(still);
            }
            let frame = self.now.as_mut()?.next_frame();
            // While it was waited for, something else may have taken its place, or a pause: then
            // this picture is of what is not shared any more, and is not sent. It may also have
            // ended because of that.
            let line = self.line.line();
            if line.next.is_none() && !line.paused {
                return frame;
            }
        }
    }

    fn fps(&self) -> u32 {
        self.fps
    }
    fn size(&self) -> (u32, u32) {
        self.size
    }
    fn bitrate_kbps(&self, codec: Codec) -> Option<u32> {
        self.kbps[codec as usize]
    }
}

#[cfg(test)]
mod tests {
    use super::super::CaptureTarget;
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    struct Plain(u32, u32, Arc<AtomicU32>);

    impl VideoSource for Plain {
        fn next_frame(&mut self) -> Option<I420Frame> {
            self.1 = self.1.checked_sub(1)?;
            Some(I420Frame::blank(self.0, 64))
        }
        fn fps(&self) -> u32 {
            self.0
        }
        fn size(&self) -> (u32, u32) {
            (self.0, 64)
        }
    }

    impl Drop for Plain {
        fn drop(&mut self) {
            self.2.fetch_add(1, Ordering::SeqCst);
        }
    }

    /// Waits with its picture until it is let go on, as a screen does on which nothing moves.
    struct Slow(std::sync::mpsc::Receiver<()>);

    impl VideoSource for Slow {
        fn next_frame(&mut self) -> Option<I420Frame> {
            self.0.recv().ok()?;
            let mut frame = I420Frame::blank(500, 64);
            frame.y_mut().fill(99);
            Some(frame)
        }
        fn fps(&self) -> u32 {
            1
        }
        fn size(&self) -> (u32, u32) {
            (500, 64)
        }
    }

    #[test]
    fn a_picture_that_was_waited_for_is_not_sent_after_a_change_or_a_pause() {
        for pause in [false, true] {
            let ended = Arc::new(AtomicU32::new(0));
            let share = || Share::from(CaptureTarget::AnyCamera);
            let (go, waits) = std::sync::mpsc::channel();
            let (relay, mut sent) = Relay::new(Box::new(Slow(waits)), share());
            let next = std::thread::spawn(move || sent.next_frame().unwrap());
            // Until it has been taken and is asked for its picture.
            while relay.line().next.is_some() {
                std::thread::yield_now();
            }
            match pause {
                true => relay.pause(),
                false => relay.change(Box::new(Plain(200, 1, ended)), share()),
            }
            go.send(()).unwrap();
            let frame = next.join().unwrap();
            assert!(!frame.y().contains(&99), "nothing of the one before");
            assert_eq!(frame.width, if pause { 500 } else { 200 });
        }
    }

    #[test]
    fn the_source_is_changed_and_rests_while_the_stream_goes_on() {
        let ended = Arc::new(AtomicU32::new(0));
        let plain = |wide, many| Box::new(Plain(wide, many, ended.clone()));
        let share = || Share::from(CaptureTarget::AnyCamera);
        let (relay, mut sent) = Relay::new(plain(100, 9), share());
        assert_eq!(sent.next_frame().unwrap().width, 100);

        relay.change(plain(200, 1), share());
        assert_eq!(sent.next_frame().unwrap().width, 200);
        assert_eq!((sent.fps(), sent.size()), (200, (200, 64)));
        assert_eq!(ended.load(Ordering::SeqCst), 1, "the first one was let go");

        relay.pause();
        let still = sent.next_frame().expect("a still picture");
        assert_eq!(ended.load(Ordering::SeqCst), 2, "nothing is captured");
        assert!(still.y().contains(&220), "with the sign for a pause");
        assert!(relay.now().1);
        let began = Instant::now();
        assert_eq!(sent.next_frame().unwrap().width, 200);
        assert!(began.elapsed() > REST / 2, "and seldom");

        relay.change(plain(300, 1), share());
        assert_eq!(sent.next_frame().unwrap().width, 300);
        assert!(!relay.now().1);
        assert!(sent.next_frame().is_none(), "it ended by itself");
    }
}
