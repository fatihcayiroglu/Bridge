//! Threads that have a clock to keep, such as the voice mixer.

/// Asks the system to wake the calling thread on time. macOS otherwise groups its wake-ups with those
/// of other threads: a sleep of 1 ms took 9 ms there and the mixer fell behind the device (CI,
/// macOS 15, 2026-12-23). The interactive scheduling class alone did not end that; the real-time
/// policy is the one that audio threads use there. Other systems wake a thread on time by default.
#[cfg(target_os = "macos")]
pub(crate) fn keep_time() {
    use mach2::{
        mach_time::{mach_timebase_info, mach_timebase_info_data_t},
        thread_policy::{
            THREAD_TIME_CONSTRAINT_POLICY, THREAD_TIME_CONSTRAINT_POLICY_COUNT, thread_policy_set,
            thread_time_constraint_policy_data_t,
        },
    };

    let mut base = mach_timebase_info_data_t::default();
    // SAFETY: `base` is valid for writing.
    let failed = unsafe { mach_timebase_info(&mut base) };
    if failed != 0 || base.numer == 0 {
        eprintln!("voice: the system gives no time base ({failed})");
        return;
    }
    let ticks = |ms: u64| (ms * 1_000_000 * u64::from(base.denom) / u64::from(base.numer)) as u32;
    // Mixing one frame takes far less than 2 ms and has to be done within 10 ms of waking up. A thread
    // that takes longer than it says loses the policy again, so it cannot hold up the system.
    let mut policy = thread_time_constraint_policy_data_t {
        period: 0,
        computation: ticks(2),
        constraint: ticks(10),
        preemptible: 1,
    };
    // SAFETY: changes only the scheduling of the calling thread; `policy` has the layout and the
    // length that this policy asks for.
    let refused = unsafe {
        thread_policy_set(
            libc::pthread_mach_thread_np(libc::pthread_self()),
            THREAD_TIME_CONSTRAINT_POLICY,
            (&raw mut policy).cast(),
            THREAD_TIME_CONSTRAINT_POLICY_COUNT,
        )
    };
    if refused != 0 {
        eprintln!("voice: no real-time scheduling ({refused})");
    }
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn keep_time() {}
