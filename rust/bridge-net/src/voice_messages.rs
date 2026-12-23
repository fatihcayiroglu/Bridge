//! Voice messages (`server/routes/voicemsg.ts`), and the forms that files are sent in.

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::messaging::RawBody;
use crate::{Api, ApiError, Result};

/// Where a voice message goes. The server has no route for groups and threads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VoiceTo {
    Channel {
        server_id: String,
        channel_id: String,
    },
    Person(String),
}

/// What is known about a voice message without its sound.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct VoiceInfo {
    pub seconds: u32,
    /// 0 to 255 each; empty when the sender measured none.
    pub bars: Vec<u8>,
}

impl VoiceInfo {
    fn new(seconds: Option<&Value>, bars: Option<&Value>) -> Self {
        let seconds = seconds.and_then(Value::as_f64).unwrap_or(0.0);
        Self {
            seconds: seconds.clamp(0.0, f64::from(u32::MAX)) as u32,
            bars: bars
                .and_then(Value::as_str)
                .and_then(from_base64)
                .unwrap_or_default(),
        }
    }
}

/// A direct message carries this itself.
pub(crate) fn voice_from(m: &Map<String, Value>) -> Option<VoiceInfo> {
    let seconds = m.get("voiceDuration").filter(|v| !v.is_null())?;
    Some(VoiceInfo::new(Some(seconds), m.get("voiceWaveform")))
}

fn from_base64(text: &str) -> Option<Vec<u8>> {
    let mut out = vec![];
    let (mut held, mut bits) = (0u32, 0);
    for c in text.trim_end_matches('=').bytes() {
        let six = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        held = held << 6 | u32::from(six);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((held >> bits) as u8);
        }
    }
    Some(out)
}

/// A file in a form.
#[derive(Debug, Clone)]
pub struct FormFile<'a> {
    pub field: &'a str,
    pub name: &'a str,
    pub mime: &'a str,
    pub bytes: &'a [u8],
}

pub(crate) fn form(fields: &[(&str, &str)], files: &[FormFile<'_>]) -> RawBody {
    let boundary = format!("----bridge-gpui-{}", &crate::random_id("b")[2..26]);
    let size: usize = files.iter().map(|f| f.bytes.len() + 512).sum();
    let mut bytes = Vec::with_capacity(size + 1024);
    // As a browser writes the names in a form.
    let safe = |text: &str| {
        let text = text.replace('"', "%22");
        text.replace('\r', "%0D").replace('\n', "%0A")
    };
    for (name, value) in fields {
        let head =
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n");
        bytes.extend_from_slice(head.as_bytes());
        bytes.extend_from_slice(value.as_bytes());
        bytes.extend_from_slice(b"\r\n");
    }
    for file in files {
        let head = format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"{}\"; filename=\"{}\"\r\n\
             Content-Type: {}\r\n\r\n",
            file.field,
            safe(file.name),
            file.mime
        );
        bytes.extend_from_slice(head.as_bytes());
        bytes.extend_from_slice(file.bytes);
        bytes.extend_from_slice(b"\r\n");
    }
    bytes.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    RawBody::Bytes {
        content_type: format!("multipart/form-data; boundary={boundary}"),
        bytes,
    }
}

impl Api {
    /// `key` names the message: sent again with the same one, it is not posted twice.
    pub async fn send_voice(
        &self,
        token: &str,
        to: &VoiceTo,
        ogg: &[u8],
        info: &VoiceInfo,
        key: &str,
    ) -> Result<()> {
        let seconds = info.seconds.to_string();
        let bars: Vec<String> = info.bars.iter().map(u8::to_string).collect();
        let bars = bars.join(",");
        let mut fields = vec![("duration", seconds.as_str()), ("waveform", bars.as_str())];
        let path = match to {
            VoiceTo::Channel {
                server_id,
                channel_id,
            } => {
                fields.push(("channelId", channel_id));
                fields.push(("serverId", server_id));
                fields.push(("ackId", key));
                "/api/v1/voice-messages".to_string()
            }
            VoiceTo::Person(id) => {
                fields.push(("clientNonce", key));
                format!("/api/v1/voice-messages/dm/{id}")
            }
        };
        let file = FormFile {
            field: "audio",
            name: "voice.ogg",
            mime: "audio/ogg",
            bytes: ogg,
        };
        let body = form(&fields, &[file]);
        self.answered(Method::POST, &path, token, body).await?;
        Ok(())
    }

    /// Length and waveform of a voice message in a channel.
    pub async fn voice_info(&self, token: &str, message_id: &str) -> Result<VoiceInfo> {
        let path = format!("/api/v1/voice-messages/by-message/{message_id}");
        let info = self
            .answered(Method::GET, &path, token, RawBody::None)
            .await?;
        Ok(VoiceInfo::new(info.get("duration"), info.get("waveform")))
    }

    /// The JSON of a successful answer.
    pub(crate) async fn answered(
        &self,
        method: Method,
        path: &str,
        token: &str,
        body: RawBody,
    ) -> Result<Value> {
        let (status, _, body) = self.raw(method, path, token, body).await?;
        if !status.is_success() {
            return Err(Self::http_error(status, &body));
        }
        serde_json::from_slice(&body).map_err(|e| ApiError::Decode(e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_waveform_is_read_or_there_is_none() {
        assert_eq!(from_base64("AP8QBw=="), Some(vec![0, 255, 16, 7]));
        assert_eq!(from_base64("AP8Q"), Some(vec![0, 255, 16]));
        assert_eq!(from_base64("no base64!"), None);
        let message = json!({ "voiceDuration": 12, "voiceWaveform": "AP8Q" });
        let info = voice_from(message.as_object().unwrap()).unwrap();
        assert_eq!((info.seconds, info.bars), (12, vec![0, 255, 16]));
        let text = json!({ "voiceDuration": null });
        assert_eq!(voice_from(text.as_object().unwrap()), None);
    }

    #[test]
    fn a_name_cannot_leave_its_place_in_a_form() {
        let file = FormFile {
            field: "sticker",
            name: "a\"\r\nX: y.png",
            mime: "image/png",
            bytes: b"png",
        };
        let RawBody::Bytes { bytes, .. } = form(&[("name", "Kedi \"1\"")], &[file]) else {
            panic!("a form");
        };
        let text = String::from_utf8(bytes).unwrap();
        assert!(text.contains("name=\"name\"\r\n\r\nKedi \"1\"\r\n--"));
        assert!(text.contains(
            "filename=\"a%22%0D%0AX: y.png\"\r\nContent-Type: image/png\r\n\r\npng\r\n--"
        ));
        assert!(text.ends_with("--\r\n"));
    }
}
