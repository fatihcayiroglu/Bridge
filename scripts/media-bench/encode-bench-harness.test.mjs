// P8-04 harness: pure argument/parsing and host-sampling logic. The browser launch is covered by the
// harness itself and is not run here because no Chromium binary is guaranteed in this workspace.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHarnessArgs, isHarnessPageRequest, selectBenchResults, hostSnapshot, cpuUtilizationBetween, readPowerSample, buildCombined, hostTelemetryForRun } from './encode-bench-harness.mjs';

test('parseHarnessArgs accepts the documented options and rejects typos', () => {
  assert.deepEqual(parseHarnessArgs([]), { out: null, headed: false, timeoutMs: 180_000, executable: null, channel: null, multiStream: false });
  assert.deepEqual(parseHarnessArgs(['--out=r.json', '--headed', '--timeout-ms=30000']), { out: 'r.json', headed: true, timeoutMs: 30000, executable: null, channel: null, multiStream: false });
  assert.deepEqual(parseHarnessArgs(['--executable=C:\\edge.exe', '--channel=msedge']), { out: null, headed: false, timeoutMs: 180_000, executable: 'C:\\edge.exe', channel: 'msedge', multiStream: false });
  assert.deepEqual(parseHarnessArgs(['--multi-stream']), { out: null, headed: false, timeoutMs: 180_000, executable: null, channel: null, multiStream: true });
  assert.throws(() => parseHarnessArgs(['--timeout-ms=999']), RangeError);
  assert.throws(() => parseHarnessArgs(['--timeout-ms=abc']), Error);
  assert.throws(() => parseHarnessArgs(['--bogus']), Error);
});

test('harness page routing accepts benchmark query strings and selects the matching result object', () => {
  assert.equal(isHarnessPageRequest('/?multi=1'), true);
  assert.equal(isHarnessPageRequest('/index.html?foo=bar'), true);
  assert.equal(isHarnessPageRequest('/missing?multi=1'), false);

  globalThis.__encodeBench = { runs: [] };
  globalThis.__encodeBenchMulti = { runs: [] };
  assert.equal(selectBenchResults(false), globalThis.__encodeBench);
  assert.equal(selectBenchResults(true), globalThis.__encodeBenchMulti);
});

test('buildCombined labels multi-stream runs and does not claim a single-encoder ceiling', () => {
  const combined = buildCombined(
    {
      mode: 'multi',
      runs: [{
        codec: 'VP8',
        pref: 'prefer-hardware',
        concurrency: 4,
        supported: true,
        frames: 480,
        outputs: 480,
        fps: 321.5,
        ms: 1500,
        kbytes: 9000,
        startedAt: '2026-01-01T00:00:00.000Z',
        finishedAt: '2026-01-01T00:00:02.000Z',
      }],
    },
    { cpu: { idle: 0, total: 1000 } },
    { platform: 'test', cpus: 2, cpuModel: 'test-cpu', memoryGiB: { total: 8, free: 4 }, cpu: { idle: 500, total: 2000 } },
    { available: true, renderer: 'Test GPU', usage: 'unavailable' },
    { available: false, reason: 'no meter' },
    { url: 'http://127.0.0.1:1/', headless: true },
    [],
    'multi',
  );
  assert.equal(combined.ok, true);
  assert.equal(combined.kind, 'p8-04-encode-bench-multi');
  assert.equal(combined.meta.mode, 'multi');
  assert.equal(combined.encode.runs[0].fps, 321.5);
  assert.match(combined.meta.limitations[0], /concurrent encoders/);
  assert.match(combined.meta.limitations[0], /sum of per-stream FPS/);
  assert.equal(combined.meta.limitations.includes('Single run on one machine; no multi-stream or concurrent-codec budget.'), false);
});

test('hostSnapshot exposes CPU counters and memory without pretending to be a power meter', () => {
  const snap = hostSnapshot();
  assert.equal(typeof snap.platform, 'string');
  assert.ok(snap.cpus > 0);
  assert.ok(snap.memoryGiB.total > 0);
  assert.ok(snap.cpu.total >= snap.cpu.idle);
});

test('cpuUtilizationBetween uses idle/total deltas and returns null without a measurable interval', () => {
  assert.equal(cpuUtilizationBetween({ cpu: { idle: 0, total: 1000 } }, { cpu: { idle: 500, total: 2000 } }), 50);
  assert.equal(cpuUtilizationBetween({ cpu: { idle: 0, total: 1000 } }, { cpu: { idle: 0, total: 1000 } }), null);
  assert.equal(cpuUtilizationBetween(null, { cpu: { idle: 0, total: 1 } }), null);
});

test('readPowerSample always reports availability and a reason', () => {
  const power = readPowerSample();
  assert.equal(typeof power.available, 'boolean');
  assert.equal(typeof power.reason, 'string');
  if (process.platform !== 'linux') assert.equal(power.available, false);
});

test('buildCombined keeps page measurements and marks unavailable telemetry honestly', () => {
  const combined = buildCombined(
    { runs: [{ codec: 'VP8', fps: 123.4 }] },
    { cpu: { idle: 0, total: 1000 } },
    { platform: 'test', cpus: 2, cpuModel: 'test-cpu', memoryGiB: { total: 8, free: 4 }, cpu: { idle: 500, total: 2000 } },
    { available: true, renderer: 'Test GPU', usage: 'unavailable' },
    { available: false, reason: 'no meter' },
    { url: 'http://127.0.0.1:1/', headless: true },
  );
  assert.equal(combined.ok, true);
  assert.equal(combined.encode.runs[0].fps, 123.4);
  assert.equal(combined.meta.host.cpuUtilizationPercent, 50);
  assert.equal(combined.meta.gpu.renderer, 'Test GPU');
  assert.equal(combined.meta.power.available, false);
  assert.match(combined.meta.power.reason, /no meter/);
  assert.ok(combined.meta.limitations.length > 0);
});

test('buildCombined refuses to invent an encode result when the page has no runs', () => {
  const bad = buildCombined({ runs: null }, { cpu: { idle: 0, total: 1 } }, { cpu: { idle: 0, total: 2 } }, { available: false }, { available: false, reason: 'no meter' }, {});
  assert.equal(bad.ok, false);
  assert.equal(bad.stage, 'page');
  assert.match(bad.error, /runs array/);
});

test('hostTelemetryForRun attaches host CPU and power samples inside each reported run window', () => {
  const pageResults = {
    runs: [
      {
        codec: 'VP8',
        startedAt: '2026-01-01T00:00:00.000Z',
        finishedAt: '2026-01-01T00:00:10.000Z',
      },
    ],
  };
  const samples = [
    { at: '2026-01-01T00:00:00.000Z', cpu: { idle: 0, total: 1000 }, power: { available: false } },
    { at: '2026-01-01T00:00:05.000Z', cpu: { idle: 250, total: 1500 }, power: { available: true, watts: 50 } },
    { at: '2026-01-01T00:00:10.000Z', cpu: { idle: 500, total: 2000 }, power: { available: true, watts: 70 } },
    { at: '2026-01-01T00:00:11.000Z', cpu: { idle: 500, total: 2000 }, power: { available: true, watts: 999 } },
  ];
  const [telemetry] = hostTelemetryForRun(pageResults, samples);
  assert.equal(telemetry.hostTelemetry.available, true);
  assert.equal(telemetry.hostTelemetry.sampleCount, 3);
  assert.equal(telemetry.hostTelemetry.cpuUtilizationPercent, 50);
  assert.equal(telemetry.hostTelemetry.power.available, true);
  assert.equal(telemetry.hostTelemetry.power.averageWatts, 60);
  assert.equal(telemetry.hostTelemetry.power.maxWatts, 70);
  assert.equal(telemetry.hostTelemetry.power.sampleCount, 2);
});

test('hostTelemetryForRun is honest when a run lacks timestamps or host samples', () => {
  const noTimestamps = hostTelemetryForRun({ runs: [{ codec: 'VP8' }] }, [])[0];
  assert.equal(noTimestamps.hostTelemetry.available, false);
  assert.match(noTimestamps.hostTelemetry.reason, /did not expose/);

  const noSamples = hostTelemetryForRun({
    runs: [{ codec: 'VP8', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:10.000Z' }],
  }, [])[0];
  assert.equal(noSamples.hostTelemetry.available, false);
  assert.match(noSamples.hostTelemetry.reason, /insufficient host samples/);
});
