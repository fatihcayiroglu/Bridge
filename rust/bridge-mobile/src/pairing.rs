//! Signing in with another device (`/api/pair`, directives 32 to 34), from both ends.
//!
//! A new phone shows a code as squares and letters; a device where the person is signed in
//! looks it up, sees which program asks and whether it is on another network, and allows it
//! with the password again (or a code of the authenticator app). The new phone then fetches a
//! session of its own: no token goes from one device to the other. The secret of the code never
//! leaves the core.

use bridge_net::{
    ApiError, Pairing, PairingOffer, PairingRefusal, Proof, shown_pair_code, tidy_pair_code,
};

use crate::Trouble;
use crate::bridge::{Bridge, Inner};
use crate::views::Person;

/// What a new device shows: the code as rows of squares (`1` dark, `0` light), the
/// same code in letters, and how long it holds.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct PairOffer {
    pub code: String,
    pub rows: Vec<String>,
    pub seconds: u64,
}

/// Where a code stands on the new device.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum Paired {
    /// Not answered yet. `read`: the other device has looked the code up.
    Waiting {
        left: u64,
        read: bool,
    },
    Refused,
    /// The time ran out or the code was cancelled: a new one is needed.
    Over,
    /// Let in: signed in here, with a session of this device's own.
    In {
        me: Person,
    },
}

/// Which device asks with a code: what the person looks at before allowing it.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct PairAsk {
    /// As typed, put right: `BCDF-GHJK`.
    pub code: String,
    /// Which program asks: `desktop`, `mobile` (Bridge's own), a browser's name (`Chrome`, `Safari`…), or
    /// `unknown`. The app has words for the first two and the last; a browser is called by its name.
    pub app: String,
    /// On which system (`Android`, `iOS`, `Linux`, `macOS`, `Windows`), or empty when it did not say.
    pub system: String,
    /// The device reached the server from another network than this one.
    pub other_network: bool,
}

/// What a refusal of the server means at this step.
fn answered<T>(answer: Result<Result<T, PairingRefusal>, ApiError>) -> Result<T, Trouble> {
    match answer {
        Ok(Ok(found)) => Ok(found),
        Ok(Err(PairingRefusal::Unknown)) => Err(Trouble::Gone),
        Ok(Err(PairingRefusal::Taken)) => Err(Trouble::Refused {
            code: "PAIRING_TAKEN".into(),
        }),
        Ok(Err(PairingRefusal::SignInAgain)) => Err(Trouble::Refused {
            code: "PAIRING_SIGN_IN_AGAIN".into(),
        }),
        Err(e) => Err(Trouble::proving(&e)),
    }
}

/// A code as typed (`bcdf ghjk`, `BCDF-GHJK`) or the whole link the squares hold (`…/#pair=BCDFGHJK`).
pub(crate) fn read_code(given: &str) -> Option<String> {
    let code = given.rsplit_once("pair=").map_or(given, |(_, code)| code);
    tidy_pair_code(code)
}

/// The label the server keeps of a client (`desktop/linux`, `chrome/android/tablet`), as the desktop shows it.
pub(crate) fn client(label: Option<&str>) -> (String, String) {
    let mut parts = label.unwrap_or_default().split('/');
    let (app, system) = (
        parts.next().unwrap_or_default(),
        parts.next().unwrap_or_default(),
    );
    let app = match app {
        "desktop" | "mobile" => app,
        "samsung" => "Samsung Internet",
        "chrome" => "Chrome",
        "edge" => "Edge",
        "firefox" => "Firefox",
        "opera" => "Opera",
        "safari" => "Safari",
        _ => "unknown",
    };
    let system = match system {
        "android" => "Android",
        "ios" => "iOS",
        "linux" => "Linux",
        "macos" => "macOS",
        "windows" => "Windows",
        _ => "",
    };
    (app.into(), system.into())
}

impl Inner {
    pub(crate) fn pairing(&self) -> Option<PairingOffer> {
        self.state().pairing.clone()
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// A code for this device, to be allowed on one where the person is signed in. Any code of
    /// this device before it is worth nothing from then on.
    pub async fn pair_begin(&self) -> Result<PairOffer, Trouble> {
        let previous = self.inner().pairing();
        let offer = self.inner().api.begin_pairing(previous.as_ref()).await?;
        let shown = PairOffer {
            code: shown_pair_code(&offer.code),
            rows: offer.rows.clone(),
            seconds: offer.seconds,
        };
        self.inner().state().pairing = Some(offer);
        Ok(shown)
    }

    /// Whether the other device has answered. Asked again every two seconds or so while the code
    /// is shown; once let in, this phone is signed in as after [`Bridge::sign_in`].
    pub async fn pair_wait(&self) -> Result<Paired, Trouble> {
        let offer = self.inner().pairing().ok_or(Trouble::Gone)?;
        match self.inner().api.collect_pairing(&offer).await? {
            Pairing::Waiting { left, read } => Ok(Paired::Waiting { left, read }),
            Pairing::Refused => {
                self.inner().state().pairing = None;
                Ok(Paired::Refused)
            }
            Pairing::Over => {
                self.inner().state().pairing = None;
                Ok(Paired::Over)
            }
            Pairing::Allowed(session) => {
                self.inner().state().pairing = None;
                Ok(Paired::In {
                    me: self.inner_arc().enter(*session),
                })
            }
        }
    }

    /// The code is not wanted any more (the person went back): nobody can be let in with it.
    pub async fn pair_cancel(&self) -> Result<(), Trouble> {
        let Some(offer) = self.inner().state().pairing.take() else {
            return Ok(());
        };
        Ok(self.inner().api.cancel_pairing(&offer).await?)
    }

    /// Looks up a code typed or read with the camera on this signed-in phone. From then on only
    /// this session can answer it.
    pub async fn pair_look(&self, code: String) -> Result<PairAsk, Trouble> {
        let session = self.inner().session()?;
        let code = read_code(&code).ok_or(Trouble::WrongCode)?;
        let device = answered(self.inner().api.look_at_pairing(&session, &code).await)?;
        self.inner().state().looked = Some((code.clone(), device.request.clone()));
        let (app, system) = client(device.client.as_deref());
        Ok(PairAsk {
            code: shown_pair_code(&code),
            app,
            system,
            other_network: device.other_network,
        })
    }

    /// Lets the device that was looked at into the account. `password`, or with two-factor
    /// sign-in `code` of the authenticator app (or a backup code): the server asks for one of
    /// them again for this, whatever the session may do otherwise.
    pub async fn pair_allow(
        &self,
        code: String,
        password: String,
        second: Option<String>,
    ) -> Result<(), Trouble> {
        let session = self.inner().session()?;
        let code = read_code(&code).ok_or(Trouble::WrongCode)?;
        let request = match self.inner().state().looked.clone() {
            Some((looked, request)) if looked == code => request,
            _ => return Err(Trouble::Gone),
        };
        let second = second.filter(|c| !c.trim().is_empty());
        let sent_code = second.is_some();
        let proof = Proof {
            password,
            code: second,
        };
        let allowed = self
            .inner()
            .api
            .allow_pairing(&session, &proof, &code, &request)
            .await;
        let result = answered(allowed).map(drop);
        if result.is_ok() {
            self.inner().state().looked = None;
        }
        result.map_err(|t| match t {
            Trouble::WrongPassword if sent_code => Trouble::WrongCode,
            other => other,
        })
    }

    /// Refuses the device that was looked at.
    pub async fn pair_refuse(&self, code: String) -> Result<(), Trouble> {
        let session = self.inner().session()?;
        let code = read_code(&code).ok_or(Trouble::WrongCode)?;
        let refused = answered(self.inner().api.refuse_pairing(&session, &code).await);
        self.inner().state().looked = None;
        refused
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_is_read_typed_or_from_the_squares() {
        for given in [
            "bcdf-ghjk",
            " BCDF GHJK ",
            "https://bridge.example/#pair=BCDFGHJK",
            "bridge.example/#pair=bcdf-ghjk",
        ] {
            assert_eq!(read_code(given).as_deref(), Some("BCDFGHJK"), "{given}");
        }
        for wrong in ["", "pair=", "https://bridge.example/", "BCDF-GHJ1"] {
            assert_eq!(read_code(wrong), None, "{wrong}");
        }
    }

    #[test]
    fn a_client_is_called_as_on_the_desktop() {
        let c = |l: Option<&str>| client(l);
        assert_eq!(c(Some("desktop/linux")), ("desktop".into(), "Linux".into()));
        assert_eq!(
            c(Some("chrome/android/tablet")),
            ("Chrome".into(), "Android".into())
        );
        assert_eq!(c(Some("<script>/x")), ("unknown".into(), String::new()));
        assert_eq!(c(None), ("unknown".into(), String::new()));
    }

    #[test]
    fn proving_says_what_was_wrong() {
        let http = |body: &str| ApiError::Http {
            status: 400,
            body: body.into(),
        };
        assert_eq!(
            Trouble::proving(&http(r#"{"error":"STEP_UP_PROOF_INVALID"}"#)),
            Trouble::WrongPassword
        );
        assert_eq!(
            Trouble::proving(&http(r#"{"error":"STEP_UP_SECOND_FACTOR_REQUIRED"}"#)),
            Trouble::SecondFactor
        );
        assert_eq!(
            Trouble::proving(&ApiError::ExportInvalid("x".into())),
            Trouble::WrongPassword
        );
        assert_eq!(
            Trouble::proving(&ApiError::Http {
                status: 429,
                body: r#"{"retryAfter":9}"#.into()
            }),
            Trouble::Wait { seconds: 9 }
        );
    }
}
