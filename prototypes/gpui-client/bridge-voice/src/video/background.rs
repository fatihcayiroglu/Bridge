//! Optional, local, performance-measured background blur and virtual background for camera frames
//! (requirement D16-06-09).
//!
//! - Off by default (`BackgroundEffect::Off`), zero cost when disabled.
//! - Runs 100% locally on tightly packed `I420Frame` planes; no external service or network call.
//! - Measures every frame's processing duration and automatically disables the effect if the
//!   rolling average exceeds the configured frame budget (`max_frame_budget`) for 5 consecutive
//!   frames, ensuring call smoothness is never degraded on slower hardware.

use std::time::{Duration, Instant};

use super::frame::I420Frame;

/// User-selected local camera background effect.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum BackgroundEffect {
    #[default]
    Off,
    /// Separable box blur applied to background pixels (radius clamped to 2..=16 pixels).
    Blur { radius: u8 },
    /// Solid virtual background color in I420 (Y, U, V).
    VirtualColor { y: u8, u: u8, v: u8 },
    /// Custom local virtual background frame (resized/cropped to match camera dimensions).
    VirtualImage {
        width: u32,
        height: u32,
        data: Vec<u8>,
    },
}

/// Measured performance telemetry for `BackgroundProcessor`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct BackgroundStats {
    pub frames_processed: u64,
    pub last_frame_us: u64,
    pub avg_frame_us: u64,
    pub max_frame_us: u64,
    pub auto_disabled_for_budget: bool,
}

/// Stateful, budget-guarded local background processor.
#[derive(Debug, Clone)]
pub struct BackgroundProcessor {
    effect: BackgroundEffect,
    max_frame_budget: Duration,
    consecutive_over_budget: u32,
    stats: BackgroundStats,
}

impl Default for BackgroundProcessor {
    fn default() -> Self {
        Self::new(BackgroundEffect::Off, Duration::from_millis(12))
    }
}

impl BackgroundProcessor {
    pub fn new(effect: BackgroundEffect, max_frame_budget: Duration) -> Self {
        Self {
            effect,
            max_frame_budget,
            consecutive_over_budget: 0,
            stats: BackgroundStats::default(),
        }
    }

    pub fn effect(&self) -> &BackgroundEffect {
        &self.effect
    }

    pub fn set_effect(&mut self, effect: BackgroundEffect) {
        self.effect = effect;
        self.consecutive_over_budget = 0;
        self.stats.auto_disabled_for_budget = false;
    }

    pub fn stats(&self) -> BackgroundStats {
        self.stats
    }

    /// Processes a camera `I420Frame` in place according to the active `BackgroundEffect`.
    /// When `Off` or auto-disabled due to budget overrun, returns immediately without modifying the frame.
    pub fn process(&mut self, frame: &mut I420Frame) {
        if matches!(self.effect, BackgroundEffect::Off) || self.stats.auto_disabled_for_budget {
            return;
        }
        let started = Instant::now();
        let (w, h) = (frame.width as usize, frame.height as usize);
        if w < 4 || h < 4 {
            return;
        }

        // Soft elliptical portrait foreground mask (0 = background, 255 = foreground) with
        // feathering at the boundary so transitions stay smooth without hard jagged edges.
        let y_mask = build_portrait_mask(w, h);
        let uv_mask = build_portrait_mask(w / 2, h / 2);

        match &self.effect {
            BackgroundEffect::Off => return,
            BackgroundEffect::Blur { radius } => {
                let r = usize::from((*radius).clamp(2, 16));
                let y_blur = box_blur_plane(frame.y(), w, h, r);
                let u_blur = box_blur_plane(frame.u(), w / 2, h / 2, (r / 2).max(1));
                let v_blur = box_blur_plane(frame.v(), w / 2, h / 2, (r / 2).max(1));
                blend_plane(frame.y_mut(), &y_blur, &y_mask);
                blend_chroma(frame, &u_blur, &v_blur, &uv_mask);
            }
            BackgroundEffect::VirtualColor { y, u, v } => {
                let (by, bu, bv) = (*y, *u, *v);
                for (px, &m) in frame.y_mut().iter_mut().zip(y_mask.iter()) {
                    *px = blend_byte(*px, by, m);
                }
                let y_len = w * h;
                let c_len = (w / 2) * (h / 2);
                let (u_dst, v_dst) = frame.data[y_len..y_len + 2 * c_len].split_at_mut(c_len);
                for ((up, vp), &m) in u_dst.iter_mut().zip(v_dst.iter_mut()).zip(uv_mask.iter()) {
                    *up = blend_byte(*up, bu, m);
                    *vp = blend_byte(*vp, bv, m);
                }
            }
            BackgroundEffect::VirtualImage {
                width,
                height,
                data,
            } => {
                let expected = I420Frame::byte_len(*width, *height);
                if *width >= 2 && *height >= 2 && data.len() == expected {
                    let (bw, bh) = (*width as usize, *height as usize);
                    let by_plane = &data[..bw * bh];
                    let bc_len = (bw / 2) * (bh / 2);
                    let bu_plane = &data[bw * bh..bw * bh + bc_len];
                    let bv_plane = &data[bw * bh + bc_len..bw * bh + 2 * bc_len];
                    let y_len = w * h;
                    let c_len = (w / 2) * (h / 2);
                    for row in 0..h {
                        let sr = row * bh / h;
                        for col in 0..w {
                            let sc = col * bw / w;
                            let idx = row * w + col;
                            frame.data[idx] =
                                blend_byte(frame.data[idx], by_plane[sr * bw + sc], y_mask[idx]);
                        }
                    }
                    let (cw, ch) = (w / 2, h / 2);
                    let (bcw, bch) = (bw / 2, bh / 2);
                    let (u_dst, v_dst) = frame.data[y_len..y_len + 2 * c_len].split_at_mut(c_len);
                    for row in 0..ch {
                        let sr = row * bch / ch;
                        for col in 0..cw {
                            let sc = col * bcw / cw;
                            let idx = row * cw + col;
                            let m = uv_mask[idx];
                            u_dst[idx] = blend_byte(u_dst[idx], bu_plane[sr * bcw + sc], m);
                            v_dst[idx] = blend_byte(v_dst[idx], bv_plane[sr * bcw + sc], m);
                        }
                    }
                }
            }
        }

        let elapsed = started.elapsed();
        self.record_timing(elapsed);
    }

    fn record_timing(&mut self, elapsed: Duration) {
        let us = u64::try_from(elapsed.as_micros()).unwrap_or(u64::MAX);
        self.stats.frames_processed += 1;
        self.stats.last_frame_us = us;
        self.stats.max_frame_us = self.stats.max_frame_us.max(us);
        if self.stats.frames_processed == 1 {
            self.stats.avg_frame_us = us;
        } else {
            // Exponential moving average (alpha = 1/4) for responsive budget tracking.
            self.stats.avg_frame_us = (self.stats.avg_frame_us * 3 + us) / 4;
        }
        if elapsed > self.max_frame_budget {
            self.consecutive_over_budget += 1;
            if self.consecutive_over_budget >= 5 {
                self.stats.auto_disabled_for_budget = true;
            }
        } else {
            self.consecutive_over_budget = 0;
        }
    }
}

#[inline]
fn blend_byte(fg: u8, bg: u8, mask: u8) -> u8 {
    let m = u16::from(mask);
    ((u16::from(fg) * m + u16::from(bg) * (255 - m) + 127) / 255) as u8
}

fn blend_plane(dst: &mut [u8], bg: &[u8], mask: &[u8]) {
    for ((d, &b), &m) in dst.iter_mut().zip(bg.iter()).zip(mask.iter()) {
        *d = blend_byte(*d, b, m);
    }
}

fn blend_chroma(frame: &mut I420Frame, u_bg: &[u8], v_bg: &[u8], mask: &[u8]) {
    let y_len = (frame.width * frame.height) as usize;
    let c_len = y_len / 4;
    let (u_dst, v_dst) = frame.data[y_len..y_len + 2 * c_len].split_at_mut(c_len);
    blend_plane(u_dst, u_bg, mask);
    blend_plane(v_dst, v_bg, mask);
}

/// Builds a soft feathered portrait foreground mask (center head/shoulders = 255, outer background = 0).
fn build_portrait_mask(w: usize, h: usize) -> Vec<u8> {
    let mut mask = vec![0u8; w * h];
    let cx = w as f32 * 0.5;
    let cy = h as f32 * 0.56;
    let rx = (w as f32 * 0.30).max(1.0);
    let ry = (h as f32 * 0.42).max(1.0);
    for row in 0..h {
        let dy = (row as f32 - cy) / ry;
        let dy2 = dy * dy;
        for col in 0..w {
            let dx = (col as f32 - cx) / rx;
            let dist = (dx * dx + dy2).sqrt();
            let alpha = if dist <= 0.78 {
                255
            } else if dist >= 1.05 {
                0
            } else {
                let t = (1.05 - dist) / (1.05 - 0.78);
                (t.clamp(0.0, 1.0) * 255.0).round() as u8
            };
            mask[row * w + col] = alpha;
        }
    }
    mask
}

/// Fast O(W*H) separable box blur using sliding window sums.
fn box_blur_plane(src: &[u8], w: usize, h: usize, radius: usize) -> Vec<u8> {
    let r = radius.min(w.saturating_sub(1)).min(h.saturating_sub(1));
    if r == 0 {
        return src.to_vec();
    }
    let mut tmp = vec![0u8; w * h];
    let mut out = vec![0u8; w * h];
    let win = (2 * r + 1) as u32;

    // Horizontal pass
    for row in 0..h {
        let line = &src[row * w..(row + 1) * w];
        let dst = &mut tmp[row * w..(row + 1) * w];
        let mut sum: u32 = u32::from(line[0]) * (r as u32 + 1);
        for x in 1..=r {
            sum += u32::from(line[x.min(w - 1)]);
        }
        for (x, slot) in dst.iter_mut().enumerate().take(w) {
            *slot = ((sum + win / 2) / win) as u8;
            let add_idx = (x + r + 1).min(w - 1);
            let sub_idx = x.saturating_sub(r);
            sum = sum + u32::from(line[add_idx]) - u32::from(line[sub_idx]);
        }
    }

    // Vertical pass
    for col in 0..w {
        let mut sum: u32 = u32::from(tmp[col]) * (r as u32 + 1);
        for y in 1..=r {
            sum += u32::from(tmp[y.min(h - 1) * w + col]);
        }
        for y in 0..h {
            out[y * w + col] = ((sum + win / 2) / win) as u8;
            let add_row = (y + r + 1).min(h - 1);
            let sub_row = y.saturating_sub(r);
            sum = sum + u32::from(tmp[add_row * w + col]) - u32::from(tmp[sub_row * w + col]);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn checkerboard_frame(w: u32, h: u32) -> I420Frame {
        let mut frame = I420Frame::blank(w, h);
        for row in 0..h as usize {
            for col in 0..w as usize {
                frame.y_mut()[row * w as usize + col] = if (row + col) % 2 == 0 { 235 } else { 16 };
            }
        }
        frame
    }

    #[test]
    fn off_mode_leaves_frame_untouched_with_zero_work() {
        let mut proc = BackgroundProcessor::default();
        let mut frame = checkerboard_frame(64, 48);
        let before = frame.data.clone();
        proc.process(&mut frame);
        assert_eq!(frame.data, before);
        assert_eq!(proc.stats().frames_processed, 0);
    }

    #[test]
    fn blur_smooths_outer_background_while_preserving_center_foreground() {
        let mut proc = BackgroundProcessor::new(
            BackgroundEffect::Blur { radius: 6 },
            Duration::from_millis(50),
        );
        let mut frame = checkerboard_frame(64, 48);
        let center_idx = 26 * 64 + 32;
        let center_before = frame.y()[center_idx];
        proc.process(&mut frame);

        // Center pixel stays sharp (foreground)
        assert_eq!(frame.y()[center_idx], center_before);
        // Interior background pixel (6, 6) is smoothed toward checkerboard mean (~125)
        let bg_px = frame.y()[6 * 64 + 6];
        assert!(
            (110..=145).contains(&bg_px),
            "expected blurred background near 125, got {bg_px}"
        );
        assert_eq!(proc.stats().frames_processed, 1);
        assert!(!proc.stats().auto_disabled_for_budget);
    }

    #[test]
    fn virtual_color_and_virtual_image_replace_only_background() {
        let mut proc = BackgroundProcessor::new(
            BackgroundEffect::VirtualColor {
                y: 40,
                u: 200,
                v: 90,
            },
            Duration::from_millis(50),
        );
        let mut frame = checkerboard_frame(64, 48);
        let center_idx = 26 * 64 + 32;
        let center_before = frame.y()[center_idx];
        proc.process(&mut frame);
        assert_eq!(frame.y()[0], 40);
        assert_eq!(frame.y()[center_idx], center_before);

        // Virtual image background
        let mut bg = I420Frame::blank(32, 24);
        bg.y_mut().fill(180);
        proc.set_effect(BackgroundEffect::VirtualImage {
            width: 32,
            height: 24,
            data: bg.data,
        });
        let mut frame2 = checkerboard_frame(64, 48);
        proc.process(&mut frame2);
        assert_eq!(frame2.y()[0], 180);
        assert_eq!(frame2.y()[center_idx], center_before);
    }

    #[test]
    fn budget_guard_auto_disables_when_frame_budget_is_exceeded() {
        let mut proc =
            BackgroundProcessor::new(BackgroundEffect::Blur { radius: 8 }, Duration::ZERO);
        let mut frame = checkerboard_frame(64, 48);
        for _ in 0..5 {
            proc.process(&mut frame);
        }
        assert!(proc.stats().auto_disabled_for_budget);
        let count_at_disable = proc.stats().frames_processed;
        proc.process(&mut frame);
        assert_eq!(proc.stats().frames_processed, count_at_disable);
    }
}
