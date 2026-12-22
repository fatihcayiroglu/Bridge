//! Synthetic, verifiable video: a moving gradient with a machine-readable marker (frame index and
//! its complement as 32 large black/white blocks along the top edge). Large blocks survive lossy
//! VP8 at modest bitrates, so a receiver can prove that the pictures it decoded are the sender's,
//! in order. This is a VIRTUAL source: evidence that uses it says so.

use std::time::{Duration, Instant};

use super::{VideoSource, frame::I420Frame};

const BITS: u32 = 32;

pub struct PatternSource {
    width: u32,
    height: u32,
    fps: u32,
    index: u32,
    next: Option<Instant>,
}

impl PatternSource {
    pub fn new(width: u32, height: u32, fps: u32) -> Self {
        assert!(
            width >= 256 && height >= 64,
            "pattern needs at least 256x64"
        );
        Self {
            width,
            height,
            fps: fps.max(1),
            index: 0,
            next: None,
        }
    }

    /// The picture for frame `index` (no pacing).
    pub fn render(&self, index: u32) -> I420Frame {
        let (w, h) = (self.width as usize, self.height as usize);
        let mut f = I420Frame::blank(self.width, self.height);
        {
            let y = f.y_mut();
            // Moving diagonal gradient: real motion for the encoder.
            for row in 0..h {
                for col in 0..w {
                    y[row * w + col] = (40 + ((row + col + index as usize * 4) % 160)) as u8;
                }
            }
            let block = w / BITS as usize;
            let word = (index & 0xffff) | ((!index & 0xffff) << 16);
            for bit in 0..BITS as usize {
                let v = if word >> bit & 1 == 1 { 235 } else { 16 };
                for row in 0..block {
                    y[row * w + bit * block..row * w + (bit + 1) * block].fill(v);
                }
            }
        }
        f
    }
}

/// Read the frame index stamped by [`PatternSource`], if the marker and its check are intact.
pub fn read_marker(f: &I420Frame) -> Option<u32> {
    let w = f.width as usize;
    let block = w / BITS as usize;
    if block < 4 || (f.height as usize) < block {
        return None;
    }
    let y = f.y();
    let mut word = 0u32;
    for bit in 0..BITS as usize {
        // Mean of the block's centre (edges ring after compression).
        let (mut sum, mut n) = (0u32, 0u32);
        for row in block / 4..block * 3 / 4 {
            for col in bit * block + block / 4..bit * block + block * 3 / 4 {
                sum += y[row * w + col] as u32;
                n += 1;
            }
        }
        if sum / n > 125 {
            word |= 1 << bit;
        }
    }
    let (index, check) = (word & 0xffff, word >> 16);
    (check == (!index & 0xffff)).then_some(index)
}

impl VideoSource for PatternSource {
    fn next_frame(&mut self) -> Option<I420Frame> {
        let period = Duration::from_secs_f64(1.0 / self.fps as f64);
        let now = Instant::now();
        let due = *self.next.get_or_insert(now);
        if let Some(wait) = due.checked_duration_since(now) {
            std::thread::sleep(wait);
        }
        self.next = Some(due + period);
        let mut f = self.render(self.index);
        f.captured = Instant::now();
        self.index = self.index.wrapping_add(1);
        Some(f)
    }

    fn fps(&self) -> u32 {
        self.fps
    }

    fn size(&self) -> (u32, u32) {
        (self.width, self.height)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_reads_back_from_the_raw_picture() {
        let p = PatternSource::new(640, 360, 30);
        for i in [0, 1, 2, 77, 65535] {
            assert_eq!(read_marker(&p.render(i)), Some(i));
        }
        assert_eq!(
            read_marker(&I420Frame::blank(640, 360)),
            None,
            "black has a failing check"
        );
    }
}
