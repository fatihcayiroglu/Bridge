//! Windows notification-area icon and macOS menu-bar item, through `tray-icon`/`muda`.
//!
//! Must be created and updated on the thread that runs the platform event loop (GPUI's main
//! thread): Win32 delivers the icon's window messages there, and AppKit requires the main thread.
//! [`NativeTray::poll`] drains the click and menu events; call it from the app's event loop.

use std::collections::HashMap;

use tray_icon::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};

use super::{Entry, MenuId, Rgba, TrayEvent, TrayModel, badge_label, with_badge};

#[derive(Debug)]
pub enum NativeTrayError {
    Icon(tray_icon::BadIcon),
    Tray(tray_icon::Error),
    Menu(tray_icon::menu::Error),
}

impl std::fmt::Display for NativeTrayError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for NativeTrayError {}

pub struct NativeTray {
    icon: Rgba,
    model: TrayModel,
    tray: TrayIcon,
    checks: HashMap<MenuId, CheckMenuItem>,
}

impl std::fmt::Debug for NativeTray {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NativeTray")
            .field("model", &self.model)
            .finish_non_exhaustive()
    }
}

fn menu_for(model: &TrayModel) -> Result<(Menu, HashMap<MenuId, CheckMenuItem>), NativeTrayError> {
    let menu = Menu::new();
    let mut checks = HashMap::new();
    for entry in model.entries() {
        match entry {
            Entry::Separator => menu.append(&PredefinedMenuItem::separator()),
            Entry::Item { id, label, enabled } => menu.append(&MenuItem::with_id(
                id.as_str(),
                escape_mnemonic(&label),
                enabled,
                None,
            )),
            Entry::Check { id, label, checked } => {
                let item = CheckMenuItem::with_id(
                    id.as_str(),
                    escape_mnemonic(&label),
                    true,
                    checked,
                    None,
                );
                let result = menu.append(&item);
                checks.insert(id, item);
                result
            }
        }
        .map_err(NativeTrayError::Menu)?;
    }
    Ok((menu, checks))
}

/// muda treats `&` as a mnemonic marker; labels are plain text.
fn escape_mnemonic(label: &str) -> String {
    label.replace('&', "&&")
}

fn icon_for(icon: &Rgba, unread: u32) -> Result<tray_icon::Icon, NativeTrayError> {
    let badged = with_badge(icon, unread);
    tray_icon::Icon::from_rgba(badged.pixels, badged.width, badged.height)
        .map_err(NativeTrayError::Icon)
}

impl NativeTray {
    pub fn new(model: TrayModel, icon: Rgba) -> Result<NativeTray, NativeTrayError> {
        let (menu, checks) = menu_for(&model)?;
        let tray = TrayIconBuilder::new()
            .with_id("bridge")
            .with_menu(Box::new(menu))
            .with_menu_on_left_click(false)
            .with_tooltip(model.tooltip())
            .with_icon(icon_for(&icon, model.unread)?)
            .build()
            .map_err(NativeTrayError::Tray)?;
        let tray = NativeTray {
            icon,
            model,
            tray,
            checks,
        };
        tray.apply_title();
        Ok(tray)
    }

    fn apply_title(&self) {
        // macOS shows the count as text next to the menu-bar icon as well.
        if cfg!(target_os = "macos") {
            let label = badge_label(self.model.unread);
            self.tray
                .set_title(if label.is_empty() { None } else { Some(label) });
        }
    }

    pub fn model(&self) -> &TrayModel {
        &self.model
    }

    /// Whether the desktop can locate the registered icon right now.
    pub fn is_available(&self) -> bool {
        self.tray.rect().is_some()
    }

    /// Change the model and refresh the menu, icon and tooltip.
    pub fn update(&mut self, f: impl FnOnce(&mut TrayModel)) -> Result<(), NativeTrayError> {
        let before = self.model.clone();
        f(&mut self.model);
        if self.model.entries() != before.entries() {
            let (menu, checks) = menu_for(&self.model)?;
            self.tray.set_menu(Some(Box::new(menu)));
            self.checks = checks;
        }
        if self.model.unread != before.unread {
            self.tray
                .set_icon(Some(icon_for(&self.icon, self.model.unread)?))
                .map_err(NativeTrayError::Tray)?;
            self.apply_title();
        }
        if self.model.tooltip() != before.tooltip() {
            self.tray
                .set_tooltip(Some(self.model.tooltip()))
                .map_err(NativeTrayError::Tray)?;
        }
        Ok(())
    }

    /// Drain pending icon clicks and menu selections.
    pub fn poll(&mut self) -> Vec<TrayEvent> {
        let mut events = Vec::new();
        while let Ok(event) = TrayIconEvent::receiver().try_recv() {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                events.push(TrayEvent::Activate);
            }
        }
        while let Ok(MenuEvent { id }) = MenuEvent::receiver().try_recv() {
            let Some(menu_id) = MenuId::parse(id.as_ref()) else {
                continue;
            };
            let event = match self.checks.get(&menu_id) {
                // The platform already toggled the check mark; report the new state.
                Some(item) => TrayEvent::Menu(menu_id, Some(item.is_checked())),
                None => TrayEvent::Menu(menu_id, None),
            };
            self.model.apply(event);
            events.push(event);
        }
        events
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mnemonics_are_escaped() {
        assert_eq!(escape_mnemonic("Q&A"), "Q&&A");
        assert_eq!(escape_mnemonic("Quit"), "Quit");
    }
}
