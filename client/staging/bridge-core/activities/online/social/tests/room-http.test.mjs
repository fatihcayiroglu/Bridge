import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { startDemoServer } from '../../server.mjs';
const folder=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function withServer(run){
 const server=await startDemoServer();
 try{await run(server,server.invitations[0],server.invitations[1]);}
 finally{await server.close();}
}
async function api(server,who,path,{method='GET',body,origin}={}){
 const headers={...(who?{Authorization:`Bearer ${who.token}`}:{})};
 if(body!==undefined)headers['Content-Type']='application/json';
 if(origin!==undefined)headers.Origin=origin;
 const r=await fetch(new URL(path,server.url),{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
 return {code:r.status,data:await r.json()};
}
const post=(server,who,path,body)=>api(server,who,path,{method:'POST',body});

test('the real HTTP server serves social room WebGL assets without embedding invitations',()=>withServer(async(server,a,b)=>{
 const html=await fetch(server.url+'social/');
 assert.equal(html.status,200);
 const body=await html.text();
 assert.match(body,/Bridge.*3D Sosyal Oda/);
 assert.match(body,/social\/client.js/);
 assert.equal(html.headers.get('referrer-policy'),'no-referrer');
 assert.match(html.headers.get('content-security-policy'),/frame-ancestors 'none'/);
 assert.ok(!body.includes(a.token)&&!body.includes(b.token));
 for(const path of ['social/client.js','social/renderer.mjs']){
  const r=await fetch(server.url+path);
  assert.equal(r.status,200,path);
  assert.match(r.headers.get('content-type'),/javascript/);
  assert.ok((await r.text()).length>1000);
 }
 assert.equal(a.socialUrl,server.url+'social/#invite='+a.token);
 assert.equal(b.socialUrl,server.url+'social/#invite='+b.token);
}));

test('default deny: only valid bearer invitations can inspect, join, or move',()=>withServer(async(server,a)=>{
 for(const path of ['/api/room/state','/api/room/join','/api/room/move']){
   const method=path.endsWith('/state')?'GET':'POST';
   const r=await api(server,null,path,{method,body:method==='POST'?{}:undefined});
   assert.equal(r.code,401,path);
 }
 const forged=await api(server,{token:'f'.repeat(64)},'/api/room/state');
 assert.equal(forged.code,401);
 const state=await api(server,a,'/api/room/state');
 assert.equal(state.code,200);
 assert.equal(state.data.membershipId,null);
 assert.equal(state.data.room.avatars.length,0);
}));

test('two authenticated participants join the same authoritative room and see shared state',()=>withServer(async(server,a,b)=>{
 const aa=await post(server,a,'/api/room/join',{}),bb=await post(server,b,'/api/room/join',{});
 assert.equal(aa.code,200);assert.equal(bb.code,200);
 assert.equal(aa.data.you,'alice');assert.equal(bb.data.you,'bob');
 assert.match(aa.data.membershipId,/^[a-f0-9]{32}$/);
 assert.notEqual(aa.data.membershipId,bb.data.membershipId);
 const others=(await api(server,b,'/api/room/state')).data;
 assert.equal(others.room.avatars.length,2);
 assert.deepEqual(others.room.avatars.map(v=>v.userId),['alice','bob']);
 assert.deepEqual(others.room.avatars[0].position,{x:-8,z:-8});
 assert.deepEqual(others.room.avatars[1].position,{x:-4,z:-8});
 assert.equal(others.membershipId,bb.data.membershipId);
 assert.ok(!JSON.stringify(others).includes(a.token));
 assert.ok(!JSON.stringify(others).includes(aa.data.membershipId));
 const again=await post(server,a,'/api/room/join',{});
 assert.equal(again.data.membershipId,aa.data.membershipId);
 assert.equal(again.data.room.revision,2);
}));

test('movements are server validated, sequence-bound, and visible to the other participant',()=>withServer(async(server,a,b)=>{
 const joined=(await post(server,a,'/api/room/join',{})).data;
 await post(server,b,'/api/room/join',{});
 await pause(110);
 const moved=await post(server,a,'/api/room/move',{
   membershipId:joined.membershipId,sequence:1,position:{x:-7.75,z:-8}
 });
 assert.equal(moved.code,200,JSON.stringify(moved));
 assert.equal(moved.data.room.avatars[0].position.x,-7.75);
 const witness=(await api(server,b,'/api/room/state')).data.room;
 assert.equal(witness.avatars[0].position.x,-7.75);
 assert.equal(witness.avatars[0].sequence,1);
 const repeat=await post(server,a,'/api/room/move',{membershipId:joined.membershipId,sequence:1,position:{x:-7.6,z:-8}});
 assert.equal(repeat.code,409);assert.equal(repeat.data.error,'replayed_move');
 assert.equal((await api(server,b,'/api/room/state')).data.room.revision,3);
}));

test('a participant cannot impersonate a different player by including an actorId or stolen membership ID',()=>withServer(async(server,a,b)=>{
 const joined=(await post(server,a,'/api/room/join',{})).data;
 const bob=(await post(server,b,'/api/room/join',{})).data;
 const bad=await post(server,b,'/api/room/move',{
  membershipId:bob.membershipId,sequence:1,position:{x:-4,z:-8},actorId:'alice'
 });
 assert.equal(bad.code,400);
 const stolen=await post(server,b,'/api/room/move',{
  membershipId:joined.membershipId,sequence:1,position:{x:-4,z:-8}
 });
 assert.equal(stolen.code,409);assert.equal(stolen.data.error,'stale_membership');
 const state=await api(server,a,'/api/room/state');
 assert.equal(state.data.room.revision,2);
}));

test('speed limit, invalid coordinates and input floods cannot corrupt the room',()=>withServer(async(server,a)=>{
 const member=(await post(server,a,'/api/room/join',{})).data.membershipId;
 const room=(await api(server,a,'/api/room/state')).data.room;
 const bad=[{x:49,z:0},{x:-8,z:-50},{x:'NaN',z:0},{x:null,z:-8},[],null];
 for(const position of bad){
  const r=await post(server,a,'/api/room/move',{membershipId:member,sequence:1,position});
  assert.equal(r.code,400,JSON.stringify(position));
 }
 await pause(70); // Separate speed enforcement from the independent 50ms anti-flood gate.
 const raced=await post(server,a,'/api/room/move',{membershipId:member,sequence:1,position:{x:8,z:8}});
 assert.equal(raced.code,409);assert.equal(raced.data.error,'movement_too_fast');
 const safe=await post(server,a,'/api/room/move',{membershipId:member,sequence:1,position:{x:-8,z:-8}});
 assert.equal(safe.code,200); // Rejected invalid motions must not block a later valid movement.
 const flood=await post(server,a,'/api/room/move',{membershipId:member,sequence:2,position:{x:-8,z:-8}});
 assert.equal(flood.code,429);assert.equal(flood.data.error,'rate_limited');
 const final=(await api(server,a,'/api/room/state')).data.room;
 assert.deepEqual(final.avatars[0].position,room.avatars[0].position);
 assert.equal(final.avatars[0].sequence,1);
}));

test('leaving and rejoining renews membership and invalidates delayed prior commands',()=>withServer(async(server,a)=>{
 const first=(await post(server,a,'/api/room/join',{})).data;
 assert.equal((await post(server,a,'/api/room/leave',{membershipId:'0'.repeat(32)})).code,409);
 const leave=await post(server,a,'/api/room/leave',{membershipId:first.membershipId});
 assert.equal(leave.code,200);assert.equal(leave.data.room.avatars.length,0);
 assert.equal(leave.data.membershipId,null);
 const after=await post(server,a,'/api/room/join',{});
 assert.equal(after.code,200);assert.notEqual(after.data.membershipId,first.membershipId);
 await pause(90);
 const stale=await post(server,a,'/api/room/move',{
  membershipId:first.membershipId,sequence:1,position:{x:-7.9,z:-8}
 });
 assert.equal(stale.code,409);assert.equal(stale.data.error,'stale_membership');
 assert.equal((await api(server,a,'/api/room/state')).data.room.avatars[0].sequence,0);
}));

test('malformed content type, oversized payload, wrong Origin and unauthorized modifications are rejected',()=>withServer(async(server,a)=>{
 const bad=await fetch(server.url+'api/room/join',{method:'POST',headers:{Authorization:`Bearer ${a.token}`,'Content-Type':'text/plain'},body:'{}'});
 assert.equal(bad.status,400);
 const enormous=await post(server,a,'/api/room/join',{text:'x'.repeat(1100)});
 assert.equal(enormous.code,400);
 const origin=await api(server,a,'/api/room/state',{origin:'https://other.invalid'});
 assert.equal(origin.code,403);
 assert.equal((await post(server,a,'/api/room/join',{identity:'alice'})).code,400);
 assert.equal((await api(server,a,'/api/room/state')).data.room.avatars.length,0);
}));

test('canonical SocialRoom TypeScript is the generated network room authority',()=>{
 const generated=resolve(folder,'generated/social-room.mjs');
 const before=readFileSync(generated,'utf8');
 assert.match(before,/class SocialRoom/);
 assert.match(before,/movement_too_fast/);
 const run=spawnSync(process.execPath,[resolve(folder,'build-online.mjs')],{encoding:'utf8'});
 assert.equal(run.status,0,run.stderr||run.stdout);
 assert.equal(readFileSync(generated,'utf8'),before);
});

test('expanded world map is served with no tokens and remains server-authoritative',()=>withServer(async(server,a)=>{
 const doc=await fetch(server.url+'social/');const html=await doc.text();
 assert.match(html,/Dünya haritası/);assert.match(html,/Merkez/);assert.match(html,/Oyun/);
 assert.ok(!html.includes(a.token));
 const js=await fetch(server.url+'generated/world-map.mjs');
 assert.equal(js.status,200);assert.match(js.headers.get('content-type'),/javascript/);
 assert.match(await js.text(),/WORLD_DISTRICTS/);
 const joined=await post(server,a,'/api/room/join',{});
 assert.equal(joined.code,200);
 assert.equal(joined.data.room.world.districts.length,4);
 assert.deepEqual(joined.data.room.world.bounds,{minX:-16,maxX:48,minZ:-16,maxZ:48});
 assert.equal(joined.data.room.avatars[0].districtId,'plaza');
 assert.equal(joined.data.room.occupantCount,1);
 const spoof=await post(server,a,'/api/room/move',{
  membershipId:joined.data.membershipId,sequence:1,
  position:{x:-8,z:-8},districtId:'festival'
 });
 assert.equal(spoof.code,400);
 assert.equal((await api(server,a,'/api/room/state')).data.room.revision,1);
}));

test('expanded world bounds allow legal distant target to reach speed enforcement first',()=>withServer(async(server,a)=>{
 const joined=(await post(server,a,'/api/room/join',{})).data;
 await pause(80);
 const attempted=await post(server,a,'/api/room/move',{
  membershipId:joined.membershipId,sequence:1,position:{x:20,z:-8}
 });
 assert.equal(attempted.code,409);
 assert.equal(attempted.data.error,'movement_too_fast');
 const beyond=await post(server,a,'/api/room/move',{
  membershipId:joined.membershipId,sequence:1,position:{x:49,z:-8}
 });
 assert.equal(beyond.code,400);
 assert.equal((await api(server,a,'/api/room/state')).data.room.avatars[0].sequence,0);
}));

test('server never launches a game for unauthenticated, unjoined, far or forged portal requests',()=>withServer(async(server,a,b)=>{
 const path='/api/room/portal';
 assert.deepEqual(await post(server,a,path,{membershipId:'x',portalId:'mini-golf'}),{code:403,data:{error:'not_a_member'}});
 const joined=(await post(server,a,'/api/room/join',{})).data;
 assert.deepEqual(await post(server,a,path,{membershipId:joined.membershipId,portalId:'mini-golf',position:{x:-12,z:23}}),{code:400,data:{error:'invalid_payload'}});
 assert.deepEqual(await post(server,b,path,{membershipId:joined.membershipId,portalId:'mini-golf'}),{code:403,data:{error:'not_a_member'}});
 assert.deepEqual(await post(server,a,path,{membershipId:'f'.repeat(32),portalId:'mini-golf'}),{code:409,data:{error:'stale_membership'}});
 assert.deepEqual(await post(server,a,path,{membershipId:joined.membershipId,portalId:'mini-golf'}),{code:409,data:{error:'portal_too_far'}});
 assert.deepEqual(await post(server,a,path,{membershipId:joined.membershipId,portalId:'made-up'}),{code:400,data:{error:'unknown_portal'}});
 assert.equal((await api(server,a,'/api/room/state')).data.room.world.portals.length,10);
}));

test('live HTTP movement reaches the Mini Golf portal; the server accepts it only while nearby',async()=>{
 let time=5000;
 const server=await startDemoServer({nowMs:()=>time});
 try{
  const alice=server.invitations[0];
  const joined=(await post(server,alice,'/api/room/join',{})).data;
  let seq=0;
  for(let z=-7;z<=23;z++){
   time+=1000;
   const result=await post(server,alice,'/api/room/move',{membershipId:joined.membershipId,sequence:++seq,position:{x:-8,z}});
   assert.equal(result.code,200,`failed z ${z}: ${JSON.stringify(result.data)}`);
  }
  for(let x=-9;x>=-12;x--){
   time+=1000;
   const result=await post(server,alice,'/api/room/move',{membershipId:joined.membershipId,sequence:++seq,position:{x,z:23}});
   assert.equal(result.code,200,`failed x ${x}: ${JSON.stringify(result.data)}`);
  }
  assert.deepEqual(await post(server,alice,'/api/room/portal',{membershipId:joined.membershipId,portalId:'mini-golf'}),
    {code:200,data:{gameId:'mini-golf',launchPath:'/'}});
  const leave=await post(server,alice,'/api/room/leave',{membershipId:joined.membershipId});
  assert.equal(leave.code,200);
  assert.equal((await post(server,alice,'/api/room/portal',{membershipId:joined.membershipId,portalId:'mini-golf'})).code,403);
 }finally{await server.close();}
});


test('real HTTP heartbeat keeps only the right membership alive, and silent watchers expire',async()=>{
 let now=0;
 const server=await startDemoServer({nowMs:()=>now,presenceTimeoutMs:5000});
 const [alice,bob]=server.invitations;
 try{
  const a=(await post(server,alice,'/api/room/join',{})).data;
  const b=(await post(server,bob,'/api/room/join',{})).data;
  now=4000;
  const ping=await post(server,alice,'/api/room/heartbeat',{membershipId:a.membershipId});
  assert.equal(ping.code,200);
  assert.deepEqual(ping.data,{alive:true,revision:2});
  assert.equal(JSON.stringify(ping.data).includes(a.membershipId),false);
  now=5000;
  await api(server,bob,'/api/room/state'); // GET must not extend Bob's lease.
  now=5001;
  const state=(await api(server,alice,'/api/room/state')).data;
  assert.equal(state.room.occupantCount,1);
  assert.deepEqual(state.room.avatars.map(v=>v.userId),['alice']);
  assert.equal(state.membershipId,a.membershipId);
  assert.equal((await post(server,bob,'/api/room/heartbeat',{membershipId:b.membershipId})).code,403);
  assert.equal((await post(server,bob,'/api/room/move',{membershipId:b.membershipId,sequence:1,position:{x:-4,z:-8}})).code,409);
  const rejoined=(await post(server,bob,'/api/room/join',{})).data;
  assert.notEqual(rejoined.membershipId,b.membershipId);
  assert.equal(rejoined.room.occupantCount,2);
  assert.equal((await post(server,bob,'/api/room/heartbeat',{membershipId:b.membershipId})).code,409);
  now=9000;
  assert.equal((await api(server,alice,'/api/room/state')).data.membershipId,a.membershipId);
  now=9001;
  assert.equal((await api(server,alice,'/api/room/state')).data.membershipId,null);
  assert.equal((await post(server,alice,'/api/room/portal',{membershipId:a.membershipId,portalId:'mini-golf'})).code,403);
 }finally{await server.close();}
});

test('HTTP presence validates payloads and prevents another actor from renewing a lease',()=>withServer(async(server,a,b)=>{
 const first=(await post(server,a,'/api/room/join',{})).data;
 const second=(await post(server,b,'/api/room/join',{})).data;
 assert.equal((await post(server,b,'/api/room/heartbeat',{membershipId:first.membershipId})).code,409);
 assert.equal((await post(server,a,'/api/room/heartbeat',{membershipId:second.membershipId})).code,409);
 for(const malformed of [{},{membershipId:2},{membershipId:first.membershipId,userId:'bob'}]){
  assert.equal((await post(server,a,'/api/room/heartbeat',malformed)).code,400);
 }
 assert.equal((await post(server,a,'/api/room/heartbeat',{membershipId:first.membershipId})).code,200);
 assert.equal((await post(server,a,'/api/room/leave',{membershipId:first.membershipId})).code,200);
 assert.equal((await post(server,a,'/api/room/heartbeat',{membershipId:first.membershipId})).code,403);
}));

test('presence timeout configuration must be bounded and safe',async()=>{
 for(const presenceTimeoutMs of [0,999,1.2,300001,NaN,null]){
  await assert.rejects(()=>startDemoServer({presenceTimeoutMs}),/invalid_presence_timeout/);
 }
});
