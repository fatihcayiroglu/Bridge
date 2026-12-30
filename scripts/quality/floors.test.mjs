// scripts/quality/floors.test.mjs — thresholds can rise but never fall (directive 46).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { check, clientThresholds, lowered } from './floors.mjs';

const real = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('the repository meets every recorded floor', () => {
  assert.deepEqual(check(), []);
});

test('reads the client thresholds from the vitest config', () => {
  assert.deepEqual(clientThresholds('coverage: { thresholds: {\n statements: 94,\n branches:   90,\n functions: 93,\n lines: 95,\n } }'),
    { statements: 94, branches: 90, functions: 93, lines: 95 });
});

test('a lowered or removed threshold is caught, a raised one is fine', () => {
  assert.deepEqual(lowered({ global: { lines: 90, branches: 90 } }, { global: { lines: 92, branches: 90 } }, 's'), []);
  assert.deepEqual(lowered({ global: { lines: 90, branches: 90 } }, { global: { lines: 89 } }, 's'),
    ['s.global.lines: 89 is below the floor 90', 's.global.branches: removed (was 90)']);
});

test('a loosened audio limit, a moved pin and a deleted gate are caught', () => {
  const files = {
    'server/package.json': JSON.stringify({ optionalDependencies: { mediasoup: '3.35.0' }, jest: { coverageThreshold: JSON.parse(real('server/package.json')).jest.coverageThreshold } }),
    'client/vitest.config.mts': real('client/vitest.config.mts'),
    'prototypes/gpui-client/bridge-voice/tests/playback_timing.rs': 'if silence_ms >= 5.0 {',
  };
  const found = check({ readFile: (p) => files[p], exists: (p) => p !== 'scripts/require-no-skipped-tests.js' });
  assert.ok(found.some((f) => f.includes('mediasoup: 3.35.0 instead of 3.34.0')));
  assert.ok(found.some((f) => f.includes('no silence of 2 ms or more')));
  assert.ok(found.includes('scripts/require-no-skipped-tests.js: gate script removed'));
});
