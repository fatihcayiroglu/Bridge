//! What this program and the whole computer have used so far, asked from Windows directly.
//!
//! `sysinfo` answers the same through the performance counters, whose first use loads every counter
//! library of the computer (0.9 s of processor time, 2026-12-24), and walks through all programs to find
//! this one.

/// Counted since the program, or the computer, was started.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Usage {
    /// Processor time of this program, in units of 100 ns, of all processors together.
    pub own: u64,
    /// Processor time of everything, and how much of it nothing ran.
    pub all: u64,
    pub idle: u64,
    /// What this program has in memory now, in bytes.
    pub memory: u64,
}

/// `None`: Windows did not say.
#[must_use]
pub fn read() -> Option<Usage> {
    let (idle, kernel, user) = sys::system_times()?;
    let (own_kernel, own_user) = sys::own_times()?;
    Some(Usage {
        own: own_kernel + own_user,
        // The time without work is counted as time of the kernel.
        all: kernel + user,
        idle,
        memory: sys::own_memory()?,
    })
}

#[allow(unsafe_code)]
mod sys {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetProcessTimes, GetSystemTimes,
    };

    const NONE: FILETIME = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };

    fn ticks(time: FILETIME) -> u64 {
        u64::from(time.dwHighDateTime) << 32 | u64::from(time.dwLowDateTime)
    }

    /// Idle, kernel (with idle), user.
    pub(super) fn system_times() -> Option<(u64, u64, u64)> {
        let (mut idle, mut kernel, mut user) = (NONE, NONE, NONE);
        // SAFETY: the three pointers are to live, writable FILETIMEs that are only written during the call.
        let answered = unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) };
        (answered != 0).then(|| (ticks(idle), ticks(kernel), ticks(user)))
    }

    /// Kernel, user.
    pub(super) fn own_times() -> Option<(u64, u64)> {
        let (mut started, mut ended, mut kernel, mut user) = (NONE, NONE, NONE, NONE);
        // SAFETY: GetCurrentProcess has no preconditions; its pseudo-handle needs no closing.
        let own = unsafe { GetCurrentProcess() };
        // SAFETY: `own` is this process with all rights, and the pointers are to live, writable FILETIMEs.
        let answered =
            unsafe { GetProcessTimes(own, &mut started, &mut ended, &mut kernel, &mut user) };
        (answered != 0).then(|| (ticks(kernel), ticks(user)))
    }

    pub(super) fn own_memory() -> Option<u64> {
        let size = u32::try_from(size_of::<PROCESS_MEMORY_COUNTERS>()).ok()?;
        let mut counters = PROCESS_MEMORY_COUNTERS {
            cb: size,
            ..Default::default()
        };
        // SAFETY: GetCurrentProcess has no preconditions; its pseudo-handle needs no closing.
        let own = unsafe { GetCurrentProcess() };
        // SAFETY: `counters` is live, writable and exactly as large as `size` says.
        let answered = unsafe { K32GetProcessMemoryInfo(own, &mut counters, size) };
        (answered != 0).then_some(counters.WorkingSetSize as u64)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn work_is_counted() {
        let before = super::read().expect("Windows answers");
        let until = std::time::Instant::now() + std::time::Duration::from_millis(200);
        while std::time::Instant::now() < until {
            std::hint::spin_loop();
        }
        let after = super::read().expect("and again");
        let worked = after.own - before.own;
        assert!(worked >= 500_000, "at least 50 of the 200 ms: {worked}");
        assert!(after.all > before.all && after.idle >= before.idle);
        assert!(after.all - before.all >= after.idle - before.idle);
        assert!(after.memory > 1 << 20, "{after:?}");
    }
}
