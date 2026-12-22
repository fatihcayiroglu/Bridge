import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {spawn,spawnSync} from 'node:child_process';
import {request as httpRequest} from 'node:http';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {startDemoServer} from '../server.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
let server,alice,bob,url;
before(async()=>{
 server=await startDemoServer();
 [alice,bob]=server.invitations;
 url=server.url;
});
after(async()=>{await server?.close();});
async function req(invitation,path,{method='GET',body,origin,host}={}) {
 const headers={...(invitation?{Authorization:`Bearer ${invitation.token}`}:{})};
 if(body!==undefined){headers['Content-Type']='application/json';}
 if(origin)headers.Origin=origin;
 if(host)headers.Host=host;
 const response=await fetch(new URL(path,url),{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
 return{status:response.status,headers:response.headers,data:await response.json()};
}
async function shoot(invitation,state,vector={x:3,y:0},extras={}){
 return req(invitation,'/api/shot',{method:'POST',body:{sessionId:state.sessionId,version:state.version,vector,...extras}});
}

test('two distinct, unguessable invite links and localhost-only listener',()=>{
 assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/$/);
 assert.notEqual(alice.token,bob.token);
 for(const p of [alice,bob]){
   assert.match(p.token,/^[a-f0-9]{64}$/);
   assert.ok(p.url.startsWith(url+'#invite='));
 }
});
test('server serves real WebGL demo modules with restrictive browser headers',async()=>{
 const html=await fetch(url);
 assert.equal(html.status,200);
 const body=await html.text();
 assert.ok(body.includes('Bridge Mini Golf'));
 assert.ok(body.includes('/client.js'));
 assert.ok(html.headers.get('content-security-policy').includes("script-src 'self'"));
 assert.equal(html.headers.get('referrer-policy'),'no-referrer');
 for(const path of ['/client.js','/core.mjs','/renderer.mjs']){
   const r=await fetch(new URL(path,url));
   assert.equal(r.status,200,path);
   assert.match(r.headers.get('content-type'),/javascript/);
   assert.ok((await r.text()).length>200);
 }
 assert.ok(!(body.includes(alice.token)||body.includes(bob.token)));
});
test('unauthorized requests rejected; bearer grants map to trusted server identities',async()=>{
 assert.equal((await req(null,'/api/state')).status,401);
 assert.equal((await req({token:'0'.repeat(64)},'/api/state')).status,401);
 const a=await req(alice,'/api/state');const b=await req(bob,'/api/state');
 assert.equal(a.status,200);assert.equal(b.status,200);
 assert.equal(a.data.you,'alice');assert.equal(b.data.you,'bob');
 assert.deepEqual(a.data.snapshot,b.data.snapshot);
 assert.equal(a.data.snapshot.players.length,2);
});
test('origin and Host validation reject cross-origin attempts',async()=>{
 const wrong=await req(alice,'/api/state',{origin:'https://malicious.example'});
 assert.equal(wrong.status,403);
 const host=await new Promise((resolve,reject)=>{
   const r=httpRequest(url+'api/state',{headers:{Host:'attacker.invalid',Authorization:`Bearer ${alice.token}`}},response=>{response.resume();response.on('end',()=>resolve(response.statusCode));});
   r.once('error',reject);r.end();
 });
 assert.equal(host,403);
 const acceptable=await req(alice,'/api/state',{origin:url.slice(0,-1)});
 assert.equal(acceptable.status,200);
});
test('real two-client play: denied wrong turn, trusted actor, sync, replay and stale version',async()=>{
 const init=(await req(alice,'/api/state')).data.snapshot;
 assert.equal((await shoot(bob,init)).status,409);
 const done=await shoot(alice,init,{x:3,y:0},{actorId:'bob',strokes:-100});
 assert.equal(done.status,200);
 assert.equal(done.data.snapshot.players[0].strokes,1);
 assert.equal(done.data.snapshot.players[1].strokes,0);
 assert.equal(done.data.snapshot.currentPlayerId,'bob');
 assert.equal((await shoot(alice,init)).status,409);
 assert.equal((await shoot(bob,init)).status,409);
 const other=(await req(bob,'/api/state')).data.snapshot;
 assert.deepEqual(other,done.data.snapshot);
 const next=await shoot(bob,other,{x:2,y:0});
 assert.equal(next.status,200);
 assert.equal(next.data.snapshot.currentPlayerId,'alice');
 assert.equal(next.data.snapshot.version,init.version+2);
 assert.equal(server.acceptedShots,2);
});
test('invalid and dangerous vectors rejected without state mutation',async()=>{
 const init=(await req(alice,'/api/state')).data.snapshot;
 const badVectors=[null,{x:0,y:0},{x:Infinity,y:0},{x:-9,y:0},{x:'3',y:0},{x:0.01,y:0},[],{},0];
 for(const vector of badVectors){
  const bad=await shoot(alice,init,vector);
  assert.equal(bad.status,400,JSON.stringify(vector));
 }
 const body={sessionId:init.sessionId,version:init.version,vector:{x:3,y:0},garbage:'A'.repeat(2048)};
 assert.equal((await req(alice,'/api/shot',{method:'POST',body})).status,400);
 assert.equal((await req(alice,'/api/shot',{method:'POST',body:{...body,garbage:undefined}})).status,200);
 assert.equal((await req(alice,'/api/state')).data.snapshot.version,init.version+1);
});
test('reset is host-only, creates a fresh session ID and prevents old packet replay',async()=>{
 const old=(await req(alice,'/api/state')).data.snapshot;
 const denied=await req(bob,'/api/reset',{method:'POST',body:{sessionId:old.sessionId}});
 assert.equal(denied.status,403);
 const reset=await req(alice,'/api/reset',{method:'POST',body:{sessionId:old.sessionId}});
 assert.equal(reset.status,200);
 const fresh=reset.data.snapshot;
 assert.equal(fresh.version,0);
 assert.notEqual(fresh.sessionId,old.sessionId);
 assert.deepEqual(fresh.players.map(p=>p.strokes),[0,0]);
 const stale=await shoot(alice,old,{x:2,y:0});
 assert.equal(stale.status,409);
 assert.equal(stale.data.error,'stale_round');
 assert.equal((await req(bob,'/api/state')).data.snapshot.sessionId,fresh.sessionId);
});
test('invalid content type and malformed JSON rejected',async()=>{
 const snapshot=(await req(alice,'/api/state')).data.snapshot;
 const invalid=await fetch(new URL('/api/shot',url),{method:'POST',headers:{Authorization:`Bearer ${alice.token}`,'Content-Type':'text/plain'},body:'x'});
 assert.equal(invalid.status,400);
 const malformed=await fetch(new URL('/api/shot',url),{method:'POST',headers:{Authorization:`Bearer ${alice.token}`,'Content-Type':'application/json'},body:'{not json'});
 assert.equal(malformed.status,400);
 assert.equal((await req(alice,'/api/state')).data.snapshot.version,snapshot.version);
});
test('TypeScript round and local 3D WebGL renderer are shared verbatim in network build',()=>{
 const core=readFileSync(resolve(root,'generated/core.mjs'),'utf8');
 const render=readFileSync(resolve(root,'generated/renderer.mjs'),'utf8');
 assert.ok(core.includes('class MiniGolfRound'));
 assert.ok(render.includes('class WebGLCourse'));
 assert.ok(render.includes('import { STARTER_COURSE }'));
 const before=[core,render];
 const proc=spawnSync(process.execPath,[resolve(root,'build-online.mjs')],{encoding:'utf8'});
 assert.equal(proc.status,0,proc.stderr||proc.stdout);
 assert.deepEqual([readFileSync(resolve(root,'generated/core.mjs'),'utf8'),readFileSync(resolve(root,'generated/renderer.mjs'),'utf8')],before);
});

test('builds running at the same time all succeed and leave the same modules',{timeout:60000},async()=>{
  const games=resolve(root,'generated/games');
  const read=()=>readdirSync(games).filter(f=>f.endsWith('.mjs')).sort().map(f=>[f,readFileSync(resolve(games,f),'utf8')]);
  const before=read();
  writeFileSync(resolve(games,'zz-removed-game.mjs'),'export {};\n');
  const build=()=>new Promise(done=>{
    const child=spawn(process.execPath,[resolve(root,'build-online.mjs')],{stdio:['ignore','ignore','pipe']});
    let err='';child.stderr.on('data',d=>{err+=d;});
    child.on('close',code=>done({code,err}));
  });
  for(const {code,err} of await Promise.all([build(),build(),build()]))assert.equal(code,0,err);
  assert.deepEqual(read(),before,'nothing half written, left over or kept from a removed game');
});
