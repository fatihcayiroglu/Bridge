import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const source = readFileSync(new URL('../mediasoup-candidate-acceptance.sh', import.meta.url), 'utf8');
const fn = source.match(/^batch\(\) \{[\s\S]*?^\}/m)?.[0];
assert.ok(fn, 'batch function must remain testable');

// Execute the actual extracted shell function with a fake `timeout` executable.
// No browser/worker/network is started: only the gate and exit-code propagation run.
function isolatedBatch(timeoutExit) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-acceptance-shell-'));
  try {
    mkdirSync(join(dir, 'bin'));
    const timeout = join(dir, 'bin', 'timeout');
    writeFileSync(timeout, `#!/bin/sh\nexit ${timeoutExit}\n`); chmodSync(timeout, 0o755);
    const worker = join(dir, 'worker'); writeFileSync(worker, 'sentinel');
    const sha = createHash('sha256').update('sentinel').digest('hex');
    const code = `set -u\nOUT=${JSON.stringify(dir)}\nCANDIDATE=${JSON.stringify(dir)}\nWORKER_BIN=${JSON.stringify(worker)}\nEXPECTED=${JSON.stringify(sha)}\nclean() { return 0; }\nnote() { :; }\nblocked() { echo "BLOCKED: $*"; exit 2; }\n${fn}\nbatch check media11 ''\n`;
    return spawnSync('bash', ['-c', code], {encoding:'utf8',env:{...process.env,PATH:join(dir, 'bin')+':'+process.env.PATH}});
  } finally { rmSync(dir,{recursive:true,force:true}); }
}
test('shell batch propagates nonzero lab exit instead of masking it', () => {
  const r = isolatedBatch(1);
  assert.equal(r.status,2, r.stderr);
  assert.match(r.stdout,/BLOCKED: batch check returned exit=1/);
});
test('shell batch rejects exit-zero runs with no fresh report', () => {
  const r = isolatedBatch(0);
  assert.equal(r.status,2, r.stderr);
  assert.match(r.stdout,/BLOCKED: batch check report invalid/);
});

test('baseline fingerprint uses its own library and triggers overlap after the first probe', () => {
  const repro = source.match(/^repro\(\) \{[\s\S]*?^\}/m)?.[0];
  assert.ok(repro);
  const dir = mkdtempSync(join(tmpdir(), 'bridge-fingerprint-routing-'));
  try {
    const baseline = join(dir, 'baseline'), candidate = join(dir, 'candidate');
    mkdirSync(join(dir, 'bin'));
    const timeout = join(dir, 'bin', 'timeout');
    writeFileSync(timeout, '#!/bin/sh\nshift\nexec "$@"\n'); chmodSync(timeout, 0o755);
    for (const tree of [baseline, candidate]) {
      mkdirSync(join(tree, 'scripts/medialab/repro'), { recursive: true });
      writeFileSync(join(tree, 'scripts/medialab/repro/probation-shared-seq.mjs'),
        'console.log(JSON.stringify({cwd:process.cwd(),worker:process.env.MEDIASOUP_WORKER_BIN,overlap:process.env.REPRO_OVERLAP,delay:process.env.REPRO_DELAY_MS,run:process.env.REPRO_RUN_MS,trials:process.argv[2]}));\n');
      writeFileSync(join(tree, 'scripts/medialab/lib-placeholder'), '');
    }
    mkdirSync(join(candidate, 'scripts/medialab/lib'));
    writeFileSync(join(candidate, 'scripts/medialab/lib/summarize-probation.mjs'),
      "import fs from 'node:fs'; console.log(fs.readFileSync(process.argv[2]+'/repro-'+process.argv[3]+'-srtp0.jsonl','utf8').trim());\n");
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    const code = `set -u\nOUT=${quote(dir)}\nCANDIDATE=${quote(candidate)}\n${repro}\nrepro baseline /baseline-worker ${quote(baseline)}\n`;
    const r = spawnSync('bash', ['-c', code], { encoding: 'utf8', env: { ...process.env, PATH: join(dir, 'bin') + ':' + process.env.PATH } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { cwd: join(baseline, 'scripts/medialab/repro'), worker: '/baseline-worker', overlap: '1', delay: '3000', run: '5000', trials: '6' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
