//! The Rust game core for web clients, without a binding generator.
//!
//! JavaScript asks for room with [`input`], writes `{"game": id, "view": view}` there as
//! UTF-8 JSON, calls [`scene`] and reads [`output_len`] bytes at [`output`]: the same
//! object the TypeScript scene builders return, plus `reach`. `web/scenes.mjs` does this.
//! The module imports nothing, so it can only compute: no network, clock or storage.

use std::cell::RefCell;

use bridge_game_core::{games::View, scene::Shape};
use serde_json::{Value, json};

/// Views are a few kilobytes; nothing near this size comes from a game server.
pub const MAX_INPUT: usize = 1 << 20;

thread_local! {
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Room for `len` bytes of input, or null when that is too much.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn input(len: usize) -> *mut u8 {
    if len > MAX_INPUT {
        return std::ptr::null_mut();
    }
    INPUT.with_borrow_mut(|input| {
        input.clear();
        input.resize(len, 0);
        input.as_mut_ptr()
    })
}

/// Reads the input and makes the picture. 1 when there is one, 0 when the input is not a
/// view of a known game; there is no output then.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn scene() -> u32 {
    let picture = INPUT.with_borrow(|input| picture(input));
    let ok = picture.is_some();
    OUTPUT.set(picture.unwrap_or_default());
    u32::from(ok)
}

/// Where the last picture is. Valid until the next call of [`input`] or [`scene`].
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn output() -> *const u8 {
    OUTPUT.with_borrow(|output| output.as_ptr())
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn output_len() -> usize {
    OUTPUT.with_borrow(Vec::len)
}

/// The picture for `{"game", "view"}` as JSON.
pub fn picture(input: &[u8]) -> Option<Vec<u8>> {
    let message: Value = serde_json::from_slice(input).ok()?;
    let view = View::from_wire(message["game"].as_str()?, &message["view"]).ok()?;
    let scene = view.scene();
    let xyz = |[x, y, z]: [f64; 3]| json!({ "x": x, "y": y, "z": z });
    let prims = scene.prims.iter().map(|p| {
        let shape = match p.shape {
            Shape::Box => "box",
            Shape::Ball => "ball",
            Shape::Cyl => "cyl",
        };
        let mut prim = json!({ "s": shape, "p": p.p, "d": p.d, "c": p.c, "r": p.r });
        // Only a block that tips has a tilt, as in the TypeScript scenes.
        if p.t != 0.0 {
            prim["t"] = json!(p.t);
        }
        prim
    });
    let scene = json!({
        "prims": prims.collect::<Vec<_>>(),
        "focus": xyz(scene.focus),
        "zoom": scene.zoom,
        "hud": scene.hud,
        "reach": view.within_reach().map(|target| target.as_str()),
    });
    serde_json::to_vec(&scene).ok()
}
