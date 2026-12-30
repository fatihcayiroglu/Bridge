// client/js/core/voice/transcription/worker-core.ts
//
// P8-07 — message handling of the transcription worker, kept free of the model library so it is testable.
// The entry (client/workers/transcription-worker.ts) supplies the real runtime (Transformers.js + ONNX Runtime).
//
// The worker reads model and runtime bytes ONLY from the opt-in Cache Storage entry. A file that is not there is
// answered 404 locally; the worker never falls back to the network.

import { WASM_PATH } from './whisper-engine.ts';

export interface TranscribeRequest {
  type: 'transcribe';
  id: number;
  pcm: Float32Array;
  language: string;
  assetBase: string;
  cacheName: string;
}

export type CacheFetch = (input: string | URL | Request) => Promise<Response>;
export type AsrOutput = { text?: unknown } | Array<{ text?: unknown }>;
export type AsrPipeline = (pcm: Float32Array, options: Record<string, unknown>) => Promise<AsrOutput>;

export interface WorkerRuntime {
  openCache(name: string): Promise<{ match(url: string): Promise<Response | undefined> }>;
  /** Points the libraries at the local cache and the given WebAssembly bytes. */
  configure(options: { assetBase: string; wasmBinary: ArrayBuffer; cacheFetch: CacheFetch }): void;
  createPipeline(): Promise<AsrPipeline>;
}

export type WorkerReply = { id: number; ok: true; text: string } | { id: number; ok: false; error: string };

/** Whisper language names that Transformers.js accepts as codes; anything else lets the model detect it. */
const LANGUAGES = new Set(['tr', 'en', 'de', 'fr', 'es', 'it', 'pt', 'ru', 'ar', 'ja', 'zh', 'ko', 'nl', 'pl', 'uk', 'fa']);

export function whisperLanguage(locale: string): string | undefined {
  const code = String(locale || '').toLowerCase().split(/[-_]/)[0];
  return LANGUAGES.has(code) ? code : undefined;
}

export function outputText(out: AsrOutput): string {
  const parts = Array.isArray(out) ? out : [out];
  return parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join(' ').replace(/\s+/g, ' ').trim();
}

export function createWorkerHandler(rt: WorkerRuntime, post: (reply: WorkerReply) => void) {
  let pipe: Promise<AsrPipeline> | null = null;
  let pipeKey = '';

  function load(req: TranscribeRequest): Promise<AsrPipeline> {
    const key = `${req.cacheName}|${req.assetBase}`;
    if (pipe && pipeKey === key) return pipe;
    pipeKey = key;
    const loading = (async () => {
      const cache = await rt.openCache(req.cacheName);
      const cacheFetch: CacheFetch = async (input) => {
        // Transformers.js asks with path-only model URLs (it only probes optional files such as
        // preprocessor_config.json for non-URL local paths); resolve them against the asset origin.
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const url = new URL(raw, req.assetBase).href;
        return (await cache.match(url)) ?? new Response(null, { status: 404, statusText: 'not downloaded' });
      };
      const wasm = await cacheFetch(req.assetBase + WASM_PATH);
      if (!wasm.ok) throw new Error('asset_not_downloaded');
      rt.configure({ assetBase: req.assetBase, wasmBinary: await wasm.arrayBuffer(), cacheFetch });
      return rt.createPipeline();
    })();
    pipe = loading;
    loading.catch(() => { if (pipe === loading) pipe = null; });
    return loading;
  }

  return async (data: unknown): Promise<void> => {
    const req = data as Partial<TranscribeRequest> | null;
    if (req?.type !== 'transcribe' || typeof req.id !== 'number') return;
    const id = req.id;
    try {
      if (!(req.pcm instanceof Float32Array) || typeof req.assetBase !== 'string' || typeof req.cacheName !== 'string') {
        throw new Error('bad_request');
      }
      const asr = await load(req as TranscribeRequest);
      const language = whisperLanguage(req.language ?? '');
      const out = await asr(req.pcm, {
        task: 'transcribe',
        ...(language ? { language } : {}),
        chunk_length_s: 30,
        stride_length_s: 5,
        // The model may lose its way and say one thing until it is stopped: nobody speaks faster than this, and
        // the same four pieces of words do not follow each other twice.
        max_new_tokens: Math.min(440, Math.ceil(req.pcm.length / 1000) + 16),
        no_repeat_ngram_size: 4,
      });
      post({ id, ok: true, text: outputText(out) });
    } catch (e) {
      post({ id, ok: false, error: e instanceof Error && e.message ? e.message : 'engine_failed' });
    }
  };
}
