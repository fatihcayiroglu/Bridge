//! Raw video frames: tightly packed I420 (BT.601 limited range), the format libvpx encodes from and
//! decodes to, plus one conversion to BGRA for display (GPUI uploads BGRA textures).

use std::time::Instant;

/// One I420 picture. `data` holds Y (w×h), then U and V ((w/2)×(h/2) each), with no padding.
/// Width and height are even: chroma is subsampled 2×2 and libvpx's `vpx_img_wrap` with
/// `stride_align = 1` assumes exactly this layout.
#[derive(Clone, Debug)]
pub struct I420Frame {
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
    /// When the picture was captured (or produced by a synthetic source).
    pub captured: Instant,
}

impl I420Frame {
    pub fn byte_len(width: u32, height: u32) -> usize {
        let (w, h) = (width as usize, height as usize);
        w * h + 2 * (w / 2) * (h / 2)
    }

    /// A black picture of the given (even) size.
    pub fn blank(width: u32, height: u32) -> Self {
        assert!(
            width >= 2 && height >= 2 && width.is_multiple_of(2) && height.is_multiple_of(2),
            "I420 frames need even dimensions, got {width}x{height}"
        );
        let mut data = vec![128u8; Self::byte_len(width, height)];
        data[..(width * height) as usize].fill(16);
        Self {
            width,
            height,
            data,
            captured: Instant::now(),
        }
    }

    pub fn y(&self) -> &[u8] {
        &self.data[..(self.width * self.height) as usize]
    }
    pub fn y_mut(&mut self) -> &mut [u8] {
        let n = (self.width * self.height) as usize;
        &mut self.data[..n]
    }
    pub fn u(&self) -> &[u8] {
        let n = (self.width * self.height) as usize;
        let c = n / 4;
        &self.data[n..n + c]
    }
    pub fn v(&self) -> &[u8] {
        let n = (self.width * self.height) as usize;
        let c = n / 4;
        &self.data[n + c..n + 2 * c]
    }

    /// Copy planes with arbitrary strides (a decoder's or a capture buffer's) into a packed frame.
    pub fn from_planes(
        width: u32,
        height: u32,
        planes: [(&[u8], usize); 3],
        captured: Instant,
    ) -> Self {
        let (w, h) = (width as usize, height as usize);
        let mut data = Vec::with_capacity(Self::byte_len(width, height));
        for (i, (plane, stride)) in planes.into_iter().enumerate() {
            let (pw, ph) = if i == 0 { (w, h) } else { (w / 2, h / 2) };
            for row in 0..ph {
                data.extend_from_slice(&plane[row * stride..row * stride + pw]);
            }
        }
        Self {
            width,
            height,
            data,
            captured,
        }
    }

    /// BT.601 limited-range YUV → BGRA (alpha 255), into `out` (resized to w×h×4).
    pub fn to_bgra(&self, out: &mut Vec<u8>) {
        let (w, h) = (self.width as usize, self.height as usize);
        out.resize(w * h * 4, 0);
        let (yp, up, vp) = (self.y(), self.u(), self.v());
        let cw = w / 2;
        for row in 0..h {
            let yrow = &yp[row * w..row * w + w];
            let crow = (row / 2) * cw;
            let orow = &mut out[row * w * 4..(row + 1) * w * 4];
            for col in 0..w {
                let c = 298 * (yrow[col] as i32 - 16);
                let d = up[crow + col / 2] as i32 - 128;
                let e = vp[crow + col / 2] as i32 - 128;
                let r = (c + 409 * e + 128) >> 8;
                let g = (c - 100 * d - 208 * e + 128) >> 8;
                let b = (c + 516 * d + 128) >> 8;
                let px = &mut orow[col * 4..col * 4 + 4];
                px[0] = b.clamp(0, 255) as u8;
                px[1] = g.clamp(0, 255) as u8;
                px[2] = r.clamp(0, 255) as u8;
                px[3] = 255;
            }
        }
    }

    /// Packed BGRA/BGRx (a PipeWire screencast buffer) → I420, cropping to even dimensions.
    pub fn from_bgrx(
        width: u32,
        height: u32,
        src: &[u8],
        stride: usize,
        captured: Instant,
    ) -> Self {
        Self::from_packed(width, height, src, stride, captured, false)
    }

    /// Packed RGBA/RGBx → I420, cropping to even dimensions.
    pub fn from_rgbx(
        width: u32,
        height: u32,
        src: &[u8],
        stride: usize,
        captured: Instant,
    ) -> Self {
        Self::from_packed(width, height, src, stride, captured, true)
    }

    fn from_packed(
        width: u32,
        height: u32,
        src: &[u8],
        stride: usize,
        captured: Instant,
        rgb: bool,
    ) -> Self {
        let (bi, ri) = if rgb { (2, 0) } else { (0, 2) };
        let (w, h) = ((width & !1) as usize, (height & !1) as usize);
        let mut f = Self::blank(w as u32, h as u32);
        f.captured = captured;
        let n = w * h;
        let cw = w / 2;
        let (ydst, uv) = f.data.split_at_mut(n);
        let (udst, vdst) = uv.split_at_mut(n / 4);
        for row in 0..h {
            let s = &src[row * stride..row * stride + w * 4];
            for col in 0..w {
                let (b, g, r) = (
                    s[col * 4 + bi] as i32,
                    s[col * 4 + 1] as i32,
                    s[col * 4 + ri] as i32,
                );
                ydst[row * w + col] = (((66 * r + 129 * g + 25 * b + 128) >> 8) + 16) as u8;
            }
            if row % 2 == 0 {
                for cx in 0..cw {
                    // Average the 2×2 block for chroma.
                    let mut acc = [0i32; 3];
                    for (dy, dx) in [(0, 0), (0, 1), (1, 0), (1, 1)] {
                        let p = &src[(row + dy) * stride + (cx * 2 + dx) * 4..];
                        acc[0] += p[bi] as i32;
                        acc[1] += p[1] as i32;
                        acc[2] += p[ri] as i32;
                    }
                    let (b, g, r) = (acc[0] / 4, acc[1] / 4, acc[2] / 4);
                    udst[(row / 2) * cw + cx] =
                        (((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128) as u8;
                    vdst[(row / 2) * cw + cx] =
                        (((112 * r - 94 * g - 18 * b + 128) >> 8) + 128) as u8;
                }
            }
        }
        f
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bgrx_round_trip_preserves_colour_within_limited_range_error() {
        let (w, h) = (8u32, 4u32);
        let mut src = vec![0u8; (w * h * 4) as usize];
        for px in src.chunks_mut(4) {
            px.copy_from_slice(&[40, 120, 200, 0]); // B, G, R, x
        }
        let f = I420Frame::from_bgrx(w, h, &src, (w * 4) as usize, Instant::now());
        let mut out = vec![];
        f.to_bgra(&mut out);
        for px in out.chunks(4) {
            for (got, want) in px[..3].iter().zip([40u8, 120, 200]) {
                assert!((*got as i32 - want as i32).abs() <= 3, "{px:?}");
            }
            assert_eq!(px[3], 255);
        }
    }

    #[test]
    fn rgbx_and_bgrx_agree_on_the_same_colour() {
        let bgr = [10u8, 200, 90, 0].repeat(16);
        let rgb = [90u8, 200, 10, 0].repeat(16);
        let a = I420Frame::from_bgrx(4, 4, &bgr, 16, Instant::now());
        let b = I420Frame::from_rgbx(4, 4, &rgb, 16, Instant::now());
        assert_eq!(a.data, b.data);
    }

    #[test]
    fn odd_capture_sizes_are_cropped_to_even() {
        let src = vec![0u8; 5 * 3 * 4];
        let f = I420Frame::from_bgrx(5, 3, &src, 20, Instant::now());
        assert_eq!((f.width, f.height), (4, 2));
        assert_eq!(f.data.len(), I420Frame::byte_len(4, 2));
    }
}
