//! The parts of Bridge that a person can do without. A part that is switched off is offered nowhere,
//! starts nothing and asks for nothing; what was made with it stays where it is.

use std::path::PathBuf;

use serde_json::json;

use crate::draw_ui::ActivityButton;
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command, Panel};
use crate::ui::modules::Module;

#[derive(Debug, Default)]
pub struct Parts {
    file: Option<PathBuf>,
    off: Vec<Module>,
}

/// What a part makes use of, as far as somebody would want to know it before.
pub(crate) fn uses(part: Module) -> &'static [Msg] {
    match part {
        Module::Play => &[Msg::UsesServer, Msg::UsesVoice],
        Module::World => &[
            Msg::UsesServer,
            Msg::UsesVoice,
            Msg::UsesCard,
            Msg::UsesPads,
        ],
        Module::Media => &[Msg::UsesServer, Msg::UsesSpeaker, Msg::UsesFiles],
        Module::Messages => &[
            Msg::UsesServer,
            Msg::UsesMicrophone,
            Msg::UsesFiles,
            Msg::UsesDisk,
        ],
        Module::Knowledge | Module::Studio => &[Msg::UsesServer, Msg::UsesDisk],
        Module::Identity | Module::Connect => &[Msg::UsesServer, Msg::UsesFiles],
        Module::Center => &[Msg::UsesDisk],
        Module::Discover | Module::Workspace | Module::Automation | Module::Safety => {
            &[Msg::UsesServer]
        }
    }
}

/// Without these nobody could write, stay safe, or switch a part on again.
pub(crate) fn may_go(part: Module) -> bool {
    matches!(
        part,
        Module::Play
            | Module::World
            | Module::Workspace
            | Module::Knowledge
            | Module::Media
            | Module::Automation
    )
}

impl AppState {
    /// Take what `file` says, and keep later choices in it.
    pub fn keep_parts_in(&mut self, file: PathBuf) {
        let kept = crate::kept::settings(&file).unwrap_or_default();
        let off = kept["off"].as_array().into_iter().flatten();
        let off = off.filter_map(|key| Module::named(key.as_str()?));
        self.parts.off = off.filter(|part| may_go(*part)).collect();
        self.parts.file = Some(file);
    }

    pub(crate) fn part_on(&self, part: Module) -> bool {
        !self.parts.off.contains(&part)
    }

    pub(crate) fn panel_on(&self, panel: Panel) -> bool {
        // Nobody is left without a way to find something.
        panel == Panel::Search || Module::of(panel).is_none_or(|part| self.part_on(part))
    }

    /// Something of it goes on now.
    pub(crate) fn part_runs(&self, part: Module) -> bool {
        let live = match part {
            Module::World => self.world.is_some(),
            Module::Play => {
                self.chess.is_some() || self.draw_activity.is_some() || self.watch.is_some()
            }
            Module::Messages => true,
            _ => false,
        };
        live || self.active_panel.and_then(Module::of) == Some(part)
    }

    /// Switch `part` on or off. What runs of it ends; nothing that was made is deleted.
    pub(crate) fn switch_part(&mut self, part: Module, on: bool) -> Vec<Command> {
        if !may_go(part) || self.part_on(part) == on {
            return vec![];
        }
        let mut last = vec![];
        if on {
            self.parts.off.retain(|p| *p != part);
        } else {
            match part {
                Module::World => {
                    let inside = self.world.is_some() || self.world_joining;
                    let left = self.leave_world();
                    last = if inside { left } else { vec![] };
                }
                // A game of chess that has begun is played to its end.
                Module::Play => {
                    last.extend(self.leave_draw_activity());
                    last.extend(self.leave_watch());
                }
                _ => {}
            }
            self.parts.off.push(part);
            if self.active_panel.is_some_and(|panel| !self.panel_on(panel)) {
                self.active_panel = None;
            }
        }
        self.keep_parts();
        last
    }

    fn keep_parts(&mut self) {
        let Some(file) = &self.parts.file else {
            return;
        };
        let off: Vec<_> = self.parts.off.iter().map(|part| part.key()).collect();
        let kept = json!({ "off": off }).to_string();
        if let Err(why) = bridge_shell::fsutil::write_atomic(file, kept.as_bytes()) {
            eprintln!("which parts are switched off could not be kept: {why}");
            self.inbox.notice = Some(i18n::t(Msg::ActionFailed).into());
        }
    }

    /// Say why nothing opened, and where to change it.
    pub(crate) fn part_is_off(&mut self, panel: Panel) {
        if let Some(part) = Module::of(panel) {
            let name = [("name", i18n::t(part.title()))];
            self.inbox.notice = Some(i18n::tf(Msg::PartIsOff, &name));
        }
    }
}

impl ActivityButton {
    /// It would begin or join something of a part that is switched off.
    pub(crate) fn is_off(self, state: &AppState) -> bool {
        !matches!(self, Self::DrawLeave | Self::WatchLeave) && !state.part_on(Module::Play)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{VoicePhase, VoiceUi};

    #[test]
    fn a_part_that_is_off_is_offered_nowhere_and_comes_back_as_it_was() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("parts.json");
        let mut s = AppState::default();
        s.keep_parts_in(file.clone());
        s.features.social_world = true;
        assert!(s.games_offered() && s.panel_on(Panel::Pages));

        s.toggle_panel(Panel::Pages);
        s.switch_part(Module::Knowledge, false);
        s.switch_part(Module::World, false);
        assert_eq!(s.active_panel, None, "what is off is not left open");
        assert!(!s.games_offered() && !s.panel_on(Panel::Pages));
        assert!(s.panel_on(Panel::Search) && s.panel_on(Panel::Center));
        s.toggle_panel(Panel::Pages);
        assert_eq!(s.active_panel, None);
        assert!(s.inbox.notice.take().is_some(), "the person is told why");

        // It is so after the next start, for whoever signs in.
        let mut later = AppState::default();
        later.keep_parts_in(file.clone());
        later.forget_account();
        assert!(!later.part_on(Module::World) && !later.part_on(Module::Knowledge));
        later.switch_part(Module::Knowledge, true);
        later.toggle_panel(Panel::Pages);
        assert!(later.is_panel_open(Panel::Pages));

        // A file cannot take away what nobody can do without.
        std::fs::write(&file, r#"{"off":["center","messages","media","new",3]}"#).unwrap();
        let mut other = AppState::default();
        other.keep_parts_in(file);
        assert!(other.part_on(Module::Center) && other.part_on(Module::Messages));
        assert!(!other.part_on(Module::Media));
        assert!(other.switch_part(Module::Safety, false).is_empty());
        assert!(other.part_on(Module::Safety));
    }

    #[test]
    fn what_runs_of_a_part_ends_with_it() {
        let mut s = AppState::default();
        s.voice = Some(VoiceUi {
            channel_id: "v1".into(),
            phase: VoicePhase::Connected,
            sent_frames: 0,
            peers: 1,
            received_rtp: 0,
            lost_rtp: 0,
        });
        s.features.social_world = true;
        assert!(s.world_offered());
        assert!(ActivityButton::DrawStart.visible(&s));
        s.world_joining = true;
        let sent = s.switch_part(Module::World, false);
        assert!(!s.world_shown(), "{sent:?}");
        assert!(matches!(sent[..], [Command::World { .. }]), "{sent:?}");
        s.switch_part(Module::Play, false);
        assert!(!ActivityButton::DrawStart.visible(&s));
        assert!(!ActivityButton::WatchStart.visible(&s));
    }
}
