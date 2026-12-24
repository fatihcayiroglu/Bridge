//! Takes out of a picture what it says about the person who took it: place, device, time, words,
//! and the small copy from before it was cropped.
//!
//! The server does this to every other upload (`server/lib/imageMetadata.ts`), and cannot to a
//! sealed one. Both rewrite the container the same way and copy the picture itself byte for byte;
//! `tests/photos.json` holds them to it. A file that cannot be walked is refused.

use crate::{Error, Result};

const BROKEN: Error = Error::Refused("a picture that cannot be read through");

/// The same picture without it. Files of other kinds come back as they are.
pub fn strip(mime: &str, file: &[u8]) -> Result<Vec<u8>> {
    match mime {
        "image/jpeg" => jpeg(file),
        "image/png" => png(file),
        "image/webp" => webp(file),
        "image/gif" => gif(file),
        _ => Some(file.to_vec()),
    }
    .ok_or(BROKEN)
}

fn part(file: &[u8], at: usize, len: usize) -> Option<&[u8]> {
    file.get(at..at.checked_add(len)?)
}

fn be32(file: &[u8], at: usize) -> Option<usize> {
    let bytes = part(file, at, 4)?.try_into().ok()?;
    usize::try_from(u32::from_be_bytes(bytes)).ok()
}

fn le32(file: &[u8], at: usize) -> Option<usize> {
    let bytes = part(file, at, 4)?.try_into().ok()?;
    usize::try_from(u32::from_le_bytes(bytes)).ok()
}

// ── which way up, the one thing worth keeping ───────────────────────────────

/// `whole` for one that counts only if its list is there to the end.
fn orientation(tiff: &[u8], whole: bool) -> u16 {
    read_orientation(tiff, whole)
        .filter(|turned| (1..=8).contains(turned))
        .unwrap_or(1)
}

fn read_orientation(tiff: &[u8], whole: bool) -> Option<u16> {
    let little = match tiff.get(..2)? {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let u16 = |at: usize| {
        let bytes: [u8; 2] = part(tiff, at, 2)?.try_into().ok()?;
        Some(if little {
            u16::from_le_bytes(bytes)
        } else {
            u16::from_be_bytes(bytes)
        })
    };
    let u32 = |at| {
        if little {
            le32(tiff, at)
        } else {
            be32(tiff, at)
        }
    };
    if u16(2)? != 42 {
        return None;
    }
    let first = u32(4)?;
    let count = usize::from(u16(first)?);
    if whole {
        part(tiff, first + 2, count * 12)?;
    }
    (0..count).find_map(|i| {
        let at = first + 2 + i * 12;
        let found = u16(at)? == 0x0112 && u16(at + 2)? == 3 && u32(at + 4)? == 1;
        found.then(|| u16(at + 8)).flatten()
    })
}

/// A TIFF that says which way up it is and nothing else.
fn only(turned: u16) -> [u8; 26] {
    let mut tiff = *b"MM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\0\0\0\0\0\0\0";
    tiff[18..20].copy_from_slice(&turned.to_be_bytes());
    tiff
}

const EXIF: &[u8] = b"Exif\0\0";

// ── JPEG ────────────────────────────────────────────────────────────────────

fn jpeg(file: &[u8]) -> Option<Vec<u8>> {
    if !file.starts_with(&[0xff, 0xd8]) {
        return None;
    }
    let mut body = Vec::with_capacity(file.len());
    let mut turned = 1;
    let mut at = 2;
    loop {
        if *file.get(at)? != 0xff {
            return None;
        }
        while file.get(at + 1) == Some(&0xff) {
            at += 1;
        }
        let marker = *file.get(at + 1)?;
        match marker {
            0xd8 | 0xd9 => return None,
            0x01 | 0xd0..=0xd7 => {
                body.extend_from_slice(part(file, at, 2)?);
                at += 2;
                continue;
            }
            _ => {}
        }
        let len = usize::from(u16::from_be_bytes(part(file, at + 2, 2)?.try_into().ok()?));
        let segment = part(file, at, 2 + len).filter(|_| len >= 2)?;
        let said = &segment[4..];
        at += segment.len();
        match marker {
            0xda => {
                body.extend_from_slice(segment);
                let (end, more) = scan(file, at);
                body.extend_from_slice(&file[at..end]);
                if !more {
                    break;
                }
                at = end;
            }
            0xe0 if said.starts_with(b"JFIF\0") && len >= 16 => {
                // Its small copy of the picture goes.
                let mut jfif = segment[..18].to_vec();
                jfif[2..4].copy_from_slice(&16u16.to_be_bytes());
                if len > 16 {
                    jfif[16..].fill(0);
                }
                body.extend_from_slice(&jfif);
            }
            // Colours, not identity.
            0xe2 if said.starts_with(b"ICC_PROFILE\0") => body.extend_from_slice(segment),
            0xee if said.starts_with(b"Adobe") => body.extend_from_slice(segment),
            0xe1 if said.starts_with(b"Exif\0") && said.len() > EXIF.len() => {
                turned = orientation(&said[EXIF.len()..], false);
            }
            0xe0..=0xef | 0xfe => {}
            _ => body.extend_from_slice(segment),
        }
    }
    let mut out = vec![0xff, 0xd8];
    if turned != 1 {
        let tiff = only(turned);
        out.extend_from_slice(&[0xff, 0xe1, 0, 2 + (EXIF.len() + tiff.len()) as u8]);
        out.extend_from_slice(EXIF);
        out.extend_from_slice(&tiff);
    }
    out.append(&mut body);
    Some(out)
}

/// Where the compressed data that begins `at` ends, and whether another segment follows.
fn scan(file: &[u8], mut at: usize) -> (usize, bool) {
    loop {
        let rest = file.get(at..).unwrap_or(&[]);
        let Some(mark) = rest.iter().position(|b| *b == 0xff).map(|i| at + i) else {
            return (file.len(), false);
        };
        match file.get(mark + 1) {
            // Cut off: what there is of it is still shown.
            None => return (file.len(), false),
            Some(0x00 | 0xff | 0xd0..=0xd7) => at = mark + 1,
            Some(0xd9) => return (mark + 2, false),
            Some(_) => return (mark, true),
        }
    }
}

// ── PNG ─────────────────────────────────────────────────────────────────────

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
/// Those beside the picture that change how it looks. All others go.
const PNG_KEPT: [&[u8]; 15] = [
    b"tRNS", b"cHRM", b"gAMA", b"iCCP", b"sBIT", b"sRGB", b"cICP", b"mDCv", b"cLLi", b"bKGD",
    b"hIST", b"pHYs", b"acTL", b"fcTL", b"fdAT",
];

fn crc(bytes: &[u8]) -> u32 {
    !bytes.iter().fold(!0u32, |crc, byte| {
        (0..8).fold(crc ^ u32::from(*byte), |crc, _| {
            (crc >> 1) ^ (0xedb8_8320 & (crc & 1).wrapping_neg())
        })
    })
}

fn png(file: &[u8]) -> Option<Vec<u8>> {
    if !file.starts_with(PNG) {
        return None;
    }
    let mut out = PNG.to_vec();
    let mut turned = 1;
    let mut after_head = None;
    let mut at = PNG.len();
    loop {
        let len = be32(file, at).filter(|len| *len <= 0x7fff_ffff)?;
        let chunk = part(file, at, len.checked_add(12)?)?;
        let kind = &chunk[4..8];
        if !kind.iter().all(u8::is_ascii_alphabetic) {
            return None;
        }
        at += chunk.len();
        if kind[0].is_ascii_uppercase() || PNG_KEPT.contains(&kind) {
            out.extend_from_slice(chunk);
        } else if kind == b"eXIf" {
            turned = orientation(&chunk[8..8 + len], true);
        }
        match kind {
            b"IHDR" => after_head = Some(out.len()),
            b"IEND" => break,
            _ => {}
        }
    }
    let after_head = after_head?;
    if turned != 1 {
        let mut chunk = [&26u32.to_be_bytes()[..], b"eXIf", &only(turned)].concat();
        let sum = crc(&chunk[4..]);
        chunk.extend_from_slice(&sum.to_be_bytes());
        out.splice(after_head..after_head, chunk);
    }
    Some(out)
}

// ── WebP ────────────────────────────────────────────────────────────────────

const WEBP_KEPT: [&[u8]; 7] = [
    b"VP8 ", b"VP8L", b"VP8X", b"ALPH", b"ANIM", b"ANMF", b"ICCP",
];
const HAS_EXIF: u8 = 0x08;
const HAS_XMP: u8 = 0x04;

fn webp(file: &[u8]) -> Option<Vec<u8>> {
    if part(file, 0, 4)? != b"RIFF" || part(file, 8, 4)? != b"WEBP" {
        return None;
    }
    let end = le32(file, 4)?.checked_add(8)?;
    let riff = file.get(..end).filter(|riff| riff.len() >= 12)?;
    let mut body = vec![];
    let (mut turned, mut head, mut went) = (1, None, end < file.len());
    let mut at = 12;
    while at < end {
        let len = le32(riff, at + 4)?;
        let chunk = part(riff, at, len.checked_add(8 + (len & 1))?)?;
        let kind = &chunk[..4];
        at += chunk.len();
        if WEBP_KEPT.contains(&kind) {
            if kind == b"VP8X" {
                if len != 10 {
                    return None;
                }
                head = Some(body.len() + 8);
            }
            body.extend_from_slice(chunk);
            continue;
        }
        went = true;
        if kind == b"EXIF" {
            let tiff = &chunk[8..8 + len];
            turned = orientation(tiff.strip_prefix(EXIF).unwrap_or(tiff), true);
        }
    }
    if !went {
        return Some(file.to_vec());
    }
    // The simple form cannot say which way up it is.
    if let Some(flags) = head {
        body[flags] &= !(HAS_EXIF | HAS_XMP);
        if turned != 1 {
            body[flags] |= HAS_EXIF;
            let tiff = only(turned);
            body.extend_from_slice(b"EXIF");
            body.extend_from_slice(&(tiff.len() as u32).to_le_bytes());
            body.extend_from_slice(&tiff);
        }
    }
    let size = u32::try_from(4 + body.len()).ok()?.to_le_bytes();
    Some([b"RIFF", &size[..], b"WEBP", &body].concat())
}

// ── GIF ─────────────────────────────────────────────────────────────────────

/// How it moves and its colours.
const GIF_KEPT: [&[u8]; 3] = [b"NETSCAPE2.0", b"ANIMEXTS1.0", b"ICCRGBG1012"];

fn table(flags: u8) -> usize {
    if flags & 0x80 == 0 {
        return 0;
    }
    3 << ((flags & 7) + 1)
}

/// Behind the blocks that begin `at`.
fn behind(file: &[u8], mut at: usize) -> Option<usize> {
    loop {
        let len = usize::from(*file.get(at)?);
        at += 1 + len;
        if len == 0 {
            return Some(at);
        }
        if at > file.len() {
            return None;
        }
    }
}

fn gif(file: &[u8]) -> Option<Vec<u8>> {
    if !file.starts_with(b"GIF87a") && !file.starts_with(b"GIF89a") {
        return None;
    }
    part(file, 0, 13)?;
    let mut at = 13 + table(file[10]);
    let mut out = file.get(..at)?.to_vec();
    while let Some(kind) = file.get(at) {
        let (end, keep) = match kind {
            0x3b => {
                out.push(0x3b);
                break;
            }
            0x2c => {
                let data = at + 10 + table(*file.get(at + 9)?) + 1;
                (behind(file, data)?, true)
            }
            0x21 => {
                let label = *file.get(at + 1)?;
                let keep = match label {
                    0xf9 | 0x01 => true,
                    0xff if *file.get(at + 2)? >= 11 => {
                        part(file, at + 3, 11).is_some_and(|app| GIF_KEPT.contains(&app))
                    }
                    _ => false,
                };
                (behind(file, at + 2)?, keep)
            }
            _ => return None,
        };
        if keep {
            out.extend_from_slice(file.get(at..end)?);
        }
        at = end;
    }
    Some(out)
}
