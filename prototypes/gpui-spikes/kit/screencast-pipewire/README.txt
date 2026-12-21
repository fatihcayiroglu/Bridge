screencast-pipewire — Spike 4: Linux screen share + system audio capture (portal + PipeWire)
============================================================================================
screencast-probe (Rust; ashpd 0.12 + pipewire-rs 0.8):
  video: org.freedesktop.portal.ScreenCast (CreateSession -> SelectSources -> Start ->
         OpenPipeWireRemote), then a PipeWire video stream on the shared node.
  audio: PipeWire capture stream with stream.capture.sink=true = default sink monitor ("system
         audio"); the ScreenCast portal itself has no audio.
Reports: format/size/fps, inter-frame interval p50/p95/max, PTS->app offset (SPA_META_Header pts vs
CLOCK_MONOTONIC; a real latency only when the producer stamps CLOCK_MONOTONIC, as GNOME/KDE do),
buffer memory type (MemPtr/MemFd/DmaBuf), audio rate/RMS/peak and the test tone's frequency.

run.sh (root; capture runs as the desktop user inside their PipeWire/portal session):
 1. lab mode (non-interactive): GStreamer videotestsrc 1920x1080@60 published as a PipeWire
    Video/Source node + a quiet 440 Hz tone on the default sink; the probe consumes both for 8 s.
 2. KIT_INTERACTIVE=1: real portal screen share twice (cursor embedded / metadata), 15 s each.
    The desktop shows a "Share screen" dialog: choose the monitor, press Share.
 KIT_AUDIO_TONE=0 disables the audible test tone.
Results: $KIT_RESULTS/spikes/screencast-pipewire/
  lab/, portal-embedded/, portal-metadata/ -> screencast-result.json ; *.stdout/*.stderr,
  pipewire-info.txt, system-info.txt, run.log
