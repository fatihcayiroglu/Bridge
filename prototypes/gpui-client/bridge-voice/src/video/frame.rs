//! Raw video frames: tightly packed I420 (BT.601 limited range), the format libvpx encodes from and
//! decodes to, plus one conversion to BGRA for display (GPUI uploads BGRA textures).

use std::time::Instant;

/// No picture is larger, wherever it comes from: 8K, also a wide one, and nothing that would only
/// fill the memory. Somebody else says how large what they send is.
pub const MOST_SIDE: u32 = 8192;
pub const MOST_AREA: u32 = 8192 * 4320;

/// Whether a picture of this size is accepted.
pub const fn fits(width: u32, height: u32) -> bool {
    width <= MOST_SIDE && height <= MOST_SIDE && width as u64 * height as u64 <= MOST_AREA as u64
}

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

/// One plane made smaller into `out`.
fn shrink(plane: &[u8], from: (usize, usize), to: (usize, usize), out: &mut Vec<u8>) {
    let edges: Vec<usize> = (0..=to.0).map(|n| n * from.0 / to.0).collect();
    let mut sums = vec![0u32; to.0];
    for row in 0..to.1 {
        let rows = row * from.1 / to.1..(row + 1) * from.1 / to.1;
        sums.fill(0);
        for line in rows
            .clone()
            .map(|at| &plane[at * from.0..(at + 1) * from.0])
        {
            for (sum, edge) in sums.iter_mut().zip(edges.windows(2)) {
                *sum += line[edge[0]..edge[1]]
                    .iter()
                    .map(|n| u32::from(*n))
                    .sum::<u32>();
            }
        }
        let high = rows.len() as u32;
        out.extend(sums.iter().zip(edges.windows(2)).map(|(sum, edge)| {
            let count = high * (edge[1] - edge[0]) as u32;
            ((sum + count / 2) / count) as u8
        }));
    }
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

    /// As in a mirror.
    pub fn mirrored(mut self) -> Self {
        let (w, size) = (self.width as usize, (self.width * self.height) as usize);
        let (luma, chroma) = self.data.split_at_mut(size);
        luma.chunks_exact_mut(w).for_each(<[u8]>::reverse);
        chroma.chunks_exact_mut(w / 2).for_each(<[u8]>::reverse);
        self
    }

    /// Only this part of it: from the left, from the top, how wide, how high. What is outside is not
    /// in the new picture at all.
    pub fn cut(&self, [x, y, wide, high]: [u32; 4]) -> Self {
        let (x, y) = (x.min(self.width - 2) & !1, y.min(self.height - 2) & !1);
        let wide = wide.clamp(2, self.width - x) & !1;
        let high = high.clamp(2, self.height - y) & !1;
        let (full, at) = (self.width as usize, |x: u32, y: u32| {
            (x as usize, y as usize)
        });
        let (from, half) = (at(x, y), at(x / 2, y / 2));
        Self::from_planes(
            wide,
            high,
            [
                (&self.y()[from.1 * full + from.0..], full),
                (&self.u()[half.1 * (full / 2) + half.0..], full / 2),
                (&self.v()[half.1 * (full / 2) + half.0..], full / 2),
            ],
            self.captured,
        )
    }

    /// Not larger than this, each point the mean of those it stands for.
    pub fn smaller(self, wide: u32, high: u32) -> Self {
        self.reduced(wide, high).unwrap_or(self)
    }

    /// The same of a picture that is needed as it is as well; none if it is not larger than this.
    pub fn reduced(&self, wide: u32, high: u32) -> Option<Self> {
        let (wide, high) = (wide.max(2) & !1, high.max(2) & !1);
        if (wide >= self.width && high >= self.height) || wide > self.width || high > self.height {
            return None;
        }
        let mut data = Vec::with_capacity(Self::byte_len(wide, high));
        for (plane, half) in [(self.y(), 1), (self.u(), 2), (self.v(), 2)] {
            let from = ((self.width / half) as usize, (self.height / half) as usize);
            shrink(
                plane,
                from,
                ((wide / half) as usize, (high / half) as usize),
                &mut data,
            );
        }
        Some(Self {
            width: wide,
            height: high,
            data,
            captured: self.captured,
        })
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

    /// YUY2 (what most cameras give without compression) → I420: the colour of two rows is averaged.
    /// `src` holds `height` rows of `stride` bytes; the last one may end after its pixels.
    pub fn from_yuy2(
        width: u32,
        height: u32,
        src: &[u8],
        stride: usize,
        captured: Instant,
    ) -> Self {
        let mut frame = Self::blank(width & !1, height & !1);
        frame.captured = captured;
        let (w, h) = (frame.width as usize, frame.height as usize);
        let (luma, chroma) = frame.data.split_at_mut(w * h);
        let (u, v) = chroma.split_at_mut(w / 2 * (h / 2));
        for (row, out) in luma.chunks_exact_mut(w).enumerate() {
            let line = &src[row * stride..row * stride + w * 2];
            for (y, pair) in out.iter_mut().zip(line.as_chunks::<2>().0) {
                *y = pair[0];
            }
        }
        let mean = |a: u8, b: u8| (u16::from(a) + u16::from(b)).div_ceil(2) as u8;
        for row in 0..h / 2 {
            let upper = &src[row * 2 * stride..row * 2 * stride + w * 2];
            let lower = &src[(row * 2 + 1) * stride..(row * 2 + 1) * stride + w * 2];
            let pairs = upper
                .as_chunks::<4>()
                .0
                .iter()
                .zip(lower.as_chunks::<4>().0);
            for (col, (a, b)) in pairs.enumerate() {
                u[row * (w / 2) + col] = mean(a[1], b[1]);
                v[row * (w / 2) + col] = mean(a[3], b[3]);
            }
        }
        frame
    }

    /// NV12 (Y, then U and V taking turns, both with rows of `pitch` bytes) → I420.
    pub fn from_nv12(width: u32, height: u32, src: &[u8], pitch: usize, captured: Instant) -> Self {
        let uv = &src[pitch * height as usize..];
        Self::from_nv12_planes(width, height, src, pitch, uv, pitch, captured)
    }

    /// The same with its two planes in places of their own.
    pub fn from_nv12_planes(
        width: u32,
        height: u32,
        y: &[u8],
        y_pitch: usize,
        uv: &[u8],
        uv_pitch: usize,
        captured: Instant,
    ) -> Self {
        let (w, h) = ((width & !1) as usize, (height & !1) as usize);
        let mut data = Vec::with_capacity(Self::byte_len(w as u32, h as u32));
        for row in 0..h {
            data.extend_from_slice(&y[row * y_pitch..row * y_pitch + w]);
        }
        for of_two in 0..2 {
            for row in 0..h / 2 {
                let line = &uv[row * uv_pitch..row * uv_pitch + w];
                data.extend(line.as_chunks::<2>().0.iter().map(|pair| pair[of_two]));
            }
        }
        Self {
            width: w as u32,
            height: h as u32,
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
    fn a_part_has_nothing_of_the_rest_and_a_smaller_one_is_the_mean() {
        let mut f = I420Frame::blank(16, 8);
        f.y_mut().fill(200);
        for row in 2..6 {
            f.y_mut()[row * 16 + 4..row * 16 + 12].fill(50);
        }
        let part = f.cut([4, 2, 8, 4]);
        assert_eq!((part.width, part.height), (8, 4));
        assert!(part.y().iter().all(|y| *y == 50));
        assert_eq!(part.data.len(), I420Frame::byte_len(8, 4));
        // Past the edge there is nothing to give.
        assert_eq!(f.cut([15, 7, 900, 900]).width, 2);

        let small = f.clone().smaller(8, 4);
        assert_eq!(small.y()[..8], [200; 8]);
        assert_eq!(small.y()[8..16], [200, 200, 50, 50, 50, 50, 200, 200]);
        assert_eq!(small.data.len(), I420Frame::byte_len(8, 4));
        assert_eq!(
            f.clone().smaller(6, 2).data.len(),
            I420Frame::byte_len(6, 2)
        );
        assert_eq!(f.clone().smaller(32, 16).width, 16, "never larger");
        f.data.fill(255);
        assert!(f.smaller(4, 4).data.iter().all(|n| *n == 255));
    }

    #[test]
    fn nv12_planes_with_padding_and_an_odd_edge_become_i420() {
        // 5×3 with rows of 8 bytes: the last column and row have no colour of their own.
        let y: Vec<u8> = (0..24).collect();
        let uv = [10, 20, 11, 21, 0, 0, 0, 0];
        let f = I420Frame::from_nv12_planes(5, 3, &y, 8, &uv, 8, Instant::now());
        assert_eq!((f.width, f.height), (4, 2));
        assert_eq!(f.y(), [0, 1, 2, 3, 8, 9, 10, 11]);
        assert_eq!((f.u(), f.v()), (&[10, 11][..], &[20, 21][..]));
        // In one piece it is the same.
        let one = [&y[..16], &uv[..]].concat();
        let g = I420Frame::from_nv12(4, 2, &one, 8, Instant::now());
        assert_eq!(g.data, f.data);
        let m = g.mirrored();
        assert_eq!(m.y(), [3, 2, 1, 0, 11, 10, 9, 8]);
        assert_eq!((m.u(), m.v()), (&[11, 10][..], &[21, 20][..]));
    }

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

    #[test]
    fn a_camera_picture_keeps_brightness_and_colour() {
        // Two pixels a group: Y U Y V. Four rows of two groups, each row with two bytes to skip.
        let row = |y: u8, u, v| [y, u, y + 1, v, y + 2, u, y + 3, v, 9, 9];
        let rows = [
            row(20, 100, 200),
            row(40, 110, 210),
            row(60, 50, 60),
            row(80, 50, 60),
        ];
        let mut src = rows.concat();
        src.truncate(src.len() - 2);
        let f = I420Frame::from_yuy2(4, 4, &src, 10, Instant::now());
        assert_eq!(f.y()[..8], [20, 21, 22, 23, 40, 41, 42, 43]);
        assert_eq!(
            (f.u(), f.v()),
            (&[105, 105, 50, 50][..], &[205, 205, 60, 60][..])
        );
        let odd = I420Frame::from_yuy2(5, 3, &[16; 40], 12, Instant::now());
        assert_eq!((odd.width, odd.height), (4, 2));
    }
}
