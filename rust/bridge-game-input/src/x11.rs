//! X11: XTEST injection, with the owner of a window taken from the X server (X-Resource), not from
//! the `_NET_WM_PID` property, which a window sets itself.
//!
//! In a Wayland session this reaches the games that run through XWayland, and only those. The
//! compositor takes the X focus away while a Wayland window or the lock screen has the keyboard, so
//! the check before each event holds there too: such a window is "no game in front". A game that is
//! itself a Wayland window can never be a target, because no protocol tells which process has the
//! keyboard. Bridge's own window is one as well, so a host who comes back to it ends control instead
//! of pausing it. `tests/wayland.rs` runs this against a real compositor.

use bridge_controller_pass::{GameTarget, MouseButton};
use x11rb::{
    connection::Connection,
    errors::ReplyError,
    protocol::{
        res::{ClientIdMask, ClientIdSpec, ConnectionExt as _},
        xproto::{
            BUTTON_PRESS_EVENT, BUTTON_RELEASE_EVENT, ConnectionExt as _, KEY_PRESS_EVENT,
            KEY_RELEASE_EVENT, KeyButMask, MOTION_NOTIFY_EVENT, Window,
        },
        xtest::ConnectionExt as _,
    },
    rust_connection::RustConnection,
};

use crate::{Backend, Control, Event};

pub struct X11 {
    conn: RustConnection,
    root: Window,
    /// The X server is one window system inside another (XWayland).
    nested: bool,
}

impl std::fmt::Debug for X11 {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("X11")
    }
}

/// The window with the keyboard.
struct Front {
    process_id: u32,
    /// The outermost window of that process.
    client: Window,
    /// The child of the root window that contains it (the window manager's frame, or itself).
    top_level: Window,
}

fn text(e: impl std::fmt::Display) -> String {
    format!("X11: {e}")
}

/// A window can disappear between two requests: that is "no window", not a failure.
fn gone<T>(reply: Result<T, ReplyError>) -> Result<Option<T>, String> {
    match reply {
        Ok(v) => Ok(Some(v)),
        Err(ReplyError::X11Error(_)) => Ok(None),
        Err(e) => Err(text(e)),
    }
}

/// Reads who a process is. `None` if it is gone or belongs to someone else.
fn identify(process_id: u32) -> Option<GameTarget> {
    let stat = std::fs::read_to_string(format!("/proc/{process_id}/stat")).ok()?;
    // Field 22, start time in ticks since boot. The name in field 2 may contain anything, even ')'.
    let started = stat.rsplit_once(") ")?.1.split(' ').nth(19)?.to_owned();
    let path = std::fs::read_link(format!("/proc/{process_id}/exe")).ok()?;
    Some(GameTarget {
        process_id: process_id.into(),
        process_started: started,
        executable_path: path.to_str()?.to_owned(),
    })
}

pub(crate) fn wayland_session() -> bool {
    std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty())
        || std::env::var("XDG_SESSION_TYPE").is_ok_and(|v| v == "wayland")
}

impl X11 {
    pub fn open() -> Result<Self, String> {
        if !wayland_session() {
            return Self::connect(None);
        }
        let inside = Self::connect(None);
        inside
            .map(|x11| Self {
                nested: true,
                ..x11
            })
            .map_err(|e| {
                format!(
                    "In a Wayland session Controller Pass needs XWayland, which is not there: {e}"
                )
            })
    }

    /// Connects to one display, for tests.
    #[doc(hidden)]
    pub fn connect(display: Option<&str>) -> Result<Self, String> {
        let (conn, screen) = x11rb::connect(display).map_err(text)?;
        let root = conn.setup().roots.get(screen).ok_or("X11: no screen")?.root;
        conn.xtest_get_version(2, 2)
            .map_err(text)?
            .reply()
            .map_err(text)?;
        let res = conn.res_query_version(1, 2).map_err(text)?;
        let res = res.reply().map_err(text)?;
        if (res.server_major, res.server_minor) < (1, 2) {
            return Err("X11: the server cannot identify window owners".into());
        }
        Ok(Self {
            conn,
            root,
            nested: false,
        })
    }

    fn owner(&self, window: Window) -> Result<Option<u32>, String> {
        let spec = ClientIdSpec {
            client: window,
            mask: ClientIdMask::LOCAL_CLIENT_PID,
        };
        let reply = self.conn.res_query_client_ids(&[spec]).map_err(text)?;
        Ok(gone(reply.reply())?
            .and_then(|r| r.ids.first()?.value.first().copied())
            .filter(|pid| *pid > 0))
    }

    /// `window` and its parents, up to but not including the root.
    fn ancestry(&self, window: Window) -> Result<Vec<Window>, String> {
        let mut chain = vec![window];
        // Real window trees are a few levels deep.
        while chain.len() < 64 {
            let last = chain[chain.len() - 1];
            let tree = self.conn.query_tree(last).map_err(text)?;
            match gone(tree.reply())? {
                Some(t) if t.parent == self.root => return Ok(chain),
                Some(t) if t.parent != x11rb::NONE => chain.push(t.parent),
                _ => break,
            }
        }
        Ok(Vec::new())
    }

    fn front(&self) -> Result<Option<Front>, String> {
        let focus = self.conn.get_input_focus().map_err(text)?;
        let focus = focus.reply().map_err(text)?.focus;
        // 0: nobody; 1 (PointerRoot): whatever is under the pointer.
        if focus <= 1 || focus == self.root {
            return Ok(None);
        }
        let chain = self.ancestry(focus)?;
        let (Some(&top_level), Some(process_id)) = (chain.last(), self.owner(focus)?) else {
            return Ok(None);
        };
        let mut client = focus;
        for &window in &chain {
            if self.owner(window)? == Some(process_id) {
                client = window;
            }
        }
        Ok(Some(Front {
            process_id,
            client,
            top_level,
        }))
    }

    /// The top-level window that input at this position of the root window would reach.
    fn top_level_at(&self, x: i16, y: i16) -> Result<Window, String> {
        let at = self
            .conn
            .translate_coordinates(self.root, self.root, x, y)
            .map_err(text)?;
        Ok(at.reply().map_err(text)?.child)
    }

    /// Position and size of a window relative to the root.
    fn area(&self, window: Window) -> Result<Option<(i32, i32, i32, i32)>, String> {
        let size = self.conn.get_geometry(window).map_err(text)?;
        let place = self
            .conn
            .translate_coordinates(window, self.root, 0, 0)
            .map_err(text)?;
        let (Some(size), Some(place)) = (gone(size.reply())?, gone(place.reply())?) else {
            return Ok(None);
        };
        Ok(Some((
            place.dst_x.into(),
            place.dst_y.into(),
            size.width.into(),
            size.height.into(),
        )))
    }

    /// The front window, unless another program covers its centre. A screen locker takes the
    /// keyboard with a grab and leaves the focus where it was, so focus alone is not enough.
    fn uncovered_front(&self) -> Result<Option<Front>, String> {
        let Some(front) = self.front()? else {
            return Ok(None);
        };
        let Some((x, y, w, h)) = self.area(front.client)? else {
            return Ok(None);
        };
        let (Ok(cx), Ok(cy)) = (i16::try_from(x + w / 2), i16::try_from(y + h / 2)) else {
            return Ok(None);
        };
        let top = self.top_level_at(cx, cy)?;
        let visible = top != x11rb::NONE
            && (top == front.top_level || self.owner(top)? == Some(front.process_id));
        Ok(visible.then_some(front))
    }
}

/// Tells whether Ctrl+Alt+S is down now, wherever the keyboard focus is. It asks for the key state
/// instead of grabbing the keys: a grab fails if another program has one, and does nothing while a
/// game grabs the whole keyboard.
#[derive(Debug)]
pub(crate) struct StopChord {
    x11: X11,
    /// Key codes that type "s" in the current layout.
    keys: Vec<u8>,
}

impl StopChord {
    pub(crate) fn new(x11: X11) -> Result<Self, String> {
        const S: u32 = 0x73;
        let (min, max) = (x11.conn.setup().min_keycode, x11.conn.setup().max_keycode);
        let map = x11.conn.get_keyboard_mapping(min, max - min + 1);
        let map = map.map_err(text)?.reply().map_err(text)?;
        let per_key = usize::from(map.keysyms_per_keycode).max(1);
        let keys: Vec<u8> = (min..=max)
            .zip(map.keysyms.chunks(per_key))
            .filter(|(_, symbols)| symbols.contains(&S))
            .map(|(code, _)| code)
            .collect();
        if keys.is_empty() {
            return Err("X11: the keyboard has no S key".into());
        }
        Ok(Self { x11, keys })
    }

    pub(crate) fn held(&mut self) -> Result<bool, String> {
        let down = self.x11.conn.query_keymap().map_err(text)?;
        let down = down.reply().map_err(text)?.keys;
        let is_down = |code: u8| down[usize::from(code / 8)] & (1 << (code % 8)) != 0;
        if !self.keys.iter().any(|code| is_down(*code)) {
            return Ok(false);
        }
        let pointer = self.x11.conn.query_pointer(self.x11.root).map_err(text)?;
        let mask = u16::from(pointer.reply().map_err(text)?.mask);
        let chord = u16::from(KeyButMask::CONTROL | KeyButMask::MOD1);
        Ok(mask & chord == chord)
    }
}

impl Backend for X11 {
    fn foreground(&mut self) -> Result<Option<GameTarget>, String> {
        let front = self.uncovered_front()?;
        Ok(front
            .map(|f| f.process_id)
            .filter(|pid| *pid != std::process::id())
            .and_then(identify))
    }

    fn bridge_in_front(&mut self) -> Result<bool, String> {
        Ok(self
            .front()?
            .is_some_and(|f| f.process_id == std::process::id()))
    }

    fn host_modifier_held(&mut self) -> Result<bool, String> {
        let pointer = self.conn.query_pointer(self.root).map_err(text)?;
        let mask = u16::from(pointer.reply().map_err(text)?.mask);
        // Control, Alt (Mod1) and Super (Mod4).
        let system = KeyButMask::CONTROL | KeyButMask::MOD1 | KeyButMask::MOD4;
        Ok(mask & u16::from(system) != 0)
    }

    fn pointer_on(&mut self, process_id: i64) -> Result<bool, String> {
        let Some(front) = self.front()? else {
            return Ok(false);
        };
        if i64::from(front.process_id) != process_id {
            return Ok(false);
        }
        let pointer = self.conn.query_pointer(self.root).map_err(text)?;
        let pointer = pointer.reply().map_err(text)?;
        let top = self.top_level_at(pointer.root_x, pointer.root_y)?;
        // XWayland keeps the last position while the pointer is over a Wayland window, but reports
        // that it is over none of its own.
        if top == x11rb::NONE || (self.nested && pointer.child != top) {
            return Ok(false);
        }
        // The game's own menu or second window.
        if self.owner(top)? == Some(front.process_id) {
            return Ok(true);
        }
        // Inside the game, not on the frame that the window manager draws around it.
        let Some((x, y, w, h)) = self.area(front.client)? else {
            return Ok(false);
        };
        let (px, py) = (i32::from(pointer.root_x), i32::from(pointer.root_y));
        Ok(top == front.top_level && (x..x + w).contains(&px) && (y..y + h).contains(&py))
    }

    fn send(&mut self, event: Event) -> Result<(), String> {
        let (kind, detail, x, y) = match event {
            Event::Set {
                control: Control::Key(key),
                pressed,
            } => (
                if pressed {
                    KEY_PRESS_EVENT
                } else {
                    KEY_RELEASE_EVENT
                },
                key.evdev + 8,
                0,
                0,
            ),
            Event::Set {
                control: Control::Button(button),
                pressed,
            } => (
                if pressed {
                    BUTTON_PRESS_EVENT
                } else {
                    BUTTON_RELEASE_EVENT
                },
                match button {
                    MouseButton::Left => 1,
                    MouseButton::Middle => 2,
                    MouseButton::Right => 3,
                },
                0,
                0,
            ),
            Event::Move { dx, dy } => (
                MOTION_NOTIFY_EVENT,
                1, // relative
                i16::try_from(dx).map_err(text)?,
                i16::try_from(dy).map_err(text)?,
            ),
        };
        self.conn
            .xtest_fake_input(kind, detail, x11rb::CURRENT_TIME, self.root, x, y, 0)
            .map_err(text)?
            .check()
            .map_err(text)
    }
}
