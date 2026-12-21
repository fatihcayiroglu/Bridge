//! Main-window placement persisted per display, with off-screen recovery.
//!
//! Electron opens a fixed 1280×800 window (minimum 900×600) and remembers nothing. The GPUI client
//! remembers the normal (restored) bounds and the maximised flag for each display it was used on,
//! and the display it was last on. On start:
//!
//! 1. the last display, if still connected and remembered, else any connected remembered display;
//! 2. the saved bounds are clamped to the minimum size and to that display's work area;
//! 3. if too little of the title bar would be reachable (unplugged monitor, changed resolution or
//!    arrangement), the window is moved fully inside the work area;
//! 4. with nothing usable, the default size is centred on the primary display.
//!
//! All coordinates are logical pixels in the global desktop space (GPUI `Bounds<Pixels>`).

use std::collections::BTreeMap;
use std::io;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::fsutil;

pub const DEFAULT_SIZE: (u32, u32) = (1280, 800);
pub const MIN_SIZE: (u32, u32) = (900, 600);
/// Height of the strip at the top of the window that must stay reachable to drag it.
pub const TITLE_STRIP: u32 = 32;
/// Width of that strip that must be inside a work area.
pub const MIN_VISIBLE_WIDTH: u32 = 120;
/// Remember at most this many displays (oldest forgotten first).
pub const MAX_DISPLAYS: usize = 16;
pub const FILE_NAME: &str = "window-state.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl Rect {
    pub fn new(x: i32, y: i32, width: u32, height: u32) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    fn right(&self) -> i64 {
        i64::from(self.x) + i64::from(self.width)
    }

    fn bottom(&self) -> i64 {
        i64::from(self.y) + i64::from(self.height)
    }

    /// Width and height of the intersection.
    pub fn intersection(&self, other: &Rect) -> (u32, u32) {
        let w = self.right().min(other.right()) - i64::from(self.x.max(other.x));
        let h = self.bottom().min(other.bottom()) - i64::from(self.y.max(other.y));
        (
            w.clamp(0, u32::MAX.into()) as u32,
            h.clamp(0, u32::MAX.into()) as u32,
        )
    }
}

/// A connected display as the platform reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Display {
    /// Stable identifier (GPUI `PlatformDisplay::uuid`), not the per-session numeric id.
    pub id: String,
    /// Usable area (excludes task bar, dock, menu bar).
    pub work_area: Rect,
    pub primary: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Saved {
    /// Normal (not maximised) bounds.
    pub bounds: Rect,
    pub maximized: bool,
    /// Recency for eviction.
    pub seq: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WindowState {
    pub schema: u32,
    pub seq: u64,
    pub last_display: Option<String>,
    pub displays: BTreeMap<String, Saved>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Placement {
    pub display: Option<String>,
    pub bounds: Rect,
    pub maximized: bool,
}

impl WindowState {
    /// Load; a missing or unreadable file gives the default state (placement is not a security
    /// decision, and a corrupt file must not stop the app from opening).
    pub fn load(path: &Path) -> WindowState {
        fsutil::read_limited(path, 64 * 1024)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<WindowState>(&bytes).ok())
            .filter(|s| s.schema == 1)
            .unwrap_or_default()
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
        let mut state = self.clone();
        state.schema = 1;
        let bytes = serde_json::to_vec_pretty(&state).map_err(io::Error::other)?;
        fsutil::write_atomic(path, &bytes)
    }

    /// Record the window's current state on `display`. `normal_bounds` is `None` while maximised
    /// or full screen, so the restored size is not overwritten by the maximised one.
    pub fn record(&mut self, display: &str, normal_bounds: Option<Rect>, maximized: bool) {
        self.seq += 1;
        let seq = self.seq;
        let previous = self.displays.get(display).map(|s| s.bounds);
        let Some(bounds) = normal_bounds.or(previous) else {
            // Maximised on a display we have no normal bounds for: remember just the flag with
            // default bounds, which restore() clamps to the display.
            self.displays.insert(
                display.to_owned(),
                Saved {
                    bounds: Rect::new(0, 0, DEFAULT_SIZE.0, DEFAULT_SIZE.1),
                    maximized,
                    seq,
                },
            );
            self.last_display = Some(display.to_owned());
            self.evict();
            return;
        };
        self.displays.insert(
            display.to_owned(),
            Saved {
                bounds,
                maximized,
                seq,
            },
        );
        self.last_display = Some(display.to_owned());
        self.evict();
    }

    fn evict(&mut self) {
        while self.displays.len() > MAX_DISPLAYS {
            let oldest = self
                .displays
                .iter()
                .min_by_key(|(_, s)| s.seq)
                .map(|(k, _)| k.clone());
            match oldest {
                Some(k) => {
                    self.displays.remove(&k);
                }
                None => break,
            }
        }
    }

    /// Where to open the window on the currently connected `displays`.
    pub fn restore(&self, displays: &[Display]) -> Placement {
        let find = |id: &str| displays.iter().find(|d| d.id == id);
        let remembered = self
            .last_display
            .as_deref()
            .and_then(|id| Some((find(id)?, self.displays.get(id)?)))
            .or_else(|| {
                self.displays
                    .iter()
                    .filter_map(|(id, s)| Some((find(id)?, s)))
                    .max_by_key(|(_, s)| s.seq)
            });
        match remembered {
            Some((display, saved)) => Placement {
                display: Some(display.id.clone()),
                bounds: fit(saved.bounds, display.work_area),
                maximized: saved.maximized,
            },
            None => default_placement(displays),
        }
    }
}

fn primary(displays: &[Display]) -> Option<&Display> {
    displays
        .iter()
        .find(|d| d.primary)
        .or_else(|| displays.first())
}

/// The default size centred on the primary display (or at the origin with no display info).
pub fn default_placement(displays: &[Display]) -> Placement {
    let Some(display) = primary(displays) else {
        return Placement {
            display: None,
            bounds: Rect::new(0, 0, DEFAULT_SIZE.0, DEFAULT_SIZE.1),
            maximized: false,
        };
    };
    let area = display.work_area;
    let width = DEFAULT_SIZE.0.min(area.width);
    let height = DEFAULT_SIZE.1.min(area.height);
    Placement {
        display: Some(display.id.clone()),
        bounds: centre(width, height, area),
        maximized: false,
    }
}

fn centre(width: u32, height: u32, area: Rect) -> Rect {
    let x = i64::from(area.x) + (i64::from(area.width) - i64::from(width)) / 2;
    let y = i64::from(area.y) + (i64::from(area.height) - i64::from(height)) / 2;
    Rect::new(x as i32, y as i32, width, height)
}

/// Clamp `bounds` to the minimum size and to `area`, and move it inside `area` when its title
/// strip would not be reachable.
pub fn fit(bounds: Rect, area: Rect) -> Rect {
    let width = bounds.width.max(MIN_SIZE.0).min(area.width);
    let height = bounds.height.max(MIN_SIZE.1).min(area.height);
    let candidate = Rect::new(bounds.x, bounds.y, width, height);
    let strip = Rect::new(candidate.x, candidate.y, width, TITLE_STRIP.min(height));
    let (visible_w, visible_h) = strip.intersection(&area);
    let title_reachable = visible_w >= MIN_VISIBLE_WIDTH.min(width)
        && visible_h >= strip.height
        && candidate.y >= area.y;
    if title_reachable {
        return candidate;
    }
    // Move fully inside the work area, keeping the position as close as possible.
    let max_x = area.right() - i64::from(width);
    let max_y = area.bottom() - i64::from(height);
    let x = i64::from(candidate.x).clamp(i64::from(area.x), max_x);
    let y = i64::from(candidate.y).clamp(i64::from(area.y), max_y);
    Rect::new(x as i32, y as i32, width, height)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn display(id: &str, x: i32, y: i32, w: u32, h: u32, primary: bool) -> Display {
        Display {
            id: id.into(),
            work_area: Rect::new(x, y, w, h),
            primary,
        }
    }

    fn two_monitors() -> Vec<Display> {
        vec![
            display("A", 0, 0, 1920, 1040, true),
            display("B", 1920, 0, 2560, 1400, false),
        ]
    }

    #[test]
    fn first_run_centres_the_default_size_on_the_primary_display() {
        let p = WindowState::default().restore(&two_monitors());
        assert_eq!(p.display.as_deref(), Some("A"));
        assert_eq!(p.bounds, Rect::new(320, 120, 1280, 800));
        assert!(!p.maximized);
    }

    #[test]
    fn restores_the_last_display_and_its_bounds() {
        let mut s = WindowState::default();
        s.record("A", Some(Rect::new(100, 100, 1000, 700)), false);
        s.record("B", Some(Rect::new(2000, 50, 1600, 900)), true);
        let p = s.restore(&two_monitors());
        assert_eq!(
            p,
            Placement {
                display: Some("B".into()),
                bounds: Rect::new(2000, 50, 1600, 900),
                maximized: true
            }
        );
    }

    #[test]
    fn maximised_records_keep_the_normal_bounds() {
        let mut s = WindowState::default();
        s.record("A", Some(Rect::new(100, 100, 1000, 700)), false);
        s.record("A", None, true);
        assert_eq!(s.displays["A"].bounds, Rect::new(100, 100, 1000, 700));
        assert!(s.displays["A"].maximized);
        // Maximised on a display never seen in normal state.
        s.record("B", None, true);
        let p = s.restore(&two_monitors());
        assert_eq!(p.display.as_deref(), Some("B"));
        assert!(p.maximized);
        assert_eq!(p.bounds.width, 1280);
    }

    #[test]
    fn unplugged_display_falls_back_to_another_remembered_one_then_default() {
        let mut s = WindowState::default();
        s.record("A", Some(Rect::new(100, 100, 1000, 700)), false);
        s.record("B", Some(Rect::new(2000, 50, 1600, 900)), false);
        let only_a = vec![display("A", 0, 0, 1920, 1040, true)];
        assert_eq!(s.restore(&only_a).bounds, Rect::new(100, 100, 1000, 700));
        let laptop = vec![display("L", 0, 0, 1366, 728, true)];
        let p = s.restore(&laptop);
        assert_eq!(p.display.as_deref(), Some("L"));
        assert_eq!(p.bounds, Rect::new(43, 0, 1280, 728));
    }

    #[test]
    fn off_screen_window_is_moved_back() {
        let area = Rect::new(0, 0, 1920, 1040);
        // Entirely to the right.
        assert_eq!(
            fit(Rect::new(5000, 100, 1000, 700), area),
            Rect::new(920, 100, 1000, 700)
        );
        // Title bar above the top edge.
        assert_eq!(
            fit(Rect::new(100, -300, 1000, 700), area),
            Rect::new(100, 0, 1000, 700)
        );
        // Only a sliver visible on the left.
        assert_eq!(
            fit(Rect::new(-950, 100, 1000, 700), area),
            Rect::new(0, 100, 1000, 700)
        );
        // Enough of the title strip visible: kept as the user left it.
        assert_eq!(
            fit(Rect::new(-500, 100, 1000, 700), area),
            Rect::new(-500, 100, 1000, 700)
        );
        // Below the bottom.
        assert_eq!(
            fit(Rect::new(100, 2000, 1000, 700), area),
            Rect::new(100, 340, 1000, 700)
        );
    }

    #[test]
    fn sizes_are_clamped_to_minimum_and_work_area() {
        let area = Rect::new(0, 0, 1920, 1040);
        assert_eq!(
            fit(Rect::new(10, 10, 300, 200), area),
            Rect::new(10, 10, 900, 600)
        );
        assert_eq!(
            fit(Rect::new(0, 0, 4000, 3000), area),
            Rect::new(0, 0, 1920, 1040)
        );
        // A work area smaller than the minimum wins.
        let tiny = Rect::new(0, 0, 800, 500);
        assert_eq!(
            fit(Rect::new(0, 0, 1000, 700), tiny),
            Rect::new(0, 0, 800, 500)
        );
    }

    #[test]
    fn negative_coordinate_displays_work() {
        let left = vec![
            display("P", 0, 0, 1920, 1040, true),
            display("L", -2560, -200, 2560, 1400, false),
        ];
        let mut s = WindowState::default();
        s.record("L", Some(Rect::new(-2400, -150, 1200, 800)), false);
        assert_eq!(s.restore(&left).bounds, Rect::new(-2400, -150, 1200, 800));
    }

    #[test]
    fn evicts_the_oldest_display() {
        let mut s = WindowState::default();
        for i in 0..=MAX_DISPLAYS {
            s.record(&format!("d{i}"), Some(Rect::new(0, 0, 1000, 700)), false);
        }
        assert_eq!(s.displays.len(), MAX_DISPLAYS);
        assert!(!s.displays.contains_key("d0"));
    }

    #[test]
    fn persistence_round_trips_and_tolerates_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        assert_eq!(WindowState::load(&path), WindowState::default());
        let mut s = WindowState::default();
        s.record("A", Some(Rect::new(1, 2, 1000, 700)), true);
        s.save(&path).unwrap();
        let loaded = WindowState::load(&path);
        assert_eq!(loaded.displays, s.displays);
        assert_eq!(loaded.schema, 1);
        std::fs::write(&path, b"{\"schema\":1,").unwrap();
        assert_eq!(WindowState::load(&path), WindowState::default());
    }

    #[test]
    fn no_display_information() {
        let p = WindowState::default().restore(&[]);
        assert_eq!(p.display, None);
        assert_eq!(p.bounds, Rect::new(0, 0, 1280, 800));
    }
}
