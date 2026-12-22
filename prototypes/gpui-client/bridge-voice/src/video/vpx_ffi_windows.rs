//! libvpx FFI for Windows builds (feature `windows-vp8`).
//!
//! On Linux `env-libvpx-sys` runs bindgen against the system headers at build time. That needs
//! libclang, which the Windows build machines do not have, so on Windows the bindings are generated
//! once by that same crate and configuration (bindgen 0.68, `ffi.h` of env-libvpx-sys 5.1.3, the
//! crate's allowlists) from vcpkg's libvpx 1.16.0 headers, and checked in. `build.rs` refuses a
//! libvpx whose version differs from the one these bindings came from, and libvpx itself rejects a
//! mismatched `VPX_ENCODER_ABI_VERSION`/`VPX_DECODER_ABI_VERSION` at init.
//! Regeneration: `scripts/gen-vpx-ffi-windows.sh` (WORKSTREAM-G3.md).

#![allow(
    non_camel_case_types,
    non_snake_case,
    non_upper_case_globals,
    improper_ctypes,
    dead_code,
    unused_imports
)]
#![allow(clippy::all)]

// Back compat with env-libvpx-sys, which re-exports these at its root.
pub use vpx_codec_err_t::*;

include!("vpx_ffi_windows_1_16_0.rs");
