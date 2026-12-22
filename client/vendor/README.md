# Vendored third-party code (P8-07 on-device transcription)

Used ONLY by `client/workers/transcription-worker.ts` (built to `dist/js/transcription-worker.js`), which loads
only after a user opts in to on-device transcription. Nothing in the app bundle imports these files.

| File | Package | Version | Licence | SHA-256 |
|---|---|---|---|---|
| transformers/transformers.web.min.mjs | @huggingface/transformers (`dist/transformers.web.min.js`) | 4.3.2 | Apache-2.0 (transformers/LICENSE) | ecaf2c7dce4bcbe882d1ec6e67c2f537720e0e47169e5f7e60f2c019fba91682 |
| onnxruntime-web/ort.wasm.bundle.min.mjs | onnxruntime-web (`dist/ort.wasm.bundle.min.mjs`) | 1.31.0-dev.20260914-8d85527a0 | MIT (onnxruntime-web/LICENSE) | 17b52c1ac62b421dc508b4c28b9a9675251c6e25dd512ef54b83a5e2c4242869 |

Both came from the npm registry tarballs (integrity checked). The matching WebAssembly binary and the Whisper
tiny model are NOT vendored here: the server fetches them with `scripts/fetch-transcription-assets.mjs`
(pinned in `server/transcription-assets.manifest.json`) and serves them from `/api/v1/transcription-assets/`.
