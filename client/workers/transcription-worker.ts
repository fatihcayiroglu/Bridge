// client/workers/transcription-worker.ts — P8-07 on-device transcription worker entry.
//
// Built by scripts/build.js into dist/js/transcription-worker.js (a module worker loaded only after opt-in).
// Imports run in order: ort-preset first, so ONNX Runtime is pinned to this server's WebAssembly file BEFORE
// Transformers.js initialises (it would otherwise default to a jsDelivr URL).
import { ort } from './ort-preset.ts';
import { env, pipeline } from '../vendor/transformers/transformers.web.min.mjs';
import { createWorkerHandler, type AsrPipeline } from '../js/core/voice/transcription/worker-core.ts';

const handle = createWorkerHandler({
  openCache: (name) => caches.open(name),
  configure({ assetBase, wasmBinary, cacheFetch }) {
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    // Path only: Transformers.js probes optional files (preprocessor_config.json) only for non-URL local paths.
    // The cache-only fetch resolves it against the asset origin again.
    env.localModelPath = `${new URL(assetBase).pathname}models/`;
    env.useBrowserCache = false;
    env.useCustomCache = false;
    env.useWasmCache = false;
    env.useFSCache = false;
    env.fetch = cacheFetch;
    ort.env.wasm.wasmBinary = wasmBinary;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
  },
  async createPipeline() {
    const asr = await pipeline('automatic-speech-recognition', 'whisper-tiny', { dtype: 'q8', device: 'wasm' });
    return asr as unknown as AsrPipeline;
  },
}, (reply) => self.postMessage(reply));

self.onmessage = (event: MessageEvent) => { void handle(event.data); };
