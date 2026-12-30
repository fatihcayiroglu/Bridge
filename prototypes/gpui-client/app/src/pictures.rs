//! The pictures of messages, faces and servers: decoded away from the drawing, no larger than they
//! are shown, and together never more than a budget. What has not been seen for the longest time
//! goes first; its place in the list stays, and it comes back when it is seen again.

use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet, VecDeque},
    io::Cursor,
    sync::Arc,
};

use gpui::{App, Context, Image, ImageFormat, RenderImage};
use image::{DynamicImage, ImageDecoder, ImageReader, Limits};

use crate::{i18n, i18n::Msg, messaging::AttachmentState, ui::ClientView};

/// Twice the largest size a picture is shown in, for screens with small points.
const WIDEST: u32 = 840;
const TALLEST: u32 = 480;
const EDGE_LIMIT: u32 = 16_000;
/// A decoder may not take more than this for one picture.
const DECODE_LIMIT: u64 = 256 * MIB as u64;
/// A photo takes fifty times its file while it is decoded: not all of them at the same time.
const AT_ONCE: usize = 2;
const MIB: usize = 1024 * 1024;

/// How much pictures may take on a computer with this much memory.
pub fn budget(memory: u64, tight: bool) -> usize {
    if tight {
        return 16 * MIB;
    }
    usize::try_from(memory / 64)
        .unwrap_or(usize::MAX)
        .clamp(48 * MIB, 192 * MIB)
}

struct Kept {
    size: (u32, u32),
    /// Not there: it had to go.
    image: Option<Arc<RenderImage>>,
    /// The file it came from, held by the state.
    file: usize,
    seen: Cell<u64>,
}

impl Kept {
    fn drawn_size(&self) -> usize {
        match self.image {
            Some(_) => self.size.0 as usize * self.size.1 as usize * 4,
            None => 0,
        }
    }
}

pub(crate) struct Pictures {
    kept: HashMap<String, Kept>,
    /// Being decoded, or waiting for it.
    decoding: HashSet<String>,
    waiting: VecDeque<(String, ImageFormat, Arc<Vec<u8>>)>,
    busy: usize,
    /// Looked for and not there.
    wanted: RefCell<HashSet<String>>,
    drawing: u64,
    pub budget: usize,
}

impl Default for Pictures {
    fn default() -> Self {
        Self {
            kept: HashMap::new(),
            decoding: HashSet::new(),
            waiting: VecDeque::new(),
            busy: 0,
            wanted: RefCell::default(),
            drawing: 1,
            budget: 96 * MIB,
        }
    }
}

/// What had to go: pictures of the screen, and files of the state.
#[derive(Default)]
struct Gone {
    images: Vec<Arc<RenderImage>>,
    files: Vec<String>,
}

impl Pictures {
    /// The picture, to be drawn now.
    pub fn get(&self, url: &str) -> Option<Arc<RenderImage>> {
        let kept = self.kept.get(url)?;
        kept.seen.set(self.drawing);
        if kept.image.is_none() && !self.decoding.contains(url) {
            self.wanted.borrow_mut().insert(url.to_owned());
        }
        kept.image.clone()
    }

    /// Whether its size is known, also when it had to go.
    pub fn knows(&self, url: &str) -> bool {
        self.kept.contains_key(url)
    }

    pub fn size(&self, url: &str) -> Option<(f32, f32)> {
        let (wide, tall) = self.kept.get(url)?.size;
        Some((wide as f32, tall as f32))
    }

    /// What all of them take.
    pub fn bytes(&self) -> usize {
        let each = self.kept.values().map(|kept| kept.drawn_size() + kept.file);
        each.sum()
    }

    fn put(
        &mut self,
        url: String,
        image: Arc<RenderImage>,
        file: usize,
    ) -> Option<Arc<RenderImage>> {
        self.decoding.remove(&url);
        let size = image.size(0);
        let kept = Kept {
            size: (size.width.0 as u32, size.height.0 as u32),
            image: Some(image),
            file,
            seen: Cell::new(self.drawing),
        };
        self.kept.insert(url, kept)?.image
    }

    /// Down to the budget. What was drawn last stays, whatever it takes.
    fn shrink(&mut self) -> Gone {
        let mut gone = Gone::default();
        let mut over = self.bytes().saturating_sub(self.budget);
        if over == 0 {
            return gone;
        }
        let drawing = self.drawing;
        let old = self.kept.iter_mut();
        let mut old: Vec<_> = old.filter(|(_, k)| k.seen.get() + 1 < drawing).collect();
        old.sort_by_key(|(_, kept)| kept.seen.get());
        // A picture is quickly made again from its file; a file has to be fetched again.
        for (_, kept) in &mut old {
            if over == 0 {
                return gone;
            }
            over = over.saturating_sub(kept.drawn_size());
            gone.images.extend(kept.image.take());
        }
        for (url, kept) in old {
            if over == 0 {
                break;
            }
            if kept.file > 0 {
                over = over.saturating_sub(std::mem::take(&mut kept.file));
                gone.files.push(url.clone());
            }
        }
        gone
    }
}

/// Make a file from somebody else into a picture no larger than it is shown. Of a moving picture
/// the first one.
fn decode(format: ImageFormat, bytes: &[u8]) -> Option<RenderImage> {
    let format = match format {
        ImageFormat::Png => image::ImageFormat::Png,
        ImageFormat::Jpeg => image::ImageFormat::Jpeg,
        ImageFormat::Webp => image::ImageFormat::WebP,
        ImageFormat::Gif => image::ImageFormat::Gif,
        ImageFormat::Bmp => image::ImageFormat::Bmp,
        ImageFormat::Tiff => image::ImageFormat::Tiff,
        ImageFormat::Svg => return None,
    };
    let mut limits = Limits::default();
    limits.max_image_width = Some(EDGE_LIMIT);
    limits.max_image_height = Some(EDGE_LIMIT);
    limits.max_alloc = Some(DECODE_LIMIT);
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(limits);
    let decoder = reader.into_decoder().ok()?;
    if decoder.total_bytes() > DECODE_LIMIT {
        return None;
    }
    let picture = DynamicImage::from_decoder(decoder).ok()?;
    let picture = if picture.width() > WIDEST || picture.height() > TALLEST {
        picture.thumbnail(WIDEST, TALLEST)
    } else {
        picture
    };
    let mut picture = picture.into_rgba8();
    // GPUI wants blue first.
    picture.pixels_mut().for_each(|p| p.0.swap(0, 2));
    Some(RenderImage::new([image::Frame::new(picture)]))
}

impl ClientView {
    /// Decode what has been fetched and was not yet.
    pub(crate) fn take_pictures(&mut self, cx: &mut Context<Self>) {
        let files = self.state.inbox.attachments.iter();
        let new = files.filter_map(|(url, state)| match state {
            AttachmentState::Loaded { mime, bytes } if !self.images.knows(url) => {
                Some((url.clone(), mime.clone(), bytes.clone()))
            }
            _ => None,
        });
        for (url, mime, bytes) in new.collect::<Vec<_>>() {
            self.decode(url, &mime, bytes, cx);
        }
    }

    fn decode(&mut self, url: String, mime: &str, bytes: Arc<Vec<u8>>, cx: &mut Context<Self>) {
        // Also what is no picture is not looked at twice.
        let Some(format) = ImageFormat::from_mime_type(mime) else {
            return;
        };
        if self.images.decoding.insert(url.clone()) {
            self.images.waiting.push_back((url, format, bytes));
            self.decode_next(cx);
        }
    }

    fn decode_next(&mut self, cx: &mut Context<Self>) {
        if self.images.busy == AT_ONCE {
            return;
        }
        let Some((url, format, bytes)) = self.images.waiting.pop_front() else {
            return;
        };
        self.images.busy += 1;
        let drawings = cx.svg_renderer();
        let made = cx.background_executor().spawn(async move {
            let image = match format {
                ImageFormat::Svg => {
                    let drawing = Image::from_bytes(format, bytes.as_ref().clone());
                    drawing.to_image_data(drawings).ok()
                }
                _ => decode(format, &bytes).map(Arc::new),
            };
            (image, bytes.len())
        });
        cx.spawn(async move |this, cx| {
            let (image, file) = made.await;
            let _ = this.update(cx, |v, cx| {
                v.images.busy -= 1;
                // Otherwise somebody else has signed in meanwhile.
                if v.images.decoding.contains(&url) {
                    v.picture_decoded(url, image, file, cx);
                }
                v.decode_next(cx);
            });
        })
        .detach();
    }

    fn picture_decoded(
        &mut self,
        url: String,
        image: Option<Arc<RenderImage>>,
        file: usize,
        cx: &mut Context<Self>,
    ) {
        match image {
            Some(image) => {
                let old = self.images.put(url, image, file);
                old.into_iter().for_each(|old| cx.drop_image(old, None));
                self.fit_pictures(cx);
            }
            None => {
                self.images.decoding.remove(&url);
                let failed = AttachmentState::Failed(i18n::t(Msg::PictureBad).into());
                self.state.inbox.attachments.insert(url, failed);
            }
        }
        self.sync_list();
        cx.notify();
    }

    /// Let go of what the budget has no room for.
    pub(crate) fn fit_pictures(&mut self, cx: &mut App) {
        let gone = self.images.shrink();
        for image in gone.images {
            cx.drop_image(image, None);
        }
        for url in gone.files {
            self.state.inbox.attachments.remove(&url);
        }
    }

    /// Before the window is drawn; afterwards, what was missing is fetched.
    pub(crate) fn begin_pictures(&mut self, cx: &mut Context<Self>) {
        self.images.drawing += 1;
        let this = cx.weak_entity();
        cx.defer(move |cx| {
            let _ = this.update(cx, |v, cx| {
                let wanted = std::mem::take(v.images.wanted.get_mut());
                if !wanted.is_empty() {
                    v.fetch_again(wanted, cx);
                }
            });
        });
    }

    fn fetch_again(&mut self, wanted: HashSet<String>, cx: &mut Context<Self>) {
        for url in wanted {
            match self.state.inbox.attachments.get(&url) {
                Some(AttachmentState::Loaded { mime, bytes }) => {
                    let (mime, bytes) = (mime.clone(), bytes.clone());
                    self.decode(url, &mime, bytes, cx);
                }
                Some(_) => {}
                None => self.state.pictures.push(url),
            }
        }
        let fetch = self.state.drain_image_fetches();
        if !fetch.is_empty() {
            self.dispatch(fetch, cx);
        }
    }

    pub(crate) fn forget_pictures(&mut self, cx: &mut App) {
        let old = std::mem::take(&mut self.images);
        self.images.budget = old.budget;
        self.images.busy = old.busy;
        for image in old.kept.into_values().filter_map(|kept| kept.image) {
            cx.drop_image(image, None);
        }
    }
}

#[cfg(test)]
#[path = "pictures_tests.rs"]
mod tests;
