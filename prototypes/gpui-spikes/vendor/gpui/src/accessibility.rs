//! Bridge spike patch: AccessKit bridge for GPUI windows (feature `accesskit`).
//!
//! GPUI 0.2.2 has no accessibility support. This module gives every `Window` an AccessKit
//! platform adapter and a small API to publish a semantic tree and receive assistive-tech
//! actions:
//!   * Linux/FreeBSD: `accesskit_unix::Adapter` (AT-SPI over D-Bus; runs its own thread).
//!   * Windows: `accesskit_windows::SubclassingAdapter` on the window HWND (UIA, `WM_GETOBJECT`).
//!   * macOS (feature `accesskit-macos`, G4 2026-12-10): `accesskit_macos::SubclassingAdapter` on the window's
//!     NSView (NSAccessibility). Written against accesskit_macos 0.27.2, the release that pairs with accesskit
//!     0.25.2 / accesskit_consumer 0.39.2. NOT compiled or run anywhere yet: no macOS host or SDK is available.
//!     accesskit_macos requires the adapter before the view is shown or first observed with KVO. `window.rs`
//!     creates it right after `open_window`, which must be checked on a Mac (WORKSTREAM-G4.md).
//!
//! What this patch does NOT do (production work, see GPUI-CAPABILITY-SPIKES.md): derive the
//! tree from GPUI's element tree. Applications build `accesskit::TreeUpdate`s themselves.

pub use accesskit;

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use accesskit::{ActionHandler, ActionRequest, ActivationHandler, DeactivationHandler, TreeUpdate};
use futures::{StreamExt, channel::mpsc};

use crate::{App, Bounds, Pixels, PlatformWindow, Window};

struct Activation {
    tree: Arc<Mutex<Option<TreeUpdate>>>,
    active: Arc<AtomicBool>,
}

impl ActivationHandler for Activation {
    fn request_initial_tree(&mut self) -> Option<TreeUpdate> {
        self.active.store(true, Ordering::SeqCst);
        self.tree.lock().unwrap().clone()
    }
}

struct Actions(mpsc::UnboundedSender<ActionRequest>);

impl ActionHandler for Actions {
    fn do_action(&mut self, request: ActionRequest) {
        // Called on the adapter's thread (Linux: zbus executor). Forward to the GPUI main thread.
        self.0.unbounded_send(request).ok();
    }
}

#[allow(dead_code)]
struct Deactivation(Arc<AtomicBool>);

impl DeactivationHandler for Deactivation {
    fn deactivate_accessibility(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Per-window accessibility state, owned by `Window`.
pub struct WindowAccessibility {
    #[cfg(any(target_os = "linux", target_os = "freebsd"))]
    adapter: accesskit_unix::Adapter,
    #[cfg(target_os = "windows")]
    adapter: accesskit_windows::SubclassingAdapter,
    #[cfg(all(target_os = "macos", feature = "accesskit-macos"))]
    adapter: accesskit_macos::SubclassingAdapter,
    latest_full_tree: Arc<Mutex<Option<TreeUpdate>>>,
    active: Arc<AtomicBool>,
    actions: Option<mpsc::UnboundedReceiver<ActionRequest>>,
}

impl WindowAccessibility {
    /// Disabled with `GPUI_DISABLE_ACCESSKIT=1` (escape hatch while this is experimental).
    pub(crate) fn new(platform_window: &dyn PlatformWindow) -> Option<Self> {
        if std::env::var_os("GPUI_DISABLE_ACCESSKIT").is_some() {
            return None;
        }
        let latest_full_tree = Arc::new(Mutex::new(None));
        let active = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::unbounded();
        let activation = Activation { tree: latest_full_tree.clone(), active: active.clone() };

        #[cfg(any(target_os = "linux", target_os = "freebsd"))]
        let adapter = {
            let _ = platform_window;
            accesskit_unix::Adapter::new(activation, Actions(tx), Deactivation(active.clone()))
        };

        #[cfg(target_os = "windows")]
        let adapter = {
            use raw_window_handle::RawWindowHandle;
            let handle = platform_window.window_handle().ok()?;
            let RawWindowHandle::Win32(h) = handle.as_raw() else { return None };
            let hwnd = accesskit_windows::HWND(h.hwnd.get() as *mut core::ffi::c_void);
            // UIA activation is implicit (first WM_GETOBJECT); there is no deactivation callback.
            accesskit_windows::SubclassingAdapter::new(hwnd, activation, Actions(tx))
        };

        #[cfg(all(target_os = "macos", feature = "accesskit-macos"))]
        let adapter = {
            use raw_window_handle::RawWindowHandle;
            let handle = platform_window.window_handle().ok()?;
            let RawWindowHandle::AppKit(h) = handle.as_raw() else { return None };
            // SAFETY: `ns_view` is the live NSView GPUI created for this window (MacWindow::window_handle); the
            // adapter retains it, so it stays valid for the adapter's lifetime. Actions arrive on the main thread.
            unsafe { accesskit_macos::SubclassingAdapter::new(h.ns_view.as_ptr(), activation, Actions(tx)) }
        };

        #[cfg(not(any(
            target_os = "linux",
            target_os = "freebsd",
            target_os = "windows",
            all(target_os = "macos", feature = "accesskit-macos")
        )))]
        {
            let _ = (platform_window, activation, tx);
            return None;
        }

        #[allow(unreachable_code)]
        Some(Self { adapter, latest_full_tree, active, actions: Some(rx) })
    }

    pub(crate) fn window_focus_changed(&mut self, focused: bool) {
        #[cfg(any(target_os = "linux", target_os = "freebsd"))]
        self.adapter.update_window_focus_state(focused);
        #[cfg(target_os = "windows")]
        let _ = focused; // the subclassing adapter observes WM_SETFOCUS/WM_KILLFOCUS itself
        #[cfg(all(target_os = "macos", feature = "accesskit-macos"))]
        if let Some(events) = self.adapter.update_view_focus_state(focused) {
            events.raise();
        }
    }

    pub(crate) fn window_bounds_changed(&mut self, bounds: Bounds<Pixels>, scale: f32) {
        #[cfg(any(target_os = "linux", target_os = "freebsd"))]
        {
            let r = accesskit::Rect {
                x0: f64::from(f32::from(bounds.origin.x) * scale),
                y0: f64::from(f32::from(bounds.origin.y) * scale),
                x1: f64::from(f32::from(bounds.origin.x + bounds.size.width) * scale),
                y1: f64::from(f32::from(bounds.origin.y + bounds.size.height) * scale),
            };
            // GPUI draws client-side decorations on Wayland; outer == inner is good enough here.
            self.adapter.set_root_window_bounds(r, r);
        }
        #[cfg(target_os = "windows")]
        let _ = (bounds, scale); // UIA derives the window rect from the HWND
        #[cfg(all(target_os = "macos", feature = "accesskit-macos"))]
        let _ = (bounds, scale); // NSAccessibility derives frames from the NSView
    }

    fn push(&mut self, update: TreeUpdate) {
        #[cfg(any(target_os = "linux", target_os = "freebsd"))]
        self.adapter.update_if_active(|| update);
        #[cfg(target_os = "windows")]
        if let Some(events) = self.adapter.update_if_active(|| update) {
            events.raise();
        }
        #[cfg(all(target_os = "macos", feature = "accesskit-macos"))]
        if let Some(events) = self.adapter.update_if_active(|| update) {
            events.raise();
        }
    }
}

impl Window {
    /// True once an assistive technology has requested this window's tree.
    pub fn accessibility_is_active(&self) -> bool {
        self.accessibility
            .as_ref()
            .is_some_and(|a| a.active.load(Ordering::SeqCst))
    }

    /// Publish a complete tree. It is kept for (re)activation and pushed if a client is listening.
    pub fn set_accessibility_tree(&mut self, full: TreeUpdate) {
        if let Some(a11y) = self.accessibility.as_mut() {
            *a11y.latest_full_tree.lock().unwrap() = Some(full.clone());
            a11y.push(full);
        }
    }

    /// Push an incremental update (caller must also keep `set_accessibility_tree` current).
    pub fn update_accessibility(&mut self, update: TreeUpdate) {
        if let Some(a11y) = self.accessibility.as_mut() {
            a11y.push(update);
        }
    }

    /// Receive assistive-technology action requests (focus, click, set value, ...) on the main
    /// thread. Only the first registration per window takes effect.
    pub fn on_accessibility_action(
        &mut self,
        cx: &mut App,
        mut handler: impl FnMut(ActionRequest, &mut Window, &mut App) + 'static,
    ) {
        let Some(mut rx) = self.accessibility.as_mut().and_then(|a| a.actions.take()) else {
            return;
        };
        let handle = self.handle;
        cx.spawn(async move |cx| {
            while let Some(request) = rx.next().await {
                if handle
                    .update(cx, |_, window, cx| handler(request, window, cx))
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();
    }
}
