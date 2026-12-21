import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function runSynthetic({ clusterFailure = false, proxyFailure = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-mn-teardown-'));
  try {
    fs.mkdirSync(path.join(tmp,'lib'));
    fs.mkdirSync(path.join(tmp,'scenarios'));
    // This executes the ACTUAL CLI source, with only its external dependencies
    // replaced. No PostgreSQL, Redis, S3, or network daemon is launched.
    const src = fs.readFileSync(new URL('../run.mjs', import.meta.url), 'utf8');
    fs.writeFileSync(path.join(tmp,'run.mjs'),src);
    fs.writeFileSync(path.join(tmp,'known-limitations.json'),'{}');
    fs.writeFileSync(path.join(tmp,'lib/cluster.mjs'),`export class Cluster {
      constructor(){this.workDir=${JSON.stringify(path.join(tmp,'work'))};this.basePort=3100;this.nodeNames=[];this.nodes=new Map();}
      async up(){} topology(){return {test:true};}
      async down(){if(process.env.CLUSTER_DOWN_FAIL==='1') throw new Error('private failure text');}
    }`);
    fs.writeFileSync(path.join(tmp,'lib/proxy.mjs'),`export class RoutingProxy {
      constructor(){this.stats={};} async start(){} setMode(){} restore(){}
      async stop(){if(process.env.PROXY_DOWN_FAIL==='1') throw new Error('private failure text');}
    }`);
    fs.writeFileSync(path.join(tmp,'scenarios/good.mjs'),`export async function run({record}){ record('good:check','working scenario','PASS'); }`);
    const out=path.join(tmp,'result');
    const p=spawnSync(process.execPath,[path.join(tmp,'run.mjs'),'--scenarios','good','--out',out],{
      encoding:'utf8',timeout:7000,env:{...process.env,CLUSTER_DOWN_FAIL:clusterFailure?'1':'0',PROXY_DOWN_FAIL:proxyFailure?'1':'0'},
    });
    assert.ok(p.status!==null,`synthetic CLI timeout: ${p.stderr}`);
    return {code:p.status,report:JSON.parse(fs.readFileSync(path.join(out,'report.json'),'utf8')),
      markdown:fs.readFileSync(path.join(out,'report.md'),'utf8')};
  } finally {fs.rmSync(tmp,{recursive:true,force:true});}
}

test('failed cluster teardown is explicit FAIL in JSON and Markdown reports, not a false green',()=>{
  const r=runSynthetic({clusterFailure:true});
  assert.equal(r.code,1); assert.equal(r.report.summary.FAIL,1);
  assert.ok(r.report.results.some(x=>x.id==='harness:teardown'&&x.status==='FAIL'));
  assert.match(r.markdown,/harness:teardown/); assert.doesNotMatch(r.markdown,/private failure text/);
});
test('proxy cleanup failure is also visible as FAIL and stops green exit',()=>{
  const r=runSynthetic({proxyFailure:true});
  assert.equal(r.code,1); assert.ok(r.report.results.some(x=>x.id==='harness:proxy-teardown'&&x.status==='FAIL'));
});
test('successful scenario and successful teardown keep a clean PASS report',()=>{
  const r=runSynthetic(); assert.equal(r.code,0);
  assert.equal(r.report.summary.PASS,1); assert.equal(r.report.summary.FAIL,undefined);
});
test('proxy and cluster both failing are recorded independently',()=>{
  const r=runSynthetic({clusterFailure:true,proxyFailure:true});
  assert.equal(r.code,1);assert.equal(r.report.summary.FAIL,2);
  assert.ok(r.report.results.some(x=>x.id==='harness:proxy-teardown'));
  assert.ok(r.report.results.some(x=>x.id==='harness:teardown'));
});
