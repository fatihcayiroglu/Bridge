import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DEFAULT_SCENARIOS, ALLOWED_SCENARIOS, parseMediaLabOptions, validScenarioSelection } from './scenario-selection.mjs';
import { evaluateLabReport } from './acceptance-gates.mjs';

const parse = (...args) => parseMediaLabOptions(args);

test('the normal default run retains its original scenario order', () => {
  assert.deepEqual(parse().selected, [...DEFAULT_SCENARIOS]);
  assert.equal(DEFAULT_SCENARIOS.length, 9);
});

test('MEDIA-11 and opt-in diagnostics remain selectable without running them by default', () => {
  assert.deepEqual(parse('--scenarios', 'media11,imp04diag,congestion-trace,congestion,signaling-resume,audio-cost').selected,
    ['media11', 'imp04diag', 'congestion-trace', 'congestion', 'signaling-resume', 'audio-cost']);
  assert.equal(ALLOWED_SCENARIOS.length, 15);
});

test('all allowed scenarios correspond to an actual scenario module', () => {
  for (const name of ALLOWED_SCENARIOS) {
    const url = new URL(`../scenarios/${name}.mjs`, import.meta.url);
    assert.equal(existsSync(url), true, name);
  }
});

test('valid work and report paths are preserved exactly for the lab', () => {
  assert.deepEqual(parse('--work', '/tmp/isolated lab', '--scenarios', 'media11', '--out', '/tmp/report file'), {
    selected: ['media11'], workDir: '/tmp/isolated lab', outDir: '/tmp/report file',
  });
});

test('path traversal and arbitrary module names cannot become privileged imports', () => {
  for (const name of ['../lib/lab', '../../multinode/run', './e2e', 'e2e/../turn', '/tmp/evil', 'e2e.mjs', 'not-in-allowlist', 'toString', '__proto__']) {
    assert.throws(() => parse('--scenarios', name), /invalid media-lab scenario/);
    assert.equal(validScenarioSelection([name]), false);
  }
});

test('empty, duplicated, or broken scenario lists are rejected', () => {
  for (const name of ['', 'e2e,', ',e2e', 'e2e,,turn', 'e2e,e2e']) {
    assert.throws(() => parse('--scenarios', name));
  }
  assert.equal(validScenarioSelection([]), false);
  assert.equal(validScenarioSelection(['turn', 'turn']), false);
});

test('missing, extra, and repeated CLI options are rejected before lab setup', () => {
  for (const args of [
    ['--scenarios'], ['--scenarios', '--out', '/tmp/r'],
    ['--work', ''], ['--work', '--scenarios', 'turn'],
    ['--scenarios', 'turn', '--scenarios', 'media11'],
    ['--unknown', 'anything'], ['random'], ['--scenarios', 'turn', 'stray'],
  ]) assert.throws(() => parse(...args));
  assert.throws(() => parse(null), TypeError);
});

test('external report validation cannot accept a fabricated unknown scenario', () => {
  const selected = ['../lib/lab'];
  assert.equal(evaluateLabReport([{scenario: selected[0], id:'PASS', status:'PASS'}], selected).ok, false);
});

test('invalid CLI input fails with exit 2 before creating a work or report directory', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'bridge-medialab-preflight-'));
  try {
    const workDir = path.join(tmp, 'never-created-work');
    const outDir = path.join(tmp, 'never-created-report');
    const script = new URL('../run.mjs', import.meta.url);
    for (const invalid of ['../lib/lab', 'e2e,turn,../../lib/net', 'unknown', 'media11,media11']) {
      const result = spawnSync(process.execPath, [script.pathname, '--scenarios', invalid, '--work', workDir, '--out', outDir], {encoding:'utf8',timeout:5000});
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /BLOCKED: invalid media-lab arguments/);
      assert.equal(existsSync(workDir), false);
      assert.equal(existsSync(outDir), false);
    }
  } finally { rmSync(tmp, {recursive:true, force:true}); }
});
