//! Notices of the operating system, for the time the window is not in front.
//!
//! * Linux: `org.freedesktop.Notifications` on the session bus.
//! * Windows: toasts. An app needs a name in the registry for them (`HKCU\Software\Classes\AppUserModelId`).
//! * macOS: `osascript`. The user notification framework refuses an app without a signature; until
//!   there is one, a click on the notice does not lead back and it cannot be taken away again.
//!
//! A desktop without a notification service is not fatal: the notices are in the window as well.

use std::sync::mpsc::{Receiver, Sender, channel};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Notice {
    /// A second one with the same tag takes the place of the first; a click gives it back.
    pub tag: String,
    pub title: String,
    pub body: String,
    /// Stays until it is answered (a call that rings), where the system can do that.
    pub urgent: bool,
}

#[derive(Debug)]
enum Msg {
    Show(Notice),
    Withdraw(String),
}

#[derive(Debug)]
pub struct Notifier {
    todo: Sender<Msg>,
    clicked: Receiver<String>,
}

/// Longer ones are cut: a name is chosen by somebody else.
const TITLE_CHARS: usize = 160;
const BODY_CHARS: usize = 500;

fn plain(text: &str, max: usize) -> String {
    let text = text.chars().map(|c| if c.is_control() { ' ' } else { c });
    text.take(max).collect()
}

/// For the systems that read markup.
#[cfg(any(windows, all(unix, not(target_os = "macos"))))]
fn escaped(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c => out.push(c),
        }
    }
    out
}

impl Notifier {
    pub fn start() -> Self {
        Self::start_with(None)
    }

    /// `place`: the bus address (Linux) or the application id (Windows) of a test.
    fn start_with(place: Option<String>) -> Self {
        let (todo, work) = channel();
        let (click, clicked) = channel();
        let run = move || {
            if let Err(why) = system::run(place, &work, click) {
                eprintln!("system notifications unavailable: {why}");
            }
        };
        let thread = std::thread::Builder::new().name("bridge-notices".into());
        if let Err(why) = thread.spawn(run) {
            eprintln!("system notifications unavailable: {why}");
        }
        Self { todo, clicked }
    }

    pub fn show(&self, notice: Notice) {
        let notice = Notice {
            title: plain(&notice.title, TITLE_CHARS),
            body: plain(&notice.body, BODY_CHARS),
            ..notice
        };
        let _ = self.todo.send(Msg::Show(notice));
    }

    pub fn withdraw(&self, tag: &str) {
        let _ = self.todo.send(Msg::Withdraw(tag.into()));
    }

    /// The tags of the notices that were clicked since the last time.
    pub fn clicked(&self) -> Vec<String> {
        self.clicked.try_iter().take(32).collect()
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod system {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    use zbus::blocking::{Connection, MessageIterator, connection::Builder};
    use zbus::zvariant::Value;
    use zbus::{MatchRule, message::Type};

    use super::{Msg, Notice, Receiver, Sender, escaped};

    const NAME: &str = "org.freedesktop.Notifications";
    const PATH: &str = "/org/freedesktop/Notifications";

    type Shown = Arc<Mutex<HashMap<u32, String>>>;

    fn show(bus: &Connection, notice: &Notice, markup: bool, replaces: u32) -> zbus::Result<u32> {
        let body = match markup {
            true => escaped(&notice.body),
            false => notice.body.clone(),
        };
        let urgency = Value::from(if notice.urgent { 2_u8 } else { 1 });
        let hints = HashMap::from([
            ("urgency", urgency),
            ("desktop-entry", Value::from("bridge")),
        ]);
        let actions = ["default", ""];
        let args = (
            "Bridge",
            replaces,
            "bridge",
            &notice.title,
            body,
            actions.as_slice(),
            hints,
            -1_i32,
        );
        let reply = bus.call_method(Some(NAME), PATH, Some(NAME), "Notify", &args)?;
        reply.body().deserialize()
    }

    fn listen(bus: &Connection, shown: Shown, click: Sender<String>) -> zbus::Result<()> {
        let rule = MatchRule::builder().msg_type(Type::Signal);
        let rule = rule.interface(NAME)?.path(PATH)?.build();
        let signals = MessageIterator::for_match_rule(rule, bus, None)?;
        std::thread::spawn(move || {
            for signal in signals.flatten() {
                let header = signal.header();
                let member = header.member().map(|m| m.as_str());
                if member == Some("ActionInvoked") {
                    let id = signal.body().deserialize::<(u32, String)>().map(|a| a.0);
                    let tag = id.ok().and_then(|id| shown.lock().unwrap().remove(&id));
                    if tag.is_some_and(|tag| click.send(tag).is_err()) {
                        return;
                    }
                } else if member == Some("NotificationClosed")
                    && let Ok((id, _)) = signal.body().deserialize::<(u32, u32)>()
                {
                    shown.lock().unwrap().remove(&id);
                }
            }
        });
        Ok(())
    }

    pub(super) fn run(
        address: Option<String>,
        work: &Receiver<Msg>,
        click: Sender<String>,
    ) -> Result<(), String> {
        let bus = match address {
            Some(address) => Builder::address(address.as_str()).and_then(Builder::build),
            None => Connection::session(),
        };
        let bus = bus.map_err(|e| e.to_string())?;
        let shown = Shown::default();
        listen(&bus, shown.clone(), click).map_err(|e| e.to_string())?;
        let mut markup = None;
        for msg in work {
            let tag = match &msg {
                Msg::Show(notice) => &notice.tag,
                Msg::Withdraw(tag) => tag,
            };
            // Held until the answer is noted: a click that follows the answer at once waits here,
            // instead of being lost, or undone by the note.
            let mut shown = shown.lock().unwrap();
            let old = shown.iter().find_map(|(id, of)| {
                let same = of == tag;
                same.then_some(*id)
            });
            match (&msg, old) {
                (Msg::Show(notice), old) => {
                    // Asked when it is needed: the service starts with the first question.
                    let markup = *markup.get_or_insert_with(|| {
                        let can =
                            bus.call_method(Some(NAME), PATH, Some(NAME), "GetCapabilities", &());
                        let can = can.and_then(|c| c.body().deserialize::<Vec<String>>());
                        can.is_ok_and(|can| can.iter().any(|c| c == "body-markup"))
                    });
                    match show(&bus, notice, markup, old.unwrap_or(0)) {
                        Ok(id) => {
                            shown.insert(id, notice.tag.clone());
                        }
                        Err(why) => eprintln!("a notice could not be shown: {why}"),
                    }
                }
                (Msg::Withdraw(_), Some(id)) => {
                    shown.remove(&id);
                    let args = &(id,);
                    let _ =
                        bus.call_method(Some(NAME), PATH, Some(NAME), "CloseNotification", args);
                }
                (Msg::Withdraw(_), None) => {}
            }
        }
        Ok(())
    }
}

#[cfg(windows)]
mod system {
    use std::collections::HashMap;

    use windows::{
        Data::Xml::Dom::XmlDocument,
        Foundation::TypedEventHandler,
        UI::Notifications::{ToastNotification, ToastNotificationManager},
        core::HSTRING,
    };

    use super::{Msg, Notice, Receiver, Sender, escaped};

    const APP_ID: &str = "Bridge.Desktop";

    pub(super) fn key(app_id: &str) -> String {
        format!(r"Software\Classes\AppUserModelId\{app_id}")
    }

    pub(super) fn xml(notice: &Notice) -> String {
        let scenario = match notice.urgent {
            true => r#" scenario="reminder""#,
            false => "",
        };
        // Windows ignores the scenario of a toast without a button.
        let actions = match notice.urgent {
            true => {
                r#"<actions><action content="Bridge" arguments="open" activationType="foreground"/></actions>"#
            }
            false => "",
        };
        format!(
            r#"<toast{scenario}><visual><binding template="ToastGeneric"><text>{}</text><text>{}</text></binding></visual>{actions}</toast>"#,
            escaped(&notice.title),
            escaped(&notice.body),
        )
    }

    fn toast(notice: &Notice, click: &Sender<String>) -> windows::core::Result<ToastNotification> {
        let document = XmlDocument::new()?;
        document.LoadXml(&HSTRING::from(xml(notice)))?;
        let toast = ToastNotification::CreateToastNotification(&document)?;
        let (click, tag) = (click.clone(), notice.tag.clone());
        toast.Activated(&TypedEventHandler::new(move |_, _| {
            let _ = click.send(tag.clone());
            Ok(())
        }))?;
        Ok(toast)
    }

    pub(super) fn run(
        app_id: Option<String>,
        work: &Receiver<Msg>,
        click: Sender<String>,
    ) -> Result<(), String> {
        let app_id = app_id.as_deref().unwrap_or(APP_ID);
        let user = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
        let (name, _) = user.create_subkey(key(app_id)).map_err(|e| e.to_string())?;
        name.set_value("DisplayName", &"Bridge")
            .map_err(|e| e.to_string())?;
        let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id));
        let notifier = notifier.map_err(|e| e.to_string())?;
        let mut shown: HashMap<String, ToastNotification> = HashMap::new();
        for msg in work {
            let tag = match &msg {
                Msg::Show(notice) => &notice.tag,
                Msg::Withdraw(tag) => tag,
            };
            if let Some(old) = shown.remove(tag) {
                let _ = notifier.Hide(&old);
            }
            let Msg::Show(notice) = msg else { continue };
            let made = toast(&notice, &click).and_then(|toast| {
                notifier.Show(&toast)?;
                Ok(toast)
            });
            match made {
                Ok(toast) => {
                    shown.insert(notice.tag, toast);
                }
                Err(why) => eprintln!("a notice could not be shown: {why}"),
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod system {
    use std::process::{Command, Stdio};

    use super::{Msg, Notice, Receiver, Sender};

    /// The texts are arguments, never part of the script.
    pub(super) fn command(notice: &Notice) -> Command {
        let mut command = Command::new("/usr/bin/osascript");
        for line in [
            "on run argv",
            "display notification (item 2 of argv) with title (item 1 of argv)",
            "end run",
        ] {
            command.args(["-e", line]);
        }
        command.arg("--").arg(&notice.title).arg(&notice.body);
        command.stdin(Stdio::null()).stdout(Stdio::null());
        command
    }

    /// What is on screen stays there, so nothing goes there that was withdrawn or replaced while it
    /// waited.
    pub(super) fn current(waiting: impl Iterator<Item = Msg>) -> Vec<Notice> {
        let mut notices: Vec<Notice> = vec![];
        for msg in waiting {
            let tag = match &msg {
                Msg::Show(notice) => &notice.tag,
                Msg::Withdraw(tag) => tag,
            };
            notices.retain(|notice| &notice.tag != tag);
            if let Msg::Show(notice) = msg {
                notices.push(notice);
            }
        }
        notices
    }

    pub(super) fn run(
        _: Option<String>,
        work: &Receiver<Msg>,
        _click: Sender<String>,
    ) -> Result<(), String> {
        for msg in work {
            for notice in current([msg].into_iter().chain(work.try_iter())) {
                let status = command(&notice).status().map_err(|e| e.to_string())?;
                if !status.success() {
                    eprintln!("a notice could not be shown: {status}");
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notice(body: &str) -> Notice {
        Notice {
            tag: "call".into(),
            title: "Ayşe".into(),
            body: body.into(),
            urgent: true,
        }
    }

    #[test]
    fn a_text_is_cut_and_has_no_control_characters() {
        assert_eq!(plain("a\nb\u{7}c", 4), "a b ");
        assert_eq!(plain("ğğğ", 2), "ğğ");
    }

    #[cfg(windows)]
    #[test]
    fn a_name_cannot_add_markup() {
        let xml = system::xml(&notice(r#"</text><image src="http://x"/>&"#));
        assert!(!xml.contains("<image"), "{xml}");
        let document = windows::Data::Xml::Dom::XmlDocument::new().unwrap();
        document.LoadXml(&xml.as_str().into()).expect("valid XML");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_call_that_stopped_ringing_is_not_shown_late() {
        let of = |tag: &str, body| Notice {
            tag: tag.into(),
            ..notice(body)
        };
        let waiting = [
            Msg::Show(of("call", "1")),
            Msg::Show(of("dm", "2")),
            Msg::Withdraw("call".into()),
            Msg::Show(of("dm", "3")),
        ];
        assert_eq!(system::current(waiting.into_iter()), [of("dm", "3")]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_name_cannot_become_part_of_the_script() {
        let command = system::command(&notice(r#"" & (do shell script "x")"#));
        let args: Vec<_> = command.get_args().map(|a| a.to_string_lossy()).collect();
        assert_eq!(args[6], "--");
        assert_eq!(args[8], r#"" & (do shell script "x")"#);
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    mod bus {
        use super::*;
        use std::io::{BufRead, BufReader};
        use std::process::{Child, Command, Stdio};
        use std::time::{Duration, Instant};
        use zbus::blocking::{Connection, connection::Builder};

        struct Bus(Child, String);

        impl Bus {
            fn start() -> Self {
                let mut bus = Command::new("dbus-daemon")
                    .args(["--session", "--nofork", "--print-address"])
                    .stdout(Stdio::piped())
                    .spawn()
                    .expect("dbus-daemon");
                let mut address = String::new();
                let mut out = BufReader::new(bus.stdout.take().unwrap());
                out.read_line(&mut address).unwrap();
                Bus(bus, address.trim().into())
            }
        }

        impl Drop for Bus {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        /// A desktop's notification service, as far as it is used here.
        struct Desktop(Sender<String>);

        #[zbus::interface(name = "org.freedesktop.Notifications")]
        impl Desktop {
            fn get_capabilities(&self) -> Vec<String> {
                vec!["body-markup".into(), "actions".into()]
            }

            #[allow(clippy::too_many_arguments, reason = "the interface has them")]
            fn notify(
                &self,
                _app: String,
                replaces: u32,
                _icon: String,
                title: String,
                body: String,
                _actions: Vec<String>,
                _hints: std::collections::HashMap<String, zbus::zvariant::OwnedValue>,
                _timeout: i32,
            ) -> u32 {
                let _ = self.0.send(format!("show {replaces} {title}: {body}"));
                7
            }

            fn close_notification(&self, id: u32) {
                let _ = self.0.send(format!("close {id}"));
            }
        }

        fn desktop(bus: &Bus, log: Sender<String>) -> Connection {
            let builder = Builder::address(bus.1.as_str()).unwrap();
            let builder = builder.name(system_name()).unwrap();
            let builder = builder.serve_at("/org/freedesktop/Notifications", Desktop(log));
            builder.unwrap().build().unwrap()
        }

        fn system_name() -> &'static str {
            "org.freedesktop.Notifications"
        }

        #[test]
        fn notices_are_shown_replaced_clicked_and_taken_away() {
            let limit = Duration::from_secs(10);
            let bus = Bus::start();
            let (log, seen) = channel();
            let desktop = desktop(&bus, log);
            let notifier = Notifier::start_with(Some(bus.1.clone()));
            notifier.show(notice("<b>çalıyor</b>"));
            let shown = seen.recv_timeout(limit).unwrap();
            assert_eq!(shown, "show 0 Ayşe: &lt;b&gt;çalıyor&lt;/b&gt;");
            notifier.show(notice("hâlâ"));
            let shown = seen.recv_timeout(limit).unwrap();
            assert_eq!(shown, "show 7 Ayşe: hâlâ", "in the same place");

            let path = "/org/freedesktop/Notifications";
            let click = |action: &str| {
                desktop
                    .emit_signal(
                        None::<&str>,
                        path,
                        system_name(),
                        "ActionInvoked",
                        &(7_u32, action),
                    )
                    .unwrap();
            };
            // Once, and at once: the answer with the id may still be on its way.
            click("default");
            let until = Instant::now() + limit;
            let mut clicked = vec![];
            while clicked.is_empty() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(5));
                clicked = notifier.clicked();
            }
            assert_eq!(clicked, ["call"]);

            notifier.show(notice("yine"));
            assert_eq!(seen.recv_timeout(limit).unwrap(), "show 0 Ayşe: yine");
            notifier.withdraw("call");
            assert_eq!(seen.recv_timeout(limit).unwrap(), "close 7");
            notifier.withdraw("call");
            notifier.show(notice("son"));
            assert_eq!(seen.recv_timeout(limit).unwrap(), "show 0 Ayşe: son");
        }

        #[test]
        fn a_desktop_without_the_service_is_no_error_for_the_app() {
            let notifier = Notifier::start_with(Some("unix:path=/nowhere".into()));
            notifier.show(notice("x"));
            notifier.withdraw("call");
            assert!(notifier.clicked().is_empty());
        }
    }
}
