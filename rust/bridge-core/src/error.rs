//! One error type for the crate. Messages are the exact strings the
//! JavaScript implementation throws, so a shell can surface the same text and
//! the interop vectors can compare them.

use std::fmt;

/// Coarse classification a caller can branch on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    /// Input failed validation (bad id, bad payload, bad envelope shape).
    Invalid,
    /// AES-GCM authentication failed (wrong key, wrong scope, tampering).
    Decrypt,
    /// A stored record failed metadata validation or authentication.
    Corruption,
    /// The account's local data was erased; nothing may be written for it.
    Erased,
    /// A bounded collection is full.
    Full,
    /// Optimistic concurrency could not commit, or a state transition is not allowed.
    Conflict,
    /// The record/operation does not exist.
    NotFound,
    /// The physical backend failed (I/O, SQLite).
    Backend,
}

/// Error with a JS-compatible message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error {
    kind: ErrorKind,
    message: String,
}

impl Error {
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Invalid, message)
    }

    pub fn kind(&self) -> ErrorKind {
        self.kind
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Error {}

pub type Result<T> = std::result::Result<T, Error>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_is_the_message() {
        let error = Error::new(ErrorKind::Full, "Local-first outbox is full");
        assert_eq!(error.to_string(), "Local-first outbox is full");
        assert_eq!(error.kind(), ErrorKind::Full);
        assert_eq!(error.message(), "Local-first outbox is full");
        let boxed: Box<dyn std::error::Error> = Box::new(error.clone());
        assert_eq!(boxed.to_string(), error.to_string());
    }
}
