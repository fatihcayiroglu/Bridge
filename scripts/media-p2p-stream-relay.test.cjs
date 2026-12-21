'use strict';
// Executes the actual server voice handler through a minimal CommonJS VM.
// No DB, Socket.IO server, network, or Vitest is emulated as a passing integration test.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const ROOT = process.env.BRIDGE_TEST_ROOT || path.resolve(__dirname, '..');
function compileServerModule(relativePath) {
  const source = fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
  return ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText;
}

const compiled = compileServerModule('server/socket/handlers/voice.ts');
const memberTimeout = { exports: {} };
vm.runInNewContext(compileServerModule('server/lib/memberTimeout.ts'), {
  module: memberTimeout, exports: memberTimeout.exports,
}, { filename: 'server/lib/memberTimeout.ts' });

function createRelayFixture(opts = {}) {
  const module = { exports: {} };
  const emitted = [];
  const handlers = new Map();
  const stubs = {
    '../../music': { readMusicQueue: async () => ({ current:null }) },
    '../../lib/redisAdapter': { isRedisAvailable: () => Boolean(opts.loadRoster),
      cache: { withKeyLock: (_key, cb) => cb(),
        getAuthoritative: key => opts.loadRoster?.(key),
        setAuthoritative: async () => {}, delAuthoritative: async () => {} } },
    '../../middleware/validate': { validateSocketPayload: () => ({ valid:true }), socketSchemas: { webrtcSignal:{} } },
    '../../db/repositories': { Channels: {}, Members: {} },
    '../../lib/permissions': { resolvePermissions:async()=>0, hasPermission:()=>false, PERMS:{} },
    '../handlerIsolation': { isolateSocketHandler: (_socket, _name, fn) => fn },
    '../../lib/envNumbers': { envSafeInt: (_name, fallback) => fallback },
    '../../lib/channelContentAvailability': { channelLiveForMedia:async()=>true,
      channelMediaLiveWindow:opts.mediaWindow || (async()=>({live:true, remainingMs:2000})) },
    '../mediaExpiryEviction': { armMediaExpiryEviction: async()=>{} },
    // voice.ts detaches activities on its leave paths (activities are a
    // voice-room feature). Relay contract tests do not assert activity state,
    // so a no-op stub keeps the VM dependency map complete — same shape as the
    // sfu-*.node.test.cjs fixtures.
    '../activityDetach': { detachActivitiesForVoiceChannel: async()=>{} },
    '../../lib/memberTimeout': memberTimeout.exports,
  };
  vm.runInNewContext(compiled, {
    module, exports:module.exports, require(id) {
      if (!(id in stubs)) throw new Error('Unknown server dependency '+id);
      return stubs[id];
    },
    process:{env:{}}, performance, setTimeout, clearTimeout, console,
  }, {filename:'server/socket/handlers/voice.ts'});
  const socket = {
    id:'sender', currentVoiceChannel:'ch-valid', currentVoiceServer:null,
    rooms:new Set(['voice:ch-valid']),
    on(event, handler) { handlers.set(event, handler); },
    emit() {}, join(room) {this.rooms.add(room);}, leave(room) {this.rooms.delete(room);},
    to(target) { return { emit(event, payload) { emitted.push({target,event,payload}); } }; },
  };
  const io = {to(target) {return {emit(event,payload) {emitted.push({target,event,payload});}};}};
  module.exports.registerVoiceHandlers(socket, io, {_id:'test-user',displayName:'Test',avatarColor:'#000'});
  const setup = async () => {
    if (opts.loadRoster) return; // test-controlled async Redis roster
    await module.exports.__setVoiceRoomForTest('ch-valid', [
      {socketId:'sender',userId:'sender-u',displayName:'S',avatarColor:'#000'},
      {socketId:'receiver',userId:'receiver-u',displayName:'R',avatarColor:'#000'},
    ]);
  };
  return {socket, emitted, setup,
    trigger: async (event, payload) => handlers.get(event)(payload)};
}

test('V15 relay: authorized offer forwards bounded media identity and drops injected keys', async () => {
  const fixture = createRelayFixture(); await fixture.setup();
  await fixture.trigger('webrtc:offer',{targetSocketId:'receiver',offer:{type:'offer',sdp:'v=0'},channelId:'ch-valid',
    mediaStreams:{cameraId:'cam-42',screenId:'screen-77',custom:'not-allowed'}});
  assert.equal(fixture.emitted.length,1);
  assert.equal(fixture.emitted[0].target,'receiver');
  assert.deepEqual(JSON.parse(JSON.stringify(fixture.emitted[0].payload.mediaStreams)),{cameraId:'cam-42',screenId:'screen-77'});
});

test('V15 relay: authorized answer rejects oversize screen identifier, keeps bounded camera id', async () => {
  const f=createRelayFixture(); await f.setup();
  await f.trigger('webrtc:answer',{targetSocketId:'receiver',answer:{type:'answer',sdp:'v=0'},
    mediaStreams:{cameraId:'small',screenId:'x'.repeat(5000)}});
  assert.equal(f.emitted.length,1);
  assert.deepEqual(JSON.parse(JSON.stringify(f.emitted[0].payload.mediaStreams)),{cameraId:'small'});
});

test('V15 relay: removed voice-room membership blocks metadata and SDP forwarding', async () => {
  const f=createRelayFixture(); await f.setup(); f.socket.rooms.clear();
  await f.trigger('webrtc:offer',{targetSocketId:'receiver',offer:{type:'offer',sdp:'v=0'},
    mediaStreams:{screenId:'one'}});
  assert.equal(f.emitted.length,0);
});

test('V15 relay: target outside the authorized voice roster receives nothing', async () => {
  const f=createRelayFixture(); await f.setup();
  await f.trigger('webrtc:answer',{targetSocketId:'outside',answer:{type:'answer',sdp:'v=0'},
    mediaStreams:{cameraId:'one'}});
  assert.equal(f.emitted.length,0);
});

test('V15 relay: offers without media metadata continue to relay unchanged', async () => {
  const f=createRelayFixture(); await f.setup();
  await f.trigger('webrtc:offer',{targetSocketId:'receiver',offer:{type:'offer',sdp:'v=0'}});
  assert.equal(f.emitted.length,1);
  assert.equal(f.emitted[0].payload.offer.sdp,'v=0');
  assert.equal(f.emitted[0].payload.mediaStreams,undefined);
});

// V18 — verified room identity must accompany every forwarded P2P signal.
test('V18 relay: answer contains the authorized voice room id', async () => {
  const f = createRelayFixture(); await f.setup();
  await f.trigger('webrtc:answer',{targetSocketId:'receiver',answer:{type:'answer',sdp:'v=0'}});
  assert.equal(f.emitted.length, 1);
  assert.equal(f.emitted[0].payload.channelId, 'ch-valid');
});

test('V18 relay: ICE candidate contains the authorized voice room id', async () => {
  const f = createRelayFixture(); await f.setup();
  await f.trigger('webrtc:ice-candidate',{targetSocketId:'receiver',candidate:{candidate:'candidate-2'}});
  assert.equal(f.emitted.length, 1);
  assert.equal(f.emitted[0].payload.channelId, 'ch-valid');
});


test('V18 relay: a sender changing rooms during asynchronous roster read cannot relay', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const f = createRelayFixture({loadRoster: () => pending}); await f.setup();
  const running = f.trigger('webrtc:offer',{targetSocketId:'receiver',offer:{type:'offer',sdp:'v=0'},channelId:'ch-valid'});
  f.socket.rooms.delete('voice:ch-valid');
  f.socket.currentVoiceChannel = 'another-room';
  f.socket.rooms.add('voice:another-room');
  finish([{socketId:'sender'}, {socketId:'receiver'}]);
  await running;
  assert.equal(f.emitted.length, 0);
});

test('V18 relay: a sender cannot tag an authorized message with a different voice room', async () => {
  const f = createRelayFixture(); await f.setup();
  await f.trigger('webrtc:ice-candidate', {
    targetSocketId:'receiver',channelId:'old-room',candidate:{candidate:'stale'}
  });
  assert.equal(f.emitted.length, 0);
});

// V19 — outbound peer metadata must stay in the room named by the client.
test('V19 relay: late old-room peer state is never broadcast in a new room', async () => {
  const f=createRelayFixture(); await f.setup();
  await f.trigger('voice:state-update', {channelId:'old-room', muted:true, deafened:false, screensharing:true, video:false});
  assert.equal(f.emitted.length,0);
});

test('V19 relay: late old-room activity never lights a speaker in the new room', async () => {
  const f=createRelayFixture(); await f.setup();
  await f.trigger('voice:activity', {channelId:'old-room', speaking:true});
  assert.equal(f.emitted.length,0);
});

test('V19 relay: valid state and activity have server-authorized room identity', async () => {
  const f=createRelayFixture(); await f.setup();
  await f.trigger('voice:state-update', {channelId:'ch-valid', muted:true, deafened:false, screensharing:false, video:false});
  await f.trigger('voice:activity', {channelId:'ch-valid', speaking:true});
  assert.equal(f.emitted.length,2);
  assert.deepEqual(f.emitted.map(x=>[x.event,x.payload.channelId]),
    [['voice:peer-state','ch-valid'],['voice:activity','ch-valid']]);
});

test('V19 relay: delayed permission check cannot forward state after room switch', async () => {
  let release;
  const wait=new Promise(resolve=>{release=resolve});
  const f=createRelayFixture({mediaWindow:()=>wait}); await f.setup();
  f.socket.currentVoiceServer='sv';
  const pending=f.trigger('voice:state-update', {channelId:'ch-valid', muted:false, deafened:false, screensharing:true, video:false});
  f.socket.currentVoiceChannel='new-room';
  f.socket.rooms.delete('voice:ch-valid'); f.socket.rooms.add('voice:new-room');
  release({live:true,remainingMs:2000});
  await pending;
  assert.equal(f.emitted.length,0);
});

test('V19 relay: delayed permission check cannot forward speaking after room switch', async () => {
  let release;
  const wait=new Promise(resolve=>{release=resolve});
  const f=createRelayFixture({mediaWindow:()=>wait}); await f.setup();
  f.socket.currentVoiceServer='sv';
  const pending=f.trigger('voice:activity', {channelId:'ch-valid',speaking:true});
  f.socket.currentVoiceChannel='new-room';
  f.socket.rooms.delete('voice:ch-valid'); f.socket.rooms.add('voice:new-room');
  release({live:true,remainingMs:2000});
  await pending;
  assert.equal(f.emitted.length,0);
});
