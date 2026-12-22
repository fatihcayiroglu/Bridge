import test from 'node:test';
import assert from 'node:assert/strict';
import { SocialRoom } from '../social-room.ts';

test('server leases expire idle avatars without changing active avatars or renewing from snapshots',()=>{
  let now=0;
  const room=new SocialRoom('presence',()=>now,{expandedWorld:true});
  room.join('alice');room.join('bob');
  now=4000;
  room.heartbeat('alice');
  assert.equal(room.snapshot.revision,2,'heartbeat is invisible to other clients');
  assert.equal(room.snapshot.avatars.find(a=>a.userId==='alice').sequence,0);
  now=5000;
  room.snapshotFor('bob'); // Reading is NOT a lease renewal.
  now=5001;
  assert.deepEqual(room.expireInactive(5000),['bob']);
  assert.equal(room.snapshot.occupantCount,1);
  assert.equal(room.snapshot.avatars[0].userId,'alice');
  assert.throws(()=>room.move('bob',1,{x:-4,z:-8}),/not_a_member/);
  assert.throws(()=>room.heartbeat('bob'),/not_a_member/);
  now=9000;
  assert.deepEqual(room.expireInactive(5000),[],'lease is inclusive at exact boundary');
  now=9001;
  assert.deepEqual(room.expireInactive(5000),['alice']);
  assert.equal(room.snapshot.occupantCount,0);
  assert.deepEqual(room.expireInactive(5000),[],'expiration must be idempotent');
});

test('heartbeats cannot bypass movement timing, and rejected moves never renew membership',()=>{
 let now=0;
 const room=new SocialRoom('presence',()=>now);
 room.join('alice');
 now=49;room.heartbeat('alice');
 assert.throws(()=>room.move('alice',1,{x:-8,z:-8}),/rate_limited/);
 now=51;room.move('alice',1,{x:-8,z:-8});
 now=2000;assert.throws(()=>room.move('alice',2,{x:10,z:10}),/movement_too_fast/);
 now=5052;assert.deepEqual(room.expireInactive(5000),['alice'],'rejected commands cannot keep room alive');
});

test('invalid leases, clocks, revoked rooms and user identities fail closed',()=>{
 let now=0;
 const room=new SocialRoom('presence',()=>now);
 assert.throws(()=>room.expireInactive(0),/invalid_lease/);
 assert.throws(()=>room.expireInactive(1.5),/invalid_lease/);
 assert.throws(()=>room.heartbeat('alice'),/not_a_member/);
 room.join('alice');
 now=-1;assert.throws(()=>room.heartbeat('alice'),/invalid_clock/);
 assert.throws(()=>room.expireInactive(1000),/invalid_clock/);
 now=20;room.heartbeat('alice');
 room.close();
 assert.deepEqual(room.expireInactive(1000),[]);
 assert.throws(()=>room.heartbeat('alice'),/room_closed/);
});
