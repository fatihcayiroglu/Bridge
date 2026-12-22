// P9 W3C trace context. TEST_PREPARED_NOT_RUN at authoring time
// (docs/p7-p10-offline/DEFERRED-VALIDATION.md).
import {
  adoptTraceContext,
  childTraceContext,
  formatTraceparent,
  newTraceContext,
  parseTraceparent,
} from '../lib/traceContext';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN = '00f067aa0ba902b7';

describe('parseTraceparent', () => {
  it('parses a version-00 header and its sampled flag', () => {
    expect(parseTraceparent(`00-${TRACE}-${SPAN}-01`)).toEqual({ traceId: TRACE, spanId: SPAN, sampled: true });
    expect(parseTraceparent(`00-${TRACE}-${SPAN}-00`)).toEqual({ traceId: TRACE, spanId: SPAN, sampled: false });
    // Only bit 0 is the sampled flag.
    expect(parseTraceparent(`00-${TRACE}-${SPAN}-02`)).toMatchObject({ sampled: false });
    expect(parseTraceparent(`00-${TRACE}-${SPAN}-03`)).toMatchObject({ sampled: true });
  });

  it.each([
    undefined,
    null,
    42,
    [`00-${TRACE}-${SPAN}-01`],
    '',
    `01-${TRACE}-${SPAN}-01`,
    `ff-${TRACE}-${SPAN}-01`,
    `00-${TRACE.toUpperCase()}-${SPAN}-01`,
    `00-${TRACE.slice(1)}-${SPAN}-01`,
    `00-${TRACE}-${SPAN}0-01`,
    `00-${'0'.repeat(32)}-${SPAN}-01`,
    `00-${TRACE}-${'0'.repeat(16)}-01`,
    ` 00-${TRACE}-${SPAN}-01`,
    `00-${TRACE}-${SPAN}-01\r\nx-injected: 1`,
    `00-${TRACE}-${SPAN}-01-extra`,
  ])('rejects %p', (header) => {
    expect(parseTraceparent(header)).toBeNull();
  });
});

describe('formatTraceparent', () => {
  it('round-trips with parseTraceparent', () => {
    const header = formatTraceparent({ traceId: TRACE, spanId: SPAN, sampled: true });
    expect(header).toBe(`00-${TRACE}-${SPAN}-01`);
    expect(parseTraceparent(header)).toEqual({ traceId: TRACE, spanId: SPAN, sampled: true });
    expect(formatTraceparent({ traceId: TRACE, spanId: SPAN, sampled: false })).toBe(`00-${TRACE}-${SPAN}-00`);
  });

  it('refuses identifiers that would produce an invalid header', () => {
    expect(() => formatTraceparent({ traceId: 'short', spanId: SPAN, sampled: false })).toThrow('Invalid trace id');
    expect(() => formatTraceparent({ traceId: '0'.repeat(32), spanId: SPAN, sampled: false })).toThrow('Invalid trace id');
    expect(() => formatTraceparent({ traceId: TRACE, spanId: 'short', sampled: false })).toThrow('Invalid span id');
    expect(() => formatTraceparent({ traceId: TRACE, spanId: '0'.repeat(16), sampled: false })).toThrow('Invalid span id');
  });
});

describe('trace context creation', () => {
  it('creates random, well-formed, unsampled contexts by default', () => {
    const a = newTraceContext();
    const b = newTraceContext();
    expect(a.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(a.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(a.sampled).toBe(false);
    expect(a.parentSpanId).toBeUndefined();
    expect(a.traceId).not.toBe(b.traceId);
    expect(newTraceContext(true).sampled).toBe(true);
  });

  it('a child keeps the trace, gets a new span and records its parent', () => {
    const parent = newTraceContext(true);
    const child = childTraceContext(parent);
    expect(child.traceId).toBe(parent.traceId);
    expect(child.spanId).not.toBe(parent.spanId);
    expect(child.parentSpanId).toBe(parent.spanId);
    expect(child.sampled).toBe(true);
  });
});

describe('adoptTraceContext', () => {
  it('adopts a valid inbound trace with a new span for this hop', () => {
    const adopted = adoptTraceContext(`00-${TRACE}-${SPAN}-01`);
    expect(adopted.traceId).toBe(TRACE);
    expect(adopted.parentSpanId).toBe(SPAN);
    expect(adopted.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(adopted.spanId).not.toBe(SPAN);
  });

  it('does not let an untrusted caller force sampling', () => {
    expect(adoptTraceContext(`00-${TRACE}-${SPAN}-01`).sampled).toBe(false);
    expect(adoptTraceContext(`00-${TRACE}-${SPAN}-01`, { trustInboundSampling: true }).sampled).toBe(true);
    expect(adoptTraceContext(`00-${TRACE}-${SPAN}-00`, { trustInboundSampling: true }).sampled).toBe(false);
  });

  it('starts a new unsampled trace when the header is missing or malformed', () => {
    for (const header of [undefined, 'garbage', `00-${TRACE}-${SPAN}`]) {
      const context = adoptTraceContext(header, { trustInboundSampling: true });
      expect(context.traceId).not.toBe(TRACE);
      expect(context.parentSpanId).toBeUndefined();
      expect(context.sampled).toBe(false);
    }
  });
});

describe('outboundTraceHeaders: the privacy boundary', () => {
  // Imported here to keep the round-1 import block untouched.
  const { outboundTraceHeaders } = jest.requireActual<typeof import('../lib/traceContext')>('../lib/traceContext');
  const current = { traceId: TRACE, spanId: SPAN, sampled: true };

  it('never sends a trace header to an external destination', () => {
    expect(outboundTraceHeaders(current, 'external')).toEqual({});
  });

  it('fails closed on an unknown destination value', () => {
    expect(outboundTraceHeaders(current, 'partner' as never)).toEqual({});
    expect(outboundTraceHeaders(current, undefined as never)).toEqual({});
  });

  it('sends nothing when tracing is off (no current trace)', () => {
    expect(outboundTraceHeaders(undefined, 'internal')).toEqual({});
  });

  it('internal: sends a child span of the same trace, never this hop\'s own span id', () => {
    const headers = outboundTraceHeaders(current, 'internal');
    expect(Object.keys(headers)).toEqual(['traceparent']);
    const parsed = parseTraceparent(headers.traceparent);
    expect(parsed).toMatchObject({ traceId: TRACE, sampled: true });
    expect(parsed?.spanId).not.toBe(SPAN);
  });

  it('each outbound call gets its own span', () => {
    const a = outboundTraceHeaders(current, 'internal').traceparent;
    const b = outboundTraceHeaders(current, 'internal').traceparent;
    expect(a).not.toBe(b);
  });
});
