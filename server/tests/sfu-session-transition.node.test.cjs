'use strict';
// Executes the real production SFU socket handler via TypeScript transpilation.
// No live mediasoup, network, Redis or full Jest run is implied by these tests.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const ROOT = process.env.BRIDGE_SFU_SOURCE_ROOT || path.join(__dirname, '..');
const FILE = path.join(ROOT, 'socket/handlers/mediasoup/index.ts');
const CODE = ts.transpileModule(fs.readFileSync(FILE, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;

const ENCODINGS_CODE = ts.transpileModule(fs.readFileSync(path.join(path.dirname(FILE), 'encodings.ts'), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
// The real codecs module (pure: which video codecs everyone in a room receives).
const CODECS_CODE = ts.transpileModule(fs.readFileSync(path.join(path.dirname(FILE), 'codecs.ts'), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
function loadCodecs() {
  const module = { exports: {} };
  vm.runInNewContext(CODECS_CODE, { module, exports: module.exports, require: (id) => { throw Error('unexpected codecs dependency: ' + id); } });
  return module.exports;
}
function loadEncodings(config) {
  const module = { exports: {} };
  vm.runInNewContext(ENCODINGS_CODE, { module, exports: module.exports, require: () => config });
  return module.exports;
}
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve=res; reject=rej; }); return {promise,resolve,reject}; };
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  const handlers = new Map();
  const events = [];
  const broadcasts = [];
  const rooms = new Map();
  const peers = new Map();
  let allowed = true;
  let failExpiry = false;
  let failIceConfig = false;
  let failPeerBroadcast = false;
  let failAuthCall = -1;
  let authCalls = 0;
  const memberships = new Set();
  let adapterLeaveCount = 0;
  let forcedDisconnects = 0;
  let gates = [];
  let authGates=[];
  let leaveGates=[];
  let connectGates=[];
  let roomGates=[];
  let stageParticipantGate;
  let roomLookups = 0;
  let nextId = 0;
  function object(kind) {
    const obj = {id:`${kind}-${++nextId}`, closed:false, listeners:new Map(), close(){this.closed=true;}, on(name,fn){this.listeners.set(name,fn)},fire(name,...args){this.listeners.get(name)?.(...args)},
      iceParameters:{}, iceCandidates:[], dtlsParameters:{}, kind:'video', type:'simple', rtpParameters:{codecs:[]},
      async resume(){}, async setPreferredLayers(){}, async connect(){const gate=connectGates.shift();if(gate) await gate.promise;},
      async produce(){const gate = gates.shift(); if(gate) return gate.promise; return object('producer');},
      async consume(){const gate = gates.shift(); if(gate) return gate.promise; return object('consumer');} };
    return obj;
  }
  const room = {channelId:'room-1',router:{canConsume:()=>true,rtpCapabilities:{codecs:[]}},peers:new Map()};
  const peer = {channelId:'room-1',serverId:'server-1',userId:'u1',displayName:'User',avatarColor:'#ccc',rtpCapabilities:{codecs:[]},sendTransport:null,recvTransport:null,producers:new Map(),consumers:new Map()};
  const socket = {id:'socket-1',connected:true,on(name,fn){handlers.set(name,fn)},emit(name,data){events.push({name,data})},
    to(){return {emit(name,data){if(failPeerBroadcast)throw new Error('broadcast unavailable');broadcasts.push({name,data})}}},async join(roomName){memberships.add(roomName)},async leave(roomName){const gate=leaveGates.shift();if(gate) await gate.promise; adapterLeaveCount++;memberships.delete(roomName);},disconnect(){forcedDisconnects++;socket.connected=false;memberships.clear();},currentVoiceChannel:'room-1',currentVoiceServer:'server-1'};
  const io={to(){return {emit(){}}}};
  rooms.set('room-1',room); peers.set(socket.id,peer); room.peers.set(socket.id,peer);
  const dependencies = {
    'node:crypto': require('node:crypto'),
    '../../../lib/sfuRegistry':{async isLocalRoom(){return true},async getRoomOwner(){return 'this-node'}},
    '../../../lib/turnConfig':{getRtcIceConfig:()=>{if(failIceConfig)throw new Error('TURN credentials unavailable');return {iceServers:[],iceTransportPolicy:'all'}}},
    './rooms':{
      sfuRooms:rooms,sfuPeers:peers,RoomOwnedElsewhereError:class extends Error{},
      async getOrCreateRoom(){roomLookups++;const gate=roomGates.shift();if(gate)await gate.promise;return room}, getRoomPeerList(){return []},
      async createWebRtcTransport(){const gate=gates.shift();if(gate)return gate.promise;return object('transport');},
      async cleanupPeer(sid){
        const target=peers.get(sid);if(!target)return;
        target.sendTransport?.close();target.recvTransport?.close();
        for (const p of target.producers.values())p.close();
        for (const c of target.consumers.values())c.close();
        peers.delete(sid); rooms.get(target.channelId)?.peers.delete(sid);
      },
    },
    './config':{SIMULCAST_ENCODINGS:[],SCREENSHARE_ENCODINGS:[]},
    './workers':{},'../../../db/repositories':{GroupDms:{async findMember(){return null}}},
    '../../../lib/logger':{info(){},warn(){},error(){}},
    '../../handlerIsolation':{isolateSocketHandler:(_s,_n,fn)=>fn},
    '../stage':{async isStageParticipant(){return stageParticipantGate?.promise ?? true},async isStageSpeaker(){return true}},
    './estimateWatch': { watchEstimate() {} }, './authority':{async authorizeChannelMediaRoom(){const call=++authCalls;const gate=authGates.shift();if(gate)await gate.promise;if(call===failAuthCall)throw new Error('authority backend unavailable');return allowed?{serverId:'server-1',isGroup:false,channelType:stageParticipantGate ? 'stage' : 'voice'}:null}},
    '../../mediaExpiryEviction':{async armMediaExpiryEviction(){if(failExpiry)throw new Error('expiry scheduler unavailable')}},
    '../../activityDetach':{async detachActivitiesForVoiceChannel(){}},
    '../../../lib/voiceModeration': { async isServerMuted() { return false; } },
  };
  const module={exports:{}};
  dependencies['./encodings']=loadEncodings(dependencies['./config']);
  dependencies['./codecs'] = loadCodecs();
  vm.runInNewContext(CODE,{module,exports:module.exports,require(name){if(!(name in dependencies))throw Error('Unexpected dependency: '+name);return dependencies[name]},process,Promise,Map,Set,Date},{filename:FILE});
  module.exports.registerSFUHandlers(socket,io,{_id:'u1',displayName:'User',avatarColor:'#ccc'});
  const request=(name,payload)=>handlers.get(name)(payload);
  return {
    request, room,peer,rooms,peers,events,broadcasts,object,socket,
    authQueue(...g){authGates.push(...g)},leaveQueue(...g){leaveGates.push(...g)},connectQueue(...g){connectGates.push(...g)},roomQueue(...g){roomGates.push(...g)},
    waitForStageParticipant(gate){stageParticipantGate=gate},
    getRoomLookups(){return roomLookups},
    join:(channelId='room-1')=>request('sfu:join',{channelId,serverId:'server-1',rtpCapabilities:{codecs:[]},requestId:'j1'}),
    disconnect:()=>{socket.connected=false;return request('disconnect',undefined)},
    capabilities:()=>request('sfu:get-rtp-capabilities',{channelId:'room-1',requestId:'cap1'}),
    connect:()=>request('sfu:connect-transport',{channelId:'room-1',direction:'send',dtlsParameters:{role:'auto'},requestId:'ct1'}),
    queue(...gs){gates.push(...gs)},setAllowed(value){allowed=value},
    setExpiryFail(value){failExpiry=value}, setIceFail(value){failIceConfig=value},setPeerBroadcastFail(value){failPeerBroadcast=value},setFailAuthCall(value){failAuthCall=value},
    memberships,getAdapterLeaveCount(){return adapterLeaveCount},getForcedDisconnects(){return forcedDisconnects},
    event(name){return events.filter(x=>x.name===name)},
    create:(direction='send')=>request('sfu:create-transport',{channelId:'room-1',direction,requestId:'r1'}),
    produce:()=>request('sfu:produce',{channelId:'room-1',kind:'audio',rtpParameters:{codecs:[]},requestId:'p1'}),
    consume:()=>request('sfu:consume',{channelId:'room-1',producerId:'remote-producer',rtpCapabilities:{codecs:[]},requestId:'c1'}),
    leave:()=>request('sfu:leave',{channelId:'room-1'}),
    addProducer(){const remote={...peer,producers:new Map([['audio',{id:'remote-producer'}]])};room.peers.set('remote',remote)},
  };
}


test('normal reconnect after a completed leave is permitted',async()=>{
 const h=fixture();await h.leave();await h.join();
 assert.equal(h.peers.has(h.socket.id),true);assert.equal(h.event('sfu:joined').length,1);
});
test('disconnect during pending join authorization cannot resurrect a peer',async()=>{
 const h=fixture(),g=deferred();h.authQueue(g);const join=h.join();await tick();
 await h.disconnect();g.resolve();await join;
 assert.equal(h.peers.has(h.socket.id),false);assert.equal(h.event('sfu:joined').length,0);
});
test('disconnect during native room acquisition cannot publish a ghost peer',async()=>{
 const h=fixture(),g=deferred();h.roomQueue(g);const join=h.join();await tick();
 await h.disconnect();g.resolve();await join;
 assert.equal(h.peers.has(h.socket.id),false);assert.equal(h.event('sfu:joined').length,0);
});
test('disconnect after provisional join but during final permission check never announces joined',async()=>{
 const h=fixture(),g=deferred();h.authQueue({promise:Promise.resolve()},g);
 const join=h.join();await tick();await tick();
 await h.disconnect();g.resolve();await join;
 assert.equal(h.event('sfu:joined').length,0);assert.equal(h.peers.has(h.socket.id),false);
});
test('slow leave must not destroy a newly joined peer',async()=>{
 const h=fixture(),g=deferred();h.leaveQueue(g);const leave=h.leave();await tick();
 const join=h.join();await tick();g.resolve();await Promise.all([leave,join]);
 assert.equal(h.peers.has(h.socket.id),true);assert.equal(h.room.peers.get(h.socket.id),h.peers.get(h.socket.id));
 assert.equal(h.event('sfu:joined').length,1);
});
test('slow leave does not remove voice room membership of a newer join',async()=>{
 const h=fixture(),g=deferred();let inside=false;
 h.socket.join=async()=>{inside=true};h.socket.leave=async()=>{const next=g; if(!inside){await next.promise;} inside=false};
 const leave=h.leave();await tick();const join=h.join();await tick();g.resolve();await Promise.all([leave,join]);
 assert.equal(inside,true);assert.equal(h.peers.has(h.socket.id),true);
});
test('normal transport connection acknowledges only a live session',async()=>{
 const h=fixture();h.peer.sendTransport=h.object('transport');await h.connect();
 assert.equal(h.event('sfu:transport-connected').length,1);
});
test('transport connection resolving after leave cannot acknowledge success',async()=>{
 const h=fixture(),g=deferred();h.peer.sendTransport=h.object('transport');h.connectQueue(g);
 const pending=h.connect();await tick();await h.leave();g.resolve();await pending;
 assert.equal(h.event('sfu:transport-connected').length,0);
});
test('transport connection resolving after disconnect cannot acknowledge success',async()=>{
 const h=fixture(),g=deferred();h.peer.sendTransport=h.object('transport');h.connectQueue(g);
 const pending=h.connect();await tick();await h.disconnect();g.resolve();await pending;
 assert.equal(h.event('sfu:transport-connected').length,0);
});
test('transport connection resolving after replacement cannot acknowledge stale transport',async()=>{
 const h=fixture(),g=deferred();h.peer.sendTransport=h.object('transport');h.connectQueue(g);
 const pending=h.connect();await tick();h.peer.sendTransport=h.object('transport');g.resolve();await pending;
 assert.equal(h.event('sfu:transport-connected').length,0);
});
test('capabilities auth finishing after disconnect must not create/announce media room',async()=>{
 const h=fixture(),g=deferred();h.authQueue(g);const pending=h.capabilities();await tick();
 await h.disconnect();g.resolve();await pending;
 assert.equal(h.getRoomLookups(),0);
 assert.equal(h.event('sfu:rtp-capabilities').length,0);
});
test('stage participant lookup finishing after disconnect cannot allocate a media room',async()=>{
 const h=fixture(),g=deferred();h.waitForStageParticipant(g);
 const pending=h.capabilities();await tick();
 await h.disconnect();g.resolve(true);await pending;
 assert.equal(h.getRoomLookups(),0);
 assert.equal(h.event('sfu:rtp-capabilities').length,0);
});
test('capabilities native room lookup finishing after disconnect must not announce',async()=>{
 const h=fixture(),g=deferred();h.roomQueue(g);const pending=h.capabilities();await tick();
 await h.disconnect();g.resolve();await pending;
 assert.equal(h.event('sfu:rtp-capabilities').length,0);
});
test('a delayed earlier join cleanup cannot remove a newer voice membership',async()=>{
 const h=fixture(),g=deferred();let membership=true;let leaveCalls=0;
 h.socket.leave=async()=>{if(++leaveCalls===1)await g.promise;membership=false};
 h.socket.join=()=>{membership=true};
 const older=h.join();await tick();await tick();
 const newer=h.join();await tick();await tick();
 g.resolve();await Promise.all([older,newer]);
 assert.equal(membership,true);assert.equal(h.peers.has(h.socket.id),true);
 assert.equal(h.event('sfu:joined').length,1);
});
test('a newer join must not publish while the previous join still owns an adapter leave',async()=>{
 const h=fixture(),g=deferred();let leaveCalls=0;
 h.socket.leave=async()=>{if(++leaveCalls===1)await g.promise};
 const older=h.join();await tick();await tick();
 const newer=h.join();await tick();await tick();
 assert.equal(h.event('sfu:joined').length,0);
 g.resolve();await Promise.all([older,newer]);
 assert.equal(h.event('sfu:joined').length,1);
 assert.equal(h.peers.has(h.socket.id),true);
});


// Socket.IO adapters may complete join() asynchronously. The room must never
// be published before the adapter confirms membership, or leave a ghost member
// when an in-flight join completes after disconnect/leave.
test('adapter join must complete before SFU announces joined', async () => {
 const h=fixture(), gate=deferred(), members=new Set();
 h.socket.join=async room=>{await gate.promise;members.add(room);};
 h.socket.leave=async room=>{members.delete(room);};
 const pending=h.join();await tick();await tick();
 assert.equal(h.event('sfu:joined').length,0);
 gate.resolve();await pending;
 assert.equal(h.event('sfu:joined').length,1);
 assert.equal(members.has('voice:room-1'),true);
});
test('late adapter join after socket disconnect cannot resurrect room membership', async () => {
 const h=fixture(), gate=deferred(), members=new Set();
 h.socket.join=async room=>{await gate.promise;members.add(room);};
 h.socket.leave=async room=>{members.delete(room);};
 const pending=h.join();await tick();
 h.socket.connected=false;
 const disconnected=h.request('disconnect');
 gate.resolve();await Promise.all([pending,disconnected]);
 assert.equal(members.size,0);
 assert.equal(h.peers.has(h.socket.id),false);
});
test('adapter join completing after explicit leave never restores ghost member', async () => {
 const h=fixture(), gate=deferred(), members=new Set();
 h.socket.join=async room=>{await gate.promise;members.add(room);};
 h.socket.leave=async room=>{members.delete(room);};
 const joining=h.join();await tick();
 const leaving=h.leave();await tick();gate.resolve();
 await Promise.all([joining,leaving]);
 assert.equal(members.size,0);
 assert.equal(h.peers.has(h.socket.id),false);
});
test('adapter join error never announces room presence or keeps provisional peer', async () => {
 const h=fixture(), members=new Set();
 h.socket.join=async room=>{throw Error('adapter join failed');};
 h.socket.leave=async room=>{members.delete(room);};
 await h.join();
 assert.equal(h.event('sfu:joined').length,0);
 assert.equal(h.peers.has(h.socket.id),false);
 assert.equal(members.size,0);
});
test('a replacement join waits for prior adapter join and its stale leave', async () => {
 const h=fixture(), gate=deferred(), members=new Set();let joins=0;
 h.socket.join=async room=>{joins++;if(joins===1)await gate.promise;members.add(room);};
 h.socket.leave=async room=>{members.delete(room);};
 const old=h.join();await tick();
 const replacement=h.join();await tick();await tick();
 assert.equal(members.size,0);
 gate.resolve();await Promise.all([old,replacement]);
 assert.equal(members.has('voice:room-1'),true);
 assert.equal(h.event('sfu:joined').length,1);
});

test('rejected join cleanup must not erase a replacement peer after an adapter leave delay', async () => {
 const h=fixture(), recheck=deferred(), oldLeave=deferred();
 h.authQueue({promise:Promise.resolve()},recheck);
 let leaves=0;h.socket.leave=async()=>{if(++leaves===2)await oldLeave.promise;};
 const stale=h.join();await tick();await tick();
 h.setAllowed(false);recheck.resolve();await tick();await tick();
 h.setAllowed(true);
 const newer=h.join();await tick();await tick();
 assert.equal(h.event('sfu:joined').length,0);
 oldLeave.resolve();await Promise.all([stale,newer]);
 const livePeer=h.peers.get(h.socket.id);
 assert.ok(livePeer);
 assert.equal(h.peers.get(h.socket.id),livePeer);
 assert.equal(h.room.peers.get(h.socket.id),livePeer);
});

// A failure *after* provisional adapter join must never leave a ghost peer.
test('late authorization backend exception rolls back provisional voice join',async()=>{
 const h=fixture();h.setFailAuthCall(2);await h.join();
 assert.equal(h.event('sfu:joined').length,0);
 assert.equal(h.event('sfu:error').at(-1)?.data.code,'JOIN_FAILED');
 assert.equal(h.peers.has(h.socket.id),false);
 assert.equal(h.room.peers.has(h.socket.id),false);
 assert.equal(h.memberships.has('voice:room-1'),false);
});
test('media expiry arming failure removes provisional peer and adapter membership',async()=>{
 const h=fixture();h.setExpiryFail(true);await h.join();
 assert.equal(h.event('sfu:joined').length,0);
 assert.equal(h.event('sfu:error').at(-1)?.data.code,'JOIN_FAILED');
 assert.equal(h.peers.has(h.socket.id),false);
 assert.equal(h.room.peers.has(h.socket.id),false);
 assert.equal(h.memberships.has('voice:room-1'),false);
});
test('TURN ICE credential exception after adapter join cannot retain ghost peer',async()=>{
 const h=fixture();h.setIceFail(true);await h.join();
 assert.equal(h.event('sfu:joined').length,0);
 assert.equal(h.peers.has(h.socket.id),false);
 assert.equal(h.room.peers.has(h.socket.id),false);
 assert.equal(h.memberships.has('voice:room-1'),false);
});
test('recovering after expiry failure creates exactly one clean new join',async()=>{
 const h=fixture();h.setExpiryFail(true);await h.join();
 assert.equal(h.peers.has(h.socket.id),false,'failed join must be fully undone before next join');
 h.setExpiryFail(false);await h.join();
 assert.equal(h.event('sfu:joined').length,1);
 assert.equal(h.peers.has(h.socket.id),true);
 assert.equal(h.memberships.has('voice:room-1'),true);
});
test('broadcast failure after acknowledgement does not tell client join failed',async()=>{
 const h=fixture();h.setPeerBroadcastFail(true);await h.join();
 assert.equal(h.event('sfu:joined').length,1);
 assert.equal(h.event('sfu:error').filter(e=>e.data.operation==='join').length,0);
 assert.equal(h.peers.has(h.socket.id),true);
});
test('post-join exception never announces another participant before join succeeds',async()=>{
 const h=fixture();h.setExpiryFail(true);await h.join();
 assert.equal(h.broadcasts.filter(e=>e.name==='sfu:peer-joined').length,0);
 assert.equal(h.getAdapterLeaveCount()>=1,true);
});

test('adapter leave rejection after failed join forces socket disconnect to revoke memberships',async()=>{
 const h=fixture();await h.leave();h.setExpiryFail(true);
 h.socket.leave=async()=>{throw new Error('adapter unavailable')};
 await h.join();
 assert.equal(h.getForcedDisconnects(),1,'unverifiable room membership must disconnect');
 assert.equal(h.socket.connected,false);
 assert.equal(h.peers.has(h.socket.id),false);
 assert.equal(h.memberships.size,0);
});
test('replacement join waits for delayed failed-join rollback before joining room',async()=>{
 const h=fixture();await h.leave();h.setExpiryFail(true);
 const gate=deferred();h.leaveQueue(gate);const failed=h.join();await tick();await tick();
 assert.equal(h.peers.has(h.socket.id),true,'failed peer still present until adapter leave completes');
 h.setExpiryFail(false);const replacement=h.join();await tick();
 assert.equal(h.event('sfu:joined').length,0,'success must not race past the pending adapter rollback');
 gate.resolve();await Promise.all([failed,replacement]);
 assert.equal(h.event('sfu:joined').length,1);
 assert.equal(h.peers.has(h.socket.id),true);
 assert.equal(h.memberships.has('voice:room-1'),true);
});
test('failed final authorization can be retried without a stale peer or adapter membership',async()=>{
 const h=fixture();h.setFailAuthCall(2);await h.join();
 assert.equal(h.peers.has(h.socket.id),false);
 assert.equal(h.memberships.has('voice:room-1'),false);
 h.setFailAuthCall(-1);await h.join();
 assert.equal(h.event('sfu:joined').length,1);
 assert.equal(h.peers.has(h.socket.id),true);
});
test('explicit leave that adapter refuses closes socket instead of retaining private broadcasts',async()=>{
 const h=fixture();
 h.memberships.add('voice:room-1');
 h.socket.leave=async()=>{throw new Error('adapter leave unavailable')};
 await assert.rejects(h.leave(), /adapter leave unavailable/);
 assert.equal(h.getForcedDisconnects(),1);
 assert.equal(h.socket.connected,false);
 assert.equal(h.peers.has(h.socket.id),false);
 assert.equal(h.memberships.size,0);
});
test('superseded adapter join whose rollback leave rejects disconnects and removes peer',async()=>{
 const h=fixture();await h.leave();
 const gate=deferred();
 h.socket.join=async room=>{await gate.promise;h.memberships.add(room)};
 h.socket.leave=async()=>{throw new Error('adapter rollback unavailable')};
 const join=h.join();await tick();
 const leave=h.leave();await tick();gate.resolve();
 await Promise.allSettled([join,leave]);
 assert.equal(h.getForcedDisconnects()>=1,true);
 assert.equal(h.socket.connected,false);
 assert.equal(h.peers.has(h.socket.id),false);
 assert.equal(h.memberships.size,0);
 assert.equal(h.event('sfu:joined').length,0);
});
