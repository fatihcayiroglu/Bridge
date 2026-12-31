//! xdg-desktop-portal (Linux). The camera: AccessCamera (the desktop asks once) → OpenPipeWireRemote.
//!
//! ScreenCast: CreateSession → SelectSources → Start (the desktop shows
//! its "share your screen" dialog) → OpenPipeWireRemote. Spoken over the `dbus` crate bridge-voice
//! already uses for RTKit; not ashpd, whose tokio feature must not unify with GPUI's async-io ashpd
//! (GPUI-CAPABILITY-SPIKES, spike 4).
//!
//! UNTESTED on a real desktop so far: WSL has xdg-desktop-portal without a ScreenCast backend, so
//! only the refusal path runs in the lab (WORKSTREAM-G3.md). Needs a GNOME/KDE/wlroots session.

use std::{
    collections::HashMap,
    os::fd::{FromRawFd, OwnedFd},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use dbus::{
    arg::{PropMap, RefArg, Variant},
    blocking::{Connection, stdintf::org_freedesktop_dbus::Properties},
    message::MatchRule,
    strings::BusName,
};

use super::pipewire::Target;
use crate::{Result, VoiceError};

const DEST: &str = "org.freedesktop.portal.Desktop";
const PATH: &str = "/org/freedesktop/portal/desktop";
const IFACE: &str = "org.freedesktop.portal.ScreenCast";
const CAMERA: &str = "org.freedesktop.portal.Camera";
const SESSION_IFACE: &str = "org.freedesktop.portal.Session";
const DBUS: &str = "org.freedesktop.DBus";
const CALL: Duration = Duration::from_secs(10);
/// The user has this long to answer the share dialog.
const DIALOG: Duration = Duration::from_secs(120);

/// What to offer in the share dialog.
#[derive(Debug, Clone, Copy)]
pub enum SourceTypes {
    Monitor,
    Window,
    Any,
}

/// A running portal screencast. Dropping it closes the portal session (the compositor stops the
/// stream and removes its "sharing" indicator).
pub struct PortalSession {
    conn: Connection,
    owner: BusName<'static>,
    session: dbus::Path<'static>,
    closed: Arc<AtomicBool>,
    pub node: u32,
    pub size: Option<(i32, i32)>,
}

fn err(what: &str, e: impl std::fmt::Display) -> VoiceError {
    VoiceError::Video(format!("desktop portal {what}: {e}"))
}

fn token() -> String {
    format!(
        "bridge{}",
        bridge_net::random_id("t").replace(|c: char| !c.is_ascii_alphanumeric(), "")
    )
}

/// Call a portal method that answers through an org.freedesktop.portal.Request `Response` signal.
#[allow(clippy::too_many_arguments, reason = "one call of the portal")]
fn request(
    conn: &Connection,
    owner: &BusName<'static>,
    iface: &str,
    method: &str,
    args: impl dbus::arg::AppendAll,
    handle_token: &str,
    wait: Duration,
    cancelled: &impl Fn() -> bool,
) -> Result<PropMap> {
    if cancelled() {
        return Err(VoiceError::Video("cancelled".into()));
    }
    let sender = conn.unique_name().to_string();
    let path = format!(
        "{PATH}/request/{}/{handle_token}",
        sender.trim_start_matches(':').replace('.', "_")
    );
    let got = Arc::new(Mutex::new(None));
    let rule = MatchRule::new_signal("org.freedesktop.portal.Request", "Response")
        .with_strict_sender(owner.clone())
        .with_path(dbus::Path::new(path.clone()).map_err(|e| err("request path", e))?);
    let slot = got.clone();
    // The connection's callback must be Send. Keep the raw message in the
    // callback and decode its non-Send property map on the calling thread.
    let token = conn
        .add_match(rule, move |(): (), _, message| {
            *slot.lock().unwrap() = Some(message.duplicate());
            true
        })
        .map_err(|e| err("subscribe", e))?;
    let proxy = conn.with_proxy(owner.clone(), PATH, CALL);
    let result: std::result::Result<(dbus::Path<'static>,), _> =
        proxy.method_call(iface, method, args);
    let actual = match result {
        Ok((actual,)) => actual,
        Err(e) => {
            let _ = conn.remove_match(token);
            return Err(err(method, e));
        }
    };
    let close_request = || {
        let proxy = conn.with_proxy(owner.clone(), actual.clone(), CALL);
        let _: std::result::Result<(), _> =
            proxy.method_call("org.freedesktop.portal.Request", "Close", ());
    };
    if actual.to_string() != path {
        close_request();
        let _ = conn.remove_match(token);
        return Err(err(method, "portal returned an unexpected request path"));
    }
    let deadline = Instant::now() + wait;
    let message = loop {
        if cancelled() {
            close_request();
            break Err(VoiceError::Video("cancelled".into()));
        }
        if let Some(message) = got.lock().unwrap().take() {
            break message.map_err(|e| err("copy response", e));
        }
        if Instant::now() >= deadline {
            close_request();
            break Err(VoiceError::Timeout(format!("desktop portal {method}")));
        }
        if let Err(error) = conn.process(Duration::from_millis(200)) {
            close_request();
            break Err(err("dbus", error));
        }
    };
    let _ = conn.remove_match(token);
    let (code, results): (u32, PropMap) =
        message?.read2().map_err(|e| err("decode response", e))?;
    match code {
        0 => Ok(results),
        1 => Err(VoiceError::Video(REFUSED.into())),
        n => Err(err(method, format!("response code {n}"))),
    }
}

fn camera_refusal(error: VoiceError) -> VoiceError {
    match error {
        VoiceError::Video(why) if why == REFUSED => {
            VoiceError::Video(super::CAMERA_NOT_ALLOWED.into())
        }
        other => other,
    }
}

fn opts(pairs: Vec<(&str, Box<dyn RefArg>)>) -> PropMap {
    pairs
        .into_iter()
        .map(|(k, v)| (k.to_string(), Variant(v)))
        .collect::<HashMap<_, _>>()
}

fn source_options(
    types: SourceTypes,
    available: u32,
    cursor_modes: u32,
    handle_token: String,
) -> Result<PropMap> {
    let requested = match types {
        SourceTypes::Monitor => 1,
        SourceTypes::Window => 2,
        SourceTypes::Any => 3,
    };
    let types = requested & available;
    if types == 0 {
        return Err(err(
            "SelectSources",
            "requested source types are unavailable",
        ));
    }
    let mut options = opts(vec![
        ("handle_token", Box::new(handle_token)),
        ("types", Box::new(types)),
        ("multiple", Box::new(false)),
    ]);
    // Omit the option when unavailable so older portals use their default.
    if cursor_modes & 2 != 0 {
        options.insert("cursor_mode".into(), Variant(Box::new(2u32)));
    }
    Ok(options)
}

fn portal_owner(conn: &Connection) -> Result<BusName<'static>> {
    let bus = conn.with_proxy(DBUS, "/org/freedesktop/DBus", CALL);
    let (owner,): (String,) = bus
        .method_call(DBUS, "GetNameOwner", (DEST,))
        .map_err(|e| err("owner", e))?;
    BusName::new(owner).map_err(|e| err("owner", e))
}

/// Whether there is a camera to offer.
pub fn camera_present() -> bool {
    let conn = Connection::new_session().ok();
    let known = conn.and_then(|conn| present_on(&conn));
    known.unwrap_or_else(|| std::path::Path::new("/dev/video0").exists())
}

/// What the desktop says. Nothing when it has no portal for cameras: then no one there grants them
/// to a program one by one.
fn present_on(conn: &Connection) -> Option<bool> {
    let desktop = conn.with_proxy(DEST, PATH, CALL);
    desktop.get(CAMERA, "IsCameraPresent").ok()
}

/// The camera, once the user allowed it. Blocks until they answer (up to two minutes).
/// The portal's answer where the person said no in its dialog.
const REFUSED: &str = "cancelled by the user";

pub fn camera_until(cancelled: impl Fn() -> bool) -> Result<Target> {
    let conn = Connection::new_session().ok();
    let known = conn.and_then(|conn| Some((present_on(&conn)?, conn)));
    match known {
        None => Ok(Target::Camera(None)),
        Some((false, _)) => Err(VoiceError::Video("there is no camera".into())),
        Some((true, conn)) => camera_on(&conn, &cancelled),
    }
}

fn camera_on(conn: &Connection, cancelled: &impl Fn() -> bool) -> Result<Target> {
    let owner = portal_owner(conn)?;
    let t = token();
    let options = opts(vec![("handle_token", Box::new(t.clone()))]);
    let args = (options,);
    // A no in the camera's own dialog is the system not letting it, named as such.
    request(
        conn,
        &owner,
        CAMERA,
        "AccessCamera",
        args,
        &t,
        DIALOG,
        cancelled,
    )
    .map_err(camera_refusal)?;
    let proxy = conn.with_proxy(owner, PATH, CALL);
    let (fd,): (dbus::arg::OwnedFd,) = proxy
        .method_call(CAMERA, "OpenPipeWireRemote", (PropMap::new(),))
        .map_err(|e| err("OpenPipeWireRemote", e))?;
    // SAFETY: `into_fd` hands over sole ownership of a valid descriptor received over D-Bus.
    let fd = unsafe { OwnedFd::from_raw_fd(fd.into_fd()) };
    Ok(Target::Camera(Some(fd)))
}

impl PortalSession {
    /// Ask the user to pick a screen or window. Blocks until they answer (up to two minutes).
    pub fn start(types: SourceTypes) -> Result<Self> {
        Self::start_until(types, || false)
    }

    /// Cancel an outstanding portal request when the voice session changes.
    pub fn start_until(types: SourceTypes, cancelled: impl Fn() -> bool) -> Result<Self> {
        if cancelled() {
            return Err(VoiceError::Video("cancelled".into()));
        }
        let conn = Connection::new_session().map_err(|e| err("session bus", e))?;
        let desktop = conn.with_proxy(DEST, PATH, CALL);
        let available = desktop
            .get(IFACE, "AvailableSourceTypes")
            .map_err(|e| err("AvailableSourceTypes", e))?;
        let cursor_modes = desktop
            .get(IFACE, "AvailableCursorModes")
            .unwrap_or_default();
        let t = token();
        let selection = source_options(types, available, cursor_modes, t.clone())?;
        let owner = portal_owner(&conn)?;
        let create_token = token();
        let created = request(
            &conn,
            &owner,
            IFACE,
            "CreateSession",
            (opts(vec![
                ("handle_token", Box::new(create_token.clone())),
                ("session_handle_token", Box::new(token())),
            ]),),
            &create_token,
            CALL,
            &cancelled,
        )?;
        let session = created
            .get("session_handle")
            .and_then(|v| v.0.as_str())
            .ok_or_else(|| err("CreateSession", "no session_handle"))?
            .to_string();
        let session = dbus::Path::new(session).map_err(|e| err("session handle", e))?;
        // Close the portal session if selecting or starting a stream fails.
        let mut portal = Self {
            conn,
            owner,
            session,
            closed: Arc::new(AtomicBool::new(false)),
            node: 0,
            size: None,
        };
        portal.subscribe_closed()?;
        let cancelled = || cancelled() || portal.closed.load(Ordering::Acquire);
        request(
            &portal.conn,
            &portal.owner,
            IFACE,
            "SelectSources",
            (portal.session.clone(), selection),
            &t,
            CALL,
            &cancelled,
        )?;
        let t = token();
        let started = request(
            &portal.conn,
            &portal.owner,
            IFACE,
            "Start",
            (
                portal.session.clone(),
                "",
                opts(vec![("handle_token", Box::new(t.clone()))]),
            ),
            &t,
            DIALOG,
            &cancelled,
        )?;
        // streams: a(ua{sv}) — take the first stream's node id and size.
        let stream = started
            .get("streams")
            .and_then(|v| v.0.as_iter())
            .and_then(|mut it| it.next())
            .ok_or_else(|| err("Start", "no stream"))?;
        let mut fields = stream.as_iter().ok_or_else(|| err("Start", "bad stream"))?;
        let node = fields
            .next()
            .and_then(|n| n.as_u64())
            .ok_or_else(|| err("Start", "no node id"))? as u32;
        let size = fields.next().and_then(|props| {
            let mut it = props.as_iter()?;
            while let (Some(k), Some(v)) = (it.next(), it.next()) {
                if k.as_str() == Some("size") {
                    let mut s = v.as_iter()?.next()?.as_iter()?;
                    return Some((s.next()?.as_i64()? as i32, s.next()?.as_i64()? as i32));
                }
            }
            None
        });
        portal.node = node;
        portal.size = size;
        Ok(portal)
    }

    fn subscribe_closed(&self) -> Result<()> {
        let closed = self.closed.clone();
        self.conn
            .add_match(
                MatchRule::new_signal(SESSION_IFACE, "Closed")
                    .with_strict_sender(self.owner.clone())
                    .with_path(self.session.clone()),
                move |(): (), _, _| {
                    closed.store(true, Ordering::Release);
                    true
                },
            )
            .map_err(|e| err("subscribe to session close", e))?;
        let owner = self.owner.clone();
        let closed = self.closed.clone();
        self.conn
            .add_match(
                MatchRule::new_signal(DBUS, "NameOwnerChanged")
                    .with_strict_sender(DBUS)
                    .with_path("/org/freedesktop/DBus"),
                move |(name, previous, _): (String, String, String), _, _| {
                    if name == DEST && previous.as_str() == &*owner {
                        closed.store(true, Ordering::Release);
                    }
                    true
                },
            )
            .map_err(|e| err("subscribe to portal owner changes", e))?;
        // The service could have restarted between CreateSession and subscription.
        let bus = self.conn.with_proxy(DBUS, "/org/freedesktop/DBus", CALL);
        let (owner,): (String,) = bus
            .method_call(DBUS, "GetNameOwner", (DEST,))
            .map_err(|e| err("portal owner", e))?;
        if owner != *self.owner {
            return Err(err("portal owner", "changed before the session started"));
        }
        Ok(())
    }

    /// Process pending portal signals without blocking the frame reader.
    pub fn is_closed(&self) -> bool {
        for _ in 0..8 {
            if self.closed.load(Ordering::Acquire) {
                return true;
            }
            match self.conn.process(Duration::ZERO) {
                Ok(true) => {}
                Ok(false) => return false,
                Err(_) => {
                    self.closed.store(true, Ordering::Release);
                    return true;
                }
            }
        }
        self.closed.load(Ordering::Acquire)
    }

    /// The PipeWire remote for this session's stream (a new fd per call).
    pub fn target(&self) -> Result<Target> {
        if self.is_closed() {
            return Err(err("OpenPipeWireRemote", "session closed"));
        }
        let proxy = self.conn.with_proxy(self.owner.clone(), PATH, CALL);
        let (fd,): (dbus::arg::OwnedFd,) = proxy
            .method_call(
                IFACE,
                "OpenPipeWireRemote",
                (self.session.clone(), PropMap::new()),
            )
            .map_err(|e| err("OpenPipeWireRemote", e))?;
        let raw = fd.into_fd();
        // SAFETY: `into_fd` hands over sole ownership of a valid descriptor received over D-Bus.
        let fd = unsafe { OwnedFd::from_raw_fd(raw) };
        Ok(Target::Remote {
            fd,
            node: self.node,
        })
    }
}

impl Drop for PortalSession {
    fn drop(&mut self) {
        if !self.closed.load(Ordering::Acquire) {
            let proxy = self
                .conn
                .with_proxy(self.owner.clone(), self.session.clone(), CALL);
            let _: std::result::Result<(), _> = proxy.method_call(SESSION_IFACE, "Close", ());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_no_in_the_camera_dialog_is_named_as_not_allowed_and_other_faults_stay_as_they_are() {
        assert!(camera_refusal(VoiceError::Video(REFUSED.into())).camera_not_allowed());
        let other = camera_refusal(VoiceError::Video("response code 2".into()));
        assert!(!other.camera_not_allowed());
        assert_eq!(other.to_string(), "video: response code 2");
    }

    #[test]
    fn a_cancelled_request_never_connects_to_the_portal() {
        assert!(matches!(
            PortalSession::start_until(SourceTypes::Any, || true),
            Err(VoiceError::Video(error)) if error == "cancelled",
        ));
    }

    #[test]
    fn source_options_match_only_the_advertised_capabilities() {
        let token = "bridge_test".to_owned();
        let window = source_options(SourceTypes::Any, 2, 5, token.clone()).unwrap();
        assert_eq!(window["types"].0.as_u64(), Some(2));
        assert!(!window.contains_key("cursor_mode"));
        let monitor = source_options(SourceTypes::Monitor, 3, 3, token.clone()).unwrap();
        assert_eq!(monitor["types"].0.as_u64(), Some(1));
        assert_eq!(monitor["cursor_mode"].0.as_u64(), Some(2));
        assert!(source_options(SourceTypes::Window, 1, 2, token).is_err());
    }

    /// A desktop portal with a camera, on a bus of its own. `answer`: what the person says.
    struct Desktop {
        bus: std::process::Child,
        address: String,
        stop: Arc<AtomicBool>,
        portal: Option<std::thread::JoinHandle<()>>,
    }

    fn connect(address: &str) -> Connection {
        let mut channel = dbus::channel::Channel::open_private(address).unwrap();
        channel.register().unwrap();
        Connection::from(channel)
    }

    impl Desktop {
        fn start(answer: Option<u32>) -> Self {
            use dbus::{channel::MatchingReceiver, channel::Sender, message::Message};
            use std::{io::BufRead, os::fd::IntoRawFd};
            let mut bus = std::process::Command::new("dbus-daemon")
                .args(["--session", "--nofork", "--print-address"])
                .stdout(std::process::Stdio::piped())
                .spawn()
                .expect("dbus-daemon");
            let mut address = String::new();
            let out = bus.stdout.take().unwrap();
            std::io::BufReader::new(out)
                .read_line(&mut address)
                .unwrap();
            let address = address.trim().to_owned();
            let conn = connect(&address);
            conn.request_name(DEST, false, true, false).unwrap();
            let on_call = move |msg: Message, conn: &Connection| {
                let member = msg.member().unwrap().to_string();
                match member.as_str() {
                    "Get" => {
                        let there = msg.method_return().append1(Variant(true));
                        conn.send(there).unwrap();
                    }
                    "AccessCamera" => {
                        let options: PropMap = msg.read1().unwrap();
                        let token = options["handle_token"].0.as_str().unwrap().to_owned();
                        let sender = msg.sender().unwrap().to_string();
                        let sender = sender.trim_start_matches(':').replace('.', "_");
                        let path = format!("{PATH}/request/{sender}/{token}");
                        let path = dbus::Path::new(path).unwrap();
                        conn.send(msg.method_return().append1(path.clone()))
                            .unwrap();
                        if let Some(answer) = answer {
                            let request = "org.freedesktop.portal.Request";
                            let said =
                                Message::new_signal(path.to_string(), request, "Response").unwrap();
                            conn.send(said.append2(answer, PropMap::new())).unwrap();
                        }
                    }
                    "OpenPipeWireRemote" => {
                        let (ours, _) = std::os::unix::net::UnixStream::pair().unwrap();
                        // SAFETY: the number of an open socket that nothing else owns.
                        let fd = unsafe { dbus::arg::OwnedFd::new(ours.into_raw_fd()) };
                        conn.send(msg.method_return().append1(fd)).unwrap();
                    }
                    "Close" => {
                        conn.send(msg.method_return()).unwrap();
                    }
                    _ => {}
                }
                true
            };
            conn.start_receive(MatchRule::new_method_call(), Box::new(on_call));
            let stop = Arc::new(AtomicBool::new(false));
            let over = stop.clone();
            let portal = std::thread::spawn(move || {
                while !over.load(Ordering::Acquire) {
                    conn.process(Duration::from_millis(50)).unwrap();
                }
            });
            Self {
                bus,
                address,
                stop,
                portal: Some(portal),
            }
        }
    }

    impl Drop for Desktop {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Release);
            let _ = self.portal.take().unwrap().join();
            let _ = self.bus.kill();
            let _ = self.bus.wait();
        }
    }

    #[test]
    fn the_camera_is_given_only_when_the_person_allows_it() {
        let yes = Desktop::start(Some(0));
        let conn = connect(&yes.address);
        assert_eq!(present_on(&conn), Some(true));
        let camera = camera_on(&conn, &|| false).unwrap();
        assert!(matches!(camera, Target::Camera(Some(_))));
        let no = Desktop::start(Some(1));
        let refused = camera_on(&connect(&no.address), &|| false);
        // A no in the camera's dialog is named as the system not letting it, for the program to say where to allow it.
        assert!(refused.is_err_and(|e| e.camera_not_allowed()));
        // No answer: the call may be over before.
        let silent = Desktop::start(None);
        let begin = Instant::now();
        let given_up = || begin.elapsed() > Duration::from_millis(300);
        assert!(camera_on(&connect(&silent.address), &given_up).is_err());
        assert!(begin.elapsed() < Duration::from_secs(5));
    }
}
