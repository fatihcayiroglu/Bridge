//! Controller Pass in the client: one participant of a call lets another control the game they share.
//!
//! [`worker`] owns everything that decides: the host's permission session and native input, or the
//! controller's keys, for the one voice room the client is in. The view only shows the [`ControlUi`]
//! it publishes and sends [`ControlCommand`]s back, so nothing drawn on screen grants anything.

#[cfg(all(test, target_os = "linux"))]
mod live_tests;
pub(crate) mod net;
pub(crate) mod pad;
pub mod worker;

use std::collections::{BTreeMap, BTreeSet};

use bridge_controller_pass::{GameInput, GameTarget};

pub use bridge_game_input::stop::STOP_KEY_LABEL;
pub use pad::{key_code, mouse_button};

/// Lengths the host can choose, in minutes; the longest is the protocol's limit.
pub const MINUTES: [u8; 3] = [1, 3, 5];

/// What the voice session knows about the room, or `None` outside one.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Room {
    pub attempt: u64,
    pub generation: u32,
    pub channel_id: String,
    /// This client is sharing its screen.
    pub sharing: bool,
    /// The others in the room: user id → display name.
    pub people: BTreeMap<String, String>,
    /// Which of them share a screen.
    pub screens: BTreeSet<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Person {
    pub id: String,
    pub name: String,
}

impl Person {
    /// The end of the user id, which tells apart people who chose the same name.
    pub fn tag(&self) -> &str {
        let start = self.id.len().saturating_sub(4);
        self.id.get(start..).unwrap_or(&self.id)
    }
}

/// The file name of a program, which is what a host recognises.
pub fn program_name(game: &GameTarget) -> &str {
    let path = game.executable_path.as_str();
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

/// A grant as both screens show it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pass {
    pub grant_id: String,
    /// The other person.
    pub with: Person,
    /// Known once the keys are exchanged.
    pub code: Option<String>,
    pub seconds_left: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum HostUi {
    #[default]
    Idle,
    /// Someone asks. Nothing is allowed yet.
    Asked {
        request_id: String,
        viewer: Person,
        /// Programs that were in front while sharing, newest first.
        games: Vec<GameTarget>,
    },
    /// Approved. Input is refused until the host confirms the code.
    Compare {
        pass: Pass,
        game: GameTarget,
    },
    /// Confirmed, but the game has not been in front since.
    Waiting {
        pass: Pass,
        game: GameTarget,
    },
    Active {
        pass: Pass,
        game: GameTarget,
    },
    Paused {
        pass: Pass,
        game: GameTarget,
    },
    /// After an emergency stop: every request is refused until the host allows them again.
    Stopped,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum ViewerUi {
    #[default]
    Idle,
    Asking(Person),
    Compare(Pass),
    /// Confirmed here; the host has not finished, paused, or is not in the game.
    Waiting(Pass),
    Active(Pass),
}

/// Why something ended or did not start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Notice {
    /// The server refused, with its code.
    Refused(String),
    Rejected,
    NoAnswer,
    /// The other side ended it.
    EndedByOther,
    OtherLeft,
    Expired,
    /// The approved game was closed or left for another program.
    GameLeft,
    ShareEnded,
    ConnectionFailed,
    /// The key exchange failed or was tampered with.
    KeysFailed,
    /// The codes differed.
    CodeDiffers,
    /// Input could not be injected or released.
    InputFailed,
    EmergencyStopped,
    /// This machine cannot be controlled, with the reason.
    Unsupported(String),
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ControlUi {
    pub host: HostUi,
    pub viewer: ViewerUi,
    /// Whom this client could ask now.
    pub can_ask: Vec<Person>,
    pub notice: Option<Notice>,
}

impl ControlUi {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    /// The grant a controller may send input for now.
    pub fn controlling(&self) -> Option<&Pass> {
        match &self.viewer {
            ViewerUi::Active(pass) => Some(pass),
            _ => None,
        }
    }
}

/// What the person at this client decided. Everything names the request or grant it was shown with,
/// so a click that comes late cannot act on the next one.
#[derive(Debug, Clone, PartialEq)]
pub enum ControlCommand {
    Ask {
        host_id: String,
    },
    CancelAsk,
    Approve {
        request_id: String,
        game: GameTarget,
        minutes: u8,
    },
    Reject {
        request_id: String,
    },
    CodeMatches {
        grant_id: String,
    },
    CodeDiffers {
        grant_id: String,
    },
    Pause {
        grant_id: String,
    },
    Resume {
        grant_id: String,
    },
    /// The host revokes, or the controller hands back.
    End {
        grant_id: String,
    },
    EmergencyStop,
    AllowAgain,
    /// Redacted in `Debug`.
    Input(GameInput),
    /// The control pad lost the keyboard.
    PadLeft,
    DismissNotice,
}
