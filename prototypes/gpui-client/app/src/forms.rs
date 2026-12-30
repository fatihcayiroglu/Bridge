//! The forms: sign-in, its second factor, the password asked again before a protected action,
//! and the report of a message. One description of what a form offers now, read by the drawing
//! and by the accessibility tree, so neither shows something the other does not.

use gpui::{
    ClickEvent, Context, Entity, Focusable, FontWeight, IntoElement, Window,
    accessibility::accesskit::{Action, Live, Node, NodeId, Role, Toggled},
    div,
    prelude::*,
};

use bridge_net::{Repeat, Verdict};
use bridge_text_field::TextField;

use crate::a11y;
use crate::i18n::{self, Locale, Msg};
use crate::messaging::report::Reason;
use crate::social::{
    AppealStep, BotWriting, ChannelKind, EventWriting, GroupWriting, Naming, PackageView,
    PackageWriting, Writing,
};
use crate::state::{AppState, Panel, SignIn};
use crate::theme;
use crate::ui::ClientView;

const BASE: u64 = 9_000_300;
pub const FORM: NodeId = NodeId(BASE);
/// What went wrong. There as long as the form is, so that a change is announced.
pub const ERROR: NodeId = NodeId(BASE + 1);
const HINT: NodeId = NodeId(BASE + 2);
const FIELD_BASE: u64 = BASE + 10;
const BUTTON_BASE: u64 = BASE + 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Field {
    User,
    Password,
    Code,
    StepUpPassword,
    ReportDetail,
    FriendName,
    PostTitle,
    PostText,
    PostTags,
    ForumSearch,
    PageTitle,
    PageText,
    TaskTitle,
    TaskName,
    TaskDue,
    PollQuestion,
    PollOptions,
    CupName,
    LaterText,
    LaterTime,
    AppealText,
    AppealAnswer,
    ReactionEmoji,
    ServerName,
    InviteCode,
    ChannelName,
    ChannelTopic,
    CategoryName,
    DisplayName,
    Bio,
    Pronouns,
    StatusText,
    GroupName,
    EventTitle,
    EventAbout,
    EventPlace,
    EventStart,
    EventEnd,
    EventTimes,
    EventGuest,
    AssetName,
    StageTopic,
    BotName,
    BotAbout,
    PackageWords,
    PackageName,
    PackageReport,
    RoleName,
    RoleColor,
    AccountPassword,
    NewPassword,
    RepeatPassword,
    ProofCode,
    EmailAddress,
    PasskeyName,
    /// What the owner calls a session they mark as their own device.
    DeviceName,
    PairCode,
    Icon,
    FeedAddress,
    FeedSecret,
    LookColour,
    LookFont,
    LookName,
    RuleFrom,
    RuleTo,
    MemberFilter,
    SearchText,
    RuleWords,
    RuleLimit,
    RuleWindow,
    RuleMinutes,
    /// These two are drawn by the panels themselves.
    MemberMeant,
    ActionReason,
    SealedCode,
    SealedKey,
    /// The film of Watch Together: it belongs to no form.
    WatchVideo,
    WatchWords,
    SoundSearch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Button {
    SignIn,
    Verify,
    Back,
    StepUp,
    CancelStepUp,
    ReasonSpam,
    ReasonHarassment,
    ReasonHate,
    ReasonSexual,
    ReasonViolence,
    ReasonOther,
    SendReport,
    CancelReport,
    AddFriend,
    CreatePost,
    CancelPost,
    SearchForum,
    SavePage,
    /// Over what somebody else wrote meanwhile, which was shown.
    KeepPage,
    CancelPage,
    AddTask,
    SaveTask,
    CancelTask,
    CreatePoll,
    CancelPoll,
    CreateCup,
    CancelCup,
    SendLater,
    CreateServer,
    JoinServer,
    KindText,
    KindVoice,
    KindForum,
    KindStage,
    CreateChannel,
    CancelServer,
    SaveServer,
    SaveChannel,
    SaveProfile,
    SaveStatus,
    CreateGroup,
    SaveGroup,
    CancelGroup,
    EventOnce,
    EventDaily,
    EventWeekly,
    EventMonthly,
    CreateEvent,
    SaveEvent,
    InviteGuest,
    CancelEvent,
    ChooseStickers,
    SaveAsset,
    CancelAsset,
    SaveTopic,
    CancelTopic,
    SaveBot,
    CancelBot,
    FindPackages,
    CreateFromPackage,
    ReportPackage,
    CancelPackage,
    SaveRole,
    CancelRole,
    DoSecurity,
    CancelSecurity,
    DoSealed,
    CancelSealed,
    SavePost,
    RenameLook,
    AddHours,
    Search,
    SearchHere,
    SearchEverywhere,
    SaveRule,
    CancelRule,
    SendAppeal,
    AppealMistaken,
    AppealTooHarsh,
    AppealNewInformation,
    AppealCorrect,
    CancelAppeal,
    SaveReactionRole,
    CancelReactionRole,
    PairAgain,
    PairAllow,
    PairRefuse,
}

impl Field {
    /// Drawn by its panel, not with the form.
    fn stands_apart(self) -> bool {
        matches!(
            self,
            Field::MemberMeant | Field::ActionReason | Field::SoundSearch
        )
    }

    pub const ALL: [Field; 78] = [
        Field::User,
        Field::Password,
        Field::Code,
        Field::StepUpPassword,
        Field::ReportDetail,
        Field::FriendName,
        Field::PostTitle,
        Field::PostText,
        Field::PostTags,
        Field::ForumSearch,
        Field::PageTitle,
        Field::PageText,
        Field::TaskTitle,
        Field::TaskName,
        Field::TaskDue,
        Field::PollQuestion,
        Field::PollOptions,
        Field::CupName,
        Field::LaterText,
        Field::LaterTime,
        Field::AppealText,
        Field::AppealAnswer,
        Field::ReactionEmoji,
        Field::ServerName,
        Field::InviteCode,
        Field::ChannelName,
        Field::ChannelTopic,
        Field::CategoryName,
        Field::DisplayName,
        Field::Bio,
        Field::Pronouns,
        Field::StatusText,
        Field::GroupName,
        Field::EventTitle,
        Field::EventAbout,
        Field::EventPlace,
        Field::EventStart,
        Field::EventEnd,
        Field::EventTimes,
        Field::EventGuest,
        Field::AssetName,
        Field::StageTopic,
        Field::BotName,
        Field::BotAbout,
        Field::PackageWords,
        Field::PackageName,
        Field::PackageReport,
        Field::RoleName,
        Field::RoleColor,
        Field::AccountPassword,
        Field::NewPassword,
        Field::RepeatPassword,
        Field::ProofCode,
        Field::EmailAddress,
        Field::PasskeyName,
        Field::DeviceName,
        Field::PairCode,
        Field::Icon,
        Field::FeedAddress,
        Field::FeedSecret,
        Field::LookColour,
        Field::LookFont,
        Field::LookName,
        Field::RuleFrom,
        Field::RuleTo,
        Field::MemberFilter,
        Field::SearchText,
        Field::RuleWords,
        Field::RuleLimit,
        Field::RuleWindow,
        Field::RuleMinutes,
        Field::MemberMeant,
        Field::ActionReason,
        Field::SealedCode,
        Field::SealedKey,
        Field::WatchVideo,
        Field::WatchWords,
        Field::SoundSearch,
    ];

    pub fn id(self) -> NodeId {
        NodeId(FIELD_BASE + self as u64)
    }

    pub(crate) fn label(self) -> Msg {
        match self {
            Field::User => Msg::SignInUser,
            Field::Password => Msg::SignInPassword,
            Field::Code => Msg::TwoFactorCode,
            Field::StepUpPassword => Msg::StepUpPassword,
            Field::ReportDetail => Msg::ReportDetail,
            Field::FriendName => Msg::FriendName,
            Field::PostTitle => Msg::ForumPostTitle,
            Field::PostText => Msg::ForumFirstMessage,
            Field::PostTags => Msg::ForumTags,
            Field::ForumSearch => Msg::ForumSearch,
            Field::PageTitle => Msg::PageTitle,
            Field::PageText => Msg::PageText,
            Field::TaskTitle | Field::TaskName => Msg::TaskTitle,
            Field::TaskDue => Msg::DueDate,
            Field::PollQuestion => Msg::PollQuestion,
            Field::CupName => Msg::CupName,
            Field::PollOptions => Msg::PollOptionsField,
            Field::LaterText => Msg::LaterText,
            Field::AppealText => Msg::AppealText,
            Field::AppealAnswer => Msg::AppealAnswer,
            Field::ReactionEmoji => Msg::ReactionEmoji,
            Field::LaterTime => Msg::LaterTime,
            Field::ServerName => Msg::ServerName,
            Field::InviteCode => Msg::InviteField,
            Field::ChannelName => Msg::ChannelName,
            Field::ChannelTopic => Msg::ChannelTopic,
            Field::CategoryName => Msg::CategoryName,
            Field::DisplayName => Msg::DisplayName,
            Field::Bio => Msg::ProfileBio,
            Field::Pronouns => Msg::ProfilePronouns,
            Field::StatusText => Msg::ProfileStatusText,
            Field::GroupName => Msg::GroupName,
            Field::EventTitle => Msg::EventTitle,
            Field::EventAbout => Msg::EventAbout,
            Field::EventPlace => Msg::EventPlace,
            Field::EventStart => Msg::EventStart,
            Field::EventEnd => Msg::EventEnd,
            Field::EventTimes => Msg::EventTimes,
            Field::EventGuest => Msg::EventGuest,
            Field::AssetName | Field::BotName | Field::RoleName => Msg::AssetName,
            Field::BotAbout => Msg::EventAbout,
            Field::PackageWords => Msg::MktSearch,
            Field::PackageName => Msg::MktCommunityName,
            Field::PackageReport => Msg::MktReportDetail,
            Field::RoleColor => Msg::ColumnColor,
            Field::StageTopic => Msg::ChannelTopic,
            Field::AccountPassword => Msg::StepUpPassword,
            Field::NewPassword => Msg::PasswordNew,
            Field::RepeatPassword => Msg::PasswordRepeat,
            Field::ProofCode => Msg::TwoFactorCode,
            Field::EmailAddress => Msg::EmailField,
            Field::PasskeyName => Msg::AssetName,
            Field::DeviceName => Msg::DeviceNameField,
            Field::PairCode => Msg::TwoFactorCode,
            Field::Icon => Msg::IconField,
            Field::FeedAddress => Msg::FeedAddress,
            Field::FeedSecret => Msg::FeedSecret,
            Field::LookColour => Msg::ColourHex,
            Field::LookFont => Msg::FontSearch,
            Field::LookName => Msg::ProfileName,
            Field::RuleFrom => Msg::RuleFrom,
            Field::RuleTo => Msg::RuleTo,
            Field::MemberFilter => Msg::MemberFind,
            Field::SearchText => Msg::SearchWhat,
            Field::RuleWords => Msg::RuleWords,
            Field::RuleLimit => Msg::RuleLimit,
            Field::RuleWindow => Msg::RuleWindow,
            Field::RuleMinutes => Msg::RuleMinutes,
            Field::MemberMeant => Msg::MemberNameOrId,
            Field::ActionReason => Msg::ModerationReason,
            Field::SealedCode => Msg::SealedAdmitAbout,
            Field::SealedKey => Msg::SealedRestoreKey,
            Field::WatchVideo => Msg::WatchLink,
            Field::WatchWords => Msg::WatchWords,
            Field::SoundSearch => Msg::SoundSearch,
        }
    }
}

impl Button {
    /// Why it does nothing now, if so.
    pub(crate) fn cannot(self, state: &AppState) -> Option<String> {
        let why = match self {
            Button::SaveProfile => state.social.profile.cannot_save(),
            Button::SaveStatus => state.social.profile.cannot_save_status(),
            _ => None,
        }?;
        let max = crate::social::NAME_MAX.to_string();
        Some(i18n::tf(why, &[("max", &max)]))
    }

    /// Goes back without doing anything.
    fn leaves(self) -> bool {
        matches!(
            self,
            Button::Back
                | Button::CancelStepUp
                | Button::CancelReport
                | Button::CancelPost
                | Button::CancelPage
                | Button::CancelTask
                | Button::CancelPoll
                | Button::CancelCup
                | Button::CancelServer
                | Button::CancelGroup
                | Button::CancelEvent
                | Button::CancelAsset
                | Button::CancelTopic
                | Button::CancelBot
                | Button::CancelPackage
                | Button::CancelRole
                | Button::CancelSecurity
                | Button::CancelSealed
                | Button::CancelRule
                | Button::PairRefuse
        )
    }

    pub const ALL: [Button; 87] = [
        Button::SignIn,
        Button::Verify,
        Button::Back,
        Button::StepUp,
        Button::CancelStepUp,
        Button::ReasonSpam,
        Button::ReasonHarassment,
        Button::ReasonHate,
        Button::ReasonSexual,
        Button::ReasonViolence,
        Button::ReasonOther,
        Button::SendReport,
        Button::CancelReport,
        Button::AddFriend,
        Button::CreatePost,
        Button::CancelPost,
        Button::SearchForum,
        Button::SavePage,
        Button::KeepPage,
        Button::CancelPage,
        Button::AddTask,
        Button::SaveTask,
        Button::CancelTask,
        Button::CreatePoll,
        Button::CancelPoll,
        Button::CreateCup,
        Button::CancelCup,
        Button::SendLater,
        Button::CreateServer,
        Button::JoinServer,
        Button::KindText,
        Button::KindVoice,
        Button::KindForum,
        Button::KindStage,
        Button::CreateChannel,
        Button::CancelServer,
        Button::SaveServer,
        Button::SaveChannel,
        Button::SaveProfile,
        Button::SaveStatus,
        Button::CreateGroup,
        Button::SaveGroup,
        Button::CancelGroup,
        Button::EventOnce,
        Button::EventDaily,
        Button::EventWeekly,
        Button::EventMonthly,
        Button::CreateEvent,
        Button::SaveEvent,
        Button::InviteGuest,
        Button::CancelEvent,
        Button::ChooseStickers,
        Button::SaveAsset,
        Button::CancelAsset,
        Button::SaveTopic,
        Button::CancelTopic,
        Button::SaveBot,
        Button::CancelBot,
        Button::FindPackages,
        Button::CreateFromPackage,
        Button::ReportPackage,
        Button::CancelPackage,
        Button::SaveRole,
        Button::CancelRole,
        Button::DoSecurity,
        Button::CancelSecurity,
        Button::DoSealed,
        Button::CancelSealed,
        Button::SavePost,
        Button::RenameLook,
        Button::AddHours,
        Button::Search,
        Button::SearchHere,
        Button::SearchEverywhere,
        Button::SaveRule,
        Button::CancelRule,
        Button::SendAppeal,
        Button::AppealMistaken,
        Button::AppealTooHarsh,
        Button::AppealNewInformation,
        Button::AppealCorrect,
        Button::CancelAppeal,
        Button::SaveReactionRole,
        Button::CancelReactionRole,
        Button::PairAgain,
        Button::PairAllow,
        Button::PairRefuse,
    ];
    /// In the order of `Reason::ALL`.
    const REASONS: [Button; 6] = [
        Button::ReasonSpam,
        Button::ReasonHarassment,
        Button::ReasonHate,
        Button::ReasonSexual,
        Button::ReasonViolence,
        Button::ReasonOther,
    ];

    /// How often an event takes place.
    const REPEATS: [(Button, Option<Repeat>); 4] = [
        (Button::EventOnce, None),
        (Button::EventDaily, Some(Repeat::Daily)),
        (Button::EventWeekly, Some(Repeat::Weekly)),
        (Button::EventMonthly, Some(Repeat::Monthly)),
    ];

    /// In the order of `ChannelKind::ALL`.
    const KINDS: [Button; 4] = [
        Button::KindText,
        Button::KindVoice,
        Button::KindForum,
        Button::KindStage,
    ];

    fn of_reason(reason: Reason) -> Button {
        Self::REASONS[reason as usize]
    }

    fn reason(self) -> Option<Reason> {
        let at = Self::REASONS.iter().position(|b| *b == self)?;
        Some(Reason::ALL[at])
    }

    pub fn id(self) -> NodeId {
        NodeId(BUTTON_BASE + self as u64)
    }

    pub(crate) fn label(self) -> Msg {
        match self {
            Button::SignIn => Msg::SignIn,
            Button::PairAgain => Msg::PairAgain,
            Button::PairAllow => Msg::PairAllow,
            Button::PairRefuse => Msg::PairRefuse,
            Button::Verify => Msg::TwoFactorVerify,
            Button::Back => Msg::TwoFactorBack,
            Button::StepUp | Button::DoSecurity | Button::DoSealed => Msg::StepUpContinue,
            Button::CancelStepUp
            | Button::CancelReport
            | Button::CancelPost
            | Button::CancelPage
            | Button::CancelTask
            | Button::CancelPoll
            | Button::CancelCup
            | Button::CancelServer
            | Button::CancelGroup
            | Button::CancelEvent
            | Button::CancelAsset
            | Button::CancelTopic
            | Button::CancelBot
            | Button::CancelPackage
            | Button::CancelRole
            | Button::CancelSecurity
            | Button::CancelAppeal
            | Button::CancelReactionRole
            | Button::CancelSealed => Msg::ModerationCancel,
            Button::SaveReactionRole => Msg::ReactionRoleSave,
            Button::SendAppeal => Msg::AppealSend,
            Button::AppealMistaken => Msg::AppealMistaken,
            Button::AppealTooHarsh => Msg::AppealTooHarsh,
            Button::AppealNewInformation => Msg::AppealNewInformation,
            Button::AppealCorrect => Msg::AppealCorrect,
            Button::ChooseStickers => Msg::AssetChooseFiles,
            Button::EventOnce => Msg::EventOnce,
            Button::EventDaily => Msg::EventDaily,
            Button::EventWeekly => Msg::EventWeekly,
            Button::EventMonthly => Msg::EventMonthly,
            Button::CreateEvent => Msg::EventNew,
            Button::InviteGuest => Msg::EventInvite,
            Button::CreateGroup => Msg::GroupNew,
            Button::CreateServer => Msg::ServerCreate,
            Button::JoinServer => Msg::ServerJoin,
            Button::KindText => Msg::ChannelText,
            Button::KindVoice => Msg::ChannelVoice,
            Button::KindForum => Msg::ChannelForum,
            Button::KindStage => Msg::ChannelStage,
            Button::CreateChannel => Msg::ChannelCreate,
            Button::SaveServer
            | Button::SaveChannel
            | Button::SaveProfile
            | Button::SaveGroup
            | Button::SaveEvent
            | Button::SaveAsset
            | Button::SaveTopic
            | Button::SaveBot
            | Button::SaveRole
            | Button::SavePost => Msg::Save,
            Button::RenameLook => Msg::ProfileRename,
            Button::AddHours => Msg::RuleAdd,
            Button::Search | Button::FindPackages => Msg::SearchPanel,
            Button::CreateFromPackage => Msg::MktUseTemplate,
            Button::ReportPackage => Msg::MktReport,
            Button::SearchHere => Msg::SearchHere,
            Button::SearchEverywhere => Msg::SearchEverywhere,
            Button::SaveRule => Msg::SaveRole,
            Button::CancelRule => Msg::ModerationCancel,
            Button::SaveStatus => Msg::ProfileStatusSave,
            Button::SavePage | Button::SaveTask => Msg::Save,
            Button::KeepPage => Msg::PageKeep,
            Button::AddTask => Msg::TaskAdd,
            Button::CreatePoll => Msg::PollCreate,
            Button::CreateCup => Msg::CupNew,
            Button::SendLater => Msg::LaterAdd,
            Button::CreatePost => Msg::ForumCreatePost,
            Button::SearchForum => Msg::ForumSearch,
            Button::SendReport => Msg::ReportMessage,
            Button::AddFriend => Msg::FriendRequestSend,
            _ => self.reason().map_or(Msg::ReportOther, Reason::label),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Form {
    pub title: String,
    pub hint: Option<String>,
    /// One of these is chosen, the others are not.
    pub choices: Vec<Button>,
    pub chosen: Option<Button>,
    pub fields: Vec<Field>,
    pub buttons: Vec<Button>,
    pub error: Option<String>,
}

/// Whether `host`, with its port, is this very computer.
fn on_this_computer(host: &str) -> bool {
    let host = host.split('/').next().unwrap_or_default();
    let name = match host.strip_prefix('[') {
        Some(rest) => rest.split(']').next().unwrap_or_default(),
        None => host.split(':').next().unwrap_or_default(),
    };
    let address = name.parse::<std::net::IpAddr>();
    name == "localhost" || address.is_ok_and(|address| address.is_loopback())
}

/// Whether others can read what goes to the server and comes from it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Line {
    Closed,
    /// It does not leave this computer.
    Here,
    Open,
}

fn way(address: &str) -> Option<(Line, &str)> {
    let (scheme, host) = address.split_once("://")?;
    let host = host.trim_end_matches('/').rsplit('@').next()?;
    let line = match scheme {
        "https" => Line::Closed,
        _ if on_this_computer(host) => Line::Here,
        _ => Line::Open,
    };
    Some((line, host))
}

pub(crate) fn line_to(address: &str) -> Option<Line> {
    way(address).map(|(line, _)| line)
}

/// The server a password is about to be given to, and whether others can read it on the way.
fn which_server(l: Locale, address: &str) -> Option<String> {
    let (line, host) = way(address)?;
    let server = i18n::text(l, Msg::SignInServer).replace("{server}", host);
    if line != Line::Open {
        return Some(server);
    }
    let open = i18n::text(l, Msg::SignInOpenLine);
    Some(format!("{server}\n⚠ {open}"))
}

/// That, and whether it answers.
fn server_hint(l: Locale, state: &AppState) -> Option<String> {
    let server = which_server(l, &state.address);
    if state.server_here != Some(false) {
        return server;
    }
    let gone = i18n::text(l, Msg::ServerUnreachable);
    Some(server.map_or(gone.to_string(), |server| format!("{server}\n{gone}")))
}

/// The form on screen now, if any.
pub fn current(l: Locale, state: &AppState) -> Option<Form> {
    let tx = |m| i18n::text(l, m).to_string();
    let form = |hint, fields: &[Field], buttons: &[Button], error: &Option<i18n::Said>| Form {
        title: tx(Msg::SignIn),
        hint,
        choices: vec![],
        chosen: None,
        fields: fields.to_vec(),
        buttons: buttons.to_vec(),
        error: error.as_ref().map(|error| error.text(l)),
    };
    Some(match &state.sign_in {
        SignIn::Pending => form(Some(tx(Msg::SignInPending)), &[], &[], &None),
        SignIn::Credentials { error } => form(
            server_hint(l, state),
            &[Field::User, Field::Password],
            &[Button::SignIn],
            error,
        ),
        SignIn::TwoFactor { error } => form(
            Some(tx(Msg::TwoFactorHint)),
            &[Field::Code],
            &[Button::Verify, Button::Back],
            error,
        ),
        SignIn::Pairing(pairing) => {
            let code = pairing.shown.as_ref().map(|(code, _)| code);
            let (now, again) = match (&pairing.error, code) {
                (Some(_), _) => (None, true),
                (None, Some(code)) => {
                    let now = tx(pairing.stands());
                    (Some(format!("{code}. {now}")), false)
                }
                (None, None) => (Some(tx(Msg::PairGetting)), false),
            };
            let hint = now.map(|now| format!("{} {now}", tx(Msg::PairHelp)));
            let all = [Button::PairAgain, Button::Back];
            Form {
                title: tx(Msg::PairOpen),
                ..form(hint, &[], &all[usize::from(!again)..], &pairing.error)
            }
        }
        SignIn::SignedIn => {
            let moderation = state.moderation.as_ref();
            let Some(prompt) = moderation.and_then(|m| m.step_up_prompt.as_ref()) else {
                return report(l, state)
                    .or_else(|| stage(l, state))
                    .or_else(|| bot(l, state))
                    .or_else(|| package(l, state))
                    .or_else(|| sealed(l, state))
                    .or_else(|| reaction_role(l, state))
                    .or_else(|| role(l, state))
                    .or_else(|| security(l, state))
                    .or_else(|| friend(l, state))
                    .or_else(|| page(l, state))
                    .or_else(|| task(l, state))
                    .or_else(|| task_edit(l, state))
                    .or_else(|| poll(l, state))
                    .or_else(|| cup(l, state))
                    .or_else(|| later(l, state))
                    .or_else(|| appeal(l, state))
                    .or_else(|| server(l, state))
                    .or_else(|| group(l, state))
                    .or_else(|| event(l, state))
                    .or_else(|| profile(l, state))
                    .or_else(|| asset(l, state))
                    .or_else(|| look(l, state))
                    .or_else(|| members(l, state))
                    .or_else(|| search(l, state))
                    .or_else(|| rule(l, state))
                    .or_else(|| cases(l, state))
                    .or_else(|| forum(l, state));
            };
            let all = [Button::StepUp, Button::CancelStepUp];
            Form {
                title: tx(Msg::StepUpTitle),
                hint: Some(prompt.action.clone()),
                choices: vec![],
                chosen: None,
                fields: vec![if prompt.code {
                    Field::ProofCode
                } else {
                    Field::StepUpPassword
                }],
                // Nothing to send twice while the server answers.
                buttons: all[usize::from(prompt.busy)..].to_vec(),
                error: prompt.error.clone(),
            }
        }
    })
}

/// The report being written. While it is on its way there is nothing to change or send twice.
fn report(l: Locale, state: &AppState) -> Option<Form> {
    let draft = state.inbox.report.as_ref()?;
    let tx = |m| i18n::text(l, m).to_string();
    let hint = if draft.busy {
        Msg::DeliverySending
    } else {
        Msg::ReportHint
    };
    let (choices, fields, buttons) = if draft.busy {
        (vec![], vec![], vec![Button::CancelReport])
    } else {
        (
            Button::REASONS.to_vec(),
            vec![Field::ReportDetail],
            vec![Button::SendReport, Button::CancelReport],
        )
    };
    Some(Form {
        title: format!("{} · {}", tx(Msg::ReportMessage), draft.author),
        hint: Some(tx(hint)),
        choices,
        chosen: Some(Button::of_reason(draft.reason)),
        fields,
        buttons,
        error: draft.error.clone(),
    })
}

/// The forms outside the panels go before those in them.
fn covered(state: &AppState) -> bool {
    outside(state) || state.stage.as_ref().is_some_and(|s| s.writing)
}

fn outside(state: &AppState) -> bool {
    let step_up = (state.moderation.as_ref()).is_some_and(|m| m.step_up_prompt.is_some());
    state.inbox.report.is_some() || step_up
}

/// A page that is being written.
pub fn page(l: Locale, state: &AppState) -> Option<Form> {
    let pages = &state.social.pages;
    if !state.is_panel_open(Panel::Pages) || pages.draft.is_none() || covered(state) {
        return None;
    }
    let save = match pages.theirs {
        Some(_) => Button::KeepPage,
        None => Button::SavePage,
    };
    Some(Form {
        title: i18n::text(l, Msg::NotesAndTasks).into(),
        hint: Some(i18n::text(l, Msg::PageHint).into()),
        choices: vec![],
        chosen: None,
        fields: vec![Field::PageTitle, Field::PageText],
        buttons: [save, Button::CancelPage][usize::from(pages.changing())..].to_vec(),
        error: pages.refused.clone(),
    })
}

/// A new task for the open channel.
pub fn task(l: Locale, state: &AppState) -> Option<Form> {
    let pages = &state.social.pages;
    let here = state.is_panel_open(Panel::Pages) && state.channel_on_screen().is_some();
    let writes = (pages.list.items.as_ref()).is_some_and(|notes| notes.may.write);
    let busy = pages.draft.is_some() || pages.task.is_some();
    if !here || !pages.tasks || busy || !writes || covered(state) {
        return None;
    }
    let button = (!pages.changing()).then_some(Button::AddTask);
    Some(Form {
        title: i18n::text(l, Msg::Tasks).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![Field::TaskTitle],
        buttons: button.into_iter().collect(),
        error: None,
    })
}

/// The title and the day of a task that is being changed.
pub fn task_edit(l: Locale, state: &AppState) -> Option<Form> {
    let pages = &state.social.pages;
    let here = state.is_panel_open(Panel::Pages) && state.channel_on_screen().is_some();
    let writes = (pages.list.items.as_ref()).is_some_and(|notes| notes.may.write);
    if !here || !pages.tasks || pages.task.is_none() || !writes || covered(state) {
        return None;
    }
    Some(Form {
        title: i18n::text(l, Msg::Edit).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![Field::TaskName, Field::TaskDue],
        buttons: [Button::SaveTask, Button::CancelTask][usize::from(pages.changing())..].to_vec(),
        error: pages.refused.clone(),
    })
}

/// A new poll for the open channel, in the polls panel.
pub fn poll(l: Locale, state: &AppState) -> Option<Form> {
    let polls = &state.social.polls;
    let here = state.is_panel_open(Panel::Polls) && state.channel_on_screen().is_some();
    if !here || !polls.writing || covered(state) {
        return None;
    }
    let all = [Button::CreatePoll, Button::CancelPoll];
    Some(Form {
        title: i18n::text(l, Msg::PollNew).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![Field::PollQuestion, Field::PollOptions],
        // Nothing to send twice while the server answers.
        buttons: all[usize::from(polls.changing())..].to_vec(),
        error: polls.refused.clone(),
    })
}

/// A new tournament, in the panel of the games.
pub fn cup(l: Locale, state: &AppState) -> Option<Form> {
    let cups = &state.social.cups;
    if !state.is_panel_open(Panel::Games) || !cups.writing || covered(state) {
        return None;
    }
    let all = [Button::CreateCup, Button::CancelCup];
    Some(Form {
        title: i18n::text(l, Msg::CupNew).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![Field::CupName],
        // Nothing to send twice while the server answers.
        buttons: all[usize::from(cups.changing())..].to_vec(),
        error: cups.refused.clone(),
    })
}

/// A message to send later to the open channel.
pub fn later(l: Locale, state: &AppState) -> Option<Form> {
    let channel = state.later_channel().and_then(|c| state.channel(c));
    let channel = channel.filter(|_| state.is_panel_open(Panel::Later) && !covered(state))?;
    let later = &state.social.later;
    Some(Form {
        title: format!("{} · #{}", i18n::text(l, Msg::LaterAdd), channel.name),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![Field::LaterText, Field::LaterTime],
        // Nothing to send twice while the server answers.
        buttons: if later.changing() {
            vec![]
        } else {
            vec![Button::SendLater]
        },
        error: later.refused.clone(),
    })
}

/// An appeal of this account, or the end of somebody else's.
pub fn appeal(l: Locale, state: &AppState) -> Option<Form> {
    let appeals = &state.social.appeals;
    let step = appeals.step.as_ref();
    let step = step.filter(|_| state.is_panel_open(Panel::Appeals) && !covered(state))?;
    let (title, hint, field, buttons) = match step {
        AppealStep::Write(_) => (
            Msg::AppealWrite,
            Msg::AppealHint,
            Field::AppealText,
            vec![Button::SendAppeal, Button::CancelAppeal],
        ),
        AppealStep::Decide(_) => (
            Msg::AppealReview,
            Msg::AppealReviewHint,
            Field::AppealAnswer,
            vec![
                Button::AppealMistaken,
                Button::AppealTooHarsh,
                Button::AppealNewInformation,
                Button::AppealCorrect,
                Button::CancelAppeal,
            ],
        ),
    };
    Some(Form {
        title: i18n::text(l, title).into(),
        hint: Some(i18n::text(l, hint).into()),
        choices: vec![],
        chosen: None,
        fields: vec![field],
        // Nothing to send twice while the server answers.
        buttons: if appeals.changing() { vec![] } else { buttons },
        error: appeals.refused.clone(),
    })
}

/// A new server or channel, or the invite to one, in the servers panel.
pub fn server(l: Locale, state: &AppState) -> Option<Form> {
    let servers = &state.social.servers;
    let shown = state.is_panel_open(Panel::Servers) && !covered(state);
    let writing = servers.writing.filter(|_| shown)?;
    let mut form = Form {
        title: String::new(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![],
        buttons: vec![Button::CancelServer],
        error: servers.refused.clone(),
    };
    let (title, field, button) = match writing {
        Writing::Rename if state.owns_selected_server() => {
            (Msg::ServerRename, Field::ServerName, Button::SaveServer)
        }
        Writing::Edit if state.edited_channel().is_some() => (
            Msg::ChannelSettings,
            Field::ChannelName,
            Button::SaveChannel,
        ),
        Writing::Category if state.may_create_channels() => {
            (Msg::CategoryNew, Field::CategoryName, Button::SaveServer)
        }
        Writing::CategoryName if state.edited_category().is_some() => {
            (Msg::CategoryName, Field::CategoryName, Button::SaveServer)
        }
        Writing::Rename | Writing::Edit | Writing::Category | Writing::CategoryName => return None,
        Writing::Server => (Msg::ServerCreate, Field::ServerName, Button::CreateServer),
        Writing::Invite => {
            form.hint = Some(i18n::text(l, Msg::InviteHint).into());
            (Msg::ServerJoin, Field::InviteCode, Button::JoinServer)
        }
        Writing::Channel(kind) => {
            if !state.may_create_channels() {
                return None;
            }
            form.chosen = Some(Button::KINDS[kind as usize]);
            form.choices = Button::KINDS.to_vec();
            (
                Msg::ChannelCreate,
                Field::ChannelName,
                Button::CreateChannel,
            )
        }
    };
    form.title = i18n::text(l, title).into();
    form.fields = vec![field];
    if writing == Writing::Edit {
        form.fields.push(Field::ChannelTopic);
    }
    if writing == Writing::Rename {
        form.fields.push(Field::Icon);
    }
    // Nothing to send twice while the server answers.
    if servers.changing() {
        form.choices.clear();
    } else {
        form.buttons.insert(0, button);
    }
    Some(form)
}

/// The name of a private group, in its panel.
pub fn group(l: Locale, state: &AppState) -> Option<Form> {
    let groups = &state.social.groups;
    let shown = state.is_panel_open(Panel::Groups) && !covered(state);
    let (title, button) = match groups.writing.filter(|_| shown)? {
        GroupWriting::New => (Msg::GroupNew, Button::CreateGroup),
        GroupWriting::Rename => (Msg::GroupRename, Button::SaveGroup),
    };
    let mut buttons = vec![button, Button::CancelGroup];
    // Nothing to send twice while the server answers.
    if groups.changing() {
        buttons.remove(0);
    }
    Some(Form {
        title: i18n::text(l, title).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![Field::GroupName, Field::Icon],
        buttons,
        error: groups.refused.clone(),
    })
}

/// An event being planned or changed, or somebody being invited to one.
pub fn event(l: Locale, state: &AppState) -> Option<Form> {
    let events = &state.social.events;
    let shown = state.is_panel_open(Panel::Events) && !covered(state);
    let (title, button) = match events.writing.as_ref().filter(|_| shown)? {
        EventWriting::New => (Msg::EventNew, Button::CreateEvent),
        EventWriting::Edit(_) => (Msg::EventEdit, Button::SaveEvent),
        EventWriting::Invite(_) => (Msg::EventInvite, Button::InviteGuest),
    };
    let mut form = Form {
        title: i18n::text(l, title).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![Field::EventGuest],
        buttons: vec![Button::CancelEvent],
        error: events.refused.clone(),
    };
    // Nothing to send twice while the server answers.
    if !events.changing() {
        form.buttons.insert(0, button);
    }
    if button != Button::InviteGuest {
        form.choices = Button::REPEATS.map(|(button, _)| button).to_vec();
        let chosen = Button::REPEATS.iter().find(|(_, r)| *r == events.repeat);
        form.chosen = chosen.map(|(button, _)| *button);
        form.fields = vec![
            Field::EventTitle,
            Field::EventAbout,
            Field::EventPlace,
            Field::EventStart,
            Field::EventEnd,
        ];
        if events.repeat.is_some() {
            form.fields.push(Field::EventTimes);
        }
    }
    Some(form)
}

/// A role for a reaction to a message. Which role is chosen above.
pub fn reaction_role(l: Locale, state: &AppState) -> Option<Form> {
    state.reaction_role_draft().filter(|_| !covered(state))?;
    let rules = &state.social.reaction_roles;
    let buttons = vec![Button::SaveReactionRole, Button::CancelReactionRole];
    Some(Form {
        title: i18n::text(l, Msg::ReactionRoleNew).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![Field::ReactionEmoji],
        buttons: if rules.changing() { vec![] } else { buttons },
        error: rules.refused.clone(),
    })
}

/// A new role, or the one that is changed. What it may do is chosen above.
pub fn role(l: Locale, state: &AppState) -> Option<Form> {
    let moderation = state.moderation.as_ref()?;
    // One form at a time.
    let another = state.reaction_role_draft().is_some();
    if !state.is_panel_open(Panel::Roles) || another || covered(state) {
        return None;
    }
    let changing = moderation.editing_role_idx.is_some();
    let title = if changing {
        Msg::EditRole
    } else {
        Msg::CreateRole
    };
    let buttons = [Button::SaveRole, Button::CancelRole];
    Some(Form {
        title: i18n::text(l, title).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![Field::MemberMeant, Field::RoleName, Field::RoleColor],
        buttons: buttons[..1 + usize::from(changing)].to_vec(),
        error: moderation.roles_error.clone(),
    })
}

/// One step of the account's security.
pub fn security(l: Locale, state: &AppState) -> Option<Form> {
    use crate::social::SecurityStep as Step;
    let security = &state.social.security;
    let step = security.step.as_ref()?;
    if !state.is_panel_open(Panel::Security) || covered(state) {
        return None;
    }
    let tx = |m| i18n::text(l, m).to_string();
    let (title, hint) = match step {
        Step::Password => (Msg::PasswordChange, Some(tx(Msg::PasswordChangeHint))),
        Step::TwoFactorOn => (Msg::TwoFactorStart, None),
        Step::TwoFactorConfirm => {
            let key = security.enrolment.as_ref().map_or("", |e| &e.secret);
            let hint = i18n::text(l, Msg::TwoFactorKey).replace("{key}", key);
            (Msg::TwoFactorStart, Some(hint))
        }
        Step::TwoFactorOff => (Msg::TwoFactorStop, None),
        Step::BackupCodes => (Msg::BackupCodesNew, None),
        Step::Email => (Msg::EmailChange, None),
        Step::PasskeyName(_) => (Msg::AssetRename, None),
        Step::PasskeyDelete(_) => (Msg::Delete, None),
        Step::Session(_) => (Msg::SessionEnd, Some(tx(Msg::SessionEndConfirm))),
        Step::OtherSessions => (Msg::SessionsEndOthers, Some(tx(Msg::SessionsUnsure))),
        Step::Trust(_) => (Msg::DeviceTrust, Some(tx(Msg::DeviceTrustHint))),
        Step::UntrustedSessions => (Msg::SessionsEndUntrusted, Some(tx(Msg::SessionsUnsure))),
        Step::Everywhere => (Msg::SignOutEverywhere, Some(tx(Msg::SignOutEverywhereHint))),
        Step::DeleteAccount => (Msg::AccountDelete, Some(tx(Msg::AccountDeleteHint))),
        Step::Pair => (Msg::PairEnter, Some(tx(Msg::PairEnterHelp))),
        Step::PairAllow { code, device } => {
            let client = crate::social::client_name(device.client.as_deref());
            let only = tx(Msg::PairAskOnly);
            let only = only.replace("{code}", &bridge_net::shown_pair_code(code));
            let asks = tx(Msg::PairAsk).replace("{client}", &client);
            let hint = format!("{asks}\n\n{only}");
            let hint = match device.other_network {
                true => format!("{hint}\n\n{}", tx(Msg::PairOtherNetwork)),
                false => hint,
            };
            (Msg::PairAskTitle, Some(hint))
        }
    };
    let mut fields = match step {
        Step::Email => vec![Field::EmailAddress],
        Step::PasskeyName(_) => vec![Field::PasskeyName],
        Step::Trust(_) => vec![Field::DeviceName],
        Step::Pair => vec![Field::PairCode],
        _ => vec![],
    };
    if step.proves() {
        fields.push(Field::AccountPassword);
    }
    if *step == Step::Password {
        fields.extend([Field::NewPassword, Field::RepeatPassword]);
    } else if step.proves() && security.two_factor() || *step == Step::TwoFactorConfirm {
        fields.push(Field::ProofCode);
    }
    let named = match step {
        Step::PasskeyName(id) | Step::PasskeyDelete(id) => {
            let page = security.list.items.as_ref();
            page.and_then(|page| page.passkeys.iter().find(|key| key.id == *id))
                .map(crate::social::passkey_name)
        }
        Step::Trust(id) => {
            let page = security.list.items.as_ref();
            let sessions = page.and_then(|page| page.sessions.as_ref());
            let session = sessions.and_then(|all| all.sessions.iter().find(|one| one.id == *id));
            session.map(|one| crate::social::client_name(one.client.as_deref()))
        }
        _ => None,
    };
    let title = tx(title);
    let buttons = match step {
        Step::PairAllow { .. } => [Button::PairRefuse, Button::PairAllow],
        _ => [Button::CancelSecurity, Button::DoSecurity],
    };
    Some(Form {
        title: named.map_or(title.clone(), |name| format!("{title}: {name}")),
        hint,
        choices: vec![],
        chosen: None,
        fields,
        // Nothing to send twice while the server answers.
        buttons: if security.changing() {
            vec![]
        } else {
            buttons.into_iter().rev().collect()
        },
        error: security.refused.clone(),
    })
}

/// What encrypted conversations wait for: the code of another device, or the key of a backup.
pub fn sealed(l: Locale, state: &AppState) -> Option<Form> {
    use crate::sealed::Asking;
    let (title, field) = match state.sealed.asking.as_ref()? {
        Asking::Begin(_) => return None,
        Asking::Admit => (Msg::SealedAdmit, Field::SealedCode),
        Asking::Restore(_) => (Msg::SealedRestore, Field::SealedKey),
    };
    if !state.is_panel_open(Panel::Sealed) || covered(state) {
        return None;
    }
    Some(Form {
        title: i18n::text(l, title).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![field],
        buttons: vec![Button::DoSealed, Button::CancelSealed],
        error: None,
    })
}

/// A new bot, or a new webhook of the open channel.
pub fn bot(l: Locale, state: &AppState) -> Option<Form> {
    let bots = &state.social.bots;
    let writing = bots.writing.as_ref()?;
    if !state.is_panel_open(Panel::Bots) || covered(state) {
        return None;
    }
    let (title, hint, more) = match writing {
        BotWriting::Bot => (Msg::BotNew, Msg::BotNewHint, &[Field::BotAbout][..]),
        BotWriting::Hook => (Msg::WebhookNew, Msg::WebhookNewHint, &[][..]),
        BotWriting::Feed(_) => (
            Msg::FeedNew,
            Msg::FeedHint,
            &[Field::FeedAddress, Field::FeedSecret][..],
        ),
    };
    let buttons = [Button::SaveBot, Button::CancelBot];
    Some(Form {
        title: i18n::text(l, title).into(),
        hint: Some(i18n::text(l, hint).into()),
        choices: vec![],
        chosen: None,
        fields: [&[Field::BotName][..], more].concat(),
        // Nothing to send twice while the server answers.
        buttons: buttons[usize::from(bots.changing())..].to_vec(),
        error: bots.refused.clone(),
    })
}

/// Looking for packages, or writing about the open one.
pub fn package(l: Locale, state: &AppState) -> Option<Form> {
    let packages = &state.social.packages;
    if !state.is_panel_open(Panel::Marketplace) || covered(state) {
        return None;
    }
    let (title, field, buttons) = match packages.writing {
        Some(PackageWriting::Name) => (
            Msg::MktUseTemplate,
            Field::PackageName,
            vec![Button::CreateFromPackage, Button::CancelPackage],
        ),
        Some(PackageWriting::Report(_)) => (
            Msg::MktReportWhy,
            Field::PackageReport,
            vec![Button::ReportPackage, Button::CancelPackage],
        ),
        None if packages.open.is_none() && packages.view != PackageView::Installed => (
            Msg::MktSearch,
            Field::PackageWords,
            vec![Button::FindPackages],
        ),
        None => return None,
    };
    Some(Form {
        title: i18n::text(l, title).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![field],
        // Nothing to send twice while the server answers.
        buttons: if packages.changing() { vec![] } else { buttons },
        error: packages.writing.and(packages.refused.clone()),
    })
}

/// The topic of the stage this person is at.
pub fn stage(l: Locale, state: &AppState) -> Option<Form> {
    let stage = state.stage.as_ref();
    let stage = stage.filter(|s| s.writing && s.manages && !outside(state))?;
    let all = [Button::SaveTopic, Button::CancelTopic];
    Some(Form {
        title: i18n::text(l, Msg::StageTopicChange).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![Field::StageTopic],
        // Nothing to send twice while the server answers.
        buttons: all[usize::from(stage.busy)..].to_vec(),
        error: None,
    })
}

/// The name of a sticker, a pack of them, or a sound, in its panel.
pub fn asset(l: Locale, state: &AppState) -> Option<Form> {
    let assets = &state.social.assets;
    let shown = |panel| state.is_panel_open(panel) && !covered(state);
    let (title, button, panel) = match assets.naming.as_ref()? {
        Naming::Pack => (Msg::StickerPackNew, Button::ChooseStickers, Panel::Stickers),
        Naming::Sticker { .. } => (Msg::AssetRename, Button::SaveAsset, Panel::Stickers),
        Naming::Sound(_) => (Msg::AssetRename, Button::SaveAsset, Panel::Sounds),
    };
    let mut buttons = vec![button, Button::CancelAsset];
    // Nothing to send twice while the server answers.
    if assets.changing() {
        buttons.remove(0);
    }
    let hint = (button == Button::ChooseStickers).then(|| i18n::text(l, Msg::StickerPackHint));
    shown(panel).then(|| Form {
        title: i18n::text(l, title).into(),
        hint: hint.map(str::to_string),
        choices: vec![],
        chosen: None,
        fields: vec![Field::AssetName],
        buttons,
        error: assets.refused.clone(),
    })
}

/// Only for the name of a member; the list below follows it at once.
pub fn members(l: Locale, state: &AppState) -> Option<Form> {
    if !state.is_panel_open(Panel::Members) || covered(state) {
        return None;
    }
    Some(Form {
        title: i18n::text(l, Msg::Members).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![Field::MemberFilter],
        buttons: vec![],
        error: None,
    })
}

/// Who is meant, and why something is done to them. What is done is chosen beside it.
pub fn cases(l: Locale, state: &AppState) -> Option<Form> {
    if !state.is_panel_open(Panel::Moderation) || covered(state) {
        return None;
    }
    Some(Form {
        title: i18n::text(l, Msg::Moderation).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![Field::MemberMeant, Field::ActionReason],
        buttons: vec![],
        error: None,
    })
}

/// How much of it an AutoMod rule looks for. What it looks for is chosen above.
pub fn rule(l: Locale, state: &AppState) -> Option<Form> {
    let draft = state.moderation.as_ref()?.rule.as_ref()?;
    if !state.is_panel_open(Panel::AutoMod) || covered(state) {
        return None;
    }
    let mut fields = vec![];
    if draft.has_words() {
        fields.push(Field::RuleWords);
    }
    if draft.kind().limit.is_some() {
        fields.push(Field::RuleLimit);
    }
    if draft.has_window() {
        fields.push(Field::RuleWindow);
    }
    if draft.times_out() {
        fields.push(Field::RuleMinutes);
    }
    Some(Form {
        title: i18n::text(l, draft.kind().label).into(),
        hint: Some(i18n::text(l, draft.kind().hint).into()),
        choices: vec![],
        chosen: None,
        fields,
        buttons: vec![Button::SaveRule, Button::CancelRule],
        error: draft.error.clone(),
    })
}

/// What to look for, and where.
pub fn search(l: Locale, state: &AppState) -> Option<Form> {
    if !state.is_panel_open(Panel::Search) || covered(state) {
        return None;
    }
    Some(Form {
        title: i18n::text(l, Msg::SearchPanel).into(),
        hint: None,
        choices: vec![Button::SearchHere, Button::SearchEverywhere],
        chosen: Some(match state.search_widely {
            true => Button::SearchEverywhere,
            false => Button::SearchHere,
        }),
        fields: vec![Field::SearchText],
        buttons: vec![Button::Search],
        error: None,
    })
}

/// The fields of the page of the studio that is open.
pub fn look(l: Locale, state: &AppState) -> Option<Form> {
    use crate::appearance::Page;
    let studio = &state.studio;
    if !state.is_panel_open(Panel::Appearance) || !studio.advanced || covered(state) {
        return None;
    }
    let (title, fields, buttons): (_, &[Field], &[Button]) = match studio.page {
        Page::Colours => (Msg::StudioColours, &[Field::LookColour], &[]),
        Page::Text => (Msg::StudioText, &[Field::LookFont], &[]),
        Page::Profiles => (
            Msg::StudioProfiles,
            &[Field::LookName, Field::RuleFrom, Field::RuleTo],
            &[Button::RenameLook, Button::AddHours],
        ),
        _ => return None,
    };
    Some(Form {
        title: i18n::text(l, title).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: fields.to_vec(),
        buttons: buttons.to_vec(),
        error: None,
    })
}

/// The words of one's own profile, in the profile panel.
pub fn profile(l: Locale, state: &AppState) -> Option<Form> {
    if !state.is_panel_open(Panel::Profile) || covered(state) {
        return None;
    }
    let profile = &state.social.profile;
    Some(Form {
        title: i18n::text(l, Msg::Profile).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![
            Field::DisplayName,
            Field::Bio,
            Field::Pronouns,
            Field::StatusText,
        ],
        // They stay where they are, and say when there is nothing to save: `Button::cannot`.
        buttons: vec![Button::SaveProfile, Button::SaveStatus],
        error: profile.refused.clone(),
    })
}

/// Asking somebody to be a friend, in the friends panel. A report being written goes before it.
pub fn friend(l: Locale, state: &AppState) -> Option<Form> {
    if !state.is_panel_open(Panel::Friends) || covered(state) {
        return None;
    }
    let friends = &state.social.friends;
    Some(Form {
        title: i18n::text(l, Msg::AddFriend).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: vec![Field::FriendName],
        // Nothing to send twice while the server answers.
        buttons: if friends.loading {
            vec![]
        } else {
            vec![Button::AddFriend]
        },
        error: friends.error.clone(),
    })
}

/// The new post of an open forum, or the search in it. The forms of `current` before it go first.
pub fn forum(l: Locale, state: &AppState) -> Option<Form> {
    let in_panel = [
        stage, bot, role, security, friend, poll, later, server, group, event, profile, asset,
        look, members, search, rule,
    ]
    .iter()
    .any(|f| f(l, state).is_some());
    if in_panel || covered(state) || state.forum_channel().is_none() {
        return None;
    }
    let forum = &state.social.forum;
    let form = |title, fields: &[Field], buttons: &[Button]| Form {
        title: i18n::text(l, title).into(),
        hint: None,
        choices: vec![],
        chosen: None,
        fields: fields.to_vec(),
        buttons: buttons.to_vec(),
        error: forum.refused.clone(),
    };
    Some(if !forum.writing {
        form(
            Msg::ForumSearch,
            &[Field::ForumSearch],
            &[Button::SearchForum],
        )
    } else if forum.editing.is_some() {
        let all = [Button::SavePost, Button::CancelPost];
        form(
            Msg::ForumEditPost,
            &[Field::PostTitle, Field::PostTags],
            &all[usize::from(forum.changing())..],
        )
    } else {
        let all = [Button::CreatePost, Button::CancelPost];
        form(
            Msg::ForumNewPost,
            &[Field::PostTitle, Field::PostText, Field::PostTags],
            // Nothing to send twice while the server answers.
            &all[usize::from(forum.changing())..],
        )
    })
}

/// What an assistive technology asked a form for.
pub enum Intent {
    FocusField(Field),
    Fill(Field, String),
    FocusButton(Button),
    Press(Button),
}

/// Fields on screen that belong to no form.
pub fn loose(state: &AppState) -> Vec<Field> {
    // Everyone watching may queue a video (D10-21-09), so the link field is there for all of them.
    let watching = state.watch.is_some();
    let signed_in = state.sign_in == SignIn::SignedIn;
    let prefs = state.notifications.as_ref().and_then(|n| n.prefs.as_ref());
    let words = state.is_panel_open(Panel::NotificationPrefs) && prefs.is_some();
    let film = (watching && signed_in).then_some(Field::WatchVideo);
    let words = (words && signed_in && !covered(state)).then_some(Field::WatchWords);
    let sounds = signed_in && !covered(state) && state.is_panel_open(Panel::Sounds);
    let sounds = sounds.then_some(Field::SoundSearch);
    film.into_iter().chain(words).chain(sounds).collect()
}

fn of_field(field: Field, action: Action, value: Option<String>) -> Option<Intent> {
    match action {
        Action::Focus | Action::Click => Some(Intent::FocusField(field)),
        Action::SetValue => value.map(|text| Intent::Fill(field, text)),
        _ => None,
    }
}

/// `None` when `node` is not part of the form on screen or cannot do that.
pub fn interpret(
    state: &AppState,
    node: NodeId,
    action: Action,
    value: Option<String>,
) -> Option<Intent> {
    if let Some(field) = loose(state).into_iter().find(|f| f.id() == node) {
        return of_field(field, action, value);
    }
    let form = current(i18n::locale(), state)?;
    if let Some(field) = form.fields.iter().find(|f| f.id() == node) {
        return of_field(*field, action, value);
    }
    let mut buttons = form.choices.iter().chain(&form.buttons);
    let button = *buttons.find(|b| b.id() == node)?;
    match action {
        Action::Focus => Some(Intent::FocusButton(button)),
        Action::Click => Some(Intent::Press(button)),
        _ => None,
    }
}

/// `current`, when that is the report.
fn forms_report(state: &AppState) -> Option<Form> {
    current(i18n::locale(), state).filter(|f| f.buttons.contains(&Button::CancelReport))
}

impl ClientView {
    pub(crate) fn form_field(&self, field: Field) -> &Entity<TextField> {
        match field {
            Field::User => &self.sign_in_user,
            Field::Password => &self.sign_in_password,
            Field::Code => &self.sign_in_code,
            Field::StepUpPassword => &self.step_up_password,
            Field::ReportDetail => &self.report_detail,
            Field::FriendName => &self.friend_name,
            Field::PostTitle => &self.post_fields[0],
            Field::PostText => &self.post_fields[1],
            Field::PostTags => &self.post_fields[2],
            Field::ForumSearch => &self.forum_search,
            Field::PageTitle => &self.page_fields[0],
            Field::PageText => &self.page_fields[1],
            Field::TaskTitle => &self.task_field,
            Field::TaskName => &self.task_fields[0],
            Field::TaskDue => &self.task_fields[1],
            Field::PollQuestion => &self.poll_fields[0],
            Field::CupName => &self.cup_field,
            Field::PollOptions => &self.poll_fields[1],
            Field::LaterText => &self.later_fields[0],
            Field::LaterTime => &self.later_fields[1],
            // One of them at a time.
            Field::AppealText | Field::AppealAnswer => &self.appeal_field,
            Field::ReactionEmoji => &self.reaction_role_field,
            // One of them at a time.
            Field::ServerName
            | Field::InviteCode
            | Field::ChannelName
            | Field::CategoryName
            | Field::GroupName => &self.server_field,
            Field::EventTitle => &self.event_fields[0],
            Field::EventAbout => &self.event_fields[1],
            Field::EventPlace => &self.event_fields[2],
            Field::EventStart => &self.event_fields[3],
            Field::EventEnd => &self.event_fields[4],
            Field::EventTimes => &self.event_fields[5],
            Field::EventGuest => &self.event_guest,
            Field::AssetName => &self.asset_name,
            Field::StageTopic => &self.stage_topic,
            Field::BotName => &self.bot_fields[0],
            Field::BotAbout => &self.bot_fields[1],
            Field::PackageWords => &self.package_fields[0],
            Field::PackageName | Field::PackageReport => &self.package_fields[1],
            Field::FeedAddress => &self.bot_fields[2],
            Field::FeedSecret => &self.bot_fields[3],
            Field::LookColour => &self.studio.colour,
            Field::LookFont => &self.studio.font,
            Field::LookName => &self.studio.name,
            Field::RuleFrom => &self.studio.from,
            Field::RuleTo => &self.studio.to,
            Field::MemberFilter => &self.member_filter,
            Field::SearchText => &self.search_text,
            Field::RuleWords => &self.rule_words,
            Field::RuleLimit => &self.rule_limit,
            Field::RuleWindow => &self.rule_window,
            Field::RuleMinutes => &self.rule_minutes,
            Field::MemberMeant => &self.moderation_target,
            Field::ActionReason => &self.moderation_reason,
            Field::WatchVideo => &self.watch_video,
            Field::WatchWords => &self.watch_words_text_field,
            Field::SoundSearch => &self.sound_search,
            Field::RoleName => &self.role_name_text_field,
            Field::RoleColor => &self.role_color_text_field,
            Field::AccountPassword => &self.security_fields[0],
            Field::NewPassword => &self.security_fields[1],
            Field::RepeatPassword => &self.security_fields[2],
            Field::ProofCode => &self.security_fields[3],
            Field::EmailAddress | Field::PasskeyName | Field::DeviceName | Field::PairCode => {
                &self.security_fields[4]
            }
            Field::SealedCode | Field::SealedKey => &self.sealed_field,
            Field::ChannelTopic | Field::Icon => &self.topic_field,
            Field::DisplayName => &self.profile_fields[0],
            Field::Bio => &self.profile_fields[1],
            Field::Pronouns => &self.profile_fields[2],
            Field::StatusText => &self.profile_fields[3],
        }
    }

    pub fn form_intent(&mut self, intent: Intent, window: &mut Window, cx: &mut Context<Self>) {
        match intent {
            Intent::FocusField(field) => {
                window.focus(&self.form_field(field).read(cx).focus_handle(cx))
            }
            Intent::Fill(field, text) => {
                let field = self.form_field(field).clone();
                field.update(cx, |f, cx| f.set_text(&text, cx));
            }
            Intent::FocusButton(button) => window.focus(&self.form_focus[button as usize]),
            Intent::Press(button) => self.press_form_button(button, cx),
        }
    }

    pub(crate) fn press_form_button(&mut self, button: Button, cx: &mut Context<Self>) {
        if button.cannot(&self.state).is_some() {
            return;
        }
        match button {
            Button::SignIn => self.submit_sign_in(cx),
            Button::Verify => self.submit_two_factor(cx),
            Button::Back => self.cancel_two_factor(cx),
            Button::StepUp => self.submit_step_up(cx),
            Button::CancelStepUp => {
                self.state.cancel_step_up();
                self.step_up_password
                    .update(cx, |f, cx| f.clear_submitted_text(cx));
                cx.notify();
            }
            Button::SendReport => self.submit_report(cx),
            Button::AddFriend => self.submit_friend(cx),
            Button::CreatePost | Button::SavePost => self.submit_post(cx),
            Button::SearchForum => self.submit_forum_search(cx),
            Button::SavePage | Button::KeepPage => self.submit_page(cx),
            Button::CancelPage => self.leave_page(cx),
            Button::AddTask => self.submit_task(cx),
            Button::SaveTask => self.save_task(cx),
            Button::CancelTask => {
                self.state.edit_task(None);
                self.fill_now(cx);
            }
            Button::CreatePoll => self.submit_poll(cx),
            Button::CreateCup => self.submit_cup(cx),
            Button::CancelCup => {
                self.state.write_cup(false);
                cx.notify();
            }
            Button::CancelPoll => {
                self.state.write_poll(false);
                cx.notify();
            }
            Button::SendLater => self.submit_later(cx),
            Button::SendAppeal => self.submit_appeal(cx),
            Button::AppealCorrect => self.submit_verdict(Verdict::Correct, cx),
            Button::AppealMistaken => self.submit_verdict(Verdict::Mistaken, cx),
            Button::AppealTooHarsh => self.submit_verdict(Verdict::TooHarsh, cx),
            Button::AppealNewInformation => self.submit_verdict(Verdict::NewInformation, cx),
            Button::CancelAppeal => self.step_appeal(None, cx),
            Button::SaveReactionRole => self.submit_reaction_role(cx),
            Button::CancelReactionRole => {
                self.state.cancel_reaction_role();
                self.fill_now(cx);
                cx.notify();
            }
            Button::CreateServer
            | Button::JoinServer
            | Button::CreateChannel
            | Button::SaveServer
            | Button::SaveChannel => self.submit_server(cx),
            Button::CreateGroup | Button::SaveGroup => self.submit_group(cx),
            Button::CancelGroup => self.write_group(None, cx),
            Button::CreateEvent | Button::SaveEvent => self.submit_event(cx),
            Button::InviteGuest => self.submit_event_guest(cx),
            Button::CancelEvent => self.write_event(None, cx),
            Button::EventOnce | Button::EventDaily | Button::EventWeekly | Button::EventMonthly => {
                let chosen = Button::REPEATS.iter().find(|(b, _)| *b == button);
                self.state.social.events.repeat = chosen.and_then(|(_, repeat)| *repeat);
                cx.notify();
            }
            Button::ChooseStickers | Button::SaveAsset => self.submit_asset(cx),
            Button::CancelAsset => self.cancel_asset(cx),
            Button::RenameLook => self.rename_profile(cx),
            Button::AddHours => self.add_hours(cx),
            Button::Search => self.submit_search(cx),
            Button::SaveRule => self.submit_rule(cx),
            Button::CancelRule => self.cancel_rule(cx),
            Button::SearchHere | Button::SearchEverywhere => {
                self.state.search_widely = button == Button::SearchEverywhere;
                if self.state.search.is_some() {
                    self.submit_search(cx);
                }
                cx.notify();
            }
            Button::SaveRole => self.submit_role(cx),
            Button::CancelRole => self.write_role(None, cx),
            Button::DoSecurity | Button::PairAllow => self.submit_security(cx),
            Button::PairRefuse => self.act(|s| s.refuse_pairing(), cx),
            Button::PairAgain => self.pair_device(cx),
            Button::CancelSecurity => self.step_security(None, cx),
            Button::DoSealed => self.submit_sealed(cx),
            Button::CancelSealed => self.ask_sealed(None, cx),
            Button::SaveBot => self.submit_bot(cx),
            Button::FindPackages => self.submit_package_search(cx),
            Button::CreateFromPackage | Button::ReportPackage => self.submit_package(cx),
            Button::CancelPackage => self.write_package(None, cx),
            Button::CancelBot => self.write_bot(None, cx),
            Button::SaveTopic => self.submit_stage_topic(cx),
            Button::CancelTopic => self.write_stage_topic(false, cx),
            Button::SaveProfile => self.save_profile(cx),
            Button::SaveStatus => self.save_status_text(cx),
            Button::KindText | Button::KindVoice | Button::KindForum | Button::KindStage => {
                let kind = ChannelKind::ALL[button as usize - Button::KindText as usize];
                self.write_server(Some(Writing::Channel(kind)), cx);
            }
            Button::CancelServer => {
                self.write_server(None, cx);
            }
            Button::CancelPost => {
                self.state.write_post(false);
                cx.notify();
            }
            Button::CancelReport => {
                self.state.cancel_report();
                cx.notify();
            }
            _ => {
                if let Some(reason) = button.reason() {
                    self.state.choose_report_reason(reason);
                    cx.notify();
                }
            }
        }
    }

    pub(crate) fn begin_report(&mut self, row_id: &str, in_thread: bool, cx: &mut Context<Self>) {
        if self.state.begin_report(row_id, in_thread) {
            self.report_detail.update(cx, |f, cx| f.set_text("", cx));
            cx.notify();
        }
    }

    /// The note stays in its field, so that a failed report can be sent again.
    pub(crate) fn submit_report(&mut self, cx: &mut Context<Self>) {
        let detail = self.report_detail.read(cx).text().to_string();
        let commands = self.state.submit_report(&detail);
        self.dispatch(commands, cx);
        cx.notify();
    }

    /// The keyboard goes to the report when it opens, and is never left on a part of it that
    /// is no longer shown: that would leave the window without a focus.
    pub(crate) fn keep_report_focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let form = forms_report(&self.state);
        let opened = form.is_some() && !self.report_shown;
        self.report_shown = form.is_some();
        let offered = |b: &Button| {
            let shown = form.iter().flat_map(|f| f.choices.iter().chain(&f.buttons));
            shown.into_iter().any(|s| s == b)
        };
        let of_report =
            Button::ALL[Button::ReasonSpam as usize..=Button::CancelReport as usize].iter();
        let mut gone = of_report.filter(|b| !offered(b));
        let detail = self.report_detail.read(cx).focus_handle(cx);
        let detail_gone = form.as_ref().is_none_or(|f| f.fields.is_empty());
        let lost = gone.any(|b| self.form_focus[*b as usize].is_focused(window))
            || detail_gone && detail.is_focused(window);
        match form {
            Some(form) if opened => {
                if let Some(chosen) = form.chosen {
                    window.focus(&self.form_focus[chosen as usize]);
                }
            }
            Some(_) if lost => window.focus(&self.form_focus[Button::CancelReport as usize]),
            None if lost => window.focus(&self.composer.read(cx).focus_handle(cx)),
            _ => {}
        }
    }

    /// The keyboard does not stay on a part of a panel's or the forum's form that is gone.
    pub(crate) fn keep_form_focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.follow_panel(window, cx);
        let form = current(i18n::locale(), &self.state);
        // Asked of the field on screen, not of its name: some share one.
        let on_field = |f: &Field| {
            self.form_field(*f)
                .read(cx)
                .focus_handle(cx)
                .is_focused(window)
        };
        let of_form = form.iter().flat_map(|form| &form.fields);
        let has = of_form.chain(&loose(&self.state)).any(on_field);
        let offers = |b: Button| {
            let shown = form.iter().flat_map(|f| f.choices.iter().chain(&f.buttons));
            shown.into_iter().any(|s| *s == b)
        };
        let field_gone = !has
            && Field::ALL[Field::FriendName as usize..]
                .iter()
                .any(on_field);
        let button_gone = Button::ALL[Button::AddFriend as usize..]
            .iter()
            .any(|b| !offers(*b) && self.form_focus[*b as usize].is_focused(window));
        if !field_gone && !button_gone {
            return;
        }
        match form.as_ref().and_then(|form| form.buttons.first()) {
            Some(button) => window.focus(&self.form_focus[*button as usize]),
            None => window.focus(&self.composer.read(cx).focus_handle(cx)),
        }
    }

    /// What is typed goes to the panel that was opened, not into the message behind it.
    fn follow_panel(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let now = self.state.active_panel;
        let before = std::mem::replace(&mut self.panel_before, now);
        if now == before {
            return;
        }
        let writes = self.composer.read(cx).focus_handle(cx);
        match now {
            Some(Panel::Search) => {
                let field = self.search_text.read(cx).focus_handle(cx);
                window.focus(&field)
            }
            Some(panel) if crate::ui::in_settings(panel) => {
                let inside = before.is_some_and(crate::ui::in_settings);
                if !inside || writes.is_focused(window) {
                    window.focus(&self.settings_focus)
                }
            }
            _ if self.settings_focus.is_focused(window) => window.focus(&writes),
            _ => {}
        }
    }

    /// The panel has this title already.
    pub(crate) fn panel_says(&self, words: &str) -> bool {
        let panel = self.state.active_panel;
        // There the choice above the form says it.
        let tasks = panel == Some(Panel::Pages) && words == i18n::t(Msg::Tasks);
        let title = panel.and_then(crate::ui::panel_title);
        tasks || title.is_some_and(|title| i18n::t(title) == words)
    }

    /// The report on screen, unless a password is asked first.
    pub(crate) fn report_view(&self, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let form = forms_report(&self.state)?;
        Some(
            div()
                .id("report-form")
                .px_4()
                .py_2()
                .bg(theme::rgb(theme::PANEL))
                .child(self.form_view(&form, cx))
                .into_any_element(),
        )
    }

    /// Send the password asked again; the field is cleared either way.
    pub(crate) fn submit_step_up(&mut self, cx: &mut Context<Self>) {
        let code = self.state.moderation.as_ref();
        let code = code.and_then(|m| m.step_up_prompt.as_ref()?.code.then_some(()));
        let field = match code {
            Some(()) => &self.security_fields[3],
            None => &self.step_up_password,
        };
        let password = field.read(cx).text().to_string();
        field.update(cx, |f, cx| f.clear_submitted_text(cx));
        let commands = self.state.submit_step_up(&password);
        self.dispatch(commands, cx);
        cx.notify();
    }

    /// The part of `form` that has the keyboard.
    pub(crate) fn form_focused(
        &self,
        form: &Form,
        window: &Window,
        cx: &gpui::App,
    ) -> Option<NodeId> {
        let field = |f: &&Field| {
            let handle = self.form_field(**f).read(cx).focus_handle(cx);
            handle.is_focused(window)
        };
        let button = |b: &&Button| self.form_focus[**b as usize].is_focused(window);
        let fields = form.fields.iter().find(field).map(|f| f.id());
        let mut buttons = form.choices.iter().chain(&form.buttons);
        fields.or_else(|| buttons.find(button).map(|b| b.id()))
    }

    pub(crate) fn form_view(&self, form: &Form, cx: &Context<Self>) -> gpui::AnyElement {
        self.form_with(form, None, cx)
    }

    /// A form on a card. `more` is what else is chosen before the button is pressed.
    pub(crate) fn form_card(
        &self,
        form: &Form,
        more: Option<gpui::AnyElement>,
        cx: &Context<Self>,
    ) -> gpui::AnyElement {
        let card = crate::kit::card().child(self.form_with(form, more, cx));
        card.into_any_element()
    }

    /// Some of the buttons of a form, beside each other.
    pub(crate) fn form_buttons(
        &self,
        form: &Form,
        buttons: &[Button],
        cx: &Context<Self>,
    ) -> gpui::Div {
        let map = &self.bounds;
        let button = |button: Button| {
            let at = button as usize;
            let chosen = form.chosen == Some(button);
            // The thing to do here; beside it, the way back.
            let first = form.buttons.first() == Some(&button) && !button.leaves();
            let off = button.cannot(&self.state).is_some();
            div()
                .id(("form-button", at))
                .relative()
                .px_3()
                .py_1()
                .rounded(crate::kit::corner(crate::kit::SMALL))
                .border_1()
                .border_color(theme::rgb(theme::EDGE))
                .bg(theme::rgb(if chosen || first {
                    theme::CHOSEN
                } else {
                    theme::BUTTON
                }))
                .map(|d| {
                    if off {
                        d.opacity(0.5)
                    } else {
                        d.cursor_pointer()
                    }
                })
                .track_focus(&self.form_focus[at])
                .focus(|d| d.border_color(theme::rgb(theme::STRONG)))
                .child(i18n::t(button.label()))
                .child(a11y::track(button.id().0, map))
                .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| {
                    v.press_form_button(button, cx);
                }))
        };
        let buttons = buttons.iter().copied().map(button);
        div().flex().flex_wrap().gap_2().children(buttons)
    }

    fn form_with(
        &self,
        form: &Form,
        more: Option<gpui::AnyElement>,
        cx: &Context<Self>,
    ) -> gpui::AnyElement {
        let map = &self.bounds;
        let field = |f: &Field| {
            // A filled field no longer says what it is for.
            let name = div()
                .text_color(theme::rgb(theme::MUTED))
                .child(i18n::t(f.label()));
            // As wide as the form, not as its own words.
            div().w_full().child(name).child(
                div()
                    .relative()
                    .w_full()
                    .child(self.form_field(*f).clone())
                    .child(a11y::track(f.id().0, map)),
            )
        };
        let row = |buttons: &[Button]| self.form_buttons(form, buttons, cx);
        div()
            .relative()
            .flex()
            .flex_col()
            .w_full()
            .gap_2()
            .text_size(crate::kit::text(crate::kit::NOTE))
            .when(!self.panel_says(&form.title), |d| {
                d.child(
                    div()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(form.title.clone()),
                )
            })
            .children(form.hint.clone())
            .children((!form.choices.is_empty()).then(|| row(&form.choices)))
            .children(form.fields.iter().filter(|f| !f.stands_apart()).map(field))
            .children(more)
            .children(form.error.as_ref().map(|e| {
                div()
                    .text_color(theme::rgb(theme::BAD))
                    .child(format!("✗ {e}"))
            }))
            .children((!form.buttons.is_empty()).then(|| row(&form.buttons)))
            .child(a11y::track(FORM.0, map))
            .into_any_element()
    }

    pub(crate) fn field_node(&self, field: Field, l: Locale, cx: &gpui::App) -> (NodeId, Node) {
        let input = self.form_field(field).read(cx);
        // The value of a masked field stays in the field: not even its length is told.
        let mut node = Node::new(if input.is_masked() {
            Role::PasswordInput
        } else {
            Role::TextInput
        });
        if !input.is_masked() {
            node.set_value(input.text().to_string());
        }
        node.set_label(i18n::text(l, field.label()));
        node.add_action(Action::Focus);
        node.add_action(Action::SetValue);
        if let Some(b) = self.bounds.borrow().get(&field.id().0) {
            node.set_bounds(a11y::rect(b));
        }
        (field.id(), node)
    }

    /// The nodes of `form`; the first one holds the others.
    pub(crate) fn form_nodes(&self, form: &Form, l: Locale, cx: &gpui::App) -> Vec<(NodeId, Node)> {
        let bounds = self.bounds.borrow();
        let place = |id: NodeId, node: &mut Node| {
            if let Some(b) = bounds.get(&id.0) {
                node.set_bounds(a11y::rect(b));
            }
        };
        let mut nodes = vec![];
        if let Some(hint) = &form.hint {
            let mut node = Node::new(Role::Label);
            node.set_value(hint.clone());
            node.set_live(Live::Polite);
            nodes.push((HINT, node));
        }
        let press = |button: &Button| {
            let choice = form.choices.contains(button);
            let mut node = Node::new(if choice {
                Role::RadioButton
            } else {
                Role::Button
            });
            if choice {
                let chosen = form.chosen == Some(*button);
                node.set_toggled(if chosen {
                    Toggled::True
                } else {
                    Toggled::False
                });
            }
            node.set_label(i18n::text(l, button.label()));
            node.add_action(Action::Focus);
            match button.cannot(&self.state) {
                Some(why) => {
                    node.set_disabled();
                    node.set_description(why);
                }
                None => node.add_action(Action::Click),
            }
            place(button.id(), &mut node);
            (button.id(), node)
        };
        nodes.extend(form.choices.iter().map(press));
        nodes.extend(form.fields.iter().map(|f| self.field_node(*f, l, cx)));
        let mut error = Node::new(Role::Alert);
        error.set_live(Live::Assertive);
        if let Some(text) = &form.error {
            error.set_label(text.clone());
        }
        nodes.push((ERROR, error));
        nodes.extend(form.buttons.iter().map(press));
        let mut group = Node::new(Role::Form);
        group.set_label(form.title.clone());
        group.set_children(nodes.iter().map(|(id, _)| *id).collect::<Vec<_>>());
        place(FORM, &mut group);
        nodes.insert(0, (FORM, group));
        nodes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_password_that_others_could_read_is_warned_about() {
        let said = |address: &str| which_server(Locale::En, address);
        assert_eq!(said(""), None);
        assert_eq!(
            said("https://bridge.example/"),
            Some("Server: bridge.example".into())
        );
        for here in [
            "http://localhost:3901",
            "http://127.0.0.1:3901",
            "http://[::1]:3901",
        ] {
            assert!(!said(here).unwrap().contains('⚠'), "{here}");
        }
        for open in [
            "http://bridge.example",
            "http://192.168.1.4:3901",
            "http://localhost.example",
            "http://localhost@bridge.example",
            "http://[2001:db8::1]:3901",
        ] {
            assert!(said(open).unwrap().contains('⚠'), "{open}");
        }
    }

    #[test]
    fn ids_do_not_overlap() {
        let mut ids = vec![FORM, ERROR, HINT];
        ids.extend(Field::ALL.map(Field::id));
        ids.extend(Button::ALL.map(Button::id));
        let unique: std::collections::BTreeSet<_> = ids.iter().map(|id| id.0).collect();
        assert_eq!(unique.len(), ids.len());
        for reason in Reason::ALL {
            assert_eq!(Button::of_reason(reason).reason(), Some(reason));
        }
        assert!(unique.first() > Some(&(a11y::world_id(crate::world_ui::SLOTS).0)));
    }

    #[test]
    fn only_what_is_on_screen_can_be_used() {
        let mut state = AppState::default();
        let can = |state: &AppState, id, action| interpret(state, id, action, None).is_some();
        assert!(!can(&state, Button::SignIn.id(), Action::Click), "pending");
        state.sign_in = SignIn::Credentials { error: None };
        assert!(can(&state, Button::SignIn.id(), Action::Click));
        assert!(!can(&state, Button::Verify.id(), Action::Click));
        assert!(can(&state, Field::User.id(), Action::Focus));
        assert!(!can(&state, Field::User.id(), Action::SetValue), "no value");
        assert!(!can(&state, Field::Code.id(), Action::Focus));
        state.sign_in = SignIn::SignedIn;
        assert_eq!(current(Locale::Tr, &state), None);
        assert!(!can(&state, Button::SignIn.id(), Action::Click));
    }
}
