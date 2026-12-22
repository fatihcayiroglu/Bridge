//! xdg-desktop-portal ScreenCast (Linux): CreateSession → SelectSources → Start (the desktop shows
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
    VoiceError::Video(format!("screencast portal {what}: {e}"))
}

fn token() -> String {
    format!(
        "bridge{}",
        bridge_net::random_id("t").replace(|c: char| !c.is_ascii_alphanumeric(), "")
    )
}

/// Call a portal method that answers through an org.freedesktop.portal.Request `Response` signal.
fn request(
    conn: &Connection,
    owner: &BusName<'static>,
    method: &str,
    args: impl dbus::arg::AppendAll,
    handle_token: &str,
    wait: Duration,
    cancelled: &impl Fn() -> bool,
) -> Result<PropMap> {
    if cancelled() {
        return Err(VoiceError::Video("screen share cancelled".into()));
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
        proxy.method_call(IFACE, method, args);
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
            break Err(VoiceError::Video("screen share cancelled".into()));
        }
        if let Some(message) = got.lock().unwrap().take() {
            break message.map_err(|e| err("copy response", e));
        }
        if Instant::now() >= deadline {
            close_request();
            break Err(VoiceError::Timeout(format!("screencast portal {method}")));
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
        1 => Err(VoiceError::Video(
            "screen share cancelled by the user".into(),
        )),
        n => Err(err(method, format!("response code {n}"))),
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

impl PortalSession {
    /// Ask the user to pick a screen or window. Blocks until they answer (up to two minutes).
    pub fn start(types: SourceTypes) -> Result<Self> {
        Self::start_until(types, || false)
    }

    /// Cancel an outstanding portal request when the voice session changes.
    pub fn start_until(types: SourceTypes, cancelled: impl Fn() -> bool) -> Result<Self> {
        if cancelled() {
            return Err(VoiceError::Video("screen share cancelled".into()));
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
        let bus = conn.with_proxy(DBUS, "/org/freedesktop/DBus", CALL);
        let (owner,): (String,) = bus
            .method_call(DBUS, "GetNameOwner", (DEST,))
            .map_err(|e| err("portal owner", e))?;
        let owner = BusName::new(owner).map_err(|e| err("portal owner", e))?;
        let create_token = token();
        let created = request(
            &conn,
            &owner,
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
        if owner != &*self.owner {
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
    fn a_cancelled_request_never_connects_to_the_portal() {
        assert!(matches!(
            PortalSession::start_until(SourceTypes::Any, || true),
            Err(VoiceError::Video(error)) if error == "screen share cancelled",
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
}
