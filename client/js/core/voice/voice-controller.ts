// client/js/core/voice/voice-controller.ts
//
// P8-07 — glue between the recorder, the durable send queue and the UI.
// No DOM and no Svelte: everything is injected, so the whole flow is unit-testable.
//
// What the user can do: start recording, cancel it (nothing is kept), or stop & send.
// "Send" puts the recording in the durable queue first; the queue uploads it now when
// online, or later when the connection returns. A failed upload stays visible with
// Retry / Discard. Sign-out deletes every pending recording.

import {
  MIN_RECORDING_MS, VoiceRecorder, VoiceRecorderError,
  type RecorderErrorCode, type VoiceRecording, type VoiceRecorderOptions,
} from './voice-recorder.ts';
import type { EnqueueTarget, PendingState, PendingVoice, VoiceSendQueue } from './voice-queue.ts';

export type UiPhase = 'idle' | 'requesting' | 'recording' | 'stopping';

/** What went wrong, in terms the UI can word. `sendFailed*` come from the queue. */
export type VoiceUiError =
  | RecorderErrorCode
  | 'no_channel'
  | 'queue_failed';

export interface PendingView {
  id: string;
  state: PendingState;
  durationSec: number;
  /** Stable reason for a failed/waiting record: forbidden, too_large, bad_format, auth, network, other. */
  reason: '' | 'forbidden' | 'too_large' | 'bad_format' | 'auth' | 'network' | 'other';
  channelId: string;
}

export interface VoiceUiState {
  supported: boolean;
  phase: UiPhase;
  elapsedMs: number;
  /** 0..1 live microphone level while recording. */
  level: number;
  error: VoiceUiError | '';
  pending: PendingView[];
}

export function reasonOf(record: Pick<PendingVoice, 'lastError' | 'state'>): PendingView['reason'] {
  const e = record.lastError ?? '';
  if (!e) return '';
  if (e === 'http_403' || e === 'http_404') return 'forbidden';
  if (e === 'http_413') return 'too_large';
  if (e === 'http_415' || e === 'http_400') return 'bad_format';
  if (e === 'http_401') return 'auth';
  if (e === 'network' || /^http_(408|425|429|5\d\d)$/.test(e)) return 'network';
  return 'other';
}

export interface VoiceControllerDeps {
  queue: VoiceSendQueue;
  isSupported(): boolean;
  /** Current channel to post into, or null when none/not a message channel. */
  target(): EnqueueTarget | null;
  /** Builds the recorder; the controller supplies the callbacks. */
  createRecorder(options: VoiceRecorderOptions): VoiceRecorder;
}

type Listener = (state: VoiceUiState) => void;

export class VoiceController {
  private state: VoiceUiState;
  private recorder: VoiceRecorder | null = null;
  private recordingTarget: EnqueueTarget | null = null;
  private readonly listeners = new Set<Listener>();
  private disposed = false;

  constructor(private readonly deps: VoiceControllerDeps) {
    this.state = { supported: deps.isSupported(), phase: 'idle', elapsedMs: 0, level: 0, error: '', pending: [] };
  }

  getState(): VoiceUiState { return this.state; }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    fn(this.state);
    return () => { this.listeners.delete(fn); };
  }

  private set(patch: Partial<VoiceUiState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l(this.state);
  }

  /** Re-reads the queue (called on every queue change). */
  async refreshPending(): Promise<void> {
    const rows = await this.deps.queue.list();
    this.set({
      pending: rows.map((r) => ({
        id: r.id, state: r.state, durationSec: r.durationSec, reason: reasonOf(r), channelId: r.channelId,
      })),
    });
  }

  async start(): Promise<void> {
    if (this.state.phase !== 'idle') return;
    const target = this.deps.target();
    if (!target) { this.set({ error: 'no_channel' }); return; }
    this.set({ error: '', phase: 'requesting', elapsedMs: 0, level: 0 });
    this.recordingTarget = target;
    const recorder = this.deps.createRecorder({
      onLevel: (level) => this.set({ level }),
      onTick: (elapsedMs) => this.set({ elapsedMs }),
      onAutoStop: (rec) => { void this.send(rec); },
      onAutoStopError: (err) => this.fail(err.code),
      onAbort: (err) => this.fail(err.code),
    });
    this.recorder = recorder;
    try {
      await recorder.start();
      // cancel() during the permission prompt rejects start(); only continue if still ours.
      if (this.recorder === recorder && this.getState().phase === 'requesting') this.set({ phase: 'recording' });
    } catch (err) {
      if (this.recorder !== recorder) return;       // cancelled by the user: no error to show
      this.recorder = null; this.recordingTarget = null;
      this.set({ phase: 'idle', error: err instanceof VoiceRecorderError ? err.code : 'failed' });
    }
  }

  /** Stops, then queues the recording for sending. */
  async stopAndSend(): Promise<void> {
    const recorder = this.recorder;
    if (!recorder || this.state.phase !== 'recording') return;
    this.set({ phase: 'stopping' });
    let recording: VoiceRecording;
    try { recording = await recorder.stop(); }
    catch (err) { this.fail(err instanceof VoiceRecorderError ? err.code : 'failed'); return; }
    await this.send(recording);
  }

  private async send(recording: VoiceRecording): Promise<void> {
    const target = this.recordingTarget;
    this.recorder = null; this.recordingTarget = null;
    if (!target) { this.set({ phase: 'idle', elapsedMs: 0, level: 0, error: 'no_channel' }); return; }
    try {
      await this.deps.queue.enqueue(recording, target);
      this.set({ phase: 'idle', elapsedMs: 0, level: 0, error: '' });
    } catch {
      this.set({ phase: 'idle', elapsedMs: 0, level: 0, error: 'queue_failed' });
    }
    await this.refreshPending();
  }

  private fail(code: RecorderErrorCode): void {
    this.recorder = null; this.recordingTarget = null;
    this.set({ phase: 'idle', elapsedMs: 0, level: 0, error: code });
  }

  /** Discards the in-progress recording. Nothing is stored or sent. */
  cancel(): void {
    const recorder = this.recorder;
    this.recorder = null; this.recordingTarget = null;
    recorder?.cancel();
    this.set({ phase: 'idle', elapsedMs: 0, level: 0, error: '' });
  }

  clearError(): void { if (this.state.error) this.set({ error: '' }); }

  async retry(id: string): Promise<void> { await this.deps.queue.retry(id); await this.refreshPending(); }
  async discard(id: string): Promise<void> { await this.deps.queue.discard(id); await this.refreshPending(); }
  async flush(): Promise<void> { await this.deps.queue.flush(); await this.refreshPending(); }

  /** Sign-out: stop recording without sending, and delete every pending recording. */
  async onSignOut(account?: string | null): Promise<void> {
    this.cancel();
    await this.deps.queue.purgeAll(account);
    await this.refreshPending();
  }

  dispose(): void {
    this.recorder?.cancel();
    this.recorder = null;
    this.disposed = true;
    this.listeners.clear();
  }
}

/** True when a tap this short would be discarded: lets the UI hint "hold longer". */
export const MIN_RECORDING_SECONDS = MIN_RECORDING_MS / 1000;
