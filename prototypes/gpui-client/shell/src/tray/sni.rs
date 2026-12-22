//! Linux tray: a StatusNotifierItem (KDE/freedesktop spec) with a com.canonical.dbusmenu menu,
//! served over the session bus by `ksni` (pure Rust, no GTK, so it does not interfere with
//! GPUI's own event loop). Works with KDE Plasma, GNOME with the AppIndicator extension, XFCE,
//! Cinnamon, LXQt and the wlroots status bars.

use std::sync::mpsc::Sender;

use ksni::blocking::{Handle, TrayMethods};
use ksni::menu::{CheckmarkItem, StandardItem};
use ksni::{Icon, MenuItem, ToolTip};

use super::{Entry, Rgba, TrayEvent, TrayModel, with_badge};

/// The `ksni::Tray` implementation; lives on ksni's service thread.
#[derive(Debug)]
pub struct SniTray {
    model: TrayModel,
    icon: Rgba,
    events: Sender<TrayEvent>,
}

impl ksni::Tray for SniTray {
    fn id(&self) -> String {
        "bridge".into()
    }

    fn title(&self) -> String {
        "Bridge".into()
    }

    fn activate(&mut self, _x: i32, _y: i32) {
        let _ = self.events.send(TrayEvent::Activate);
    }

    fn icon_pixmap(&self) -> Vec<Icon> {
        let icon = with_badge(&self.icon, self.model.unread);
        vec![Icon {
            width: icon.width as i32,
            height: icon.height as i32,
            data: icon.to_argb_be(),
        }]
    }

    fn tool_tip(&self) -> ToolTip {
        ToolTip {
            title: self.model.tooltip(),
            ..Default::default()
        }
    }

    fn menu(&self) -> Vec<MenuItem<Self>> {
        self.model
            .entries()
            .into_iter()
            .map(|entry| match entry {
                Entry::Separator => MenuItem::Separator,
                Entry::Item { id, label, enabled } => StandardItem {
                    label,
                    enabled,
                    activate: Box::new(move |tray: &mut SniTray| {
                        let _ = tray.events.send(TrayEvent::Menu(id, None));
                    }),
                    ..Default::default()
                }
                .into(),
                Entry::Check { id, label, checked } => CheckmarkItem {
                    label,
                    checked,
                    activate: Box::new(move |tray: &mut SniTray| {
                        let event = TrayEvent::Menu(id, Some(!checked));
                        tray.model.apply(event);
                        let _ = tray.events.send(event);
                    }),
                    ..Default::default()
                }
                .into(),
            })
            .collect()
    }
}

/// A running tray item. Dropping it removes the item from the panel.
pub struct SniBackend {
    handle: Handle<SniTray>,
}

impl std::fmt::Debug for SniBackend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SniBackend")
            .field("closed", &self.handle.is_closed())
            .finish()
    }
}

impl SniBackend {
    /// Register the tray item. Fails when there is no session bus or no SNI host (the caller
    /// then runs without a tray, as Electron does on Linux).
    pub fn spawn(
        model: TrayModel,
        icon: Rgba,
        events: Sender<TrayEvent>,
    ) -> Result<SniBackend, ksni::Error> {
        Self::spawn_inner(model, icon, events, false)
    }

    pub(crate) fn spawn_inner(
        model: TrayModel,
        icon: Rgba,
        events: Sender<TrayEvent>,
        assume_host: bool,
    ) -> Result<SniBackend, ksni::Error> {
        let tray = SniTray {
            model,
            icon,
            events,
        };
        let handle = tray.assume_sni_available(assume_host).spawn()?;
        Ok(SniBackend { handle })
    }

    /// Change the model (unread count, check states, update readiness); the panel is notified.
    pub fn update(&self, f: impl FnOnce(&mut TrayModel)) -> bool {
        self.handle.update(|tray| f(&mut tray.model)).is_some()
    }

    pub fn model(&self) -> Option<TrayModel> {
        self.handle.update(|tray| tray.model.clone())
    }
}

impl Drop for SniBackend {
    fn drop(&mut self) {
        self.handle.shutdown().wait();
    }
}

#[cfg(test)]
mod tests {
    //! Talks to the real tray service over a real session bus. Run with
    //! `dbus-run-session -- cargo test -- --ignored sni` (scripts in `shell/scripts/`).

    use super::*;
    use crate::shortcuts::Platform;
    use crate::tray::{Labels, MenuId};
    use std::collections::HashMap;
    use std::sync::mpsc;
    use std::time::Duration;
    use zbus::blocking::Connection;
    use zbus::zvariant::{OwnedValue, Structure, Value};

    fn bus_name(conn: &Connection) -> String {
        let reply = conn
            .call_method(
                Some("org.freedesktop.DBus"),
                "/org/freedesktop/DBus",
                Some("org.freedesktop.DBus"),
                "ListNames",
                &(),
            )
            .unwrap();
        let names: Vec<String> = reply.body().deserialize().unwrap();
        let prefix = format!("org.kde.StatusNotifierItem-{}-", std::process::id());
        names
            .into_iter()
            .find(|n| n.starts_with(&prefix))
            .expect("tray registered its bus name")
    }

    fn property(conn: &Connection, name: &str, prop: &str) -> OwnedValue {
        let reply = conn
            .call_method(
                Some(name),
                "/StatusNotifierItem",
                Some("org.freedesktop.DBus.Properties"),
                "Get",
                &("org.kde.StatusNotifierItem", prop),
            )
            .unwrap();
        reply.body().deserialize().unwrap()
    }

    /// label → (id, toggle-state) from the dbusmenu layout.
    fn menu(conn: &Connection, name: &str) -> HashMap<String, (i32, Option<i32>)> {
        let reply = conn
            .call_method(
                Some(name),
                "/MenuBar",
                Some("com.canonical.dbusmenu"),
                "GetLayout",
                &(0i32, -1i32, Vec::<String>::new()),
            )
            .unwrap();
        type MenuLayout = (i32, HashMap<String, OwnedValue>, Vec<OwnedValue>);
        let (_rev, (_id, _props, children)): (u32, MenuLayout) =
            reply.body().deserialize().unwrap();
        let mut out = HashMap::new();
        for child in children {
            let value = Value::from(child);
            let value = match value {
                Value::Value(inner) => *inner,
                other => other,
            };
            let fields = Structure::try_from(value).unwrap().into_fields();
            let id = i32::try_from(&fields[0]).unwrap();
            let props: HashMap<String, OwnedValue> =
                HashMap::try_from(fields[1].try_clone().unwrap()).unwrap();
            if let Some(label) = props.get("label") {
                let label = String::try_from(label.try_clone().unwrap()).unwrap();
                let toggle = props
                    .get("toggle-state")
                    .map(|v| i32::try_from(v.try_clone().unwrap()).unwrap());
                out.insert(label, (id, toggle));
            }
        }
        out
    }

    fn click(conn: &Connection, name: &str, id: i32) {
        conn.call_method(
            Some(name),
            "/MenuBar",
            Some("com.canonical.dbusmenu"),
            "Event",
            &(id, "clicked", Value::from(0i32), 0u32),
        )
        .unwrap();
    }

    #[test]
    #[ignore = "needs a D-Bus session bus: run under dbus-run-session (shell/scripts/test-sni.sh)"]
    fn sni_serves_menu_badge_and_events_over_dbus() {
        let (tx, rx) = mpsc::channel();
        let mut model = TrayModel::new(Labels::english(), Platform::Linux);
        model.unread = 0;
        let backend =
            SniBackend::spawn_inner(model, Rgba::bridge_icon(), tx, true).expect("tray service");
        let conn = Connection::session().unwrap();
        std::thread::sleep(Duration::from_millis(200));
        let name = bus_name(&conn);

        let title = String::try_from(property(&conn, &name, "Title")).unwrap();
        assert_eq!(title, "Bridge");

        let items = menu(&conn, &name);
        for label in [
            "Open Bridge",
            "Notifications",
            "Voice Diagnostics",
            "System Status",
            "Check for Updates",
            "Install Update and Restart",
            "Change Server…",
            "Quit",
        ] {
            assert!(items.contains_key(label), "menu has {label}: {items:?}");
        }
        assert_eq!(items["Notifications"].1, Some(1), "notifications checked");

        // Clicking a check item reports the new state and updates the menu.
        click(&conn, &name, items["Notifications"].0);
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(5)).unwrap(),
            TrayEvent::Menu(MenuId::Notifications, Some(false))
        );
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(menu(&conn, &name)["Notifications"].1, Some(0));

        click(&conn, &name, items["Quit"].0);
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(5)).unwrap(),
            TrayEvent::Menu(MenuId::Quit, None)
        );

        // Primary click on the icon.
        conn.call_method(
            Some(name.as_str()),
            "/StatusNotifierItem",
            Some("org.kde.StatusNotifierItem"),
            "Activate",
            &(0i32, 0i32),
        )
        .unwrap();
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(5)).unwrap(),
            TrayEvent::Activate
        );

        // The unread badge changes the published pixmap and tooltip.
        type Pixmaps = Vec<(i32, i32, Vec<u8>)>;
        let before: Pixmaps = Pixmaps::try_from(property(&conn, &name, "IconPixmap")).unwrap();
        assert!(backend.update(|m| m.unread = 3));
        std::thread::sleep(Duration::from_millis(100));
        let after: Pixmaps = Pixmaps::try_from(property(&conn, &name, "IconPixmap")).unwrap();
        assert_eq!((after[0].0, after[0].1), (32, 32));
        assert_ne!(before[0].2, after[0].2);
        type ToolTip = (String, Pixmaps, String, String);
        let (_, _, tooltip_title, _) =
            ToolTip::try_from(property(&conn, &name, "ToolTip")).unwrap();
        assert_eq!(tooltip_title, "Bridge — 3 unread");
        assert!(!backend.model().unwrap().notifications);
    }
}
