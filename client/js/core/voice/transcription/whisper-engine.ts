// client/js/core/voice/transcription/whisper-engine.ts
//
// P8-07 — Whisper tiny on this device (owner decision 2026-11-24: "Whisper tiny, opt-in").
//
// · Nothing is downloaded until the user opts in (LocalTranscriptionService.optIn calls download()).
// · Files come only from this Bridge server (/api/v1/transcription-assets/…): no Hugging Face, no CDN.
// · Every file is checked against the server manifest's size and SHA-256 before it is stored; a failed or
//   cancelled download deletes everything it stored, so no partial model stays on the device.
// · Files live in Cache Storage under one name per pinned revision; remove() deletes every revision.
// · Inference runs in a module worker (dist/js/transcription-worker.js) that reads ONLY that cache. The worker
//   receives raw 16 kHz PCM; it never sees a message, a URL to the audio, or a credential. Cancelling
//   terminates the worker (the only way to stop WebAssembly mid-run).

import { TranscriptionError, type EngineDownloadProgress, type EngineStatus, type TranscriptionEngine } from './local-transcription.ts';

export const CACHE_PREFIX = 'bridge-transcription-';
export const WASM_PATH = 'ort/ort-wasm-simd-threaded.wasm';

export interface AssetFile { path: string; size: number; sha256: string }
export interface AssetManifest { available: boolean; model: string; revision: string; totalBytes: number; files: AssetFile[] }

export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
}

export interface WhisperEngineDeps {
  /** Absolute base, ending in '/', e.g. `${getAPI()}/api/v1/transcription-assets/`. */
  assetBase(): string;
  fetch(url: string, init: RequestInit): Promise<Response>;
  caches: CacheStorage | undefined;
  /** Lower-case hex SHA-256. */
  digest(bytes: ArrayBuffer): Promise<string>;
  createWorker(assetBase: string): WorkerLike | null;
  /** WebAssembly, Worker, Cache Storage and audio decoding are all present. */
  supported(): boolean;
}

const TYPES: Record<string, string> = { json: 'application/json', onnx: 'application/octet-stream', wasm: 'application/wasm' };
const HEX64 = /^[a-f0-9]{64}$/;
const SAFE_PATH = /^[a-z0-9_.-]+(\/[a-zA-Z0-9_.-]+)*$/;

export function parseManifest(raw: unknown): AssetManifest {
  const m = raw as Partial<AssetManifest> | null;
  if (!m || typeof m.model !== 'string' || typeof m.revision !== 'string' || !Array.isArray(m.files) || m.files.length === 0) {
    throw new Error('invalid_manifest');
  }
  const files = m.files.map((f: Partial<AssetFile>) => {
    if (typeof f?.path !== 'string' || !SAFE_PATH.test(f.path) || f.path.includes('..')
      || !Number.isSafeInteger(f.size) || (f.size as number) <= 0 || typeof f.sha256 !== 'string' || !HEX64.test(f.sha256)) {
      throw new Error('invalid_manifest');
    }
    return { path: f.path, size: f.size as number, sha256: f.sha256 };
  });
  if (!/^[a-zA-Z0-9_.-]+$/.test(m.revision)) throw new Error('invalid_manifest');
  return { available: m.available === true, model: m.model, revision: m.revision, totalBytes: files.reduce((n, f) => n + f.size, 0), files };
}

/** Reads a response body with progress. CapacitorHttp responses have no stream: read them whole. */
export async function readBody(res: Response, expected: number, onBytes: (n: number) => void, signal: AbortSignal): Promise<ArrayBuffer> {
  if (!res.body) {
    const whole = await res.arrayBuffer();
    onBytes(whole.byteLength);
    return whole;
  }
  const reader = res.body.getReader();
  const out = new Uint8Array(expected);
  let n = 0;
  try {
    for (;;) {
      if (signal.aborted) throw new TranscriptionError('cancelled');
      const { value, done } = await reader.read();
      if (done) break;
      if (n + value.byteLength > expected) throw new Error('size_mismatch');
      out.set(value, n);
      n += value.byteLength;
      onBytes(n);
    }
  } catch (e) {
    await reader.cancel().catch(() => undefined);
    throw e;
  } finally {
    reader.releaseLock();
  }
  return n === expected ? out.buffer : out.slice(0, n).buffer;
}

export class WhisperTinyEngine implements TranscriptionEngine {
  private state: EngineStatus = 'absent';
  private manifest: AssetManifest | null = null;
  private worker: WorkerLike | null = null;
  private seq = 0;

  constructor(private readonly deps: WhisperEngineDeps) {
    if (!deps.supported() || !deps.caches) this.state = 'unsupported';
  }

  get modelId(): string {
    return this.manifest ? `${this.manifest.model}@${this.manifest.revision}` : 'onnx-community/whisper-tiny';
  }

  status(): EngineStatus { return this.state; }

  /** Total bytes the opt-in download will fetch (null until the manifest was read). */
  downloadSize(): number | null { return this.manifest?.totalBytes ?? null; }

  private cacheName(m: AssetManifest): string { return `${CACHE_PREFIX}${m.revision}`; }

  private async loadManifest(): Promise<AssetManifest> {
    const res = await this.deps.fetch(`${this.deps.assetBase()}manifest`, { credentials: 'omit', cache: 'no-store' });
    if (!res.ok) throw new Error('manifest_unavailable');
    this.manifest = parseManifest(await res.json());
    return this.manifest;
  }

  async refresh(): Promise<EngineStatus> {
    if (this.state === 'unsupported' || this.state === 'downloading') return this.state;
    let next: EngineStatus;
    try {
      const m = await this.loadManifest();
      if (!m.available) next = 'unsupported';
      // caches.open() CREATES a missing cache: a status check must store nothing before opt-in (found on Android).
      else if (!(await this.deps.caches!.has(this.cacheName(m)))) next = 'absent';
      else {
        const cache = await this.deps.caches!.open(this.cacheName(m));
        const base = this.deps.assetBase();
        const hits = await Promise.all(m.files.map((f) => cache.match(base + f.path)));
        next = hits.every((h, i) => h && Number(h.headers.get('content-length')) === m.files[i].size) ? 'ready' : 'absent';
      }
    } catch {
      next = 'error';
    }
    // A download that started while this check was waiting owns the state; never overwrite it with a stale answer.
    // `this.state` may have changed during the awaits above (TypeScript still sees the earlier narrowing).
    if ((this.state as EngineStatus) !== 'downloading') this.state = next;
    return this.state;
  }

  async download(onProgress: (p: EngineDownloadProgress) => void, signal: AbortSignal): Promise<void> {
    if (this.state === 'unsupported') throw new Error('unsupported');
    if (this.state === 'downloading') throw new TranscriptionError('busy');
    this.state = 'downloading';
    let name: string | null = null;
    try {
      const m = await this.loadManifest();
      if (!m.available) throw new Error('unavailable');
      name = this.cacheName(m);
      const cache = await this.deps.caches!.open(name);
      const base = this.deps.assetBase();
      let done = 0;
      onProgress({ loadedBytes: 0, totalBytes: m.totalBytes });
      for (const f of m.files) {
        if (signal.aborted) throw new TranscriptionError('cancelled');
        const url = base + f.path;
        const have = await cache.match(url);
        if (have && Number(have.headers.get('content-length')) === f.size) {
          done += f.size;
          onProgress({ loadedBytes: done, totalBytes: m.totalBytes });
          continue;
        }
        const res = await this.deps.fetch(url, { credentials: 'omit', cache: 'no-store', signal });
        if (!res.ok) throw new Error(`asset_http_${res.status}`);
        const body = await readBody(res, f.size, (n) => onProgress({ loadedBytes: done + n, totalBytes: m.totalBytes }), signal);
        if (body.byteLength !== f.size || (await this.deps.digest(body)) !== f.sha256) throw new Error('integrity_failed');
        const ext = f.path.slice(f.path.lastIndexOf('.') + 1);
        await cache.put(url, new Response(body, { headers: { 'content-type': TYPES[ext] ?? 'application/octet-stream', 'content-length': String(f.size) } }));
        done += f.size;
      }
      // So is a file this revision no longer uses.
      for (const { url } of await cache.keys()) if (!m.files.some((f) => url.endsWith(`/${f.path}`))) await cache.delete(url);
      // Older pinned revisions are dead weight on the device.
      for (const key of await this.deps.caches!.keys()) {
        if (key.startsWith(CACHE_PREFIX) && key !== name) await this.deps.caches!.delete(key);
      }
      this.state = 'ready';
    } catch (e) {
      if (name) await this.deps.caches!.delete(name).catch(() => false);
      this.state = 'absent';
      throw signal.aborted ? new TranscriptionError('cancelled') : e;
    }
  }

  async remove(): Promise<void> {
    this.stopWorker();
    if (!this.deps.caches) return;
    for (const key of await this.deps.caches.keys()) {
      if (key.startsWith(CACHE_PREFIX)) await this.deps.caches.delete(key);
    }
    if (this.state !== 'unsupported') this.state = 'absent';
  }

  rest(): void { this.stopWorker(); }

  private stopWorker(): void {
    this.worker?.terminate();
    this.worker = null;
  }

  transcribe(pcm16k: Float32Array, language: string, signal: AbortSignal): Promise<string> {
    if (this.state !== 'ready' || !this.manifest) return Promise.reject(new TranscriptionError('engine_not_ready'));
    const base = this.deps.assetBase();
    const worker = this.worker ?? this.deps.createWorker(base);
    if (!worker) return Promise.reject(new Error('worker_unavailable'));
    this.worker = worker;
    const id = ++this.seq;
    const cacheName = this.cacheName(this.manifest);
    return new Promise<string>((resolve, reject) => {
      const finish = (): void => {
        signal.removeEventListener('abort', onAbort);
        worker.onmessage = null;
        worker.onerror = null;
      };
      const onAbort = (): void => {
        finish();
        if (this.worker === worker) this.stopWorker();
        reject(new TranscriptionError('cancelled'));
      };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      worker.onmessage = (event: MessageEvent) => {
        const d = event.data as { id?: number; ok?: boolean; text?: unknown; error?: unknown };
        if (d?.id !== id) return;
        finish();
        if (d.ok && typeof d.text === 'string') resolve(d.text);
        else reject(new Error(typeof d.error === 'string' ? d.error : 'engine_failed'));
      };
      worker.onerror = () => {
        finish();
        if (this.worker === worker) this.stopWorker();
        reject(new Error('worker_failed'));
      };
      worker.postMessage({ type: 'transcribe', id, pcm: pcm16k, language, assetBase: base, cacheName }, [pcm16k.buffer]);
    });
  }
}
