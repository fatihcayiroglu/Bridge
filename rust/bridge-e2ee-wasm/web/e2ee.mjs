// The encrypted-conversations module of bridge-e2ee in a page: JSON in, JSON out (src/lib.rs).
// `ask` writes the rows an answer changed with `keep` before it gives the answer back; when that
// fails the device is opened again from what was kept, and the answer is not given.

import { wasiImports } from './wasi.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class E2eeModule {
  /** `source` is the module's bytes or a compiled WebAssembly.Module. */
  static async load(source, options = {}) {
    let instance = null;
    const memory = () => instance.exports.memory;
    const imports = { wasi_snapshot_preview1: wasiImports(memory, options) };
    const result = source instanceof WebAssembly.Module
      ? await WebAssembly.instantiate(source, imports)
      : (await WebAssembly.instantiate(source, imports)).instance;
    instance = result instanceof WebAssembly.Instance ? result : result.instance;
    instance.exports._initialize?.();
    return new E2eeModule(instance);
  }

  constructor(instance) { this.exports = instance.exports; }

  /** One command, as the module answers it. */
  raw(command) {
    const text = encoder.encode(JSON.stringify(command));
    const ptr = this.exports.input(text.length);
    if (!ptr) return { ok: false, error: { kind: 'input', why: 'too large' }, writes: [] };
    new Uint8Array(this.exports.memory.buffer, ptr, text.length).set(text);
    this.exports.call();
    const out = new Uint8Array(this.exports.memory.buffer, this.exports.output(), this.exports.output_len());
    return JSON.parse(decoder.decode(out));
  }
}

export class E2eeError extends Error {
  constructor(error) { super(`encrypted conversations: ${error.kind}: ${error.why}`); this.kind = error.kind; this.why = error.why; }
}

/**
 * One device: the module, and the store that keeps its rows. `store` has
 * `load(user) -> rows` and `keep(user, writes)` (one transaction).
 */
export class E2eeDevice {
  constructor(module, store, user, key) {
    this.module = module; this.store = store; this.user = user; this.key = key; this.device = null;
  }

  async open() {
    const rows = await this.store.load(this.user);
    const answer = this.module.raw({ op: 'open', user: this.user, key: this.key, rows });
    if (!answer.ok) throw new E2eeError(answer.error);
    await this.store.keep(this.user, answer.writes);
    this.device = answer.device;
    return answer;
  }

  /** The answer once its rows are kept. A refusal is thrown, after what it wrote was kept too. */
  async ask(command) {
    const answer = this.module.raw(command);
    try {
      if (answer.writes.length) await this.store.keep(this.user, answer.writes);
    } catch (failed) {
      // What is in memory now runs ahead of what is kept: start again from what is kept.
      this.module.raw({ op: 'close' });
      await this.open();
      throw failed;
    }
    if (!answer.ok) throw new E2eeError(answer.error);
    return answer;
  }

  close() { this.module.raw({ op: 'close' }); this.device = null; }
}

/** A store for tests and for a page without IndexedDB: in memory only. */
export class MemoryStore {
  constructor() { this.rows = new Map(); this.failNext = false; }
  async load(user) { return [...(this.rows.get(user) ?? [])]; }
  async keep(user, writes) {
    if (this.failNext) { this.failNext = false; throw new Error('the store refused'); }
    const list = this.rows.get(user) ?? [];
    list.push(...writes);
    this.rows.set(user, list);
  }
}
