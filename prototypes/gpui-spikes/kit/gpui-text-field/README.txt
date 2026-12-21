gpui-text-field — Spike 1: production-quality text input in GPUI 0.2.2
=====================================================================
Binary: text-field-demo (Rust, GPUI 0.2.2 vendored + Bridge patches, built in WSL Ubuntu 24.04).
Source: prototypes/gpui-spikes/text-field (EVREN-Bridge workspace). Report: docs/p7-p10-offline/GPUI-CAPABILITY-SPIKES.md

What run.sh does (as root; GUI parts run as the logged-in desktop user via runuser):
 1. --probe on GPUI's Wayland and X11 backends: shapes Turkish/emoji/Hebrew/Arabic samples with the
    real platform text system and records caret x positions, hit-test round trips, fallback fonts.
 2. xdotool end-to-end on the X11 backend (Xwayland): real key events for Turkish letters,
    Shift+Enter, Ctrl+A, Alt+U (Turkish uppercase), Enter (send), copy/paste/undo; verdict PASS/FAIL.
 3. KIT_INTERACTIVE=1 only: two manual sessions (Wayland, X11) for IME/keyboard-layout testing,
    following MANUAL-IME.txt. Without it, the instructions are just copied to the results.

Results: $KIT_RESULTS/spikes/gpui-text-field/
  run.log, system-info.txt, probe-{wayland,x11}.json/.log, e2e-x11-state.json, e2e-x11-verdict.txt,
  e2e-x11.log (IME call log), manual-*-state.json (interactive), MANUAL-IME.txt

Needs: Vulkan driver for the GPU (mesa-vulkan-drivers), packages.txt. Window appears for ~30 s.
What the native run must confirm: see "Native Linux run must confirm" in the report.
