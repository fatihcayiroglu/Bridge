'use strict';
// Standalone regression tests for the *actual* BridgeRTC TypeScript module.
// npm's devDependency `typescript` is used to transpile only at the browser
// boundary. The production class, not a rewritten model, executes in a VM.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const ROOT = process.env.BRIDGE_TEST_ROOT || path.resolve(__dirname, '..');
const rtcSource = fs.readFileSync(path.join(ROOT, 'client/js/webrtc.ts'), 'utf8');
const policySource = fs.readFileSync(path.join(ROOT, 'client/js/core/rtc-screen-quality.ts'), 'utf8');
const compile = source => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText;

function loadBrowserRTC() {
  const toasts = [];
  const remoteEvents = [];
  const outboundEvents = [];
  let getDisplayMedia = async () => { throw new Error('Capture not prepared'); };
  let getUserMedia = async () => { throw new Error('Microphone not prepared'); };
  let enumerateDevices = async () => [];
  const registry = { get: () => null, has: () => false, register: () => {}, unregister: () => {} };
  const stubs = {
    './core/bridge-registry.ts': { BridgeRegistry: registry },
    './core/i18n/index': { t: (_key, fallback) => fallback },
    './core/utils.ts': { toast: (...args) => toasts.push(args) },
    './core/voice-panel-adapter.ts': { voicePanelAdapter: {
      attachRemoteStream: (socketId, stream, kind) => remoteEvents.push({type: 'attach', socketId, stream, kind}),
      updatePeerState: (socketId, state) => remoteEvents.push({type: 'state', socketId, state}),
      updatePeerSpeaking: (socketId, speaking) => remoteEvents.push({type: 'speaking', socketId, speaking}),
      removeVoicePeer: socketId => remoteEvents.push({type: 'remove', socketId}),
    },
    // This stub delivers every call directly, so there is never anything held to clear.
    clearVoicePanelBuffer: () => {} },
    './core/globals.ts': { getAPI: () => '', currentServerChannels: () => [] },
    './core/api-fetch.ts': { apiFetch: async () => ({ ok: false }) },
    './core/logger.ts': { createLogger: () => ({ log() {}, info() {}, warn() {}, error() {} }) },
    './core/mic-error.ts': { micErrorMessage: () => 'Microphone unavailable' },
  };
  const policies = { exports: {} };
  vm.runInNewContext(compile(policySource), {
    module: policies, exports: policies.exports,
  }, { filename: 'rtc-screen-quality.ts' });
  stubs['./core/rtc-screen-quality.ts'] = policies.exports;
  const rtcModule = { exports: {} };
  const navigator = { mediaDevices: {
    getDisplayMedia: (...args) => getDisplayMedia(...args),
    getUserMedia: (...args) => getUserMedia(...args),
    enumerateDevices: (...args) => enumerateDevices(...args),
  } };
  const storage = new Map();
  const localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
  };
  // The real module a share asks for its screen through (D10-18-02), bound to this harness's navigator: without an
  // offer from Bridge Studio it hands the same constraints to getDisplayMedia.
  const screenSource = { exports: {} };
  vm.runInNewContext(compile(fs.readFileSync(path.join(ROOT, 'client/js/core/media/screen-source.ts'), 'utf8')), {
    module: screenSource, exports: screenSource.exports, navigator, MediaStream: class MediaStream { constructor(tracks) { this.tracks = tracks; } },
  }, { filename: 'screen-source.ts' });
  stubs['./core/media/screen-source.ts'] = screenSource.exports;
  // The real sound profiles (D15-04-11), bound to this harness's storage: the default profile sends what it did.
  const audioProfiles = { exports: {} };
  vm.runInNewContext(compile(fs.readFileSync(path.join(ROOT, 'client/js/core/voice/audio-profiles.ts'), 'utf8')), {
    module: audioProfiles, exports: audioProfiles.exports, localStorage,
  }, { filename: 'audio-profiles.ts' });
  stubs['./core/voice/audio-profiles.ts'] = audioProfiles.exports;
  // The real speaker-routing module, bound to this harness's storage and document.
  const voiceActions = { exports: {} };
  vm.runInNewContext(compile(fs.readFileSync(path.join(ROOT, 'client/js/core/voice-actions.ts'), 'utf8')), {
    module: voiceActions, exports: voiceActions.exports, localStorage,
    require: () => ({ BridgeRegistry: registry }),
    document: { querySelectorAll: () => [], dispatchEvent() {} },
    Event: class Event { constructor(type) { this.type = type; } },
  }, { filename: 'voice-actions.ts' });
  stubs['./core/voice-actions.ts'] = voiceActions.exports;
  const socketHandlers = new Map();
  const socket = {
    connected: true, on(event, fn) { socketHandlers.set(event, fn); }, off(event) { socketHandlers.delete(event); },
    emit(event, payload) { outboundEvents.push({event, payload}); }, id: 'socket-a',
  };
  const peerInstances = [];
  class FakePeerConnection {
    constructor() { this.senders = []; this.closed = false; peerInstances.push(this); }
    addTrack(t) { const sender = { track: t, async replaceTrack(next) { sender.track = next; } }; this.senders.push(sender); return sender; }
    removeTrack(sender) { const index = this.senders.indexOf(sender); if (index >= 0) this.senders.splice(index, 1); }
    getSenders() { return [...this.senders]; }
    close() { this.closed = true; }
  }
  const context = {
    module: rtcModule, exports: rtcModule.exports,
    require(request) {
      if (!(request in stubs)) throw new Error('Unexpected module: ' + request);
      return stubs[request];
    },
    navigator, localStorage, console, document: { querySelectorAll: () => [], addEventListener() {}, dispatchEvent() {} }, setTimeout, clearTimeout, setInterval, clearInterval,
    RTCPeerConnection: FakePeerConnection,
    RTCSessionDescription: class RTCSessionDescription { constructor(desc) { Object.assign(this, desc); } },
    CustomEvent: class CustomEvent { constructor(type) { this.type = type; } },
  };
  vm.runInNewContext(compile(rtcSource), context, { filename: 'webrtc.ts' });
  const rtc = new rtcModule.exports.BridgeRTC(socket);
  rtc.currentChannelId = 'voice-a';
  rtc._renegotiateAll = async () => {};
  rtc._broadcastState = () => {};
  return { rtc, toasts, remoteEvents, outboundEvents, peerInstances, setCapture: fn => { getDisplayMedia = fn; },
    setMicrophone: fn => { getUserMedia = fn; },
    setEnumeration: fn => { enumerateDevices = fn; }, storage,
    trigger: (event, payload) => socketHandlers.get(event)?.(payload) };
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function track(kind) {
  return { kind, stops: 0, onended: null, stop() { this.stops += 1; } };
}
function mediaStream(includeVideo = true, includeAudio = false) {
  const video = includeVideo ? track('video') : null;
  const audio = includeAudio ? track('audio') : null;
  const tracks = [video, audio].filter(Boolean);
  return {
    video, audio,
    getTracks: () => [...tracks],
    getVideoTracks: () => tracks.filter(t => t.kind === 'video'),
    getAudioTracks: () => tracks.filter(t => t.kind === 'audio'),
    addTrack(t) { tracks.push(t); },
    removeTrack(t) { const i = tracks.indexOf(t); if (i >= 0) tracks.splice(i, 1); },
  };
}

test('a pending capture resolving after voice leave is stopped and never published', async () => {
  const env = loadBrowserRTC();
  const pending = deferred();
  env.setCapture(() => pending.promise);
  const starting = env.rtc.startScreenShare('1080p60', true);
  env.rtc.leaveVoice();
  const stream = mediaStream(true, true);
  pending.resolve(stream);
  assert.equal(await starting, false);
  assert.equal(stream.video.stops, 1);
  assert.equal(stream.audio.stops, 1);
  assert.equal(env.rtc.screenSharing, false);
  assert.equal(env.rtc.screenStream, null);
  assert.equal(env.rtc.screenAudioActive, false);
});

test('a second click cannot open another simultaneous capture prompt', async () => {
  const env = loadBrowserRTC();
  const pending = deferred();
  let calls = 0;
  env.setCapture(() => { calls++; return pending.promise; });
  const first = env.rtc.startScreenShare();
  assert.equal(await env.rtc.startScreenShare(), false);
  assert.equal(calls, 1);
  const stream = mediaStream();
  pending.resolve(stream);
  assert.equal(await first, true);
  assert.equal(env.rtc.screenSharing, true);
  assert.equal(await env.rtc.startScreenShare(), true);
  assert.equal(calls, 1);
  env.rtc.stopScreenShare();
  assert.equal(stream.video.stops, 1);
});

test('stopping a pending browser capture prompt invalidates its eventual result', async () => {
  const env = loadBrowserRTC();
  const pending = deferred();
  env.setCapture(() => pending.promise);
  const starting = env.rtc.startScreenShare();
  env.rtc.stopScreenShare();
  const stream = mediaStream();
  pending.resolve(stream);
  assert.equal(await starting, false);
  assert.equal(stream.video.stops, 1);
  assert.equal(env.rtc.screenSharing, false);
});

test('capture returning only audio does not leak that track or publish state', async () => {
  const env = loadBrowserRTC();
  const stream = mediaStream(false, true);
  env.setCapture(async () => stream);
  assert.equal(await env.rtc.startScreenShare('720p', true), false);
  assert.equal(stream.audio.stops, 1);
  assert.equal(env.rtc.screenStream, null);
  assert.equal(env.rtc.screenAudioActive, false);
});

test('failed renegotiation rolls back the captured video and audio', async () => {
  const env = loadBrowserRTC();
  const stream = mediaStream(true, true);
  env.setCapture(async () => stream);
  env.rtc._renegotiateAll = async () => { throw new Error('Signaling failed'); };
  assert.equal(await env.rtc.startScreenShare('1080p60', true), false);
  assert.ok(stream.video.stops >= 1);
  assert.ok(stream.audio.stops >= 1);
  assert.equal(env.rtc.screenStream, null);
  assert.equal(env.rtc.screenSharing, false);
  assert.equal(env.rtc.screenAudioActive, false);
});

test('an old video track ended callback cannot stop a subsequent sharing session', async () => {
  const env = loadBrowserRTC();
  const first = mediaStream();
  const second = mediaStream();
  env.setCapture(async () => first);
  assert.equal(await env.rtc.startScreenShare(), true);
  const oldEnded = first.video.onended;
  env.rtc.stopScreenShare();
  env.setCapture(async () => second);
  assert.equal(await env.rtc.startScreenShare(), true);
  oldEnded();
  assert.equal(env.rtc.screenSharing, true);
  assert.equal(env.rtc.screenStream, second);
  assert.equal(second.video.stops, 0);
});

test('leaving voice clears all display-audio ownership and state', async () => {
  const env = loadBrowserRTC();
  const stream = mediaStream(true, true);
  env.setCapture(async () => stream);
  assert.equal(await env.rtc.startScreenShare('720p', true), true);
  assert.equal(env.rtc.screenAudioActive, true);
  env.rtc.leaveVoice();
  assert.equal(env.rtc.screenAudioActive, false);
  assert.equal(env.rtc._screenAudioTrack, null);
  assert.equal(env.rtc._screenAudioSenders.size, 0);
  assert.equal(env.rtc.screenStream, null);
  assert.ok(stream.audio.stops >= 1);
});

test('ending old audio track cannot detach audio from a new capture', async () => {
  const env = loadBrowserRTC();
  const first = mediaStream(true, true);
  const second = mediaStream(true, true);
  env.setCapture(async () => first);
  assert.equal(await env.rtc.startScreenShare('720p', true), true);
  const oldAudioEnded = first.audio.onended;
  env.rtc.stopScreenShare();
  env.setCapture(async () => second);
  assert.equal(await env.rtc.startScreenShare('720p', true), true);
  oldAudioEnded();
  assert.equal(env.rtc.screenAudioActive, true);
  assert.equal(env.rtc._screenAudioTrack, second.audio);
});

test('voice cleanup during renegotiation cannot resurrect stopped sharing state', async () => {
  const env = loadBrowserRTC();
  const negotiation = deferred();
  const stream = mediaStream(true, true);
  env.setCapture(async () => stream);
  env.rtc._renegotiateAll = () => negotiation.promise;
  const start = env.rtc.startScreenShare('720p', true);
  await Promise.resolve();
  env.rtc.leaveVoice();
  negotiation.resolve();
  assert.equal(await start, false);
  assert.equal(env.rtc.screenSharing, false);
  assert.equal(env.rtc.screenAudioActive, false);
  assert.equal(env.rtc.screenStream, null);
});

test('late first capture cannot replace an already-running newer capture', async () => {
  const env = loadBrowserRTC();
  const pending = deferred();
  env.setCapture(() => pending.promise);
  const staleStart = env.rtc.startScreenShare();
  env.rtc.stopScreenShare();
  const latest = mediaStream();
  env.setCapture(async () => latest);
  assert.equal(await env.rtc.startScreenShare(), true);
  const stale = mediaStream();
  pending.resolve(stale);
  assert.equal(await staleStart, false);
  assert.equal(stale.video.stops, 1);
  assert.equal(latest.video.stops, 0);
  assert.equal(env.rtc.screenStream, latest);
});

test('screen audio uses a separate sender without replacing the microphone', async () => {
  const env = loadBrowserRTC();
  const stream = mediaStream(true, true);
  const micTrack = track('audio');
  const camTrack = track('video');
  const micSender = { track: micTrack, replaceTrack: async () => { throw new Error('microphone must not be replaced'); } };
  const videoSender = {
    track: camTrack,
    replaceTrack: async next => { videoSender.track = next; },
    getParameters: () => ({ encodings: [{}] }),
    setParameters: async () => {},
  };
  const senders = [micSender, videoSender];
  const pc = {
    getSenders: () => senders,
    addTrack: t => { const sender = { track: t }; senders.push(sender); return sender; },
    removeTrack: sender => { senders.splice(senders.indexOf(sender), 1); },
  };
  env.rtc.peers.set('peer-one', pc);
  env.setCapture(async () => stream);
  assert.equal(await env.rtc.startScreenShare('1080p60', true), true);
  assert.equal(micSender.track, micTrack);
  assert.equal(videoSender.track, camTrack, 'screen must never replace an existing camera sender');
  assert.equal(env.rtc._screenVideoSenders.get(pc)?.track, stream.video);
  assert.equal(env.rtc._screenAudioSenders.size, 1);
  assert.equal(senders.filter(s => s.track === stream.audio).length, 1);
  env.rtc.stopScreenShare();
  assert.equal(env.rtc._screenAudioSenders.size, 0);
  assert.equal(micSender.track, micTrack);
});


test('device enumeration releases temporary microphone before enumerating', async () => {
  const env = loadBrowserRTC();
  const sample = mediaStream(false, true);
  env.setMicrophone(async () => sample);
  env.setEnumeration(async () => {
    assert.equal(sample.audio.stops, 1, 'temporary microphone must be off before enumeration');
    return [{ kind: 'audioinput', deviceId: 'mic-1' }];
  });
  const result = await env.rtc.getDevices();
  assert.equal(result.microphones.length, 1);
  assert.equal(sample.audio.stops, 1);
});

test('device enumeration never retains microphone when listing fails', async () => {
  const env = loadBrowserRTC();
  const sample = mediaStream(false, true);
  env.setMicrophone(async () => sample);
  env.setEnumeration(async () => { throw new Error('NotAllowedError'); });
  const result = await env.rtc.getDevices();
  assert.equal(result.microphones.length, 0);
  assert.equal(sample.audio.stops, 1);
});

test('delayed microphone permission after leave cannot start another capture', async () => {
  const env = loadBrowserRTC();
  const previous = mediaStream(false, true);
  env.rtc.localStream = previous;
  const waiting = deferred();
  env.setMicrophone(() => waiting.promise);
  const changing = env.rtc.setMicDevice('mic-new');
  env.rtc.leaveVoice();
  const late = mediaStream(false, true);
  waiting.resolve(late);
  await changing;
  assert.equal(late.audio.stops, 1, 'late permission must be closed');
  assert.equal(env.rtc.localStream, null);
  assert.equal(previous.audio.stops, 1);
});

test('out-of-order microphone permissions cannot revert newer device selection', async () => {
  const env = loadBrowserRTC();
  const previous = mediaStream(false, true);
  env.rtc.localStream = previous;
  const slow = deferred();
  const fast = mediaStream(false, true);
  const stale = mediaStream(false, true);
  env.setMicrophone(({ audio }) => audio.deviceId.exact === 'mic-slow' ? slow.promise : Promise.resolve(fast));
  const oldRequest = env.rtc.setMicDevice('mic-slow');
  const latestRequest = env.rtc.setMicDevice('mic-fast');
  await latestRequest;
  slow.resolve(stale);
  await oldRequest;
  assert.equal(stale.audio.stops, 1, 'older permission must be stopped');
  assert.equal(env.rtc.localStream.getAudioTracks()[0], fast.audio, 'newest microphone wins');
  assert.equal(fast.audio.stops, 0);
});

test('microphone replacement failure preserves the existing active audio', async () => {
  const env = loadBrowserRTC();
  const previous = mediaStream(false, true);
  env.rtc.localStream = previous;
  const replacement = mediaStream(false, true);
  env.setMicrophone(async () => replacement);
  env.rtc.peers.set('peer-one', {
    getSenders() { return [{ track: previous.audio, replaceTrack: async () => { throw new Error('RTC closed'); } }]; },
    close() {},
  });
  await env.rtc.setMicDevice('mic-new');
  assert.equal(previous.audio.stops, 0, 'old microphone is kept until sender migration works');
  assert.equal(env.rtc.localStream.getAudioTracks()[0], previous.audio);
  assert.equal(replacement.audio.stops, 1, 'failed replacement must not leak');
});

test('audio processing permission completing after disconnect is released', async () => {
  const env = loadBrowserRTC();
  env.rtc.localStream = mediaStream(false, true);
  const delayed = deferred();
  env.setMicrophone(() => delayed.promise);
  const pending = env.rtc.setAudioProcessing({ echoCancellation: false });
  env.rtc.leaveVoice();
  const abandoned = mediaStream(false, true);
  delayed.resolve(abandoned);
  await pending;
  assert.equal(abandoned.audio.stops, 1);
  assert.equal(env.rtc.localStream, null);
});

test('partial peer microphone replacement failure rolls back earlier senders', async () => {
  const env = loadBrowserRTC();
  const old = mediaStream(false, true);
  const next = mediaStream(false, true);
  env.rtc.localStream = old;
  env.setMicrophone(async () => next);
  let firstTrack = old.audio;
  env.rtc.peers.set('peer-1', {
    getSenders() { return [{ get track() { return firstTrack; }, replaceTrack: async t => { firstTrack = t; } }]; }, close() {},
  });
  env.rtc.peers.set('peer-2', {
    getSenders() { return [{ track: old.audio, replaceTrack: async () => { throw new Error('closed'); } }]; }, close() {},
  });
  await env.rtc.setMicDevice('mic-next');
  assert.equal(firstTrack, old.audio);
  assert.equal(old.audio.stops, 0);
  assert.equal(next.audio.stops, 1);
});

test('mid-negotiation superseded microphone cannot strand its peer on stopped track', async () => {
  const env = loadBrowserRTC();
  const old = mediaStream(false, true);
  const micA = mediaStream(false, true);
  const micB = mediaStream(false, true);
  env.rtc.localStream = old;
  const firstReplacement = deferred();
  const firstReached = deferred();
  let peerTrack = old.audio;
  let calls = 0;
  const sender = { get track() { return peerTrack; }, async replaceTrack(t) {
    peerTrack = t;
    calls++;
    if (t === micA.audio) { firstReached.resolve(); await firstReplacement.promise; }
  } };
  env.rtc.peers.set('peer-1', { getSenders: () => [sender], close() {} });
  env.setMicrophone(({audio}) => Promise.resolve(audio.deviceId.exact === 'a' ? micA : micB));
  const first = env.rtc.setMicDevice('a');
  await firstReached.promise;
  const newer = env.rtc.setMicDevice('b');
  firstReplacement.resolve();
  await Promise.all([first, newer]);
  assert.equal(env.rtc.localStream.getAudioTracks()[0], micB.audio);
  assert.equal(peerTrack, micB.audio, 'peer must also be switched to newest microphone');
  assert.equal(micA.audio.stops, 1);
  assert.equal(micB.audio.stops, 0);
  assert.ok(calls >= 3, 'includes rollback to old track');
});

// V12: camera capture must obey the same lifetime/consent rules as microphone.
test('late camera permission after leaving voice is stopped without resurrecting local state', async () => {
  const env = loadBrowserRTC();
  env.rtc.localStream = mediaStream(false, true);
  const request = deferred();
  env.setMicrophone(() => request.promise);
  const opening = env.rtc.enableVideo(true);
  env.rtc.leaveVoice();
  const late = mediaStream(true, false);
  request.resolve(late);
  assert.equal(await opening, false);
  assert.equal(late.video.stops, 1);
  assert.equal(env.rtc.localStream, null);
  assert.equal(env.rtc.videoOn, false);
});

test('turning camera off cancels an unanswered capture permission prompt', async () => {
  const env = loadBrowserRTC();
  env.rtc.localStream = mediaStream(false, true);
  const request = deferred();
  env.setMicrophone(() => request.promise);
  const opening = env.rtc.enableVideo(true);
  assert.equal(await env.rtc.enableVideo(false), true);
  const late = mediaStream(true, false);
  request.resolve(late);
  assert.equal(await opening, false);
  assert.equal(late.video.stops, 1);
  assert.equal(env.rtc.videoOn, false);
  assert.equal(env.rtc.localStream.getVideoTracks().length, 0);
});

test('two simultaneous camera enable requests do not launch two browser prompts', async () => {
  const env = loadBrowserRTC();
  env.rtc.localStream = mediaStream(false, true);
  let captures = 0;
  env.setMicrophone(async () => { captures += 1; return mediaStream(true, false); });
  const first = env.rtc.enableVideo(true);
  assert.equal(await env.rtc.enableVideo(true), false);
  assert.equal(captures, 1);
  assert.equal(await first, true);
  assert.equal(env.rtc.localStream.getVideoTracks().length, 1);
});

test('camera capture missing video stops all unexpected audio tracks', async () => {
  const env = loadBrowserRTC();
  env.rtc.localStream = mediaStream(false, true);
  const capture = mediaStream(false, true);
  env.setMicrophone(async () => capture);
  assert.equal(await env.rtc.enableVideo(true), false);
  assert.equal(capture.audio.stops, 1);
  assert.equal(env.rtc.videoOn, false);
});

test('camera replacement failure preserves the previous active camera', async () => {
  const env = loadBrowserRTC();
  const old = mediaStream(true, true);
  const next = mediaStream(true, false);
  env.rtc.localStream = old;
  env.rtc.videoOn = true;
  let sent = old.video;
  env.rtc.peers.set('peer', { getSenders: () => [{ get track() { return sent; },
    replaceTrack: async () => { throw new Error('closed peer'); } }], close() {} });
  env.setMicrophone(async () => next);
  await env.rtc.setCameraDevice('cam-new');
  assert.equal(old.video.stops, 0);
  assert.equal(next.video.stops, 1);
  assert.equal(sent, old.video);
  assert.equal(env.rtc.localStream.getVideoTracks()[0], old.video);
});

test('slow older camera selection cannot overwrite the newly selected camera', async () => {
  const env = loadBrowserRTC();
  const old = mediaStream(true, true);
  const fast = mediaStream(true, false);
  const stale = mediaStream(true, false);
  env.rtc.localStream = old;
  env.rtc.videoOn = true;
  const slow = deferred();
  env.setMicrophone(({video}) => video.deviceId.exact === 'cam-slow' ? slow.promise : Promise.resolve(fast));
  const first = env.rtc.setCameraDevice('cam-slow');
  const latest = env.rtc.setCameraDevice('cam-fast');
  await latest;
  slow.resolve(stale);
  await first;
  assert.equal(env.rtc.localStream.getVideoTracks()[0], fast.video);
  assert.equal(fast.video.stops, 0);
  assert.equal(stale.video.stops, 1);
  assert.equal(old.video.stops, 1);
});

test('late camera device change following voice leave closes abandoned track', async () => {
  const env = loadBrowserRTC();
  env.rtc.localStream = mediaStream(true, true);
  env.rtc.videoOn = true;
  const request = deferred();
  env.setMicrophone(() => request.promise);
  const changing = env.rtc.setCameraDevice('cam-new');
  env.rtc.leaveVoice();
  const late = mediaStream(true, false);
  request.resolve(late);
  await changing;
  assert.equal(late.video.stops, 1);
  assert.equal(env.rtc.localStream, null);
});

test('enabling camera while screen sharing does not replace display-video sender', async () => {
  const env = loadBrowserRTC();
  env.rtc.localStream = mediaStream(false, true);
  const screen = mediaStream(true, false);
  const camera = mediaStream(true, false);
  env.rtc.screenStream = screen;
  let displaySenderTrack = screen.video;
  const senders = [{ get track() { return displaySenderTrack; }, replaceTrack: async t => { displaySenderTrack = t; } }];
  const pc = { getSenders: () => senders, addTrack: t => { const s = { track: t }; senders.push(s); return s; },
    removeTrack: s => { senders.splice(senders.indexOf(s), 1); }, close() {} };
  env.rtc.peers.set('peer', pc);
  env.setMicrophone(async () => camera);
  assert.equal(await env.rtc.enableVideo(true), true);
  assert.equal(displaySenderTrack, screen.video);
  assert.equal(senders.filter(s => s.track === camera.video).length, 1);
});

test('failed second peer camera migration restores previous sender and stops new capture', async () => {
  const env = loadBrowserRTC();
  const old = mediaStream(true, true);
  const replacement = mediaStream(true, false);
  env.rtc.localStream = old;
  env.rtc.videoOn = true;
  let firstTrack = old.video;
  env.rtc.peers.set('a', { getSenders: () => [{ get track() { return firstTrack; },
    replaceTrack: async t => { firstTrack = t; } }], close() {} });
  env.rtc.peers.set('b', { getSenders: () => [{ track: old.video,
    replaceTrack: async () => { throw new Error('closed'); } }], close() {} });
  env.setMicrophone(async () => replacement);
  await env.rtc.setCameraDevice('cam-next');
  assert.equal(firstTrack, old.video);
  assert.equal(old.video.stops, 0);
  assert.equal(replacement.video.stops, 1);
});

test('camera renegotiation failure rolls back senders without leaking capture', async () => {
  const env = loadBrowserRTC();
  const old = mediaStream(false, true);
  const replacement = mediaStream(true, false);
  env.rtc.localStream = old;
  env.setMicrophone(async () => replacement);
  let attached = null;
  const pc = { getSenders: () => attached ? [attached] : [],
    addTrack: t => { attached = { track: t }; return attached; },
    removeTrack: s => { if (s === attached) attached = null; }, close() {} };
  env.rtc.peers.set('peer', pc);
  env.rtc._renegotiateAll = async () => { throw new Error('signalling refused'); };
  assert.equal(await env.rtc.enableVideo(true), false);
  assert.equal(attached, null);
  assert.equal(replacement.video.stops, 1);
  assert.equal(env.rtc.videoOn, false);
  assert.equal(env.rtc.localStream.getVideoTracks().length, 0);
});

test('turning camera off during a blocked sender migration detaches camera after rollback', async () => {
  const env = loadBrowserRTC();
  const old = mediaStream(true, true);
  const next = mediaStream(true, false);
  env.rtc.localStream = old;
  env.rtc.videoOn = true;
  const reached = deferred();
  const unblock = deferred();
  let sent = old.video;
  const sender = { get track() { return sent; }, async replaceTrack(t) {
    sent = t;
    if (t === next.video) { reached.resolve(); await unblock.promise; }
  } };
  env.rtc.peers.set('peer', { getSenders: () => [sender], close() {} });
  env.setMicrophone(async () => next);
  const changing = env.rtc.setCameraDevice('cam-new');
  await reached.promise;
  const disabling = env.rtc.enableVideo(false);
  assert.equal(env.rtc.videoOn, false);
  assert.equal(old.video.stops, 1, 'revocation must stop the old camera immediately');
  unblock.resolve();
  await Promise.all([changing, disabling]);
  assert.equal(sent, null, 'no peer camera sender remains');
  assert.ok(next.video.stops >= 1);
  assert.equal(env.rtc.localStream.getVideoTracks().length, 0);
});

test('newer camera request supersedes a previous request blocked in sender replacement', async () => {
  const env = loadBrowserRTC();
  const old = mediaStream(true, true);
  const a = mediaStream(true, false);
  const b = mediaStream(true, false);
  env.rtc.localStream = old;
  env.rtc.videoOn = true;
  const reached = deferred();
  const unblock = deferred();
  let sent = old.video;
  let replacements = 0;
  const sender = { get track() { return sent; }, async replaceTrack(t) {
    sent = t;
    replacements += 1;
    if (t === a.video) { reached.resolve(); await unblock.promise; }
  } };
  env.rtc.peers.set('peer', { getSenders: () => [sender], close() {} });
  env.setMicrophone(({video}) => Promise.resolve(video.deviceId.exact === 'cam-a' ? a : b));
  const first = env.rtc.setCameraDevice('cam-a');
  await reached.promise;
  const latest = env.rtc.setCameraDevice('cam-b');
  unblock.resolve();
  await Promise.all([first, latest]);
  assert.equal(sent, b.video);
  assert.equal(env.rtc.localStream.getVideoTracks()[0], b.video);
  assert.equal(old.video.stops, 1);
  assert.equal(a.video.stops, 1);
  assert.equal(b.video.stops, 0);
  assert.ok(replacements >= 3, 'first device, rollback, and newest device');
});

test('successful camera capture disposes of unexpected audio and extra video tracks', async () => {
  const env = loadBrowserRTC();
  env.rtc.localStream = mediaStream(false, true);
  const captured = mediaStream(true, true);
  const extraVideo = track('video');
  captured.addTrack(extraVideo);
  env.setMicrophone(async () => captured);
  assert.equal(await env.rtc.enableVideo(true), true);
  assert.equal(captured.audio.stops, 1);
  assert.equal(extraVideo.stops, 1);
  assert.equal(captured.video.stops, 0);
  assert.equal(env.rtc.localStream.getVideoTracks().length, 1);
});

test('camera capture is not started without an active voice session', async () => {
  const env = loadBrowserRTC();
  env.rtc.currentChannelId = null;
  let captureCount = 0;
  env.setMicrophone(async () => { captureCount += 1; return mediaStream(true, false); });
  assert.equal(await env.rtc.enableVideo(true), false);
  assert.equal(captureCount, 0);
});

// V13: screen video has its own owned sender; it must never take over a camera.
test('active camera and microphone continue to send while display video starts and stops', async () => {
  const env = loadBrowserRTC();
  const local = mediaStream(true, true);
  const display = mediaStream(true, true);
  env.rtc.localStream = local;
  env.rtc.videoOn = true;
  const cameraSender = { track: local.video, replaceTrack: async t => { cameraSender.track = t; },
    getParameters: () => ({ encodings: [{}] }), setParameters: async () => {} };
  const microphoneSender = { track: local.audio };
  const senders = [microphoneSender, cameraSender];
  const pc = { getSenders: () => [...senders], addTrack(t) { const s = { track: t }; senders.push(s); return s; },
    removeTrack(s) { const index = senders.indexOf(s); if (index >= 0) senders.splice(index, 1); }, close() {} };
  env.rtc.peers.set('peer', pc);
  env.setCapture(async () => display);
  assert.equal(await env.rtc.startScreenShare('720p', true), true);
  assert.equal(cameraSender.track, local.video, 'camera sender must not be replaced by screen');
  assert.equal(microphoneSender.track, local.audio);
  assert.equal(env.rtc._screenVideoSenders.get(pc)?.track, display.video);
  assert.equal(senders.filter(s => s.track === display.video).length, 1);
  env.rtc.stopScreenShare();
  assert.equal(senders.includes(cameraSender), true);
  assert.equal(cameraSender.track, local.video);
  assert.equal(local.video.stops, 0, 'stopping share must not stop camera');
  assert.equal(display.video.stops, 1);
  assert.equal(senders.some(s => s.track === display.video), false);
  assert.equal(env.rtc._screenVideoSenders.size, 0);
  assert.equal(env.rtc.videoOn, true);
});

test('audio-only peer gets one owned display sender that is removed at stop', async () => {
  const env = loadBrowserRTC();
  const microphone = track('audio');
  const senders = [{ track: microphone }];
  const pc = { getSenders: () => senders, addTrack(t) { const s = { track: t }; senders.push(s); return s; },
    removeTrack(s) { senders.splice(senders.indexOf(s), 1); }, close() {} };
  env.rtc.peers.set('peer', pc);
  const display = mediaStream();
  env.setCapture(async () => display);
  assert.equal(await env.rtc.startScreenShare(), true);
  assert.equal(senders.length, 2);
  assert.equal(senders[1].track, display.video);
  env.rtc.stopScreenShare();
  assert.equal(senders.length, 1, 'display sender removed rather than left as null sender');
  assert.equal(senders[0].track, microphone);
});

test('screen start failure after one peer attachment rolls back all display senders', async () => {
  const env = loadBrowserRTC();
  const local = mediaStream(true, true);
  env.rtc.localStream = local;
  env.rtc.videoOn = true;
  const display = mediaStream(true, true);
  const senders = [{ track: local.video }];
  env.rtc.peers.set('first', {
    getSenders: () => senders,
    addTrack(t) { const s = { track: t }; senders.push(s); return s; },
    removeTrack(s) { senders.splice(senders.indexOf(s), 1); }, close() {},
  });
  env.rtc.peers.set('second', { getSenders: () => [], addTrack() { throw new Error('closed peer'); }, close() {} });
  env.setCapture(async () => display);
  assert.equal(await env.rtc.startScreenShare('720p', true), false);
  assert.deepEqual(senders.map(s => s.track), [local.video]);
  assert.equal(local.video.stops, 0);
  assert.equal(display.video.stops, 1);
  assert.equal(display.audio.stops, 1);
  assert.equal(env.rtc._screenVideoSenders.size, 0);
  assert.equal(env.rtc._screenAudioSenders.size, 0);
});

test('screen renegotiation failure rolls back only display sender, not camera', async () => {
  const env = loadBrowserRTC();
  const local = mediaStream(true, true);
  const display = mediaStream();
  env.rtc.localStream = local;
  env.rtc.videoOn = true;
  const senders = [{ track: local.video }];
  env.rtc.peers.set('peer', { getSenders: () => senders,
    addTrack(t) { const s = { track: t }; senders.push(s); return s; },
    removeTrack(s) { senders.splice(senders.indexOf(s), 1); }, close() {} });
  env.setCapture(async () => display);
  env.rtc._renegotiateAll = async () => { throw new Error('broken signal'); };
  assert.equal(await env.rtc.startScreenShare(), false);
  assert.deepEqual(senders.map(s => s.track), [local.video]);
  assert.equal(local.video.stops, 0);
  assert.equal(display.video.stops, 1);
  assert.equal(env.rtc.screenStream, null);
});

test('new peer joining an active screen share gets display video exactly once', async () => {
  const env = loadBrowserRTC();
  const display = mediaStream(true, true);
  env.setCapture(async () => display);
  assert.equal(await env.rtc.startScreenShare('720p', true), true);
  const senders = [];
  const pc = { addTrack(t) { const s = { track: t }; senders.push(s); return s; },
    removeTrack(s) { senders.splice(senders.indexOf(s), 1); } };
  env.rtc._attachScreenVideoTo(pc);
  env.rtc._attachScreenVideoTo(pc);
  env.rtc._attachScreenAudioTo(pc);
  assert.equal(senders.filter(s => s.track === display.video).length, 1);
  assert.equal(senders.filter(s => s.track === display.audio).length, 1);
  assert.equal(env.rtc._screenVideoSenders.get(pc)?.track, display.video);
  env.rtc.stopScreenShare();
  assert.equal(senders.length, 0);
});

test('replacing and removing a peer discards ownership of its display sender', async () => {
  const env = loadBrowserRTC();
  const display = mediaStream(true, true);
  env.setCapture(async () => display);
  assert.equal(await env.rtc.startScreenShare('720p', true), true);
  const pc = { addTrack(t) { return { track: t }; }, close() {} };
  env.rtc.peers.set('stale', pc);
  env.rtc._attachScreenVideoTo(pc);
  env.rtc._attachScreenAudioTo(pc);
  assert.equal(env.rtc._screenVideoSenders.size, 1);
  env.rtc._removePeer('stale');
  assert.equal(env.rtc._screenVideoSenders.size, 0);
  assert.equal(env.rtc._screenAudioSenders.size, 0);
});

test('old screen renegotiation finishing after restart cannot detach current display', async () => {
  const env = loadBrowserRTC();
  const first = mediaStream();
  const second = mediaStream();
  const senders = [];
  const pc = { getSenders: () => senders,
    addTrack(t) { const s = { track: t }; senders.push(s); return s; },
    removeTrack(s) { senders.splice(senders.indexOf(s), 1); }, close() {} };
  env.rtc.peers.set('peer', pc);
  const oldNegotiation = deferred();
  const firstStartedNegotiation = deferred();
  let renegotiations = 0;
  env.rtc._renegotiateAll = () => {
    if (++renegotiations === 1) { firstStartedNegotiation.resolve(); return oldNegotiation.promise; }
    return Promise.resolve();
  };
  env.setCapture(async () => first);
  const stale = env.rtc.startScreenShare();
  await firstStartedNegotiation.promise;
  env.rtc.stopScreenShare();
  env.setCapture(async () => second);
  assert.equal(await env.rtc.startScreenShare(), true);
  oldNegotiation.resolve();
  assert.equal(await stale, false);
  assert.equal(env.rtc.screenStream, second);
  assert.equal(env.rtc._screenVideoSenders.get(pc)?.track, second.video);
  assert.equal(senders.some(s => s.track === first.video), false);
  assert.equal(first.video.stops, 1);
  assert.equal(second.video.stops, 0);
});

test('actual new-peer lifecycle adds independent screen media and evicts old sender ownership', async () => {
  const env = loadBrowserRTC();
  const local = mediaStream(true, true);
  const display = mediaStream(true, true);
  env.rtc.localStream = local;
  env.rtc.videoOn = true;
  env.setCapture(async () => display);
  assert.equal(await env.rtc.startScreenShare('720p', true), true);
  // Isolate initial peer factory from unrelated codec APIs; exercise the real
  // _createPeerConnection -> attachment path on the production class.
  env.rtc._preferOpus = () => {};
  env.rtc.preferVP9 = () => {};
  const first = env.rtc._createPeerConnection('new-peer', { socketId: 'new-peer' });
  assert.equal(first.getSenders().filter(s => s.track === local.video).length, 1);
  assert.equal(first.getSenders().filter(s => s.track === display.video).length, 1);
  assert.equal(first.getSenders().filter(s => s.track === local.audio).length, 1);
  assert.equal(first.getSenders().filter(s => s.track === display.audio).length, 1);
  const second = env.rtc._createPeerConnection('new-peer', { socketId: 'new-peer' });
  assert.equal(first.closed, true);
  assert.equal(env.rtc._screenVideoSenders.has(first), false);
  assert.equal(env.rtc._screenAudioSenders.has(first), false);
  assert.equal(env.rtc._screenVideoSenders.get(second)?.track, display.video);
  assert.equal(second.getSenders().filter(s => s.track === display.video).length, 1);
  env.rtc.stopScreenShare();
  assert.equal(second.getSenders().filter(s => s.track === display.video).length, 0);
  assert.equal(second.getSenders().filter(s => s.track === local.video).length, 1);
});

test('camera off during an active screen share detaches only the camera sender', async () => {
  const env = loadBrowserRTC();
  const local = mediaStream(true, true);
  const display = mediaStream();
  env.rtc.localStream = local;
  env.rtc.videoOn = true;
  const senders = [];
  const pc = {
    getSenders: () => senders,
    addTrack(t) { const sender = { track: t, async replaceTrack(next) { sender.track = next; } }; senders.push(sender); return sender; },
    removeTrack(sender) { const at = senders.indexOf(sender); if (at >= 0) senders.splice(at, 1); },
    close() {},
  };
  const cameraSender = pc.addTrack(local.video);
  pc.addTrack(local.audio);
  env.rtc.peers.set('peer', pc);
  env.setCapture(async () => display);
  assert.equal(await env.rtc.startScreenShare(), true);
  const displaySender = env.rtc._screenVideoSenders.get(pc);
  assert.equal(await env.rtc.enableVideo(false), true);
  assert.equal(cameraSender.track, null);
  assert.equal(displaySender.track, display.video);
  assert.equal(env.rtc.screenSharing, true);
  assert.equal(display.video.stops, 0);
  env.rtc.stopScreenShare();
  assert.equal(display.video.stops, 1);
});

test('pending screen negotiation is not advertised as a successful share', async () => {
  const env = loadBrowserRTC();
  const blocked = deferred();
  const reached = deferred();
  const display = mediaStream();
  let signals = 0;
  env.rtc._renegotiateAll = () => { reached.resolve(); return blocked.promise; };
  env.rtc._broadcastState = () => { signals += 1; };
  env.setCapture(async () => display);
  const start = env.rtc.startScreenShare();
  await reached.promise;
  assert.equal(env.rtc.screenSharing, false, 'not yet committed before renegotiation');
  assert.equal(await env.rtc.startScreenShare(), false, 'second click cannot claim success prematurely');
  assert.equal(signals, 0);
  blocked.resolve();
  assert.equal(await start, true);
  assert.equal(env.rtc.screenSharing, true);
  assert.equal(signals, 1);
});

// V14 — an old, replaced RTCPeerConnection must not mutate its successor.
function newPeerPair(env, socketId = 'peer-reused') {
  env.rtc._preferOpus = () => {};
  env.rtc.preferVP9 = () => {};
  const old = env.rtc._createPeerConnection(socketId, { socketId });
  const current = env.rtc._createPeerConnection(socketId, { socketId });
  assert.equal(env.rtc.peers.get(socketId), current);
  assert.equal(old.closed, true);
  return { old, current, socketId };
}

test('V14: a delayed closed event from replaced peer cannot evict the successor', () => {
  const env = loadBrowserRTC();
  const { old, current, socketId } = newPeerPair(env);
  old.connectionState = 'closed';
  old.onconnectionstatechange();
  assert.equal(env.rtc.peers.get(socketId), current);
  assert.equal(current.closed, false);
  assert.equal(env.remoteEvents.filter(e => e.type === 'remove').length, 0);
});

test('V14: a late failed event from replaced peer cannot delete successor', () => {
  const env = loadBrowserRTC();
  const { old, current, socketId } = newPeerPair(env);
  // Exhaust the old socket's ICE restart budget; it must never remove the new peer.
  env.rtc._iceRestartAttempts.set(socketId, 1);
  old.connectionState = 'failed';
  old.onconnectionstatechange();
  assert.equal(env.rtc.peers.get(socketId), current);
  assert.equal(current.closed, false);
  assert.equal(env.remoteEvents.filter(e => e.type === 'remove').length, 0);
});

test('V14: late media from replaced peer is never attached over live media', () => {
  const env = loadBrowserRTC();
  const { old, current, socketId } = newPeerPair(env);
  const staleStream = mediaStream();
  const liveStream = mediaStream();
  current.ontrack({streams: [liveStream]});
  old.ontrack({streams: [staleStream]});
  assert.deepEqual(env.remoteEvents.map(e => e.stream), [liveStream]);
  assert.equal(env.rtc.peers.get(socketId), current);
});

test('V14: stale ICE events are not signaled for a successor connection', () => {
  const env = loadBrowserRTC();
  const { old, current, socketId } = newPeerPair(env);
  const fresh = { candidate: 'fresh-candidate' };
  current.onicecandidate({candidate: fresh});
  old.onicecandidate({candidate: { candidate: 'stale-candidate' }});
  const emitted = env.outboundEvents.filter(e => e.event === 'webrtc:ice-candidate');
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].payload.targetSocketId, socketId);
  assert.equal(emitted[0].payload.candidate, fresh);
});

test('V14: old connected event cannot clear a disconnect grace timer for the successor', () => {
  const env = loadBrowserRTC();
  const { old, current, socketId } = newPeerPair(env);
  env.rtc.stopAdaptiveBitrate = () => {};
  env.rtc.startAdaptiveBitrate = () => {};
  env.rtc._applyOpusParams = async () => {};
  current.connectionState = 'disconnected';
  current.onconnectionstatechange();
  const timer = env.rtc._peerDisconnectTimers.get(socketId);
  assert.notEqual(timer, undefined);
  old.connectionState = 'connected';
  old.onconnectionstatechange();
  assert.equal(env.rtc._peerDisconnectTimers.get(socketId), timer);
  env.rtc._clearPeerDisconnectTimer(socketId);
});

test('V14: a peer removed from the voice session cannot reattach media or ICE', () => {
  const env = loadBrowserRTC();
  env.rtc._preferOpus = () => {};
  env.rtc.preferVP9 = () => {};
  const pc = env.rtc._createPeerConnection('departed', { socketId: 'departed' });
  env.rtc._removePeer('departed');
  pc.ontrack({ streams: [mediaStream()] });
  pc.onicecandidate({ candidate: { candidate: 'stale-after-leave' } });
  pc.connectionState = 'closed';
  pc.onconnectionstatechange();
  assert.deepEqual(env.remoteEvents, []);
  assert.deepEqual(env.outboundEvents.filter(e => e.event === 'webrtc:ice-candidate'), []);
});

test('V14: synchronous closed callback during peer replacement is not recursively re-entered', () => {
  const env = loadBrowserRTC();
  env.rtc._preferOpus = () => {};
  env.rtc.preferVP9 = () => {};
  const old = env.rtc._createPeerConnection('peer', { socketId: 'peer' });
  let closes = 0;
  old.close = function close() {
    closes++;
    this.closed = true;
    this.connectionState = 'closed';
    if (closes < 5) this.onconnectionstatechange(); // bounded recursion for defect proof
  };
  const next = env.rtc._createPeerConnection('peer', { socketId: 'peer' });
  assert.equal(closes, 1, 'retiring a peer should close exactly once');
  assert.equal(env.rtc.peers.get('peer'), next);
  assert.equal(env.remoteEvents.filter(e => e.type === 'remove').length, 0);
});

test('V14: synchronous closed callback during removal does not recursively close a peer', () => {
  const env = loadBrowserRTC();
  env.rtc._preferOpus = () => {};
  env.rtc.preferVP9 = () => {};
  const old = env.rtc._createPeerConnection('peer', { socketId: 'peer' });
  let closes = 0;
  old.close = function close() {
    closes++;
    this.closed = true;
    this.connectionState = 'closed';
    if (closes < 5) this.onconnectionstatechange();
  };
  env.rtc._removePeer('peer');
  assert.equal(closes, 1, 'one removal must close once');
  assert.equal(env.rtc.peers.has('peer'), false);
  assert.equal(env.remoteEvents.filter(e => e.type === 'remove').length, 0);
});


// V15: identity classification must be driven by relayed signalling metadata,
// never by a remote track label, a peer's general sharing bit, or event order.
test('V15: outgoing offers announce distinct camera and screen stream ids', async () => {
  const env = loadBrowserRTC();
  env.rtc.currentChannelId = 'voice-a';
  env.rtc.localStream = Object.assign(mediaStream(true, true), {id: 'camera-stream'});
  env.rtc.screenStream = Object.assign(mediaStream(true, true), {id: 'display-stream'});
  const pc = env.rtc._createPeerConnection('peer-meta', {socketId:'peer-meta'});
  pc.signalingState = 'stable';
  pc.createOffer = async () => ({type:'offer', sdp:'v=0'});
  pc.setLocalDescription = async function(offer) { this.localDescription = offer; };
  await env.rtc._renegotiate(pc, 'peer-meta');
  const sent = env.outboundEvents.find(e => e.event === 'webrtc:offer');
  assert.ok(sent, 'P2P offer was emitted');
  assert.deepEqual(JSON.parse(JSON.stringify(sent.payload.mediaStreams)), {cameraId: 'camera-stream', screenId: 'display-stream'});
});

test('V15: camera and display video are classified independently, even if the display arrives first', () => {
  const env = loadBrowserRTC();
  const pc = env.rtc._createPeerConnection('peer-meta', {socketId:'peer-meta'});
  env.rtc._setRemoteMediaStreams(pc, {cameraId:'remote-camera', screenId:'remote-screen'});
  const display = Object.assign(mediaStream(true, false), {id:'remote-screen'});
  const camera = Object.assign(mediaStream(true, false), {id:'remote-camera'});
  pc.ontrack({streams:[display], track:{kind:'video'}});
  pc.ontrack({streams:[camera], track:{kind:'video'}});
  assert.deepEqual(env.remoteEvents.filter(e=>e.type==='attach').map(e=>e.kind), ['screen','video']);
});

test('V15: screen audio has its own playback identity and does not replace microphone', () => {
  const env = loadBrowserRTC();
  const pc = env.rtc._createPeerConnection('peer-meta', {socketId:'peer-meta'});
  env.rtc._setRemoteMediaStreams(pc, {cameraId:'remote-camera', screenId:'remote-screen'});
  pc.ontrack({streams:[Object.assign(mediaStream(false, true), {id:'remote-camera'})], track:{kind:'audio'}});
  pc.ontrack({streams:[Object.assign(mediaStream(false, true), {id:'remote-screen'})], track:{kind:'audio'}});
  assert.deepEqual(env.remoteEvents.filter(e=>e.type==='attach').map(e=>e.kind), ['audio','screen-audio']);
});

test('V15: unknown video fails closed instead of being treated as screen', () => {
  const env = loadBrowserRTC();
  const pc = env.rtc._createPeerConnection('peer-meta', {socketId:'peer-meta'});
  env.rtc._setRemoteMediaStreams(pc, {screenId:'screen-known'});
  const strange = Object.assign(mediaStream(true, false), {id:'not-screen'});
  strange.video.label='My Screen'; // not network-authenticated
  pc.ontrack({streams:[strange], track:{kind:'video'}});
  assert.deepEqual(env.remoteEvents.filter(e=>e.type==='attach').map(e=>e.kind), ['video']);
});

test('V15: replacement peer never inherits old stream identity mapping', () => {
  const env = loadBrowserRTC();
  const oldPc = env.rtc._createPeerConnection('peer-meta', {socketId:'peer-meta'});
  env.rtc._setRemoteMediaStreams(oldPc, {screenId:'recycled-stream'});
  const livePc = env.rtc._createPeerConnection('peer-meta', {socketId:'peer-meta'});
  const reused = Object.assign(mediaStream(true, false), {id:'recycled-stream'});
  oldPc.ontrack({streams:[reused], track:{kind:'video'}});
  livePc.ontrack({streams:[reused], track:{kind:'video'}});
  assert.deepEqual(env.remoteEvents.filter(e=>e.type==='attach').map(e=>e.kind), ['video']);
});


test('V15: incoming offer binds screen identity before setRemoteDescription fires ontrack', async () => {
  const env = loadBrowserRTC();
  const pc = env.rtc._createPeerConnection('remote-id', {socketId:'remote-id'});
  const display = Object.assign(mediaStream(true, false), {id:'display-id'});
  pc.signalingState = 'stable';
  pc.setRemoteDescription = async () => {
    pc.ontrack({streams:[display], track:{kind:'video'}});
  };
  pc.createAnswer = async () => ({type:'answer', sdp:'v=0'});
  pc.setLocalDescription = async function(desc) { this.localDescription = desc; };
  await env.trigger('webrtc:offer', {fromSocketId:'remote-id', offer:{type:'offer', sdp:'v=0'},
    mediaStreams:{cameraId:'camera-id',screenId:'display-id'}});
  assert.deepEqual(env.remoteEvents.filter(e=>e.type==='attach').map(e=>e.kind), ['screen']);
  assert.ok(env.outboundEvents.some(e=>e.event==='webrtc:answer'));
});

test('V15: incoming answer identifies camera before ontrack during setRemoteDescription', async () => {
  const env = loadBrowserRTC();
  const pc = env.rtc._createPeerConnection('remote-id', {socketId:'remote-id'});
  const camera = Object.assign(mediaStream(true, false), {id:'camera-id'});
  pc.signalingState = 'have-local-offer';
  pc.setRemoteDescription = async function(desc) {
    this.signalingState = 'stable';
    pc.ontrack({streams:[camera], track:{kind:'video'}});
  };
  await env.trigger('webrtc:answer', {fromSocketId:'remote-id', answer:{type:'answer',sdp:'v=0'},
    mediaStreams:{cameraId:'camera-id',screenId:'display-id'}});
  assert.deepEqual(env.remoteEvents.filter(e=>e.type==='attach').map(e=>e.kind), ['video']);
});

// V16 — asynchronous signalling must never outlive its owning peer.
test('V16: an initial offer finishing after peer replacement is not transmitted', async () => {
  const env = loadBrowserRTC();
  const pending = deferred();
  const original = env.rtc._createPeerConnection.bind(env.rtc);
  env.rtc._createPeerConnection = (id, info) => {
    const pc = original(id, info);
    pc.createOffer = () => pending.promise;
    pc.setLocalDescription = async function(offer) { this.localDescription = offer; };
    return pc;
  };
  const starting = env.rtc._createOffer('peer-race', {socketId:'peer-race'});
  const oldPc = env.rtc.peers.get('peer-race');
  const nextPc = original('peer-race', {socketId:'peer-race'});
  pending.resolve({type:'offer',sdp:'v=0'});
  await starting;
  assert.equal(env.rtc.peers.get('peer-race'), nextPc);
  assert.equal(oldPc.closed, true);
  assert.deepEqual(env.outboundEvents.filter(e=>e.event==='webrtc:offer'), []);
});

test('V16: an initial offer finishing after voice exit is not transmitted', async () => {
  const env = loadBrowserRTC();
  const pending = deferred();
  const original = env.rtc._createPeerConnection.bind(env.rtc);
  env.rtc._createPeerConnection = (id, info) => {
    const pc = original(id, info);
    pc.createOffer = () => pending.promise;
    pc.setLocalDescription = async function(offer) { this.localDescription = offer; };
    return pc;
  };
  const starting = env.rtc._createOffer('peer-leave', {socketId:'peer-leave'});
  env.rtc.leaveVoice();
  pending.resolve({type:'offer',sdp:'v=0'});
  await starting;
  assert.deepEqual(env.outboundEvents.filter(e=>e.event==='webrtc:offer'), []);
});

test('V16: renegotiation finishing after peer replacement emits no offer', async () => {
  const env = loadBrowserRTC();
  const pc = env.rtc._createPeerConnection('peer-reneg', {socketId:'peer-reneg'});
  pc.signalingState = 'stable';
  const pending = deferred();
  pc.createOffer = () => pending.promise;
  pc.setLocalDescription = async function(offer) { this.localDescription = offer; };
  const running = env.rtc._renegotiate(pc,'peer-reneg');
  env.rtc._createPeerConnection('peer-reneg', {socketId:'peer-reneg'});
  pending.resolve({type:'offer',sdp:'v=0'});
  await running;
  assert.deepEqual(env.outboundEvents.filter(e=>e.event==='webrtc:offer'), []);
});

test('V16: an in-flight received offer cannot answer for a retired peer', async () => {
  const env = loadBrowserRTC();
  const pc = env.rtc._createPeerConnection('peer-answer', {socketId:'peer-answer'});
  const pending = deferred();
  pc.setRemoteDescription = async () => pending.promise;
  pc.createAnswer = async () => ({type:'answer',sdp:'v=0'});
  pc.setLocalDescription = async function(answer) {this.localDescription=answer;};
  const running = env.rtc._handleOffer('peer-answer',{type:'offer',sdp:'v=0'}, {screenId:'stream-a'});
  env.rtc._createPeerConnection('peer-answer', {socketId:'peer-answer'});
  pending.resolve();
  await running;
  assert.deepEqual(env.outboundEvents.filter(e=>e.event==='webrtc:answer'), []);
});

test('V16: a received offer cannot answer after voice session has ended', async () => {
  const env = loadBrowserRTC();
  const pc = env.rtc._createPeerConnection('peer-answer-leave', {socketId:'peer-answer-leave'});
  const pending = deferred();
  pc.setRemoteDescription = async () => pending.promise;
  pc.createAnswer = async () => ({type:'answer',sdp:'v=0'});
  pc.setLocalDescription = async function(answer) {this.localDescription=answer;};
  const running = env.rtc._handleOffer('peer-answer-leave',{type:'offer',sdp:'v=0'});
  env.rtc.leaveVoice();
  pending.resolve();
  await running;
  assert.deepEqual(env.outboundEvents.filter(e=>e.event==='webrtc:answer'), []);
});

test('V16: an initial offer cannot emit after its local SDP commit outlives the peer', async () => {
  const env = loadBrowserRTC();
  const pending = deferred();
  const original = env.rtc._createPeerConnection.bind(env.rtc);
  env.rtc._createPeerConnection = (id, info) => {
    const pc = original(id, info);
    pc.createOffer = async () => ({type:'offer',sdp:'v=0'});
    pc.setLocalDescription = () => pending.promise;
    return pc;
  };
  const running = env.rtc._createOffer('peer-sdp', {socketId:'peer-sdp'});
  await Promise.resolve();
  const old = env.rtc.peers.get('peer-sdp');
  original('peer-sdp', {socketId:'peer-sdp'});
  pending.resolve();
  await running;
  assert.equal(old.closed, true);
  assert.deepEqual(env.outboundEvents.filter(e=>e.event==='webrtc:offer'), []);
});

test('V16: an old in-flight remote answer does not process ICE after retirement', async () => {
  const env = loadBrowserRTC();
  const pc = env.rtc._createPeerConnection('peer-remote-answer', {socketId:'peer-remote-answer'});
  pc.signalingState = 'have-local-offer';
  const pending = deferred();
  let flushes = 0;
  env.rtc._flushPendingIce = async () => { flushes++; };
  pc.setRemoteDescription = () => pending.promise;
  const running = env.trigger('webrtc:answer', {fromSocketId:'peer-remote-answer',answer:{type:'answer',sdp:'v=0'}});
  env.rtc._createPeerConnection('peer-remote-answer', {socketId:'peer-remote-answer'});
  pending.resolve();
  await running;
  assert.equal(flushes, 0, 'retired peer must never flush ICE intended for current peer');
});

test('V16: buffered ICE from a retired peer is discarded when a new connection replaces it', () => {
  const env = loadBrowserRTC();
  env.rtc._createPeerConnection('peer-ice', {socketId:'peer-ice'});
  env.rtc._pendingIce.set('peer-ice', [{candidate:'old-peer-candidate'}]);
  env.rtc._createPeerConnection('peer-ice', {socketId:'peer-ice'});
  assert.equal(env.rtc._pendingIce.has('peer-ice'), false);
});

test('V16: an incoming late offer after leaving voice cannot create a new peer', async () => {
  const env = loadBrowserRTC();
  env.rtc.leaveVoice();
  await env.trigger('webrtc:offer', {fromSocketId:'late-peer',offer:{type:'offer',sdp:'v=0'}});
  assert.equal(env.rtc.peers.size, 0);
  assert.deepEqual(env.outboundEvents.filter(e=>e.event==='webrtc:answer'), []);
});

test('V16: an offer completing createAnswer after replacement cannot emit a stale answer', async () => {
  const env = loadBrowserRTC();
  const pc = env.rtc._createPeerConnection('peer-answer-delay', {socketId:'peer-answer-delay'});
  const pending = deferred();
  pc.setRemoteDescription = async () => {};
  pc.createAnswer = () => pending.promise;
  pc.setLocalDescription = async function(answer) { this.localDescription = answer; };
  const running = env.rtc._handleOffer('peer-answer-delay', {type:'offer',sdp:'v=0'});
  await Promise.resolve(); await Promise.resolve();
  env.rtc._createPeerConnection('peer-answer-delay', {socketId:'peer-answer-delay'});
  pending.resolve({type:'answer',sdp:'v=0'});
  await running;
  assert.deepEqual(env.outboundEvents.filter(e=>e.event==='webrtc:answer'), []);
});

test('V16: synchronous closed event during leave cannot recursively close a connection', () => {
  const env = loadBrowserRTC();
  const pc = env.rtc._createPeerConnection('peer-exit', {socketId:'peer-exit'});
  let closes = 0;
  pc.close = function close() {
    closes++;
    this.closed = true;
    this.connectionState = 'closed';
    if (closes < 5) this.onconnectionstatechange();
  };
  env.rtc.leaveVoice();
  assert.equal(closes, 1);
  assert.equal(env.rtc.peers.size, 0);
  assert.equal(env.remoteEvents.filter(e => e.type === 'remove').length, 0);
});

test('V16: a late ICE candidate after voice exit is never queued', async () => {
  const env = loadBrowserRTC();
  env.rtc.leaveVoice();
  await env.trigger('webrtc:ice-candidate', {fromSocketId:'peer-late-ice',candidate:{candidate:'old-ice'}});
  assert.equal(env.rtc._pendingIce.size, 0);
});

// V17 regression: RTC replaceTrack can reject *after* changing sender state.
// Rollback must include the sender whose promise rejected, not just predecessors.
test('V17: failing microphone sender that mutates before rejection is rolled back', async () => {
  const env = loadBrowserRTC();
  const old = mediaStream(false, true);
  const next = mediaStream(false, true);
  env.rtc.localStream = old;
  env.setMicrophone(async () => next);
  let transmitted = old.audio;
  const sender = {
    get track() { return transmitted; },
    async replaceTrack(t) {
      transmitted = t;
      if (t === next.audio) throw new Error('sender changed before rejection');
    },
  };
  env.rtc.peers.set('peer-1', { getSenders: () => [sender], close() {} });
  await env.rtc.setMicDevice('new-mic');
  assert.equal(transmitted, old.audio, 'the rejected sender must be restored');
  assert.equal(env.rtc.localStream.getAudioTracks()[0], old.audio);
  assert.equal(old.audio.stops, 0, 'original capture must remain live');
  assert.equal(next.audio.stops, 1, 'rejected capture must be stopped');
});

test('V17: later peer rejection that mutates rolls back all previous microphone replacements', async () => {
  const env = loadBrowserRTC();
  const old = mediaStream(false, true);
  const next = mediaStream(false, true);
  env.rtc.localStream = old;
  env.setMicrophone(async () => next);
  let firstTrack = old.audio;
  let secondTrack = old.audio;
  const first = { get track() { return firstTrack; }, async replaceTrack(t) { firstTrack = t; } };
  const second = { get track() { return secondTrack; }, async replaceTrack(t) {
    secondTrack = t;
    if (t === next.audio) throw new Error('partial sender migration');
  } };
  env.rtc.peers.set('peer-1', { getSenders: () => [first], close() {} });
  env.rtc.peers.set('peer-2', { getSenders: () => [second], close() {} });
  await env.rtc.setMicDevice('new-mic');
  assert.equal(firstTrack, old.audio);
  assert.equal(secondTrack, old.audio);
  assert.equal(old.audio.stops, 0);
  assert.equal(next.audio.stops, 1);
});

test('V17: camera device selection overwrites canonical saved preference', async () => {
  const env = loadBrowserRTC();
  env.storage.set('bridge:device:camera', 'previous-camera');
  await env.rtc.setCameraDevice('fresh-camera');
  assert.equal(env.storage.get('bridge:device:camera'), 'fresh-camera');
  assert.equal(env.storage.get('bridge-camera'), 'fresh-camera');
  env.rtc.loadSavedDevices();
  assert.equal(env.rtc.selectedCameraId, 'fresh-camera');
});

test('V17: speaker device selection overwrites canonical saved preference', async () => {
  const env = loadBrowserRTC();
  env.storage.set('bridge:device:speaker', 'previous-speaker');
  await env.rtc.setSpeakerDevice('fresh-speaker');
  assert.equal(env.storage.get('bridge:device:speaker'), 'fresh-speaker');
  assert.equal(env.storage.get('bridge-speaker'), 'fresh-speaker');
  env.rtc.loadSavedDevices();
  assert.equal(env.rtc.selectedSpeakerId, 'fresh-speaker');
});

// V18 — room-scoped signaling: delayed events from an earlier voice room
// must never create peers, apply answers, or enqueue ICE in a new room.
test('V18: stale-room offer cannot create a peer in the current voice room', async () => {
  const env = loadBrowserRTC();
  let called = 0;
  env.rtc._handleOffer = async () => { called++; };
  await env.trigger('webrtc:offer', { fromSocketId: 'old-peer', channelId: 'voice-before', offer: {type:'offer',sdp:'v=0'} });
  assert.equal(called, 0);
  assert.equal(env.rtc.peers.size, 0);
});

test('V18: stale-room answer cannot update the active peer SDP', async () => {
  const env = loadBrowserRTC();
  const pc = env.rtc._createPeerConnection('peer-1', {socketId:'peer-1'});
  pc.signalingState = 'have-local-offer';
  let applied = 0;
  pc.setRemoteDescription = async () => { applied++; };
  await env.trigger('webrtc:answer', { fromSocketId:'peer-1', channelId:'voice-before', answer:{type:'answer',sdp:'v=0'} });
  assert.equal(applied, 0);
});

test('V18: stale-room ICE candidate is discarded before the new room can queue it', async () => {
  const env = loadBrowserRTC();
  await env.trigger('webrtc:ice-candidate', { fromSocketId:'peer-old', channelId:'voice-before', candidate:{candidate:'stale-ice'} });
  assert.equal(env.rtc._pendingIce.size, 0);
});

test('V18: offer for the active room remains accepted', async () => {
  const env = loadBrowserRTC();
  let offered = 0;
  env.rtc._handleOffer = async () => { offered++; };
  await env.trigger('webrtc:offer', {fromSocketId:'peer-now',channelId:'voice-a',offer:{type:'offer',sdp:'v=0'}});
  assert.equal(offered, 1);
});

test('V18: own ICE transmission announces its current voice room', () => {
  const env = loadBrowserRTC();
  const pc = env.rtc._createPeerConnection('peer-now', {socketId:'peer-now'});
  pc.onicecandidate({candidate:{candidate:'candidate-1'}});
  const ice = env.outboundEvents.find(entry => entry.event === 'webrtc:ice-candidate');
  assert.equal(ice?.payload.channelId, 'voice-a');
});

// V19 — delayed state/activity from a previous room must never paint this room.
test('V19: P2P drops old-room peer state, including stale screen-share status', () => {
  const e = loadBrowserRTC();
  e.trigger('voice:peer-state', {socketId:'peer-old', channelId:'voice-old', screensharing:true, muted:true});
  assert.deepEqual(e.remoteEvents, []);
});

test('V19: P2P drops old-room activity and does not light the speaker badge', () => {
  const e = loadBrowserRTC();
  e.trigger('voice:activity', {socketId:'peer-old', channelId:'voice-old', speaking:true});
  assert.deepEqual(e.remoteEvents, []);
});

test('V19: P2P applies peer state/activity for the active room, retaining legacy no-tag compatibility', () => {
  const e = loadBrowserRTC();
  e.trigger('voice:peer-state', {socketId:'peer', channelId:'voice-a', muted:true});
  e.trigger('voice:activity', {socketId:'peer', channelId:'voice-a', speaking:true});
  e.trigger('voice:activity', {socketId:'peer-legacy', speaking:false});
  assert.deepEqual(e.remoteEvents.map(v=>[v.type,v.socketId]), [
    ['state','peer'],['speaking','peer'],['speaking','peer-legacy']
  ]);
});

test('V19: P2P ignores peer metadata after leaving voice', () => {
  const e = loadBrowserRTC(); e.rtc.currentChannelId = null;
  e.trigger('voice:peer-state', {socketId:'peer', muted:true});
  e.trigger('voice:activity', {socketId:'peer', speaking:true});
  assert.deepEqual(e.remoteEvents, []);
});
