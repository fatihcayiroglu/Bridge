//! G1 (Bridge fork): opt-in per-frame timing, used to profile the renderer.
//!
//! Disabled unless `GPUI_FRAME_STATS` names an output file. When it is disabled, every call is one
//! cached boolean check. When it is enabled, each frame appends one CSV line, so the file survives
//! an abrupt process exit. The line holds:
//! `t_ms,kind,build_us,render_us,encode_us,present_us,gpu_wait_us,quads,mono,poly,paths,shadows,underlines`
//! - `kind`: `d` for a dirty frame (layout, paint and render) and `p` for a re-present of an unchanged scene.
//! - `build_us`: `Window::draw` (layout and paint; builds the scene on the CPU).
//! - `render_us`: the platform renderer's `draw` call, which records the commands and presents.
//! - `encode_us` and `present_us`: the renderer's split of `render_us`, where the platform reports it.
//! - `gpu_wait_us`: only with `GPUI_FRAME_STATS_SYNC=1` or `2`. Waits after presenting until the
//!   device has finished the frame. With WARP this is the CPU rasteriser's time. Sync mode
//!   serialises the pipeline, so it is for profiling only, never for fps figures.
//! - `batches`, then `clear_us` .. `surface_us`: with `GPUI_FRAME_STATS_SYNC=2` the renderer also
//!   waits after the clear and after every batch. The device time is summed per primitive kind.
#![allow(dead_code)]
use std::{
    cell::RefCell,
    io::Write,
    sync::OnceLock,
    time::{Duration, Instant},
};

struct Config {
    file: std::sync::Mutex<std::fs::File>,
    sync: u8,
    origin: Instant,
}

fn config() -> Option<&'static Config> {
    static CONFIG: OnceLock<Option<Config>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let path = std::env::var_os("GPUI_FRAME_STATS")?;
            let mut file = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .ok()?;
            let _ = writeln!(
                file,
                "t_ms,kind,build_us,render_us,encode_us,present_us,gpu_wait_us,quads,mono,poly,paths,shadows,underlines,batches,clear_us,shadow_us,quad_us,path_us,underline_us,mono_us,poly_us,surface_us"
            );
            Some(Config {
                file: std::sync::Mutex::new(file),
                sync: std::env::var("GPUI_FRAME_STATS_SYNC")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0),
                origin: Instant::now(),
            })
        })
        .as_ref()
}

/// Whether frame statistics are being collected.
#[inline]
pub(crate) fn enabled() -> bool {
    config().is_some()
}

/// Profiling only. 0: no waits. 1: the renderer waits for the device after presenting.
/// 2: it also waits after the clear and after every batch, splitting device time by primitive kind
/// (this serialises every batch, so frame totals in this mode are not representative).
#[inline]
pub(crate) fn sync_level() -> u8 {
    config().map_or(0, |c| c.sync)
}

/// Device-time slots of `Record::kind`: clear, then one per primitive batch kind.
pub(crate) const CLEAR: usize = 0;
pub(crate) const SHADOWS: usize = 1;
pub(crate) const QUADS: usize = 2;
pub(crate) const PATHS: usize = 3;
pub(crate) const UNDERLINES: usize = 4;
pub(crate) const MONO: usize = 5;
pub(crate) const POLY: usize = 6;
pub(crate) const SURFACES: usize = 7;

#[derive(Default, Clone, Copy)]
pub(crate) struct Record {
    pub build: Duration,
    pub render: Duration,
    pub encode: Duration,
    pub present: Duration,
    pub gpu_wait: Duration,
    /// quads, monochrome sprites, polychrome sprites, paths, shadows, underlines
    pub counts: [usize; 6],
    /// Number of primitive batches drawn.
    pub batches: usize,
    /// Device time per slot (see `CLEAR` .. `SURFACES`), sync level 2 only.
    pub kind: [Duration; 8],
}

thread_local! {
    static CURRENT: RefCell<Record> = RefCell::new(Record::default());
}

/// Lets a layer add its own measurements to the frame being recorded on this thread.
pub(crate) fn with(f: impl FnOnce(&mut Record)) {
    if enabled() {
        CURRENT.with(|r| f(&mut r.borrow_mut()));
    }
}

/// Ends the frame: writes its line and resets the record.
pub(crate) fn finish(dirty: bool) {
    let Some(config) = config() else { return };
    let r = CURRENT.with(|r| std::mem::take(&mut *r.borrow_mut()));
    let us = |d: Duration| d.as_micros();
    let kinds = r
        .kind
        .iter()
        .map(|d| d.as_micros().to_string())
        .collect::<Vec<_>>()
        .join(",");
    let line = format!(
        "{:.1},{},{},{},{},{},{},{},{},{},{},{},{},{},{}\n",
        config.origin.elapsed().as_secs_f64() * 1000.0,
        if dirty { 'd' } else { 'p' },
        us(r.build),
        us(r.render),
        us(r.encode),
        us(r.present),
        us(r.gpu_wait),
        r.counts[0],
        r.counts[1],
        r.counts[2],
        r.counts[3],
        r.counts[4],
        r.counts[5],
        r.batches,
        kinds,
    );
    if let Ok(mut file) = config.file.lock() {
        let _ = file.write_all(line.as_bytes());
    }
}
