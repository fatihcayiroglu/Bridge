/**
 * P9 trace correlation: W3C Trace Context (`traceparent`, version 00).
 *
 * STATUS: IMPLEMENTED_UNVERIFIED (docs/p7-p10-offline/P9-STATUS.md). Used by
 * `middleware/requestId.ts` only when `BRIDGE_TRACE_CONTEXT=1`; off by default,
 * and the existing `X-Request-Id` correlation is unchanged either way. Nothing
 * propagates the header on OUTBOUND calls yet.
 *
 * Why it exists: `requestContext.ts` correlates one process. Across regions and
 * services a request needs an identifier that every hop can parse, plus a parent
 * span so hops can be ordered.
 *
 * Privacy and safety rules (same reasoning as `adoptRequestId`):
 *   - An inbound header is untrusted input. It is adopted only when it matches the
 *     strict grammar; anything else is ignored and a new trace starts. Tracing is
 *     not a security boundary, so a bad header never fails a request.
 *   - `tracestate` is never parsed, stored or forwarded: it is vendor-defined
 *     free text and could carry identifiers across a trust boundary.
 *   - Identifiers are random. They carry no user, account, region or time data.
 */
import crypto from 'crypto';

export interface TraceContext {
  /** 32 lowercase hex characters, never all zero. */
  traceId: string;
  /** 16 lowercase hex characters, never all zero: this hop's span. */
  spanId: string;
  /** Span of the caller when the trace was adopted from an inbound header. */
  parentSpanId?: string;
  sampled: boolean;
}

export const TRACEPARENT_HEADER = 'traceparent';

const TRACEPARENT_V00 = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE_ID = '0'.repeat(32);
const ZERO_SPAN_ID = '0'.repeat(16);

function randomHex(bytes: number, zero: string): string {
  // An all-zero identifier is invalid in the specification; retry rather than emit it.
  for (;;) {
    const value = crypto.randomBytes(bytes).toString('hex');
    if (value !== zero) return value;
  }
}

/**
 * Parses a version-00 `traceparent` value. Returns null for anything else:
 * a repeated header (array), another version, uppercase hex, wrong lengths,
 * all-zero identifiers or surrounding whitespace.
 */
export function parseTraceparent(header: unknown): { traceId: string; spanId: string; sampled: boolean } | null {
  if (typeof header !== 'string') return null;
  const match = TRACEPARENT_V00.exec(header);
  if (!match) return null;
  const traceId = match[1] as string;
  const spanId = match[2] as string;
  const flags = match[3] as string;
  if (traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) return null;
  return { traceId, spanId, sampled: (parseInt(flags, 16) & 0x01) === 0x01 };
}

export function formatTraceparent(context: Pick<TraceContext, 'traceId' | 'spanId' | 'sampled'>): string {
  if (!/^[0-9a-f]{32}$/.test(context.traceId) || context.traceId === ZERO_TRACE_ID) throw new TypeError('Invalid trace id');
  if (!/^[0-9a-f]{16}$/.test(context.spanId) || context.spanId === ZERO_SPAN_ID) throw new TypeError('Invalid span id');
  return `00-${context.traceId}-${context.spanId}-${context.sampled ? '01' : '00'}`;
}

export function newTraceContext(sampled = false): TraceContext {
  return { traceId: randomHex(16, ZERO_TRACE_ID), spanId: randomHex(8, ZERO_SPAN_ID), sampled };
}

/** A new span in the same trace, for an outbound call made by `parent`. */
export function childTraceContext(parent: TraceContext): TraceContext {
  return { traceId: parent.traceId, spanId: randomHex(8, ZERO_SPAN_ID), parentSpanId: parent.spanId, sampled: parent.sampled };
}

/**
 * Adopts a valid inbound trace (this hop gets its own span and remembers the
 * caller's) or starts a new one.
 *
 * `trustInboundSampling` must be true only behind a proxy that strips or sets the
 * header itself: otherwise any client could force sampling of its own requests.
 */
export function adoptTraceContext(header: unknown, options: { trustInboundSampling?: boolean } = {}): TraceContext {
  const inbound = parseTraceparent(header);
  if (!inbound) return newTraceContext(false);
  return {
    traceId: inbound.traceId,
    spanId: randomHex(8, ZERO_SPAN_ID),
    parentSpanId: inbound.spanId,
    sampled: options.trustInboundSampling === true ? inbound.sampled : false,
  };
}

export type TraceDestination =
  /** Another service of THIS deployment, under the same operator and log retention. */
  | 'internal'
  /** Anything else: federation peers, webhooks, AI/GIF/CAPTCHA providers, link previews. */
  | 'external';

/**
 * Headers to attach to an outbound call. This is the privacy boundary for trace
 * identifiers and the only function that should produce an outbound `traceparent`:
 *
 *   - `external` → no header, always. A trace id sent to a third party lets that
 *     party correlate this deployment's requests (and, with its own logs, users)
 *     across calls. Metadata minimisation (P7 B3) forbids that by default.
 *   - `internal` → a NEW child span of the current trace, so the callee can be
 *     ordered under this hop without reusing this hop's span id.
 *   - no current trace (tracing off) → no header.
 *
 * Not called anywhere yet: nothing propagates trace context outbound.
 */
export function outboundTraceHeaders(current: TraceContext | undefined, destination: TraceDestination): Record<string, string> {
  if (!current || destination !== 'internal') return {};
  return { [TRACEPARENT_HEADER]: formatTraceparent(childTraceContext(current)) };
}
