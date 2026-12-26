// client/js/core/voice/voice-queue.ts
//
// P8-07 — durable send queue for voice messages (offline queue integration).
//
// Why a separate queue: the text outbox carries small JSON; a recording is a Blob.
// The composer deliberately never persists attachment BYTES (privacy). A voice
// message is different — the user just spoke it and cannot reproduce it — so the
// recording is kept locally until it is sent, discarded, or the session ends.
//
// Privacy rules enforced here:
//   · every record carries the owning userId; `list`/`flush` only ever see the
//     current user's records,
//   · `purgeAll(account)` (logout) deletes every record and blob of it,
//   · a record is deleted the moment the server confirms it, and on discard,
//   · nothing leaves the device except through the injected `send`.
//
// Delivery rules:
//   · the record is persisted BEFORE the first attempt, so a crash cannot lose it,
//   · one send at a time, oldest first,
//   · retryable failures (offline, network, 5xx, 408/429) keep the record queued with
//     exponential backoff; permanent ones (4xx) mark it `failed` for the user to retry
//     or discard — never silently dropped and never silently retried forever,
//   · each record has a stable `ackId` sent with every attempt; the server returns the
//     stored message for a repeated key, so a lost response cannot create a duplicate.

import type { VoiceMime, VoiceRecording } from './voice-recorder.ts';

export type PendingState = 'queued' | 'sending' | 'failed';

export interface PendingVoice {
  id: string;
  /** Idempotency key sent to the server on every attempt. */
  ackId: string;
  userId: string;
  /** Where it goes: a server channel, or a direct conversation with `toUserId`. Absent = channel (older records). */
  kind?: 'channel' | 'dm';
  toUserId?: string;
  channelId: string;
  serverId: string;
  mime: VoiceMime;
  durationSec: number;
  bars: number[];
  blob: Blob;
  createdAt: number;
  attempts: number;
  state: PendingState;
  nextAttemptAt: number;
  lastError?: string;
}

export interface VoiceStore {
  put(record: PendingVoice): Promise<void>;
  get(id: string): Promise<PendingVoice | null>;
  list(): Promise<PendingVoice[]>;
  remove(id: string): Promise<void>;
  clear(): Promise<void>;
}

export class MemoryVoiceStore implements VoiceStore {
  private readonly rows = new Map<string, PendingVoice>();
  async put(r: PendingVoice): Promise<void> { this.rows.set(r.id, { ...r }); }
  async get(id: string): Promise<PendingVoice | null> { const r = this.rows.get(id); return r ? { ...r } : null; }
  async list(): Promise<PendingVoice[]> { return [...this.rows.values()].map((r) => ({ ...r })); }
  async remove(id: string): Promise<void> { this.rows.delete(id); }
  async clear(): Promise<void> { this.rows.clear(); }
}

const DB_NAME = 'bridge-voice-outbox';
const STORE = 'pending';

export class IndexedDbVoiceStore implements VoiceStore {
  private dbPromise: Promise<IDBDatabase> | null = null;
  constructor(private readonly factory: IDBFactory | undefined = typeof indexedDB === 'undefined' ? undefined : indexedDB) {}

  private open(): Promise<IDBDatabase> {
    if (!this.factory) return Promise.reject(new Error('IndexedDB unavailable'));
    this.dbPromise ??= new Promise((resolve, reject) => {
      const req = this.factory!.open(DB_NAME, 1);
      req.onupgradeneeded = () => { req.result.createObjectStore(STORE, { keyPath: 'id' }); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { this.dbPromise = null; reject(req.error ?? new Error('open failed')); };
    });
    return this.dbPromise;
  }

  private async run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error ?? new Error('transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
    });
  }

  async put(r: PendingVoice): Promise<void> { await this.run('readwrite', (s) => s.put(r)); }
  async get(id: string): Promise<PendingVoice | null> { return (await this.run<PendingVoice | undefined>('readonly', (s) => s.get(id))) ?? null; }
  async list(): Promise<PendingVoice[]> { return this.run<PendingVoice[]>('readonly', (s) => s.getAll()); }
  async remove(id: string): Promise<void> { await this.run('readwrite', (s) => s.delete(id)); }
  async clear(): Promise<void> { await this.run('readwrite', (s) => s.clear()); }
}

export type SendOutcome =
  | { ok: true }
  | { ok: false; retryable: boolean; status?: number; reason: string };

export interface VoiceQueueDeps {
  store: VoiceStore;
  /** Performs one upload attempt. Must not throw; report failures in the outcome. */
  send(record: PendingVoice, signal: AbortSignal): Promise<SendOutcome>;
  currentUserId(): string | null;
  isOnline(): boolean;
  now?(): number;
  newId?(): string;
  /** Called after any change so the UI can re-read `list()`. */
  onChange?(): void;
  /** A flush that failed (for example the local store is unavailable). The queue keeps its records. */
  onError?(error: unknown): void;
  maxAutoAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** Schedules the next automatic flush; returns a cancel function. */
  schedule?(fn: () => void, delayMs: number): () => void;
}

export type EnqueueTarget = { channelId: string; serverId: string } | { dmUserId: string };

function randomId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

export class VoiceSendQueue {
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly maxAttempts: number;
  private readonly base: number;
  private readonly cap: number;
  private readonly schedule: (fn: () => void, ms: number) => () => void;
  private flushing: Promise<void> | null = null;
  private cancelTimer: (() => void) | null = null;
  private controller: AbortController | null = null;
  private generation = 0;

  constructor(private readonly deps: VoiceQueueDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomId;
    this.maxAttempts = deps.maxAutoAttempts ?? 8;
    this.base = deps.baseBackoffMs ?? 2_000;
    this.cap = deps.maxBackoffMs ?? 5 * 60_000;
    this.schedule = deps.schedule ?? ((fn, ms) => {
      const h = setTimeout(fn, ms);
      // A pending retry must never keep a process (or a test worker) alive.
      (h as { unref?: () => void }).unref?.();
      return () => clearTimeout(h);
    });
  }

  /** Persists first, then tries to send. Resolves with the record id once it is stored. */
  async enqueue(recording: VoiceRecording, target: EnqueueTarget): Promise<string> {
    const userId = this.deps.currentUserId();
    if (!userId) throw new Error('not signed in');
    const id = this.newId();
    const record: PendingVoice = {
      id, ackId: `vm-${id}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64),
      userId,
      ...('dmUserId' in target
        ? { kind: 'dm' as const, toUserId: target.dmUserId, channelId: '', serverId: '' }
        : { kind: 'channel' as const, channelId: target.channelId, serverId: target.serverId }),
      mime: recording.mime, durationSec: recording.durationSec, bars: recording.bars.slice(0, 64),
      blob: recording.blob, createdAt: this.now(), attempts: 0, state: 'queued', nextAttemptAt: 0,
    };
    await this.deps.store.put(record);
    this.deps.onChange?.();
    void this.flush();
    return id;
  }

  /** The current user's pending records, oldest first. */
  async list(): Promise<PendingVoice[]> {
    const userId = this.deps.currentUserId();
    if (!userId) return [];
    return (await this.deps.store.list()).filter((r) => r.userId === userId).sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Sends every due queued record, one at a time. Concurrent calls share one run. */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.runFlush()
      .catch((error: unknown) => { this.deps.onError?.(error); })
      .finally(() => { this.flushing = null; });
    return this.flushing;
  }

  private async runFlush(): Promise<void> {
    const gen = this.generation;
    // A record still marked `sending` at the start of a flush belongs to a page that died mid-upload (flushes
    // never overlap inside one page). Put it back in line; the ackId makes a repeat of the upload harmless.
    const userNow = this.deps.currentUserId();
    if (userNow) {
      for (const r of await this.list()) {
        if (r.state === 'sending') { r.state = 'queued'; r.nextAttemptAt = 0; await this.deps.store.put(r); }
      }
    }
    for (;;) {
      if (gen !== this.generation) return;
      const userId = this.deps.currentUserId();
      if (!userId || !this.deps.isOnline()) return;
      const due = (await this.list()).find((r) => r.state === 'queued' && r.nextAttemptAt <= this.now());
      if (!due) { await this.armTimer(); return; }
      await this.attempt(due, gen);
    }
  }

  private async attempt(record: PendingVoice, gen: number): Promise<void> {
    record.state = 'sending';
    record.attempts += 1;
    await this.deps.store.put(record);
    this.deps.onChange?.();
    const controller = new AbortController();
    this.controller = controller;
    let outcome: SendOutcome;
    try { outcome = await this.deps.send(record, controller.signal); }
    catch (err) { outcome = { ok: false, retryable: true, reason: (err as Error)?.message || 'send failed' }; }
    this.controller = null;
    // purgeAll()/discard() ran while we were uploading: do not resurrect the record.
    if (gen !== this.generation || !(await this.deps.store.get(record.id))) return;
    if (outcome.ok) {
      await this.deps.store.remove(record.id);
    } else if (outcome.retryable && record.attempts < this.maxAttempts) {
      record.state = 'queued';
      record.lastError = outcome.reason;
      record.nextAttemptAt = this.now() + Math.min(this.cap, this.base * 2 ** (record.attempts - 1));
      await this.deps.store.put(record);
    } else {
      record.state = 'failed';
      record.lastError = outcome.reason;
      await this.deps.store.put(record);
    }
    this.deps.onChange?.();
  }

  private async armTimer(): Promise<void> {
    this.cancelTimer?.(); this.cancelTimer = null;
    const waiting = (await this.list()).filter((r) => r.state === 'queued');
    if (waiting.length === 0) return;
    const next = Math.min(...waiting.map((r) => r.nextAttemptAt));
    this.cancelTimer = this.schedule(() => { this.cancelTimer = null; void this.flush(); }, Math.max(0, next - this.now()));
  }

  /** User pressed Retry on a failed (or waiting) record. */
  async retry(id: string): Promise<void> {
    const r = await this.deps.store.get(id);
    if (!r || r.userId !== this.deps.currentUserId() || r.state === 'sending') return;
    r.state = 'queued'; r.nextAttemptAt = 0; r.attempts = 0; delete r.lastError;
    await this.deps.store.put(r);
    this.deps.onChange?.();
    void this.flush();
  }

  /** Deletes the record and its audio, aborting an in-flight upload of it. */
  async discard(id: string): Promise<void> {
    const r = await this.deps.store.get(id);
    if (!r || r.userId !== this.deps.currentUserId()) return;
    if (r.state === 'sending') this.controller?.abort();
    await this.deps.store.remove(id);
    this.deps.onChange?.();
  }

  /** Logout: every recording and blob of the account is deleted, in-flight work aborted. When it is not known whose they are, all of them. */
  async purgeAll(account?: string | null): Promise<void> {
    this.generation += 1;
    this.controller?.abort();
    this.cancelTimer?.(); this.cancelTimer = null;
    if (!account) await this.deps.store.clear();
    else for (const one of await this.deps.store.list()) if (one.userId === account) await this.deps.store.remove(one.id);
    this.deps.onChange?.();
  }
}
