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
  let gates = [];
  let nextId = 0;
  function object(kind) {
    const obj = {id:`${kind}-${++nextId}`, closed:false, listeners:new Map(), close(){this.closed=true;}, on(name,fn){this.listeners.set(name,fn)},fire(name,...args){this.listeners.get(name)?.(...args)},
      iceParameters:{}, iceCandidates:[], dtlsParameters:{}, kind:'video', type:'simple', rtpParameters:{codecs:[]},
      async resume(){}, async setPreferredLayers(){}, async connect(){},
      async produce(){const gate = gates.shift(); if(gate) return gate.promise; return object('producer');},
      async consume(){const gate = gates.shift(); if(gate) return gate.promise; return object('consumer');} };
    return obj;
  }
  const room = {channelId:'room-1',router:{canConsume:()=>true,rtpCapabilities:{codecs:[]}},peers:new Map()};
  const peer = {channelId:'room-1',serverId:'server-1',userId:'u1',displayName:'User',avatarColor:'#ccc',rtpCapabilities:{codecs:[]},sendTransport:null,recvTransport:null,producers:new Map(),consumers:new Map()};
  const socket = {id:'socket-1',on(name,fn){handlers.set(name,fn)},emit(name,data){events.push({name,data})},
    to(){return {emit(name,data){broadcasts.push({name,data})}}},async join(){},async leave(){},currentVoiceChannel:'room-1',currentVoiceServer:'server-1'};
  const io={to(){return {emit(){}}}};
  rooms.set('room-1',room); peers.set(socket.id,peer); room.peers.set(socket.id,peer);
  const dependencies = {
    'node:crypto': require('node:crypto'),
    '../../../lib/sfuRegistry':{async isLocalRoom(){return true},async getRoomOwner(){return 'this-node'}},
    '../../../lib/turnConfig':{getRtcIceConfig:()=>({iceServers:[],iceTransportPolicy:'all'})},
    './rooms':{
      sfuRooms:rooms,sfuPeers:peers,RoomOwnedElsewhereError:class extends Error{},
      async getOrCreateRoom(){return room}, getRoomPeerList(){return []},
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
    '../stage':{async isStageParticipant(){return true},async isStageSpeaker(){return true}},
    './estimateWatch': { watchEstimate() {} }, './authority':{async authorizeChannelMediaRoom(){return allowed?{serverId:'server-1',isGroup:false,channelType:'voice'}:null}},
    '../../mediaExpiryEviction':{async armMediaExpiryEviction(){}},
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
    request, room,peer,rooms,peers,events,broadcasts,object,
    queue(...gs){gates.push(...gs)},setAllowed(value){allowed=value},
    event(name){return events.filter(x=>x.name===name)},
    create:(direction='send')=>request('sfu:create-transport',{channelId:'room-1',direction,requestId:'r1'}),
    produce:()=>request('sfu:produce',{channelId:'room-1',kind:'audio',rtpParameters:{codecs:[]},requestId:'p1'}),
    consume:()=>request('sfu:consume',{channelId:'room-1',producerId:'remote-producer',rtpCapabilities:{codecs:[]},requestId:'c1'}),
    leave:()=>request('sfu:leave',{channelId:'room-1'}),
    addProducer(){const remote={...peer,producers:new Map([['audio',{id:'remote-producer'}]])};room.peers.set('remote',remote)},
  };
}

test('normal WebRTC transport creation publishes exactly one live transport',async()=>{
 const h=fixture(); const t=h.object('transport'); const gate=deferred();h.queue(gate);const pending=h.create();await tick();gate.resolve(t);await pending;
 assert.equal(h.peer.sendTransport,t);assert.equal(t.closed,false);assert.equal(h.event('sfu:transport-created').length,1);
});
test('a transport resolving after leave is closed and never published',async()=>{
 const h=fixture();const gate=deferred();h.queue(gate);const pending=h.create();await tick();await h.leave();const t=h.object('transport');gate.resolve(t);await pending;
 assert.equal(t.closed,true);assert.equal(h.peer.sendTransport,null);assert.equal(h.event('sfu:transport-created').length,0);
});
test('a transport resolving after room replacement is rejected',async()=>{
 const h=fixture();const gate=deferred();h.queue(gate);const pending=h.create();await tick();h.rooms.set('room-1',{...h.room,peers:new Map()});const t=h.object('transport');gate.resolve(t);await pending;
 assert.equal(t.closed,true);assert.equal(h.peer.sendTransport,null);assert.equal(h.event('sfu:transport-created').length,0);
});
test('two parallel transport requests cannot overwrite a successful transport',async()=>{
 const h=fixture();const a=deferred(),b=deferred();h.queue(a,b);const pa=h.create(),pb=h.create();await tick();const second=h.object('transport');b.resolve(second);await pb;const first=h.object('transport');a.resolve(first);await pa;
 assert.equal(h.peer.sendTransport,second);assert.equal(first.closed,true);assert.equal(h.event('sfu:transport-created').length,1);
});
test('permission revoked during transport creation closes pending media transport',async()=>{
 const h=fixture();const gate=deferred();h.queue(gate);const pending=h.create();await tick();h.setAllowed(false);const t=h.object('transport');gate.resolve(t);await pending;
 assert.equal(t.closed,true);assert.equal(h.peer.sendTransport,null);assert.equal(h.event('sfu:transport-created').length,0);
});
test('normal producer publication records and announces one live producer',async()=>{
 const h=fixture();h.peer.sendTransport=h.object('transport');const p=h.object('producer');const gate=deferred();h.queue(gate);const pending=h.produce();await tick();gate.resolve(p);await pending;
 assert.equal(h.peer.producers.get('audio'),p);assert.equal(h.event('sfu:produced').length,1);assert.equal(p.closed,false);
});
test('producer returned after leave closes without publication or broadcast',async()=>{
 const h=fixture();h.peer.sendTransport=h.object('transport');const gate=deferred();h.queue(gate);const pending=h.produce();await tick();await h.leave();const p=h.object('producer');gate.resolve(p);await pending;
 assert.equal(p.closed,true);assert.equal(h.peer.producers.size,0);assert.equal(h.event('sfu:produced').length,0);assert.equal(h.broadcasts.filter(x=>x.name==='sfu:new-producer').length,0);
});
test('two concurrent producer requests cannot overwrite a published producer',async()=>{
 const h=fixture();h.peer.sendTransport=h.object('transport');const a=deferred(),b=deferred();h.queue(a,b);const pa=h.produce(),pb=h.produce();await tick();const p2=h.object('producer');b.resolve(p2);await pb;const p1=h.object('producer');a.resolve(p1);await pa;
 assert.equal(h.peer.producers.get('audio'),p2);assert.equal(p1.closed,true);assert.equal(h.event('sfu:produced').length,1);
});
test('normal consumer creation publishes one paused consumer',async()=>{
 const h=fixture();h.addProducer();h.peer.recvTransport=h.object('transport');const gate=deferred();h.queue(gate);const pending=h.consume();await tick();const c=h.object('consumer');gate.resolve(c);await pending;
 assert.equal(h.peer.consumers.get('remote-producer'),c);assert.equal(c.closed,false);assert.equal(h.event('sfu:consumed').length,1);
});
test('consumer resolving after leave must close without publishing',async()=>{
 const h=fixture();h.addProducer();h.peer.recvTransport=h.object('transport');const gate=deferred();h.queue(gate);const pending=h.consume();await tick();await h.leave();const c=h.object('consumer');gate.resolve(c);await pending;
 assert.equal(c.closed,true);assert.equal(h.peer.consumers.size,0);assert.equal(h.event('sfu:consumed').length,0);
});
test('parallel consume requests cannot replace an already published consumer',async()=>{
 const h=fixture();h.addProducer();h.peer.recvTransport=h.object('transport');const a=deferred(),b=deferred();h.queue(a,b);const pa=h.consume(),pb=h.consume();await tick();const c2=h.object('consumer');b.resolve(c2);await pb;const c1=h.object('consumer');a.resolve(c1);await pa;
 assert.equal(h.peer.consumers.get('remote-producer'),c2);assert.equal(c1.closed,true);assert.equal(h.event('sfu:consumed').length,1);
});

test('producer resolving after room replacement does not publish into the old room',async()=>{
 const h=fixture();h.peer.sendTransport=h.object('transport');const gate=deferred();h.queue(gate);const pending=h.produce();await tick();h.rooms.set('room-1',{...h.room,peers:new Map()});const p=h.object('producer');gate.resolve(p);await pending;
 assert.equal(p.closed,true);assert.equal(h.event('sfu:produced').length,0);
});
test('publisher permission revoked while native producer allocation is pending',async()=>{
 const h=fixture();h.peer.sendTransport=h.object('transport');const gate=deferred();h.queue(gate);const pending=h.produce();await tick();h.setAllowed(false);const p=h.object('producer');gate.resolve(p);await pending;
 assert.equal(p.closed,true);assert.equal(h.peer.producers.size,0);assert.equal(h.event('sfu:produced').length,0);
});
test('consumer returned after source producer closes is discarded',async()=>{
 const h=fixture();h.addProducer();h.peer.recvTransport=h.object('transport');const gate=deferred();h.queue(gate);const pending=h.consume();await tick();h.room.peers.delete('remote');const c=h.object('consumer');gate.resolve(c);await pending;
 assert.equal(c.closed,true);assert.equal(h.event('sfu:consumed').length,0);
});
test('consumer returned after destination transport replacement is discarded',async()=>{
 const h=fixture();h.addProducer();h.peer.recvTransport=h.object('transport');const gate=deferred();h.queue(gate);const pending=h.consume();await tick();h.peer.recvTransport=h.object('transport');const c=h.object('consumer');gate.resolve(c);await pending;
 assert.equal(c.closed,true);assert.equal(h.event('sfu:consumed').length,0);
});
test('receiver permission revoked while consumer allocation is pending',async()=>{
 const h=fixture();h.addProducer();h.peer.recvTransport=h.object('transport');const gate=deferred();h.queue(gate);const pending=h.consume();await tick();h.setAllowed(false);const c=h.object('consumer');gate.resolve(c);await pending;
 assert.equal(c.closed,true);assert.equal(h.peer.consumers.size,0);assert.equal(h.event('sfu:consumed').length,0);
});
test('old transportclose event cannot remove a newly published producer',async()=>{
 const h=fixture();h.peer.sendTransport=h.object('transport');const first=h.object('producer');const g1=deferred();h.queue(g1);const p1=h.produce();await tick();g1.resolve(first);await p1;h.peer.producers.delete('audio');const replacement=h.object('producer');const g2=deferred();h.queue(g2);const p2=h.produce();await tick();g2.resolve(replacement);await p2;
 first.fire('transportclose');assert.equal(h.peer.producers.get('audio'),replacement);
});
test('old producerclose cannot delete or notify for a replacement consumer',async()=>{
 const h=fixture();h.addProducer();h.peer.recvTransport=h.object('transport');const first=h.object('consumer');const g1=deferred();h.queue(g1);const p1=h.consume();await tick();g1.resolve(first);await p1;h.peer.consumers.delete('remote-producer');const replacement=h.object('consumer');const g2=deferred();h.queue(g2);const p2=h.consume();await tick();g2.resolve(replacement);await p2;
 first.fire('producerclose');assert.equal(h.peer.consumers.get('remote-producer'),replacement);assert.equal(h.event('sfu:producer-closed').length,0);
});
