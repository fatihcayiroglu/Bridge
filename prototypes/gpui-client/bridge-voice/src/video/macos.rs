//! The camera and the screen of a Mac. The part that talks to the system is macos.m; the system's
//! own indicator shows that something is captured for as long as it is.

use std::{
    ffi::{CStr, CString, c_char, c_int, c_void},
    time::{Duration, Instant},
};

use super::{I420Frame, VideoSource};

type Found =
    extern "C" fn(*mut c_void, c_int, u32, c_int, *const c_char, *const c_char, c_int, c_int);
type Camera = extern "C" fn(*mut c_void, *const c_char, *const c_char);
type Picture = extern "C" fn(*mut c_void, c_int, c_int, *const u8, usize, *const u8, usize);

unsafe extern "C" {
    safe fn bridge_screen_allowed() -> c_int;
    safe fn bridge_screen_ask() -> c_int;
    fn bridge_screens(to: *mut c_void, tell: Found, out: *mut c_char, room: usize) -> c_int;
    fn bridge_screen_open(
        wish: *const RawWish,
        width: *mut c_int,
        height: *mut c_int,
        out: *mut c_char,
        room: usize,
    ) -> *mut c_void;
    fn bridge_screen_stills(
        wishes: *const RawWish,
        count: c_int,
        to: *mut c_void,
        tell: Picture,
    ) -> c_int;
    fn bridge_icon(pid: c_int, side: c_int, out: *mut u8) -> c_int;
    safe fn bridge_camera_allowed() -> c_int;
    safe fn bridge_camera_ask();
    fn bridge_cameras(to: *mut c_void, tell: Camera);
    fn bridge_camera_open(
        id: *const c_char,
        most_high: c_int,
        fps: c_int,
        out: *mut c_char,
        room: usize,
    ) -> *mut c_void;
    fn bridge_source_next(
        of: *mut c_void,
        milliseconds: c_int,
        to: *mut c_void,
        tell: Picture,
    ) -> c_int;
    fn bridge_source_close(of: *mut c_void);
}

/// The error for a screen, window or camera that is not there any more.
pub const GONE: &str = "gone";
/// How long there is waited for the first picture of a source.
const FIRST: Duration = Duration::from_secs(5);
/// A screen on which nothing moves is shown again this often, for who comes later.
const STILL: Duration = Duration::from_millis(500);

/// `bridge_wish` in macos.m.
#[repr(C)]
struct RawWish {
    kind: c_int,
    id: u32,
    most_wide: c_int,
    most_high: c_int,
    fps: c_int,
    x: f64,
    y: f64,
    wide: f64,
    high: f64,
    without_us: c_int,
    without_notices: c_int,
}

/// What is wanted of the screen.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Wish {
    pub which: Which,
    /// Not larger than this; the shape is kept, and nothing is made larger than it is.
    pub most: (u32, u32),
    pub fps: u32,
    /// Only this part of a display: from the left, from the top, how wide, how high, from 0 to 1.
    pub part: Option<[f64; 4]>,
    /// Of a display: leave out the windows of this program, and the notes the system shows.
    pub without_us: bool,
    pub without_notices: bool,
}

impl Wish {
    pub fn new(which: Which, most: (u32, u32), fps: u32) -> Self {
        Self {
            which,
            most,
            fps: fps.max(1),
            part: None,
            without_us: false,
            without_notices: false,
        }
    }

    fn raw(&self) -> RawWish {
        let (kind, id) = match self.which {
            Which::Display(id) => (0, id),
            Which::Window(id) => (1, id),
            Which::App(pid) => (2, pid as u32),
        };
        let [x, y, wide, high] = self.part.unwrap_or_default();
        RawWish {
            kind,
            id,
            most_wide: self.most.0.max(2) as c_int,
            most_high: self.most.1.max(2) as c_int,
            fps: self.fps.max(1) as c_int,
            x,
            y,
            wide,
            high,
            without_us: self.without_us.into(),
            without_notices: self.without_notices.into(),
        }
    }
}

/// What can be shown: a whole screen or one window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Screen {
    pub which: Which,
    /// Of a window: its title and the program. Of a screen: empty.
    pub title: String,
    pub program: String,
    /// The process of that program; of a screen 0.
    pub pid: i32,
    pub size: (u32, u32),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Which {
    Display(u32),
    Window(u32),
    /// All windows of one program, on the display where one of them is.
    App(i32),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CameraDevice {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Allowed {
    Yes,
    No,
    /// The system was not asked yet; [`ask_camera`] does.
    NotAsked,
    /// Started from somewhere the system does not let ask.
    CannotAsk,
}

/// Room for what the system says went wrong.
struct Words([c_char; 256]);

impl Words {
    fn new() -> Self {
        Self([0; 256])
    }
    fn read(&self) -> String {
        // SAFETY: zeroed at first, and the other side writes with strlcpy, so it ends in it.
        unsafe { CStr::from_ptr(self.0.as_ptr()) }
            .to_string_lossy()
            .into_owned()
    }
}

/// SAFETY: `text` is null or a C string that lives through the call.
unsafe fn string(text: *const c_char) -> String {
    if text.is_null() {
        return String::new();
    }
    // SAFETY: as above.
    unsafe { CStr::from_ptr(text) }
        .to_string_lossy()
        .into_owned()
}

/// Whether this program may see the screen. Asking changes nothing.
pub fn screen_allowed() -> bool {
    bridge_screen_allowed() != 0
}

/// Lets the system ask whether this program may see the screen. It asks only once ever.
pub fn ask_screen() -> bool {
    bridge_screen_ask() != 0
}

pub fn camera_allowed() -> Allowed {
    match bridge_camera_allowed() {
        1 => Allowed::Yes,
        2 => Allowed::NotAsked,
        3 => Allowed::CannotAsk,
        _ => Allowed::No,
    }
}

pub fn ask_camera() {
    bridge_camera_ask();
}

/// The screens and windows there are. Without permission the system asks for it or says no.
pub fn list_screens() -> Result<Vec<Screen>, String> {
    extern "C" fn found(
        to: *mut c_void,
        window: c_int,
        id: u32,
        pid: c_int,
        title: *const c_char,
        program: *const c_char,
        width: c_int,
        height: c_int,
    ) {
        // SAFETY: `to` is the list below, which nobody else holds while it is filled.
        let list = unsafe { &mut *to.cast::<Vec<Screen>>() };
        list.push(Screen {
            which: match window {
                0 => Which::Display(id),
                _ => Which::Window(id),
            },
            // SAFETY: both live through this call.
            title: unsafe { string(title) },
            program: unsafe { string(program) },
            pid,
            size: (width.max(0) as u32, height.max(0) as u32),
        });
    }
    let (mut list, mut wrong) = (Vec::<Screen>::new(), Words::new());
    // SAFETY: `list` and `wrong` outlive the call, which tells of everything before it returns.
    let done = unsafe {
        bridge_screens(
            (&raw mut list).cast(),
            found,
            wrong.0.as_mut_ptr(),
            wrong.0.len(),
        )
    };
    if done == 0 {
        Ok(list)
    } else {
        Err(wrong.read())
    }
}

/// One small picture of each of these as it is now, in their order; `None` where none could be
/// taken. Nothing at all where the system cannot do it (before macOS 14).
pub fn stills(wishes: &[Wish]) -> Option<Vec<Option<I420Frame>>> {
    let raw: Vec<_> = wishes.iter().map(Wish::raw).collect();
    let mut out: Vec<Option<I420Frame>> = Vec::with_capacity(raw.len());
    // SAFETY: `raw` and `out` outlive the call, which tells of everything before it returns.
    let given = unsafe {
        bridge_screen_stills(
            raw.as_ptr(),
            raw.len() as c_int,
            (&raw mut out).cast(),
            push,
        )
    };
    (given >= 0).then_some(out)
}

/// The sign of a program, `side` × `side`, blue, green, red, opacity.
pub fn icon(pid: i32, side: u32) -> Option<Vec<u8>> {
    let mut out = vec![0; (side * side * 4) as usize];
    // SAFETY: `out` has room for as many pixels as are said.
    let there = unsafe { bridge_icon(pid, side as c_int, out.as_mut_ptr()) } != 0;
    // The system gives colours multiplied by their opacity.
    for pixel in out.as_chunks_mut::<4>().0 {
        let opacity = u32::from(pixel[3]);
        if opacity > 0 && opacity < 255 {
            for colour in &mut pixel[..3] {
                *colour = (u32::from(*colour) * 255 / opacity).min(255) as u8;
            }
        }
    }
    there.then_some(out)
}

/// The cameras there are. This needs no permission.
pub fn list_cameras() -> Vec<CameraDevice> {
    extern "C" fn found(to: *mut c_void, id: *const c_char, name: *const c_char) {
        // SAFETY: as in `list_screens`.
        let list = unsafe { &mut *to.cast::<Vec<CameraDevice>>() };
        list.push(CameraDevice {
            // SAFETY: both live through this call.
            id: unsafe { string(id) },
            name: unsafe { string(name) },
        });
    }
    let mut list = Vec::new();
    // SAFETY: as in `list_screens`.
    unsafe { bridge_cameras((&raw mut list).cast(), found) };
    list
}

/// A camera or a screen that is being captured. Dropping it stops that.
pub struct MacSource {
    handle: *mut c_void,
    fps: u32,
    size: (u32, u32),
    /// A screen says nothing while nothing on it changes; a camera always has something to say.
    screen: bool,
    last: Option<I420Frame>,
    due: Option<Instant>,
}

// SAFETY: the object behind it guards what it shares with the threads of the system by a lock of
// its own, and is used here from one thread at a time.
unsafe impl Send for MacSource {}

impl MacSource {
    pub fn screen(wish: &Wish) -> Result<Self, String> {
        let (mut width, mut height, mut wrong) = (0, 0, Words::new());
        // SAFETY: everything pointed to outlives the call.
        let handle = unsafe {
            bridge_screen_open(
                &wish.raw(),
                &mut width,
                &mut height,
                wrong.0.as_mut_ptr(),
                wrong.0.len(),
            )
        };
        let size = (width as u32, height as u32);
        Self::begin(handle, wrong, wish.fps.max(1), size, true)
    }

    /// The camera with this id, or the one the system prefers.
    pub fn camera(id: Option<&str>, most_high: u32, fps: u32) -> Result<Self, String> {
        let id = id.map(CString::new).transpose();
        let id = id.map_err(|error| error.to_string())?;
        let (mut wrong, fps) = (Words::new(), fps.max(1));
        // SAFETY: everything pointed to outlives the call.
        let handle = unsafe {
            bridge_camera_open(
                id.as_ref().map_or(std::ptr::null(), |id| id.as_ptr()),
                most_high as c_int,
                fps as c_int,
                wrong.0.as_mut_ptr(),
                wrong.0.len(),
            )
        };
        Self::begin(handle, wrong, fps, (0, 0), false)
    }

    fn begin(
        handle: *mut c_void,
        wrong: Words,
        fps: u32,
        size: (u32, u32),
        screen: bool,
    ) -> Result<Self, String> {
        if handle.is_null() {
            return Err(wrong.read());
        }
        let mut source = Self {
            handle,
            fps,
            size,
            screen,
            last: None,
            due: None,
        };
        // The first picture says how large they are, and that there are any.
        let first = source.wait(FIRST).ok().flatten().ok_or("no picture")?;
        source.size = (first.width, first.height);
        source.last = Some(first);
        Ok(source)
    }

    /// `Err`: it has ended.
    fn wait(&mut self, longest: Duration) -> Result<Option<I420Frame>, ()> {
        let mut out: Option<I420Frame> = None;
        let longest = longest.as_millis() as c_int;
        // SAFETY: `handle` lives until the drop, `out` through the call.
        let came = unsafe { bridge_source_next(self.handle, longest, (&raw mut out).cast(), take) };
        if came < 0 { Err(()) } else { Ok(out) }
    }
}

/// SAFETY: the planes, where they are not null, have `height` and half as many rows of these lengths.
unsafe fn frame(
    (width, height): (c_int, c_int),
    (y, y_row): (*const u8, usize),
    (uv, uv_row): (*const u8, usize),
) -> Option<I420Frame> {
    if width < 2 || height < 2 || y.is_null() || uv.is_null() {
        return None;
    }
    let rows = height as usize;
    // SAFETY: as above.
    let (y, uv) = unsafe {
        (
            std::slice::from_raw_parts(y, y_row * rows),
            std::slice::from_raw_parts(uv, uv_row * (rows / 2)),
        )
    };
    let (width, height, now) = (width as u32, height as u32, Instant::now());
    Some(I420Frame::from_nv12_planes(
        width, height, y, y_row, uv, uv_row, now,
    ))
}

extern "C" fn take(
    to: *mut c_void,
    width: c_int,
    height: c_int,
    y: *const u8,
    y_row: usize,
    uv: *const u8,
    uv_row: usize,
) {
    // SAFETY: `to` is the place in `wait`; the picture is locked during this call.
    unsafe { *to.cast::<Option<I420Frame>>() = frame((width, height), (y, y_row), (uv, uv_row)) };
}

extern "C" fn push(
    to: *mut c_void,
    width: c_int,
    height: c_int,
    y: *const u8,
    y_row: usize,
    uv: *const u8,
    uv_row: usize,
) {
    // SAFETY: `to` is the list in `stills`; the picture is locked during this call.
    unsafe {
        let list = &mut *to.cast::<Vec<Option<I420Frame>>>();
        list.push(frame((width, height), (y, y_row), (uv, uv_row)));
    }
}

impl VideoSource for MacSource {
    fn next_frame(&mut self) -> Option<I420Frame> {
        // Not faster than wanted: what came between is replaced by what is newer. The system keeps
        // the pace of a screen itself; waiting here as well would leave out every other picture.
        if !self.screen {
            let now = Instant::now();
            let due = self.due.unwrap_or(now);
            if due > now {
                std::thread::sleep(due - now);
            }
            self.due = Some(due.max(now) + Duration::from_secs(1) / self.fps);
        }
        let longest = if self.screen { STILL } else { FIRST };
        match self.wait(longest) {
            Err(()) => None,
            Ok(Some(frame)) => {
                self.last = Some(frame.clone());
                Some(frame)
            }
            // A camera that says nothing for so long has gone.
            Ok(None) if !self.screen => None,
            Ok(None) => {
                let mut again = self.last.clone()?;
                again.captured = Instant::now();
                Some(again)
            }
        }
    }

    fn fps(&self) -> u32 {
        self.fps
    }

    fn size(&self) -> (u32, u32) {
        self.size
    }
}

impl Drop for MacSource {
    fn drop(&mut self) {
        // SAFETY: made by one of the two above and closed only here.
        unsafe { bridge_source_close(self.handle) };
    }
}
