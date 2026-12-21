# P8-04 — hardware vs software video encode: first measurement (2026-11-25)

**Machine:** AMD Ryzen 7 7735HS (8 cores / 16 threads) with integrated Radeon 680M, Windows 11.
**Browser:** Claude desktop app's built-in Chromium 156.0.8078.100.
**Method:** `scripts/media-bench/encode-bench.html` (WebCodecs `VideoEncoder`), 240 synthetic 1280×720 frames at
30 fps nominal, 2.5 Mbit/s target, `latencyMode: realtime`, each codec with `hardwareAcceleration` =
`prefer-hardware` and `prefer-software`. The page was served from `http://localhost` (a secure context; a `file://`
snapshot exposes no WebCodecs). Raw result: `.evren-handoff/.../p8-04-encode-bench-20261125.json`.

| Codec | Hardware encoder offered | Hardware fps | Software fps | Output size (software, 240 frames) |
|---|---|---|---|---|
| VP8 | no | — | **174.0** | 1,278 KB |
| VP9 (profile 0, 8-bit) | no | — | **124.8** | 1,541 KB |
| AV1 (main, 8-bit) | no | — | **123.0** | 866 KB (smallest) |
| H.264 (baseline) | **yes** | 108.4 | **170.2** | 2,006 KB (hardware: 1,529 KB) |

`MediaCapabilities.encodingInfo({type:'webrtc'})` answered `powerEfficient: false` for every codec.

## What this says (and does not)

* On this machine only **H.264** has a hardware encoder, and it is **slower** in raw throughput than software
  (108 vs 170 fps). Hardware encoders usually trade throughput for lower CPU and power use, but **CPU and power were
  NOT measured** here, so no claim about savings is made. The P8-04 acceptance criterion (FPS **and** CPU on named
  hardware) is therefore only half met.
* Every codec encodes 720p far faster than real time in software (≥ 123 fps vs 30 needed) for ONE stream. A
  simulcast camera (3 layers) plus screen share multiplies the work; this single-stream number is not a call budget.
* AV1 produced the smallest output at the same target bitrate setting (866 KB vs 1,278–2,006 KB), consistent with
  its efficiency, at ~70% of VP8's software speed.
* Consistency with the shipped code: the default-off codec plan (`client/js/core/media/codec-plan.ts`) only picks AV1,
  or camera SVC, when MediaCapabilities reports a power-efficient encoder. On this machine that is never the case, so
  it would correctly keep VP8 simulcast for the camera and use VP9 L1T3 only for screen share where the router
  shares VP9 — the router currently offers VP9 profile-id 2 only (see P8-P10-DECISION-OPTIONS.md §3).

## 2026-12-21 real Edge follow-up (multi-stream budgets)

The harness was fixed to serve the page with its query string and to return the multi-run object from the browser
context. A real Edge 159.0.4402.72 (headless) run then completed the default single-stream matrix and the new
multi-stream matrix on the same Ryzen 7 7735HS / Windows 11 machine. Raw files:

- `.evren-handoff/codex-20261122/continuation/p8-04-encode-bench-single-20261221.json`
- `.evren-handoff/codex-20261122/continuation/p8-04-encode-bench-multi-20261221.json`

The single-stream result is a fresh Edge measurement, not a replacement for the 2026-11-25 Chromium note: software
VP8 150.7 fps, VP9 118.5, AV1 116.0, H.264 hardware 112.2 and H.264 software 169.4 fps at 240 frames. The host
counter was 23.8% over 42 samples; the GPU is ANGLE (AMD, AMD Radeon(TM) Graphics), and portable power is
unavailable on Windows.

The multi-stream run completed 16 runs: 12 supported and 4 unsupported. VP8, VP9 and AV1 hardware paths were not
offered by this Edge/GPU combination; H.264 hardware was supported. The fixed 2x and 4x in-page matrices were:

| Codec / path | 2x fps / ms / KB | 4x fps / ms / KB |
|---|---|---|
| VP8 software | 281.0 / 854 / 1,281 | 479.1 / 1,002 / 2,561 |
| VP9 software | 195.0 / 1,231 / 1,530 | 291.9 / 1,644 / 3,060 |
| AV1 software | 190.4 / 1,260 / 768 | 314.0 / 1,529 / 1,536 |
| H.264 hardware | 119.3 / 2,011 / 1,532 | 148.6 / 3,231 / 3,064 |
| H.264 software | 212.3 / 1,130 / 1,974 | 244.7 / 1,962 / 3,948 |

All supported runs had host telemetry (3-12 samples per run). Host CPU was 31.4% over 105 samples; power remained
unavailable. These are concurrent encoders inside one page. Aggregate FPS is the sum of per-stream FPS, not a
single-encoder ceiling, and the page does not tune concurrency to a CPU/GPU budget. This partially addresses the
simulcast-plus-screen budget question, but it is not a production call-plan measurement and does not cover other
GPUs, mobile devices, server encoders, decode costs or power.

### Post-refactor confirmation (2026-12-21, after the harness routing/result-selection fixes)

The same real Edge 159.0.4402.72 / Windows 11 / Ryzen 7 7735HS machine was measured again after the final harness
refactor, so the numbers above are not attributed to the old query-string path. Each mode is one harness execution
(8 single-stream runs; 16 multi-stream runs), not an aggregate across repeated invocations.

| Mode / codec / path | Result |
|---|---|
| Single, VP8 software | 140.9 fps / 1,704 ms / 1,278 KB |
| Single, VP9 software | 112.8 fps / 2,128 ms / 1,541 KB |
| Single, AV1 software | 110.8 fps / 2,167 ms / 860 KB |
| Single, H.264 hardware | 95.7 fps / 2,508 ms / 1,529 KB |
| Single, H.264 software | 143.0 fps / 1,678 ms / 2,006 KB |
| Multi 2x / 4x, VP8 software | 264.1 / 390.1 fps (909 / 1,230 ms) |
| Multi 2x / 4x, VP9 software | 153.0 / 272.2 fps (1,569 / 1,764 ms) |
| Multi 2x / 4x, AV1 software | 187.9 / 295.5 fps (1,277 / 1,624 ms) |
| Multi 2x / 4x, H.264 hardware | 103.6 / 143.3 fps (2,317 / 3,350 ms) |
| Multi 2x / 4x, H.264 software | 218.3 / 245.2 fps (1,100 / 1,957 ms) |

VP8/VP9/AV1 hardware remained unsupported at both concurrency levels; H.264 hardware remained supported. Host CPU
was 32.6% single (45 samples) and 40.6% multi (112 samples); power remained unavailable. The differences from the
pre-refactor run are ordinary one-run variance on the same hardware, not a claimed regression; the pre-refactor
numbers are retained as the earlier evidence and the post-refactor numbers are the current harness result.

## Still open

Portable power per encoder (Windows has no portable API; use a hardware meter or an OS power source), other hardware
(Intel Quick Sync, NVIDIA NVENC, Apple VideoToolbox), a tuned multi-stream budget for a real simulcast-plus-screen
call, mobile/server encoders, and decode costs on receivers.
