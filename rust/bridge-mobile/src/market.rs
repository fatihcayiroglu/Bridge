//! The bots of the catalog for a community, on the phone (A13): what each asks to be allowed is shown, and adding
//! it agrees to exactly that. The server refuses where the bot asks for something else by now, or where this
//! account may not change the community. Making bots, and the packages of the marketplace, stay on the web and the
//! desktop.

use bridge_net::ListedBot;

use crate::Trouble;
use crate::bridge::Bridge;

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct BotRow {
    pub id: String,
    pub name: String,
    pub author: String,
    pub about: String,
    /// What it asks to be allowed, as the server names it; adding it agrees to these.
    pub asks: Vec<String>,
    /// Some entries only describe a bot.
    pub may_add: bool,
    /// The community has it.
    pub here: bool,
}

fn rows(listed: Vec<ListedBot>, installed: &[String]) -> Vec<BotRow> {
    let mut rows: Vec<BotRow> = listed
        .into_iter()
        .map(|b| BotRow {
            here: installed.contains(&b.id),
            id: b.id,
            name: b.name,
            author: b.author,
            about: b.description,
            asks: b.requested_scopes,
            may_add: b.installable,
        })
        .collect();
    // Those the community has first.
    rows.sort_by_key(|b| !b.here);
    rows
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// The bots of the catalog that answer `words` (all of them where it is empty), and which the community has.
    pub async fn bots_for(&self, server_id: String, words: String) -> Result<Vec<BotRow>, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let listed = inner.heard(inner.api.listed_bots(&session, &words).await)?;
        let installed = inner.heard(inner.api.installed_bots(&session, &server_id).await)?;
        Ok(rows(listed, &installed))
    }

    /// Adds the bot, agreeing to what it asked as it was shown.
    pub async fn add_bot(&self, server_id: String, bot: BotRow) -> Result<Vec<BotRow>, Trouble> {
        if !bot.may_add {
            return Err(Trouble::Refused {
                code: "BOT_NOT_INSTALLABLE".into(),
            });
        }
        let inner = self.inner();
        let session = inner.session()?;
        let added = inner
            .api
            .install_bot(&session, &server_id, &bot.id, &bot.asks);
        inner.heard(added.await)?;
        self.bots_for(server_id, String::new()).await
    }

    pub async fn remove_bot(
        &self,
        server_id: String,
        bot_id: String,
    ) -> Result<Vec<BotRow>, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let removed = inner.api.uninstall_bot(&session, &server_id, &bot_id);
        inner.heard(removed.await)?;
        self.bots_for(server_id, String::new()).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bot(id: &str, installable: bool) -> ListedBot {
        ListedBot {
            id: id.into(),
            name: format!("{id} botu"),
            author: "Bridge".into(),
            description: "yardım eder".into(),
            avatar: String::new(),
            requested_scopes: vec!["commands".into(), "messages:reply".into()],
            installable,
        }
    }

    #[test]
    fn those_the_community_has_come_first_with_what_each_asks() {
        let shown = rows(
            vec![bot("a", true), bot("b", false), bot("c", true)],
            &["c".into()],
        );
        assert_eq!(
            shown.iter().map(|b| b.id.as_str()).collect::<Vec<_>>(),
            ["c", "a", "b"]
        );
        assert!(shown[0].here && !shown[1].here);
        assert!(!shown[2].may_add);
        assert_eq!(shown[1].asks, ["commands", "messages:reply"]);
    }
}
