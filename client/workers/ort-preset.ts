// client/workers/ort-preset.ts — runs before Transformers.js is evaluated (see transcription-worker.ts).
//
// The worker URL carries `?assets=<absolute asset base>`. Setting wasmPaths here (without an `mjs` key) keeps
// ONNX Runtime on its embedded loader and stops Transformers.js from installing its jsDelivr default.
// The real WebAssembly bytes are handed over later from the local cache (env.wasm.wasmBinary).
import * as ortModule from '../vendor/onnxruntime-web/ort.wasm.bundle.min.mjs';
import { WASM_PATH } from '../js/core/voice/transcription/whisper-engine.ts';

export const ort = ortModule;

function assetBase(): string {
  try {
    const raw = new URL(self.location.href).searchParams.get('assets') ?? '';
    const url = new URL(raw, self.location.href);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.href.endsWith('/') ? url.href : `${url.href}/`;
  } catch { /* fall through */ }
  return new URL('/api/v1/transcription-assets/', self.location.href).href;
}

ort.env.wasm.wasmPaths = { wasm: assetBase() + WASM_PATH };
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
