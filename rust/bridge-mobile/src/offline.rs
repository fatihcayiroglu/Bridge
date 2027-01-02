//! Opening the app with no network at all (D46-01-12, local-first start), as the web does it
//! (`client/js/core/local-first/offline-session.ts`, `navigation-cache.ts`).
//!
//! * After every sign-in the server took, the phone keeps an *offline grant* in the person's encrypted copy
//!   (`kept.rs`): who they are, bound to the sign-in kept in the vault by its digest, and when the server last said
//!   yes to it. With it, the lists the server last gave: the servers, the channels of each server looked at, and the
//!   direct and group conversations.
//! * Started with no network, the phone opens that copy only if the vault still holds the same sign-in, the grant is
//!   younger than a week by the phone's clock and the clock has not gone back behind it, and then shows the lists and
//!   the kept conversations as they were, read only, with the link offline.
//! * It tries the server again by itself, with growing pauses while the app is in front. Once the server takes the
//!   sign-in, everything is read from the server again; once it refuses it, the phone signs out here.
//! * A grant never lets anything be done on the server: nothing is sent while it is the only proof.

use std::sync::{Arc, Weak};

use bridge_core::record::Namespace;
use bridge_net::{ApiError, Category, Channel, ChannelList, DmConversation, GroupDm, Server, User};
use serde_json::{Value, json};

use crate::{Changed, Link, Person, bridge::Inner};

/// The longest a grant is good for without the server.
const GRANT_GOOD_FOR_MS: f64 = 7.0 * 24.0 * 60.0 * 60.0 * 1000.0;
/// How far the phone's clock may have gone back before a grant is not believed.
const CLOCK_SKEW_MS: f64 = 5.0 * 60.0 * 1000.0;
const GRANT: &str = "offline-grant";
const SERVERS: &str = "servers";
const DIRECTS: &str = "directs";
const GROUPS: &str = "groups";
/// The most entries of a list kept.
const LIST_AT_MOST: usize = 500;

fn now() -> f64 {
    let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    since.map_or(0.0, |d| d.as_millis() as f64)
}

fn channels_record(server_id: &str) -> String {
    format!("channels:{server_id}")
}

/// What the server sent, as it sent it: what is read back goes through the same reading.
fn raw<'a, T: 'a>(
    items: impl IntoIterator<Item = &'a T>,
    map: fn(&T) -> &serde_json::Map<String, Value>,
) -> Value {
    Value::Array(
        items
            .into_iter()
            .take(LIST_AT_MOST)
            .map(|item| Value::Object(map(item).clone()))
            .collect(),
    )
}

/// A list kept by [`raw`], each entry read as the server's would be; what cannot be read is left out.
macro_rules! read_list {
    ($value:expr) => {
        $value
            .and_then(Value::as_array)
            .map(|all| {
                all.iter()
                    .take(LIST_AT_MOST)
                    .filter_map(|one| serde_json::from_value(one.clone()).ok())
                    .collect()
            })
            .unwrap_or_default()
    };
}

/// Why a grant opens nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NoGrant {
    NoAccount,
    NoCopy,
    Missing,
    OtherAccount,
    OtherSignIn,
    Expired,
    Clock,
}

/// Whether `grant` lets `user_id` in with the sign-in whose digest is `digest`, at `now`.
pub(crate) fn check_grant(
    grant: &Value,
    user_id: &str,
    digest: &str,
    now: f64,
) -> Result<User, NoGrant> {
    if grant.get("v").and_then(Value::as_u64) != Some(1) {
        return Err(NoGrant::Missing);
    }
    if grant.get("userId").and_then(Value::as_str) != Some(user_id) {
        return Err(NoGrant::OtherAccount);
    }
    let kept = grant
        .get("tokenDigest")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !bridge_core::crypto::constant_time_eq(kept.as_bytes(), digest.as_bytes()) {
        return Err(NoGrant::OtherSignIn);
    }
    let said = grant
        .get("validatedAt")
        .and_then(Value::as_f64)
        .unwrap_or(f64::NAN);
    let until = grant
        .get("expiresAt")
        .and_then(Value::as_f64)
        .unwrap_or(f64::NAN);
    if !said.is_finite() || !until.is_finite() || said > now + CLOCK_SKEW_MS {
        return Err(NoGrant::Clock);
    }
    if now >= until || until - said > GRANT_GOOD_FOR_MS {
        return Err(NoGrant::Expired);
    }
    let user: User = grant
        .get("user")
        .cloned()
        .and_then(|user| serde_json::from_value(user).ok())
        .ok_or(NoGrant::Missing)?;
    if user.id != user_id {
        return Err(NoGrant::OtherAccount);
    }
    Ok(user)
}

impl Inner {
    /// Who was last signed in here, in the vault beside the sign-in itself.
    fn offline_name(&self) -> String {
        format!("offline {}", self.api.base())
    }

    /// The server took the sign-in just now: a grant for the next start with no network.
    pub(crate) fn keep_grant(&self) {
        let Some(store) = self.kept_store() else {
            return;
        };
        let Some(me) = self.state().me.clone() else {
            return;
        };
        let Ok(Some(cookie)) = self.vault.read(self.kept_name()) else {
            return;
        };
        let at = now();
        let grant = json!({
            "v": 1,
            "userId": me.id,
            "tokenDigest": bridge_core::crypto::local_digest_hex(&cookie),
            "validatedAt": at,
            "expiresAt": at + GRANT_GOOD_FOR_MS,
            "user": Value::Object(me.extra.clone()),
        });
        if store
            .put_json(Namespace::Session, GRANT, &grant, at, None)
            .is_ok()
        {
            let _ = self.vault.write(self.offline_name(), me.id);
        }
    }

    /// No grant any more: signing out here, or the server refused the sign-in.
    pub(crate) fn forget_grant(&self) {
        let _ = self.vault.erase(self.offline_name());
    }

    fn keep_list(&self, record: &str, value: Value) {
        if let Some(store) = self.kept_store() {
            let _ = store.put_json(Namespace::Navigation, record, &value, now(), None);
        }
    }

    /// The servers as the server gave them.
    pub(crate) fn keep_servers(&self, servers: &[Server]) {
        self.keep_list(SERVERS, raw(servers, |s| &s.extra));
    }

    /// The direct and group conversations as the server gave them.
    pub(crate) fn keep_directs(&self, directs: &[DmConversation], groups: &[GroupDm]) {
        self.keep_list(DIRECTS, raw(directs, |d| &d.extra));
        self.keep_list(GROUPS, raw(groups, |g| &g.extra));
    }

    /// The channels of a server as the server gave them.
    pub(crate) fn keep_channels(&self, server_id: &str, list: &ChannelList) {
        let value = json!({
            "channels": raw(&list.channels, |c| &c.extra),
            "categories": raw(&list.categories, |c| &c.extra),
        });
        self.keep_list(&channels_record(server_id), value);
    }

    /// Started with no network: the person of the grant, with the lists and conversations kept, read only. `None`
    /// when there is no grant that may be used; then the start waits for the network as before.
    pub(crate) fn enter_offline(self: &Arc<Self>, cookie: &str) -> Result<Person, NoGrant> {
        let user_id = match self.vault.read(self.offline_name()) {
            Ok(Some(id)) if bridge_e2ee::valid_id(&id) => id,
            _ => return Err(NoGrant::NoAccount),
        };
        self.forget();
        let placeholder: User =
            serde_json::from_value(json!({ "_id": user_id })).map_err(|_| NoGrant::NoAccount)?;
        self.state().me = Some(placeholder);
        self.open_kept();
        let refused = |this: &Self, why| {
            this.forget();
            Err(why)
        };
        let Some(store) = self.kept_store() else {
            return refused(self, NoGrant::NoCopy);
        };
        let grant = match store.get_json(Namespace::Session, GRANT) {
            Ok(Some(grant)) => grant,
            _ => return refused(self, NoGrant::Missing),
        };
        let digest = bridge_core::crypto::local_digest_hex(cookie);
        let user = match check_grant(&grant, &user_id, &digest, now()) {
            Ok(user) => user,
            Err(why) => return refused(self, why),
        };
        let list = |record: &str| store.get_json(Namespace::Navigation, record).ok().flatten();
        let servers: Vec<Server> = read_list!(list(SERVERS).as_ref());
        let directs: Vec<DmConversation> = read_list!(list(DIRECTS).as_ref());
        let groups: Vec<GroupDm> = read_list!(list(GROUPS).as_ref());
        let mut channels = std::collections::HashMap::new();
        for server in &servers {
            if let Some(kept) = list(&channels_record(&server.id)) {
                let lists: Vec<Channel> = read_list!(kept.get("channels"));
                let categories: Vec<Category> = read_list!(kept.get("categories"));
                channels.insert(server.id.clone(), ChannelList::new(lists, categories));
            }
        }
        let person = Person::from(&user);
        {
            let mut state = self.state();
            state.me = Some(user);
            state.away = true;
            state.servers = servers;
            state.directs = directs;
            state.groups = groups;
            state.channels = channels;
            state.line = Some(crate::spawn(come_back(
                Arc::downgrade(self),
                cookie.to_owned(),
            )));
        }
        self.link(Link::Offline);
        Ok(person)
    }
}

/// With no network since the start: the server is asked again, with growing pauses while the app is in front, until
/// it takes the sign-in or refuses it.
async fn come_back(inner: Weak<Inner>, cookie: String) {
    let Some(mut awake) = inner.upgrade().map(|inner| inner.keep.subscribe()) else {
        return;
    };
    let mut attempt = 0u32;
    loop {
        if awake.wait_for(|awake| *awake).await.is_err() {
            return;
        }
        let Some(this) = inner.upgrade() else { return };
        match this.api.resume(&cookie).await {
            Ok(session) => {
                // This task is the state's line: it is let go of, not ended, as the sign-in takes its place.
                drop(this.state().line.take());
                this.enter(session);
                this.tell(Changed::Servers);
                this.tell(Changed::Directs);
                return;
            }
            Err(ApiError::SessionEnded) => return this.over(),
            Err(_) => {
                drop(this);
                attempt = attempt.saturating_add(1);
                let _ = tokio::time::timeout(crate::bridge::pause(attempt), awake.changed()).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grant(at: f64) -> Value {
        json!({
            "v": 1,
            "userId": "u1",
            "tokenDigest": "abc",
            "validatedAt": at,
            "expiresAt": at + GRANT_GOOD_FOR_MS,
            "user": { "_id": "u1", "username": "ada", "displayName": "Ada" },
        })
    }

    #[test]
    fn a_grant_lets_in_only_its_person_with_its_sign_in_within_a_week() {
        let at = 1_800_000_000_000.0;
        let user = check_grant(&grant(at), "u1", "abc", at + 1000.0).unwrap();
        assert_eq!(
            (user.id.as_str(), user.display_name.as_str()),
            ("u1", "Ada")
        );
        assert_eq!(
            check_grant(&grant(at), "u2", "abc", at).unwrap_err(),
            NoGrant::OtherAccount
        );
        assert_eq!(
            check_grant(&grant(at), "u1", "abd", at).unwrap_err(),
            NoGrant::OtherSignIn
        );
        assert_eq!(
            check_grant(&grant(at), "u1", "abc", at + GRANT_GOOD_FOR_MS).unwrap_err(),
            NoGrant::Expired
        );
        assert_eq!(
            check_grant(&grant(at), "u1", "abc", at - CLOCK_SKEW_MS - 1.0).unwrap_err(),
            NoGrant::Clock,
            "the clock went back behind the server's yes"
        );
        let mut longer = grant(at);
        longer["expiresAt"] = json!(at + 2.0 * GRANT_GOOD_FOR_MS);
        assert_eq!(
            check_grant(&longer, "u1", "abc", at).unwrap_err(),
            NoGrant::Expired
        );
        let mut other = grant(at);
        other["user"] = json!({ "_id": "u9" });
        assert_eq!(
            check_grant(&other, "u1", "abc", at).unwrap_err(),
            NoGrant::OtherAccount
        );
        let mut old = grant(at);
        old["v"] = json!(2);
        assert_eq!(
            check_grant(&old, "u1", "abc", at).unwrap_err(),
            NoGrant::Missing
        );
    }

    #[test]
    fn what_is_kept_of_a_list_is_read_as_the_server_sent_it() {
        let servers: Vec<Server> = serde_json::from_value(json!([
            { "_id": "s1", "name": "Bay", "ownerId": "u1" },
            { "id": "s2", "name": "Hill" },
        ]))
        .unwrap();
        let kept = raw(&servers, |s| &s.extra);
        let back: Vec<Server> = read_list!(Some(&kept));
        assert_eq!(back, servers);
        let channels: Vec<Channel> = serde_json::from_value(json!([
            { "_id": "c2", "name": "two", "position": 2, "categoryId": "k1" },
            { "_id": "c1", "name": "one", "position": 1, "categoryId": "k1" },
        ]))
        .unwrap();
        let categories: Vec<Category> =
            serde_json::from_value(json!([{ "_id": "k1", "name": "Talk", "position": 0 }]))
                .unwrap();
        let list = ChannelList::new(channels, categories);
        let kept = json!({
            "channels": raw(&list.channels, |c| &c.extra),
            "categories": raw(&list.categories, |c| &c.extra),
        });
        let (channels, categories): (Vec<Channel>, Vec<Category>) = (
            read_list!(kept.get("channels")),
            read_list!(kept.get("categories")),
        );
        let back = ChannelList::new(channels, categories);
        assert_eq!(back, list);
        let none: Vec<Server> = read_list!(Some(&json!("no list")));
        assert!(none.is_empty());
    }
}
