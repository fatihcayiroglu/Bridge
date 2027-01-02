//! The C door of [`Rules`] for WebAssembly, without a binding generator, as in bridge-game-wasm.
//!
//! The host asks for room with [`rules_input`], writes UTF-8 there and calls one function; JSON
//! answers are read at [`rules_output`] for [`rules_output_len`] bytes. The module imports nothing, so it
//! can only compute: no network, clock, randomness or storage of its own. Seeds come from
//! the host.
//!
//! Every name starts with `rules_`, so none stands for a function of the C library.
//!
//! | call | input | answer |
//! |---|---|---|
//! | `create(seed)` | `{"game", "players"}` | handle (> 0), or 0 and the code in output |
//! | `check()` | `{"game", "input"}` | 1 when it is an input of that game |
//! | `apply(h)` | `{"player", "input"}` | 0 done, 1 refused (code in output), 2 not an input of this game |
//! | `tick(h, dt)` | – | – |
//! | `remove(h)` | player id | – |
//! | `view(h)` | viewer id | 1 and the view, 0 for no such game |
//! | `result(h)` | – | 1 and the result, 0 for no such game |
//! | `free(h)` | – | – |

use std::cell::RefCell;

use serde_json::Value;

use crate::Rules;

/// Inputs and ids are small; nothing near this comes from a server.
pub const MAX_INPUT: usize = 1 << 16;
/// More than any node hosts at once; a leak is refused rather than grown without end.
pub const MAX_GAMES: usize = 4096;

thread_local! {
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static GAMES: RefCell<Vec<Option<Rules>>> = const { RefCell::new(Vec::new()) };
}

fn answer(bytes: impl Into<Vec<u8>>) {
    OUTPUT.set(bytes.into());
}

fn read<T>(f: impl FnOnce(&[u8]) -> T) -> T {
    INPUT.with_borrow(|input| f(input))
}

fn with_game<T>(handle: u32, f: impl FnOnce(&mut Rules) -> T) -> Option<T> {
    let index = usize::try_from(handle).ok()?.checked_sub(1)?;
    GAMES.with_borrow_mut(|games| games.get_mut(index)?.as_mut().map(f))
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn rules_input(len: usize) -> *mut u8 {
    if len > MAX_INPUT {
        return std::ptr::null_mut();
    }
    INPUT.with_borrow_mut(|input| {
        input.clear();
        input.resize(len, 0);
        input.as_mut_ptr()
    })
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn rules_output() -> *const u8 {
    OUTPUT.with_borrow(|output| output.as_ptr())
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn rules_output_len() -> usize {
    OUTPUT.with_borrow(Vec::len)
}

/// A new game; the handle is its place among the games plus one.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn rules_create(seed: u32) -> u32 {
    let made = read(|bytes| -> Result<Rules, &'static str> {
        let v: Value = serde_json::from_slice(bytes).map_err(|_| "bad_request")?;
        let game = v["game"].as_str().ok_or("bad_request")?;
        let players: Vec<&str> = v["players"]
            .as_array()
            .ok_or("bad_request")?
            .iter()
            .map(|p| p.as_str().ok_or("bad_request"))
            .collect::<Result<_, _>>()?;
        let setup = v.get("setup").filter(|s| !s.is_null());
        Rules::with_setup(game, &players, seed, setup)
    });
    match made {
        Err(code) => {
            answer(code);
            0
        }
        Ok(rules) => GAMES.with_borrow_mut(|games| {
            let free = games.iter().position(Option::is_none);
            let index = match free {
                Some(i) => i,
                None if games.len() < MAX_GAMES => {
                    games.push(None);
                    games.len() - 1
                }
                None => {
                    answer("too_many_games");
                    return 0;
                }
            };
            games[index] = Some(rules);
            answer(Vec::new());
            u32::try_from(index + 1).unwrap_or(0)
        }),
    }
}

/// 1 when `{"game", "input"}` holds an input of that game, read as strictly as its `parseInput`.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn rules_check() -> u32 {
    let ok = read(|bytes| {
        serde_json::from_slice::<Value>(bytes)
            .ok()
            .and_then(|v| crate::parse_input(v["game"].as_str()?, &v["input"]))
            .is_some()
    });
    u32::from(ok)
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn rules_apply(handle: u32) -> u32 {
    let Ok(v) = read(|bytes| serde_json::from_slice::<Value>(bytes)) else {
        answer(Vec::new());
        return 2;
    };
    let Some(player) = v["player"].as_str() else {
        answer(Vec::new());
        return 2;
    };
    let done = with_game(handle, |rules| rules.apply(player, &v["input"]));
    match done {
        Some(Ok(())) => {
            answer(Vec::new());
            0
        }
        Some(Err(Some(code))) => {
            answer(code);
            1
        }
        Some(Err(None)) => {
            answer(Vec::new());
            2
        }
        None => {
            answer("no_such_game");
            1
        }
    }
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn rules_tick(handle: u32, dt: f64) {
    if dt.is_finite() && dt > 0.0 {
        with_game(handle, |rules| rules.tick(dt));
    }
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn rules_remove(handle: u32) {
    let player = read(|bytes| String::from_utf8_lossy(bytes).into_owned());
    with_game(handle, |rules| rules.remove(&player));
}

fn json_answer(value: Option<Value>) -> u32 {
    match value {
        Some(v) => {
            answer(serde_json::to_vec(&v).unwrap_or_default());
            1
        }
        None => {
            answer(Vec::new());
            0
        }
    }
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn rules_view(handle: u32) -> u32 {
    let viewer = read(|bytes| String::from_utf8_lossy(bytes).into_owned());
    json_answer(with_game(handle, |rules| rules.view(&viewer)))
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn rules_result(handle: u32) -> u32 {
    json_answer(with_game(handle, |rules| rules.result()))
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn rules_free(handle: u32) {
    if let Some(index) = usize::try_from(handle).ok().and_then(|h| h.checked_sub(1)) {
        GAMES.with_borrow_mut(|games| {
            if let Some(slot) = games.get_mut(index) {
                *slot = None;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(s: &str) {
        let at = rules_input(s.len());
        assert!(!at.is_null());
        INPUT.with_borrow_mut(|i| i.copy_from_slice(s.as_bytes()));
    }

    fn out() -> String {
        OUTPUT.with_borrow(|o| String::from_utf8(o.clone()).unwrap())
    }

    #[test]
    fn a_game_through_the_door() {
        put(r#"{"game":"tower-chaos","players":["aaaa","bbbb"]}"#);
        let h = rules_create(42);
        assert!(h > 0, "{}", out());
        put(r#"{"player":"zzzz","input":{"kind":"drop"}}"#);
        assert_eq!(rules_apply(h), 1);
        put(r#"{"game":"tower-chaos","input":{"kind":"drop"}}"#);
        assert_eq!(rules_check(), 1);
        put(r#"{"game":"tower-chaos","input":{"kind":"lift"}}"#);
        assert_eq!(rules_check(), 0);
        put(r#"{"player":"aaaa","input":{"kind":"lift"}}"#);
        assert_eq!(rules_apply(h), 2);
        rules_tick(h, 0.05);
        rules_tick(h, f64::NAN);
        put("aaaa");
        assert_eq!(rules_view(h), 1);
        assert!(out().contains("\"viewer\":\"aaaa\""));
        assert_eq!(rules_result(h), 1);
        rules_free(h);
        assert_eq!(rules_result(h), 0);
        put(r#"{"game":"nothing","players":["aaaa","bbbb"]}"#);
        assert_eq!(rules_create(1), 0);
        assert_eq!(out(), "unknown_game");
        assert!(rules_input(MAX_INPUT + 1).is_null());
    }
}
