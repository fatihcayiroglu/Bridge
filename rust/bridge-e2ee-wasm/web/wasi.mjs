// The six WASI calls the encrypted-conversations module makes, and nothing else: secure randomness,
// the clock, an empty environment, and writing to stderr (a panic message, which names a rule and
// never what was said). No files, no network. Anything else it asked for would fail to link.

const ERRNO_SUCCESS = 0;
const ERRNO_BADF = 8;
const ERRNO_INVAL = 28;
const CLOCK_REALTIME = 0;
const CLOCK_MONOTONIC = 1;

export class Exit extends Error {
  constructor(code) { super(`the module stopped (${code})`); this.code = code; }
}

/** `memory()` gives the module's memory once it is instantiated. */
export function wasiImports(memory, { onError = () => {}, crypto: rng = globalThis.crypto, now = () => Date.now(), monotonic = () => performance.now() } = {}) {
  if (!rng || typeof rng.getRandomValues !== 'function') throw new Error('no secure randomness here');
  const view = () => new DataView(memory().buffer);
  const bytes = (ptr, len) => new Uint8Array(memory().buffer, ptr, len);
  return {
    random_get(ptr, len) {
      // getRandomValues gives at most 65536 bytes at a time.
      for (let at = 0; at < len; at += 65536) rng.getRandomValues(bytes(ptr + at, Math.min(65536, len - at)));
      return ERRNO_SUCCESS;
    },
    clock_time_get(id, _precision, out) {
      let ns;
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
      let total = 0; let text = '';
      for (let i = 0; i < iovsLen; i += 1) {
        const ptr = v.getUint32(iovs + i * 8, true);
        const len = v.getUint32(iovs + i * 8 + 4, true);
        text += new TextDecoder().decode(bytes(ptr, len));
        total += len;
      }
      if (text) onError(text);
      v.setUint32(written, total, true);
      return ERRNO_SUCCESS;
    },
    proc_exit(code) { throw new Exit(code); },
  };
}
