// P8 native bridge call contract. TEST_PREPARED_NOT_RUN at authoring time
// (docs/p7-p10-offline/DEFERRED-VALIDATION.md). The "native" side is a test double.
import { describe, expect, it, vi } from 'vitest';
import { NativeOperationError, runNativeOperation, type NativeCallOptions } from '../staging/bridge-core/platform/native-operation.ts';

const isString = (value: unknown): value is string => typeof value === 'string';
const options = (overrides: Partial<NativeCallOptions<string>> = {}): NativeCallOptions<string> => ({
  operation: 'keystore.unwrap', timeoutMs: 1_000, validate: isString, ...overrides,
});
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function failure(run: Promise<unknown>): Promise<NativeOperationError> {
  try { await run; } catch (error) { return error as NativeOperationError; }
  throw new Error('expected the native operation to fail');
}

describe('runNativeOperation', () => {
  it('returns a validated native reply and does not treat it as late', async () => {
    const releaseLate = vi.fn();
    await expect(runNativeOperation(async () => 'value', options({ releaseLate }))).resolves.toBe('value');
    await flush();
    expect(releaseLate).not.toHaveBeenCalled();
  });

  it('rejects a malformed reply and hands it to cleanup', async () => {
    const releaseLate = vi.fn();
    const error = await failure(runNativeOperation(async () => ({ handle: 7 }), options({ releaseLate })));
    expect(error).toBeInstanceOf(NativeOperationError);
    expect(error).toMatchObject({ code: 'invalid_response', operation: 'keystore.unwrap' });
    expect(releaseLate).toHaveBeenCalledWith({ handle: 7 });
  });

  it('does not enter native code when already cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const invoke = vi.fn(async () => 'value');
    expect(await failure(runNativeOperation(invoke, options({ signal: controller.signal })))).toMatchObject({ code: 'cancelled' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('cancellation aborts the native signal; the late reply is released, never returned', async () => {
    const controller = new AbortController();
    const releaseLate = vi.fn();
    let nativeSignal: AbortSignal | undefined;
    let resolveNative: (value: unknown) => void = () => undefined;
    const run = runNativeOperation((signal) => {
      nativeSignal = signal;
      return new Promise((resolve) => { resolveNative = resolve; });
    }, options({ signal: controller.signal, releaseLate }));

    controller.abort();
    expect(await failure(run)).toMatchObject({ code: 'cancelled' });
    expect(nativeSignal?.aborted).toBe(true);

    resolveNative('decrypted-buffer');
    await flush();
    expect(releaseLate).toHaveBeenCalledTimes(1);
    expect(releaseLate).toHaveBeenCalledWith('decrypted-buffer');
  });

  it('times out, aborts the native signal and ignores a late rejection', async () => {
    let nativeSignal: AbortSignal | undefined;
    let rejectNative: (error: Error) => void = () => undefined;
    const run = runNativeOperation((signal) => {
      nativeSignal = signal;
      return new Promise((_resolve, reject) => { rejectNative = reject; });
    }, options({ timeoutMs: 10 }));
    expect(await failure(run)).toMatchObject({ code: 'timeout' });
    expect(nativeSignal?.aborted).toBe(true);
    rejectNative(new Error('late native failure'));
    await flush(); // must not surface as an unhandled rejection
  });

  it('a throwing cleanup handler does not break the operation', async () => {
    const releaseLate = vi.fn(() => { throw new Error('cleanup failed'); });
    expect(await failure(runNativeOperation(async () => 42, options({ releaseLate })))).toMatchObject({ code: 'invalid_response' });

    const controller = new AbortController();
    let resolveNative: (value: unknown) => void = () => undefined;
    const run = runNativeOperation(() => new Promise((resolve) => { resolveNative = resolve; }), options({ signal: controller.signal, releaseLate }));
    controller.abort();
    await failure(run);
    resolveNative('late');
    await flush();
    expect(releaseLate).toHaveBeenCalledTimes(2);
  });

  it('maps native errors to a closed code set and keeps the message out of the thrown error', async () => {
    const denied = Object.assign(new Error('user alice@example.com denied keychain access'), { code: 'permission_denied' });
    const deniedError = await failure(runNativeOperation(async () => { throw denied; }, options()));
    expect(deniedError).toMatchObject({ code: 'permission_denied', cause: denied });
    expect(deniedError.message).toBe('Native operation "keystore.unwrap" failed: permission_denied');

    const unavailable = await failure(runNativeOperation(async () => { throw { code: 'unavailable' }; }, options()));
    expect(unavailable.code).toBe('unavailable');

    for (const thrown of [new Error('boom'), { code: 'cancelled' }, { code: 42 }, 'text', null]) {
      const error = await failure(runNativeOperation(async () => { throw thrown; }, options()));
      expect(error.code).toBe('native_failure');
      expect(error.message).not.toContain('boom');
    }
  });

  it('treats a synchronously throwing bridge as a native failure', async () => {
    const error = await failure(runNativeOperation(() => { throw new Error('module not linked'); }, options()));
    expect(error.code).toBe('native_failure');
  });

  it('stops listening to the caller signal once settled', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    await runNativeOperation(async () => 'value', options({ signal: controller.signal }));
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    controller.abort(); // after settlement: no effect, no unhandled rejection
    await flush();
  });

  it.each([
    [{ operation: '' }, 'Invalid native operation name'],
    [{ operation: 'Has Space' }, 'Invalid native operation name'],
    [{ timeoutMs: 0 }, 'Invalid native operation timeout'],
    [{ timeoutMs: Number.NaN }, 'Invalid native operation timeout'],
  ])('rejects invalid options %p', async (overrides, message) => {
    await expect(runNativeOperation(async () => 'value', options(overrides))).rejects.toThrow(message);
  });
});
