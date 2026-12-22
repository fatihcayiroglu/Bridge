import test from 'node:test';
import assert from 'node:assert/strict';
import {WORLD_BOUNDS,WORLD_DISTRICTS,isWorldPosition,worldDistrictAt,visibleWorldDistricts} from '../world-map.ts';
import {SocialRoom} from '../social-room.ts';

const inWorld=(p)=>assert.equal(isWorldPosition(p),true);

test('the 64 x 64 world contains four contiguous, named 32 x 32 districts',()=>{
  assert.deepEqual(WORLD_BOUNDS,{minX:-16,maxX:48,minZ:-16,maxZ:48});
  assert.equal(WORLD_DISTRICTS.length,4);
  assert.equal(new Set(WORLD_DISTRICTS.map(z=>z.id)).size,4);
  for(const d of WORLD_DISTRICTS){
    assert.equal(d.bounds.maxX-d.bounds.minX,32);
    assert.equal(d.bounds.maxZ-d.bounds.minZ,32);
    assert.ok(d.title.length>5 && d.subtitle.length>10);
    assert.ok(Object.isFrozen(d));
  }
});
test('district selection has deterministic shared edges, no unclaimed gaps',()=>{
  const positions=[[-16,-16,'plaza'],[15.999,15.999,'plaza'],[16,0,'park'],[48,-16,'park'],
    [-16,16,'arcade'],[16,16,'festival'],[48,48,'festival']];
  for(const [x,z,id] of positions){inWorld({x,z});assert.equal(worldDistrictAt({x,z})?.id,id);}
});
test('out-of-world, malformed, non-finite and prototype-shaped values are invalid',()=>{
  for(const p of [null,undefined,12,'plaza',{},[],{x:49,z:0},{x:0,z:-16.001},
      {x:0,z:NaN},{x:Infinity,z:0},{x:'3',z:0},{x:0,z:null}]){
    assert.equal(isWorldPosition(p),false,String(p));
    assert.equal(worldDistrictAt(p),null);
  }
});
test('world district visibility includes adjacent tile but culls distant props',()=>{
  assert.deepEqual(visibleWorldDistricts({x:-8,z:-8},7).map(d=>d.id),['plaza']);
  assert.deepEqual(visibleWorldDistricts({x:16,z:16},0).map(d=>d.id),['plaza','park','arcade','festival']);
  assert.deepEqual(visibleWorldDistricts({x:48,z:48},10).map(d=>d.id),['festival']);
  assert.deepEqual(visibleWorldDistricts({x:0,z:0},-1),[]);
  assert.deepEqual(visibleWorldDistricts({x:0,z:0},Infinity),[]);
});
test('expanded mode is opt-in; old room movement constraints remain unchanged',()=>{
  let now=1000;
  const oldRoom=new SocialRoom('classic',()=>now);
  const world=new SocialRoom('world',()=>now,{expandedWorld:true});
  oldRoom.join('alice');world.join('alice');now+=100000;
  assert.throws(()=>oldRoom.move('alice',1,{x:20,z:0}),/invalid_position/);
  assert.throws(()=>world.move('alice',1,{x:49,z:0}),/invalid_position/);
  assert.equal(oldRoom.snapshot.world,undefined);
  assert.equal(world.snapshot.world.districts.length,4);
});
test('the server moves between districts by actual speed-limited steps, not client-supplied zone claims',()=>{
  let now=1000;const world=new SocialRoom('world',()=>now,{expandedWorld:true});
  world.join('alice');world.join('bob');
  for(let i=1;i<=104;i++){
    now+=100;
    world.move('alice',i,{x:-8+i*.25,z:-8});
  }
  const me=world.snapshot.avatars.find(a=>a.userId==='alice');
  assert.equal(me.districtId,'park');
  assert.ok(me.position.x>16);
  assert.equal(me.sequence,104);
  assert.equal(world.snapshot.world.bounds.maxX,48);
});
test('expanded mode rate-limits distant teleports and preserves the original position after rejection',()=>{
  let now=1000;const world=new SocialRoom('world',()=>now,{expandedWorld:true});
  world.join('alice');now+=100;
  assert.throws(()=>world.move('alice',1,{x:40,z:40}),/movement_too_fast/);
  assert.deepEqual(world.snapshot.avatars[0].position,{x:-8,z:-8});
  assert.equal(world.snapshot.avatars[0].sequence,0);
  assert.throws(()=>world.move('alice',1,{x:48,z:49}),/invalid_position/);
  assert.throws(()=>world.move('alice',1,{x:NaN,z:0}),/invalid_position/);
  world.move('alice',1,{x:-7.75,z:-8});
  assert.throws(()=>world.move('alice',1,{x:-7.5,z:-8}),/replayed_move/);
});
test('interest snapshots hide distant avatars but preserve total occupancy and revisions',()=>{
  let now=1000;const room=new SocialRoom('world',()=>now,{expandedWorld:true});
  room.join('alice');room.join('bob');
  for(let i=1;i<=145;i++){
    now+=100;
    room.move('alice',i,{x:-8+i*.25,z:-8});
  }
  const alice=room.snapshotFor('alice');
  assert.equal(alice.occupantCount,2);
  assert.deepEqual(alice.avatars.map(a=>a.userId),['alice']);
  assert.equal(alice.avatars[0].districtId,'park');
  assert.equal(room.snapshot.avatars.length,2);
  assert.equal(room.snapshotFor('bob').avatars.length,1);
  assert.equal(alice.revision,147);
  assert.throws(()=>room.snapshotFor('mallory'),/not_a_member/);
});
test('snapshot world metadata and coordinates cannot mutate server-authoritative geometry',()=>{
  let now=1000;const room=new SocialRoom('world',()=>now,{expandedWorld:true});
  room.join('alice');
  const data=room.snapshotFor('alice');
  data.world.bounds.maxX=999;
  data.world.districts[0].bounds.minX=-999;
  data.avatars[0].position.x=999;
  assert.equal(room.snapshotFor('alice').world.bounds.maxX,48);
  assert.equal(room.snapshotFor('alice').world.districts[0].bounds.minX,-16);
  assert.deepEqual(room.snapshotFor('alice').avatars[0].position,{x:-8,z:-8});
  assert.throws(()=>new SocialRoom('world',()=>now,{expandedWorld:'yes'}),/invalid_options/);
});

import { WORLD_OBSTACLES, WORLD_PORTALS, AVATAR_COLLISION_RADIUS, isWalkableWorldSegment, nearbyWorldPortal } from '../world-map.ts';
import { MINI_GAMES } from '../catalog.ts';

test('all ten catalogued games have unique fixed-world portals, every game portal leads to a loopback lab',()=>{
  assert.equal(WORLD_PORTALS.length,10);
  assert.deepEqual(new Set(WORLD_PORTALS.map(p=>p.gameId)),new Set(MINI_GAMES.map(p=>p.id)));
  assert.equal(WORLD_PORTALS.filter(p=>p.stage==='lab').length,10);
  for(const p of WORLD_PORTALS){
    assert.equal(p.title,MINI_GAMES.find(g=>g.id===p.id)?.title);
    assert.equal(worldDistrictAt(p.position)?.id,'arcade');
    assert.equal(isWalkableWorldSegment(p.position,p.position),true,`${p.id} should be reachable`);
    assert.ok(Object.isFrozen(p)&&Object.isFrozen(p.position));
  }
  assert.ok(AVATAR_COLLISION_RADIUS>0);
  assert.ok(WORLD_OBSTACLES.length>15);
});

test('swept collision prevents crossing fountain and stage, allows paths and district edges',()=>{
  const a={x:-8,z:-8};
  assert.equal(isWalkableWorldSegment(a,{x:0,z:12}),false,'no high-latency wall bypass');
  assert.equal(isWalkableWorldSegment({x:-4,z:8},{x:-3,z:8}),false,'expanded circle contacts fountain');
  assert.equal(isWalkableWorldSegment({x:-8,z:-8},{x:-8,z:25}),true,'open walkable spine');
  assert.equal(isWalkableWorldSegment({x:15,z:0},{x:17,z:0}),true,'seam should be open');
  assert.equal(isWalkableWorldSegment({x:32,z:38},{x:32,z:46}),false,'event stage is solid');
  assert.equal(isWalkableWorldSegment({x:0,z:-8},{x:48,z:-8}),false,'cannot clip through edge');
  assert.equal(isWalkableWorldSegment({x:0,z:-8},{x:47.4,z:-8}),true);
  assert.equal(isWalkableWorldSegment({x:0,z:NaN},{x:0,z:0}),false);
});

test('portal checks use current authoritative location, not arbitrary claimed game selection',()=>{
  let now=1000;
  const room=new SocialRoom('portalroom',()=>now,{expandedWorld:true});
  room.join('alice');
  assert.throws(()=>room.activatePortal('mallory','mini-golf'),/not_a_member/);
  assert.throws(()=>room.activatePortal('alice','mini-golf'),/portal_too_far/);
  assert.throws(()=>room.activatePortal('alice','evil-id'),/unknown_portal/);
  assert.equal(nearbyWorldPortal({x:-8,z:-8},'mini-golf'),null);
  let seq=0;
  // Walk the safe spine at 1m per server-timed update; never teleport.
  for(let z=-7;z<=23;z++) {now+=1000;room.move('alice',++seq,{x:-8,z});}
  for(let x=-9;x>=-12;x--) {now+=1000;room.move('alice',++seq,{x,z:23});}
  assert.deepEqual(room.activatePortal('alice','mini-golf'),{gameId:'mini-golf',launchPath:'/'});
  assert.throws(()=>room.activatePortal('alice','mini-football'),/portal_too_far/);
  for(let x=-11;x<=-6;x++){now+=1000;room.move('alice',++seq,{x,z:23});}
  // The nine arcade games are now executable labs: the server answers with an exact local arcade path.
  assert.deepEqual(room.activatePortal('alice','eight-ball-pool'),{gameId:'eight-ball-pool',launchPath:'/arcade/#game=eight-ball-pool'});
  room.leave('alice');
  assert.throws(()=>room.activatePortal('alice','mini-golf'),/not_a_member/);
});

test('obstacle rejections do not advance sequence, consume an event or mutate the room snapshot',()=>{
  let now=0;
  const room=new SocialRoom('walk',()=>now,{expandedWorld:true});
  room.join('alice');
  now=1000;
  assert.throws(()=>room.move('alice',1,{x:0,z:12}),/movement_too_fast/);
  assert.equal(room.snapshot.avatars[0].sequence,0);
  // Route around stage and towards the near side of the central fountain.
  let seq=0;
  for(let x=-7;x<=-4;x++){now+=1000;room.move('alice',++seq,{x,z:-8});}
  for(let z=-7;z<=8;z++){now+=1000;room.move('alice',++seq,{x:-4,z});}
  const before=room.snapshot;
  now+=1000;
  assert.throws(()=>room.move('alice',seq+1,{x:-3,z:8}),/blocked_by_obstacle/);
  assert.deepEqual(room.snapshot,before);
  assert.equal(isWalkableWorldSegment({x:-4,z:8},{x:-3,z:8}),false);
  room.move('alice',seq+1,{x:-4,z:9});
});

test('world snapshot exposes only cloned portal metadata and retains classic world compatibility',()=>{
  let now=0;
  const world=new SocialRoom('world',()=>now,{expandedWorld:true});
  const classic=new SocialRoom('classic',()=>now);
  world.join('alice');classic.join('alice');
  const view=world.snapshotFor('alice');
  assert.equal(view.world.portals.length,10);
  view.world.portals[0].position.x=999;
  view.world.portals[0].title='Forged';
  assert.equal(world.snapshotFor('alice').world.portals[0].position.x,-12);
  assert.equal(world.snapshotFor('alice').world.portals[0].title,'Mini Golf 3D');
  assert.equal(classic.snapshot.world,undefined);
  assert.throws(()=>classic.activatePortal('alice','mini-golf'),/unknown_portal/);
});
