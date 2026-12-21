import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const checker = new URL('./check-acceptance.mjs', import.meta.url).pathname;
const plan = {cycles:2,resumeLimitMs:15000,congestionKbps:64,squeezeMs:20000};
const cycle = (n) => ({cycle:n,warmMs:1200,impairmentObserved:true,
  squeezeReceiverKbps:42,squeezeElapsedMs:20200,resumeAtoB:2500,resumeBtoA:3200});
const base = {
  selected:['media11'], teardown:{status:'PASS'},
  summary:{PASS:3,FAIL:0,BLOCKED:0,SKIPPED:0,INFO:0},
  verdict:{ok:true},
  results:['M11-04','M11-01','M11-02'].map((id)=>({scenario:'media11',id,status:'PASS'})),
};
function invoke(rows, documentedPlan = plan, suppliedArgs = ['2','15000','64','20000']) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-media11-provenance-'));
  try {
    const f = join(dir,'report.json');
    const measurements = {'media11.media11.cycles':{value:rows}};
    if (documentedPlan !== undefined) measurements['media11.media11.plan']={value:documentedPlan};
    writeFileSync(f,JSON.stringify({...base,measurements}));
    return spawnSync(process.execPath,[checker,'report',f,'media11',...suppliedArgs],{encoding:'utf8'});
  } finally { rmSync(dir,{recursive:true,force:true}); }
}
test('independent gate accepts separate complete bounded cycles', () => {
  const out = invoke([cycle(1),cycle(2)]);
  assert.equal(out.status,0,out.stdout+out.stderr);
});
test('independent gate rejects a replayed cycle with unchanged ID', () => {
  assert.equal(invoke([cycle(1),cycle(1)]).status,1);
});
test('independent gate rejects missing measured throughput despite PASS labels', () => {
  const row=cycle(1);delete row.squeezeReceiverKbps;
  assert.equal(invoke([row,cycle(2)]).status,1);
});
test('independent gate rejects insufficient observed impairment time', () => {
  assert.equal(invoke([{...cycle(1),squeezeElapsedMs:800},cycle(2)]).status,1);
});
test('independent gate rejects a report bound to a different squeeze plan', () => {
  assert.equal(invoke([cycle(1),cycle(2)],{...plan,congestionKbps:128}).status,1);
});
test('independent gate refuses absent or null plan provenance', () => {
  assert.equal(invoke([cycle(1),cycle(2)],null).status,1);
});
test('independent gate refuses caller-supplied plan omissions', () => {
  assert.equal(invoke([cycle(1),cycle(2)],plan,['2','15000']).status,1);
});
