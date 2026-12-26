# Patches to the vendored crates (GPUI capability spikes)

`vendor/gpui` and `vendor/xattr` are copies of `prototypes/desktop-bench/gpui-app/vendor/` (that
folder is benchmark-frozen and was not modified). Upstream sources: crates.io `gpui 0.2.2`,
`xattr 0.2.3`.

| Crate | File | Change | Why |
|---|---|---|---|
| xattr 0.2.3 | `src/sys/mod.rs` | `ENOATTR` = `libc::ENODATA` | Build break with current `libc` (inherited from desktop-bench) |
| gpui 0.2.2 | `src/platform/linux/wayland/client.rs` | accept `xdg_wm_base` v1 | WSLg compositor offers v1 only (inherited from desktop-bench) |
| gpui 0.2.2 | `Cargo.toml` | feature `accesskit`; optional deps `accesskit 0.25.2`, `accesskit_unix 0.24.1` (Linux/FreeBSD), `accesskit_windows 0.35.2` (Windows), `accesskit_macos 0.27.2` (macOS, 2026-12-23) | Spike 2 |
| gpui 0.2.2 | `src/accessibility.rs` (new) | Per-window AccessKit adapter; `Window::set_accessibility_tree`, `update_accessibility`, `on_accessibility_action`, `accessibility_is_active` | Spike 2 |
| gpui 0.2.2 | `src/accessibility.rs` (G4, 2026-12-10) | macOS branch: `accesskit_macos::SubclassingAdapter` on the window's NSView, part of feature `accesskit` since 2026-12-23 (without it the module did not compile there). Focus via `update_view_focus_state`; updates raise queued events. Compiled by the macOS job of `rust-gpui.yml`; never run with VoiceOver. | NSAccessibility / VoiceOver path |
| gpui 0.2.2 | `src/gpui.rs` | `pub mod accessibility` behind the feature | Spike 2 |
| gpui 0.2.2 | `src/window.rs` | `Window.accessibility` field; adapter created right after the platform window opens; `window_focus_changed` in the active-status callback; `window_bounds_changed` in `bounds_changed` | Spike 2 |
| gpui 0.2.2 | `src/platform.rs`, `src/window.rs`, `src/platform/windows/window.rs`, `src/platform/linux/x11/window.rs` | Bridge-local G5 patch for reversible Win32 tray hiding and reporting X11 restore-bound availability | Let the application preserve the normal frame and restore a hidden window through the tray |
| gpui 0.2.2 | `Cargo.toml` | `taffy` pin `=0.9.0` → `=0.9.2` (2026-12-22) | `taffy 0.9.2` moves `grid` 0.18 → `^1.0`, letting the lockfiles take `grid 1.0.1` (GHSA-38c5-483c-4qqp, integer overflow in `Grid::expand_rows`; taffy itself never calls that function). 0.9.1/0.9.2 also carry upstream layout fixes (flex `align-self: stretch` with auto margins, block/grid child measurement, grid alignment), so rendered layout can differ slightly from 0.9.0. `desktop-bench/gpui-app` is benchmark-frozen and keeps `=0.9.0`. |

The spike-2 accessibility changes compile with the `accesskit` feature.
`GPUI_DISABLE_ACCESSKIT=1` disables the adapter at run time.

When bringing in a GPUI security update, compare its window APIs with the Bridge-local G5 changes and reapply the behaviors still needed. Verify the locked Windows build and tray regressions, then check hide and restore on an interactive Windows desktop and saved geometry under X11.

## Pace (2026-12-24)

- `gpui/src/pace.rs` (new), `gpui.rs`, `window.rs`: `gpui::set_frame_pace` limits how often windows draw and whether
  the last picture is presented again for a second after input. Without a call nothing changes.

## X11 (2026-12-24)

- `gpui/src/platform/linux/x11/client.rs`, `run`: events that a synchronous request had already read from the socket
  were not handled until another event came. A window without a window manager around it stayed empty for as long as
  nobody touched it. The queue is now emptied before every wait.
- The same file: the refresh rate was that of the first screen in the list, for good. It is now that of the screen the
  middle of the window is on, asked again 300 ms after the window came to rest.

## Other systems (2026-12-23)

- `xattr/src/sys/linux_macos/macos.rs`: `u32` in place of the alias `libc::uint32_t`, which libc deprecated.
- `gpui/src/platform/test/window.rs`: a test window answers `HandleError::Unavailable` when asked for its system
  handle, and no longer panics. The accessibility adapter of Windows and macOS asks for it.

## Drawings (2026-12-24)

- `gpui/src/svg_renderer.rs`: an SVG larger than 4096 × 4096 points in area is refused. The size comes from the file,
  so a few bytes sent by somebody else could ask for any amount of memory.

## Windows (2026-12-24)

- `gpui/src/platform.rs`, `window.rs`, `platform/windows/window.rs`: `PlatformWindow::show_first`. A window is created
  hidden and shown once its accessibility adapter is there. Without this the program ended at every start on Windows:
  the adapter refuses a window that can already be seen.
- `gpui/src/awake.rs` (new), `gpui.rs`, `window.rs`, `platform/windows/platform.rs`: the thread that follows the screen
  rests while nothing is to be drawn, in place of waking 144 times a second on a screen of 144 Hz.

## Measurements (2026-12-24)

- `gpui/src/pulse.rs` (new), `gpui.rs`, `window.rs`: `gpui::take_frame_pulse` counts the pictures shown since the last call and
  the time they took to make.
- `gpui/src/platform.rs`, `platform/windows/{window,directx_renderer}.rs`: `Window::graphics_memory`, what the program holds
  on the graphics card. Only Windows answers here.
- `gpui/src/platform/linux/platform.rs`, `reveal_path_internal`: an answer of the portal that it could not open the folder
  counted as success. The ordinary way is now tried after it, unless the person closed the question.

## Text and pictures (2026-12-25)

- `gpui/src/elements/text.rs`: the kept measurement of a text also remembers the width it was shortened to. A text that
  was measured without a limit first was never shortened with "…", only cut off.
- `gpui/src/shots.rs` (new), `Cargo.toml`, `gpui.rs`, `window.rs`, `platform/mac/metal_renderer.rs`: feature `shots`, off
  by default: `Window::save_picture` draws the window into a picture of its own, also when it cannot be seen. The Metal
  drawing takes the texture it draws into in place of the drawable; that part is there without the feature as well.
- `platform/mac/{window,metal_renderer}.rs`: name of the graphics card and the memory held through Metal, in place of "unknown".

## Memory (2026-12-26)

- `platform/mac/metal_renderer.rs`: the texture with four samples for each pixel, used for smooth curves, is memoryless on Apple GPUs. It is
  cleared, drawn and resolved within one pass and never read later. A window of 1100 × 800 points holds 56 MB less.
