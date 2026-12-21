//! `bridge://` deep links: the same allow-list and routing as the Electron client.
//!
//! Ported from `client/js/core/desktop-deeplink.ts` (parser and router) and `electron/main.ts`
//! (`DEEPLINK_PATTERNS`, `deepLinkFromArgv`, pending link until the app is loaded). The tests at the
//! bottom are a port of `client/tests/desktop-deeplink.test.ts`.
//!
//! Accepted, exactly (JS `$` without the `m` flag matches only at the end of the input, so a
//! trailing newline is rejected here too):
//!
//! ```text
//! bridge://invite/<[A-Za-z0-9_-]{1,32}>
//! bridge://servers/<[A-Za-z0-9_-]{1,64}>
//! bridge://channels/<[A-Za-z0-9_-]{1,64}>
//! ```

use std::future::Future;
use std::time::Duration;

/// URL scheme registered with the operating system.
pub const SCHEME: &str = "bridge";
/// Channel lookups across servers are sequential; bound them so a stray link cannot fan out.
pub const CHANNEL_LOOKUP_SERVER_LIMIT: usize = 25;
/// How long an early link waits for the app to register its navigation owners.
pub const READY_WAIT: Duration = Duration::from_millis(30_000);
/// Poll interval while waiting for readiness (same as the web client).
pub const READY_POLL: Duration = Duration::from_millis(250);

/// A validated deep link.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum DeepLink {
    Invite { code: String },
    Server { id: String },
    Channel { id: String },
}

impl DeepLink {
    /// The canonical URL form (round-trips through [`parse`]).
    pub fn to_url(&self) -> String {
        match self {
            DeepLink::Invite { code } => format!("bridge://invite/{code}"),
            DeepLink::Server { id } => format!("bridge://servers/{id}"),
            DeepLink::Channel { id } => format!("bridge://channels/{id}"),
        }
    }
}

fn token(rest: &str, max: usize) -> Option<String> {
    let ok = (1..=max).contains(&rest.len())
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    ok.then(|| rest.to_owned())
}

/// Parse a deep link; anything outside the allow-list is `None`.
pub fn parse(url: &str) -> Option<DeepLink> {
    if let Some(rest) = url.strip_prefix("bridge://invite/") {
        return token(rest, 32).map(|code| DeepLink::Invite { code });
    }
    if let Some(rest) = url.strip_prefix("bridge://servers/") {
        return token(rest, 64).map(|id| DeepLink::Server { id });
    }
    if let Some(rest) = url.strip_prefix("bridge://channels/") {
        return token(rest, 64).map(|id| DeepLink::Channel { id });
    }
    None
}

/// The first argument that looks like a deep link (`electron/main.ts` `deepLinkFromArgv`). It is
/// not validated here; [`PendingDeepLinks::offer`] validates.
pub fn from_argv<S: AsRef<str>>(argv: &[S]) -> Option<&str> {
    argv.iter()
        .map(AsRef::as_ref)
        .find(|arg| arg.starts_with("bridge://"))
}

/// Outcome of offering a raw link to [`PendingDeepLinks`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Offer {
    /// Not on the allow-list; dropped (Electron logs and ignores it).
    Rejected,
    /// The app is not loaded yet; kept as the pending link (the last one wins).
    Deferred,
    /// Deliver now.
    Deliver(DeepLink),
}

/// Holds a link that arrived before the app could route it (cold start argv, a second
/// instance during startup, macOS `open-url` before the window exists).
#[derive(Debug, Default)]
pub struct PendingDeepLinks {
    pending: Option<DeepLink>,
    app_loaded: bool,
}

impl PendingDeepLinks {
    pub fn new() -> Self {
        Self::default()
    }

    /// `handleDeepLink`: validate, then deliver or keep until the app is loaded.
    pub fn offer(&mut self, url: &str) -> Offer {
        let Some(link) = parse(url) else {
            return Offer::Rejected;
        };
        if !self.app_loaded {
            self.pending = Some(link);
            return Offer::Deferred;
        }
        self.pending = None;
        Offer::Deliver(link)
    }

    /// The app finished loading (Electron `did-finish-load` on the app origin): returns the
    /// pending link to deliver, if any.
    pub fn app_loaded(&mut self) -> Option<DeepLink> {
        self.app_loaded = true;
        self.pending.take()
    }

    /// The app went away (window closed, server changed): links wait again.
    pub fn app_unloaded(&mut self) {
        self.app_loaded = false;
    }

    pub fn pending(&self) -> Option<&DeepLink> {
        self.pending.as_ref()
    }
}

// ─── Routing (port of routeDesktopDeepLink) ─────────────────────────────────

/// A server as far as routing is concerned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerRef {
    pub id: Option<String>,
}

/// A user-visible warning the app localises (`gdm_gone`, `esr_join_failed` in the web client).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Toast {
    /// "This conversation is no longer available." (warning)
    Unavailable,
    /// "Could not join the server. Check the invite code and try again." (error)
    JoinFailed,
}

/// What the router needs from the app. The app implements this over its real backend
/// (`POST /api/servers/invites/<code>/use`, `GET /api/servers/<id>/channels`) and navigation.
pub trait DeepLinkDeps {
    /// Navigation owners are registered (the web client's `BridgeRegistry` readiness).
    fn ready(&self) -> bool;
    fn servers(&self) -> Vec<ServerRef>;
    fn select_server(&self, server: &ServerRef);
    fn load_servers(&self) -> impl Future<Output = ()>;
    /// Navigate to a channel, in `server` when given, else in the current server.
    fn navigate_to_channel(
        &self,
        channel_id: &str,
        server: Option<&ServerRef>,
    ) -> impl Future<Output = bool>;
    /// `POST /api/servers/invites/<code>/use`; the joined server's id on success.
    fn use_invite(&self, encoded_code: &str) -> impl Future<Output = Result<Option<String>, ()>>;
    /// `GET /api/servers/<id>/channels`; the channel ids on success.
    fn channel_ids(&self, encoded_server_id: &str)
    -> impl Future<Output = Result<Vec<String>, ()>>;
    fn toast(&self, toast: Toast);
    fn sleep(&self, duration: Duration) -> impl Future<Output = ()>;
}

/// `encodeURIComponent` for the allow-listed alphabet and anything else.
pub fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

async fn wait_for_ready<D: DeepLinkDeps>(deps: &D, timeout: Duration, poll: Duration) -> bool {
    let mut waited = Duration::ZERO;
    while !deps.ready() {
        if waited >= timeout {
            return false;
        }
        let step = poll.min(timeout - waited).max(Duration::from_millis(1));
        deps.sleep(step).await;
        waited += step;
    }
    true
}

/// Route a validated link; `true` when the app ended up where the link points.
pub async fn route<D: DeepLinkDeps>(link: &DeepLink, deps: &D, timeout: Duration) -> bool {
    if !wait_for_ready(deps, timeout, READY_POLL).await {
        return false;
    }
    let unavailable = || {
        deps.toast(Toast::Unavailable);
        false
    };
    match link {
        DeepLink::Invite { code } => {
            let joined = match deps.use_invite(&encode_uri_component(code)).await {
                Ok(joined) => joined,
                Err(()) => {
                    deps.toast(Toast::JoinFailed);
                    return false;
                }
            };
            deps.load_servers().await;
            let server = deps
                .servers()
                .into_iter()
                .find(|s| s.id.is_some() && s.id == joined)
                .or_else(|| joined.clone().map(|id| ServerRef { id: Some(id) }));
            match server {
                Some(server) if server.id.is_some() => {
                    deps.select_server(&server);
                    true
                }
                _ => false,
            }
        }
        DeepLink::Server { id } => {
            let found = deps
                .servers()
                .into_iter()
                .find(|s| s.id.as_deref() == Some(id.as_str()));
            match found {
                Some(server) => {
                    deps.select_server(&server);
                    true
                }
                None => unavailable(),
            }
        }
        DeepLink::Channel { id } => {
            if deps.navigate_to_channel(id, None).await {
                return true;
            }
            let servers = deps.servers();
            for server in servers.iter().take(CHANNEL_LOOKUP_SERVER_LIMIT) {
                let Some(server_id) = server.id.as_deref() else {
                    continue;
                };
                let Ok(channels) = deps.channel_ids(&encode_uri_component(server_id)).await else {
                    continue;
                };
                if channels.iter().any(|c| c == id) {
                    return deps.navigate_to_channel(id, Some(server)).await;
                }
            }
            unavailable()
        }
    }
}

// ─── OS protocol registration ───────────────────────────────────────────────

/// Linux: the desktop entry that registers `x-scheme-handler/bridge` (installed to
/// `$XDG_DATA_HOME/applications/bridge.desktop`, then `xdg-mime default bridge.desktop
/// x-scheme-handler/bridge`). `exec` is quoted per the Desktop Entry spec.
pub fn linux_desktop_entry(exec: &str, icon: &str) -> String {
    format!(
        "[Desktop Entry]\nType=Application\nName=Bridge\nComment=Bridge chat and voice\nExec={} %u\nIcon={}\nTerminal=false\nCategories=Network;Chat;InstantMessaging;\nMimeType=x-scheme-handler/{SCHEME};\nStartupWMClass=bridge\n",
        desktop_exec_quote(exec),
        icon
    )
}

/// Quote an argument for a desktop entry `Exec=` key (Desktop Entry spec, "The Exec key").
pub fn desktop_exec_quote(arg: &str) -> String {
    let reserved = |c: char| " \t\n\"'\\><~|&;$*?#()`".contains(c);
    if !arg.chars().any(reserved) && !arg.contains('%') {
        return arg.to_owned();
    }
    let mut out = String::from("\"");
    for c in arg.chars() {
        match c {
            '"' | '`' | '$' | '\\' => {
                // Inside quotes these are escaped with a backslash; the backslash itself is then
                // escaped again for the string-value level of the key file.
                out.push_str("\\\\");
                out.push(c);
            }
            '%' => out.push_str("%%"),
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}

/// The Windows per-user registration Electron's `setAsDefaultProtocolClient` writes:
/// `HKCU\Software\Classes\bridge` = "URL:bridge", "URL Protocol" = "", and
/// `shell\open\command` = `"<exe>" "%1"`. Returned as (subkey, value name, data) triples.
pub fn windows_protocol_entries(exe: &str) -> Vec<(String, String, String)> {
    let base = format!(r"Software\Classes\{SCHEME}");
    vec![
        (base.clone(), String::new(), format!("URL:{SCHEME}")),
        (base.clone(), "URL Protocol".into(), String::new()),
        (
            format!(r"{base}\shell\open\command"),
            String::new(),
            format!("\"{exe}\" \"%1\""),
        ),
    ]
}

/// Register `bridge://` for the current user (Windows: HKCU; Linux: desktop entry + xdg-mime).
/// macOS registers through `CFBundleURLTypes` in the bundle's Info.plist (packaging/macos).
#[cfg(windows)]
pub fn register_protocol(exe: &std::path::Path) -> std::io::Result<()> {
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;
    let exe = exe
        .to_str()
        .ok_or_else(|| std::io::Error::other("executable path is not valid Unicode"))?;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    for (subkey, name, data) in windows_protocol_entries(exe) {
        let (key, _) = hkcu.create_subkey(&subkey)?;
        key.set_value(&name, &data)?;
    }
    Ok(())
}

/// See the Windows variant. Uses `$XDG_DATA_HOME` (or `~/.local/share`).
#[cfg(all(unix, not(target_os = "macos")))]
pub fn register_protocol(exe: &std::path::Path) -> std::io::Result<()> {
    let data_home = std::env::var_os("XDG_DATA_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".local/share"))
        })
        .ok_or_else(|| std::io::Error::other("neither XDG_DATA_HOME nor HOME is set"))?;
    let exe = exe
        .to_str()
        .ok_or_else(|| std::io::Error::other("executable path is not valid Unicode"))?;
    let path = write_linux_desktop_entry(&data_home, exe)?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| std::io::Error::other("desktop entry name"))?;
    let status = std::process::Command::new("xdg-mime")
        .args(["default", name, &format!("x-scheme-handler/{SCHEME}")])
        .status()?;
    if !status.success() {
        return Err(std::io::Error::other(format!(
            "xdg-mime exited with {status}"
        )));
    }
    Ok(())
}

/// Write `<data_home>/applications/bridge.desktop` atomically; returns its path.
pub fn write_linux_desktop_entry(
    data_home: &std::path::Path,
    exe: &str,
) -> std::io::Result<std::path::PathBuf> {
    let dir = data_home.join("applications");
    std::fs::create_dir_all(&dir)?;
    let path = dir.join("bridge.desktop");
    crate::fsutil::write_atomic(&path, linux_desktop_entry(exe, "bridge").as_bytes())?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn accepts_the_allow_list() {
        assert_eq!(
            parse("bridge://invite/CODE_99"),
            Some(DeepLink::Invite {
                code: "CODE_99".into()
            })
        );
        assert_eq!(
            parse("bridge://servers/abc-123"),
            Some(DeepLink::Server {
                id: "abc-123".into()
            })
        );
        assert_eq!(
            parse("bridge://channels/ch_1"),
            Some(DeepLink::Channel { id: "ch_1".into() })
        );
    }

    #[test]
    fn rejects_everything_else() {
        // The JS test's `42` (non-string) case is excluded by the type system.
        let long_invite = format!("bridge://invite/{}", "a".repeat(33));
        let long_server = format!("bridge://servers/{}", "a".repeat(65));
        for url in [
            "bridge://admin/exec",
            "bridge://invite/../../etc",
            long_invite.as_str(),
            "bridge://servers/<script>",
            "https://evil.example.com/invite/x",
            "",
            // Beyond the JS cases: anchors and character classes hold exactly.
            "bridge://invite/",
            "bridge://invite/abc\n",
            "bridge://invite/abc/",
            "bridge://invite/abc?x=1",
            "bridge://invite/abc#x",
            " bridge://invite/abc",
            "BRIDGE://invite/abc",
            "bridge://invite/ab%20c",
            "bridge://invite/ąbc",
            long_server.as_str(),
        ] {
            assert_eq!(parse(url), None, "{url:?}");
        }
        assert!(parse(&format!("bridge://invite/{}", "a".repeat(32))).is_some());
        assert!(parse(&format!("bridge://channels/{}", "a".repeat(64))).is_some());
    }

    #[test]
    fn round_trips_canonical_urls() {
        for url in [
            "bridge://invite/x",
            "bridge://servers/y-1",
            "bridge://channels/z_2",
        ] {
            assert_eq!(parse(url).unwrap().to_url(), url);
        }
    }

    #[test]
    fn finds_the_link_in_argv() {
        let argv = [
            "/opt/bridge/bridge",
            "--background",
            "bridge://servers/s1",
            "bridge://x",
        ];
        assert_eq!(from_argv(&argv), Some("bridge://servers/s1"));
        assert_eq!(from_argv(&["bridge"]), None);
    }

    #[test]
    fn pending_link_waits_for_the_app_and_last_one_wins() {
        let mut p = PendingDeepLinks::new();
        assert_eq!(p.offer("bridge://admin/exec"), Offer::Rejected);
        assert_eq!(p.offer("bridge://servers/a"), Offer::Deferred);
        assert_eq!(p.offer("bridge://servers/b"), Offer::Deferred);
        assert_eq!(p.offer("https://x"), Offer::Rejected);
        assert_eq!(p.app_loaded(), Some(DeepLink::Server { id: "b".into() }));
        assert_eq!(p.pending(), None);
        assert_eq!(
            p.offer("bridge://channels/c"),
            Offer::Deliver(DeepLink::Channel { id: "c".into() })
        );
        p.app_unloaded();
        assert_eq!(p.offer("bridge://invite/i"), Offer::Deferred);
    }

    #[test]
    fn encodes_like_encode_uri_component() {
        assert_eq!(encode_uri_component("A B"), "A%20B");
        assert_eq!(encode_uri_component("a/b?c"), "a%2Fb%3Fc");
        assert_eq!(encode_uri_component("ok-_.!~*'()"), "ok-_.!~*'()");
        assert_eq!(encode_uri_component("ç"), "%C3%A7");
    }

    // ── router tests (port of the routeDesktopDeepLink suite) ──

    type ChannelsFn = Box<dyn Fn(&str) -> Result<Vec<String>, ()>>;

    struct Fake {
        ready: bool,
        servers: Vec<ServerRef>,
        invite: Result<Option<String>, ()>,
        channels: ChannelsFn,
        calls: RefCell<Vec<String>>,
        invite_calls: RefCell<Vec<String>>,
        channel_calls: RefCell<usize>,
        slept: RefCell<Duration>,
    }

    fn servers(ids: &[&str]) -> Vec<ServerRef> {
        ids.iter()
            .map(|id| ServerRef {
                id: Some((*id).into()),
            })
            .collect()
    }

    impl Fake {
        fn new() -> Self {
            Fake {
                ready: true,
                servers: servers(&["s1", "s2"]),
                invite: Ok(Some("s9".into())),
                channels: Box::new(|_| Ok(vec![])),
                calls: RefCell::default(),
                invite_calls: RefCell::default(),
                channel_calls: RefCell::default(),
                slept: RefCell::default(),
            }
        }
    }

    impl DeepLinkDeps for Fake {
        fn ready(&self) -> bool {
            self.ready
        }
        fn servers(&self) -> Vec<ServerRef> {
            self.servers.clone()
        }
        fn select_server(&self, server: &ServerRef) {
            self.calls
                .borrow_mut()
                .push(format!("select:{}", server.id.as_deref().unwrap_or("")));
        }
        async fn load_servers(&self) {
            self.calls.borrow_mut().push("loadServers".into());
        }
        async fn navigate_to_channel(&self, channel_id: &str, server: Option<&ServerRef>) -> bool {
            let s = server.and_then(|s| s.id.as_deref()).unwrap_or("current");
            self.calls
                .borrow_mut()
                .push(format!("navigate:{channel_id}:{s}"));
            server.is_some()
        }
        async fn use_invite(&self, encoded_code: &str) -> Result<Option<String>, ()> {
            self.invite_calls.borrow_mut().push(encoded_code.into());
            self.invite.clone()
        }
        async fn channel_ids(&self, encoded_server_id: &str) -> Result<Vec<String>, ()> {
            *self.channel_calls.borrow_mut() += 1;
            (self.channels)(encoded_server_id)
        }
        fn toast(&self, toast: Toast) {
            let level = match toast {
                Toast::Unavailable => "warning",
                Toast::JoinFailed => "error",
            };
            self.calls.borrow_mut().push(format!("toast:{level}"));
        }
        async fn sleep(&self, duration: Duration) {
            *self.slept.borrow_mut() += duration;
        }
    }

    fn calls(f: &Fake) -> Vec<String> {
        f.calls.borrow().clone()
    }

    #[test]
    fn joins_an_invite_reloads_servers_and_opens_the_joined_server() {
        let mut f = Fake::new();
        f.servers = servers(&["s1", "s9"]);
        let link = DeepLink::Invite { code: "A B".into() };
        assert!(crate::block_on(route(&link, &f, READY_WAIT)));
        assert_eq!(*f.invite_calls.borrow(), vec!["A%20B".to_string()]);
        assert_eq!(calls(&f), vec!["loadServers", "select:s9"]);
    }

    #[test]
    fn reports_a_failed_invite() {
        let mut f = Fake::new();
        f.invite = Err(());
        let link = DeepLink::Invite { code: "BAD".into() };
        assert!(!crate::block_on(route(&link, &f, READY_WAIT)));
        assert_eq!(calls(&f), vec!["toast:error"]);
    }

    #[test]
    fn opens_a_known_server_and_warns_about_an_unknown_one() {
        let f = Fake::new();
        assert!(crate::block_on(route(
            &DeepLink::Server { id: "s2".into() },
            &f,
            READY_WAIT
        )));
        assert!(!crate::block_on(route(
            &DeepLink::Server { id: "nope".into() },
            &f,
            READY_WAIT
        )));
        assert_eq!(calls(&f), vec!["select:s2", "toast:warning"]);
    }

    #[test]
    fn finds_a_channel_in_another_server() {
        let mut f = Fake::new();
        f.channels = Box::new(|s| {
            Ok(if s == "s2" {
                vec!["c7".into()]
            } else {
                vec!["other".into()]
            })
        });
        assert!(crate::block_on(route(
            &DeepLink::Channel { id: "c7".into() },
            &f,
            READY_WAIT
        )));
        assert_eq!(calls(&f), vec!["navigate:c7:current", "navigate:c7:s2"]);
    }

    #[test]
    fn bounds_the_cross_server_channel_lookup() {
        let mut f = Fake::new();
        let ids: Vec<String> = (0..CHANNEL_LOOKUP_SERVER_LIMIT + 10)
            .map(|i| format!("s{i}"))
            .collect();
        f.servers = ids
            .iter()
            .map(|id| ServerRef {
                id: Some(id.clone()),
            })
            .collect();
        assert!(!crate::block_on(route(
            &DeepLink::Channel {
                id: "missing".into()
            },
            &f,
            READY_WAIT
        )));
        assert_eq!(*f.channel_calls.borrow(), CHANNEL_LOOKUP_SERVER_LIMIT);
        assert_eq!(calls(&f).last().map(String::as_str), Some("toast:warning"));
    }

    #[test]
    fn gives_up_without_side_effects_when_never_ready() {
        let mut f = Fake::new();
        f.ready = false;
        let timeout = Duration::from_millis(10);
        assert!(!crate::block_on(route(
            &DeepLink::Server { id: "s1".into() },
            &f,
            timeout
        )));
        assert!(calls(&f).is_empty());
        assert_eq!(*f.slept.borrow(), timeout);
    }

    #[test]
    fn linux_desktop_entry_registers_the_scheme_and_quotes_exec() {
        let entry = linux_desktop_entry("/opt/Bridge App/bridge", "bridge");
        assert!(entry.contains("MimeType=x-scheme-handler/bridge;\n"));
        assert!(entry.contains("Exec=\"/opt/Bridge App/bridge\" %u\n"));
        assert_eq!(desktop_exec_quote("/usr/bin/bridge"), "/usr/bin/bridge");
        assert_eq!(desktop_exec_quote("/a/$x"), "\"/a/\\\\$x\"");
        assert_eq!(desktop_exec_quote("/a/100%"), "\"/a/100%%\"");
    }

    #[test]
    fn windows_registration_matches_electron() {
        let e = windows_protocol_entries(r"C:\Users\u\AppData\Local\Bridge\bridge.exe");
        assert_eq!(
            e[0],
            (
                r"Software\Classes\bridge".into(),
                String::new(),
                "URL:bridge".into()
            )
        );
        assert_eq!(e[1].1, "URL Protocol");
        assert_eq!(e[2].0, r"Software\Classes\bridge\shell\open\command");
        assert_eq!(
            e[2].2,
            r#""C:\Users\u\AppData\Local\Bridge\bridge.exe" "%1""#
        );
    }

    #[test]
    fn installer_definitions_register_the_same_scheme() {
        // Linux: the install script writes exactly the entry this module generates.
        let script = include_str!("../packaging/linux/install-user.sh");
        let heredoc = script
            .split("<<EOF\n")
            .nth(1)
            .and_then(|rest| rest.split("\nEOF\n").next())
            .expect("desktop entry heredoc");
        assert_eq!(
            format!("{heredoc}\n").replace("$exec_path", "/opt/bridge/bridge-launcher"),
            linux_desktop_entry("/opt/bridge/bridge-launcher", "bridge")
        );
        // Windows: the MSI writes the HKCU values of windows_protocol_entries, at the launcher.
        let wxs = include_str!("../packaging/windows/bridge.wxs");
        for (key, name, _) in windows_protocol_entries("[INSTALLDIR]bridge-launcher.exe") {
            assert!(wxs.contains(&format!(r#"Key="{key}""#)), "{key}");
            if !name.is_empty() {
                assert!(wxs.contains(&format!(r#"Name="{name}""#)), "{name}");
            }
        }
        assert!(wxs.contains("Value=\"URL:bridge\""));
        assert!(wxs.contains("&quot;[INSTALLDIR]bridge-launcher.exe&quot; &quot;%1&quot;"));
        assert!(wxs.contains("--bridge-shell-init $(var.Version) bridge-gpui.exe"));
        // macOS: CFBundleURLSchemes carries the scheme, the bundle runs the launcher.
        let plist = include_str!("../packaging/macos/Info.plist");
        assert!(plist.contains(
            "<key>CFBundleURLSchemes</key>\n      <array>\n        <string>bridge</string>"
        ));
        assert!(
            plist.contains("<key>CFBundleExecutable</key>\n  <string>bridge-launcher</string>")
        );
    }

    #[test]
    fn writes_the_desktop_entry_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let path = write_linux_desktop_entry(dir.path(), "/usr/bin/bridge").unwrap();
        let text = std::fs::read_to_string(path).unwrap();
        assert!(text.starts_with("[Desktop Entry]\n"));
        assert!(text.contains("Exec=/usr/bin/bridge %u\n"));
    }
}
