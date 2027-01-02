//! What the native Android and iOS clients share (ADR-0018). The screens are theirs; what is true
//! of a conversation, who is signed in and how the server is spoken to is decided here, once.
//!
//! * Nothing crosses as JSON and no token does: the screens cannot leak what they never get.
//! * The refresh cookie rests in the vault of the system ([`Vault`]) and nowhere else. Without a
//!   vault the person signs in again; there is no weaker place to fall back to.
//! * A screen asks for a picture of the state and is told when it changed ([`Watcher`]).

mod address;
mod attachments;
mod bridge;
mod call;
mod cues;
mod devices;
mod events;
mod find;
mod inbox;
mod kept;
mod last;
mod links;
mod market;
mod message_links;
mod notes;
mod notices;
mod offline;
mod packages;
mod page_edit;
mod pairing;
mod people;
mod pictures;
mod play;
mod polls;
mod profile;
mod push;
mod ring;
mod sealed;
mod sealed_phone;
mod security;
mod servers;
mod soundboard;
mod stage;
mod standings;
mod talk;
mod threads;
mod trouble;
mod unread;
mod video;
mod views;

pub use address::{AccountPage, account_page, server_address};
pub use attachments::{FileBytes, OPENED_AT_MOST};
pub use bridge::{Bridge, Entered, Vault, VaultError, Watcher, invite_code};
pub use call::{CallEnd, CallPerson, CallView};
pub use cues::{CUE_RATE, Cue, cue_sound, quiet_now};
pub use devices::{SessionRow, SessionsView};
pub use events::{Answer, EventRow};
pub use find::{Found, REMIND_AT_MOST_MINUTES, SavedRow};
pub use inbox::{InboxFilter, InboxRow, InboxView};
pub use links::{LinkPlace, Opened, opened_link};
pub use market::BotRow;
pub use message_links::message_links;
pub use notes::{NotesView, PageHeadRow, PageView, TaskRow};
pub use notices::Notices;
pub use packages::{
    MyPackage, PHONE_PACKAGE_KINDS, PackageRow, PackageShelf, PackageView, PackageWhole,
};
pub use page_edit::{OtherWriter, PageEditStatus, PageEditView};
pub use pairing::{PairAsk, PairOffer, Paired};
pub use people::{AskRow, BlockedRow, FriendRow, PeopleView, Presence};
pub use pictures::{PICTURES_AT_MOST, Picture};
pub use play::{
    Frame, GameControl, GameInfo, GamePress, Gesture, LookChoice, LookPart, MatchView, NameTag,
    PlayNotice, PlayView, PlayerRow, ReportWhy, RoundPhase, Stage, WorldPerson,
};
pub use polls::{PollChoice, PollRow};
pub use profile::{DmFrom, Profile};
pub use push::{PUSH_TOKEN_AT_MOST, PushService, opened_notice};
pub use ring::{RingEnd, RingPhase, RingView};
pub use sealed::{SealedStanding, SealedTrouble};
pub use sealed_phone::SealedTrust;
pub use security::{
    Authenticator, PASSKEY_NAME_AT_MOST, PASSWORD_AT_LEAST, PASSWORD_AT_MOST, PasskeyRow,
    SecurityView,
};
pub use soundboard::{SoundHeard, SoundPlayer, SoundRow};
pub use stage::{STAGE_TOPIC_MAX, StageAct, StagePersonView, StageRefusal, StageSaid, StageView};
pub use standings::{CourseRow, OwnGame, ResultsView, Round, StandingRow, TournamentRow};
pub use threads::{PostRow, ThreadView};
pub use trouble::Trouble;
pub use video::{CallPicture, CallVideo, CameraAsk, PICTURE_AT_MOST, ScreenShare, VideoCodec};
pub use views::{
    Attached, Changed, ChannelRow, ChannelSection, Delivery, DirectRow, Face, Line, Link,
    MessageRow, Person, Place, Quote, Reaction, ServerRow, TalkView,
};

uniffi::setup_scaffolding!();

/// The runtime the core's work runs on: the one the apps' async calls run in (uniffi's), kept from the first of them.
static RUNTIME: std::sync::OnceLock<tokio::runtime::Handle> = std::sync::OnceLock::new();

/// Starts work in the background, also from a call of the apps that is not async: those come on the apps' own
/// threads, where no runtime is (a bare `tokio::spawn` panics there).
pub(crate) fn spawn<F>(work: F) -> tokio::task::JoinHandle<F::Output>
where
    F: std::future::Future + Send + 'static,
    F::Output: Send + 'static,
{
    if let Ok(here) = tokio::runtime::Handle::try_current() {
        let _ = RUNTIME.set(here.clone());
        return here.spawn(work);
    }
    let runtime = RUNTIME.get_or_init(|| {
        // Nothing async was called yet: a runtime of the core's own, kept for good.
        let own = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("a runtime");
        let handle = own.handle().clone();
        std::thread::Builder::new()
            .name("bridge-core".into())
            .spawn(move || own.block_on(std::future::pending::<()>()))
            .expect("a thread");
        handle
    });
    runtime.spawn(work)
}
