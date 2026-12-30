//! Bridge fork: a window draws itself into a PNG, seen or not. Only in verification builds (feature `shots`): a window that can
//! be asked for its picture from outside has no place in a program people use. Drawn on macOS only, where Metal hands it out.
use std::path::PathBuf;
use std::sync::Mutex;

static NEXT: Mutex<Option<PathBuf>> = Mutex::new(None);

impl crate::Window {
    /// Lay out and paint now, without waiting for a screen: a window that cannot be seen is not asked to.
    pub fn draw_unseen(&mut self, cx: &mut crate::App) {
        self.draw(cx).clear();
    }

    /// What was drawn last, in a file instead of on the screen.
    pub fn save_picture(&mut self, path: PathBuf) {
        if let Ok(mut next) = NEXT.lock() {
            *next = Some(path);
        }
        self.present();
    }
}

#[cfg(all(target_os = "macos", not(feature = "macos-blade")))]
pub(crate) fn wanted() -> Option<PathBuf> {
    NEXT.lock().ok()?.take()
}

/// `bgra` has no gaps between its lines.
#[cfg(all(target_os = "macos", not(feature = "macos-blade")))]
pub(crate) fn save(path: PathBuf, width: u32, height: u32, bgra: &[u8]) {
    let rgb = bgra
        .chunks_exact(4)
        .flat_map(|p| [p[2], p[1], p[0]])
        .collect();
    let saved = image::RgbImage::from_raw(width, height, rgb).map(|picture| picture.save(&path));
    if !matches!(saved, Some(Ok(()))) {
        log::error!("the picture could not be written to {path:?}: {saved:?}");
    }
}
