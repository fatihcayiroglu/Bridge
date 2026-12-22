// P9: W3C trace context in the request-id middleware, behind BRIDGE_TRACE_CONTEXT.
// TEST_PREPARED_NOT_RUN at authoring time (docs/p7-p10-offline/DEFERRED-VALIDATION.md).
process.env.NODE_ENV = 'test';

import express from 'express';
import request from 'supertest';
import { requestIdMiddleware, traceContextEnabled } from '../middleware/requestId';
import { currentRequestContext, requestContextMixin } from '../lib/requestContext';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN = '00f067aa0ba902b7';
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$/;

function app() {
  const server = express();
  server.use(requestIdMiddleware);
  server.get('/probe', (_req, res) => {
    res.json({ trace: currentRequestContext()?.trace ?? null, log: requestContextMixin() });
  });
  return server;
}

beforeEach(() => { delete process.env.BRIDGE_TRACE_CONTEXT; });
afterAll(() => { delete process.env.BRIDGE_TRACE_CONTEXT; });

describe('flag', () => {
  it('is on only for the exact value "1"', () => {
    expect(traceContextEnabled({})).toBe(false);
    expect(traceContextEnabled({ BRIDGE_TRACE_CONTEXT: 'true' })).toBe(false);
    expect(traceContextEnabled({ BRIDGE_TRACE_CONTEXT: '1' })).toBe(true);
  });
});

describe('off (default): nothing changes', () => {
  it('writes no traceparent header, keeps X-Request-Id, and adds no trace fields to log lines', async () => {
    const res = await request(app()).get('/probe').set('traceparent', `00-${TRACE}-${SPAN}-01`);
    expect(res.headers.traceparent).toBeUndefined();
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f]{32}$/);
    expect(res.body.trace).toBeNull();
    expect(Object.keys(res.body.log)).toEqual(['requestId']);
  });
});

describe('on', () => {
  beforeEach(() => { process.env.BRIDGE_TRACE_CONTEXT = '1'; });

  it('starts a new, unsampled trace when the caller sent none; X-Request-Id is unaffected', async () => {
    const res = await request(app()).get('/probe');
    const match = TRACEPARENT.exec(res.headers.traceparent);
    expect(match).not.toBeNull();
    expect(res.headers.traceparent.endsWith('-00')).toBe(true);
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f]{32}$/);
    expect(res.body.trace).toMatchObject({ traceId: match?.[1], spanId: match?.[2], sampled: false });
    expect(res.body.trace.parentSpanId).toBeUndefined();
  });

  it('adopts a well-formed inbound trace id with a new span, and does not trust its sampling flag', async () => {
    const res = await request(app()).get('/probe').set('traceparent', `00-${TRACE}-${SPAN}-01`);
    const match = TRACEPARENT.exec(res.headers.traceparent);
    expect(match?.[1]).toBe(TRACE);
    expect(match?.[2]).not.toBe(SPAN);
    expect(res.headers.traceparent.endsWith('-00')).toBe(true);
    expect(res.body.trace).toMatchObject({ traceId: TRACE, parentSpanId: SPAN, sampled: false });
  });

  it.each(['garbage', `00-${TRACE.toUpperCase()}-${SPAN}-01`, `00-${'0'.repeat(32)}-${SPAN}-01`, `ff-${TRACE}-${SPAN}-01`])(
    'ignores the malformed header %p without failing the request',
    async (header) => {
      const res = await request(app()).get('/probe').set('traceparent', header);
      expect(res.status).toBe(200);
      expect(TRACEPARENT.exec(res.headers.traceparent)?.[1]).not.toBe(TRACE);
      expect(res.body.trace.parentSpanId).toBeUndefined();
    },
  );

  it('adds traceId and spanId to every log line of the request', async () => {
    const res = await request(app()).get('/probe');
    const match = TRACEPARENT.exec(res.headers.traceparent);
    expect(res.body.log).toEqual({ requestId: res.headers['x-request-id'], traceId: match?.[1], spanId: match?.[2] });
  });

  it('gives concurrent requests different traces', async () => {
    const server = app();
    const [a, b] = await Promise.all([request(server).get('/probe'), request(server).get('/probe')]);
    expect(a.body.trace.traceId).not.toBe(b.body.trace.traceId);
  });
});
