//! Friends, requests and blocked people on the phones (NATIVE-PARITY A6 and A10; server `routes/friends.ts`).
//!
//! The server decides every step again; what is kept here only chooses what to draw. After each step the three lists
//! are read again, so that a screen never shows a friendship that the server did not make.

use bridge_net::{BlockedUser, FriendRequest, User};

use crate::Trouble;
use crate::bridge::{Bridge, Inner};
use crate::views::{Changed, Person};

/// How somebody shows: online, idle, do not disturb or offline. Anything else the server says reads as offline.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Presence {
    Online,
    Idle,
    Busy,
    Offline,
}

impl Presence {
    fn of(user: &User) -> Self {
        match user.extra.get("status").and_then(|s| s.as_str()) {
            Some("online") => Presence::Online,
            Some("idle") => Presence::Idle,
            Some("dnd") => Presence::Busy,
            _ => Presence::Offline,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FriendRow {
    pub person: Person,
    pub presence: Presence,
    /// What they wrote as their status, empty when none or hidden.
    pub status: String,
}

/// Somebody who asks to be a friend; `request_id` is what an answer names.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct AskRow {
    pub request_id: String,
    pub person: Person,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct BlockedRow {
    pub user_id: String,
    /// `None` when the account is gone.
    pub person: Option<Person>,
}

/// The three lists, as last read. `loaded` is false until they were read once.
#[derive(Debug, Clone, PartialEq, Eq, Default, uniffi::Record)]
pub struct PeopleView {
    pub loaded: bool,
    pub friends: Vec<FriendRow>,
    pub asking: Vec<AskRow>,
    pub blocked: Vec<BlockedRow>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct People {
    loaded: bool,
    friends: Vec<User>,
    asking: Vec<FriendRequest>,
    blocked: Vec<BlockedUser>,
}

fn order(rank: Presence) -> u8 {
    match rank {
        Presence::Online => 0,
        Presence::Idle => 1,
        Presence::Busy => 2,
        Presence::Offline => 3,
    }
}

/// Friends who are there first, then by name; requests and blocked people by name.
pub(crate) fn view(people: &People) -> PeopleView {
    let mut friends: Vec<FriendRow> = people
        .friends
        .iter()
        .map(|u| FriendRow {
            person: Person::from(u),
            presence: Presence::of(u),
            status: u
                .extra
                .get("statusText")
                .and_then(|s| s.as_str())
                .unwrap_or_default()
                .trim()
                .to_string(),
        })
        .collect();
    friends.sort_by(|a, b| {
        order(a.presence).cmp(&order(b.presence)).then_with(|| {
            a.person
                .name
                .to_lowercase()
                .cmp(&b.person.name.to_lowercase())
        })
    });
    let mut asking: Vec<AskRow> = people
        .asking
        .iter()
        .filter_map(|r| {
            r.sender.as_ref().map(|u| AskRow {
                request_id: r.id.clone(),
                person: Person::from(u),
            })
        })
        .collect();
    asking.sort_by(|a, b| {
        a.person
            .name
            .to_lowercase()
            .cmp(&b.person.name.to_lowercase())
    });
    let mut blocked: Vec<BlockedRow> = people
        .blocked
        .iter()
        .map(|b| BlockedRow {
            user_id: b.user_id.clone(),
            person: b.user.as_ref().map(Person::from),
        })
        .collect();
    blocked.sort_by(|a, b| {
        let name = |r: &BlockedRow| {
            r.person
                .as_ref()
                .map(|p| p.name.to_lowercase())
                .unwrap_or_default()
        };
        name(a).cmp(&name(b))
    });
    PeopleView {
        loaded: people.loaded,
        friends,
        asking,
        blocked,
    }
}

impl Inner {
    pub(crate) async fn people(&self) -> Result<(), Trouble> {
        let session = self.session()?;
        let all = tokio::try_join!(
            self.api.friends(&session),
            self.api.friend_requests(&session),
            self.api.blocked_users(&session)
        );
        let (friends, asking, blocked) = self.heard(all)?;
        self.state().people = People {
            loaded: true,
            friends,
            asking,
            blocked,
        };
        self.tell(Changed::People);
        Ok(())
    }
}

/// A name as typed to ask somebody: `@ada` and ` ada ` are `ada`; nothing, or a name with a space in it, is no name.
pub(crate) fn tidy_name(typed: &str) -> Option<String> {
    let name = typed.trim().trim_start_matches('@');
    (!name.is_empty() && name.len() <= 64 && !name.chars().any(char::is_whitespace))
        .then(|| name.to_string())
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    pub async fn load_people(&self) -> Result<(), Trouble> {
        self.inner().people().await
    }

    pub fn people(&self) -> PeopleView {
        view(&self.inner().state().people)
    }

    /// Ask somebody by their user name to be a friend.
    pub async fn ask_friend(&self, username: String) -> Result<(), Trouble> {
        let name = tidy_name(&username).ok_or(Trouble::Refused {
            code: "NO_SUCH_NAME".into(),
        })?;
        let session = self.inner().session()?;
        self.inner()
            .heard(self.inner().api.friend_request(&session, &name).await)?;
        self.inner().people().await
    }

    pub async fn answer_friend(&self, request_id: String, accept: bool) -> Result<(), Trouble> {
        let session = self.inner().session()?;
        self.inner().heard(
            self.inner()
                .api
                .friend_answer(&session, &request_id, accept)
                .await,
        )?;
        self.inner().people().await
    }

    pub async fn remove_friend(&self, user_id: String) -> Result<(), Trouble> {
        let session = self.inner().session()?;
        self.inner()
            .heard(self.inner().api.friend_remove(&session, &user_id).await)?;
        self.inner().people().await
    }

    /// Blocking somebody also ends the friendship (the server's rule).
    pub async fn block(&self, user_id: String) -> Result<(), Trouble> {
        let session = self.inner().session()?;
        self.inner()
            .heard(self.inner().api.block_user(&session, &user_id).await)?;
        self.inner().people().await
    }

    pub async fn unblock(&self, user_id: String) -> Result<(), Trouble> {
        let session = self.inner().session()?;
        self.inner()
            .heard(self.inner().api.unblock_user(&session, &user_id).await)?;
        self.inner().people().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn user(id: &str, name: &str, status: &str, text: &str) -> User {
        serde_json::from_value(json!({ "_id": id, "username": id, "displayName": name, "status": status, "statusText": text })).unwrap()
    }

    #[test]
    fn friends_who_are_there_come_first_then_by_name() {
        let people = People {
            loaded: true,
            friends: vec![
                user("c", "cem", "offline", ""),
                user("a", "Ada", "idle", " away "),
                user("b", "bo", "online", ""),
                user("d", "Dee", "dnd", ""),
                user("e", "eve", "mystery", ""),
            ],
            ..Default::default()
        };
        let v = view(&people);
        let names: Vec<_> = v.friends.iter().map(|f| f.person.name.as_str()).collect();
        assert_eq!(names, ["bo", "Ada", "Dee", "cem", "eve"]);
        assert_eq!(v.friends[1].status, "away");
        assert_eq!(v.friends[2].presence, Presence::Busy);
        // What the server does not say is offline.
        assert_eq!(v.friends[4].presence, Presence::Offline);
        assert!(v.loaded);
    }

    #[test]
    fn requests_without_a_sender_are_left_out_and_a_gone_blocked_account_has_no_person() {
        let asking: Vec<FriendRequest> = serde_json::from_value(json!([
            { "_id": "r2", "userId": "z", "sender": { "_id": "z", "username": "zed", "displayName": "Zed" } },
            { "_id": "r1", "userId": "y" },
            { "_id": "r3", "userId": "a", "sender": { "_id": "a", "username": "amy", "displayName": "amy" } }
        ])).unwrap();
        let blocked: Vec<BlockedUser> = serde_json::from_value(json!([
            { "userId": "gone" },
            { "userId": "b", "user": { "_id": "b", "username": "bob", "displayName": "Bob" } }
        ]))
        .unwrap();
        let v = view(&People {
            loaded: true,
            asking,
            blocked,
            ..Default::default()
        });
        assert_eq!(
            v.asking
                .iter()
                .map(|a| a.request_id.as_str())
                .collect::<Vec<_>>(),
            ["r3", "r2"]
        );
        assert_eq!(v.blocked[0].user_id, "gone");
        assert!(v.blocked[0].person.is_none());
        assert_eq!(v.blocked[1].person.as_ref().unwrap().username, "bob");
    }

    #[test]
    fn nothing_is_shown_before_the_lists_were_read() {
        assert_eq!(view(&People::default()), PeopleView::default());
    }

    #[test]
    fn a_name_is_tidied_before_it_is_asked_for() {
        assert_eq!(tidy_name(" @ada ").as_deref(), Some("ada"));
        assert_eq!(tidy_name("@"), None);
        assert_eq!(tidy_name("two words"), None);
        assert_eq!(tidy_name(&"x".repeat(65)), None);
    }
}
