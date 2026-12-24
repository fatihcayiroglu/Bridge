//! Windows Credential Manager generic credentials that never leave the device.
//!
//! keyring 3.6.3 writes with `CRED_PERSIST_ENTERPRISE`, which roams with a roaming
//! profile. The coordinator's decision (2026-12-03): account keys are stored with
//! **`CRED_PERSIST_LOCAL_MACHINE`** only. This crate is the one place in `rust/` allowed to
//! use `unsafe`, and only inside the private [`sys`] module. The unsafe operations there are
//! the four Credential Manager calls (`CredWriteW`, `CredReadW`, `CredDeleteW`, `CredFree`),
//! plus reading the struct that `CredReadW` returns. Each block holds one unsafe operation
//! and carries a `// SAFETY:` comment (the clippy lints `undocumented_unsafe_blocks` and
//! `multiple_unsafe_ops_per_block` are set to deny).
//!
//! The public API is safe. All input validation (lengths, interior NULs) runs on every
//! platform, so it is tested on Linux too. On non-Windows targets every operation fails
//! closed with [`ErrorKind::Unsupported`]; nothing is ever written anywhere else.
//! Error values carry a coarse kind and the Win32 code, never the target or the secret.
//!
//! [`pipe`] holds the second, separately documented FFI module: the owner-only security
//! descriptor for the sidecar named pipe (token user SID, SDDL, pipe creation).
//! `usage` is the third: how much of the computer this program takes.

use std::fmt;

pub mod pipe;
#[cfg(all(windows, feature = "usage"))]
pub mod usage;

use zeroize::Zeroizing;

/// `CRED_TYPE_GENERIC`.
pub const TYPE_GENERIC: u32 = 1;
/// `CRED_PERSIST_LOCAL_MACHINE`: persisted for this user on this computer only. It is not
/// part of a roaming profile.
pub const PERSIST_LOCAL_MACHINE: u32 = 2;
/// `CRED_PERSIST_ENTERPRISE` (roams). Never used for writes; kept so tests can name it.
pub const PERSIST_ENTERPRISE: u32 = 3;
/// `CRED_MAX_CREDENTIAL_BLOB_SIZE`.
pub const MAX_BLOB_BYTES: usize = 2560;
/// `CRED_MAX_GENERIC_TARGET_NAME_LENGTH` (UTF-16 units).
pub const MAX_TARGET_UNITS: usize = 32767;
/// `CRED_MAX_USERNAME_LENGTH` (UTF-16 units).
pub const MAX_USER_UNITS: usize = 513;

const ERROR_ACCESS_DENIED: i32 = 5;
#[cfg(windows)]
const ERROR_NOT_FOUND: i32 = 1168;
const ERROR_NO_SUCH_LOGON_SESSION: i32 = 1312;

// On Windows the portable constants are checked against the SDK at compile time.
#[cfg(windows)]
const _: () = {
    use windows_sys::Win32::Foundation as f;
    use windows_sys::Win32::Security::Credentials as c;
    assert!(PERSIST_LOCAL_MACHINE == c::CRED_PERSIST_LOCAL_MACHINE);
    assert!(PERSIST_ENTERPRISE == c::CRED_PERSIST_ENTERPRISE);
    assert!(TYPE_GENERIC == c::CRED_TYPE_GENERIC);
    assert!(MAX_BLOB_BYTES == c::CRED_MAX_CREDENTIAL_BLOB_SIZE as usize);
    assert!(MAX_TARGET_UNITS == c::CRED_MAX_GENERIC_TARGET_NAME_LENGTH as usize);
    assert!(MAX_USER_UNITS == c::CRED_MAX_USERNAME_LENGTH as usize);
    assert!(ERROR_ACCESS_DENIED as u32 == f::ERROR_ACCESS_DENIED);
    assert!(ERROR_NOT_FOUND as u32 == f::ERROR_NOT_FOUND);
    assert!(ERROR_NO_SUCH_LOGON_SESSION as u32 == f::ERROR_NO_SUCH_LOGON_SESSION);
};

/// The fixed fields of every credential this crate writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WriteSpec {
    pub kind: u32,
    pub persist: u32,
    pub flags: u32,
}

/// What [`write`] passes to `CredWriteW`: a generic credential persisted for this
/// machine only, with no flags.
pub const WRITE_SPEC: WriteSpec = WriteSpec {
    kind: TYPE_GENERIC,
    persist: PERSIST_LOCAL_MACHINE,
    flags: 0,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    /// Empty or over-long names, interior NUL, or an oversized secret.
    Invalid,
    AccessDenied,
    /// No logon session (for example a service without a user profile).
    NoSession,
    /// Any other Credential Manager failure.
    Platform,
    /// Not Windows: there is no local credential store to use.
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Error {
    kind: ErrorKind,
    code: Option<i32>,
}

impl Error {
    fn new(kind: ErrorKind) -> Self {
        Self { kind, code: None }
    }

    /// Map a Win32 error code from a failed call.
    pub fn from_code(code: i32) -> Self {
        let kind = match code {
            ERROR_ACCESS_DENIED => ErrorKind::AccessDenied,
            ERROR_NO_SUCH_LOGON_SESSION => ErrorKind::NoSession,
            _ => ErrorKind::Platform,
        };
        Self {
            kind,
            code: Some(code),
        }
    }

    pub fn kind(&self) -> ErrorKind {
        self.kind
    }

    pub fn code(&self) -> Option<i32> {
        self.code
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let what = match self.kind {
            ErrorKind::Invalid => "invalid credential name or secret",
            ErrorKind::AccessDenied => "access denied",
            ErrorKind::NoSession => "no logon session",
            ErrorKind::Platform => "credential manager failure",
            ErrorKind::Unsupported => "Windows Credential Manager is not available",
        };
        match self.code {
            Some(code) => write!(f, "{what} (win32 {code})"),
            None => f.write_str(what),
        }
    }
}

impl std::error::Error for Error {}

pub type Result<T> = std::result::Result<T, Error>;

/// NUL-terminated UTF-16 for a Win32 `PCWSTR`, refusing empty, interior-NUL and
/// over-long names.
pub fn wide(name: &str, max_units: usize) -> Result<Vec<u16>> {
    let mut units: Vec<u16> = name.encode_utf16().collect();
    if units.is_empty() || units.len() > max_units || units.contains(&0) {
        return Err(Error::new(ErrorKind::Invalid));
    }
    units.push(0);
    Ok(units)
}

fn check_secret(secret: &[u8]) -> Result<()> {
    if secret.len() > MAX_BLOB_BYTES {
        return Err(Error::new(ErrorKind::Invalid));
    }
    Ok(())
}

/// Store `secret` under `target` (generic credential, `LOCAL_MACHINE` persistence),
/// replacing any previous value.
pub fn write(target: &str, user: &str, secret: &[u8]) -> Result<()> {
    let mut target = wide(target, MAX_TARGET_UNITS)?;
    let mut user = wide(user, MAX_USER_UNITS)?;
    check_secret(secret)?;
    platform::write(&mut target, &mut user, secret)
}

/// The secret stored under `target`, or `None` when there is none.
pub fn read(target: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
    platform::read(&wide(target, MAX_TARGET_UNITS)?)
}

/// Remove `target`. A missing credential is not an error.
pub fn delete(target: &str) -> Result<()> {
    platform::delete(&wide(target, MAX_TARGET_UNITS)?)
}

#[cfg(windows)]
mod platform {
    use super::{ERROR_NOT_FOUND, Error, Result, Zeroizing, sys};

    fn last_error() -> i32 {
        std::io::Error::last_os_error().raw_os_error().unwrap_or(0)
    }

    pub(super) fn write(target: &mut [u16], user: &mut [u16], secret: &[u8]) -> Result<()> {
        if sys::write(target, user, secret) {
            Ok(())
        } else {
            Err(Error::from_code(last_error()))
        }
    }

    pub(super) fn read(target: &[u16]) -> Result<Option<Zeroizing<Vec<u8>>>> {
        match sys::read(target) {
            Some(secret) => Ok(Some(secret)),
            None => match last_error() {
                ERROR_NOT_FOUND => Ok(None),
                code => Err(Error::from_code(code)),
            },
        }
    }

    pub(super) fn delete(target: &[u16]) -> Result<()> {
        if sys::delete(target) {
            return Ok(());
        }
        match last_error() {
            ERROR_NOT_FOUND => Ok(()),
            code => Err(Error::from_code(code)),
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use super::{Error, ErrorKind, Result, Zeroizing};

    pub(super) fn write(_: &mut [u16], _: &mut [u16], _: &[u8]) -> Result<()> {
        Err(Error::new(ErrorKind::Unsupported))
    }

    pub(super) fn read(_: &[u16]) -> Result<Option<Zeroizing<Vec<u8>>>> {
        Err(Error::new(ErrorKind::Unsupported))
    }

    pub(super) fn delete(_: &[u16]) -> Result<()> {
        Err(Error::new(ErrorKind::Unsupported))
    }
}

/// The only unsafe code in `rust/`. Callers pass NUL-terminated UTF-16 produced by
/// [`wide`] and a secret already bounded by [`check_secret`]. Each function returns
/// whether the call succeeded; the caller reads the thread's last error right after.
#[cfg(windows)]
#[allow(unsafe_code)]
mod sys {
    use std::ptr;

    use windows_sys::Win32::Security::Credentials::{
        CREDENTIALW, CredDeleteW, CredFree, CredReadW, CredWriteW,
    };
    use zeroize::Zeroizing;

    use super::WRITE_SPEC;

    pub(super) fn write(target: &mut [u16], user: &mut [u16], secret: &[u8]) -> bool {
        let credential = CREDENTIALW {
            Flags: WRITE_SPEC.flags,
            Type: WRITE_SPEC.kind,
            TargetName: target.as_mut_ptr(),
            CredentialBlobSize: secret.len() as u32,
            CredentialBlob: secret.as_ptr().cast_mut(),
            Persist: WRITE_SPEC.persist,
            UserName: user.as_mut_ptr(),
            ..Default::default()
        };
        // SAFETY: `credential` is fully initialised. TargetName and UserName point to
        // NUL-terminated UTF-16 buffers, and CredentialBlob to `secret` (at most 2560 bytes,
        // matching CredentialBlobSize). All three are borrowed for the duration of this call.
        // The `*mut` pointer types are only the Win32 ABI; CredWriteW reads the buffers and
        // copies them before it returns. Comment, attributes and alias are null.
        unsafe { CredWriteW(&credential, 0) != 0 }
    }

    /// Frees a credential returned by `CredReadW`, exactly once. It is neither `Clone` nor `Copy`.
    struct Allocation(*mut CREDENTIALW);

    impl Drop for Allocation {
        fn drop(&mut self) {
            // SAFETY: `self.0` came from a successful CredReadW, and this is its only release.
            unsafe { CredFree(self.0.cast_const().cast()) }
        }
    }

    pub(super) fn read(target: &[u16]) -> Option<Zeroizing<Vec<u8>>> {
        let mut found: *mut CREDENTIALW = ptr::null_mut();
        // SAFETY: `target` is NUL-terminated UTF-16 that outlives the call, and `found` is a
        // valid out-pointer. On success the system allocates the credential; `Allocation`
        // releases it with CredFree.
        if unsafe { CredReadW(target.as_ptr(), WRITE_SPEC.kind, 0, &mut found) } == 0 {
            return None;
        }
        let allocation = Allocation(found);
        // SAFETY: CredReadW succeeded, so `found` points to a valid CREDENTIALW that lives
        // until `allocation` is dropped at the end of this function.
        let credential = unsafe { &*allocation.0 };
        let size = credential.CredentialBlobSize as usize;
        if credential.CredentialBlob.is_null() || size == 0 {
            return Some(Zeroizing::new(Vec::new()));
        }
        // SAFETY: CredentialBlob points to CredentialBlobSize readable bytes inside the same
        // allocation. The slice is copied before `allocation` is dropped.
        let blob = unsafe { std::slice::from_raw_parts(credential.CredentialBlob, size) };
        Some(Zeroizing::new(blob.to_vec()))
    }

    pub(super) fn delete(target: &[u16]) -> bool {
        // SAFETY: `target` is NUL-terminated UTF-16 that outlives the call, and no pointer
        // is retained after it.
        unsafe { CredDeleteW(target.as_ptr(), WRITE_SPEC.kind, 0) != 0 }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_are_generic_local_machine_credentials_that_never_roam() {
        assert_eq!(WRITE_SPEC.persist, PERSIST_LOCAL_MACHINE);
        assert_eq!(PERSIST_LOCAL_MACHINE, 2);
        assert_ne!(WRITE_SPEC.persist, PERSIST_ENTERPRISE);
        assert_eq!(WRITE_SPEC.kind, TYPE_GENERIC);
        assert_eq!(WRITE_SPEC.flags, 0);
    }

    #[test]
    fn names_are_nul_terminated_utf16_within_bounds() {
        assert_eq!(wide("aç", 8).unwrap(), [0x61, 0xe7, 0]);
        assert_eq!(
            wide("😀", 2).unwrap().len(),
            3,
            "a surrogate pair is two units"
        );
        for (name, max) in [("", 8), ("a\0b", 8), ("abc", 2), ("😀", 1)] {
            assert_eq!(
                wide(name, max).unwrap_err().kind(),
                ErrorKind::Invalid,
                "{name:?}"
            );
        }
        let longest = "t".repeat(MAX_TARGET_UNITS);
        assert!(wide(&longest, MAX_TARGET_UNITS).is_ok());
        assert!(wide(&format!("{longest}t"), MAX_TARGET_UNITS).is_err());
    }

    #[test]
    fn invalid_input_is_refused_before_the_platform_is_touched() {
        let big = vec![0u8; MAX_BLOB_BYTES + 1];
        assert_eq!(
            write("t", "u", &big).unwrap_err().kind(),
            ErrorKind::Invalid
        );
        assert!(check_secret(&big[..MAX_BLOB_BYTES]).is_ok());
        assert_eq!(write("", "u", b"k").unwrap_err().kind(), ErrorKind::Invalid);
        assert_eq!(
            write("t", &"u".repeat(MAX_USER_UNITS + 1), b"k")
                .unwrap_err()
                .kind(),
            ErrorKind::Invalid
        );
        assert_eq!(read("a\0").unwrap_err().kind(), ErrorKind::Invalid);
        assert_eq!(delete("").unwrap_err().kind(), ErrorKind::Invalid);
    }

    #[cfg(not(windows))]
    #[test]
    fn other_platforms_fail_closed() {
        for error in [
            write("t", "u", b"k").unwrap_err(),
            read("t").unwrap_err(),
            delete("t").unwrap_err(),
        ] {
            assert_eq!(error.kind(), ErrorKind::Unsupported);
            assert_eq!(error.code(), None);
            assert_eq!(
                error.to_string(),
                "Windows Credential Manager is not available"
            );
        }
    }

    #[test]
    fn win32_codes_map_to_coarse_kinds_without_detail() {
        let cases = [
            (5, ErrorKind::AccessDenied, "access denied (win32 5)"),
            (1312, ErrorKind::NoSession, "no logon session (win32 1312)"),
            (
                87,
                ErrorKind::Platform,
                "credential manager failure (win32 87)",
            ),
        ];
        for (code, kind, text) in cases {
            let error = Error::from_code(code);
            assert_eq!((error.kind(), error.code()), (kind, Some(code)));
            assert_eq!(error.to_string(), text);
        }
        assert_eq!(
            Error::new(ErrorKind::Invalid).to_string(),
            "invalid credential name or secret"
        );
        let boxed: Box<dyn std::error::Error> = Box::new(Error::from_code(5));
        assert_eq!(boxed.to_string(), "access denied (win32 5)");
    }
}
