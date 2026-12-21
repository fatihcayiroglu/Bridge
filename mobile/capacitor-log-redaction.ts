// mobile/capacitor-log-redaction.ts
//
// P7 log privacy (Debug builds). When Capacitor logging is on (Debug builds; see
// docs/P7_IOS_LOG_PRIVACY_AUDIT_20261107.md §3), Capacitor's native-bridge.js echoes every
// plugin call and result to the WebView console:
//   - logToNative(call)     → console.dir(call): the call OPTIONS (e.g. plaintext sent to encrypt,
//                             a navigation preference key and value)
//   - logFromNative(result) → console.dir(JSON.stringify(result.data)) on success (decrypted
//                             history, stored navigation preferences), console.error(result.error)
//                             on failure.
// On Android every console message reaches logcat; on iOS the console.error goes to the native
// log and the rest to the Web Inspector. native-bridge.js looks these two functions up on
// window.Capacitor at call time, so replacing them here takes effect for every later call.
//
// The replacements keep the diagnostics that matter (plugin, method, callback id, ok/failed and
// a well-formed error code) and drop options, results and error messages. Nothing else changes:
// calls, results and errors still reach the app unchanged.

type Out = Pick<Console, 'debug' | 'warn'>;
interface CapLike { logToNative?: unknown; logFromNative?: unknown; __bridgeRedactedEcho?: boolean }

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const CALLBACK = /^[A-Za-z0-9_.-]{1,32}$/;
const CODE = /^[A-Za-z0-9_.-]{1,64}$/;

const field = (v: unknown, re: RegExp, fallback: string): string => (typeof v === 'string' && re.test(v) ? v : typeof v === 'number' && Number.isFinite(v) && re === CALLBACK ? String(v) : fallback);

/** One line describing a call or result: names, ids and code only. */
export function describeCapacitorEcho(kind: 'native' | 'result', msg: unknown): string {
  const m = (msg && typeof msg === 'object' ? msg : {}) as Record<string, unknown>;
  const head = `[cap] ${kind} ${field(m.pluginId, NAME, '?')}.${field(m.methodName, NAME, '?')} (#${field(m.callbackId, CALLBACK, '?')})`;
  if (kind === 'native') return head;
  if (m.success === false) {
    const err = (m.error && typeof m.error === 'object' ? m.error : {}) as Record<string, unknown>;
    return `${head} failed code=${field(err.code, CODE, 'none')}`;
  }
  return `${head} ok`;
}

/** Replaces Capacitor's payload-echoing loggers. Returns true when installed. Idempotent. */
export function installRedactedCapacitorEcho(cap: unknown, out: Out = console): boolean {
  if (!cap || typeof cap !== 'object') return false;
  const c = cap as CapLike;
  if (c.__bridgeRedactedEcho) return true;
  c.logToNative = (call: unknown) => { out.debug(describeCapacitorEcho('native', call)); };
  c.logFromNative = (result: unknown) => {
    const line = describeCapacitorEcho('result', result);
    if (result && typeof result === 'object' && (result as { success?: unknown }).success === false) out.warn(line);
    else out.debug(line);
  };
  Object.defineProperty(c, '__bridgeRedactedEcho', { value: true });
  return true;
}
