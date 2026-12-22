import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveSelectedIcePath } from './selected-ice-path.mjs';
import { collectBrowserTraceSample } from './browser-trace.mjs';

const base = 1794762000000;
const clientIp = '10.78.1.2';
const options = { clientIp, fromMs: base, toMs: base + 3000 };
function browserSample(t, data = {}) {
  return { ev: 'sample', client: 'B', tNodeStart: t - 10, tNode: t + 20, s: {
    t, pcs: [{ id: 1, ice: 'connected', conn: 'connected',
      statsSampleStartMs:t-5, statsSampleEndMs:t,
      inbound: [{ kind: 'video', transportId: 'T-video' }],
      transports: [{ id: 'T-video', dtlsState: 'connected', iceState: 'connected',
        selectedCandidatePairId: 'CP-1', selectedCandidatePairChanges: 0,
        pair: { state: 'succeeded', local: { type: 'host', protocol: 'udp', address: clientIp, port: 50000 },
          remote: { type: 'host', protocol: 'udp', address: '10.77.0.1', port: 41000 } } }] }],
  }, ...data };
}
const trace = (...records) => records.map(r => JSON.stringify(r)).join('\n');
const valid = () => trace(browserSample(base + 100), browserSample(base + 2900));

test('accepts independently timestamped browser measurements inside collection intervals', () => {
  const result = deriveSelectedIcePath(valid(), options);
  assert.equal(result.evidence.sampleCount, 2);
  assert.equal(result.evidence.firstSampleMs, base + 100);
});
test('old trace without actual browser measurement time is not accepted as independent proof', () => {
  const rows = [browserSample(base + 100), browserSample(base + 2900)];
  for (const r of rows) delete r.s.t;
  assert.throws(() => deriveSelectedIcePath(trace(...rows), options), /browser.*timestamp|measurement.*timestamp/i);
});
test('stale browser measurement cannot be relabeled by a current Node timestamp', () => {
  const old = browserSample(base - 50, { tNodeStart: base + 1500, tNode: base + 1510 });
  assert.throws(() => deriveSelectedIcePath(trace(browserSample(base + 100), old, browserSample(base + 2900)), options), /browser.*time|collection.*time|timestamp.*bounds/i);
});
test('measurement timestamp, not delayed Node completion, determines capture interval', () => {
  const last = browserSample(base + 2800, { tNodeStart: base + 2700, tNode: base + 3500 });
  const result = deriveSelectedIcePath(trace(browserSample(base + 100), last), options);
  assert.equal(result.evidence.lastSampleMs, base + 2800);
});
test('one repeated getStats snapshot cannot be counted as two independent measurements', () => {
  const a = browserSample(base + 100);
  const b = browserSample(base + 100, { tNodeStart: base + 120, tNode: base + 130 });
  assert.throws(() => deriveSelectedIcePath(trace(a, b, browserSample(base + 2900)), options), /duplicate.*sample|independent|duplicate.*timestamp/i);
});
test('sample errors overlapping interval must not be hidden by late completion', () => {
  const error = { ev: 'sample-error', client: 'B', tNodeStart: base + 2600, tNode: base + 3300, err: 'timeout' };
  assert.throws(() => deriveSelectedIcePath(trace(browserSample(base + 100), browserSample(base + 2900), error), options), /sample failed/i);
});
test('rejects inverted collection timestamps and impossible browser/runner clock order', () => {
  assert.throws(() => deriveSelectedIcePath(trace(browserSample(base + 100), browserSample(base + 2900, {
    tNodeStart: base + 3100, tNode: base + 2800,
  })), options), /collection.*time|timestamp.*bounds/i);
  assert.throws(() => deriveSelectedIcePath(trace(browserSample(base + 100), browserSample(base + 2900, {
    tNodeStart: base + 1800, tNode: base + 1850,
  })), options), /browser.*time|timestamp.*bounds/i);
});
test('trace collection measures the awaited browser operation and emits a bounded result', async () => {
  const times = [base + 1000, base + 1200];
  const record = await collectBrowserTraceSample({client:'B',phase:'recovery', now:()=>times.shift(),
    sample: async () => ({ t: base + 1100, pcs: [] }) });
  assert.equal(record.ev,'sample');
  assert.equal(record.tNodeStart, base + 1000);
  assert.equal(record.tNode, base + 1200);
  assert.equal(record.s.t, base + 1100);
});
test('trace collection emits sample-error rather than claiming success for inconsistent browser clocks', async () => {
  const times = [base + 1000, base + 1200];
  const record = await collectBrowserTraceSample({client:'B',phase:'recovery', now:()=>times.shift(),
    sample: async () => ({ t: base - 30000, pcs: [] }) });
  assert.equal(record.ev,'sample-error');
  assert.match(record.err,/timestamp|clock/i);
});
test('trace collection logs exceptions with both start and end runner times', async () => {
  const times = [base + 1000, base + 1200];
  const record = await collectBrowserTraceSample({client:'B',phase:'recovery', now:()=>times.shift(),
    sample: async () => { throw new Error('disconnected'); } });
  assert.equal(record.ev,'sample-error');
  assert.equal(record.tNodeStart,base+1000);
  assert.equal(record.tNode,base+1200);
});
