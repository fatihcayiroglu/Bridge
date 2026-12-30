//! H.264 and HEVC on a Mac, by the part of the chip that is made for it where there is one. The part
//! that talks to the system is videotoolbox.m.

use std::{
    collections::VecDeque,
    ffi::{c_int, c_void},
    sync::Mutex,
    time::{Duration, Instant},
};

use super::{
    codec::{EncodedFrame, EncoderConfig},
    coder::{Told, Written},
    frame::{I420Frame, MOST_AREA, MOST_SIDE, fits},
};
use crate::{Result, VoiceError};

type Coded = extern "C" fn(*mut c_void, *const u8, usize, c_int);
type Picture = extern "C" fn(*mut c_void, c_int, c_int, *const u8, usize, *const u8, usize);

unsafe extern "C" {
    fn bridge_vt_encoder(
        hevc: c_int,
        width: c_int,
        height: c_int,
        fps: c_int,
        kbps: c_int,
        only_hardware: c_int,
        hardware: *mut c_int,
    ) -> *mut c_void;
    fn bridge_vt_flow(of: *mut c_void, most: c_int, to: *mut c_void, tell: Coded);
    fn bridge_vt_finish(of: *mut c_void);
    fn bridge_vt_rate(of: *mut c_void, fps: c_int, kbps: c_int);
    fn bridge_vt_encode(
        of: *mut c_void,
        y: *const u8,
        u: *const u8,
        v: *const u8,
        at: i64,
        key: c_int,
        to: *mut c_void,
        tell: Coded,
    ) -> c_int;
    fn bridge_vt_decoder(hevc: c_int) -> *mut c_void;
    fn bridge_vt_decode(
        of: *mut c_void,
        data: *const u8,
        length: usize,
        most_side: c_int,
        most_area: i64,
        to: *mut c_void,
        tell: Picture,
    ) -> c_int;
    fn bridge_vt_decoder_hardware(of: *mut c_void) -> c_int;
    fn bridge_vt_close(of: *mut c_void);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    H264,
    /// Only measured: the server passes H.264, VP8, VP9 and AV1 on, but not this.
    Hevc,
}

/// So many pictures are on their way through the chip at once.
const ON_THE_WAY: c_int = 2;

pub struct Encoder {
    of: *mut c_void,
    config: EncoderConfig,
    hardware: bool,
    at: i64,
    flow: Option<Box<Flowing>>,
}

/// What is known of a picture before it is written.
struct Given {
    captured: Instant,
    lasts: Duration,
}

/// Who hears of what is written, and when each picture was given that is on its way.
struct Flowing {
    given: Mutex<VecDeque<(Instant, Given)>>,
    out: Told,
}

// SAFETY: owned by this value alone and used through `&mut self`; its callback runs within the call.
unsafe impl Send for Encoder {}

impl Encoder {
    /// With `only_hardware` nothing is given back where the processor would have to do it.
    pub fn new(format: Format, config: EncoderConfig, only_hardware: bool) -> Result<Self> {
        if !fits(config.width, config.height) {
            return Err(VoiceError::Video("the picture is too large".into()));
        }
        let mut hardware = 0;
        // SAFETY: plain numbers, and a place for one of them that outlives the call.
        let of = unsafe {
            bridge_vt_encoder(
                (format == Format::Hevc).into(),
                config.width as c_int,
                config.height as c_int,
                config.fps.max(1) as c_int,
                config.bitrate_kbps.clamp(1, 1_000_000) as c_int,
                only_hardware.into(),
                &mut hardware,
            )
        };
        if of.is_null() {
            let (w, h) = (config.width, config.height);
            return Err(VoiceError::Video(format!("no {format:?} for {w}x{h}")));
        }
        Ok(Self {
            of,
            config,
            hardware: hardware == 1,
            at: 0,
            flow: None,
        })
    }

    /// From now on `send` comes back at once, and `out` hears of every picture when it is written, on
    /// another thread: the chip works on several of them at a time.
    pub fn flow(&mut self, out: Told) {
        extern "C" fn told(to: *mut c_void, data: *const u8, length: usize, key: c_int) {
            // SAFETY: `to` is the box below, which stays until the encoder has finished (`drop`);
            // `data` holds `length` bytes for the time of this call.
            let flow = unsafe { &*to.cast::<Flowing>() };
            let Some((began, given)) = flow.given.lock().unwrap().pop_front() else {
                return;
            };
            if data.is_null() {
                return;
            }
            let frame = EncodedFrame {
                // SAFETY: as above.
                data: unsafe { std::slice::from_raw_parts(data, length) }.to_vec(),
                keyframe: key != 0,
                captured: given.captured,
            };
            (flow.out)(Written {
                frame,
                lasts: given.lasts,
                work: began.elapsed(),
            });
        }
        let flow = Box::new(Flowing {
            given: Mutex::default(),
            out,
        });
        let to = (&raw const *flow).cast_mut().cast();
        // SAFETY: `of` lives until `drop`, and so does the box.
        unsafe { bridge_vt_flow(self.of, ON_THE_WAY, to, told) };
        self.flow = Some(flow);
    }

    /// Only after `flow`.
    pub fn send(&mut self, frame: &I420Frame, key: bool, lasts: Duration) -> Result<()> {
        let flow = self.flow.as_ref();
        let flow = flow.ok_or_else(|| VoiceError::Video("nobody hears of it".into()))?;
        let given = Given {
            captured: frame.captured,
            lasts,
        };
        let mut all = flow.given.lock().unwrap();
        all.push_back((Instant::now(), given));
        drop(all);
        let sent = self.encode(frame, key);
        if sent.is_err()
            && let Some(flow) = &self.flow
        {
            flow.given.lock().unwrap().pop_back();
        }
        sent.map(drop)
    }

    pub fn config(&self) -> EncoderConfig {
        self.config
    }

    pub fn hardware(&self) -> bool {
        self.hardware
    }

    /// Another rate needs no new beginning, unlike another size.
    pub fn set_rate(&mut self, fps: u32, kbps: u32) {
        (self.config.fps, self.config.bitrate_kbps) = (fps, kbps);
        // SAFETY: `of` lives until `drop`.
        unsafe {
            bridge_vt_rate(
                self.of,
                fps.max(1) as c_int,
                kbps.clamp(1, 1_000_000) as c_int,
            )
        };
    }

    pub fn encode(&mut self, frame: &I420Frame, key: bool) -> Result<Option<EncodedFrame>> {
        if (frame.width, frame.height) != (self.config.width, self.config.height) {
            return Err(VoiceError::Video("a picture of another size".into()));
        }
        extern "C" fn coded(to: *mut c_void, data: *const u8, length: usize, key: c_int) {
            // SAFETY: `to` is `out` below; `data` holds `length` bytes for the time of this call.
            unsafe {
                let out = &mut *to.cast::<Option<(Vec<u8>, bool)>>();
                *out = Some((std::slice::from_raw_parts(data, length).to_vec(), key != 0));
            }
        }
        let mut out: Option<(Vec<u8>, bool)> = None;
        let (y, u, v) = (frame.y(), frame.u(), frame.v());
        // SAFETY: the planes have the size the encoder was made for, checked above.
        let done = unsafe {
            bridge_vt_encode(
                self.of,
                y.as_ptr(),
                u.as_ptr(),
                v.as_ptr(),
                self.at,
                key.into(),
                (&raw mut out).cast(),
                coded,
            )
        };
        self.at += i64::from(90_000 / self.config.fps.max(1));
        if done < 0 {
            return Err(VoiceError::Video("the encoder of the system failed".into()));
        }
        Ok(out.map(|(data, keyframe)| EncodedFrame {
            data,
            keyframe,
            captured: frame.captured,
        }))
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        // SAFETY: made in `new`, closed once. Nobody calls into the box after it has finished.
        unsafe {
            bridge_vt_finish(self.of);
            bridge_vt_close(self.of);
        }
    }
}

pub struct Decoder(*mut c_void);

// SAFETY: as for `Encoder`.
unsafe impl Send for Decoder {}

impl Decoder {
    pub fn new(format: Format) -> Self {
        // SAFETY: a plain number.
        Self(unsafe { bridge_vt_decoder((format == Format::Hevc).into()) })
    }

    /// Whether a part of the chip does it. Known after the first picture.
    pub fn hardware(&self) -> bool {
        // SAFETY: it lives until `drop`.
        unsafe { bridge_vt_decoder_hardware(self.0) == 1 }
    }

    /// One picture in Annex B. An error means that only one that stands for itself helps.
    pub fn decode(&mut self, data: &[u8], captured: Instant) -> Result<Option<I420Frame>> {
        struct Out(Option<I420Frame>, Instant);
        extern "C" fn picture(
            to: *mut c_void,
            width: c_int,
            height: c_int,
            y: *const u8,
            y_row: usize,
            uv: *const u8,
            uv_row: usize,
        ) {
            if width < 2 || height < 2 || !fits(width as u32, height as u32) {
                return;
            }
            // SAFETY: `to` is `out` below; the planes have the rows the system says they have, for
            // the time of this call.
            unsafe {
                let out = &mut *to.cast::<Out>();
                let (wide, high) = (width as u32, height as u32);
                let rows = high as usize;
                let y = std::slice::from_raw_parts(y, y_row * rows);
                let uv = std::slice::from_raw_parts(uv, uv_row * (rows / 2));
                let frame = I420Frame::from_nv12_planes(wide, high, y, y_row, uv, uv_row, out.1);
                out.0 = Some(frame);
            }
        }
        let mut out = Out(None, captured);
        // SAFETY: `data` and `out` outlive the call.
        let done = unsafe {
            bridge_vt_decode(
                self.0,
                data.as_ptr(),
                data.len(),
                MOST_SIDE as c_int,
                i64::from(MOST_AREA),
                (&raw mut out).cast(),
                picture,
            )
        };
        match done {
            0.. => Ok(out.0),
            _ => Err(VoiceError::Video("the decoder of the system failed".into())),
        }
    }
}

impl Drop for Decoder {
    fn drop(&mut self) {
        // SAFETY: made in `new`, closed once.
        unsafe { bridge_vt_close(self.0) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::video::{PatternSource, read_marker};

    #[test]
    fn what_the_chip_encodes_it_decodes_in_order() {
        let config = EncoderConfig {
            width: 1280,
            height: 720,
            fps: 30,
            bitrate_kbps: 4000,
        };
        let source = PatternSource::new(1280, 720, 30);
        for format in [Format::H264, Format::Hevc] {
            // A virtual machine may have no such part; then the system does it with the processor.
            let mut encoder = Encoder::new(format, config, false).unwrap();
            let mut decoder = Decoder::new(format);
            for index in 0..20 {
                let coded = encoder.encode(&source.render(index), index == 10).unwrap();
                let coded = coded.expect("one for each");
                assert_eq!(
                    coded.keyframe,
                    index == 0 || index == 10,
                    "{format:?} {index}"
                );
                let picture = decoder.decode(&coded.data, Instant::now()).unwrap();
                assert_eq!(read_marker(&picture.unwrap()), Some(index), "{format:?}");
            }
        }
    }

    #[test]
    fn nonsense_is_refused() {
        for data in [&[][..], &[0, 0, 1], &[0, 0, 0, 1, 0x67, 1, 2, 3], &[7; 40]] {
            assert!(
                Decoder::new(Format::H264)
                    .decode(data, Instant::now())
                    .is_err()
            );
        }
        let far = EncoderConfig {
            width: 16_000,
            height: 16_000,
            fps: 30,
            bitrate_kbps: 1000,
        };
        assert!(Encoder::new(Format::H264, far, false).is_err());
    }
}
