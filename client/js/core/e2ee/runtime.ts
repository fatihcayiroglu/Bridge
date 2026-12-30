// client/js/core/e2ee/runtime.ts — encrypted conversations in this browser: whether they can be had here, the key
// from the person's passkey, the worker that holds the device, and the courier that carries what it says.
//
// Nothing opens by itself: the passkey is asked for only when the person presses the button, and a sign-out closes the
// device (its rows stay sealed in IndexedDB; the key was never kept). Panels follow one conversation each.

// The worker, the passkey and the server's routes are loaded only when the person opens the device, so a panel that
// shows a conversation costs nothing until then.
import { Courier, type CourierEvents, type DeviceDoor, type Line, type Post, type Standing, type Trouble, type Tone } from './courier.ts';
import type { DeviceKey } from './passkey-key.ts';
import type { DeviceId } from './device.ts';

export const E2EE_MODULE_URL = '/js/bridge-e2ee.wasm';

export type Phase =
  | { phase: 'unavailable'; reason: 'no-module' | 'unsupported' }
  | { phase: 'locked'; trouble: 'no-prf' | 'cancelled' | 'failed' | null }
  | { phase: 'opening' }
  | { phase: 'open'; device: DeviceId; code: string };

export interface Watcher {
  lines?(lines: Line[], tone: Tone): void;
  standing?(standing: Standing): void;
  failed?(nonce: string, why: string): void;
  plain?(text: string, nonce: string): void;
}

export interface WorkerDoor extends DeviceDoor {
  open(user: string, key: string): Promise<Record<string, unknown>>;
  terminate(): void;
}

export interface RuntimeDeps {
  /** Whether this server serves the module at all. */
  available(): Promise<boolean>;
  deviceKey(user: string): Promise<DeviceKey>;
  client(): Promise<WorkerDoor>;
  post(device: string): Promise<Post>;
  user(): string | null;
}

export function browserDeps(): RuntimeDeps {
  return {
    async available() {
      if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined' || typeof indexedDB === 'undefined') return false;
      try {
        const answer = await fetch(E2EE_MODULE_URL, { method: 'HEAD', credentials: 'same-origin', cache: 'no-cache' });
        return answer.ok;
      } catch {
        return false;
      }
    },
    deviceKey: async (user) => (await import('./passkey-key.ts')).deviceKey(user),
    client: async () => new (await import('./e2ee-client.ts')).E2eeClient(),
    post: async (device) => (await import('./post.ts')).serverPost(device),
    user: () => {
      const w = globalThis as unknown as { currentUser?: { id?: string; _id?: string } | null };
      return w.currentUser?.id ?? w.currentUser?._id ?? null;
    },
  };
}

export class SealedRuntime implements CourierEvents {
  private readonly deps: RuntimeDeps;
  private current: Phase = { phase: 'locked', trouble: null };
  private readonly phaseWatchers = new Set<(phase: Phase) => void>();
  private readonly troubleWatchers = new Set<(trouble: Trouble) => void>();
  private readonly watchers = new Map<string, Set<Watcher>>();
  private readonly direct = new Map<string, boolean>();
  private client: WorkerDoor | null = null;
  private checked: Promise<boolean> | null = null;
  private unlocking: Promise<Phase> | null = null;
  courier: Courier | null = null;

  constructor(deps: RuntimeDeps) { this.deps = deps; }

  get phase(): Phase { return this.current; }

  private set(phase: Phase): void {
    this.current = phase;
    for (const watch of this.phaseWatchers) watch(phase);
  }

  onPhase(watch: (phase: Phase) => void): () => void {
    this.phaseWatchers.add(watch);
    watch(this.current);
    return () => { this.phaseWatchers.delete(watch); };
  }

  onTrouble(watch: (trouble: Trouble) => void): () => void {
    this.troubleWatchers.add(watch);
    return () => { this.troubleWatchers.delete(watch); };
  }

  /** Whether encrypted conversations can be had in this browser at all; asks the server once. */
  async check(): Promise<Phase> {
    this.checked ??= this.deps.available();
    if (!await this.checked) this.set({ phase: 'unavailable', reason: 'no-module' });
    return this.current;
  }

  /** From what the person pressed: the passkey gives the key, the worker opens the device, the courier registers it. */
  unlock(): Promise<Phase> {
    // Two presses ask the passkey once.
    this.unlocking ??= this.open().finally(() => { this.unlocking = null; });
    return this.unlocking;
  }

  private async open(): Promise<Phase> {
    if (this.current.phase === 'open') return this.current;
    if ((await this.check()).phase === 'unavailable') return this.current;
    const user = this.deps.user();
    if (!user) return this.current;
    this.set({ phase: 'opening' });
    const key = await this.deps.deviceKey(user);
    if (!key.ok) {
      if (key.reason === 'unsupported') this.set({ phase: 'unavailable', reason: 'unsupported' });
      else this.set({ phase: 'locked', trouble: key.reason });
      return this.current;
    }
    let client: WorkerDoor | null = null;
    try {
      client = await this.deps.client();
      const opened = await client.open(user, key.key);
      const device = opened.device as DeviceId;
      this.client = client;
      this.courier = new Courier(client, await this.deps.post(device.device), device, this);
      for (const conversation of this.watchers.keys()) this.courier.know(conversation, this.direct.get(conversation) === true);
      await this.courier.register();
      this.set({ phase: 'open', device, code: String(opened.code) });
      for (const conversation of this.watchers.keys()) void this.courier.settle(conversation, 'quiet');
    } catch {
      client?.terminate();
      this.client = null;
      this.courier = null;
      this.set({ phase: 'locked', trouble: 'failed' });
    }
    return this.current;
  }

  /** Signed out: the device closes; what it kept stays sealed. */
  lock(): void {
    this.client?.terminate();
    this.client = null;
    this.courier = null;
    if (this.current.phase !== 'unavailable') this.set({ phase: 'locked', trouble: null });
  }

  /** A panel follows `conversation` while it is open; `direct` for a conversation of two. */
  watch(conversation: string, direct: boolean, watcher: Watcher): () => void {
    const set = this.watchers.get(conversation) ?? new Set<Watcher>();
    set.add(watcher);
    this.watchers.set(conversation, set);
    this.direct.set(conversation, direct);
    if (this.courier) {
      this.courier.know(conversation, direct);
      void this.courier.settle(conversation, 'quiet');
    }
    return () => {
      set.delete(watcher);
      if (!set.size) {
        this.watchers.delete(conversation);
        this.direct.delete(conversation);
      }
    };
  }

  /** The server said there is something new (socket `e2ee:log`). */
  arrived(conversation: string): void {
    if (this.courier && this.watchers.has(conversation)) void this.courier.settle(conversation, 'news');
  }

  private each(conversation: string, run: (watcher: Watcher) => void): void {
    for (const watcher of this.watchers.get(conversation) ?? []) run(watcher);
  }

  // CourierEvents
  lines(conversation: string, lines: Line[], tone: Tone): void { this.each(conversation, (w) => w.lines?.(lines, tone)); }
  standing(conversation: string, standing: Standing): void { this.each(conversation, (w) => w.standing?.(standing)); }
  failed(conversation: string, nonce: string, why: string): void { this.each(conversation, (w) => w.failed?.(nonce, why)); }
  plain(conversation: string, text: string, nonce: string): void { this.each(conversation, (w) => w.plain?.(text, nonce)); }
  trouble(kind: Trouble): void { for (const watch of this.troubleWatchers) watch(kind); }
}

let shared: SealedRuntime | null = null;

/** The one runtime of this page. */
export function sealedRuntime(): SealedRuntime {
  if (!shared) {
    const runtime = new SealedRuntime(browserDeps());
    // A sign-out closes the device on every page that has one, and so does an erasure of the account on this device,
    // before its rows are removed (local-first/account-erasure.ts), so that the worker writes none of them again.
    globalThis.document?.addEventListener('bridge:auth-logout', () => runtime.lock());
    globalThis.document?.addEventListener('bridge:local-account-erasing', () => runtime.lock());
    shared = runtime;
  }
  return shared;
}

/** Tests put their own in. */
export function setSealedRuntime(runtime: SealedRuntime | null): void { shared = runtime; }
