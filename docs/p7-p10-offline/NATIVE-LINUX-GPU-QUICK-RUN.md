# Native Linux GPU and desktop validation

Use the laptop with the Radeon 680M and RTX 4060 Laptop GPU, on AC power. The prepared kit is `D:\bridge-linux-live-kit`. The Windows copy passed all 2,819 SHA-256 entries on December 2, 2026. Its `START-HERE.md` gives the USB preparation steps and the optional signed NVIDIA driver path. Use the one-time boot menu and Ubuntu 24.04 **Try Ubuntu**. Keep Secure Boot enabled and leave internal disks unmounted. USB preparation is an owner step. It erases the selected boot stick.

## 1. Run the matched Wayland benchmark and desktop checks

Open a terminal in the live session with the copied kit USB mounted at `/media/ubuntu/BRIDGEKIT`. Use its actual mount point if different. Stop if a checksum fails or the runner says results are going to RAM.

```bash
cd /media/ubuntu/BRIDGEKIT
sha256sum -c SHA256SUMS.txt
sudo -E bash run-kit.sh setup
sudo -E bash run-kit.sh bench
sudo -E env KIT_INTERACTIVE=1 bash run-kit.sh spikes
sudo -E bash run-kit.sh status
```

- Compare Electron and GPUI on `chat-wl` and `list-wl` within the same GPU, desktop session, refresh rate and workload. The default is ten rounds. Record completed rounds, startup to first frame, channel switching, frame-time p50/p95/p99, dropped frames, active CPU, process-tree RAM and GPU activity and memory. Use `summary-native.json` for all three percentiles and `summary-chat.txt` and `runs.json` for the chat timings. Use `gpu.csv` for device telemetry. Record absent counters as unavailable. The AMD integrated GPU uses shared system memory.
- Confirm the actual renderer in each complete run. Use `setup/detect.json`, the GPUI Vulkan adapter in `summary-native.json` or per-run `stderr.log`, Electron's renderer/compositing and the matching GPU samples. A GPU name in the configuration shows the requested adapter. Keep software runs and driver fallbacks as separate results. Count RTX 4060 with NVK and RTX 4060 with the signed proprietary driver separately.
- In the text field, follow `MANUAL-IME.txt` for Turkish `i/İ` and `ı/I`, composition, selection and editing. Record the input method, preview and commit behavior, and any failure on Wayland or X11. The kit contains the previously staged binary. This run validates that binary's platform behavior.
- Follow `ORCA-SCRIPT.txt`. Record the spoken channel heading, message, composer and send action, keyboard focus changes, and an incoming live-region announcement. Keep `atspi-dump.json` and the listening notes.
- Check `native-mediasoup` for both loopback and LAN RTP, decoded tone and harness stats using mediasoup 3.31.0. The staged harness exercises a synthetic tone and SFU signaling. Record physical microphone, camera and production signaling as separate acceptance work.
- For each PipeWire portal prompt, choose the same display and share. Save the embedded-cursor and metadata-cursor results with frame rate, buffer type, audio tone and capture termination. Record each missing or denied portal, and whether the sink monitor yielded system audio. Record window sharing separately if exercised.

## 2. Extend only after the first results are saved

Save a copy of the entire `results/<date>/` directory under a distinct driver label before changing drivers or repeating a phase on the same day. The kit reuses paths with the same date, phase and session. Keep logs from incomplete runs.

If the RTX 4060 lacks a hardware path with NVK, use the signed NVIDIA steps in `START-HERE.md` part C or record the NVIDIA path as blocked. Log into **Ubuntu on Xorg** for the corresponding X11 run and repeat `setup` and `bench`. Run `cold` for cold-start evidence, then `refresh`, `long` or `power` if needed. Save `setup`, each phase directory, `spikes`, and the kernel, desktop session, driver and display settings. The first Ubuntu/GNOME run covers the tested laptop configuration. Other distribution families, compositors, Intel graphics and ARM64 remain in the [desktop compatibility matrix](../P7_LINUX_DESKTOP_COMPATIBILITY.md).
