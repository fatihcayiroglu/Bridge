// Offline regression tests for the SOAK-01 harness buffer and SOAK-02 evidence.
// No browser, network, server process or media lab is started by these tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { toneContinuity } from './analysis.mjs';

const read = (file) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');

function loadPage() {
  let tick;
  let now = 1000;
  const window = { RTCPeerConnection: class { addEventListener() {} } };
  vm.runInNewContext(read('./page.js'), {
    window, Date: { now: () => now },
    document: { querySelectorAll: () => [] },
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
    setInterval: (fn) => { tick = fn; return 1; }, clearInterval: () => {},
  });
  window.__mlStartWatch();
  return { window, step: async (count) => {
    for (let i = 0; i < count; i++) { now += 200; await tick(); }
  } };
}

test('page drain transfers entries once and releases the browser buffer', async () => {
  const { window, step } = loadPage();
  await step(5);
  const first = window.__mlDrainTimeline();
  assert.deepEqual(Array.from(first, (entry) => entry.t), [1200, 1400, 1600, 1800, 2000]);
  assert.equal(window.__ml.timeline.length, 0);
  await step(2);
  assert.deepEqual(Array.from(window.__mlDrainTimeline(), (entry) => entry.t), [2200, 2400]);
  assert.equal(first.length, 5, 'later drains must not mutate previously transferred evidence');
  assert.equal(window.__mlDrainTimeline().length, 0);
});

test('scenarios that do not drain retain their existing timeline behavior', async () => {
  const { window, step } = loadPage();
  await step(4);
  assert.equal(window.__mlTimeline(1400).length, 3);
  assert.equal(window.__ml.timeline.length, 4);
});

test('runner accumulator preserves order, inclusive filtering and the existing 30000-entry cap', async () => {
  const { createTimelineAccumulator } = await import('./timeline-accumulator.mjs');
  const acc = createTimelineAccumulator();
  acc.append([{ t: 1 }, { t: 2 }]);
  acc.append([]);
  acc.append([{ t: 3 }]);
  assert.deepEqual(acc.since(2).map((entry) => entry.t), [2, 3]);
  const result = acc.since();
  result.pop();
  assert.equal(acc.size, 3, 'callers must not remove retained evidence through the result array');
  assert.equal(acc.cap, 30000);
  const capped = createTimelineAccumulator({ cap: 3 });
  capped.append([{ t: 1 }, { t: 2 }, { t: 3 }, { t: 4 }]);
  capped.append([{ t: 5 }]);
  assert.deepEqual(capped.since().map((entry) => entry.t), [3, 4, 5]);
  assert.equal(capped.size, 3);
});

test('runner accumulator rejects malformed drain results', async () => {
  const { createTimelineAccumulator } = await import('./timeline-accumulator.mjs');
  const acc = createTimelineAccumulator();
  assert.throws(() => acc.append(undefined), /array/);
  assert.throws(() => acc.append({ t: 1 }), /array/);
  assert.equal(acc.size, 0);
});

test('soak unit simulation drains all pages before heap sampling and keeps A continuity evidence', async () => {
  const { createTimelineAccumulator } = await import('./timeline-accumulator.mjs');
  let now = 1000;
  const calls = [];
  const records = [];
  let continuity;
  const clients = [0, 1, 2].map((index) => ({
    ns: `unit-${index}`,
    joinVoice: async () => {}, toggleVideo: async () => {},
    sample: async () => ({ tracks: [], remoteAudioElements: 1 }),
    uiState: async () => ({ muted: false }),
    timeline: async () => { throw new Error('drained page is not the continuity evidence store'); },
    drainTimeline: async () => {
      calls.push(`drain-${index}`);
      return [{ t: now + (calls.filter((call) => call === 'drain-0').length - 1), tones: [[660, 30]] }];
    },
    page: { evaluate: async () => { calls.push(`heap-${index}`); return 10 * 1048576; } },
  }));
  // Execute the actual scenario body with sealed offline dependencies and a
  // fake clock: one 30-second tick takes no wall-clock time and starts no lab.
  const source = read('../scenarios/soak.mjs')
    .replace(/^import .*;\r?\n/gm, '')
    .replace('export async function run', 'async function run');
  const run = vm.runInNewContext(`${source}\nrun;`, {
    Date: { now: () => now }, process: { env: { SOAK_MINUTES: '0.5' } },
    sleep: async (ms) => { now += ms; }, waitAudible: async () => {},
    namespaceUsage: () => ({ rssKb: 1 }), rtp: () => ({ pcs: 1 }),
    audibleSenders: () => [0, 1, 2], createTimelineAccumulator,
    toneContinuity: (timeline, sender, options) => {
      continuity = { timeline, sender, options };
      return toneContinuity(timeline, sender, options);
    },
  });
  await run({
    lab: {
      users: async () => [{}, {}, {}], voiceRoom: async () => ({}),
      client: async (index) => clients[index],
      serverProbe: () => ({ owner: { rssKb: 1, fds: 1, workers: [] } }),
      redisSfuKeys: () => [],
    },
    measure: () => {}, record: (...args) => records.push(args),
  });
  assert.deepEqual(calls, ['drain-0', 'drain-1', 'drain-2', 'heap-0', 'heap-1', 'heap-2', 'drain-0']);
  assert.equal(continuity.sender, 1);
  assert.deepEqual(Array.from(continuity.timeline, (entry) => entry.t), [32500, 32501]);
  assert.equal(continuity.options.from, 2500);
  assert.equal(JSON.parse(records.find(([id]) => id === 'SOAK-02')[3]).audiblePct, 100);
  assert.equal(records.find(([id]) => id === 'SOAK-01')[2], 'PASS');
});

test('SOAK-01 retains the strict 1.5 growth threshold for heap and server RSS', () => {
  const source = read('../scenarios/soak.mjs');
  for (const metric of ['workerRssKb', 'ownerNodeRssKb', 'maxHeapMb']) {
    assert.ok(source.includes(`(growth.${metric}.ratio ?? 1) < 1.5`), `${metric} threshold must not change`);
  }
});

test('browser client exposes the page drain hook', () => {
  assert.match(read('./browser.mjs'), /async drainTimeline\(\) \{ return this\.page\.evaluate\(\(\) => window\.__mlDrainTimeline\(\)\); \}/);
});
