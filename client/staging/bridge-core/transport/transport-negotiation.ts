// client/staging/bridge-core/transport/transport-negotiation.ts
//
// X-P8-A / P8-01, P8-02 — transport negotiation with downgrade protection, plus the reconnect
// measurements that justify (or refute) a better transport.
//
// STATUS: in use since 2027-01-01 (D10-05-02): client/js/core/webtransport-choice.ts reads the server's offer
// (GET /api/transport) through `negotiate` and keeps the downgrade pin. WebSocket (Socket.IO) stays the default and
// the fallback; WebTransport is offered only where the operator runs the door (docs/WEBTRANSPORT.md).
//
// Rules:
//   · WebSocket is always available and is the fallback of last resort;
//   · an experimental transport is chosen only if (a) the flag is on, (b) the browser supports it, and
//     (c) the server explicitly offers it for this protocol version;
//   · downgrade protection: once a transport at a given strength was negotiated for an origin, a
//     later answer with a LOWER protocol version is refused for a pin period, so an on-path party
//     cannot strip the better option; falling back from an experimental transport to WebSocket because it
//     FAILED is allowed and is not a downgrade of the protocol version;
//   · the server's offer is untrusted input: unknown transport names are ignored, never executed.

export type TransportName = 'websocket' | 'webtransport';

export interface ServerOffer {
  /** Protocol version the server speaks; higher is newer. */
  protocolVersion: number;
  /** Transports the server is willing to serve, best first. */
  transports: readonly string[];
}

export interface ClientCapabilities {
  /** Oldest protocol version this client will speak. */
  minProtocolVersion: number;
  /** Newest protocol version this client understands. */
  maxProtocolVersion: number;
  hasWebTransport: boolean;
  /** Feature flag; default false. */
  webTransportEnabled: boolean;
}

export type Negotiation =
  | { ok: true; transport: TransportName; protocolVersion: number; reason: 'preferred' | 'fallback_websocket' | 'flag_off' | 'unsupported_by_browser' | 'not_offered' }
  | { ok: false; reason: 'protocol_too_old' | 'protocol_too_new' | 'downgrade_refused' | 'invalid_offer' };

const KNOWN: ReadonlySet<string> = new Set(['websocket', 'webtransport']);

export function negotiate(client: ClientCapabilities, offer: unknown, pinnedVersion: number | null = null): Negotiation {
  if (typeof offer !== 'object' || offer === null) return { ok: false, reason: 'invalid_offer' };
  const o = offer as Partial<ServerOffer>;
  if (!Number.isInteger(o.protocolVersion) || (o.protocolVersion as number) < 1 || !Array.isArray(o.transports)) return { ok: false, reason: 'invalid_offer' };
  const version = o.protocolVersion as number;
  if (version < client.minProtocolVersion) return { ok: false, reason: 'protocol_too_old' };
  if (version > client.maxProtocolVersion) return { ok: false, reason: 'protocol_too_new' };
  if (pinnedVersion !== null && version < pinnedVersion) return { ok: false, reason: 'downgrade_refused' };

  const offered = new Set(o.transports.filter((t): t is string => typeof t === 'string' && KNOWN.has(t)));
  if (!offered.has('websocket')) return { ok: false, reason: 'invalid_offer' };   // the fallback must always be offered
  if (offered.has('webtransport')) {
    if (!client.webTransportEnabled) return { ok: true, transport: 'websocket', protocolVersion: version, reason: 'flag_off' };
    if (!client.hasWebTransport) return { ok: true, transport: 'websocket', protocolVersion: version, reason: 'unsupported_by_browser' };
    return { ok: true, transport: 'webtransport', protocolVersion: version, reason: 'preferred' };
  }
  return { ok: true, transport: 'websocket', protocolVersion: version, reason: client.webTransportEnabled ? 'not_offered' : 'flag_off' };
}

/**
 * Remembers the highest protocol version negotiated per origin for `pinMs`, so a later, lower offer is refused
 * (HSTS-style). Memory only, bounded, and a user-initiated reset clears it.
 */
export class DowngradePins {
  private readonly pins = new Map<string, { version: number; until: number }>();
  constructor(private readonly pinMs = 7 * 24 * 3600 * 1000, private readonly maxOrigins = 64) {
    if (!(pinMs > 0) || !(maxOrigins >= 1)) throw new RangeError('invalid pin configuration');
  }

  current(origin: string, now: number): number | null {
    const p = this.pins.get(origin);
    if (!p) return null;
    if (p.until <= now) { this.pins.delete(origin); return null; }
    return p.version;
  }

  /** Records a successful negotiation; the pin only ever moves up while it lives. */
  record(origin: string, version: number, now: number): void {
    const existing = this.current(origin, now);
    if (existing !== null && existing > version) return;
    if (!this.pins.has(origin) && this.pins.size >= this.maxOrigins) this.pins.delete(this.pins.keys().next().value as string);
    this.pins.set(origin, { version, until: now + this.pinMs });
  }

  /** The user chose to accept an older server (for example after a deliberate rollback). */
  reset(origin: string): void { this.pins.delete(origin); }
}

/** Reconnect timings: the evidence a transport change would need to show a gain. */
export class ReconnectStats {
  private readonly samples: number[] = [];
  constructor(private readonly capacity = 200) { if (!(capacity >= 1)) throw new RangeError('capacity'); }

  /** Milliseconds from connection loss to a usable connection. Non-finite or negative values are ignored. */
  add(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.samples.push(ms);
    if (this.samples.length > this.capacity) this.samples.shift();
  }

  count(): number { return this.samples.length; }

  /** Nearest-rank percentile, or null with no samples. */
  percentile(p: number): number | null {
    if (this.samples.length === 0 || !(p >= 0 && p <= 100)) return null;
    const sorted = [...this.samples].sort((a, b) => a - b);
    return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
  }
}
