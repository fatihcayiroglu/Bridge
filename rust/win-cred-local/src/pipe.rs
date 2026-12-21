//! Owner-only security for the sidecar's Windows named pipe (coordinator decision,
//! 2026-12-03).
//!
//! The default named-pipe DACL grants read access to Everyone and Anonymous. An owner
//! alias (`OW`) is not enough either, because an elevated process's default owner is
//! BUILTIN\Administrators. Every pipe instance is therefore created with a security
//! descriptor that names the **current user's SID explicitly** as owner, as group, and
//! as the only ACE, with the protected flag (`P`) so that nothing is inherited:
//!
//! ```text
//! O:<sid>G:<sid>D:P(A;;GA;;;<sid>)
//! ```
//!
//! The SID comes from the process token (`TokenUser`). If it cannot be read, or does
//! not parse as a SID, pipe creation fails. There is no fallback to the default DACL.
//!
//! [`owner_only_sddl`] and [`validate_sid`] are pure safe code, compiled and tested on
//! every platform. Validation is strict, so a crafted "SID" cannot inject extra ACEs into
//! the SDDL. The FFI lives in the private `sys` module (Windows with the `pipe` feature):
//! one unsafe operation per block, each with a `// SAFETY:` comment. The token handle is
//! closed and both system allocations (the SID string and the descriptor) are released
//! by RAII guards on every path.

use std::io;

/// `SID_MAX_SUB_AUTHORITIES`.
pub const MAX_SUB_AUTHORITIES: usize = 15;

fn malformed() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, "malformed SID")
}

fn decimal(text: &str) -> Option<u64> {
    if text.is_empty() || text.len() > 20 || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

/// Accept only what `ConvertSidToStringSidW` produces:
/// `S-1-<authority>-<sub>{1,15}`. The authority is decimal below 2^32 or `0x` with 12 hex
/// digits, and every sub-authority is decimal and fits in a `u32`.
pub fn validate_sid(sid: &str) -> io::Result<()> {
    let mut parts = sid.split('-');
    if parts.next() != Some("S") || parts.next() != Some("1") {
        return Err(malformed());
    }
    let authority_ok = match parts.next() {
        Some(authority) => match authority.strip_prefix("0x") {
            Some(hex) => hex.len() == 12 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()),
            None => decimal(authority).is_some_and(|value| value <= u64::from(u32::MAX)),
        },
        None => false,
    };
    let subs: Vec<&str> = parts.collect();
    let subs_ok = (1..=MAX_SUB_AUTHORITIES).contains(&subs.len())
        && subs
            .iter()
            .all(|sub| decimal(sub).is_some_and(|value| value <= u64::from(u32::MAX)));
    if authority_ok && subs_ok {
        Ok(())
    } else {
        Err(malformed())
    }
}

/// The owner-only, non-inheriting descriptor for `sid`, which must pass [`validate_sid`].
pub fn owner_only_sddl(sid: &str) -> io::Result<String> {
    validate_sid(sid)?;
    Ok(format!("O:{sid}G:{sid}D:P(A;;GA;;;{sid})"))
}

/// Create one instance of the named pipe `name` from `options`, restricted to the
/// current user (see the module docs). Must be called inside a Tokio runtime context.
/// Fails closed if the user SID cannot be read.
#[cfg(all(windows, feature = "pipe"))]
pub fn create_owner_only(
    options: &tokio::net::windows::named_pipe::ServerOptions,
    name: &str,
) -> io::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
    let sddl = owner_only_sddl(&sys::current_user_sid()?)?;
    let wide = crate::wide(&sddl, usize::MAX).map_err(|_| malformed())?;
    let descriptor = sys::descriptor(&wide)?;
    sys::create(options, name, &descriptor)
}

#[cfg(all(windows, feature = "pipe"))]
#[allow(unsafe_code)]
mod sys {
    use std::ffi::c_void;
    use std::io;
    use std::ptr;

    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_INSUFFICIENT_BUFFER, HANDLE, LocalFree,
    };
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
        TokenUser,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    /// A token handle, closed exactly once.
    struct Token(HANDLE);

    impl Drop for Token {
        fn drop(&mut self) {
            // SAFETY: `self.0` came from a successful OpenProcessToken, and this is its
            // only close.
            unsafe { CloseHandle(self.0) };
        }
    }

    /// Memory the system allocated with LocalAlloc, freed exactly once.
    struct Local(*mut c_void);

    impl Drop for Local {
        fn drop(&mut self) {
            // SAFETY: `self.0` came from a successful ConvertSidToStringSidW or
            // ConvertStringSecurityDescriptorToSecurityDescriptorW, which allocate with
            // LocalAlloc. This is its only release.
            unsafe { LocalFree(self.0) };
        }
    }

    /// A self-relative security descriptor parsed from SDDL.
    pub(super) struct Descriptor(Local);

    /// The current process user's SID in string form (`S-1-5-21-…`).
    pub(super) fn current_user_sid() -> io::Result<String> {
        // SAFETY: GetCurrentProcess has no preconditions. It returns a pseudo-handle
        // that needs no close.
        let process = unsafe { GetCurrentProcess() };
        let mut raw: HANDLE = ptr::null_mut();
        // SAFETY: `process` is the current-process pseudo-handle and `raw` is a valid
        // out-pointer. On success, `Token` closes the handle.
        if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut raw) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let token = Token(raw);
        let mut needed = 0_u32;
        // SAFETY: a null buffer of length 0 only asks for the required size, which is
        // written to `needed`.
        let sized =
            unsafe { GetTokenInformation(token.0, TokenUser, ptr::null_mut(), 0, &mut needed) };
        if sized != 0 {
            return Err(io::Error::other("token user query needed no buffer"));
        }
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32) || needed == 0 {
            return Err(error);
        }
        // u64 elements give the alignment that TOKEN_USER (which holds a pointer) needs.
        let mut buffer = vec![0_u64; (needed as usize).div_ceil(8)];
        // SAFETY: `buffer` has at least `needed` writable bytes, is 8-byte aligned, and
        // outlives the call.
        let filled = unsafe {
            GetTokenInformation(
                token.0,
                TokenUser,
                buffer.as_mut_ptr().cast(),
                needed,
                &mut needed,
            )
        };
        if filled == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: on success the buffer starts with a TOKEN_USER, and its `Sid` points
        // into the same buffer, which lives until the end of this function.
        let user = unsafe { &*buffer.as_ptr().cast::<TOKEN_USER>() };
        let mut text: *mut u16 = ptr::null_mut();
        // SAFETY: `user.User.Sid` is a valid SID inside `buffer`, and `text` is a valid
        // out-pointer. On success the string is LocalAlloc'd, and `Local` frees it.
        if unsafe { ConvertSidToStringSidW(user.User.Sid, &mut text) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let allocation = Local(text.cast());
        let mut length = 0_usize;
        // SID strings are short (at most 184 units), so the bound stops a scan that
        // never finds a NUL.
        while length < 256 {
            // SAFETY: `text` is a NUL-terminated string owned by `allocation`. The loop
            // stops at its NUL, so every unit read is within the allocation.
            if unsafe { *text.wrapping_add(length) } == 0 {
                break;
            }
            length += 1;
        }
        // SAFETY: the `length` units before the NUL are initialised and stay alive in
        // `allocation` until the slice is copied out below.
        let units = unsafe { std::slice::from_raw_parts(text, length) };
        let sid = String::from_utf16(units).map_err(|_| super::malformed());
        drop(allocation);
        sid
    }

    /// Parse NUL-terminated UTF-16 SDDL into a descriptor.
    pub(super) fn descriptor(sddl: &[u16]) -> io::Result<Descriptor> {
        let mut raw: PSECURITY_DESCRIPTOR = ptr::null_mut();
        // SAFETY: `sddl` is NUL-terminated UTF-16 that outlives the call, `raw` is a valid
        // out-pointer, and the size out-pointer may be null. On success the descriptor is
        // LocalAlloc'd, and `Local` frees it.
        let parsed = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut raw,
                ptr::null_mut(),
            )
        };
        if parsed == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Descriptor(Local(raw)))
    }

    /// Create a pipe instance with `descriptor` as its security.
    pub(super) fn create(
        options: &ServerOptions,
        name: &str,
        descriptor: &Descriptor,
    ) -> io::Result<NamedPipeServer> {
        let mut attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: (descriptor.0).0,
            bInheritHandle: 0,
        };
        // SAFETY: `attributes` is a fully initialised SECURITY_ATTRIBUTES. It points to a
        // valid descriptor that is borrowed for the whole call, and CreateNamedPipeW does
        // not keep either pointer once it returns. The handle is not inheritable.
        unsafe {
            options.create_with_security_attributes_raw(name, ptr::from_mut(&mut attributes).cast())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const USER: &str = "S-1-5-21-3623811015-3361044348-30300820-1013";

    #[test]
    fn the_descriptor_names_only_the_user_and_blocks_inheritance() {
        assert_eq!(
            owner_only_sddl(USER).unwrap(),
            "O:S-1-5-21-3623811015-3361044348-30300820-1013\
             G:S-1-5-21-3623811015-3361044348-30300820-1013\
             D:P(A;;GA;;;S-1-5-21-3623811015-3361044348-30300820-1013)"
        );
        // Well-known and edge-of-range SIDs that ConvertSidToStringSidW can produce.
        for sid in [
            "S-1-5-18",
            "S-1-0-0",
            "S-1-4294967295-4294967295",
            "S-1-0x0000ffffffff-1",
            "S-1-5-1-2-3-4-5-6-7-8-9-10-11-12-13-14-15",
        ] {
            assert!(owner_only_sddl(sid).is_ok(), "{sid}");
        }
    }

    #[test]
    fn empty_malformed_or_injecting_sids_are_refused() {
        for sid in [
            "",
            "S",
            "S-1",
            "S-1-5",
            "S-2-5-18",
            "s-1-5-18",
            "S-1-5-18-",
            "S-1--18",
            "S-1-5-+18",
            "S-1-5-4294967296",
            "S-1-4294967296-1",
            "S-1-0x0000ffffffff",
            "S-1-0xfffffffff-1",
            "S-1-0x00000000000g-1",
            "S-1-5-1-2-3-4-5-6-7-8-9-10-11-12-13-14-15-16",
            "S-1-5-123456789012345678901",
            "S-1-5-18)(A;;GA;;;WD",
            "S-1-5-18 ",
            "OW",
            "WD",
        ] {
            let error = owner_only_sddl(sid).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidInput, "{sid:?}");
            assert_eq!(error.to_string(), "malformed SID");
        }
    }
}
