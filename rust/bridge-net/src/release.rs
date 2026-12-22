//! Reads the public release feed of the desktop client. No account, no cookies, nothing about this
//! device beyond the generic client name; HTTPS only, also after a redirect.

use std::time::Duration;

use crate::USER_AGENT;

/// A release is large: only silence ends the download, not its duration.
const SILENCE: Duration = Duration::from_secs(30);

#[derive(Debug, Clone)]
pub struct ReleaseFeed {
    http: reqwest::Client,
}

impl ReleaseFeed {
    pub fn new() -> Result<Self, String> {
        Self::build(true)
    }

    fn build(https_only: bool) -> Result<Self, String> {
        reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .https_only(https_only)
            .redirect(reqwest::redirect::Policy::limited(5))
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(SILENCE)
            .build()
            .map(|http| Self { http })
            .map_err(|e| e.to_string())
    }

    /// Hands the body at `url` to `sink` in pieces; an error of `sink` ends the transfer.
    pub async fn stream(
        &self,
        url: &str,
        mut sink: impl FnMut(&[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        let text = |e: reqwest::Error| e.without_url().to_string();
        let answer = self.http.get(url).send().await.map_err(text)?;
        let mut answer = answer.error_for_status().map_err(text)?;
        while let Some(chunk) = answer.chunk().await.map_err(text)? {
            sink(&chunk)?;
        }
        Ok(())
    }

    /// The whole body, refused as soon as it is longer than `limit`.
    pub async fn get(&self, url: &str, limit: u64) -> Result<Vec<u8>, String> {
        let mut body = Vec::new();
        self.stream(url, |chunk| {
            if (body.len() + chunk.len()) as u64 > limit {
                return Err(format!("more than {limit} bytes"));
            }
            body.extend_from_slice(chunk);
            Ok(())
        })
        .await?;
        Ok(body)
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;

    /// Answers every request with `response` and returns its address.
    async fn serve(response: String) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut request = [0; 2048];
                let _ = stream.read(&mut request).await;
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });
        format!("http://{address}/manifest.json")
    }

    #[tokio::test]
    async fn plain_http_is_never_used() {
        let url = serve("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok".into()).await;
        let feed = ReleaseFeed::new().unwrap();
        assert!(feed.get(&url, 100).await.is_err());
        let open = ReleaseFeed::build(false).unwrap();
        assert_eq!(open.get(&url, 100).await.unwrap(), b"ok");
    }

    #[tokio::test]
    async fn a_body_ends_at_the_limit_and_an_error_page_is_no_release() {
        let feed = ReleaseFeed::build(false).unwrap();
        let long = "x".repeat(5_000);
        let url = serve(format!(
            "HTTP/1.1 200 OK\r\ncontent-length: {}\r\n\r\n{long}",
            long.len()
        ))
        .await;
        assert_eq!(feed.get(&url, 5_000).await.unwrap().len(), 5_000);
        assert!(feed.get(&url, 4_999).await.is_err());
        let gone = serve("HTTP/1.1 404 Not Found\r\ncontent-length: 4\r\n\r\ngone".into()).await;
        assert!(feed.get(&gone, 100).await.is_err());
    }
}
