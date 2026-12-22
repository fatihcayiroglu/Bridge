// X-P8-A: transport negotiation, downgrade pins and reconnect statistics.
import { describe, it, expect } from 'vitest';
import { DowngradePins, ReconnectStats, negotiate, type ClientCapabilities } from '../staging/bridge-core/transport/transport-negotiation.ts';

const client = (over: Partial<ClientCapabilities> = {}): ClientCapabilities => ({
  minProtocolVersion: 2, maxProtocolVersion: 4, hasWebTransport: true, webTransportEnabled: false, ...over,
});
const offer = (transports: unknown[], protocolVersion: unknown = 3) => ({ protocolVersion, transports });

describe('negotiate', () => {
  it('stays on WebSocket while the experimental flag is off, even if offered and supported', () => {
    expect(negotiate(client(), offer(['webtransport', 'websocket']))).toEqual({ ok: true, transport: 'websocket', protocolVersion: 3, reason: 'flag_off' });
    expect(negotiate(client(), offer(['websocket']))).toEqual({ ok: true, transport: 'websocket', protocolVersion: 3, reason: 'flag_off' });
  });

  it('uses WebTransport only with the flag on, browser support, AND a server offer', () => {
    const on = client({ webTransportEnabled: true });
    expect(negotiate(on, offer(['webtransport', 'websocket']))).toMatchObject({ ok: true, transport: 'webtransport', reason: 'preferred' });
    expect(negotiate(client({ webTransportEnabled: true, hasWebTransport: false }), offer(['webtransport', 'websocket']))).toMatchObject({ transport: 'websocket', reason: 'unsupported_by_browser' });
    expect(negotiate(on, offer(['websocket']))).toMatchObject({ transport: 'websocket', reason: 'not_offered' });
  });

  it('requires WebSocket to be offered: the fallback may never be negotiated away', () => {
    expect(negotiate(client({ webTransportEnabled: true }), offer(['webtransport']))).toEqual({ ok: false, reason: 'invalid_offer' });
    expect(negotiate(client(), offer([]))).toEqual({ ok: false, reason: 'invalid_offer' });
  });

  it('ignores unknown or non-string transport names rather than trusting them', () => {
    const r = negotiate(client({ webTransportEnabled: true }), offer(['quic-experimental', 5, null, '__proto__', 'websocket']));
    expect(r).toMatchObject({ ok: true, transport: 'websocket' });
  });

  it('refuses malformed offers', () => {
    for (const bad of [null, undefined, 'x', 5, {}, { protocolVersion: 3 }, { transports: ['websocket'] },
      { protocolVersion: 0, transports: ['websocket'] }, { protocolVersion: 1.5, transports: ['websocket'] },
      { protocolVersion: '3', transports: ['websocket'] }, { protocolVersion: 3, transports: 'websocket' }]) {
      expect(negotiate(client(), bad)).toEqual({ ok: false, reason: 'invalid_offer' });
    }
  });

  it('checks the protocol version range', () => {
    expect(negotiate(client(), offer(['websocket'], 1))).toEqual({ ok: false, reason: 'protocol_too_old' });
    expect(negotiate(client(), offer(['websocket'], 5))).toEqual({ ok: false, reason: 'protocol_too_new' });
    expect(negotiate(client(), offer(['websocket'], 2))).toMatchObject({ ok: true, protocolVersion: 2 });
    expect(negotiate(client(), offer(['websocket'], 4))).toMatchObject({ ok: true, protocolVersion: 4 });
  });

  it('refuses a version lower than the pinned one (downgrade), accepts equal or higher', () => {
    expect(negotiate(client(), offer(['websocket'], 3), 4)).toEqual({ ok: false, reason: 'downgrade_refused' });
    expect(negotiate(client(), offer(['websocket'], 4), 4)).toMatchObject({ ok: true });
    expect(negotiate(client(), offer(['websocket'], 4), 3)).toMatchObject({ ok: true });
    expect(negotiate(client(), offer(['websocket'], 3), null)).toMatchObject({ ok: true });
  });
});

describe('DowngradePins', () => {
  const NOW = 1_000_000;
  it('pins the highest version seen and expires the pin', () => {
    const pins = new DowngradePins(1000);
    expect(pins.current('a', NOW)).toBeNull();
    pins.record('a', 3, NOW);
    expect(pins.current('a', NOW + 999)).toBe(3);
    expect(pins.current('a', NOW + 1000)).toBeNull();
    expect(pins.current('a', NOW + 2000)).toBeNull();
  });

  it('never moves the pin down while it lives, and refreshes it on equal or higher versions', () => {
    const pins = new DowngradePins(1000);
    pins.record('a', 4, NOW);
    pins.record('a', 2, NOW + 10);
    expect(pins.current('a', NOW + 20)).toBe(4);
    pins.record('a', 5, NOW + 500);
    expect(pins.current('a', NOW + 1400)).toBe(5);           // refreshed until NOW + 1500
    pins.record('a', 1, NOW + 5000);                         // expired pin: a lower version is recorded fresh
    expect(pins.current('a', NOW + 5001)).toBe(1);
  });

  it('keeps origins apart, bounds memory, and can be reset by the user', () => {
    const pins = new DowngradePins(10_000, 2);
    pins.record('a', 3, NOW); pins.record('b', 3, NOW); pins.record('c', 3, NOW);
    expect(pins.current('a', NOW)).toBeNull();                // oldest evicted
    expect(pins.current('b', NOW)).toBe(3);
    expect(pins.current('c', NOW)).toBe(3);
    pins.reset('b');
    expect(pins.current('b', NOW)).toBeNull();
    pins.reset('missing');
  });

  it('rejects an invalid configuration', () => {
    expect(() => new DowngradePins(0)).toThrow(RangeError);
    expect(() => new DowngradePins(1000, 0)).toThrow(RangeError);
  });

  it('plugs into negotiate: a stripped (older) answer after a good one is refused', () => {
    const pins = new DowngradePins();
    const first = negotiate(client(), offer(['websocket'], 4), pins.current('o', NOW));
    expect(first.ok).toBe(true);
    pins.record('o', 4, NOW);
    expect(negotiate(client(), offer(['websocket'], 2), pins.current('o', NOW + 1))).toEqual({ ok: false, reason: 'downgrade_refused' });
  });
});

describe('ReconnectStats', () => {
  it('reports nearest-rank percentiles and ignores junk', () => {
    const s = new ReconnectStats();
    expect(s.percentile(50)).toBeNull();
    for (const v of [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, NaN, -5, Infinity]) s.add(v);
    expect(s.count()).toBe(10);
    expect(s.percentile(50)).toBe(500);
    expect(s.percentile(95)).toBe(1000);
    expect(s.percentile(0)).toBe(100);
    expect(s.percentile(100)).toBe(1000);
    expect(s.percentile(-1)).toBeNull();
    expect(s.percentile(101)).toBeNull();
  });

  it('keeps only the newest samples and rejects a bad capacity', () => {
    const s = new ReconnectStats(3);
    [10, 20, 30, 40, 50].forEach((v) => s.add(v));
    expect(s.count()).toBe(3);
    expect(s.percentile(0)).toBe(30);
    expect(() => new ReconnectStats(0)).toThrow(RangeError);
  });
});
