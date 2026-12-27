// scripts/acceptance/platform-matrix.test.mjs — the acceptance matrix accounts for every platform, and a build
// never counts as working (directive 45, rule 35).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { problems, table } from './platform-matrix.mjs';

const matrix = JSON.parse(readFileSync(new URL('../../docs/acceptance/platform-matrix.json', import.meta.url), 'utf8'));
const tiny = () => ({
  platforms: ['windows', 'android'],
  evidence: {
    run: { workflow: 'w.yml', jobs: ['job'], kind: 'runs', platforms: ['windows'], tests: ['t.mjs'], what: 'runs' },
    pkg: { workflow: 'w.yml', jobs: ['job'], kind: 'builds', platforms: ['windows', 'android'], tests: [], what: 'built' },
  },
  capabilities: { startup: { windows: { state: 'automated', evidence: ['run'] }, android: { state: 'physical', evidence: [], note: 'device' } } },
});
const fake = { exists: (p) => p === 't.mjs', workflow: (f) => { if (f !== 'w.yml') throw new Error('no'); return 'jobs:\n  job:\n    runs-on: x\n'; } };

test('the real matrix is sound: every path, workflow and job it names exists', () => {
  assert.deepEqual(problems(matrix), []);
  for (const p of matrix.platforms) for (const row of Object.values(matrix.capabilities)) assert.ok(row[p], p);
});

test('a small sound matrix passes', () => {
  assert.deepEqual(problems(tiny(), fake), []);
});

test('a capability that was only built cannot be called automated', () => {
  const m = tiny();
  m.capabilities.startup.android = { state: 'automated', evidence: ['pkg'] };
  assert.ok(problems(m, fake).includes('startup / android: automated rests only on builds'));
});

test('evidence cannot stand for a platform it did not run on, and a gap must say why', () => {
  const m = tiny();
  m.capabilities.startup.android = { state: 'automated', evidence: ['run'] };
  m.capabilities.startup.windows = { state: 'gap', evidence: [] };
  const found = problems(m, fake);
  assert.ok(found.includes('startup / android: run does not cover android'));
  assert.ok(found.includes('startup / windows: gap needs a note saying why'));
});

test('a missing test, workflow or job is caught', () => {
  const m = tiny();
  m.evidence.run.tests = ['gone.mjs'];
  m.evidence.run.jobs = ['other'];
  const found = problems(m, fake);
  assert.ok(found.includes('evidence run: gone.mjs does not exist'));
  assert.ok(found.includes('evidence run: job other is not in w.yml'));
});

test('the generated table is the one in the repository', () => {
  assert.equal(readFileSync(new URL('../../docs/acceptance/PLATFORM-MATRIX.md', import.meta.url), 'utf8'), table(matrix));
});
