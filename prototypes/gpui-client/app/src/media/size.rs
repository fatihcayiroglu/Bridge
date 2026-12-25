//! How large and how often something is sent, and what stands in the way of more.

use bridge_voice::video::{
    Codec, Speeds,
    frame::{MOST_AREA, MOST_SIDE},
};

/// The short side of the pictures at most, how many a second, and what they may take.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Size {
    /// `NATIVE`: as large as the source is.
    pub high: u32,
    pub fps: u32,
    /// Kilobits a second; `None`: what fits the size.
    pub kbps: Option<u32>,
}

pub(crate) const NATIVE: u32 = 0;
pub(crate) const HEIGHTS: [u32; 7] = [360, 480, 720, 1080, 1440, 2160, 4320];
pub(crate) const RATES: [u32; 11] = [15, 24, 30, 48, 60, 90, 120, 144, 240, 360, 480];
/// What a height of one's own may be, and a rate of kilobits.
pub(crate) const OWN_HIGH: (u32, u32) = (144, 4320);
pub(crate) const OWN_KBPS: (u32, u32) = (200, 100_000);
/// What a server that says nothing about it plans for a screen (`MEDIASOUP_SCREEN_BITRATE`).
pub(crate) const USUAL_KBPS: u32 = 2500;
/// So much of what this computer can encode is given to a share; the rest is for everything else.
const SHARE_OF_SPEED: f64 = 0.8;

/// Why something is not offered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Why {
    /// The short side of the source has only so many points. Nothing is made larger than it is.
    Source(u32),
    /// The screen or the camera has only so many pictures a second.
    Rate(u32),
    /// This computer encodes about so many of these a second.
    Computer(u32),
}

/// What is known of a source.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Has {
    pub size: Option<(u32, u32)>,
    pub fps: Option<u32>,
}

impl Size {
    pub const fn new(high: u32, fps: u32) -> Self {
        Self {
            high,
            fps,
            kbps: None,
        }
    }

    /// The longest the short and the long side may be. The long one leaves room for two wide screens
    /// side by side.
    pub(crate) fn most(self) -> (u32, u32) {
        match self.high {
            NATIVE => (MOST_SIDE, MOST_SIDE),
            high => (high, (high * 32 / 9).min(MOST_SIDE)),
        }
    }

    /// What is sent of something this large: a picture is made smaller, never larger.
    pub(crate) fn of(self, size: (u32, u32)) -> (u32, u32) {
        let (wide, high) = (f64::from(size.0.max(2)), f64::from(size.1.max(2)));
        let (short, long) = self.most();
        let less = (f64::from(short) / wide.min(high))
            .min(f64::from(long) / wide.max(high))
            .min((f64::from(MOST_AREA) / (wide * high)).sqrt())
            .min(1.);
        let even = |n: f64| ((n * less + 0.001) as u32).max(2) & !1;
        (even(wide), even(high))
    }

    /// Points a second.
    pub(crate) fn points(self, size: (u32, u32)) -> f64 {
        let (wide, high) = self.of(size);
        f64::from(wide) * f64::from(high) * f64::from(self.fps)
    }

    /// What pictures of this size want. Two that follow each other quickly differ less.
    pub(crate) fn wants(self, size: (u32, u32), codec: Codec) -> u32 {
        let rate = f64::from(self.fps.min(30)) + f64::from(self.fps.saturating_sub(30)) / 2.;
        let points = f64::from(size.0) * f64::from(size.1) * rate;
        ((points * 0.048 / 1000. / 100. * f64::from(codec.needs())) as u32).clamp(300, OWN_KBPS.1)
    }

    /// And what they get: what somebody chose, or what they want, but not more than the server plans.
    pub(crate) fn kbps(self, size: (u32, u32), server: Option<u32>, codec: Codec) -> u32 {
        let own = self.kbps.unwrap_or_else(|| self.wants(size, codec));
        own.min(server.unwrap_or(USUAL_KBPS))
    }

    pub(crate) fn why_not(self, has: Has, speed: Speeds) -> Option<Why> {
        let short = has.size.map(|(wide, high)| wide.min(high));
        if let Some(short) = short.filter(|short| self.high > *short) {
            return Some(Why::Source(short));
        }
        if let Some(fps) = has.fps.filter(|fps| self.fps > *fps) {
            return Some(Why::Rate(fps));
        }
        // Nothing known of the source: the usual shape.
        let size = match (has.size, self.high) {
            (Some(size), _) => size,
            (None, NATIVE) => return None,
            (None, high) => (high * 16 / 9, high),
        };
        let once = Size { fps: 1, ..self }.points(size);
        let possible = (speed.at(self.of(size))? * SHARE_OF_SPEED / once) as u32;
        (self.fps > possible).then_some(Why::Computer(possible))
    }

    /// The largest that this source, this computer and this server carry without looking poor.
    pub(crate) fn best(has: Has, speed: Speeds, server: Option<u32>) -> Self {
        let highs = [NATIVE].into_iter().chain(HEIGHTS.into_iter().rev());
        let all = highs.flat_map(|high| [60, 30, 15].map(|fps| Size::new(high, fps)));
        let good = |size: &Size| {
            let sends = size.of(has.size.unwrap_or((1920, 1080)));
            let codec = speed.codec(sends);
            size.why_not(has, speed).is_none()
                && size.kbps(sends, server, codec) * 2 >= size.wants(sends, codec)
        };
        all.into_iter()
            .find(good)
            .unwrap_or_else(|| Size::new(HEIGHTS[0], RATES[0]).possible(has, speed))
    }

    /// The nearest to this that is possible: fewer pictures first, then smaller ones.
    pub(crate) fn possible(self, has: Has, speed: Speeds) -> Self {
        let mut now = self;
        while let Some(why) = now.why_not(has, speed) {
            let fewer = RATES.iter().rev().find(|fps| **fps < now.fps);
            let smaller = HEIGHTS.iter().rev().find(|high| match now.high {
                NATIVE => has.size.is_none_or(|(w, h)| **high < w.min(h)),
                own => **high < own,
            });
            match (why, fewer, smaller) {
                (Why::Source(_), ..) => now.high = NATIVE,
                (_, Some(fps), _) if now.fps > 15 && !matches!(why, Why::Computer(n) if n < 15) => {
                    now.fps = *fps;
                }
                (Why::Rate(fps), ..) => now.fps = fps.max(1),
                (_, _, Some(high)) => now.high = *high,
                // Not even the least is easy here: the least it is.
                _ => {
                    let fps = now.fps.min(RATES[0]);
                    return Size { fps, ..now };
                }
            }
            // A source with a rate of its own, below all that are offered.
            if now.fps == 0 {
                return self;
            }
        }
        now
    }
}

/// Everything there is to say about what would be sent. The profiles, the settings, the words beside
/// the button and what is started all come from here, so that they cannot say different things.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Plan {
    pub has: Has,
    pub speed: Speeds,
    pub server: Option<u32>,
    /// What somebody chose, which may have been for another source.
    pub liked: Size,
    /// What comes of it here.
    pub now: Size,
}

impl Plan {
    pub(crate) fn new(liked: Size, has: Has, speed: Speeds, server: Option<u32>) -> Self {
        let now = liked.possible(has, speed);
        Self {
            has,
            speed,
            server,
            liked,
            now,
        }
    }

    pub(crate) fn why_not(&self, size: Size) -> Option<Why> {
        size.why_not(self.has, self.speed)
    }

    pub(crate) fn possible(&self, size: Size) -> Size {
        size.possible(self.has, self.speed)
    }

    pub(crate) fn best(&self) -> Size {
        Size::best(self.has, self.speed, self.server)
    }

    /// How large the pictures are; `None`: the source does not say its size.
    pub(crate) fn sends(&self) -> Option<(u32, u32)> {
        self.has.size.map(|size| self.now.of(size))
    }

    /// What it gets of the line, and what it wants.
    pub(crate) fn line(&self) -> (u32, u32) {
        let sends = self.sends().unwrap_or_else(|| self.now.of((1920, 1080)));
        let codec = self.speed.codec(sends);
        let gets = self.now.kbps(sends, self.server, codec);
        (gets, self.now.wants(sends, codec))
    }

    /// What it is written in.
    pub(crate) fn codec(&self) -> Codec {
        self.speed
            .codec(self.now.of(self.has.size.unwrap_or((1920, 1080))))
    }

    /// About how many a second this computer encodes at this size.
    pub(crate) fn can(&self) -> Option<u32> {
        let once = Size { fps: 1, ..self.now }.points(self.has.size?);
        Some((self.speed.at(self.sends()?)? * SHARE_OF_SPEED / once) as u32)
    }

    /// Which part of what this computer encodes it takes.
    pub(crate) fn load(&self) -> Option<f64> {
        Some(self.now.points(self.has.size?) / self.speed.at(self.sends()?)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCREEN: Has = Has {
        size: Some((3420, 2224)),
        fps: Some(60),
    };
    /// As measured on a Mac with an M2.
    const M2: Speeds = Speeds {
        vp8: Some(380e6),
        chip: None,
    };

    fn only(vp8: f64) -> Speeds {
        Speeds {
            vp8: Some(vp8),
            chip: None,
        }
    }

    #[test]
    fn a_chip_does_what_it_can_and_the_processor_the_rest() {
        let both = Speeds {
            chip: Some(430e6),
            ..only(380e6)
        };
        let has = |size| Has {
            size: Some(size),
            fps: Some(60),
        };
        let plan = |size, liked| Plan::new(liked, has(size), both, Some(2500));
        let four = plan((3840, 2160), Size::new(2160, 30));
        assert_eq!((four.codec(), four.can()), (Codec::H264, Some(41)));
        let eight = plan((7680, 4320), Size::new(4320, 5));
        assert_eq!((eight.codec(), eight.can()), (Codec::Vp8, Some(9)));
        // For the same look it needs less, so that more is worth recommending.
        let without = Plan::new(four.liked, four.has, M2, Some(2500));
        assert!(four.line().1 < without.line().1);
        let points = |best: Size| best.points((3840, 2160));
        assert!(points(four.best()) > points(without.best()));
    }

    #[test]
    fn pictures_keep_their_shape_and_are_never_larger_than_the_source() {
        let size = |high| Size::new(high, 30);
        assert_eq!(size(1080).of((3420, 2224)), (1660, 1080));
        assert_eq!(size(4320).of((3420, 2224)), (3420, 2224), "not blown up");
        assert_eq!(size(4320).of((7680, 4320)), (7680, 4320));
        assert_eq!(size(2160).of((7680, 4320)), (3840, 2160));
        assert_eq!(size(1440).of((5120, 1440)), (5120, 1440), "very wide");
        assert_eq!(size(1080).of((1080, 1920)), (1080, 1920), "upright");
        assert_eq!(size(NATIVE).of((3440, 1441)), (3440, 1440));
        let (w, h) = size(NATIVE).of((15360, 8640));
        assert!(bridge_voice::video::frame::fits(w, h), "{w}x{h}");
        for high in HEIGHTS {
            for source in [(16000, 200), (200, 16000), (854, 480), (3, 3)] {
                let (w, h) = size(high).of(source);
                assert!(w <= source.0 && h <= source.1 && w % 2 == 0 && h % 2 == 0);
            }
        }
    }

    #[test]
    fn the_short_side_counts_whichever_way_a_source_stands() {
        let has = |size| Has {
            size: Some(size),
            fps: Some(60),
        };
        // Upright, wide, square, and parts that were cut out.
        for (source, short) in [
            ((600, 1300), 600),
            ((1300, 600), 600),
            ((900, 900), 900),
            ((1710, 2224), 1710),
            ((3420, 500), 500),
        ] {
            for high in HEIGHTS {
                let size = Size::new(high, 15);
                let not = size.why_not(has(source), M2);
                assert_eq!(not, (high > short).then_some(Why::Source(short)));
                let (w, h) = size.of(source);
                assert!(w.min(h) <= high && w <= source.0 && h <= source.1);
                // Turned by a quarter it is the same picture.
                assert_eq!(size.of((source.1, source.0)), (h, w));
                let shape = f64::from(w) / f64::from(h);
                let was = f64::from(source.0) / f64::from(source.1);
                assert!(
                    (shape / was - 1.).abs() < 0.03,
                    "{source:?} {high}: {w}x{h}"
                );
            }
        }
        assert_eq!(Size::new(1080, 15).of((600, 1300)), (600, 1300));
        assert_eq!(Size::new(1080, 15).of((1710, 2224)), (1080, 1404));
    }

    #[test]
    fn chosen_offered_possible_and_recommended_are_told_apart() {
        let has = Has {
            size: Some((600, 1300)),
            fps: Some(60),
        };
        let plan = Plan::new(Size::new(1080, 15), has, M2, Some(2500));
        assert_eq!((plan.liked.fps, plan.now.fps), (15, 15));
        assert_eq!(plan.has.fps, Some(60));
        assert_eq!(plan.best().fps, 60);
        assert_eq!(plan.can(), Some(389));
        assert_eq!(plan.sends(), Some((600, 1300)));
        // Too much for this screen: what was wished stays known, what comes is another.
        let plan = Plan::new(Size::new(1080, 240), has, M2, Some(2500));
        assert_eq!((plan.liked.fps, plan.now), (240, Size::new(NATIVE, 60)));
        assert_eq!(plan.why_not(plan.now), None);
    }

    #[test]
    fn it_is_said_what_stands_in_the_way() {
        let why = |high, fps, has| Size::new(high, fps).why_not(has, M2);
        assert_eq!(why(4320, 30, SCREEN), Some(Why::Source(2224)));
        assert_eq!(why(1080, 120, SCREEN), Some(Why::Rate(60)));
        assert_eq!(why(1080, 60, SCREEN), None);
        assert_eq!(why(2160, 60, SCREEN), Some(Why::Computer(42)));
        assert_eq!(why(2160, 30, SCREEN), None);
        assert_eq!(why(NATIVE, 60, SCREEN), Some(Why::Computer(39)));
        let eight = Has {
            size: Some((7680, 4320)),
            fps: Some(60),
        };
        assert_eq!(why(4320, 15, eight), Some(Why::Computer(9)));
        let fast = Size::new(4320, 60).why_not(eight, only(3e9));
        assert_eq!(fast, None, "a faster computer may");
        assert_eq!(why(720, 240, Has::default()), None);
        assert_eq!(why(1080, 240, Has::default()), Some(Why::Computer(146)));
        assert_eq!(
            Size::new(4320, 240).why_not(Has::default(), Speeds::default()),
            None
        );
    }

    #[test]
    fn what_is_not_possible_becomes_the_nearest_that_is() {
        let eight = Has {
            size: Some((7680, 4320)),
            fps: Some(240),
        };
        for has in [SCREEN, eight, Has::default()] {
            for high in HEIGHTS.into_iter().chain([NATIVE]) {
                for fps in RATES {
                    let size = Size::new(high, fps).possible(has, M2);
                    assert_eq!(size.why_not(has, M2), None, "{high} {fps} {has:?}");
                }
            }
        }
        assert_eq!(
            Size::new(2160, 60).possible(SCREEN, M2),
            Size::new(2160, 30)
        );
        assert_eq!(
            Size::new(1080, 30).possible(SCREEN, M2),
            Size::new(1080, 30)
        );
        assert_eq!(
            Size::new(1440, 30)
                .possible(
                    Has {
                        size: Some((1280, 720)),
                        fps: None
                    },
                    M2
                )
                .high,
            NATIVE
        );
        let slow = Size::new(1080, 60).possible(SCREEN, only(1e6));
        assert_eq!(slow, Size::new(360, 15), "it ends");
    }

    #[test]
    fn what_is_recommended_is_possible_and_grows_with_what_there_is() {
        let points = |has: Has, speed, server| {
            let best = Size::best(has, speed, server);
            assert_eq!(best.why_not(has, speed), None);
            let (w, h) = best.of(has.size.unwrap());
            w * h
        };
        let little = points(SCREEN, M2, Some(2500));
        let line = points(SCREEN, M2, Some(50_000));
        assert!(little < line, "{little} {line}");
        assert!(points(SCREEN, only(20e6), Some(50_000)) < line);
        let small = Has {
            size: Some((1280, 720)),
            fps: Some(60),
        };
        assert_eq!(Size::best(small, M2, Some(50_000)), Size::new(NATIVE, 60));
    }

    #[test]
    fn the_server_has_the_last_word_on_the_rate() {
        let four = Size::new(2160, 30);
        assert_eq!(four.kbps((3840, 2160), None, Codec::Vp8), USUAL_KBPS);
        assert!((11_000..13_000).contains(&four.kbps((3840, 2160), Some(50_000), Codec::Vp8)));
        let own = Size {
            kbps: Some(8000),
            ..four
        };
        assert_eq!(own.kbps((3840, 2160), Some(50_000), Codec::Vp8), 8000);
        assert_eq!(own.kbps((3840, 2160), Some(5000), Codec::Vp8), 5000);
    }
}
