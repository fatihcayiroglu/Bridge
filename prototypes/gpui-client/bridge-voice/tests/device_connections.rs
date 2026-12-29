//! Opening the audio devices again and again must not fill up the audio server: it serves 64
//! connections for all programs of the desktop together.
//!
//! Runs inside `scripts/audio-fixture.sh` (a private PipeWire with virtual devices).
#![cfg(all(feature = "devices", target_os = "linux"))]

use std::{
    fs,
    sync::Arc,
    time::{Duration, Instant},
};

use bridge_voice::devices::{self, MicSource, SpeakerSink, VoiceControls};

fn sockets() -> Vec<i32> {
    let open = fs::read_dir("/proc/self/fd").unwrap().flatten();
    open.filter(|fd| {
        let target = fs::read_link(fd.path());
        target.is_ok_and(|target| target.to_string_lossy().starts_with("socket:"))
    })
    .filter_map(|fd| fd.file_name().to_str()?.parse().ok())
    .collect()
}

/// What joining a voice channel and leaving it does.
fn join_and_leave() {
    devices::input_devices().unwrap();
    devices::output_devices().unwrap();
    let controls = Arc::new(VoiceControls::default());
    let mic = MicSource::open(None, controls.clone()).unwrap();
    let speaker = SpeakerSink::open(None, controls).unwrap();
    drop((mic, speaker));
}

#[test]
fn joining_again_leaves_no_connections_behind() {
    assert_eq!(
        std::env::var("BRIDGE_AUDIO_FIXTURE").as_deref(),
        Ok("1"),
        "run inside scripts/audio-fixture.sh"
    );
    let before = sockets().len();
    for _ in 0..8 {
        join_and_leave();
    }
    // One connection stays open for the next time. The threads of the audio client close theirs a
    // moment after leaving, one after another, so the count is read until it has stayed the same
    // for a while (or five seconds have passed): a single look can fall between two of them.
    let deadline = Instant::now() + Duration::from_secs(5);
    let (mut left, mut same) = (sockets().len().saturating_sub(before), 0);
    while Instant::now() < deadline && !(left <= 1 && same >= 5) {
        std::thread::sleep(Duration::from_millis(50));
        let now = sockets().len().saturating_sub(before);
        same = if now == left { same + 1 } else { 0 };
        left = now;
    }
    assert!(left <= 1, "{left} connections are left after leaving");

    // The audio server goes away and comes back: the next call finds the new one.
    for socket in sockets() {
        // SAFETY: closes the connections of this process; the numbers were read just now.
        unsafe { libc::shutdown(socket, libc::SHUT_RDWR) };
    }
    join_and_leave();
}
