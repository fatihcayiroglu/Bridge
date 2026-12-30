// client/js/core/e2ee/device.ts — one device of an encrypted conversation in a page: the WebAssembly module of
// bridge-e2ee (rust/bridge-e2ee-wasm) and the store that keeps its sealed rows.
//
// Every answer of the module carries the rows it changed. `ask` keeps them in one transaction BEFORE it gives the
// answer back, so that nothing the device returns is sent while the store still holds the state before it. When
// keeping fails, the module's memory runs ahead of the store: the device is opened again from what was kept, and
// the caller gets the failure, never the answer.
//
// Plain TypeScript that Node runs as it is (the module's own test in the Rust job imports this file).

import { wasiImports, type WasiHost } from './wasi.ts';

export type RowChange =
  | { kind: 'put'; table: 'mls' | 'records'; id: string; sealed: string | null }
  | { kind: 'entry'; of: string; position: number; sealed: string };

export interface DeviceId { user: string; device: string }

export interface Answer {
  ok: boolean;
  writes: RowChange[];
  error?: { kind: string; why: string };
  [field: string]: unknown;
}

export interface Command { op: string; [field: string]: unknown }

/** Where the rows lie: in a browser, IndexedDB (rows-store.ts). `keep` is one transaction. */
export interface RowStore {
  load(user: string): Promise<RowChange[]>;
  keep(user: string, writes: RowChange[]): Promise<void>;
}

/** What the module offers; a test gives one of its own. */
export interface E2eeCore { raw(command: Command): Answer }

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface Exports {
  memory: WebAssembly.Memory;
  input(len: number): number;
  call(): number;
  output(): number;
  output_len(): number;
  _initialize?: () => void;
}

export class E2eeModule implements E2eeCore {
  private readonly exports: Exports;

  /** `source` is the module's bytes or a compiled module. */
  static async load(source: BufferSource | WebAssembly.Module, host: WasiHost = {}): Promise<E2eeModule> {
    let exports: Exports | null = null;
    const memory = () => {
      if (!exports) throw new Error('the module is not there yet');
      return exports.memory;
    };
    const imports = { wasi_snapshot_preview1: wasiImports(memory, host) };
    const instance = source instanceof WebAssembly.Module
      ? await WebAssembly.instantiate(source, imports)
      : (await WebAssembly.instantiate(source, imports)).instance;
    exports = instance.exports as unknown as Exports;
    exports._initialize?.();
    return new E2eeModule(exports);
  }

  private constructor(exports: Exports) { this.exports = exports; }

  raw(command: Command): Answer {
    const text = encoder.encode(JSON.stringify(command));
    const ptr = this.exports.input(text.length);
    if (!ptr) return { ok: false, error: { kind: 'input', why: 'too large' }, writes: [] };
    new Uint8Array(this.exports.memory.buffer, ptr, text.length).set(text);
    this.exports.call();
    const out = new Uint8Array(this.exports.memory.buffer, this.exports.output(), this.exports.output_len());
    return JSON.parse(decoder.decode(out)) as Answer;
  }
}

export class E2eeError extends Error {
  readonly kind: string;
  readonly why: string;
  constructor(error: { kind: string; why: string }) {
    super(`encrypted conversations: ${error.kind}: ${error.why}`);
    this.kind = error.kind;
    this.why = error.why;
  }
}

const refusal = (answer: Answer) => new E2eeError(answer.error ?? { kind: 'unknown', why: 'refused' });

export class E2eeDevice {
  readonly core: E2eeCore;
  readonly store: RowStore;
  readonly user: string;
  private readonly key: string;
  device: DeviceId | null = null;

  /** `key` is the base64 of the 32 bytes that seal the rows (passkey-key.ts); it is not kept here longer than the device is open. */
  constructor(core: E2eeCore, store: RowStore, user: string, key: string) {
    this.core = core;
    this.store = store;
    this.user = user;
    this.key = key;
  }

  async open(): Promise<Answer> {
    const rows = await this.store.load(this.user);
    const answer = this.core.raw({ op: 'open', user: this.user, key: this.key, rows });
    if (!answer.ok) throw refusal(answer);
    await this.store.keep(this.user, answer.writes);
    this.device = answer.device as DeviceId;
    return answer;
  }

  /** The answer once its rows are kept. A refusal is thrown, after what it wrote on the way was kept too. */
  async ask(command: Command): Promise<Answer> {
    if (command.op === 'open') throw new Error('open with open()');
    const answer = this.core.raw(command);
    try {
      if (answer.writes.length) await this.store.keep(this.user, answer.writes);
    } catch (failed) {
      this.core.raw({ op: 'close' });
      this.device = null;
      await this.open();
      throw failed;
    }
    if (!answer.ok) throw refusal(answer);
    return answer;
  }

  close(): void {
    this.core.raw({ op: 'close' });
    this.device = null;
  }
}

/** Rows in memory only: tests, and the module's own test in the Rust job. */
export class MemoryRowStore implements RowStore {
  readonly rows = new Map<string, RowChange[]>();
  failNext = false;
  async load(user: string): Promise<RowChange[]> { return [...(this.rows.get(user) ?? [])]; }
  async keep(user: string, writes: RowChange[]): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('the store refused');
    }
    const list = this.rows.get(user) ?? [];
    list.push(...writes);
    this.rows.set(user, list);
  }
}
