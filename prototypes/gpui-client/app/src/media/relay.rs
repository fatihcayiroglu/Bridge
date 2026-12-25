//! What somebody shares, behind one door: the others keep one and the same stream while the source
//! behind it is changed, is given another quality or rests. While it rests nothing is captured.

use std::{
    sync::{Arc, Condvar, Mutex, MutexGuard},
    time::{Duration, Instant},
};

use bridge_voice::video::{I420Frame, VideoSource};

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
    kbps: Option<u32>,
}

impl Relay {
    pub fn new(source: Source, share: Share) -> (Self, Relayed) {
        let (fps, size, kbps) = (source.fps(), source.size(), source.bitrate_kbps());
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

/// The last picture, dark and with the sign for a pause.
fn resting(mut frame: I420Frame) -> I420Frame {
    let (wide, high) = (frame.width as usize, frame.height as usize);
    let (bar, tall) = ((high / 24).max(2), (high / 5).max(2));
    let bars = [wide / 2 - (2 * bar).min(wide / 2), wide / 2 + bar];
    let luma = frame.y_mut();
    luma.iter_mut().for_each(|y| *y = 16 + (*y).max(16) / 6);
    for row in (high - tall) / 2..(high + tall) / 2 {
        for left in bars {
            let end = (left + bar).min(wide);
            luma[row * wide + left.min(end)..row * wide + end].fill(220);
        }
    }
    let size = wide * high;
    // Hardly any colour is left as well.
    let grey = |c: &mut u8| *c = (128 + (i16::from(*c) - 128) / 4) as u8;
    frame.data[size..].iter_mut().for_each(grey);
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
                (self.fps, self.size, self.kbps) = (next.fps(), next.size(), next.bitrate_kbps());
                // The one before ends here, on the thread that used it.
                self.now = Some(next);
                self.still = None;
            }
            if paused {
                if let Some(mut last) = self.now.take() {
                    let frame = last.next_frame();
                    drop(last);
                    let (wide, high) = self.size;
                    let blank = || I420Frame::blank(wide.max(2) & !1, high.max(2) & !1);
                    self.still = Some(resting(frame.unwrap_or_else(blank)));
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
            if frame.is_some() {
                return frame;
            }
            // It ended because something else takes its place.
            let line = self.line.line();
            if line.next.is_none() && !line.paused {
                return None;
            }
        }
    }

    fn fps(&self) -> u32 {
        self.fps
    }
    fn size(&self) -> (u32, u32) {
        self.size
    }
    fn bitrate_kbps(&self) -> Option<u32> {
        self.kbps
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
