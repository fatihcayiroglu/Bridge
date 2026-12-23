//! Controller Pass on the host: puts approved input into the approved game, and nowhere else.
//!
//! [`GameHost`] joins the encrypted permission session ([`HostInput`]) to the operating system.
//! For every frame it looks up which process has the keyboard, lets the session decide, and then
//! looks again immediately before injecting, because focus can change in between.
//!
//! The operating system delivers injected input to whatever is in front, so beyond "the game is in
//! front" the [`Injector`] also refuses:
//! - a click while the pointer is outside the game's client area: it would land on another window,
//!   the taskbar or the game's own title bar;
//! - any press while the person at the host holds Ctrl, Alt or the system key: the two would combine
//!   into a system shortcut;
//! - a release of something it does not hold: the host may be holding that key.
//!
//! Every press is recorded before it is sent and released when control pauses or ends, when the game
//! loses the foreground, when the controller falls silent, and on drop. A failed release is an
//! error, stays recorded, and is retried by [`GameHost::tick`].
//!
//! No drivers, no elevation, no anti-cheat evasion. In a Wayland session only games that run through
//! XWayland can be controlled. Where there is no backend [`open_backend`] fails, so control is
//! unavailable rather than unchecked.

#[cfg(target_os = "macos")]
pub mod macos;
pub mod stop;
#[cfg(windows)]
pub mod windows;
#[cfg(target_os = "linux")]
pub mod x11;

use std::{fmt, time::Instant};

use bridge_controller_pass::{
    GameInput, GameTarget, Host, HostEnvironment, MouseButton, Status,
    e2e::{E2eError, HostInput, Received, Refusal},
};

/// A controller that holds something repeats the press at least this often. Repeats are not
/// injected; they show that it is still there.
pub const HOLD_REPEAT_MS: f64 = 500.0;
/// Held input is released after this long without an accepted packet, so a lost connection cannot
/// leave the game running forward. A later repeat presses it again.
pub const HOLD_TIMEOUT_MS: f64 = 1_500.0;

/// A physical key position, the same on every keyboard layout.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Key {
    /// PC scan code (set 1). For keys without the prefix Linux uses the same number.
    pub scan: u8,
    /// Scan code prefix E0.
    pub extended: bool,
    /// Linux input event code; an X11 key code is this plus 8.
    pub evdev: u8,
}

/// The position of a browser `KeyboardEvent.code`; `None` outside the Controller Pass allowlist.
pub fn key_position(code: &str) -> Option<Key> {
    let (scan, extended, evdev) = match code {
        "Escape" => (0x01, false, 1),
        "Digit1" => (0x02, false, 2),
        "Digit2" => (0x03, false, 3),
        "Digit3" => (0x04, false, 4),
        "Digit4" => (0x05, false, 5),
        "Digit5" => (0x06, false, 6),
        "Digit6" => (0x07, false, 7),
        "Digit7" => (0x08, false, 8),
        "Digit8" => (0x09, false, 9),
        "Digit9" => (0x0A, false, 10),
        "Digit0" => (0x0B, false, 11),
        "Backspace" => (0x0E, false, 14),
        "KeyQ" => (0x10, false, 16),
        "KeyW" => (0x11, false, 17),
        "KeyE" => (0x12, false, 18),
        "KeyR" => (0x13, false, 19),
        "KeyT" => (0x14, false, 20),
        "KeyY" => (0x15, false, 21),
        "KeyU" => (0x16, false, 22),
        "KeyI" => (0x17, false, 23),
        "KeyO" => (0x18, false, 24),
        "KeyP" => (0x19, false, 25),
        "Enter" => (0x1C, false, 28),
        "KeyA" => (0x1E, false, 30),
        "KeyS" => (0x1F, false, 31),
        "KeyD" => (0x20, false, 32),
        "KeyF" => (0x21, false, 33),
        "KeyG" => (0x22, false, 34),
        "KeyH" => (0x23, false, 35),
        "KeyJ" => (0x24, false, 36),
        "KeyK" => (0x25, false, 37),
        "KeyL" => (0x26, false, 38),
        "ShiftLeft" => (0x2A, false, 42),
        "KeyZ" => (0x2C, false, 44),
        "KeyX" => (0x2D, false, 45),
        "KeyC" => (0x2E, false, 46),
        "KeyV" => (0x2F, false, 47),
        "KeyB" => (0x30, false, 48),
        "KeyN" => (0x31, false, 49),
        "KeyM" => (0x32, false, 50),
        "ShiftRight" => (0x36, false, 54),
        "Space" => (0x39, false, 57),
        "ArrowUp" => (0x48, true, 103),
        "ArrowLeft" => (0x4B, true, 105),
        "ArrowRight" => (0x4D, true, 106),
        "ArrowDown" => (0x50, true, 108),
        _ => return None,
    };
    Some(Key {
        scan,
        extended,
        evdev,
    })
}

/// Something that can be held down.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Control {
    Key(Key),
    Button(MouseButton),
}

/// One native input event.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Event {
    Set {
        control: Control,
        pressed: bool,
    },
    /// Relative pointer movement.
    Move {
        dx: i32,
        dy: i32,
    },
}

/// `Debug` hides which key or button it is, so a stray log line cannot leak it.
macro_rules! redacted {
    ($($name:ident),*) => {$(
        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(concat!(stringify!($name), "(redacted)"))
            }
        }
    )*};
}
redacted!(Key, Control, Event);

/// The operating system, as the injector needs it.
pub trait Backend {
    /// The process that would receive a key press right now. `None` if there is none, or if it can
    /// never be a target: Bridge itself, the desktop shell, a lock screen or an elevated program.
    fn foreground(&mut self) -> Result<Option<GameTarget>, String>;
    /// Bridge itself has the keyboard.
    fn bridge_in_front(&mut self) -> Result<bool, String>;
    /// Ctrl, Alt or the system key is down. Remote input can press none of them.
    fn host_modifier_held(&mut self) -> Result<bool, String>;
    /// A click now would land inside a client area of this process.
    fn pointer_on(&mut self, process_id: i64) -> Result<bool, String>;
    fn send(&mut self, event: Event) -> Result<(), String>;
}

/// Why an accepted event was not injected. Control continues.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Skip {
    /// Already in that state.
    Unchanged,
    /// The host holds Ctrl, Alt or the system key.
    HostModifier,
    /// The pointer is outside the game.
    PointerOutside,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InjectError {
    /// The approved game is not in front any more.
    TargetLost,
    /// The operating system refused.
    Native(String),
}

/// Injects into one approved process and remembers what it holds.
pub struct Injector<B: Backend> {
    backend: B,
    held: Vec<Control>,
}

impl<B: Backend> fmt::Debug for Injector<B> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Injector")
    }
}

impl<B: Backend> Injector<B> {
    pub fn new(backend: B) -> Self {
        Self {
            backend,
            held: Vec::new(),
        }
    }

    pub fn backend_mut(&mut self) -> &mut B {
        &mut self.backend
    }

    pub fn is_holding(&self) -> bool {
        !self.held.is_empty()
    }

    /// Injects one accepted event if `target` is in front at this instant.
    pub fn inject(
        &mut self,
        target: &GameTarget,
        input: &GameInput,
    ) -> Result<Option<Skip>, InjectError> {
        let event = match input {
            GameInput::Key { code, pressed } => Event::Set {
                control: Control::Key(
                    key_position(code)
                        .ok_or_else(|| InjectError::Native("Key without a position".into()))?,
                ),
                pressed: *pressed,
            },
            GameInput::MouseButton { button, pressed } => Event::Set {
                control: Control::Button(*button),
                pressed: *pressed,
            },
            GameInput::MouseMove { dx, dy } => {
                let step = |v: i64| {
                    i32::try_from(v).map_err(|_| InjectError::Native("Pointer step".into()))
                };
                Event::Move {
                    dx: step(*dx)?,
                    dy: step(*dy)?,
                }
            }
        };
        if let Event::Set { control, pressed } = event {
            if self.held.contains(&control) == pressed {
                return Ok(Some(Skip::Unchanged));
            }
            if !pressed {
                // Always allowed, wherever the focus is.
                return self
                    .release(control)
                    .map_err(InjectError::Native)
                    .map(|()| None);
            }
            if self
                .backend
                .host_modifier_held()
                .map_err(InjectError::Native)?
            {
                return Ok(Some(Skip::HostModifier));
            }
            if matches!(control, Control::Button(_))
                && !self
                    .backend
                    .pointer_on(target.process_id)
                    .map_err(InjectError::Native)?
            {
                return Ok(Some(Skip::PointerOutside));
            }
        }
        // Last of the checks, directly before the event goes out.
        if self
            .backend
            .foreground()
            .map_err(InjectError::Native)?
            .as_ref()
            != Some(target)
        {
            return Err(InjectError::TargetLost);
        }
        if let Event::Set { control, .. } = event {
            // First, so that a press which fails half way is still released.
            self.held.push(control);
        }
        self.backend.send(event).map_err(InjectError::Native)?;
        Ok(None)
    }

    fn release(&mut self, control: Control) -> Result<(), String> {
        self.backend.send(Event::Set {
            control,
            pressed: false,
        })?;
        self.held.retain(|c| *c != control);
        Ok(())
    }

    /// Releases everything. Tries each one even if another fails; failures stay held.
    pub fn release_all(&mut self) -> Result<(), String> {
        let mut failed = None;
        for control in self.held.clone() {
            if let Err(e) = self.release(control) {
                failed.get_or_insert(e);
            }
        }
        failed.map_or(Ok(()), |e| {
            Err(format!("Held input could not be released: {e}"))
        })
    }
}

impl<B: Backend> Drop for Injector<B> {
    fn drop(&mut self) {
        let _ = self.release_all();
    }
}

/// What the permission session needs from this machine.
pub struct NativeHost<B: Backend> {
    started: Instant,
    skew_ms: f64,
    injector: Injector<B>,
}

impl<B: Backend> fmt::Debug for NativeHost<B> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("NativeHost")
    }
}

impl<B: Backend> NativeHost<B> {
    pub fn injector_mut(&mut self) -> &mut Injector<B> {
        &mut self.injector
    }

    /// Moves this host's clock forward, for tests.
    #[doc(hidden)]
    pub fn skip_time(&mut self, ms: f64) {
        self.skew_ms += ms.max(0.0);
    }
}

impl<B: Backend> Host for NativeHost<B> {
    fn now_ms(&self) -> f64 {
        self.started.elapsed().as_secs_f64() * 1_000.0 + self.skew_ms
    }

    fn new_grant_id(&mut self) -> String {
        let mut bytes = [0u8; 16];
        // An empty id is invalid, so without randomness the session refuses to grant.
        if getrandom::fill(&mut bytes).is_err() {
            return String::new();
        }
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn release_all_input(&mut self) -> Result<(), String> {
        self.injector.release_all()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Injected,
    /// Accepted, but not injected.
    Skipped(Skip),
    /// Not accepted.
    Refused(Refusal),
    /// Approved or resumed, but the host has not returned to the game yet.
    WaitingForGame,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostError {
    /// The session refused, or held input could not be released.
    Session(E2eError),
    /// Injection failed. Control has ended.
    Native(String),
}

impl fmt::Display for HostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Session(e) => e.fmt(f),
            Self::Native(e) => f.write_str(e),
        }
    }
}

impl std::error::Error for HostError {}

impl From<E2eError> for HostError {
    fn from(e: E2eError) -> Self {
        Self::Session(e)
    }
}

/// The host's end of Controller Pass, complete: consent, encryption, checks and injection.
pub struct GameHost<B: Backend> {
    session: HostInput<NativeHost<B>>,
    /// The grant whose game has been in front since approval or the last resume.
    in_game: Option<String>,
    last_accepted_ms: f64,
}

impl<B: Backend> fmt::Debug for GameHost<B> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GameHost")
            .field("session", &self.session)
            .field("in_game", &self.in_game.is_some())
            .finish_non_exhaustive()
    }
}

impl<B: Backend> GameHost<B> {
    pub fn new(channel_id: &str, host_user_id: &str, backend: B) -> Result<Self, HostError> {
        let host = NativeHost {
            started: Instant::now(),
            skew_ms: 0.0,
            injector: Injector::new(backend),
        };
        Ok(Self {
            session: HostInput::new(channel_id, host_user_id, host)?,
            in_game: None,
            last_accepted_ms: 0.0,
        })
    }

    pub fn session(&self) -> &HostInput<NativeHost<B>> {
        &self.session
    }

    /// Requests, approval, codes, pause, revoke and emergency stop. Frames go through
    /// [`Self::receive`].
    pub fn session_mut(&mut self) -> &mut HostInput<NativeHost<B>> {
        &mut self.session
    }

    fn injector(&mut self) -> &mut Injector<B> {
        self.session.host_mut().injector_mut()
    }

    /// The process in front, to offer to the host for approval.
    pub fn foreground(&mut self) -> Result<Option<GameTarget>, HostError> {
        self.injector()
            .backend_mut()
            .foreground()
            .map_err(HostError::Native)
    }

    /// The current grant's game has been in front since approval or the last resume. False means the
    /// host still has to switch to it.
    pub fn in_game(&self) -> bool {
        let grant = self.session.session().grant();
        grant.is_some_and(|g| self.in_game.as_ref() == Some(&g.id))
    }

    /// The host pressed "resume", which leaves Bridge in front: wait for the game again.
    pub fn resume(&mut self, host_id: &str) -> Result<(), HostError> {
        self.in_game = None;
        Ok(self.session.resume(host_id)?)
    }

    /// The approved target and whether its game is in front; `None` without a grant. Approval, code
    /// comparison and pause happen in Bridge's own window, so until the game has been in front once
    /// "not in front" only means waiting. After that it ends control, except that a host who comes back
    /// to Bridge has it paused: Bridge's own window is where one pauses and resumes.
    fn watch(&mut self) -> Option<(GameTarget, bool, bool)> {
        if self.session.status() == Status::Paused {
            self.in_game = None;
        }
        let grant = self.session.session().grant()?;
        let (id, target) = (grant.id.clone(), grant.target.clone());
        // An error counts as "not in front".
        let in_front = self.foreground().is_ok_and(|f| f.as_ref() == Some(&target));
        let mut was_in_game = self.in_game.as_ref() == Some(&id);
        if was_in_game && !in_front && self.injector().backend_mut().bridge_in_front() == Ok(true) {
            let host = self.session.session().grant()?.host_id.clone();
            // Paused even if a release fails; `tick` retries and reports that.
            let _ = self.session.pause(&host);
            self.in_game = None;
            was_in_game = false;
        }
        if in_front && self.session.is_ready() {
            self.in_game = Some(id);
        }
        Some((target, in_front, was_in_game))
    }

    /// One frame from the data channel.
    pub fn receive(&mut self, frame: &[u8], stream_live: bool) -> Result<Outcome, HostError> {
        let watched = self.watch();
        let active = self.session.status() == Status::Active;
        let paused = self.session.status() == Status::Paused;
        if let Some((_, false, false)) = watched
            && active
            && self.session.is_ready()
        {
            return Ok(Outcome::WaitingForGame);
        }
        let environment = watched
            .as_ref()
            .map(|(target, in_front, _)| HostEnvironment {
                stream_live,
                // While paused nothing is accepted, and the host is expected to be elsewhere: a late
                // packet must not end the grant for that.
                foreground_target: (*in_front || paused).then(|| target.clone()),
            });
        let input = match self.session.receive(frame, environment.as_ref())? {
            Received::Refused(why) => return Ok(Outcome::Refused(why)),
            Received::Input(input) => input,
        };
        self.last_accepted_ms = self.session.host_mut().now_ms();
        let Some((target, ..)) = watched else {
            return Ok(Outcome::WaitingForGame);
        };
        match self.injector().inject(&target, &input) {
            Ok(None) => Ok(Outcome::Injected),
            Ok(Some(skip)) => Ok(Outcome::Skipped(skip)),
            Err(e) => {
                self.session.end_control()?;
                Err(HostError::Native(match e {
                    InjectError::TargetLost => "The approved game is no longer in front".into(),
                    InjectError::Native(e) => e,
                }))
            }
        }
    }

    /// Call this at least every 100 ms while a grant exists. Nothing else notices, when no packets
    /// arrive, that the grant expired, the game lost the foreground, the stream ended or the
    /// controller fell silent.
    pub fn tick(&mut self, stream_live: bool) -> Result<(), HostError> {
        self.session.sweep()?;
        if let Some((_, in_front, was_in_game)) = self.watch()
            && self.session.status() == Status::Active
            && (!stream_live || (was_in_game && !in_front))
        {
            self.session.end_control()?;
        }
        let now = self.session.host_mut().now_ms();
        let silent = now - self.last_accepted_ms > HOLD_TIMEOUT_MS;
        if self.injector().is_holding() && (silent || self.session.status() != Status::Active) {
            self.injector().release_all().map_err(HostError::Native)?;
        }
        Ok(())
    }
}

#[cfg(windows)]
pub type NativeBackend = windows::Windows;
#[cfg(target_os = "linux")]
pub type NativeBackend = x11::X11;
#[cfg(target_os = "macos")]
pub type NativeBackend = macos::Macos;
#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub type NativeBackend = Unsupported;

/// The backend of this machine, or why there is none.
#[cfg(windows)]
pub fn open_backend() -> Result<NativeBackend, String> {
    windows::Windows::open()
}

/// The backend of this machine, or why there is none.
#[cfg(target_os = "linux")]
pub fn open_backend() -> Result<NativeBackend, String> {
    x11::X11::open()
}

/// The backend of this machine, or why there is none.
#[cfg(target_os = "macos")]
pub fn open_backend() -> Result<NativeBackend, String> {
    macos::Macos::open()
}

/// A Wayland session: only games that run through XWayland can be chosen.
pub fn xwayland_only() -> bool {
    #[cfg(target_os = "linux")]
    return x11::wayland_session();
    #[cfg(not(target_os = "linux"))]
    false
}

/// No backend exists here, so no value of this type does either.
#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
#[derive(Debug)]
pub enum Unsupported {}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
impl Backend for Unsupported {
    fn foreground(&mut self) -> Result<Option<GameTarget>, String> {
        match *self {}
    }
    fn bridge_in_front(&mut self) -> Result<bool, String> {
        match *self {}
    }
    fn host_modifier_held(&mut self) -> Result<bool, String> {
        match *self {}
    }
    fn pointer_on(&mut self, _: i64) -> Result<bool, String> {
        match *self {}
    }
    fn send(&mut self, _: Event) -> Result<(), String> {
        match *self {}
    }
}

/// The backend of this machine, or why there is none.
#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub fn open_backend() -> Result<NativeBackend, String> {
    Err("Controller Pass has no input backend on this system".into())
}
