//! Friends and blocking, the pinned messages of the open channel, and saved messages with
//! reminders. Pure reducer + backend commands, like `messaging`; the panels are in `view`.
//!
//! After every change the list is read again: what is shown is what the server has. An answer to
//! anything but the newest request is dropped.

mod appeal_view;
mod appeals;
mod asset_view;
mod assets;
mod bot_view;
mod bots;
mod channels;
mod cup_view;
mod cups;
mod events;
mod forum;
mod game_view;
mod games;
mod groups;
mod later;
mod member_view;
mod members;
mod package_view;
mod packages;
mod page_view;
mod pages;
mod polls;
mod profile;
mod reaction_role_view;
mod reaction_roles;
mod security;
pub(crate) mod security_view;
mod servers;
pub(crate) mod shared_look;
pub(crate) mod view;

pub(crate) use appeals::refusal as appeal_refusal;
pub use appeals::{AppealChange, AppealPage, AppealStep, Appeals};
pub use assets::{
    Assets, LOUDNESS, Loudness, Naming, STICKER_NAME_MAX, SoundChange, StickerChange,
};
pub use bots::{BotChange, BotPage, BotScope, BotWriting, Bots};
pub use channels::{BITRATES, CategoryChange, Rules, heading_above};
pub(crate) use cups::refusal as cup_refused;
pub use cups::{CupAsk, CupChange, Cups, opponent};
pub use events::{EventChange, EventHere, EventPage, EventRef, EventWriting, Events, event_ref};
pub use forum::{Forum, ForumChange};
pub use games::{Found, Games, How, SeekEvent};
pub use groups::{GROUP_MOST, GroupAsk, GroupChange, GroupWriting, Groups};
pub use later::{Later, LaterChange};
pub use members::{Member, MemberChange, Members};
pub(crate) use packages::refusal as package_refusal;
pub use packages::{
    Examined, Integrity, PackageChange, PackageDone, PackageRefusal, PackageView, PackageWriting,
    Packages, Shelf,
};
pub(crate) use pages::refusal as page_refused;
pub use pages::{Draft, PageAsk, PageDone, PageRefused, PageWhy, Pages, Removal, TaskEdit};
pub use polls::{PollChange, Polls};
pub use profile::{
    BIO_MAX, DM_FROM, NAME_MAX, PRESENCES, PRONOUNS_MAX, Profile, ProfileChange, STATUS_MAX,
};
pub(crate) use reaction_roles::refusal as reaction_role_refusal;
pub use reaction_roles::{ReactionRoleChange, ReactionRoleDraft, ReactionRoles};
pub use security::{
    Security, SecurityChange, SecurityDone, SecurityPage, SecurityStep, SecurityWords,
};
pub(crate) use security_view::{client_name, passkey_name};
pub use servers::{
    Ask, CHANNEL_NAME_MAX, ChannelKind, SERVER_NAME_MAX, SLOW_SECONDS, ServerChange, Servers,
    Writing,
};

use bridge_net::{
    BlockedUser, ChannelNotes, ChannelRule, ChannelRules, EventScope, ForumPosts, ForumQuery,
    FriendRequest, GroupDm, InstalledPackage, Message, PackageQuery, Poll, ReactionRule,
    SavedDestination, SavedItem, SavedKind, ScheduledMessage, Sound, SoundQuery, StickerPack,
    Thread, User,
};

use crate::i18n::{self, Msg};
use crate::messaging::ConvKey;
use crate::state::{AppState, Command, ConnState, Delivery, Panel, Secret};
pub(crate) use view::channel_name;
use view::when;

const ADMINISTRATOR: u64 = 1 << 30;
const MANAGE_MESSAGES: u64 = 1 << 9;
const MUTE_MEMBERS: u64 = 1 << 18;
const MOVE_MEMBERS: u64 = 1 << 20;
const MANAGE_CHANNELS: u64 = 1 << 1;
const MANAGE_SERVER: u64 = 1 << 3;

/// Backend work (wrapped in `state::Command::Social`).
#[derive(Debug, Clone, PartialEq)]
pub enum Cmd {
    /// The look that a person has on every device.
    Look {
        generation: u64,
        ask: shared_look::LookAsk,
    },
    /// Make the change, if any, then read the lists.
    Friends {
        generation: u64,
        change: Option<FriendChange>,
    },
    Pins {
        generation: u64,
        channel_id: String,
    },
    /// The first members of a server, or those from `cursor` on.
    Members {
        generation: u64,
        server_id: String,
        cursor: Option<String>,
    },
    SetPin {
        server_id: String,
        channel_id: String,
        message_id: String,
        pinned: bool,
    },
    /// Make the change, if any, then read the list.
    Saved {
        generation: u64,
        change: Option<SavedChange>,
    },
    Save {
        kind: SavedKind,
        destination_id: String,
        message_id: String,
    },
    Permissions {
        server_id: String,
    },
    /// Make the change, if any, then read the posts.
    Forum {
        generation: u64,
        channel_id: String,
        query: ForumQuery,
        change: Option<ForumChange>,
    },
    /// Rankings and achievements of the games.
    Games {
        generation: u64,
        server_id: String,
    },
    /// The courses for the selected game.
    Courses {
        generation: u64,
        server_id: String,
        parkour: bool,
    },
    Cups {
        generation: u64,
        server_id: String,
        change: Option<CupChange>,
    },
    /// Do this, if anything, then read the pages and tasks of the channel.
    Pages {
        generation: u64,
        channel_id: String,
        ask: Option<PageAsk>,
    },
    /// Make the change, if any, then read the polls.
    Polls {
        generation: u64,
        channel_id: String,
        change: Option<PollChange>,
    },
    /// Make the change, if any, then read what waits to be sent.
    Later {
        generation: u64,
        change: Option<LaterChange>,
    },
    /// Make the change, if any, then read what was decided about this account and what waits for it.
    Appeals {
        generation: u64,
        server_id: Option<String>,
        change: Option<AppealChange>,
    },
    /// Make the change, if any, then read the events and who answered one of them.
    Events {
        generation: u64,
        server_id: String,
        scope: EventScope,
        people_of: Option<EventRef>,
        change: Option<EventChange>,
    },
    /// Write the event to a file for a calendar program.
    EventFile {
        of: EventRef,
        title: String,
    },
    Server {
        generation: u64,
        change: ServerChange,
    },
    /// Make the change, if any, then read what roles may do in this channel.
    Rules {
        generation: u64,
        server_id: String,
        channel_id: String,
        change: Option<ChannelRule>,
    },
    /// Make the change, if any, then read the rules of the server.
    ReactionRoles {
        generation: u64,
        server_id: String,
        change: Option<ReactionRoleChange>,
    },
    /// Make the change, then read the group.
    Group {
        generation: u64,
        change: GroupChange,
    },
    /// Make the change, if any, then read the account.
    Profile {
        generation: u64,
        change: Option<ProfileChange>,
    },
    /// Make the change, if any, then read the packs.
    /// Make the change, if any, then read what the scope says.
    Security {
        generation: u64,
        change: Option<SecurityChange>,
    },
    /// Security activity from before this time.
    OlderActivity {
        generation: u64,
        before: i64,
    },
    /// Make the change, if any, then read what the panel shows. `server` is whose plugins are shown.
    Packages {
        generation: u64,
        query: PackageQuery,
        server: Option<String>,
        change: Option<PackageChange>,
    },
    PackageDetail {
        generation: u64,
        id: String,
    },
    /// Whether what this account has was stopped.
    PackageWatch,
    Bots {
        generation: u64,
        scope: BotScope,
        change: Option<BotChange>,
    },
    Stickers {
        generation: u64,
        server_id: String,
        change: Option<StickerChange>,
    },
    SendSticker {
        server_id: String,
        channel_id: String,
        pack: String,
        sticker: String,
    },
    /// Make the change, if any, then read the sounds.
    Sounds {
        generation: u64,
        server_id: String,
        query: SoundQuery,
        change: Option<SoundChange>,
    },
    /// For the others in the voice channel.
    PlaySound {
        channel_id: String,
        sound_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FriendChange {
    Request { username: String },
    Answer { request_id: String, accept: bool },
    Remove { user_id: String },
    Block { user_id: String },
    Unblock { user_id: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SavedChange {
    Remove { id: String },
    Remind { id: String, at: Option<i64> },
}

/// Backend → state (wrapped in `state::NetEvent::Social`).
#[derive(Debug, Clone)]
pub enum Event {
    Look {
        generation: u64,
        answer: Result<shared_look::LookAnswer, String>,
    },
    /// Another device kept a look in the account.
    LookMoved(u64),
    Friends {
        generation: u64,
        /// The change that was made.
        done: Option<FriendChange>,
        /// Why the change was refused.
        refused: Option<String>,
        lists: Result<FriendLists, String>,
    },
    Pins {
        generation: u64,
        result: Result<Vec<Message>, String>,
    },
    Members {
        generation: u64,
        first: bool,
        /// And where the next begin.
        result: Result<(Vec<User>, Option<String>), String>,
    },
    MemberChanged(MemberChange),
    PinRefused,
    Saved {
        generation: u64,
        refused: bool,
        result: Result<Vec<SavedItem>, String>,
    },
    /// Whether it was new, or that it could not be saved.
    Kept(Result<bool, String>),
    Permissions {
        server_id: String,
        /// `None`: not known, asked again after the next connection.
        bits: Option<u64>,
    },
    Forum {
        generation: u64,
        created: Option<Thread>,
        /// Why the change was refused.
        refused: Option<String>,
        result: Result<ForumPosts, String>,
    },
    Cups {
        generation: u64,
        change: Option<CupChange>,
        refused: Option<String>,
        result: Result<bridge_net::Tournaments, String>,
    },
    /// Something about the tournaments of a community is different now.
    CupsChanged {
        server_id: String,
    },
    Games {
        generation: u64,
        result: Result<bridge_net::GameResults, String>,
    },
    Courses {
        generation: u64,
        result: Result<Vec<bridge_net::GameCourse>, String>,
    },
    Pages {
        generation: u64,
        ask: Option<PageAsk>,
        done: Result<PageDone, PageRefused>,
        result: Result<ChannelNotes, PageRefused>,
    },
    Polls {
        generation: u64,
        change: Option<PollChange>,
        /// Why the change was refused.
        refused: Option<String>,
        result: Result<Vec<Poll>, String>,
    },
    Later {
        generation: u64,
        change: Option<LaterChange>,
        /// Why the change was refused.
        refused: Option<String>,
        result: Result<Vec<ScheduledMessage>, String>,
    },
    Appeals {
        generation: u64,
        change: Option<AppealChange>,
        /// Why the change was refused.
        refused: Option<String>,
        result: Result<AppealPage, String>,
    },
    ReactionRoles {
        generation: u64,
        change: Option<ReactionRoleChange>,
        /// Why the change was refused.
        refused: Option<String>,
        result: Result<Vec<ReactionRule>, String>,
    },
    /// An appeal of this account came to an end.
    AppealDecided,
    Events {
        generation: u64,
        change: Option<EventChange>,
        /// Whether it was new, or why it was refused.
        made: Result<bool, String>,
        result: Result<EventPage, String>,
    },
    /// Where the file is, or why there is none.
    EventFile(Result<String, String>),
    Server {
        generation: u64,
        change: ServerChange,
        /// The new server's id, the channel's name, or the link.
        result: Result<String, String>,
    },
    /// The server asks for the password before it does this.
    ServerPassword {
        generation: u64,
        change: ServerChange,
        action: String,
        scope: String,
    },
    Rules {
        generation: u64,
        /// Why the change was refused.
        refused: Option<String>,
        result: Result<ChannelRules, String>,
    },
    Group {
        generation: u64,
        change: GroupChange,
        /// Nothing when this person is no longer in it.
        result: Result<Option<GroupDm>, String>,
    },
    Profile {
        generation: u64,
        change: Option<ProfileChange>,
        refused: Option<String>,
        me: Option<User>,
    },
    /// A scheduled message was given up on.
    LaterFailed {
        channel_id: String,
    },
    Security {
        generation: u64,
        made: Result<SecurityDone, String>,
        me: Option<User>,
        result: Result<SecurityPage, String>,
    },
    OlderActivity {
        /// Of the page it goes on from.
        generation: u64,
        result: Result<bridge_net::ActivityPage, String>,
    },
    /// One's own name or presence as the server has it now.
    OwnChanged(serde_json::Value),
    /// The server warns every open session of the account.
    AccountNotice {
        kind: String,
        client: Option<String>,
    },
    Packages {
        generation: u64,
        change: Option<PackageChange>,
        made: Result<PackageDone, PackageRefusal>,
        offset: usize,
        result: Result<Shelf, String>,
    },
    PackageDetail {
        generation: u64,
        result: Result<Examined, String>,
    },
    PackageWatch(Vec<InstalledPackage>),
    Bots {
        generation: u64,
        /// What the server says only once, when the change made something.
        made: Result<Option<Secret>, String>,
        result: Result<BotPage, String>,
    },
    Stickers {
        generation: u64,
        refused: Option<String>,
        result: Result<Vec<StickerPack>, String>,
    },
    Sounds {
        generation: u64,
        refused: Option<String>,
        result: Result<Vec<Sound>, String>,
    },
    /// Something without a list of its own did not work.
    Failed(String),
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct FriendLists {
    pub friends: Vec<User>,
    pub requests: Vec<FriendRequest>,
    pub blocked: Vec<BlockedUser>,
}

/// A list read from the server. The last one stays while it is read again, or cannot be.
#[derive(Debug)]
pub struct Listing<T> {
    pub items: Option<T>,
    pub loading: bool,
    pub error: Option<String>,
    generation: u64,
    /// A change is on its way. Its answer carries the list as it is afterwards; a second request
    /// could overtake it and show the list from before.
    changing: bool,
}

impl<T> Default for Listing<T> {
    fn default() -> Self {
        Listing {
            items: None,
            loading: false,
            error: None,
            generation: 0,
            changing: false,
        }
    }
}

impl<T> Listing<T> {
    /// False when nothing may be asked now.
    pub(crate) fn ask(&mut self, generation: u64, change: bool) -> bool {
        if self.changing {
            return false;
        }
        self.loading = true;
        self.changing = change;
        self.generation = generation;
        true
    }

    /// False for an answer to an older request.
    fn answer(&mut self, generation: u64, result: Result<T, String>) -> bool {
        if generation != self.generation {
            return false;
        }
        self.loading = false;
        self.changing = false;
        match result {
            Ok(items) => {
                self.items = Some(items);
                self.error = None;
            }
            Err(e) => self.error = Some(e),
        }
        true
    }
}

/// A change that is asked about before it is made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Confirm {
    pub change: FriendChange,
    pub name: String,
}

#[derive(Debug, Default)]
pub struct Social {
    pub friends: Listing<FriendLists>,
    pub confirm: Option<Confirm>,
    /// The name in the field was used.
    pub(crate) name_sent: bool,
    pub pins: Listing<Vec<Message>>,
    pins_of: Option<String>,
    pub members: Members,
    pub saved: Listing<Vec<SavedItem>>,
    /// The caller's permission bits, by server.
    pub(crate) permissions: Option<(String, u64)>,
    permissions_asked: Option<String>,
    pub forum: Forum,
    pub games: Games,
    pub cups: Cups,
    pub pages: Pages,
    pub polls: Polls,
    pub later: Later,
    pub events: Events,
    pub servers: Servers,
    pub rules: Rules,
    pub groups: Groups,
    pub profile: Profile,
    pub assets: Assets,
    pub bots: Bots,
    pub packages: Packages,
    pub security: Security,
    pub appeals: Appeals,
    pub reaction_roles: ReactionRoles,
    pub(crate) shared_look: shared_look::SharedLook,
    /// Counts on when the account changes, so that no answer to the last one fits.
    generation: u64,
}

impl Social {
    fn next(&mut self) -> u64 {
        self.generation += 1;
        self.generation
    }

    /// Another account, or none.
    pub(crate) fn reset(&mut self) {
        *self = Social {
            generation: self.generation,
            ..Social::default()
        };
        // What was being written belongs to the last account.
        self.polls.clear_fields = true;
        self.pages = Pages::of_another_account();
        self.later = Later::of_another_account();
        self.events = Events::of_another_account();
        self.servers = Servers::of_another_account();
        self.profile = Profile::of_another_account();
        self.assets = Assets::of_another_account();
        self.bots = Bots::of_another_account();
        self.packages = Packages::of_another_account();
        self.security = Security::of_another_account();
        self.appeals = Appeals::of_another_account();
        self.reaction_roles = ReactionRoles::of_another_account();
    }

    /// What is known stays on screen until the new answer is there.
    pub(crate) fn ask_permissions_again(&mut self) {
        self.permissions_asked = None;
    }

    /// The connection was lost. Permissions are asked for again, and no change is waited for any
    /// longer.
    pub(crate) fn interrupted(&mut self) {
        self.friends.changing = false;
        self.saved.changing = false;
        self.members.interrupted();
        self.forum.interrupted();
        self.pages.interrupted();
        self.polls.interrupted();
        self.cups.interrupted();
        self.later.interrupted();
        self.appeals.interrupted();
        self.reaction_roles.interrupted();
        self.shared_look.interrupted();
        self.events.interrupted();
        self.servers.interrupted();
        self.rules.interrupted();
        self.groups.interrupted();
        self.profile.interrupted();
        self.assets.interrupted();
        self.bots.interrupted();
        self.packages.interrupted();
        self.permissions = None;
        self.permissions_asked = None;
    }
}

impl AppState {
    /// Shows or puts away how the games ended, in the community whose world this person is in.
    pub fn toggle_game_results(&mut self) -> Vec<Command> {
        match &mut self.world {
            Some(world) if world.results.is_some() => {
                world.results = None;
                vec![]
            }
            _ => self.ask_game_results(),
        }
    }

    pub(crate) fn ask_game_results(&mut self) -> Vec<Command> {
        let Some(world) = &mut self.world else {
            return vec![];
        };
        let mut all = self.channels.iter();
        let home = all.find(|(_, list)| list.iter().any(|c| c.id == world.channel_id));
        let Some((server_id, _)) = home else {
            return vec![];
        };
        let generation = self.social.next();
        // What is there stays until the answer comes.
        let shown = world.results.take().and_then(|old| old.shown);
        world.results = Some(crate::world::Results {
            generation,
            failed: false,
            shown,
        });
        s(Cmd::Games {
            generation,
            server_id: server_id.clone(),
        })
    }

    /// Shows or puts away the courses the host may choose from.
    pub fn toggle_game_courses(&mut self) -> Vec<Command> {
        let Some(world) = &mut self.world else {
            return vec![];
        };
        let Some(game) = world.game.as_ref().filter(|g| g.can_choose_course()) else {
            return vec![];
        };
        let game_id = game.state.info.id;
        if world
            .courses
            .take()
            .is_some_and(|c| c.game_id == game_id && !c.failed)
        {
            return vec![];
        }
        let mut all = self.channels.iter();
        let home = all.find(|(_, list)| list.iter().any(|c| c.id == world.channel_id));
        let Some((server_id, _)) = home else {
            return vec![];
        };
        let generation = self.social.next();
        world.courses = Some(crate::world::Courses {
            game_id,
            generation,
            failed: false,
            list: None,
        });
        s(Cmd::Courses {
            parkour: game_id == "parkour-party",
            generation,
            server_id: server_id.clone(),
        })
    }

    fn apply_courses(
        &mut self,
        generation: u64,
        result: Result<Vec<bridge_net::GameCourse>, String>,
    ) {
        let open = self.world.as_mut().and_then(|w| w.courses.as_mut());
        let Some(open) = open.filter(|open| open.generation == generation) else {
            return;
        };
        match result {
            Ok(list) => open.list = Some(list),
            Err(_) => open.failed = true,
        }
    }

    fn apply_games(&mut self, generation: u64, result: Result<bridge_net::GameResults, String>) {
        let world = self.world.as_mut().and_then(|w| w.results.as_mut());
        let panel = self.social.games.results.as_mut().map(|(_, open)| open);
        let mut open = world.into_iter().chain(panel);
        let Some(open) = open.find(|open| open.generation == generation) else {
            return;
        };
        match result {
            Ok(results) => open.shown = Some(results),
            Err(_) => open.failed = true,
        }
    }
}

fn s(cmd: Cmd) -> Vec<Command> {
    vec![Command::Social(cmd)]
}

impl AppState {
    pub(crate) fn say(&mut self, msg: Msg) {
        self.inbox.notice = Some(i18n::t(msg).into());
    }

    pub fn load_friends(&mut self) -> Vec<Command> {
        self.change_friends(None)
    }

    fn change_friends(&mut self, change: Option<FriendChange>) -> Vec<Command> {
        let generation = self.social.next();
        if !self.social.friends.ask(generation, change.is_some()) {
            return vec![];
        }
        s(Cmd::Friends { generation, change })
    }

    pub fn request_friend(&mut self, username: &str) -> Vec<Command> {
        let username = username.trim().trim_start_matches('@');
        if username.is_empty() || self.social.friends.loading {
            return vec![];
        }
        self.change_friends(Some(FriendChange::Request {
            username: username.into(),
        }))
    }

    pub fn answer_friend(&mut self, request_id: &str, accept: bool) -> Vec<Command> {
        self.change_friends(Some(FriendChange::Answer {
            request_id: request_id.into(),
            accept,
        }))
    }

    pub fn unblock(&mut self, user_id: &str) -> Vec<Command> {
        self.change_friends(Some(FriendChange::Unblock {
            user_id: user_id.into(),
        }))
    }

    /// Ask before a friend is removed or somebody is blocked. The question is in the friends
    /// panel, which opens for it.
    pub fn ask_friend_change(&mut self, change: FriendChange, name: &str) -> Vec<Command> {
        self.social.confirm = Some(Confirm {
            change,
            name: name.into(),
        });
        if self.is_panel_open(Panel::Friends) {
            return vec![];
        }
        self.toggle_panel(Panel::Friends);
        self.load_friends()
    }

    pub fn confirm_friend_change(&mut self) -> Vec<Command> {
        let Some(change) = self.social.confirm.as_ref().map(|c| c.change.clone()) else {
            return vec![];
        };
        let commands = self.change_friends(Some(change));
        // The question stays while another change is on its way.
        if !commands.is_empty() {
            self.social.confirm = None;
        }
        commands
    }

    pub fn cancel_friend_change(&mut self) {
        self.social.confirm = None;
    }

    /// The other person of the open direct conversation, when `row_id` is theirs.
    pub fn blockable(&self, row_id: &str) -> Option<(String, String)> {
        if !matches!(self.inbox.selected, Some(ConvKey::Dm(_))) || self.is_own(row_id) {
            return None;
        }
        let log = self.current_log()?;
        let user = log.meta.get(row_id)?.author_id.clone()?;
        let row = log.rows.iter().find(|r| r.id == row_id)?;
        Some((user, row.author.clone()))
    }

    pub fn load_pins(&mut self) -> Vec<Command> {
        let Some(channel_id) = self.selected_channel.clone() else {
            return vec![];
        };
        if self.social.pins_of.as_ref() != Some(&channel_id) {
            self.social.pins = Listing::default();
            self.social.pins_of = Some(channel_id.clone());
        }
        let generation = self.social.next();
        self.social.pins.ask(generation, false);
        s(Cmd::Pins {
            generation,
            channel_id,
        })
    }

    /// The server decides; this only keeps a button that cannot work off the screen.
    pub fn can_pin(&self) -> bool {
        self.inbox.selected.is_none() && self.manages_messages()
    }

    /// Whether a call's people can be muted for everyone here. The server checks it again, in the channel.
    pub fn mutes_members(&self) -> bool {
        self.may(MUTE_MEMBERS)
    }

    /// Whether a call's people can be removed from it here. The server checks it again, in the channel.
    pub fn moves_members(&self) -> bool {
        self.may(MOVE_MEMBERS)
    }

    fn manages_messages(&self) -> bool {
        self.may(MANAGE_MESSAGES)
    }

    fn may(&self, permission: u64) -> bool {
        let known = self.social.permissions.as_ref();
        known.is_some_and(|(server, bits)| {
            Some(server) == self.selected_server.as_ref()
                && bits & (ADMINISTRATOR | permission) != 0
        })
    }

    /// The open channel, when it and not a conversation is on screen.
    pub fn channel_on_screen(&self) -> Option<&str> {
        let open = self.selected_channel.as_deref();
        open.filter(|_| self.inbox.selected.is_none())
    }

    pub fn set_pin(&mut self, message_id: &str, pinned: bool) -> Vec<Command> {
        let (true, Some(server_id), Some(channel_id)) = (
            self.can_pin(),
            self.selected_server.clone(),
            self.selected_channel.clone(),
        ) else {
            return vec![];
        };
        s(Cmd::SetPin {
            server_id,
            channel_id,
            message_id: message_id.into(),
            pinned,
        })
    }

    /// `message:pinned`. It does not name its channel: only what is on screen changes.
    pub(crate) fn pin_changed(&mut self, message_id: &str, pinned: bool) -> Vec<Command> {
        let mut here = false;
        if let Some(log) = self
            .selected_channel
            .as_ref()
            .and_then(|c| self.logs.get_mut(c))
            && let Some(meta) = log.meta.get_mut(message_id)
        {
            meta.pinned = pinned;
            here = true;
        }
        let listed = self.social.pins.items.as_ref();
        let listed = listed.is_some_and(|pins| pins.iter().any(|m| m.id == message_id));
        if self.is_panel_open(Panel::Pins) && (here || listed || pinned) {
            return self.load_pins();
        }
        vec![]
    }

    pub fn load_saved(&mut self) -> Vec<Command> {
        self.change_saved(None)
    }

    fn change_saved(&mut self, change: Option<SavedChange>) -> Vec<Command> {
        let generation = self.social.next();
        if !self.social.saved.ask(generation, change.is_some()) {
            return vec![];
        }
        s(Cmd::Saved { generation, change })
    }

    pub fn remove_saved(&mut self, id: &str) -> Vec<Command> {
        self.change_saved(Some(SavedChange::Remove { id: id.into() }))
    }

    pub fn remind_saved(&mut self, id: &str, at: Option<i64>) -> Vec<Command> {
        self.change_saved(Some(SavedChange::Remind { id: id.into(), at }))
    }

    /// Save a message of the open channel or conversation.
    pub fn save_row(&mut self, row_id: &str) -> Vec<Command> {
        let sent = self.current_log().is_some_and(|log| {
            let row = log.rows.iter().find(|r| r.id == row_id);
            row.is_some_and(|r| r.delivery == Delivery::Sent)
        });
        let (kind, destination_id) = match (&self.inbox.selected, &self.selected_channel) {
            (Some(ConvKey::Dm(id)), _) => (SavedKind::Dm, id.clone()),
            (Some(ConvKey::Group(id)), _) => (SavedKind::Group, id.clone()),
            (None, Some(id)) => (SavedKind::Channel, id.clone()),
            (None, None) => return vec![],
        };
        if !sent {
            return vec![];
        }
        s(Cmd::Save {
            kind,
            destination_id,
            message_id: row_id.into(),
        })
    }

    /// Go to the channel or the conversation a saved message is in.
    pub fn open_saved(&mut self, id: &str) -> Vec<Command> {
        let mut saved = self.social.saved.items.iter().flatten();
        let destination = saved
            .find(|i| i.id == id)
            .and_then(|i| i.destination.clone());
        match destination {
            Some(SavedDestination::Channel { channel_id }) => {
                self.offer_deep_link(&bridge_shell::deeplink::DeepLink::Channel { id: channel_id })
            }
            Some(SavedDestination::Dm { user }) => self.open_dm(&user.id),
            Some(SavedDestination::Gdm { group_id }) => {
                self.select_conversation(&ConvKey::Group(group_id))
            }
            Some(SavedDestination::Unknown) | None => vec![],
        }
    }

    /// What the open channel needs and nobody asked for yet: the permissions in the open server, and the
    /// pins of the open channel while they are shown.
    pub fn social_due(&mut self) -> Vec<Command> {
        let online = self.conn == Some(ConnState::Online) && self.me.is_some();
        let now = chrono::Utc::now().timestamp_millis();
        // Also for somebody who is in no server.
        let mut due = if online {
            let mut due = self.security_due(now);
            due.extend(self.lists_due(now));
            self.pages_of_no_channel();
            due.extend(self.appeals_due(now));
            due.extend(self.games_due());
            due.extend(self.cups_due());
            due.extend(self.look_due());
            due.extend(self.devices_due(now));
            due
        } else {
            vec![]
        };
        let channel = self.selected_channel.as_deref();
        // After a reconnection the channel stays selected before access to it is known again.
        if !online || !channel.is_some_and(|c| self.channel_is_accessible(c)) {
            return due;
        }
        if let Some(server) = self.selected_server.clone()
            && self.social.permissions_asked.as_ref() != Some(&server)
        {
            let known = self.social.permissions.take();
            self.social.permissions = known.filter(|(of, _)| *of == server);
            self.social.permissions_asked = Some(server.clone());
            due.extend(s(Cmd::Permissions { server_id: server }));
        }
        if self.is_panel_open(Panel::Pins) && self.selected_channel != self.social.pins_of {
            due.extend(self.load_pins());
        }
        due.extend(self.members_due());
        due.extend(self.seek_due());
        due.extend(self.forum_due());
        due.extend(self.pages_due(now));
        due.extend(self.polls_due(now));
        due.extend(self.events_due(now));
        due.extend(self.later_due(now));
        due.extend(self.assets_due(now));
        due.extend(self.bots_due(now));
        due.extend(self.packages_due(now));
        due
    }

    pub(crate) fn apply_social(&mut self, ev: Event) -> Vec<Command> {
        match ev {
            Event::Friends {
                generation,
                done,
                refused,
                lists,
            } => {
                if !self.social.friends.answer(generation, lists) {
                    return vec![];
                }
                match done {
                    Some(FriendChange::Request { .. }) => {
                        self.social.name_sent = true;
                        self.say(Msg::FriendRequestSent);
                    }
                    Some(FriendChange::Block { .. }) => self.say(Msg::UserBlocked),
                    _ => {}
                }
                if refused.is_some() {
                    self.social.friends.error = refused;
                }
            }
            Event::Pins { generation, result } => {
                self.social.pins.answer(generation, result);
            }
            Event::Members {
                generation,
                first,
                result,
            } => return self.apply_members(generation, first, result),
            Event::MemberChanged(change) => self.member_changed(change),
            Event::PinRefused => self.say(Msg::ActionFailed),
            Event::Forum {
                generation,
                created,
                refused,
                result,
            } => return self.apply_forum(generation, created, refused, result),
            Event::Games { generation, result } => self.apply_games(generation, result),
            Event::Courses { generation, result } => self.apply_courses(generation, result),
            Event::CupsChanged { server_id } => self.cups_changed(&server_id),
            Event::Cups {
                generation,
                change,
                refused,
                result,
            } => self.apply_cups(generation, change, refused, result),
            Event::Pages {
                generation,
                ask,
                done,
                result,
            } => self.apply_pages(generation, ask, done, result),
            Event::Polls {
                generation,
                change,
                refused,
                result,
            } => self.apply_polls(generation, change, refused, result),
            Event::Later {
                generation,
                change,
                refused,
                result,
            } => self.apply_later(generation, change, refused, result),
            Event::Appeals {
                generation,
                change,
                refused,
                result,
            } => self.apply_appeals(generation, change, refused, result),
            Event::ReactionRoles {
                generation,
                change,
                refused,
                result,
            } => self.apply_reaction_roles(generation, change, refused, result),
            Event::AppealDecided => self.appeal_decided(),
            Event::Events {
                generation,
                change,
                made,
                result,
            } => self.apply_events(generation, change, made, result),
            Event::EventFile(written) => {
                let said = match written {
                    Ok(path) => i18n::tf(Msg::EventFileSaved, &[("path", &path)]),
                    Err(why) => why,
                };
                self.inbox.notice = Some(said);
            }
            Event::Server {
                generation,
                change,
                result,
            } => return self.apply_server(generation, change, result),
            Event::ServerPassword {
                generation,
                change,
                action,
                scope,
            } => self.server_asks_password(generation, change, action, scope),
            Event::Rules {
                generation,
                refused,
                result,
            } => self.apply_rules(generation, refused, result),
            Event::Group {
                generation,
                change,
                result,
            } => return self.apply_group(generation, change, result),
            Event::Profile {
                generation,
                change,
                refused,
                me,
            } => self.apply_profile(generation, change, refused, me),
            Event::Look { generation, answer } => self.apply_look_answer(generation, answer),
            Event::LookMoved(revision) => self.look_moved(revision),
            Event::Saved {
                generation,
                refused,
                result,
            } => {
                if self.social.saved.answer(generation, result) && refused {
                    self.say(Msg::ActionFailed);
                }
            }
            Event::Stickers {
                generation,
                refused,
                result,
            } => self.apply_stickers(generation, refused, result),
            Event::Sounds {
                generation,
                refused,
                result,
            } => self.apply_sounds(generation, refused, result),
            Event::Bots {
                generation,
                made,
                result,
            } => self.apply_bots(generation, made, result),
            Event::Packages {
                generation,
                change,
                made,
                offset,
                result,
            } => return self.apply_packages(generation, change, made, offset, result),
            Event::PackageDetail { generation, result } => self.apply_package(generation, result),
            Event::PackageWatch(installs) => self.apply_package_watch(&installs),
            Event::Security {
                generation,
                made,
                me,
                result,
            } => return self.apply_security(generation, made, me, result),
            Event::OlderActivity { generation, result } => self.apply_older(generation, result),
            Event::OwnChanged(now) => self.own_changed(&now),
            Event::AccountNotice { kind, client } => {
                return self.account_notice(&kind, client.as_deref());
            }
            Event::LaterFailed { channel_id } => self.later_failed(&channel_id),
            Event::Failed(why) => self.inbox.notice = Some(why),
            Event::Kept(result) => {
                self.say(match result {
                    Ok(true) => Msg::SavedAdded,
                    Ok(false) => Msg::SavedAlready,
                    Err(_) => Msg::ActionFailed,
                });
                if result.is_ok() && self.is_panel_open(Panel::Saved) {
                    return self.load_saved();
                }
            }
            Event::Permissions { server_id, bits } => {
                if self.social.permissions_asked.as_ref() == Some(&server_id) {
                    self.social.permissions = bits.map(|bits| (server_id, bits));
                }
            }
        }
        vec![]
    }
}

#[cfg(test)]
mod tests;
