//! Puts the packets of pictures together again. A picture is given as soon as its last packet is
//! there; the one of the library waits for the next picture to know how long this one lasts, and that
//! is one picture later than need be.

use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

use webrtc::rtp::{packet::Packet, packetizer::Depacketizer};

use super::{
    Codec,
    packets::{Unpack, is_key},
};

/// A picture of 8K that stands for itself takes thousands of packets.
const MOST_PACKETS: usize = 8192;
/// So long there is waited for a packet that is sent once more.
const LATE: Duration = Duration::from_millis(600);
/// After this a picture that stands for itself is asked for, which may be there sooner.
const ASK: Duration = Duration::from_millis(120);

pub struct Frames {
    codec: Codec,
    unpack: Unpack,
    /// By their number, counted on over the end of its sixteen bits.
    packets: BTreeMap<u64, Packet>,
    newest: Option<u64>,
    /// Where the next picture begins.
    next: Option<u64>,
    /// Since when something is missing.
    missing: Option<Instant>,
    /// Something was left out since the last picture that was given.
    lost: bool,
}

impl Frames {
    pub fn new(codec: Codec) -> Self {
        Self {
            codec,
            unpack: Unpack::new(codec),
            packets: BTreeMap::new(),
            newest: None,
            next: None,
            missing: None,
            lost: false,
        }
    }

    pub fn push(&mut self, packet: Packet) {
        let number = packet.header.sequence_number;
        let at = match self.newest {
            // The first one is somewhere in the middle, so that some before it can be told.
            None => (1 << 32) + u64::from(number),
            Some(newest) => {
                let ahead = number.wrapping_sub(newest as u16) as i16;
                newest.wrapping_add_signed(ahead.into())
            }
        };
        self.newest = self.newest.max(Some(at));
        match self.next {
            Some(next) if at < next => return,
            None if !self.begins(&packet) => return,
            None => self.next = Some(at),
            _ => {}
        }
        self.packets.insert(at, packet);
        while self.packets.len() > MOST_PACKETS {
            self.packets.pop_first();
        }
    }

    fn begins(&self, packet: &Packet) -> bool {
        !packet.payload.is_empty() && self.unpack.is_partition_head(&packet.payload)
    }

    /// The last packet of the picture that begins here, when all of it is there.
    fn end(&self, from: u64) -> Option<u64> {
        let time = self.packets.get(&from)?.header.timestamp;
        for (at, (number, packet)) in (from..).zip(self.packets.range(from..)) {
            if *number != at {
                return None;
            }
            // Another picture begins without the sign that this one was over.
            if packet.header.timestamp != time {
                return Some(at - 1);
            }
            if packet.header.marker {
                return Some(at);
            }
        }
        None
    }

    fn join(&mut self, from: u64, to: u64) -> Vec<u8> {
        let mut out = vec![];
        for (_, packet) in self.packets.range(from..=to) {
            // What only fills up the line says nothing.
            if packet.payload.is_empty() {
                continue;
            }
            if let Ok(part) = self.unpack.depacketize(&packet.payload) {
                out.extend_from_slice(&part);
            }
        }
        out
    }

    fn done(&mut self, to: u64) {
        self.packets = self.packets.split_off(&(to + 1));
        (self.next, self.missing) = (Some(to + 1), None);
    }

    /// The next picture that is whole, and whether some before it were lost.
    pub fn pop(&mut self, now: Instant) -> Option<(Vec<u8>, bool)> {
        loop {
            let next = self.next?;
            if let Some(end) = self.end(next) {
                let data = self.join(next, end);
                self.done(end);
                if data.is_empty() {
                    continue;
                }
                return Some((data, std::mem::take(&mut self.lost)));
            }
            let (&newest, _) = self.packets.last_key_value()?;
            // Only the end of the picture is not there yet: nothing is missing.
            if self.packets.contains_key(&next) && newest - next + 1 == self.packets.len() as u64 {
                self.missing = None;
                return None;
            }
            let since = *self.missing.get_or_insert(now);
            let late = now.saturating_duration_since(since) >= LATE;
            return self.skip(next, late);
        }
    }

    /// Goes on behind a gap: at a picture that stands for itself at once, at any other only when it
    /// was waited for long enough.
    fn skip(&mut self, next: u64, late: bool) -> Option<(Vec<u8>, bool)> {
        let lost = self.packets.get(&next).map(|p| p.header.timestamp);
        let mut time = lost;
        let mut starts = vec![];
        for (number, packet) in self.packets.range(next + 1..) {
            if Some(packet.header.timestamp) != time {
                time = Some(packet.header.timestamp);
                if self.begins(packet) {
                    starts.push(*number);
                }
            }
        }
        for from in &starts {
            let Some(end) = self.end(*from) else {
                continue;
            };
            let data = self.join(*from, end);
            if late || is_key(self.codec, &data) {
                self.done(end);
                self.lost = false;
                return Some((data, true));
            }
        }
        if late {
            // Nothing whole is there: go on with what is just coming.
            self.lost = true;
            self.missing = None;
            self.next = starts.first().copied();
            let from = self.next.unwrap_or(u64::MAX);
            self.packets = self.packets.split_off(&from);
        }
        None
    }

    /// Whether something is missing for so long that another picture should be asked for.
    pub fn ask(&self, now: Instant) -> bool {
        let long = |since| now.saturating_duration_since(since) >= ASK;
        self.missing.is_some_and(long)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use webrtc::rtp::header::Header;

    /// Three packets of a VP8 picture; the first byte of what is in it says whether it is a key.
    fn picture(first: u16, time: u32, key: bool) -> Vec<Packet> {
        let packet = |n: u16| {
            let begins = if n == 0 { 0x10 } else { 0 };
            let word = if key { 0 } else { 1 };
            Packet {
                header: Header {
                    sequence_number: first.wrapping_add(n),
                    timestamp: time,
                    marker: n == 2,
                    ..Default::default()
                },
                payload: Bytes::from(vec![begins, word, n as u8, time as u8]),
            }
        };
        (0..3).map(packet).collect()
    }

    fn give(
        frames: &mut Frames,
        packets: impl IntoIterator<Item = Packet>,
        now: Instant,
    ) -> Vec<(u8, bool)> {
        let mut out = vec![];
        for packet in packets {
            frames.push(packet);
            while let Some((data, lost)) = frames.pop(now) {
                assert_eq!(data.len(), 9, "whole");
                out.push((data[2], lost));
            }
        }
        out
    }

    #[test]
    fn a_picture_is_there_with_its_last_packet_also_over_the_end_of_the_numbers() {
        let (mut frames, now) = (Frames::new(Codec::Vp8), Instant::now());
        assert_eq!(
            give(&mut frames, picture(65534, 1, true), now),
            [(1, false)]
        );
        assert_eq!(give(&mut frames, picture(1, 2, false), now), [(2, false)]);
        // The order does not matter, and what comes twice comes once.
        let mut mixed = picture(4, 3, false);
        mixed.extend(picture(4, 3, false));
        mixed.swap(0, 2);
        assert_eq!(give(&mut frames, mixed, now), [(3, false)]);
        assert!(frames.packets.is_empty());
    }

    #[test]
    fn what_is_missing_is_waited_for_and_then_left_out() {
        let (mut frames, now) = (Frames::new(Codec::Vp8), Instant::now());
        give(&mut frames, picture(10, 1, true), now);
        let mut hole = picture(13, 2, false);
        let late = hole.remove(1);
        assert_eq!(give(&mut frames, hole.clone(), now), []);
        assert_eq!(give(&mut frames, picture(16, 3, false), now), []);
        assert!(!frames.ask(now) && frames.ask(now + ASK));
        // It is sent once more in time.
        assert_eq!(
            give(&mut frames, [late], now + ASK),
            [(2, false), (3, false)]
        );
        assert!(!frames.ask(now + LATE));

        // And this one never.
        let mut hole = picture(19, 4, false);
        hole.remove(0);
        assert_eq!(give(&mut frames, hole, now), []);
        let after = give(&mut frames, picture(22, 5, false), now + LATE);
        assert_eq!(after, [(5, true)]);
        assert_eq!(
            give(&mut frames, picture(25, 6, false), now + LATE),
            [(6, false)]
        );
    }

    #[test]
    fn one_that_stands_for_itself_ends_the_waiting() {
        let (mut frames, now) = (Frames::new(Codec::Vp8), Instant::now());
        give(&mut frames, picture(10, 1, true), now);
        let mut hole = picture(13, 2, false);
        hole.pop();
        assert_eq!(give(&mut frames, hole, now), []);
        assert_eq!(give(&mut frames, picture(16, 3, false), now), []);
        assert_eq!(give(&mut frames, picture(19, 4, true), now), [(4, true)]);
        assert_eq!(give(&mut frames, picture(22, 5, false), now), [(5, false)]);
    }

    #[test]
    fn it_begins_with_the_beginning_of_a_picture_and_never_grows() {
        let (mut frames, now) = (Frames::new(Codec::Vp8), Instant::now());
        let middle = picture(10, 1, false).split_off(1);
        assert_eq!(give(&mut frames, middle, now), []);
        assert_eq!(give(&mut frames, picture(13, 2, true), now), [(2, false)]);
        let endless = (0..9000u16).map(|n| {
            let mut packet = picture(17 + n, 3, false).remove(1);
            packet.header.sequence_number = 17 + n;
            packet
        });
        assert_eq!(give(&mut frames, endless, now), []);
        assert!(frames.packets.len() <= MOST_PACKETS);
    }
}
