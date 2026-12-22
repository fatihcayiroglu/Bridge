import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolated command doubles; no real Redis/PostgreSQL service is contacted.
const clusterUrl = new URL('./cluster.mjs', import.meta.url).href;
function simulate(action, { spoof = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cluster-owned-'));
  try {
    const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
    const trace = path.join(root, 'trace'); fs.writeFileSync(trace, '');
    const redisServer = `#!${process.execPath}\nimport net from 'node:net';\nimport fs from 'node:fs';\nfs.appendFileSync(process.env.OWN_TRACE, 'redis-server '+process.argv.slice(2).join(' ')+'\\n');\nif (process.argv.includes('--version')) { console.log('fake redis-server 1'); process.exit(0); }\nconst port=Number(process.argv[process.argv.indexOf('--port')+1]);\nconst server=net.createServer((socket)=>socket.end());\nserver.listen(port,'127.0.0.1',()=>fs.writeFileSync(process.env.REDIS_MOCK_PID_FILE,String(process.pid)));\nprocess.on('SIGTERM',()=>server.close(()=>process.exit(0)));\nprocess.on('SIGCONT',()=>{});\n`;
    fs.writeFileSync(path.join(bin, 'redis-server'), redisServer, { mode: 0o755 });
    fs.writeFileSync(path.join(bin,'redis-cli'), `#!/bin/sh\nprintf 'redis-cli %s\\n' "$*" >> "$OWN_TRACE"\ncase "$*" in\n  *'INFO server') if [ "$REDIS_SPOOF" = 1 ]; then printf 'process_id:999999\\n'; elif [ -f "$REDIS_MOCK_PID_FILE" ]; then printf 'process_id:%s\\n' "$(cat "$REDIS_MOCK_PID_FILE")"; fi ;;\nesac\nexit 0\n`, { mode: 0o755 });
    for (const command of ['pg_ctl','initdb','postgres']) fs.writeFileSync(path.join(bin,command),`#!/bin/sh\nprintf '%s %s\\n' ${command} "$*" >> "$OWN_TRACE"\nexit 0\n`,{mode:0o755});
    const script = `
import fs from 'node:fs'; import path from 'node:path'; import net from 'node:net';
import { Cluster } from ${JSON.stringify(clusterUrl)};
const c = new Cluster({workDir:${JSON.stringify(root)}, redisPort:0});
const mode=${JSON.stringify(action)};
let result='ok'; let details={};
const foreignDir=${JSON.stringify(path.join(root,'foreign-pg'))};
if (mode.startsWith('pg-')) { c._pgDir=foreignDir; c.pgBin=${JSON.stringify(bin)}; fs.mkdirSync(path.join(foreignDir,'data'),{recursive:true}); fs.writeFileSync(path.join(foreignDir,'sentinel'),'foreign'); }
const portServer = net.createServer((socket)=>socket.end());
if (mode==='redis-preexisting') { await new Promise(r=>portServer.listen(0,'127.0.0.1',r)); c.redisPort=portServer.address().port; }
else { await new Promise(r=>portServer.listen(0,'127.0.0.1',r)); c.redisPort=portServer.address().port; await new Promise(r=>portServer.close(r)); }
try {
 if (mode==='down-unowned' || mode==='pg-down-unowned') await c.down();
 else if (mode==='stop-unowned') await c.stopRedis();
 else if (mode==='pg-stop') c.stopPostgres('fast');
 else if (mode==='pg-restart') c.restartPostgres();
 else if (mode==='pg-existing') await c.startPostgres();
 else if (mode==='redis-preexisting' || mode==='redis-spoof') await c.startRedis();
 else if (mode==='redis-lifecycle') { await c.startRedis(); details.pid=c.redisProc?.pid; await c.stopRedis(); details.stopped=!c.redisProc; await c.down(); }
} catch(e) { result='blocked'; }
if (mode==='redis-spoof') { try { await c.down(); } catch {} }
if (mode==='redis-preexisting') await new Promise(r=>portServer.close(r));
console.log(JSON.stringify({result,details,sentinel:fs.existsSync(path.join(foreignDir,'sentinel'))}));
`;
    const r=spawnSync(process.execPath,['--input-type=module','-e',script],{
      cwd:root, encoding:'utf8',timeout:15000,env:{...process.env,PATH:bin+path.delimiter+process.env.PATH,
        OWN_TRACE:trace,REDIS_MOCK_PID_FILE:path.join(root,'redis.pid'),REDIS_SPOOF:spoof?'1':'0'},
    });
    assert.equal(r.status,0,`action=${action}: ${r.stderr} ${r.stdout}`);
    return {...JSON.parse(r.stdout.trim().split('\n').at(-1)), trace:fs.readFileSync(trace,'utf8')};
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
}

test('cluster teardown never sends Redis SHUTDOWN without ownership',()=>{
 const r=simulate('down-unowned'); assert.equal(r.result,'ok'); assert.doesNotMatch(r.trace,/redis-cli.*SHUTDOWN/);
});
test('direct stopRedis cannot shut down an unowned Redis',()=>{
 const r=simulate('stop-unowned'); assert.doesNotMatch(r.trace,/redis-cli.*SHUTDOWN/);
});
test('pre-existing Redis port blocks spawn rather than proving readiness via a foreign socket',()=>{
 const r=simulate('redis-preexisting'); assert.equal(r.result,'blocked'); assert.doesNotMatch(r.trace,/redis-server --port/);
});
test('Redis identity mismatch prevents startup acceptance',()=>{
 const r=simulate('redis-spoof',{spoof:true}); assert.equal(r.result,'blocked');
});
test('owned Redis starts and stops without sending SHUTDOWN to a port',()=>{
 const r=simulate('redis-lifecycle'); assert.equal(r.result,'ok'); assert.ok(r.details.pid>1); assert.equal(r.details.stopped,true);
 assert.doesNotMatch(r.trace,/redis-cli.*SHUTDOWN/);
});
test('unowned PostgreSQL pg_ctl cannot be stopped',()=>{
 const r=simulate('pg-stop'); assert.equal(r.result,'blocked'); assert.doesNotMatch(r.trace,/pg_ctl/); assert.equal(r.sentinel,true);
});
test('unowned PostgreSQL pg_ctl cannot be restarted',()=>{
 const r=simulate('pg-restart'); assert.equal(r.result,'blocked'); assert.doesNotMatch(r.trace,/pg_ctl/); assert.equal(r.sentinel,true);
});
test('pre-existing PostgreSQL data directory is not adopted',()=>{
 const r=simulate('pg-existing'); assert.equal(r.result,'blocked'); assert.doesNotMatch(r.trace,/pg_ctl/); assert.equal(r.sentinel,true);
});
test('cluster teardown leaves pre-existing PostgreSQL data directory untouched',()=>{
 const r=simulate('pg-down-unowned'); assert.equal(r.result,'ok'); assert.doesNotMatch(r.trace,/pg_ctl/); assert.equal(r.sentinel,true);
});
