// P9 outbound circuit-breaker guard and its first caller (the GIF provider).
// TEST_PREPARED_NOT_RUN at authoring time (docs/p7-p10-offline/DEFERRED-VALIDATION.md).
const fetchT = jest.fn();

jest.mock('../lib/fetch', () => ({ fetchT }));
jest.mock('../lib/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { CircuitOpenError } from '../lib/resilience';
import { SSRFError } from '../lib/ssrfGuard';
import {
  _resetOutboundBreakersForTest,
  guardedFetch,
  outboundBreakerEnabled,
  outboundBreakerSnapshots,
} from '../lib/outboundBreaker';

const ok = { ok: true, status: 200 } as Response;
const unavailable = { ok: false, status: 503 } as Response;
const notFound = { ok: false, status: 404 } as Response;

beforeEach(() => {
  fetchT.mockReset();
  _resetOutboundBreakersForTest();
  delete process.env.BRIDGE_OUTBOUND_BREAKER;
});
afterAll(() => { delete process.env.BRIDGE_OUTBOUND_BREAKER; });

describe('flag', () => {
  it('is on only for the exact value "1"', () => {
    expect(outboundBreakerEnabled({})).toBe(false);
    expect(outboundBreakerEnabled({ BRIDGE_OUTBOUND_BREAKER: 'true' })).toBe(false);
    expect(outboundBreakerEnabled({ BRIDGE_OUTBOUND_BREAKER: '0' })).toBe(false);
    expect(outboundBreakerEnabled({ BRIDGE_OUTBOUND_BREAKER: '1' })).toBe(true);
  });
});

describe('guardedFetch: off (default) is exactly fetchT', () => {
  it('passes arguments and the result through, and creates no breaker', async () => {
    fetchT.mockResolvedValue(ok);
    const options = { timeoutMs: 5 };
    await expect(guardedFetch('gif-tenor', 'https://example.test/x', options)).resolves.toBe(ok);
    expect(fetchT).toHaveBeenCalledWith('https://example.test/x', options);
    expect(outboundBreakerSnapshots()).toEqual([]);
  });

  it('never opens, however many calls fail', async () => {
    const boom = new Error('timeout');
    fetchT.mockRejectedValue(boom);
    for (let i = 0; i < 20; i += 1) await expect(guardedFetch('gif-tenor', 'https://example.test/x')).rejects.toBe(boom);
    expect(fetchT).toHaveBeenCalledTimes(20);
  });

  it('still rejects an invalid dependency name', async () => {
    await expect(guardedFetch('Bad Name', 'https://example.test/x')).rejects.toThrow('Invalid outbound dependency name');
    expect(fetchT).not.toHaveBeenCalled();
  });
});

describe('guardedFetch: on', () => {
  beforeEach(() => { process.env.BRIDGE_OUTBOUND_BREAKER = '1'; });

  it('opens after five consecutive failures and then refuses without calling the network', async () => {
    const boom = new Error('timeout');
    fetchT.mockRejectedValue(boom);
    for (let i = 0; i < 5; i += 1) await expect(guardedFetch('gif-tenor', 'https://example.test/x')).rejects.toBe(boom);
    await expect(guardedFetch('gif-tenor', 'https://example.test/x')).rejects.toBeInstanceOf(CircuitOpenError);
    expect(fetchT).toHaveBeenCalledTimes(5);
    expect(outboundBreakerSnapshots()).toEqual([expect.objectContaining({ name: 'gif-tenor', state: 'open' })]);
  });

  it('counts a 5xx as a failure but still returns that response', async () => {
    fetchT.mockResolvedValue(unavailable);
    for (let i = 0; i < 5; i += 1) await expect(guardedFetch('gif-tenor', 'https://example.test/x')).resolves.toBe(unavailable);
    await expect(guardedFetch('gif-tenor', 'https://example.test/x')).rejects.toBeInstanceOf(CircuitOpenError);
  });

  it('does not count 4xx responses or SSRF refusals', async () => {
    fetchT.mockResolvedValue(notFound);
    for (let i = 0; i < 10; i += 1) await expect(guardedFetch('gif-tenor', 'https://example.test/x')).resolves.toBe(notFound);
    const refused = new SSRFError('blocked destination', 'internal.test');
    fetchT.mockRejectedValue(refused);
    for (let i = 0; i < 10; i += 1) await expect(guardedFetch('gif-tenor', 'https://example.test/x')).rejects.toBe(refused);
    expect(outboundBreakerSnapshots()[0]).toMatchObject({ state: 'closed' });
  });

  it('a success resets the failure count', async () => {
    const boom = new Error('timeout');
    for (let round = 0; round < 3; round += 1) {
      fetchT.mockRejectedValue(boom);
      for (let i = 0; i < 4; i += 1) await expect(guardedFetch('gif-tenor', 'https://example.test/x')).rejects.toBe(boom);
      fetchT.mockResolvedValue(ok);
      await expect(guardedFetch('gif-tenor', 'https://example.test/x')).resolves.toBe(ok);
    }
    expect(outboundBreakerSnapshots()[0]).toMatchObject({ state: 'closed' });
  });

  it('keeps one independent circuit per dependency', async () => {
    fetchT.mockRejectedValue(new Error('timeout'));
    for (let i = 0; i < 5; i += 1) await guardedFetch('dep-a', 'https://a.test/').catch(() => undefined);
    fetchT.mockResolvedValue(ok);
    await expect(guardedFetch('dep-a', 'https://a.test/')).rejects.toBeInstanceOf(CircuitOpenError);
    await expect(guardedFetch('dep-b', 'https://b.test/')).resolves.toBe(ok);
  });
});

describe('GIF provider uses the guard', () => {
  // Restore whatever the environment had: the server suite shares one process.
  const originalTenorKey = process.env.TENOR_API_KEY;
  afterEach(() => {
    if (originalTenorKey === undefined) delete process.env.TENOR_API_KEY;
    else process.env.TENOR_API_KEY = originalTenorKey;
  });

  it('with the flag off, a search makes one plain fetchT call (behaviour unchanged)', async () => {
    process.env.TENOR_API_KEY = 'test-key';
    fetchT.mockResolvedValue({ ok: true, status: 200, json: jest.fn().mockResolvedValue({ results: [] }) });
    const { activeGifProvider } = await import('../lib/gifProvider');
    const provider = activeGifProvider();
    await provider.search('cats', 5);
    expect(fetchT).toHaveBeenCalledTimes(1);
    expect(outboundBreakerSnapshots()).toEqual([]);
  });
});
