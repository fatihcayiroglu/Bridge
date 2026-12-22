// P8-03 matrix harness: pure argument/parsing and aggregation. Browser execution is
// covered by the harness itself, not by this deterministic test file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMatrixDocument, parseMatrixArgs, summarizeMatrix } from './codec-matrix-harness.mjs';

const row = (overrides = {}) => ({
  id: 'vp8:720p:30:prefer-software:none',
  codec: 'vp8',
  mode: 'none',
  encode: { supported: true },
  decode: { supported: true },
  mediaEncoding: { supported: true, powerEfficient: false },
  mediaDecoding: { supported: true },
  ...overrides,
});

test('parseMatrixArgs accepts documented options and rejects typos', () => {
  assert.deepEqual(parseMatrixArgs([]), { out: null, headed: false, timeoutMs: 180_000, executable: null, channel: null });
  assert.deepEqual(parseMatrixArgs(['--out=m.json', '--headed', '--timeout-ms=30000', '--executable=C:\\edge.exe', '--channel=msedge']), {
    out: 'm.json',
    headed: true,
    timeoutMs: 30000,
    executable: 'C:\\edge.exe',
    channel: 'msedge',
  });
  assert.throws(() => parseMatrixArgs(['--timeout-ms=999']), RangeError);
  assert.throws(() => parseMatrixArgs(['--bogus']), Error);
});

test('summarizeMatrix counts encode/decode and media-capability support by codec', () => {
  const summary = summarizeMatrix({
    rows: [
      row({ codec: 'vp8', mode: 'none' }),
      row({ id: 'vp8:720p:60:prefer-hardware:none', codec: 'vp8', mode: 'none', encode: { supported: false }, decode: { supported: true }, mediaEncoding: { supported: false, powerEfficient: true }, mediaDecoding: { supported: true } }),
      row({ id: 'vp9:720p:30:prefer-software:L1T3', codec: 'vp9', mode: 'L1T3' }),
      row({ id: 'vp9:720p:30:prefer-hardware:L3T3_KEY', codec: 'vp9', mode: 'L3T3_KEY', encode: { supported: false }, decode: { supported: true }, mediaEncoding: { supported: true, powerEfficient: true }, mediaDecoding: { supported: false } }),
    ],
  });
  assert.equal(summary.ok, true);
  assert.equal(summary.rows, 4);
  assert.equal(summary.encodeSupported, 2);
  assert.equal(summary.decodeSupported, 4);
  assert.equal(summary.mediaEncodingSupported, 3);
  assert.equal(summary.mediaDecodingSupported, 3);
  assert.equal(summary.powerEfficientEncoding, 2);
  assert.equal(summary.svcRows, 2);
  assert.deepEqual(summary.byCodec.map((entry) => [entry.codec, entry.rows, entry.encodeSupported, entry.svcRows]), [
    ['vp8', 2, 1, 0],
    ['vp9', 2, 1, 2],
  ]);
});

test('summarizeMatrix rejects missing, empty and malformed row data', () => {
  assert.equal(summarizeMatrix(null).ok, false);
  assert.equal(summarizeMatrix({ rows: [] }).ok, false);
  assert.match(summarizeMatrix({ rows: [{ codec: 'vp8' }] }).error, /lack id\/codec/);
});

test('buildMatrixDocument keeps measurements and marks unavailable telemetry honestly', () => {
  const pageResults = { rows: [row()], query: { codecs: ['vp8'] } };
  const combined = buildMatrixDocument(
    pageResults,
    { cpu: { idle: 0, total: 1000 } },
    { platform: 'test', cpus: 2, cpuModel: 'test-cpu', memoryGiB: { total: 8, free: 4 }, cpu: { idle: 500, total: 2000 } },
    { available: true, renderer: 'Test GPU', usage: 'unavailable' },
    { available: false, reason: 'no meter' },
    { url: 'http://127.0.0.1:1/', headless: true },
  );
  assert.equal(combined.ok, true);
  assert.equal(combined.kind, 'p8-03-browser-matrix');
  assert.equal(combined.summary.rows, 1);
  assert.equal(combined.matrix.rows[0].id, row().id);
  assert.equal(combined.meta.host.cpuUtilizationPercent, 50);
  assert.equal(combined.meta.gpu.renderer, 'Test GPU');
  assert.equal(combined.meta.power.available, false);
  assert.match(combined.meta.power.reason, /no meter/);
  assert.ok(combined.meta.limitations.length > 0);
  assert.ok(combined.meta.limitations.some((text) => /no SFU/.test(text)));
});

test('buildMatrixDocument refuses to invent a matrix without rows', () => {
  const bad = buildMatrixDocument({ rows: null }, { cpu: { idle: 0, total: 1 } }, { cpu: { idle: 0, total: 2 } }, { available: false }, { available: false, reason: 'no meter' }, {});
  assert.equal(bad.ok, false);
  assert.equal(bad.stage, 'page');
  assert.match(bad.error, /rows array/);
});

test('buildMatrixDocument refuses a matrix with malformed rows', () => {
  const bad = buildMatrixDocument({ rows: [{ codec: 'vp8' }] }, { cpu: { idle: 0, total: 1 } }, { cpu: { idle: 0, total: 2 } }, { available: false }, { available: false, reason: 'no meter' }, {});
  assert.equal(bad.ok, false);
  assert.match(bad.error, /lack id\/codec/);
});
