//! VP8 encode/decode through the system libvpx (`env-libvpx-sys`, bindings generated against the
//! installed headers). All libvpx FFI of the crate lives in this file.
//!
//! Real-time settings mirror what libwebrtc uses for VP8 camera/screen: one-pass CBR, no lag,
//! error resilient, keyframes on request (PLI/FIR from the SFU) rather than on a short interval.

use std::{ffi::c_void, mem::MaybeUninit, ptr, time::Instant};

// Linux and macOS both use the crate env-libvpx-sys, named apart for each (Cargo.toml).
#[cfg(target_os = "windows")]
use super::vpx_ffi_windows as vpx;
#[cfg(target_os = "macos")]
use vpx_mac as vpx;
#[cfg(target_os = "linux")]
use vpx_sys as vpx;

use super::frame::{I420Frame, fits};
use crate::{Result, VoiceError};

fn check(what: &str, err: vpx::vpx_codec_err_t) -> Result<()> {
    if err == vpx::vpx_codec_err_t::VPX_CODEC_OK {
        Ok(())
    } else {
        Err(VoiceError::Video(format!("libvpx {what}: {err:?}")))
    }
}

/// libvpx runtime version string, e.g. "v1.14.0" (logged as build evidence).
pub fn libvpx_version() -> String {
    // SAFETY: returns a pointer to a static NUL-terminated string owned by libvpx.
    unsafe { std::ffi::CStr::from_ptr(vpx::vpx_codec_version_str()) }
        .to_string_lossy()
        .into_owned()
}

/// One compressed VP8 frame.
#[derive(Debug, Clone)]
pub struct EncodedFrame {
    pub data: Vec<u8>,
    pub keyframe: bool,
    pub captured: Instant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EncoderConfig {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
}

pub struct Vp8Encoder {
    ctx: Box<vpx::vpx_codec_ctx_t>,
    cfg: EncoderConfig,
    pts: i64,
}

// SAFETY: the libvpx context is owned exclusively by this value and only used through `&mut self`;
// libvpx contexts carry no thread affinity, so moving one to another thread is sound.
unsafe impl Send for Vp8Encoder {}

impl Vp8Encoder {
    pub fn new(cfg: EncoderConfig) -> Result<Self> {
        if cfg.width < 16
            || cfg.height < 16
            || !cfg.width.is_multiple_of(2)
            || !cfg.height.is_multiple_of(2)
        {
            return Err(VoiceError::Video(format!(
                "VP8 encoder needs even dimensions >= 16, got {}x{}",
                cfg.width, cfg.height
            )));
        }
        if !fits(cfg.width, cfg.height) {
            return Err(VoiceError::Video("the picture is too large".into()));
        }
        // SAFETY: vpx_codec_vp8_cx returns a static interface; enc_config_default fully
        // initialises `c` on success (checked); the zeroed ctx is the documented pre-init state.
        unsafe {
            let iface = vpx::vpx_codec_vp8_cx();
            let mut c = MaybeUninit::<vpx::vpx_codec_enc_cfg_t>::zeroed();
            check(
                "enc_config_default",
                vpx::vpx_codec_enc_config_default(iface, c.as_mut_ptr(), 0),
            )?;
            let mut c = c.assume_init();
            c.g_w = cfg.width;
            c.g_h = cfg.height;
            c.g_timebase.num = 1;
            c.g_timebase.den = 90_000;
            c.rc_target_bitrate = cfg.bitrate_kbps;
            c.rc_end_usage = vpx::vpx_rc_mode::VPX_CBR;
            c.g_pass = vpx::vpx_enc_pass::VPX_RC_ONE_PASS;
            c.g_lag_in_frames = 0;
            c.g_error_resilient = vpx::VPX_ERROR_RESILIENT_DEFAULT as _;
            c.g_threads = std::thread::available_parallelism().map_or(1, |n| n.get().min(4)) as _;
            c.rc_min_quantizer = 2;
            c.rc_max_quantizer = 56;
            c.rc_undershoot_pct = 100;
            c.rc_overshoot_pct = 15;
            c.rc_buf_initial_sz = 500;
            c.rc_buf_optimal_sz = 600;
            c.rc_buf_sz = 1000;
            c.rc_dropframe_thresh = 0;
            c.kf_mode = vpx::vpx_kf_mode::VPX_KF_AUTO;
            c.kf_max_dist = 3000;
            let mut ctx: Box<vpx::vpx_codec_ctx_t> = Box::new(std::mem::zeroed());
            check(
                "enc_init",
                vpx::vpx_codec_enc_init_ver(
                    &mut *ctx,
                    iface,
                    &c,
                    0,
                    vpx::VPX_ENCODER_ABI_VERSION as _,
                ),
            )?;
            // Real-time speed (libwebrtc uses -6 for desktop VP8).
            check(
                "set cpuused",
                vpx::vpx_codec_control_(
                    &mut *ctx,
                    vpx::vp8e_enc_control_id::VP8E_SET_CPUUSED as _,
                    -6 as std::os::raw::c_int,
                ),
            )?;
            Ok(Self { ctx, cfg, pts: 0 })
        }
    }

    pub fn config(&self) -> EncoderConfig {
        self.cfg
    }

    /// Encode one picture (must match the configured size). Returns zero or more packets.
    pub fn encode(&mut self, frame: &I420Frame, force_keyframe: bool) -> Result<Vec<EncodedFrame>> {
        if frame.width != self.cfg.width || frame.height != self.cfg.height {
            return Err(VoiceError::Video(format!(
                "frame {}x{} does not match encoder {}x{}",
                frame.width, frame.height, self.cfg.width, self.cfg.height
            )));
        }
        let duration = (90_000 / self.cfg.fps.max(1)) as u64;
        let mut out = Vec::new();
        // SAFETY: `img` wraps `frame.data` (packed I420 of exactly w×h, checked above and by
        // I420Frame's invariant) for the duration of vpx_codec_encode, which only reads it.
        // Packets returned by get_cx_data point into the context and are copied before the next
        // call into the encoder.
        unsafe {
            let mut img = MaybeUninit::<vpx::vpx_image_t>::zeroed();
            let wrapped = vpx::vpx_img_wrap(
                img.as_mut_ptr(),
                vpx::vpx_img_fmt::VPX_IMG_FMT_I420,
                frame.width,
                frame.height,
                1,
                frame.data.as_ptr() as *mut u8,
            );
            if wrapped.is_null() {
                return Err(VoiceError::Video("vpx_img_wrap failed".into()));
            }
            let flags = if force_keyframe {
                vpx::VPX_EFLAG_FORCE_KF as _
            } else {
                0
            };
            check(
                "encode",
                vpx::vpx_codec_encode(
                    &mut *self.ctx,
                    wrapped,
                    self.pts,
                    duration as _,
                    flags,
                    vpx::VPX_DL_REALTIME as _,
                ),
            )?;
            self.pts += duration as i64;
            let mut iter: vpx::vpx_codec_iter_t = ptr::null();
            loop {
                let pkt = vpx::vpx_codec_get_cx_data(&mut *self.ctx, &mut iter);
                if pkt.is_null() {
                    break;
                }
                if (*pkt).kind != vpx::vpx_codec_cx_pkt_kind::VPX_CODEC_CX_FRAME_PKT {
                    continue;
                }
                let f = (*pkt).data.frame;
                out.push(EncodedFrame {
                    data: std::slice::from_raw_parts(f.buf as *const u8, f.sz).to_vec(),
                    keyframe: (f.flags & vpx::VPX_FRAME_IS_KEY as vpx::vpx_codec_frame_flags_t)
                        != 0,
                    captured: frame.captured,
                });
            }
        }
        Ok(out)
    }

    /// Another rate of pictures and of bits, without beginning anew.
    pub fn retune(&mut self, fps: u32, kbps: u32) -> Result<()> {
        if kbps != self.cfg.bitrate_kbps {
            self.set_bitrate_kbps(kbps)?;
        }
        // It only says how long a picture lasts.
        self.cfg.fps = fps;
        Ok(())
    }

    /// Change the target bitrate (e.g. following REMB / transport estimates).
    pub fn set_bitrate_kbps(&mut self, kbps: u32) -> Result<()> {
        // SAFETY: reads the live config through the context's own pointer and writes it back with
        // the documented enc_config_set call.
        unsafe {
            let cfg = self.ctx.config.enc;
            if cfg.is_null() {
                return Err(VoiceError::Video("encoder has no config".into()));
            }
            let mut c = *cfg;
            c.rc_target_bitrate = kbps;
            check(
                "enc_config_set",
                vpx::vpx_codec_enc_config_set(&mut *self.ctx, &c),
            )?;
        }
        self.cfg.bitrate_kbps = kbps;
        Ok(())
    }
}

impl Drop for Vp8Encoder {
    fn drop(&mut self) {
        // SAFETY: the context was initialised in `new` and is destroyed exactly once.
        unsafe {
            vpx::vpx_codec_destroy(&mut *self.ctx);
        }
    }
}

/// How large a picture that stands for itself says it is (RFC 6386, 9.1). `None` of the others.
fn vp8_size(data: &[u8]) -> Option<(u32, u32)> {
    let [first, _, _, 0x9d, 0x01, 0x2a, a, b, c, d, ..] = *data else {
        return None;
    };
    let side = |low, high| u32::from(u16::from_le_bytes([low, high]) & 0x3fff);
    (first & 1 == 0).then(|| (side(a, b), side(c, d)))
}

pub struct Vp8Decoder {
    ctx: Box<vpx::vpx_codec_ctx_t>,
}

// SAFETY: as for Vp8Encoder — exclusively owned, used through `&mut self` only.
unsafe impl Send for Vp8Decoder {}

impl Vp8Decoder {
    pub fn new() -> Result<Self> {
        // SAFETY: zeroed ctx is the documented pre-init state; a null config selects defaults.
        unsafe {
            let mut ctx: Box<vpx::vpx_codec_ctx_t> = Box::new(std::mem::zeroed());
            check(
                "dec_init",
                vpx::vpx_codec_dec_init_ver(
                    &mut *ctx,
                    vpx::vpx_codec_vp8_dx(),
                    ptr::null(),
                    0,
                    vpx::VPX_DECODER_ABI_VERSION as _,
                ),
            )?;
            Ok(Self { ctx })
        }
    }

    /// Decode one complete VP8 frame; returns the pictures it produced (normally one).
    pub fn decode(&mut self, data: &[u8], captured: Instant) -> Result<Vec<I420Frame>> {
        // Before libvpx makes room for it.
        if vp8_size(data).is_some_and(|(w, h)| !fits(w, h)) {
            return Err(VoiceError::Video("the picture is too large".into()));
        }
        let mut out = Vec::new();
        // SAFETY: `data` outlives the call; frames from get_frame point into decoder-owned
        // buffers valid until the next decode call and are copied out immediately, using the
        // plane pointers/strides/dimensions libvpx reports.
        unsafe {
            check(
                "decode",
                vpx::vpx_codec_decode(
                    &mut *self.ctx,
                    data.as_ptr(),
                    data.len() as _,
                    ptr::null_mut::<c_void>(),
                    0,
                ),
            )?;
            let mut iter: vpx::vpx_codec_iter_t = ptr::null();
            loop {
                let img = vpx::vpx_codec_get_frame(&mut *self.ctx, &mut iter);
                if img.is_null() {
                    break;
                }
                let img = &*img;
                if img.fmt != vpx::vpx_img_fmt::VPX_IMG_FMT_I420 {
                    return Err(VoiceError::Video(format!(
                        "unexpected decoded format {:?}",
                        img.fmt
                    )));
                }
                let (w, h) = (img.d_w & !1, img.d_h & !1);
                let plane = |i: usize, rows: u32| {
                    let stride = img.stride[i] as usize;
                    (
                        std::slice::from_raw_parts(img.planes[i], stride * rows as usize),
                        stride,
                    )
                };
                out.push(I420Frame::from_planes(
                    w,
                    h,
                    [plane(0, h), plane(1, h / 2), plane(2, h / 2)],
                    captured,
                ));
            }
        }
        Ok(out)
    }
}

impl Drop for Vp8Decoder {
    fn drop(&mut self) {
        // SAFETY: initialised in `new`, destroyed exactly once.
        unsafe {
            vpx::vpx_codec_destroy(&mut *self.ctx);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::video::VideoSource;
    use crate::video::pattern::{PatternSource, read_marker};

    #[test]
    fn libvpx_is_the_pinned_system_version() {
        let v = libvpx_version();
        eprintln!("libvpx runtime {v}");
        assert!(v.starts_with("v1.") || v.starts_with("1."), "{v}");
    }

    #[test]
    fn a_picture_that_says_it_is_huge_is_not_even_begun() {
        let config = EncoderConfig {
            width: 320,
            height: 180,
            fps: 30,
            bitrate_kbps: 500,
        };
        let picture = PatternSource::new(320, 180, 30).render(1);
        let mut coded = Vp8Encoder::new(config)
            .unwrap()
            .encode(&picture, true)
            .unwrap();
        let data = &mut coded[0].data;
        assert_eq!(vp8_size(data), Some((320, 180)));
        data[6..10].copy_from_slice(&[0xff, 0x3f, 0xff, 0x3f]);
        let told = Vp8Decoder::new().unwrap().decode(data, Instant::now());
        assert!(told.unwrap_err().to_string().contains("too large"));
        let far = EncoderConfig {
            width: 8194,
            ..config
        };
        assert!(Vp8Encoder::new(far).is_err());
        assert!(fits(7680, 4320) && fits(8192, 2160) && !fits(8192, 8192));
    }

    /// The marker the pattern stamps into each picture survives VP8 encode→decode, frame after
    /// frame, in order: the real codec path, no mocked frames.
    #[test]
    fn vp8_round_trip_preserves_frame_markers_in_order() {
        let (w, h) = (640, 360);
        let mut src = PatternSource::new(w, h, 30);
        let mut enc = Vp8Encoder::new(EncoderConfig {
            width: w,
            height: h,
            fps: 30,
            bitrate_kbps: 800,
        })
        .unwrap();
        let mut dec = Vp8Decoder::new().unwrap();
        let mut seen = vec![];
        let mut keyframes = 0;
        for i in 0..60u32 {
            let frame = src.next_frame().expect("pattern frame");
            for pkt in enc.encode(&frame, i == 30).unwrap() {
                keyframes += pkt.keyframe as u32;
                for pic in dec.decode(&pkt.data, pkt.captured).unwrap() {
                    assert_eq!((pic.width, pic.height), (w, h));
                    seen.push(read_marker(&pic).expect("marker readable after VP8"));
                }
            }
        }
        assert_eq!(seen, (0..60).collect::<Vec<u32>>());
        assert_eq!(keyframes, 2, "first frame plus the forced one");
    }

    /// A new rate is taken without beginning anew: no keyframe, every picture still decoded in order, and
    /// fewer bits a picture once the encoder has followed (D13-06-04).
    #[test]
    fn a_new_rate_is_followed_without_beginning_anew() {
        let (w, h) = (640, 360);
        let mut src = PatternSource::new(w, h, 30);
        let mut enc = Vp8Encoder::new(EncoderConfig {
            width: w,
            height: h,
            fps: 30,
            bitrate_kbps: 2000,
        })
        .unwrap();
        let mut dec = Vp8Decoder::new().unwrap();
        let (mut seen, mut keyframes, mut sizes) = (vec![], 0, vec![]);
        for i in 0..120u32 {
            if i == 60 {
                enc.retune(15, 200).unwrap();
                assert_eq!((enc.config().fps, enc.config().bitrate_kbps), (15, 200));
            }
            let frame = src.next_frame().expect("pattern frame");
            let mut bytes = 0;
            for pkt in enc.encode(&frame, false).unwrap() {
                keyframes += pkt.keyframe as u32;
                bytes += pkt.data.len();
                for pic in dec.decode(&pkt.data, pkt.captured).unwrap() {
                    seen.push(read_marker(&pic).expect("marker readable after VP8"));
                }
            }
            sizes.push(bytes);
        }
        assert_eq!(seen, (0..120).collect::<Vec<u32>>());
        assert_eq!(keyframes, 1, "only the first picture is a keyframe");
        let mean = |part: &[usize]| part.iter().sum::<usize>() as f64 / part.len() as f64;
        let (before, after) = (mean(&sizes[30..60]), mean(&sizes[90..120]));
        assert!(
            after < before * 0.5,
            "{before:.0} bytes a picture before, {after:.0} after"
        );
    }

    #[test]
    fn garbage_is_a_decode_error_not_a_picture() {
        let mut dec = Vp8Decoder::new().unwrap();
        let r = dec.decode(&[0xff; 64], Instant::now());
        assert!(r.is_err() || r.unwrap().is_empty());
    }

    #[test]
    fn wrong_size_frame_is_refused() {
        let mut enc = Vp8Encoder::new(EncoderConfig {
            width: 320,
            height: 240,
            fps: 30,
            bitrate_kbps: 300,
        })
        .unwrap();
        assert!(enc.encode(&I420Frame::blank(640, 360), false).is_err());
        assert!(
            Vp8Encoder::new(EncoderConfig {
                width: 321,
                height: 240,
                fps: 30,
                bitrate_kbps: 300
            })
            .is_err()
        );
    }
}
