//! A person's own part in a server (A11, A12): making an invite to pass on, leaving a server, and, for its owner,
//! renaming it. The server decides each one; the list of servers is read again after it.

use crate::Trouble;
use crate::bridge::Bridge;

/// As long as the server lets a name be.
const NAME_AT_MOST: usize = 50;

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// A link that lets someone into the server, as the desktop makes it: the server's address and the code.
    pub async fn make_invite(&self, server_id: String) -> Result<String, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let code = inner.heard(inner.api.create_invite(&session, &server_id).await)?;
        Ok(format!(
            "{}/invite/{code}",
            inner.api.base().trim_end_matches('/')
        ))
    }

    /// The owner cannot leave, and is told so by the server.
    pub async fn leave_server(&self, server_id: String) -> Result<(), Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(inner.api.leave_server(&session, &server_id).await)?;
        self.load_servers().await
    }

    /// Only its owner may; the server keeps its picture.
    pub async fn rename_server(&self, server_id: String, name: String) -> Result<(), Trouble> {
        let name = name.trim();
        if name.is_empty() {
            return Err(Trouble::Refused {
                code: "NAME_EMPTY".into(),
            });
        }
        if name.chars().count() > NAME_AT_MOST {
            return Err(Trouble::TooLong);
        }
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(
            inner
                .api
                .rename_server(&session, &server_id, name, "")
                .await,
        )?;
        self.load_servers().await
    }
}
