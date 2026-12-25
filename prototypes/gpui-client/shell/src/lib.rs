//! Native platform shell for the Bridge GPUI desktop client (workstream G5).
//!
//! Behaviour follows the Electron client (`electron/main.ts`, `client/js/core/desktop-deeplink.ts`,
//! `electron/updatePolicy.ts`); where this crate goes further (window-state persistence, signed
//! updates, opt-in global hotkeys), the module docs say so.

#![forbid(unsafe_code)]

pub mod battery;
pub mod deeplink;
pub mod fsutil;
pub mod global_hotkeys;
pub mod graphics;
pub mod heat;
pub mod load;
pub mod notify;
pub mod ptt;
pub mod shortcuts;
pub mod single_instance;
pub mod tray;
pub mod update;
pub mod window_state;

/// Drive a future to completion on the current thread. Only for futures that make progress
/// without an external reactor (the deep-link router over synchronous test doubles).
#[cfg(test)]
pub(crate) fn block_on<F: std::future::Future>(future: F) -> F::Output {
    use std::task::{Context, Poll, Waker};
    let mut future = std::pin::pin!(future);
    let mut cx = Context::from_waker(Waker::noop());
    loop {
        if let Poll::Ready(out) = future.as_mut().poll(&mut cx) {
            return out;
        }
        std::thread::yield_now();
    }
}
