// client/js/core/voice/transcription/runtime.ts
//
// P8-07 — wiring of on-device transcription for this app: one engine and one service per tab, transcripts in
// localStorage per account, deleted with the message, on opt-out and on sign-out.
//
// Owner decision 2026-11-24 ("Whisper tiny, opt-in"); DM audio stays refused (allowDirectMessages is not set).

import { BridgeRegistry } from '../../bridge-registry.ts';
import { getAPI } from '../../globals.ts';
import { LocalTranscriptionService, type SettingsStore, type StoredTranscript, type TranscriptStore } from './local-transcription.ts';
import { WhisperTinyEngine, type WhisperEngineDeps, type WorkerLike } from './whisper-engine.ts';
import { decodeTo16kMono, platformDecoder, type DecodeFn } from './audio-decode.ts';
import { canHash, sha256Hex } from '../../integrity/sha256.ts';

export const TRANSCRIPT_PREFIX = 'bridge.transcripts.v1.';
/** Per account; the oldest transcripts are dropped beyond this. */
export const MAX_TRANSCRIPTS = 200;

type Rows = Record<string, StoredTranscript>;

export class LocalStorageTranscriptStore implements TranscriptStore {
  constructor(private readonly storage: Storage) {}
  private read(accountId: string): Rows {
    try {
      const raw = this.storage.getItem(TRANSCRIPT_PREFIX + accountId);
      const rows = raw ? JSON.parse(raw) as unknown : null;
      return rows && typeof rows === 'object' && !Array.isArray(rows) ? rows as Rows : {};
    } catch { return {}; }
  }
  private write(accountId: string, rows: Rows): void {
    const keys = Object.keys(rows);
    if (keys.length === 0) { this.storage.removeItem(TRANSCRIPT_PREFIX + accountId); return; }
    this.storage.setItem(TRANSCRIPT_PREFIX + accountId, JSON.stringify(rows));
  }
  async get(accountId: string, messageId: string): Promise<StoredTranscript | null> {
    const row = this.read(accountId)[messageId];
    return row && row.accountId === accountId && typeof row.text === 'string' ? { ...row } : null;
  }
  async put(t: StoredTranscript): Promise<void> {
    const rows = this.read(t.accountId);
    rows[t.messageId] = { ...t };
    const ordered = Object.values(rows).sort((a, b) => a.createdAt - b.createdAt);
    while (ordered.length > MAX_TRANSCRIPTS) delete rows[ordered.shift()!.messageId];
    this.write(t.accountId, rows);
  }
  async remove(accountId: string, messageId: string): Promise<void> {
    const rows = this.read(accountId);
    if (!(messageId in rows)) return;
    delete rows[messageId];
    this.write(accountId, rows);
  }
  async removeAccount(accountId: string): Promise<void> { this.storage.removeItem(TRANSCRIPT_PREFIX + accountId); }
  /** Every account's transcripts on this device (sign-out: the signed-out account may already be unknown). */
  removeAll(): void {
    for (let i = this.storage.length - 1; i >= 0; i -= 1) {
      const key = this.storage.key(i);
      if (key?.startsWith(TRANSCRIPT_PREFIX)) this.storage.removeItem(key);
    }
  }
}

export function storageSettings(storage: Storage): SettingsStore {
  return {
    get: (k) => storage.getItem(k),
    set: (k, v) => storage.setItem(k, v),
    remove: (k) => storage.removeItem(k),
  };
}

export function currentAccountId(): string | null {
  const me = BridgeRegistry.call<{ _id?: string; id?: string } | null>('getMe');
  const id = me?._id ?? me?.id ?? null;
  return typeof id === 'string' && id ? id : null;
}

export function assetBase(): string {
  return `${getAPI().replace(/\/+$/, '')}/api/v1/transcription-assets/`;
}

export function browserEngineDeps(): WhisperEngineDeps {
  const g = globalThis as unknown as { caches?: CacheStorage; Worker?: typeof Worker; WebAssembly?: unknown; crypto?: Crypto };
  return {
    assetBase,
    fetch: (url, init) => fetch(url, init),
    caches: g.caches,
    digest: sha256Hex,
    createWorker: (base) => {
      if (!g.Worker) return null;
      const url = new URL('/dist/js/transcription-worker.js', location.href);
      url.searchParams.set('assets', base);
      return new g.Worker(url.href, { type: 'module', name: 'bridge-transcription' }) as unknown as WorkerLike;
    },
    supported: () => Boolean(g.WebAssembly && g.Worker && g.caches && canHash() && platformDecoder()),
  };
}

export interface TranscriptionRuntime {
  engine: WhisperTinyEngine;
  service: LocalTranscriptionService;
  store: LocalStorageTranscriptStore;
  decode: DecodeFn | null;
}

let runtime: TranscriptionRuntime | null = null;

export function createTranscriptionRuntime(deps: WhisperEngineDeps, storage: Storage, decode: DecodeFn | null): TranscriptionRuntime {
  const engine = new WhisperTinyEngine(deps);
  const store = new LocalStorageTranscriptStore(storage);
  const service = new LocalTranscriptionService({ engine, store, settings: storageSettings(storage), account: currentAccountId });
  return { engine, service, store, decode };
}

export function getTranscriptionRuntime(): TranscriptionRuntime {
  runtime ??= createTranscriptionRuntime(browserEngineDeps(), localStorage, platformDecoder());
  return runtime;
}

/** Test seam. */
export function setTranscriptionRuntime(next: TranscriptionRuntime | null): void { runtime = next; }

const checks = new WeakMap<TranscriptionRuntime, Promise<unknown>>();

/** True when this account opted in and the model is on this device. Reads the server manifest at most once. */
export async function transcriptionReady(rt = getTranscriptionRuntime()): Promise<boolean> {
  if (!rt.service.isOptedIn()) return false;
  if (rt.engine.status() === 'ready') return true;
  let check = checks.get(rt);
  if (!check) { check = rt.engine.refresh(); checks.set(rt, check); }
  await check;
  return rt.engine.status() === 'ready';
}

/** Decodes the (already fetched, in-memory) voice blob and transcribes it on this device. Channel messages only. */
export async function transcribeVoiceBlob(messageId: string, blob: Blob, locale: string, rt = getTranscriptionRuntime()): Promise<StoredTranscript> {
  if (!rt.decode) throw new Error('unsupported');
  const pcm16k = await decodeTo16kMono(blob, rt.decode);
  return rt.service.transcribe({ messageId, pcm16k, language: locale, isDirectMessage: false });
}

/** message:deleted — the transcript goes with the message (even if the runtime was never started). */
export function onVoiceMessageDeleted(messageId: string, storage: Storage = localStorage): void {
  const account = currentAccountId();
  if (account) void new LocalStorageTranscriptStore(storage).remove(account, messageId);
}

/** Sign-out: stop any job and delete the transcripts of the account, or all when it is not known. The model stays until opt-out. */
export function onTranscriptionSignOut(storage: Storage = localStorage, account?: string | null): void {
  runtime?.service.cancel();
  const store = new LocalStorageTranscriptStore(storage);
  if (account) void store.removeAccount(account); else store.removeAll();
}

if (typeof document !== 'undefined') {
  document.addEventListener('bridge:auth-logout', (event) => onTranscriptionSignOut(localStorage, (event as CustomEvent<{ account?: string | null } | null>).detail?.account));
}
