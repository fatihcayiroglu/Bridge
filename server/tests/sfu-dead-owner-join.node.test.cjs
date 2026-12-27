'use strict';
// Executes the production SFU signaling handler (TypeScript transpiled into an
// isolated VM). A controlled ownership double models the atomic Redis claim
// decision; this is NOT a live Redis or Chromium test.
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

function fixture({ currentOwner = 'dead-node', ownerAlive = false, claimError = null, allowed = true, joinAfterLeave = false, cachedLocalRoom = false } = {}) {
  const handlers = new Map();
  const messages = [];
  const sfuRooms = new Map();
  const sfuPeers = new Map();
  const calls = { claim: 0, isLocalRoom: 0, getOwner: 0 };
  class RoomOwnedElsewhereError extends Error {
    constructor(channelId, ownerNodeId) { super('owned elsewhere'); this.channelId = channelId; this.ownerNodeId = ownerNodeId; }
  }
  const registry = {
    async isLocalRoom() { calls.isLocalRoom++; return currentOwner === null || currentOwner === 'this-node'; },
    async getRoomOwner() { calls.getOwner++; return currentOwner; },
  };
  const room = {
    channelId: 'voice-1',
    router: { rtpCapabilities: { codecs: [] } },
    peers: new Map(),
  };
  if (cachedLocalRoom) sfuRooms.set('voice-1', room);
  const deps = {
    'node:crypto': require('node:crypto'),
    '../../../lib/sfuRegistry': registry,
    '../../../lib/turnConfig': { getRtcIceConfig: () => ({ iceServers: [], iceTransportPolicy: 'all' }) },
    './rooms': {
      sfuRooms, sfuPeers, RoomOwnedElsewhereError,
      async getOrCreateRoom(channelId) {
        calls.claim++;
        if (sfuRooms.has(channelId)) return sfuRooms.get(channelId);
        if (claimError) throw claimError;
        // Models the atomic Redis claim: a live remote owner redirects;
        // an expired remote owner is taken over without opening two rooms.
        if (currentOwner && currentOwner !== 'this-node' && ownerAlive) {
          throw new RoomOwnedElsewhereError(channelId, currentOwner);
        }
        sfuRooms.set(channelId, room);
        return room;
      },
      createWebRtcTransport() { throw Error('not used in join'); },
      getRoomPeerList: () => [],
      async cleanupPeer(socketId) { sfuPeers.delete(socketId); },
    },
    './config': { SIMULCAST_ENCODINGS: [], SCREENSHARE_ENCODINGS: [] },
    './workers': { initMediasoup() {}, isSFUReady() { return true; } },
    '../../../db/repositories': { GroupDms: { async findMember() { return null; } } },
    '../../../lib/logger': { info() {}, warn() {}, error() {} },
    '../../handlerIsolation': { isolateSocketHandler: (_socket, _name, fn) => fn },
    '../stage': { isStageParticipant: () => true, isStageSpeaker: () => true },
    './estimateWatch': { watchEstimate() {} }, './authority': { authorizeChannelMediaRoom: async () => allowed
      ? { serverId: 'srv-1', isGroup: false, channelType: 'voice' } : null },
    '../../mediaExpiryEviction': { async armMediaExpiryEviction() {} },
    '../../activityDetach': { async detachActivitiesForVoiceChannel() {} },
    '../../../lib/voiceModeration': { async isServerMuted() { return false; } },
  };
  const module = { exports: {} };
  deps['./encodings'] = loadEncodings(deps['./config']);
  deps['./codecs'] = loadCodecs();
  vm.runInNewContext(CODE, {
    module, exports: module.exports,
    require: name => { if (!(name in deps)) throw Error('unmocked import ' + name); return deps[name]; },
    process, Promise, Map, Set, Date,
  }, { filename: FILE });
  const socket = {
    id: 'client-1',
    on(name, fn) { handlers.set(name, fn); },
    emit(name, data) { messages.push({ name, data }); },
    to() { return { emit() {} }; },
    async join() {}, async leave() {},
  };
  const io = { to() { return { emit() {} }; } };
  module.exports.registerSFUHandlers(socket, io, { _id: 'u1', displayName: 'Test', avatarColor: '#aabbcc' });
  async function join() {
    assert.equal(typeof handlers.get('sfu:join'), 'function');
    await handlers.get('sfu:join')({ channelId: 'voice-1', serverId: null, rtpCapabilities: { codecs: [] }, requestId: 'req-1' });
    if (joinAfterLeave) await handlers.get('sfu:leave')({ channelId: 'voice-1' });
  }
  return { messages, calls, socket, sfuPeers, sfuRooms, join };
}
const event = (h, name) => h.messages.find(x => x.name === name)?.data;

test('an expired remote owner does not force redirect: atomic claim takes over', async () => {
  const h = fixture({ currentOwner: 'dead-node', ownerAlive: false });
  await h.join();
  assert.equal(h.calls.claim, 1, 'must attempt the atomic claim despite the stale room key');
  assert.equal(event(h, 'sfu:redirect'), undefined);
  assert.ok(event(h, 'sfu:joined'), 'the first authorized caller recovers the abandoned room');
  assert.equal(h.sfuRooms.has('voice-1'), true);
});

test('live remote owner still redirects without creating a local room', async () => {
  const h = fixture({ currentOwner: 'healthy-node', ownerAlive: true });
  await h.join();
  assert.equal(h.calls.claim, 1, 'the atomic claim resolves who owns the room');
  assert.equal(event(h, 'sfu:redirect')?.ownerNodeId, 'healthy-node');
  assert.equal(h.sfuRooms.size, 0);
  assert.equal(event(h, 'sfu:joined'), undefined);
});

test('ownership race resolves through the atomic claim, not a prior read', async () => {
  const h = fixture({ currentOwner: 'new-node', ownerAlive: true });
  await h.join();
  assert.equal(event(h, 'sfu:redirect')?.ownerNodeId, 'new-node');
  assert.equal(h.calls.claim, 1);
});

test('unowned room can still be created and joined', async () => {
  const h = fixture({ currentOwner: null });
  await h.join();
  assert.ok(event(h, 'sfu:joined'));
  assert.equal(h.calls.claim, 1);
  assert.equal(h.sfuPeers.size, 1);
});

test('local room keeps its normal join behavior', async () => {
  const h = fixture({ currentOwner: 'this-node' });
  await h.join();
  assert.ok(event(h, 'sfu:joined'));
  assert.equal(h.calls.claim, 1);
});

test('registry outage rejects join rather than guessing ownership', async () => {
  const h = fixture({ currentOwner: 'dead-node', claimError: new Error('Redis is unavailable') });
  await h.join();
  assert.equal(h.calls.claim, 1);
  assert.equal(event(h, 'sfu:error')?.code, 'JOIN_FAILED');
  assert.equal(event(h, 'sfu:joined'), undefined);
  assert.equal(h.sfuRooms.size, 0);
});

test('failed authorization never consults room ownership or creates a room', async () => {
  const h = fixture({ allowed: false, currentOwner: 'dead-node' });
  await h.join();
  assert.equal(h.calls.claim, 0);
  assert.equal(event(h, 'sfu:error')?.code, 'FORBIDDEN');
});

test('expired-owner takeover does not leak another node ID into joined payload', async () => {
  const h = fixture({ currentOwner: 'dead-node', ownerAlive: false });
  await h.join();
  const joined = event(h, 'sfu:joined');
  assert.ok(joined);
  assert.equal('ownerNodeId' in joined, false);
  assert.equal(h.socket.currentVoiceChannel, 'voice-1');
});


test('existing local router is not reused when Redis names another owner', async () => {
  const h = fixture({ currentOwner: 'new-owner', ownerAlive: true, cachedLocalRoom: true });
  await h.join();
  assert.equal(h.calls.claim, 0, 'must reject the stale local router before using it');
  assert.equal(h.calls.isLocalRoom, 1);
  assert.equal(event(h, 'sfu:redirect')?.ownerNodeId, 'new-owner');
  assert.equal(h.sfuPeers.size, 0);
});

test('existing local router is reused when Redis still names this node', async () => {
  const h = fixture({ currentOwner: 'this-node', cachedLocalRoom: true });
  await h.join();
  assert.equal(h.calls.isLocalRoom, 1);
  assert.equal(h.calls.claim, 1);
  assert.ok(event(h, 'sfu:joined'));
});
