// client/js/core/voice/transcription/local-transcription.ts
//
// P8-07 — on-device transcription: the privacy layer. Engine-agnostic.
//
// Owner decision 2026-11-24: "Whisper tiny, opt-in" (WhisperTinyEngine, whisper-engine.ts). DM audio stays
// refused: no separate DM approval exists, so allowDirectMessages is never set in production.
//
// Guarantees every engine must keep (enforced here, not left to the engine):
//   · explicit opt-in, per signed-in account; off by default; turning it off removes the model and transcripts;
//   · audio is handed to the engine in-process only: no URL, no upload, no external AI;
//   · DM audio is refused unless a separately approved policy flag is set (it is not);
//   · transcripts are stored per (account, message) and deleted with the message, on opt-out and on sign-out;
//   · one transcription at a time, cancellable, bounded audio length;
//   · results carry the model id and an `approximate` flag so the UI can state accuracy limits.

export type EngineStatus = 'not_approved' | 'absent' | 'downloading' | 'ready' | 'error' | 'unsupported';

export interface EngineDownloadProgress { loadedBytes: number; totalBytes: number | null }

export interface TranscriptionEngine {
  readonly modelId: string;
  status(): EngineStatus;
  /** Re-reads the real state (server availability, stored files). Optional for engines whose status is static. */
  refresh?(): Promise<EngineStatus>;
  /** Fetches the model after opt-in. Must report progress and honour the signal. */
  download(onProgress: (p: EngineDownloadProgress) => void, signal: AbortSignal): Promise<void>;
  /** Deletes every stored model byte for this engine. */
  remove(): Promise<void>;
  /** Lets go of the memory the loaded model takes; the next piece loads it again. */
  rest?(): void;
  /** 16 kHz mono PCM in, text out. Never receives a URL. */
  transcribe(pcm16k: Float32Array, language: string, signal: AbortSignal): Promise<string>;
}

/** Used where no engine is available (and in tests). */
export class UnapprovedEngine implements TranscriptionEngine {
  readonly modelId = 'none';
  status(): EngineStatus { return 'not_approved'; }
  async download(): Promise<void> { throw new TranscriptionError('not_approved'); }
  async remove(): Promise<void> { /* nothing stored */ }
  async transcribe(): Promise<string> { throw new TranscriptionError('not_approved'); }
}

export type TranscriptionFailure =
  | 'not_approved' | 'not_opted_in' | 'engine_not_ready' | 'dm_not_allowed' | 'too_long' | 'busy' | 'cancelled' | 'engine_failed' | 'no_account';

export class TranscriptionError extends Error {
  constructor(readonly code: TranscriptionFailure) { super(code); this.name = 'TranscriptionError'; }
}

export interface StoredTranscript { accountId: string; messageId: string; text: string; modelId: string; language: string; createdAt: number; approximate: true }

export interface TranscriptStore {
  get(accountId: string, messageId: string): Promise<StoredTranscript | null>;
  put(t: StoredTranscript): Promise<void>;
  remove(accountId: string, messageId: string): Promise<void>;
  removeAccount(accountId: string): Promise<void>;
}

export class MemoryTranscriptStore implements TranscriptStore {
  private readonly rows = new Map<string, StoredTranscript>();
  private key(a: string, m: string): string { return `${a}\u0000${m}`; }
  async get(a: string, m: string) { const r = this.rows.get(this.key(a, m)); return r ? { ...r } : null; }
  async put(t: StoredTranscript) { this.rows.set(this.key(t.accountId, t.messageId), { ...t }); }
  async remove(a: string, m: string) { this.rows.delete(this.key(a, m)); }
  async removeAccount(a: string) { for (const k of [...this.rows.keys()]) if (k.startsWith(`${a}\u0000`)) this.rows.delete(k); }
  size(): number { return this.rows.size; }
}

export interface SettingsStore { get(key: string): string | null; set(key: string, value: string): void; remove(key: string): void }

/** Max audio handed to an engine: 5 minutes at 16 kHz (the recorder's own cap). */
export const MAX_SAMPLES = 16_000 * 60 * 5;

export interface ServiceOptions {
  engine: TranscriptionEngine;
  store: TranscriptStore;
  settings: SettingsStore;
  account(): string | null;
  /** Separate owner decision; false until a DM privacy design is approved. */
  allowDirectMessages?: boolean;
  now?(): number;
}

export class LocalTranscriptionService {
  private busy: AbortController | null = null;
  /** A caption that is being made, and how many voice messages wait for it: they come first. */
  private live: Promise<unknown> | null = null;
  private waiting = 0;
  private liveControl: AbortController | null = null;
  private readonly now: () => number;
  constructor(private readonly o: ServiceOptions) { this.now = o.now ?? Date.now; }

  private optKey(a: string): string { return `bridge.transcription.optin.${a}`; }

  isOptedIn(): boolean {
    const a = this.o.account();
    return Boolean(a) && this.o.settings.get(this.optKey(a!)) === '1';
  }

  /** Explicit, per-account opt-in. Starts the model download only if an engine is approved. */
  async optIn(onProgress: (p: EngineDownloadProgress) => void, signal: AbortSignal): Promise<EngineStatus> {
    const a = this.o.account();
    if (!a) throw new TranscriptionError('no_account');
    if (this.o.engine.status() === 'not_approved') throw new TranscriptionError('not_approved');
    this.o.settings.set(this.optKey(a), '1');
    if (this.o.engine.status() !== 'ready') {
      try { await this.o.engine.download(onProgress, signal); }
      catch (e) {
        if (signal.aborted) { this.o.settings.remove(this.optKey(a)); throw new TranscriptionError('cancelled'); }
        throw e;
      }
    }
    return this.o.engine.status();
  }

  /** Opt-out removes the model and every transcript of this account. */
  async optOut(): Promise<void> {
    const a = this.o.account();
    if (!a) return;
    this.cancel();
    this.o.settings.remove(this.optKey(a));
    await this.o.engine.remove();
    await this.o.store.removeAccount(a);
  }

  cancel(): void { this.busy?.abort(); this.busy = null; this.liveControl?.abort(); }

  async transcribe(req: { messageId: string; pcm16k: Float32Array; language: string; isDirectMessage: boolean }): Promise<StoredTranscript> {
    const a = this.o.account();
    if (!a) throw new TranscriptionError('no_account');
    if (this.o.engine.status() === 'not_approved') throw new TranscriptionError('not_approved');
    if (!this.isOptedIn()) throw new TranscriptionError('not_opted_in');
    if (req.isDirectMessage && !this.o.allowDirectMessages) throw new TranscriptionError('dm_not_allowed');
    if (this.o.engine.status() !== 'ready') throw new TranscriptionError('engine_not_ready');
    if (req.pcm16k.length > MAX_SAMPLES) throw new TranscriptionError('too_long');
    if (this.live) {
      this.waiting += 1;
      try { while (this.live) await this.live.catch(() => {}); } finally { this.waiting -= 1; }
    }
    if (this.busy) throw new TranscriptionError('busy');
    // Reserve the single slot BEFORE any await, so a second request or a cancel can never slip into the gap.
    const ctl = new AbortController();
    this.busy = ctl;
    try {
      const cached = await this.o.store.get(a, req.messageId);
      if (cached) return cached;
      if (ctl.signal.aborted) throw new TranscriptionError('cancelled');
      let text: string;
      try { text = await this.o.engine.transcribe(req.pcm16k, req.language, ctl.signal); }
      catch { throw new TranscriptionError(ctl.signal.aborted ? 'cancelled' : 'engine_failed'); }
      // The account may have changed while the engine ran: never store into another account.
      if (this.o.account() !== a || ctl.signal.aborted) throw new TranscriptionError('cancelled');
      const row: StoredTranscript = { accountId: a, messageId: req.messageId, text: text.trim(), modelId: this.o.engine.modelId, language: req.language, createdAt: this.now(), approximate: true };
      await this.o.store.put(row);
      return row;
    } finally { if (this.busy === ctl) this.busy = null; }
  }

  /** A piece of what is said in a voice channel now: text for the screen, never stored. */
  async caption(pcm16k: Float32Array, language: string): Promise<string> {
    const a = this.o.account();
    if (!a) throw new TranscriptionError('no_account');
    if (!this.isOptedIn()) throw new TranscriptionError('not_opted_in');
    if (this.o.engine.status() !== 'ready') throw new TranscriptionError('engine_not_ready');
    if (pcm16k.length > MAX_SAMPLES) throw new TranscriptionError('too_long');
    if (this.busy || this.live || this.waiting > 0) throw new TranscriptionError('busy');
    const ctl = this.liveControl = new AbortController();
    const making = this.live = this.o.engine.transcribe(pcm16k, language, ctl.signal);
    try {
      const text = await making;
      if (this.o.account() !== a || ctl.signal.aborted) throw new TranscriptionError('cancelled');
      return text.trim();
    } catch (error) {
      throw error instanceof TranscriptionError ? error : new TranscriptionError(ctl.signal.aborted ? 'cancelled' : 'engine_failed');
    } finally { if (this.live === making) this.live = null; }
  }

  /** Captions are off: what is being made ends, and nobody else needing the model it leaves the memory. */
  endCaptions(): void {
    this.liveControl?.abort();
    if (!this.busy && this.waiting === 0) this.o.engine.rest?.();
  }

  /** Called when a voice message is deleted. */
  async onMessageDeleted(messageId: string): Promise<void> {
    const a = this.o.account();
    if (a) await this.o.store.remove(a, messageId);
  }

  /** Sign-out: stop work and delete this account's transcripts (the model itself is device-level and kept only if another account still opted in — callers decide). */
  async onSignOut(accountId: string): Promise<void> {
    this.cancel();
    await this.o.store.removeAccount(accountId);
  }
}
