// Bounded drain contract for early refusals (`lib/httpRequestDrain.ts`).
//
// The 5 s time bound alone is not enough in resource terms: a client can hold a
// connection for the full window while sending at line rate, so every refused
// request costs up to 5 s of bandwidth. `maxBytes` caps that work; these tests
// pin the cap, the single-shot continuation and the abort cleanup. They are not
// a production media or load result.
import { PassThrough } from 'stream';
import type { Request } from 'express';
import { afterDiscardingBody } from '../lib/httpRequestDrain';

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function fakeRequest(): { req: Request; stream: PassThrough } {
  const stream = new PassThrough();
  const req = stream as unknown as Request & { complete: boolean };
  Object.defineProperty(req, 'complete', { value: false, writable: true, configurable: true });
  return { req, stream };
}

afterEach(() => {
  jest.useRealTimers();
});

describe('afterDiscardingBody: bounds and cleanup', () => {
  it('runs the continuation once after the body ends', async () => {
    const { req, stream } = fakeRequest();
    const continuation = jest.fn();
    afterDiscardingBody(req, continuation);
    await tick();
    expect(continuation).not.toHaveBeenCalled();
    stream.end(Buffer.from('body'));
    await tick();
    expect(continuation).toHaveBeenCalledTimes(1);
  });

  it('answers immediately when the body was already consumed', () => {
    const { req, stream } = fakeRequest();
    Object.defineProperty(req, 'complete', { value: true });
    const continuation = jest.fn();
    afterDiscardingBody(req, continuation, { maxBytes: 1 });
    expect(continuation).toHaveBeenCalledTimes(1);
    expect(stream.listenerCount('end')).toBe(0);
  });

  it('stops at maxBytes, runs the continuation once and destroys the request', async () => {
    const { req, stream } = fakeRequest();
    const continuation = jest.fn();
    afterDiscardingBody(req, continuation, { maxBytes: 8 });

    stream.write(Buffer.alloc(6, 1));
    await tick();
    expect(continuation).not.toHaveBeenCalled();
    stream.write(Buffer.alloc(6, 1)); // 12 > 8
    await tick();
    expect(continuation).toHaveBeenCalledTimes(1);
    expect(req.destroyed).toBe(true);

    // Late data must not run the continuation again.
    stream.write(Buffer.alloc(4, 1));
    await tick();
    expect(continuation).toHaveBeenCalledTimes(1);
  });

  it('counts exactly up to the bound: a body equal to maxBytes is not cut off', async () => {
    const { req, stream } = fakeRequest();
    const continuation = jest.fn();
    afterDiscardingBody(req, continuation, { maxBytes: 10 });
    stream.write(Buffer.alloc(10, 1));
    await tick();
    // Exactly at the bound is still "within": no refusal-triggered destroy.
    expect(continuation).not.toHaveBeenCalled();
    stream.end();
    await tick();
    expect(continuation).toHaveBeenCalledTimes(1);
  });

  it('cleans up when the client disconnects instead of ending', async () => {
    const { req, stream } = fakeRequest();
    const continuation = jest.fn();
    afterDiscardingBody(req, continuation, { maxBytes: 1024 });
    stream.destroy();
    await tick();
    expect(continuation).toHaveBeenCalledTimes(1);
    // No dangling data listener on the dead request.
    expect(stream.listenerCount('data')).toBe(0);
  });

  it('gives up after the time bound so a stalled client cannot hold the answer', () => {
    jest.useFakeTimers();
    const { req } = fakeRequest();
    const continuation = jest.fn();
    afterDiscardingBody(req, continuation);
    jest.advanceTimersByTime(4_999);
    expect(continuation).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(continuation).toHaveBeenCalledTimes(1);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects an invalid byte bound %p', (maxBytes) => {
    const { req } = fakeRequest();
    expect(() => afterDiscardingBody(req, jest.fn(), { maxBytes })).toThrow('Invalid drain byte bound');
  });

  it('keeps the unbounded behaviour when maxBytes is omitted', async () => {
    const { req, stream } = fakeRequest();
    const continuation = jest.fn();
    afterDiscardingBody(req, continuation);
    // Well past any cap the route would set: still only ends on end.
    stream.write(Buffer.alloc(64 * 1024, 1));
    await tick();
    expect(continuation).not.toHaveBeenCalled();
    expect(req.destroyed).toBe(false);
    stream.end();
    await tick();
    expect(continuation).toHaveBeenCalledTimes(1);
  });
});
