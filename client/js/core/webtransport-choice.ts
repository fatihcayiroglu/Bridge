// client/js/core/webtransport-choice.ts
//
// D10-05-02: whether this browser opens its Socket.IO connection over WebTransport (QUIC) or over WebSocket, as
// today. WebSocket stays the default and the fallback: WebTransport is tried first only where
//   · the server offers it (GET /api/transport, read through transport-negotiation.ts with its downgrade pin),
//   · this browser has WebTransport, and
//   · a quick probe from this browser reached the server's WebTransport door in the last week, with no failure since
//     (after a failure the door is probed again only the next day, and used only once it answers again).
// A network that blocks UDP would otherwise hold every connection until QUIC gives up, so the first page load on a
// network always connects over WebSocket and only probes beside it; the next connection uses what the probe learned.
// Nothing here is a secret: the memory says only whether the door answered, per origin.

import { negotiate, type ClientCapabilities } from '../../staging/bridge-core/transport/transport-negotiation.ts';

export const MEMORY_KEY = 'bridge.webtransport.v1';
/** How long a reached door is trusted to answer again. */
export const REACHED_FOR_MS = 7 * 24 * 3600 * 1000;
/** How long after a failure the door is not probed again. */
export const FAILED_FOR_MS = 24 * 3600 * 1000;
/** How long the probe waits for the door. */
export const PROBE_MS = 3_000;
/** How long the server's downgrade pin lives. */
export const PIN_MS = 7 * 24 * 3600 * 1000;

interface OriginMemory {
  reached?: number;
  failed?: number;
  pin?: number;
  pinUntil?: number;
}

export interface KeyValue {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface SocketTransportOptions {
  transports: string[];
  tryAllTransports?: boolean;
}

const WEBSOCKET: SocketTransportOptions = { transports: ['websocket', 'polling'] };

function readAll(store: KeyValue | null): Record<string, OriginMemory> {
  try {
    const value = JSON.parse(store?.getItem(MEMORY_KEY) ?? '{}') as unknown;
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, OriginMemory>) : {};
  } catch {
    return {};
  }
}

function remember(store: KeyValue | null, origin: string, change: (m: OriginMemory) => OriginMemory): void {
  if (!store) return;
  const all = readAll(store);
  all[origin] = change(all[origin] ?? {});
  // A handful of servers at most; the oldest go first.
  const keys = Object.keys(all);
  for (const key of keys.slice(0, Math.max(0, keys.length - 16))) delete all[key];
  try {
    store.setItem(MEMORY_KEY, JSON.stringify(all));
  } catch {
    // Storage full or refused: WebTransport is simply not tried.
  }
}

/** The door answered within the week, and nothing failed after it: a failure waits for a new answer. */
function usable(m: OriginMemory | undefined, now: number): boolean {
  if (!m?.reached || now - m.reached > REACHED_FOR_MS) return false;
  return !(m.failed && m.failed >= m.reached);
}

/** The Socket.IO options for the next connection to `origin`. */
export function socketTransports(origin: string, store: KeyValue | null, hasWebTransport: boolean, now = Date.now()): SocketTransportOptions {
  if (!hasWebTransport || !usable(readAll(store)[origin], now)) return WEBSOCKET;
  // Engine.IO goes on to WebSocket, then polling, if the WebTransport connection fails.
  return { transports: ['webtransport', 'websocket', 'polling'], tryAllTransports: true };
}

/** After a connection: if WebTransport was tried and the connection ended up on something else, it failed. */
export function noteConnectedTransport(origin: string, store: KeyValue | null, tried: SocketTransportOptions, used: string | undefined, now = Date.now()): void {
  if (tried.transports[0] !== 'webtransport') return;
  if (used === 'webtransport') remember(store, origin, (m) => ({ ...m, reached: now }));
  else remember(store, origin, (m) => ({ ...m, failed: now }));
}

/** The door's address for a page whose API is at `api` (`''` for the page's own origin); `null` without TLS. */
export function doorUrl(api: string, pageOrigin: string): string | null {
  let base: URL;
  try {
    base = new URL(api || '/', pageOrigin);
  } catch {
    return null;
  }
  if (base.protocol !== 'https:') return null;
  return `${base.origin}/socket.io/?EIO=4&transport=webtransport`;
}

export interface LearnDeps {
  fetchOffer: () => Promise<unknown>;
  openTransport: ((url: string) => { ready: Promise<unknown>; close: () => void }) | null;
  store: KeyValue | null;
  now?: () => number;
  timeoutMs?: number;
}

/**
 * Asks the server what it offers and, where it offers WebTransport, whether this browser reaches the door. Never
 * throws; resolves what it learned: `'off'` (not offered, not supported, refused), `'reached'` or `'failed'`.
 */
export async function learnWebTransport(origin: string, url: string | null, deps: LearnDeps): Promise<'off' | 'reached' | 'failed'> {
  const now = deps.now ?? Date.now;
  const memory = readAll(deps.store)[origin];
  if (memory?.failed && now() - memory.failed < FAILED_FOR_MS) return 'off';
  const pinned = memory?.pin && memory.pinUntil && memory.pinUntil > now() ? memory.pin : null;
  const client: ClientCapabilities = {
    minProtocolVersion: 1,
    maxProtocolVersion: 1,
    hasWebTransport: deps.openTransport !== null && url !== null,
    webTransportEnabled: true,
  };
  let offer: unknown;
  try {
    offer = await deps.fetchOffer();
  } catch {
    return 'off';
  }
  const choice = negotiate(client, offer, pinned);
  if (!choice.ok || choice.transport !== 'webtransport' || !url || !deps.openTransport) return 'off';
  remember(deps.store, origin, (m) => ({ ...m, pin: choice.protocolVersion, pinUntil: now() + PIN_MS }));
  let session: { ready: Promise<unknown>; close: () => void } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    session = deps.openTransport(url);
    await Promise.race([
      session.ready,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), deps.timeoutMs ?? PROBE_MS); }),
    ]);
    remember(deps.store, origin, (m) => ({ ...m, reached: now() }));
    return 'reached';
  } catch {
    remember(deps.store, origin, (m) => ({ ...m, failed: now() }));
    return 'failed';
  } finally {
    clearTimeout(timer);
    try { session?.close(); } catch { /* already gone */ }
  }
}
