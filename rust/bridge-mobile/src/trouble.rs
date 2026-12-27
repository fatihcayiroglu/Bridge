//! What can go wrong, as something a screen has words for in ten languages. The server's own words
//! are never shown: they are not in this person's language.

use bridge_net::ApiError;
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error, uniffi::Error)]
pub enum Trouble {
    #[error("not a server address")]
    BadAddress,
    #[error("the server cannot be reached")]
    Offline,
    #[error("wrong name or password")]
    WrongPassword,
    #[error("wrong code")]
    WrongCode,
    #[error("too late for this code; sign in again")]
    CodeExpired,
    #[error("the e-mail address is not verified")]
    Unverified,
    #[error("too often; again in {seconds} s")]
    Wait { seconds: u64 },
    #[error("signed out")]
    SignedOut,
    /// The vault of the system did not take the sign-in or did not give it back.
    #[error("the vault of the system is closed")]
    VaultClosed,
    #[error("not allowed")]
    NotAllowed,
    #[error("not there any more")]
    Gone,
    #[error("too long")]
    TooLong,
    /// The conversation is end-to-end encrypted and its keys are not on this device. Nothing is
    /// sent unencrypted instead.
    #[error("encrypted; the keys are not here")]
    Sealed,
    /// This needs a code of the authenticator app (or a backup code), not the password.
    #[error("a code of the authenticator app is needed")]
    SecondFactor,
    #[error("refused: {code}")]
    Refused { code: String },
    #[error("the server answered something else")]
    Unexpected,
}

fn field(body: &str, keys: &[&str]) -> Option<Value> {
    let body: Value = serde_json::from_str(body).ok()?;
    keys.iter().find_map(|key| body.get(*key).cloned())
}

/// How long the server asks to wait.
fn wait(body: &str) -> Option<u64> {
    field(body, &["retryAfter", "remainingSeconds"])?.as_u64()
}

impl Trouble {
    /// Of a sign-in, where a refusal means the password.
    pub(crate) fn signing_in(e: &ApiError) -> Self {
        match e {
            ApiError::Http { status: 401, .. } => Trouble::WrongPassword,
            ApiError::Http { status: 403, body } if body.contains("EMAIL_NOT_VERIFIED") => {
                Trouble::Unverified
            }
            other => other.into(),
        }
    }

    /// Of proving that this is still the person (`/step-up`), where a refusal means what was typed.
    pub(crate) fn proving(e: &ApiError) -> Self {
        match e {
            ApiError::Http { status: 400, body } if body.contains("STEP_UP_PROOF_INVALID") => {
                Trouble::WrongPassword
            }
            ApiError::Http { status: 400, body }
                if body.contains("STEP_UP_SECOND_FACTOR_REQUIRED") =>
            {
                Trouble::SecondFactor
            }
            ApiError::Http { status: 400, body } if body.contains("STEP_UP_NO_PASSWORD") => {
                Trouble::Refused {
                    code: "STEP_UP_NO_PASSWORD".into(),
                }
            }
            // Refused before it was sent: empty, or longer than any password can be.
            ApiError::ExportInvalid(_) => Trouble::WrongPassword,
            other => other.into(),
        }
    }

    /// Trying again later may do; anything else is an answer.
    pub(crate) fn passes(&self) -> bool {
        matches!(self, Trouble::Offline)
    }
}

impl From<&ApiError> for Trouble {
    fn from(e: &ApiError) -> Self {
        match e {
            ApiError::Transport(_) | ApiError::Timeout(_) | ApiError::Socket(_) => Trouble::Offline,
            ApiError::SessionEnded => Trouble::SignedOut,
            ApiError::TwoFactorCodeRejected(_) => Trouble::WrongCode,
            ApiError::TwoFactorChallengeExpired => Trouble::CodeExpired,
            ApiError::Http { status, body } => match (status, wait(body)) {
                (429, seconds) => Trouble::Wait {
                    seconds: seconds.unwrap_or(60),
                },
                (403, Some(seconds)) => Trouble::Wait { seconds },
                (403, None) => Trouble::NotAllowed,
                (404 | 410, _) => Trouble::Gone,
                (500.., _) => Trouble::Offline,
                _ => Trouble::Unexpected,
            },
            ApiError::Refused { event, payload } => {
                let body = payload.to_string();
                if let Some(seconds) = wait(&body) {
                    return Trouble::Wait { seconds };
                }
                let code = field(&body, &["code"]).and_then(|c| c.as_str().map(str::to_string));
                match code.as_deref() {
                    Some("MESSAGE_TOO_LONG") => Trouble::TooLong,
                    Some("FORBIDDEN" | "NO_PERMISSION" | "MISSING_PERMISSION") => {
                        Trouble::NotAllowed
                    }
                    _ => Trouble::Refused {
                        code: code.unwrap_or_else(|| event.clone()),
                    },
                }
            }
            ApiError::StepUpRequired { .. } => Trouble::NotAllowed,
            _ => Trouble::Unexpected,
        }
    }
}

impl From<ApiError> for Trouble {
    fn from(e: ApiError) -> Self {
        (&e).into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn http(status: u16, body: &str) -> ApiError {
        let body = body.into();
        ApiError::Http { status, body }
    }

    #[test]
    fn every_answer_has_a_name_and_the_servers_words_stay_out_of_it() {
        for (error, trouble) in [
            (
                http(429, r#"{"retryAfter":7}"#),
                Trouble::Wait { seconds: 7 },
            ),
            (http(429, "x"), Trouble::Wait { seconds: 60 }),
            (http(403, r#"{"error":"Yetkin yok"}"#), Trouble::NotAllowed),
            (http(404, ""), Trouble::Gone),
            (http(502, ""), Trouble::Offline),
            (http(418, "secret words"), Trouble::Unexpected),
            (ApiError::Timeout("x".into()), Trouble::Offline),
            (ApiError::SessionEnded, Trouble::SignedOut),
        ] {
            assert_eq!(Trouble::from(&error), trouble, "{error}");
        }
        let refused = |payload| {
            Trouble::from(ApiError::Refused {
                event: "error:message".into(),
                payload,
            })
        };
        assert_eq!(
            refused(serde_json::json!({"code": "MESSAGE_TOO_LONG"})),
            Trouble::TooLong
        );
        assert_eq!(
            refused(serde_json::json!({"remainingSeconds": 4})),
            Trouble::Wait { seconds: 4 }
        );
        assert_eq!(
            refused(serde_json::json!({"message": "…"})),
            Trouble::Refused {
                code: "error:message".into()
            }
        );
    }

    #[test]
    fn a_refused_sign_in_says_which_part_of_it() {
        assert_eq!(Trouble::signing_in(&http(401, "")), Trouble::WrongPassword);
        let unverified = http(403, r#"{"code":"EMAIL_NOT_VERIFIED"}"#);
        assert_eq!(Trouble::signing_in(&unverified), Trouble::Unverified);
        assert_eq!(
            Trouble::signing_in(&http(403, r#"{"retryAfter":90}"#)),
            Trouble::Wait { seconds: 90 }
        );
    }
}
