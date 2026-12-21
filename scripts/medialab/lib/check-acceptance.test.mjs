import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REQUIRED_IMPAIRMENT_PROFILES } from './impairment-gates.mjs';
const tool = fileURLToPath(new URL('./check-acceptance.mjs', import.meta.url));
function check(results, scenarios = 'turn', summary, measurements) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-media-gates-'));
  try {
    const f = join(dir, 'report.json');
    writeFileSync(f, JSON.stringify({ results, summary, measurements, selected: scenarios.split(','), teardown: {status:'PASS'}, verdict: {ok:true} }));
    return spawnSync(process.execPath, [tool, 'report', f, scenarios], {encoding:'utf8'});
  } finally { rmSync(dir, {recursive:true, force:true}); }
}
const r = (status, scenario='turn') => ({ status, scenario });
const summary = {PASS:1,FAIL:0,BLOCKED:0,SKIPPED:0,INFO:0};
const impairmentChecks = ['IMP-02', 'IMP-03', 'IMP-04', ...[2, 5, 10, 20, 40].map(n => `IMP-INT-${n}s`)]
  .map(id => ({ ...r('PASS', 'impair'), id }));
const impairmentSummary = { ...summary, PASS: impairmentChecks.length };

test('impairment acceptance refuses PASS labels from a profile subset', () => {
  const audio = { toneAudiblePct: 100, concealedPct: 0 };
  const measurements = { 'impair.profile.baseline': {
    value: { profile: 'baseline', downlink_AtoB: audio, uplink_BtoA: audio },
  } };
  const result = check(impairmentChecks, 'impair', impairmentSummary, measurements);
  assert.equal(result.status, 1, result.stdout + result.stderr);
});

test('impairment acceptance requires every measured profile and rechecks audio thresholds', () => {
  const healthy = { toneAudiblePct: 100, concealedPct: 0 };
  const measurements = Object.fromEntries(REQUIRED_IMPAIRMENT_PROFILES.map(profile => [`impair.profile.${profile}`, {
    value: { profile, downlink_AtoB: healthy, uplink_BtoA: healthy },
  }]));
  const verdict = (expectedMeasurements, results = impairmentChecks, counts = impairmentSummary) =>
    check(results, 'impair', counts, expectedMeasurements);
  const complete = verdict(measurements);
  assert.equal(complete.status, 0, complete.stdout + complete.stderr);

  const key = 'impair.profile.bw-comfortable-2000k';
  const row = measurements[key].value;
  const belowThreshold = { ...measurements, [key]: { value: { ...row, uplink_BtoA: { ...healthy, toneAudiblePct: 94.7 } } } };
  assert.match(verdict(belowThreshold).stdout, /mild-profile audio failed: bw-comfortable-2000k/);
  const unmeasured = { ...measurements, [key]: { value: { ...row, downlink_AtoB: { concealedPct: 0 } } } };
  assert.match(verdict(unmeasured).stdout, /missing valid bidirectional audio evidence: bw-comfortable-2000k/);
  assert.match(verdict(measurements, impairmentChecks.slice(0, -1), { ...impairmentSummary, PASS: 7 }).stdout,
    /required impair check lacks PASS: IMP-INT-40s/);
});
test('CLI passes a complete report', () => {
  const res=check([r('PASS')], 'turn', summary);
  assert.equal(res.status,0,res.stdout+res.stderr);
});
test('CLI fails on a blocked row or missing scenario', () => {
  assert.equal(check([r('PASS'),r('BLOCKED')], 'turn', {...summary,BLOCKED:1}).status,1);
  assert.equal(check([r('PASS')], 'turn,media11', summary).status,1);
});
test('CLI fails if declared PASS count disagrees with rows or report is missing', () => {
  assert.equal(check([r('PASS')], 'turn', {...summary,PASS:5}).status,1);
  assert.equal(check([r('PASS')], 'turn', null).status,1);
});
test('CLI rejects incomplete fingerprint evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-media-fingerprint-'));
  try {
    const a = join(dir,'a.json'), b=join(dir,'b.json');
    const base = {label:'baseline',trials:12,plainTrials:6,srtpTrials:6,sharedCounterTrials:1,plainRefusedTrials:0,srtpRefusedTrials:1,indexTooOldWarnings:1};
    writeFileSync(a,JSON.stringify(base));
    writeFileSync(b,JSON.stringify({...base,label:'candidate',sharedCounterTrials:0,srtpRefusedTrials:0,indexTooOldWarnings:0}));
    assert.equal(spawnSync(process.execPath,[tool,'fingerprints',a,b]).status,0);
    writeFileSync(b,JSON.stringify({...base,label:'candidate',trials:0,sharedCounterTrials:0,srtpRefusedTrials:0,indexTooOldWarnings:0}));
    assert.equal(spawnSync(process.execPath,[tool,'fingerprints',a,b]).status,1);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});


test('CLI rejects a report from another scenario even if PASS rows are transplanted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-media-selection-'));
  try {
    const f = join(dir, 'report.json');
    writeFileSync(f, JSON.stringify({ selected: ['turn'], teardown: {status:'PASS'}, summary, verdict: {ok:true}, results: [r('PASS')] }));
    const out = spawnSync(process.execPath, [tool, 'report', f, 'media11'], {encoding:'utf8'});
    assert.equal(out.status, 1, out.stdout + out.stderr);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('CLI rejects absent recorded verdict and scenario selection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-media-selection-'));
  try {
    const f = join(dir, 'report.json');
    writeFileSync(f, JSON.stringify({ summary, results: [r('PASS')] }));
    const out = spawnSync(process.execPath, [tool, 'report', f, 'media11'], {encoding:'utf8'});
    assert.equal(out.status, 1, out.stdout + out.stderr);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('MEDIA-11 report gate requires measured cycles, not just three PASS labels', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-media-cycles-'));
  try {
    const f = join(dir,'report.json');
    const results = ['M11-04','M11-01','M11-02'].map((id) => ({scenario:'media11',id,status:'PASS'}));
    const base = {selected:['media11'], teardown:{status:'PASS'}, summary:{...summary,PASS:3}, verdict:{ok:true}, results};
    const run = (report) => { writeFileSync(f,JSON.stringify(report)); return spawnSync(process.execPath,[tool,'report',f,'media11','2','15000','64','20000'],{encoding:'utf8'}); };
    assert.equal(run(base).status,1,'PASS labels alone cannot prove MEDIA-11');
    const measurements = {'media11.media11.plan': {value:{cycles:2,resumeLimitMs:15000,congestionKbps:64,squeezeMs:20000}},'media11.media11.cycles': {value:[
      {cycle:1,warmMs:1000,impairmentObserved:true,squeezeReceiverKbps:45,squeezeElapsedMs:20100,resumeAtoB:2000,resumeBtoA:2500},
      {cycle:2,warmMs:1000,impairmentObserved:true,squeezeReceiverKbps:45,squeezeElapsedMs:20100,resumeAtoB:2100,resumeBtoA:2600},
    ]}};
    assert.equal(run({...base,measurements}).status,0,'complete independent measurements should pass');
    assert.equal(run({...base,measurements:{'media11.media11.cycles':{value:measurements['media11.media11.cycles'].value.slice(0,1)}}}).status,1);
    assert.equal(run({...base,measurements:{'media11.media11.cycles':{value:[measurements['media11.media11.cycles'].value[0], {...measurements['media11.media11.cycles'].value[1],resumeBtoA:25000}]}}}).status,1);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('MEDIA-11 CLI rejects omitted or malformed cycle target', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-media-cycles-'));
  try {
    const f=join(dir,'report.json');
    writeFileSync(f,JSON.stringify({selected:['media11'],results:[{scenario:'media11',id:'M11-01',status:'PASS'}],summary,verdict:{ok:true}}));
    assert.equal(spawnSync(process.execPath,[tool,'report',f,'media11'],{encoding:'utf8'}).status,1);
    assert.equal(spawnSync(process.execPath,[tool,'report',f,'media11','0','15000'],{encoding:'utf8'}).status,1);
  } finally {rmSync(dir,{recursive:true,force:true});}
});


test('CLI rejects fabricated PASS without verified teardown proof', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-media-teardown-'));
  try {
    const f = join(dir, 'report.json');
    const base = { selected: ['turn'], summary, verdict: {ok:true}, results: [r('PASS')] };
    const run = (data) => { writeFileSync(f, JSON.stringify(data)); return spawnSync(process.execPath, [tool,'report',f,'turn'], {encoding:'utf8'}); };
    assert.equal(run(base).status, 1, 'old PASS report without teardown proof must be rejected');
    assert.equal(run({...base,teardown:{status:'FAIL', reason:'timeout'}}).status, 1);
    assert.equal(run({...base,teardown:{status:'PASS', reason:'error'}}).status, 1);
    assert.equal(run({...base,teardown:{status:'PASS'}}).status, 0);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
