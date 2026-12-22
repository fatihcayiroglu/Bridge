import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const cli = new URL('./summarize-probation.mjs', import.meta.url).pathname;
function sample(srtp, worker = '/auth/worker') {
  const rows = [JSON.stringify({mediasoup:'3.31.0',workerBin:worker})];
  for (let i = 1; i <= 6; i++) rows.push(JSON.stringify({
    trial:i,srtp,srtpWarn:0,
    C1:{probes:5,beforeC2:3,afterC2:2,nonContiguous:0,preC2NonContiguous:0,postC2NonContiguous:0},
    C2:{probes:2,beforeC2:0,afterC2:2,nonContiguous:0,preC2NonContiguous:0,postC2NonContiguous:0},
  }));
  return rows.join('\n')+'\n';
}
function invoke(suppliedWorker, actualWorker='/auth/worker') {
  const dir = mkdtempSync(join(tmpdir(),'bridge-probation-cli-'));
  try {
    writeFileSync(join(dir,'repro-candidate-srtp0.jsonl'), sample(false,actualWorker));
    writeFileSync(join(dir,'repro-candidate-srtp1.jsonl'), sample(true,actualWorker));
    writeFileSync(join(dir,'repro-candidate-srtp1.err'), '');
    return spawnSync(process.execPath,[cli,dir,'candidate',...suppliedWorker],{encoding:'utf8'});
  } finally {rmSync(dir,{recursive:true,force:true});}
}

test('CLI binds both fingerprint arms to independently specified worker path',()=>{
  const ok = invoke(['/auth/worker']);
  assert.equal(ok.status,0,ok.stdout+ok.stderr);
  const fail = invoke(['/some-other/worker']);
  assert.equal(fail.status,2,fail.stdout+fail.stderr);
  assert.match(fail.stderr,/BLOCKED/);
});

test('CLI refuses a missing owner-supplied worker path',()=>{
  const out = invoke([]);
  assert.equal(out.status,2,out.stdout+out.stderr);
  assert.match(out.stderr,/usage/);
});
