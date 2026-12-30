// client/js/core/e2ee/wasi.ts — the six WASI calls the encrypted-conversations module makes
// (rust/bridge-e2ee-wasm), and nothing else: secure randomness, the clock, an empty environment, and
// writing to stderr (a panic message, which names a rule and never what was said). No files, no network:
// anything else the module asked for would fail to link.
//
// Plain TypeScript that Node runs as it is (the module's own test in the Rust job imports this file).

const ERRNO_SUCCESS = 0;
const ERRNO_BADF = 8;
const ERRNO_INVAL = 28;
const CLOCK_REALTIME = 0;
const CLOCK_MONOTONIC = 1;
/** getRandomValues gives at most this many bytes at a time. */
const RANDOM_CHUNK = 65536;

export class WasiExit extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`the module stopped (${code})`);
    this.code = code;
  }
}

export interface WasiHost {
  /** Told what the module wrote to stdout or stderr. */
  onError?: (text: string) => void;
  crypto?: Pick<Crypto, 'getRandomValues'>;
  now?: () => number;
  monotonic?: () => number;
}

export type WasiImports = Record<string, (...args: number[]) => number>;

/** `memory()` gives the module's memory once it is instantiated. */
export function wasiImports(memory: () => WebAssembly.Memory, host: WasiHost = {}): WasiImports {
  const rng = host.crypto ?? globalThis.crypto;
  if (!rng || typeof rng.getRandomValues !== 'function') throw new Error('no secure randomness here');
  const now = host.now ?? (() => Date.now());
  const monotonic = host.monotonic ?? (() => performance.now());
  const onError = host.onError ?? (() => {});
  const view = () => new DataView(memory().buffer);
  const bytes = (ptr: number, len: number) => new Uint8Array(memory().buffer, ptr, len);
  return {
    random_get(ptr, len) {
      for (let at = 0; at < len; at += RANDOM_CHUNK) rng.getRandomValues(bytes(ptr + at, Math.min(RANDOM_CHUNK, len - at)));
      return ERRNO_SUCCESS;
    },
    clock_time_get(id, _precision, out) {
      let ns: bigint;
      if (id === CLOCK_REALTIME) ns = BigInt(Math.round(now())) * 1_000_000n;
      else if (id === CLOCK_MONOTONIC) ns = BigInt(Math.round(monotonic() * 1_000_000));
      else return ERRNO_INVAL;
      view().setBigUint64(out, ns, true);
      return ERRNO_SUCCESS;
    },
    environ_sizes_get(count, size) {
      view().setUint32(count, 0, true);
      view().setUint32(size, 0, true);
      return ERRNO_SUCCESS;
    },
    environ_get() { return ERRNO_SUCCESS; },
    fd_write(fd, iovs, iovsLen, written) {
      if (fd !== 1 && fd !== 2) return ERRNO_BADF;
      const v = view();
      let total = 0;
      let text = '';
      const decoder = new TextDecoder();
      for (let i = 0; i < iovsLen; i += 1) {
        const ptr = v.getUint32(iovs + i * 8, true);
        const len = v.getUint32(iovs + i * 8 + 4, true);
        text += decoder.decode(bytes(ptr, len));
        total += len;
      }
      if (text) onError(text);
      v.setUint32(written, total, true);
      return ERRNO_SUCCESS;
    },
    proc_exit(code) { throw new WasiExit(code); },
  };
}
