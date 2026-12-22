import test from 'node:test';
import assert from 'node:assert/strict';
import {startDemoServer} from '../../server.mjs';
const post=async(server,person,path,body)=>{
 const r=await fetch(new URL(path,server.url),{method:'POST',headers:{Authorization:'Bearer '+person.token,'Content-Type':'application/json'},body:JSON.stringify(body)});
 return {code:r.status,data:await r.json()};
};
const get=async(server,person,path='/api/room/state')=>{
 const r=await fetch(new URL(path,server.url),{headers:{Authorization:'Bearer '+person.token}});
 return {code:r.status,data:await r.json()};
};
const withServer=async(fn,options={})=>{
 const srv=await startDemoServer(options);
 try{await fn(srv,...srv.invitations);}finally{await srv.close();}
};
const enable=async(s,a)=>{
 const joined=(await post(s,a,'/api/room/join',{})).data;
 assert.equal((await post(s,a,'/api/room/privacy',{membershipId:joined.membershipId,enabled:true})).code,200);
 return joined.membershipId;
};
const req='/api/room/invite/request';
const approve='/api/room/invite/approve';
const revoke='/api/room/invite/revoke';

test('private mode blocks even valid guest bearer until explicit approval, and consumes approval on join',()=>withServer(async(s,a,b)=>{
 const host=await enable(s,a);
 assert.equal((await post(s,b,'/api/room/join',{})).code,403);
 const requested=await post(s,b,req,{});assert.equal(requested.code,200);
 assert.equal(requested.data.party.requestState,'pending');
 assert.equal(requested.data.party.pendingGuest,null,'guest cannot enumerate host pending inbox');
 const owner=(await get(s,a)).data;
 assert.equal(owner.party.pendingGuest,'bob');
 assert.equal((await post(s,a,approve,{membershipId:host,guest:'bob'})).code,200);
 const approved=(await get(s,b)).data;
 assert.equal(approved.party.requestState,'approved');
 const joined=await post(s,b,'/api/room/join',{});
 assert.equal(joined.code,200);assert.equal(joined.data.room.occupantCount,2);
 assert.equal(joined.data.party.requestState,'none','grant consumed exactly once');
 assert.equal((await post(s,b,'/api/room/leave',{membershipId:joined.data.membershipId})).code,200);
 assert.deepEqual((await post(s,b,'/api/room/join',{})),{code:403,data:{error:'invite_required'}});
}));

test('switching open room to private immediately revokes existing guest membership and input',()=>withServer(async(s,a,b)=>{
 const aa=(await post(s,a,'/api/room/join',{})).data;
 const bb=(await post(s,b,'/api/room/join',{})).data;
 assert.equal(bb.room.occupantCount,2);
 const set=await post(s,a,'/api/room/privacy',{membershipId:aa.membershipId,enabled:true});
 assert.equal(set.code,200);assert.equal(set.data.room.occupantCount,1);
 assert.equal((await get(s,b)).data.membershipId,null);
 assert.equal((await post(s,b,'/api/room/move',{membershipId:bb.membershipId,sequence:1,position:{x:-4,z:-8}})).code,409);
 assert.equal((await post(s,b,'/api/room/portal',{membershipId:bb.membershipId,portalId:'mini-golf'})).code,403);
}));

test('guest cannot approve, revoke or change privacy, even with a stolen membershipId',()=>withServer(async(s,a,b)=>{
 const host=await enable(s,a);
 assert.equal((await post(s,b,'/api/room/privacy',{membershipId:host,enabled:false})).code,403);
 assert.equal((await post(s,b,approve,{membershipId:host,guest:'bob'})).code,403);
 assert.equal((await post(s,b,revoke,{membershipId:host,guest:'bob'})).code,403);
 assert.equal((await get(s,a)).data.party.isPrivate,true);
}));

test('host can deny, and guest cannot join without a new approval',()=>withServer(async(s,a,b)=>{
 const host=await enable(s,a);
 assert.equal((await post(s,b,req,{})).code,200);
 assert.equal((await post(s,a,'/api/room/invite/deny',{membershipId:host,guest:'bob'})).code,200);
 assert.equal((await get(s,b)).data.party.requestState,'none');
 assert.equal((await post(s,b,'/api/room/join',{})).code,403);
}));

test('requests and approvals expire, and rejected renewal cannot extend an approval',async()=>{
 let now=10;
 await withServer(async(s,a,b)=>{
  const host=await enable(s,a);
  assert.equal((await post(s,b,req,{})).code,200);
  now=60_011;
  assert.equal((await get(s,a)).data.party.pendingGuest,null);
  assert.equal((await post(s,a,approve,{membershipId:host,guest:'bob'})).code,409);
  assert.equal((await post(s,b,req,{})).code,200);
  assert.equal((await post(s,a,approve,{membershipId:host,guest:'bob'})).code,200);
  assert.equal((await post(s,b,req,{})).code,409);
  now=90_011;
  assert.equal((await get(s,b)).data.party.requestState,'none');
  assert.equal((await post(s,b,'/api/room/join',{})).code,403);
 },{nowMs:()=>now,presenceTimeoutMs:300000});
});

test('duplicate request flood is rejected and denial enforces a cooldown',async()=>{
 let now=100;
 await withServer(async(s,a,b)=>{
  const host=await enable(s,a);
  assert.equal((await post(s,b,req,{})).code,200);
  assert.equal((await post(s,b,req,{})).code,409);
  assert.equal((await post(s,a,'/api/room/invite/deny',{membershipId:host,guest:'bob'})).code,200);
  const rejected=await post(s,b,req,{});assert.equal(rejected.code,429);
  now+=2000;
  assert.equal((await post(s,b,req,{})).code,200);
 },{nowMs:()=>now});
});

test('revoke kicks guest, invalidates the old lease and requires a new grant',()=>withServer(async(s,a,b)=>{
 const host=await enable(s,a);
 await post(s,b,req,{});await post(s,a,approve,{membershipId:host,guest:'bob'});
 const bb=(await post(s,b,'/api/room/join',{})).data;
 assert.equal((await post(s,a,revoke,{membershipId:host,guest:'bob'})).code,200);
 assert.equal((await post(s,b,'/api/room/heartbeat',{membershipId:bb.membershipId})).code,403);
 assert.equal((await post(s,b,'/api/room/join',{})).code,403);
 assert.equal((await get(s,a)).data.room.occupantCount,1);
}));

test('host must be active to change privacy, approve or kick; private room has no guest after host leaves',()=>withServer(async(s,a,b)=>{
 const host=await enable(s,a);
 await post(s,b,req,{});await post(s,a,approve,{membershipId:host,guest:'bob'});
 const bb=(await post(s,b,'/api/room/join',{})).data;
 assert.equal((await post(s,a,'/api/room/leave',{membershipId:host})).code,200);
 assert.equal((await get(s,b)).data.membershipId,null);
 assert.equal((await post(s,b,'/api/room/move',{membershipId:bb.membershipId,sequence:1,position:{x:-4,z:-8}})).code,409);
 assert.equal((await post(s,a,revoke,{membershipId:host,guest:'bob'})).code,403);
 assert.equal((await post(s,a,'/api/room/privacy',{membershipId:host,enabled:false})).code,403);
}));

test('strict payload validation: cannot approve another actor, inject fields or forge guest',()=>withServer(async(s,a,b)=>{
 const host=await enable(s,a);
 assert.equal((await post(s,b,req,{actor:'alice'})).code,400);
 assert.equal((await post(s,a,approve,{membershipId:host,guest:'bob',identity:'bob'})).code,400);
 assert.equal((await post(s,a,approve,{membershipId:host,guest:'alice'})).code,400);
 assert.equal((await post(s,a,'/api/room/privacy',{membershipId:host,enabled:'false'})).code,400);
 assert.equal((await post(s,a,revoke,{membershipId:host,guest:'bob',reason:'no'})).code,400);
 assert.equal((await get(s,a)).data.party.isPrivate,true);
}));

test('no invitation bearer secrets are included in party state or assets',()=>withServer(async(s,a,b)=>{
 await enable(s,a);
 await post(s,b,req,{});
 for(const x of [await get(s,a),await get(s,b),await post(s,a,'/api/room/join',{})]){
  const text=JSON.stringify(x.data);
  assert.equal(text.includes(a.token)||text.includes(b.token),false);
 }
 const r=await fetch(s.url+'social/');const html=await r.text();
 assert.match(html,/Arkadaş davetleri/);
 assert.equal(html.includes(a.token)||html.includes(b.token),false);
}));


test('private guest cannot observe live avatar positions, counts or memberships until admitted',()=>withServer(async(s,a,b)=>{
 await enable(s,a);
 const before=(await get(s,b)).data;
 assert.deepEqual(before.room.avatars,[]);
 assert.equal(before.room.occupantCount,0);
 assert.equal(before.membershipId,null);
 assert.equal(before.party.pendingGuest,null);
 await post(s,b,req,{});
 const awaiting=(await get(s,b)).data;
 assert.deepEqual(awaiting.room.avatars,[]);
 assert.equal(awaiting.room.occupantCount,0);
 assert.equal(awaiting.party.requestState,'pending');
}));

test('host timeout clears preapproved passes and ejects live private guests',async()=>{
 let now=0;
 await withServer(async(s,a,b)=>{
  const host=await enable(s,a);
  assert.equal((await post(s,b,req,{})).code,200);
  assert.equal((await post(s,a,approve,{membershipId:host,guest:'bob'})).code,200);
  // At 3 seconds the host renews to stay alive while Bob joins.
  now=3000;
  const bb=(await post(s,b,'/api/room/join',{})).data;
  assert.equal((await post(s,b,'/api/room/heartbeat',{membershipId:bb.membershipId})).code,200);
  now=5100;
  assert.equal((await post(s,b,'/api/room/heartbeat',{membershipId:bb.membershipId})).code,403,
    'host timeout ejects guest even if guest was recently active');
  assert.equal((await get(s,b)).data.membershipId,null);
  assert.equal((await post(s,b,req,{})).code,403,'host must be online for a request');
  const hostAgain=(await post(s,a,'/api/room/join',{})).data;
  assert.notEqual(hostAgain.membershipId,host);
  assert.equal((await post(s,b,'/api/room/join',{})).code,403,'old approval cannot survive host timeout');
 },{nowMs:()=>now,presenceTimeoutMs:5000});
});
