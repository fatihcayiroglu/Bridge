//! Decides whether this build has the VP8 codec (`cfg(vp8_codec)`).
//!
//! - Linux: with the `linux-vp8` feature (a default). libvpx comes from the system through `env-libvpx-sys`
//!   (pkg-config, bindgen).
//! - Windows: only with the `windows-vp8` feature, against a static libvpx built by vcpkg
//!   (`libvpx:x64-windows-static-md`). Set `VPX_LIB_DIR` to its `lib` directory and `VPX_VERSION`
//!   to the version the checked-in bindings were generated from (`video/vpx_ffi_windows.rs`). A
//!   feature build without them stops here instead of silently producing a client without video.
//! - macOS: only with the `macos-vp8` feature, against a static libvpx through `env-libvpx-sys`. A
//!   shared one is refused: the client would start only where Homebrew is.
//! - Elsewhere: no codec; the session's video calls return `VoiceError::Video`.
//!
//! `cfg(video_rtp)`: the pictures' RTP is built, with the VP8 codec or with the feature `outside-codec`, where the
//! system of a phone writes and reads them and this crate only carries what it wrote (Android's MediaCodec, iOS's
//! VideoToolbox).

/// The libvpx version `src/video/vpx_ffi_windows_1_16_0.rs` was generated from.
const WINDOWS_BINDINGS_VERSION: &str = "1.16.0";

fn main() {
    println!("cargo::rustc-check-cfg=cfg(vp8_codec)");
    println!("cargo::rustc-check-cfg=cfg(video_rtp)");
    if std::env::var_os("CARGO_FEATURE_OUTSIDE_CODEC").is_some() {
        println!("cargo::rustc-cfg=video_rtp");
    }
    println!("cargo::rerun-if-env-changed=VPX_LIB_DIR");
    println!("cargo::rerun-if-env-changed=VPX_VERSION");
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let windows_vp8 = std::env::var_os("CARGO_FEATURE_WINDOWS_VP8").is_some();
    match os.as_str() {
        "linux" if std::env::var_os("CARGO_FEATURE_LINUX_VP8").is_some() => {
            println!("cargo::rustc-cfg=vp8_codec");
            println!("cargo::rustc-cfg=video_rtp");
        }
        "macos" if std::env::var_os("CARGO_FEATURE_MACOS_VP8").is_some() => {
            println!("cargo::rerun-if-env-changed=VPX_STATIC");
            if std::env::var("VPX_STATIC").as_deref() != Ok("1") {
                panic!("feature `macos-vp8` needs VPX_STATIC=1; see scripts/macos-vp8.sh");
            }
            println!("cargo::rustc-cfg=vp8_codec");
            println!("cargo::rustc-cfg=video_rtp");
            println!("cargo::rerun-if-changed=src/video/macos.m");
            println!("cargo::rerun-if-changed=src/video/videotoolbox.m");
            cc::Build::new()
                .file("src/video/macos.m")
                .file("src/video/videotoolbox.m")
                .flag("-fobjc-arc")
                .flag("-Wall")
                .flag("-Werror")
                .compile("bridge_capture");
            for framework in [
                "AVFoundation",
                "AppKit",
                "CoreGraphics",
                "CoreMedia",
                "CoreVideo",
                "Foundation",
                "VideoToolbox",
            ] {
                println!("cargo::rustc-link-lib=framework={framework}");
            }
        }
        "windows" if windows_vp8 => {
            let lib_dir = std::env::var("VPX_LIB_DIR").unwrap_or_else(|_| {
                panic!(
                    "feature `windows-vp8` needs VPX_LIB_DIR (the lib directory of vcpkg's \
                     libvpx:x64-windows-static-md) and VPX_VERSION={WINDOWS_BINDINGS_VERSION}"
                )
            });
            let version = std::env::var("VPX_VERSION").unwrap_or_default();
            if version != WINDOWS_BINDINGS_VERSION {
                panic!(
                    "VPX_VERSION is {version:?} but the Windows libvpx bindings were generated from \
                     {WINDOWS_BINDINGS_VERSION}; regenerate them (WORKSTREAM-G3.md) or use that libvpx"
                );
            }
            let lib = std::path::Path::new(&lib_dir).join("vpx.lib");
            if !lib.is_file() {
                panic!("{} not found (VPX_LIB_DIR)", lib.display());
            }
            println!("cargo::rerun-if-changed={}", lib.display());
            println!("cargo::rustc-link-search=native={lib_dir}");
            println!("cargo::rustc-link-lib=static=vpx");
            println!("cargo::rustc-cfg=vp8_codec");
            println!("cargo::rustc-cfg=video_rtp");
        }
        _ => {}
    }
}
