//! The emergency stop key: Ctrl+Alt+S, in whatever program the host is.
//!
//! Remote input can press neither Ctrl nor Alt, so a controller can never cause or block it.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};

/// For display; the same on every keyboard layout that has an S. A Mac calls the Alt key Option.
#[cfg(target_os = "macos")]
pub const STOP_KEY_LABEL: &str = "Ctrl+Option+S";
/// For display; the same on every keyboard layout that has an S.
#[cfg(not(target_os = "macos"))]
pub const STOP_KEY_LABEL: &str = "Ctrl+Alt+S";
/// Shorter than any key press by hand.
const POLL: Duration = Duration::from_millis(10);

/// Watches the stop key until dropped, on a thread of its own: neither a busy interface nor the
/// network can delay it.
#[derive(Debug)]
pub struct StopKey {
    dropped: Arc<AtomicBool>,
}

impl StopKey {
    /// Calls `on_stop` once when the key is pressed, and also when the key state can no longer be
    /// read: control without a working stop key must not go on. Fails if it cannot be read now.
    pub fn watch(on_stop: impl FnOnce() + Send + 'static) -> Result<Self, String> {
        Self::poll(probe()?, on_stop)
    }

    /// Watches one X display, for tests.
    #[cfg(target_os = "linux")]
    #[doc(hidden)]
    pub fn watch_display(
        display: &str,
        on_stop: impl FnOnce() + Send + 'static,
    ) -> Result<Self, String> {
        let mut chord = crate::x11::StopChord::new(crate::x11::X11::connect(Some(display))?)?;
        Self::poll(move || chord.held(), on_stop)
    }

    fn poll(
        mut held: impl FnMut() -> Result<bool, String> + Send + 'static,
        on_stop: impl FnOnce() + Send + 'static,
    ) -> Result<Self, String> {
        held()?;
        let dropped = Arc::new(AtomicBool::new(false));
        let stopped = dropped.clone();
        thread::Builder::new()
            .name("bridge-stop-key".into())
            .spawn(move || {
                while !stopped.load(Ordering::Acquire) {
                    if held().unwrap_or(true) {
                        on_stop();
                        return;
                    }
                    thread::sleep(POLL);
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(Self { dropped })
    }
}

impl Drop for StopKey {
    fn drop(&mut self) {
        self.dropped.store(true, Ordering::Release);
    }
}

#[cfg(windows)]
#[allow(clippy::unnecessary_wraps)]
fn probe() -> Result<impl FnMut() -> Result<bool, String> + Send + 'static, String> {
    Ok(|| Ok(crate::windows::stop_chord()))
}

#[cfg(target_os = "linux")]
fn probe() -> Result<impl FnMut() -> Result<bool, String> + Send + 'static, String> {
    let mut chord = crate::x11::StopChord::new(crate::x11::X11::open()?)?;
    Ok(move || chord.held())
}

#[cfg(target_os = "macos")]
fn probe() -> Result<impl FnMut() -> Result<bool, String> + Send + 'static, String> {
    let mut chord = crate::macos::StopChord::new()?;
    Ok(move || Ok(chord.held()))
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn probe() -> Result<fn() -> Result<bool, String>, String> {
    Err("No stop key on this system".into())
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::{RecvTimeoutError, channel};

    use super::*;

    #[test]
    fn a_key_state_that_cannot_be_read_counts_as_a_stop() {
        let (tx, rx) = channel();
        let mut reads = 0;
        let probe = move || {
            reads += 1;
            if reads < 3 {
                Ok(false)
            } else {
                Err("gone".into())
            }
        };
        let _key = StopKey::poll(probe, move || tx.send(()).unwrap()).unwrap();
        rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(StopKey::poll(|| Err("none".into()), || ()).is_err());
    }

    #[test]
    fn nothing_fires_after_the_watch_is_dropped() {
        let (tx, rx) = channel();
        let pressed = Arc::new(AtomicBool::new(false));
        let state = pressed.clone();
        let key = StopKey::poll(
            move || Ok(state.load(Ordering::Acquire)),
            move || tx.send(()).unwrap(),
        );
        drop(key.unwrap());
        thread::sleep(Duration::from_millis(50));
        pressed.store(true, Ordering::Release);
        // The thread has ended and dropped its sender.
        assert_eq!(
            rx.recv_timeout(Duration::from_millis(100)),
            Err(RecvTimeoutError::Disconnected)
        );
    }
}
