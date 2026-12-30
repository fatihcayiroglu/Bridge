# Local transcription for voice messages — options (P8-07)

Status: **research only. Nothing downloaded, no dependency added.** An owner decision is needed before any model or new dependency is introduced.
Checked 2026-11-24 (web sources listed at the end). Memory figures in the upstream material disagree, so they are marked approximate.

## Current state in Bridge
- `server/routes/voicemsg.ts` sends channel voice messages to an **external** provider (`lib/aiProvider` transcription target) only when the server enabled AI (`serverAllowsAi`). DM voice notes are never sent anywhere.
- The WSL build host has no compiler, `cmake` or `ffmpeg` (probed). Browser recordings are webm/opus, ogg/opus or (Safari) mp4/AAC; every local engine below wants 16 kHz mono PCM, so a decode step is always needed.

## Options

| Option | Where it runs | Licence | Model size on disk | Approx. RAM | Turkish | What it would add |
|---|---|---|---|---|---|---|
| **whisper.cpp + ggml Whisper** | server (native binary) | MIT (code and ggml conversions) | tiny 75 MiB (q5_1: 31 MiB), base 142 MB, small 466 MiB (q5_1: 181 MiB) | upstream tables disagree: tiny ~125–390 MB, base ~210 MB, small ~600 MB | yes (multilingual models; quality rises sharply from tiny to small) | native build (gcc/cmake) per platform, plus ffmpeg or an in-process opus/AAC decoder |
| **Vosk** (Kaldi) | server (Node binding / native) | Apache-2.0 (all models except Czech: MIT) | `vosk-model-small-tr-0.3` ~35 MB (37 MB zip) | small models are designed for phones/RPi | yes, but accuracy unpublished ("TBD"); one vendor benchmark claims 34% WER (unverified) | native library, decoder to PCM; lowest footprint, weakest quality |
| **Whisper in the browser** (ONNX/WASM, e.g. transformers.js) | the user's own device | Apache-2.0 library, MIT weights | tiny ~40–75 MB per device, downloaded once and cached | browser memory; slow on low-end phones | yes | new client dependency and a model download on each device; audio never leaves the device (best privacy) |

## Recommendation (for the owner to decide)
1. **First candidate:** opt-in multilingual Whisper `tiny` with the `tr` transcribe setting, a quantized ONNX encoder and merged decoder, running in a Web Worker through Transformers.js. The encoder is 10.1 MB and merged decoder 30.7 MB, around 40.8 MB of weights plus tokenizer, configuration and ONNX runtime. Feed 16 kHz mono PCM. Browser WASM/WebGPU memory and Turkish latency and accuracy still need measurements on the target Android/iOS devices. OpenAI's Python `tiny` figure of about 1 GB VRAM describes that implementation. The Whisper weights use MIT and the Transformers.js library uses Apache-2.0. Fetch only the selected build after opt-in, keep audio on the device and tie transcript deletion to the original note. Approval remains open for the dependency, model download and transcript retention.
2. **Server-side alternative:** whisper.cpp `base` (q5) behind the existing `serverAllowsAi` switch, running in the same isolated-worker pattern as the WASM plugin runtime. Needs a build toolchain and ffmpeg on the server image.
3. Vosk only if a very small footprint matters more than accuracy.

## What approval is needed
- choice of option; the new dependency and its licence (all three are permissive: MIT / Apache-2.0, no copyleft obligations found);
- for (1): a ~40–150 MB per-device model download; for (2): ~60–150 MB on the server plus a native build and ffmpeg;
- the retention rule for transcripts (they are already deleted with the voice message since this session).

## Sources
- [OpenAI Whisper model and weight licence](https://github.com/openai/whisper)
- [Whisper language table including Turkish](https://github.com/openai/whisper/blob/main/whisper/tokenizer.py)
- [Quantized ONNX model sizes](https://huggingface.co/onnx-community/whisper-tiny/tree/main/onnx)
- [Transformers.js runtime and supported backends](https://huggingface.co/docs/transformers.js/en/index)
- [Transformers.js Apache-2.0 licence](https://github.com/huggingface/transformers.js/blob/main/LICENSE)
- [whisper.cpp ggml models (Hugging Face, ggerganov/whisper.cpp)](https://huggingface.co/ggerganov/whisper.cpp)
- [whisper.cpp models README](https://huggingface.co/datasets/echodict/whisper.cpp/blob/main/models/README.md)
- [Vosk model list (alphacephei)](https://alphacephei.com/vosk/models)
- [vosk-model-small-tr-0.3 mirror](https://huggingface.co/rhasspy/vosk-models/blob/main/tr/vosk-model-small-tr-0.3.zip)
- [Vosk models licence note](https://huggingface.co/localstack/vosk-models/blob/main/README.md)
- [turkish-stt vendor page (unverified WER comparison)](https://app.alphaneural.io/models/mihuai/turkish-stt)

## Decision (owner, 2026-11-24): "Whisper tiny, opt-in" — implemented
Scope approved: option 1, on-device, off by default, model downloaded only on explicit enable, transcripts stored
locally until the voice message is deleted. **DM audio stays excluded** (no separate DM approval exists).

| Piece | Where |
|---|---|
| Pinned assets (model `onnx-community/whisper-tiny` @ `ff4177021cc41f7db950912b73ea4fdf7d01d8e7`, 4-bit encoder 9,020,667 B (since 2026-12-27; the 8-bit one heard badly, see `LIVE-CAPTIONS-VALIDATION.md`) + merged decoder 30,719,241 B, tokenizer/config files, `ort-wasm-simd-threaded.wasm` 14,264,838 B from onnxruntime-web 1.31.0-dev.20260914-8d85527a0) — 12 files, **57,900,297 bytes per device** | `server/transcription-assets.manifest.json` |
| Fetch + verify on each server (size + SHA-256, npm tarball integrity, atomic writes, `--check`) | `scripts/fetch-transcription-assets.mjs` → `server/transcription-assets/` (git/docker/release-ignored) |
| Serving: `/api/v1/transcription-assets/manifest` (no-store) and only the listed paths (immutable cache, nosniff); everything else 404; server without assets says `available:false` and the UI says "not available" | `server/routes/transcriptionAssets.ts` |
| Worker-only CSP `script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'` — the document CSP is unchanged (release gate keeps `wasm-unsafe-eval` out of it) | `server/app/transcriptionWorkerCsp.ts` |
| Vendored libraries (worker only, never in the app bundle): Transformers.js 4.3.2 (Apache-2.0), ONNX Runtime Web WASM bundle (MIT) | `client/vendor/` (README with SHA-256), build step `buildTranscriptionWorker` → `dist/js/transcription-worker.js` (503 KB) |
| Engine: downloads after opt-in, per-file SHA-256 check, progress, cancel, no partial leftovers, remove(); worker cancel = terminate | `client/js/core/voice/transcription/whisper-engine.ts` |
| Privacy layer (opt-in per account, DM refused, one job, bounded length, approximate flag) | `…/transcription/local-transcription.ts` (moved from `client/staging`) |
| Transcripts: localStorage per account (max 200), deleted on `message:deleted`, on opt-out, and on sign-out (all accounts on the device) | `…/transcription/runtime.ts` |
| UI: Settings → Privacy "On-device transcription" (size shown before download, progress, cancel, turn off and remove, accuracy note); channel voice player "Transcribe" (never on DM players) | `TranscriptionSettings.svelte`, `VoiceMessagePlayer.svelte` |

Verification 2026-11-24: server 11/11 route+policy tests; client 69 new tests (engine, worker core, decoder, runtime,
UI); a refresh-during-download race found and fixed RED→GREEN. Real browser (Chromium 156, built-in browser) against
the production route and worker: download 59,004,620 B verified; a Windows-TTS English clip (5.5 s) transcribed exactly
("Hello from Bridge. This voice message is transcribed on this device.") in 4.0 s cold / 2.3 s warm; cancel during
download and during transcription leave nothing behind; only same-origin requests; no CSP violations.
Evidence: `.evren-handoff/codex-20261122/continuation/evren-takeover/transcription-harness/real-browser-run-20261124.log`.

Speech accuracy in ten languages: `LIVE-CAPTIONS-VALIDATION.md`. Not yet measured: Firefox/WebKit, Android WebView
(CapacitorHttp has no streamed body: handled by reading whole, untested on device), low-end phone memory/latency.
