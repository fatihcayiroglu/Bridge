// scripts/p2p-signaling/socket-tap.js
//
// Browser init script for the P2P signaling-volume measurement
// (docs/P2P_SIGNALING_RUNNER_PROCEDURE.md §3). Inject with Playwright
// `addInitScript` before any app script runs, alongside scripts/medialab/lib/page.js.
//
// It only OBSERVES the app's Socket.IO sockets through the client's own
// onAny / onAnyOutgoing listeners (socket.io-client >= 4.5). It never wraps
// emit, never changes arguments, and never records a payload: no SDP, no ICE
// candidate string, no token. Per event it keeps {t, dir, event, peer} where
// peer is the counterpart's socket id taken from the routing field.
//
//   window.__p2pSig.records      the observations
//   window.__p2pSig.drain()      returns and clears them (for periodic JSONL export)
(() => {
  if (window.__p2pSig) return;
  const SIGNALING = new Set(['webrtc:offer', 'webrtc:answer', 'webrtc:ice-candidate']);
  const sig = window.__p2pSig = {
    records: [],
    drain() { return sig.records.splice(0, sig.records.length); },
  };
  const peerOf = (payload, field) => {
    const v = payload && typeof payload === 'object' ? payload[field] : undefined;
    return typeof v === 'string' && v.length <= 64 ? v : null;
  };
  const tapped = new WeakSet();
  const tap = (socket) => {
    if (!socket || typeof socket !== 'object' || tapped.has(socket)) return socket;
    if (typeof socket.onAny !== 'function' || typeof socket.onAnyOutgoing !== 'function') {
      sig.records.push({ t: Date.now(), ev: 'tap-unsupported' });
      return socket;
    }
    tapped.add(socket);
    socket.onAnyOutgoing((event, payload) => {
      if (SIGNALING.has(event)) sig.records.push({ t: Date.now(), dir: 'tx', event, peer: peerOf(payload, 'targetSocketId') });
    });
    socket.onAny((event, payload) => {
      if (SIGNALING.has(event)) sig.records.push({ t: Date.now(), dir: 'rx', event, peer: peerOf(payload, 'fromSocketId') });
    });
    if (typeof socket.on === 'function') {
      // The socket id is an ephemeral routing id (not a credential); it lets the analyzer
      // match one client's tx to the counterpart's rx and count drops.
      socket.on('connect', () => sig.records.push({ t: Date.now(), ev: 'socket-connect', sid: typeof socket.id === 'string' ? socket.id.slice(0, 64) : null }));
      socket.on('disconnect', () => sig.records.push({ t: Date.now(), ev: 'socket-disconnect' }));
    }
    return socket;
  };
  const wrapIo = (io) => {
    if (typeof io !== 'function' || io.__p2pSigWrapped) return io;
    const wrapped = function (...args) { return tap(io.apply(this, args)); };
    Object.assign(wrapped, io);
    Object.defineProperty(wrapped, '__p2pSigWrapped', { value: true });
    return wrapped;
  };
  // The app loads socket.io.js as a classic script that assigns window.io; it may
  // run before or after this init script.
  let current = wrapIo(window.io);
  Object.defineProperty(window, 'io', {
    configurable: true,
    enumerable: true,
    get() { return current; },
    set(v) { current = wrapIo(v); },
  });
})();
