/**
 * P8 native bridge calls: cancellation, time limits, typed errors, late results.
 *
 * STATUS: IMPLEMENTED_UNVERIFIED (docs/p7-p10-offline/P8-STATUS.md). No Capacitor
 * plugin, Electron IPC call or React Native module is routed through this yet.
 *
 * The problem it addresses: a call into native code (Keychain, SQLite, a Turbo
 * Module, Electron IPC) can outlive the screen, account session or component that
 * started it. Without a contract, a result that arrives late is either applied to
 * the wrong state or leaks the native resource it returned (a file handle, a
 * decrypted buffer, an open database).
 *
 * Contract:
 *   - The caller's `AbortSignal` and the time limit both abort the signal passed
 *     to the native call. Native code that honours it can stop early; code that
 *     cannot will still finish, and then:
 *   - a result that arrives after the operation settled is NEVER returned. It is
 *     handed to `releaseLate` so the caller can close or zero it.
 *   - Results are validated before use (`validate`): the bridge is a trust
 *     boundary between runtimes, and a malformed reply is an error, not data.
 *   - Errors are a closed set of codes. The native error's message is not copied
 *     into the thrown error (it can contain paths, account ids or key material);
 *     the original is kept on `cause` for a privacy-reviewed logger to redact.
 */

export type NativeErrorCode =
  | 'cancelled'
  | 'timeout'
  | 'unavailable'
  | 'permission_denied'
  | 'invalid_response'
  | 'native_failure';

/** Codes a native layer may report itself; anything else becomes `native_failure`. */
const NATIVE_REPORTABLE: readonly NativeErrorCode[] = ['unavailable', 'permission_denied'];

export class NativeOperationError extends Error {
  readonly cause?: unknown;
  constructor(readonly operation: string, readonly code: NativeErrorCode, cause?: unknown) {
    super(`Native operation "${operation}" failed: ${code}`);
    this.name = 'NativeOperationError';
    if (cause !== undefined) this.cause = cause;
  }
}

export interface NativeCallOptions<T> {
  /** Stable operation name for errors and metrics; never user data. */
  operation: string;
  timeoutMs: number;
  /** Cancels the operation (account switch, navigation, component teardown). */
  signal?: AbortSignal;
  /** Type guard for the native reply. */
  validate: (value: unknown) => value is T;
  /** Receives a reply that arrived after cancellation or timeout, for cleanup. */
  releaseLate?: (value: unknown) => void;
}

const OPERATION = /^[a-z][A-Za-z0-9._-]{0,63}$/;

function nativeCode(error: unknown): NativeErrorCode {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return NATIVE_REPORTABLE.includes(code as NativeErrorCode) ? (code as NativeErrorCode) : 'native_failure';
}

export async function runNativeOperation<T>(
  invoke: (signal: AbortSignal) => Promise<unknown>,
  options: NativeCallOptions<T>,
): Promise<T> {
  const { operation, timeoutMs, signal, validate, releaseLate } = options;
  if (typeof operation !== 'string' || !OPERATION.test(operation)) throw new TypeError('Invalid native operation name');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('Invalid native operation timeout');
  // Cancelled before it started: the native side is never entered.
  if (signal?.aborted) throw new NativeOperationError(operation, 'cancelled');

  const controller = new AbortController();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const interrupted = new Promise<never>((_resolve, reject) => {
    const stop = (code: 'cancelled' | 'timeout'): void => {
      controller.abort();
      reject(new NativeOperationError(operation, code));
    };
    timer = setTimeout(() => stop('timeout'), timeoutMs);
    onAbort = () => stop('cancelled');
    signal?.addEventListener('abort', onAbort, { once: true });
  });

  let call: Promise<unknown>;
  try {
    call = Promise.resolve(invoke(controller.signal));
  } catch (error) {
    // A bridge that throws synchronously (module missing, bad arguments).
    call = Promise.reject(error);
  }
  // A reply after settlement is cleanup work, never a result; a late rejection is dropped.
  call.then(
    (value) => { if (settled && releaseLate) { try { releaseLate(value); } catch { /* cleanup must not throw into the void */ } } },
    () => undefined,
  );

  try {
    const value = await Promise.race([call, interrupted]);
    if (!validate(value)) {
      // An unusable reply may still hold a native resource.
      if (releaseLate) { try { releaseLate(value); } catch { /* as above */ } }
      throw new NativeOperationError(operation, 'invalid_response');
    }
    return value;
  } catch (error) {
    if (error instanceof NativeOperationError) throw error;
    throw new NativeOperationError(operation, nativeCode(error), error);
  } finally {
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}
