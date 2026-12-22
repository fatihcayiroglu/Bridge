// Signalling-compatible stand-in for Bridge's SFU socket handlers (spike 3).
//
// Mirrors the event names and payload shapes of server/socket/handlers/mediasoup/index.ts
// (sfu:get-rtp-capabilities, sfu:join, sfu:create-transport, sfu:connect-transport, sfu:produce,
// sfu:consume, sfu:resume-consumer, sfu:leave) and the router/transport options of
// server/socket/handlers/mediasoup/config.ts + rooms.ts, using the same mediasoup version (3.31.0).
// It deliberately has NO authentication, database, permission checks, Redis adapter or
// multi-node routing: it isolates the media path so a native client can be proven against a real
// mediasoup router. Joining the production server additionally needs a JWT (socket handshake
// auth.token) and a voice channel the user may join.
//
//   node sfu-harness.mjs [port] [stats.json]
import http from 'node:http';
import fs from 'node:fs';
import * as mediasoup from 'mediasoup';
import { Server } from 'socket.io';

const PORT = Number(process.argv[2] || 3901);
const STATS_OUT = process.argv[3] || null;
const OPUS_MAX_KBPS = 64;

// config.ts mediaCodecs (copied verbatim, env defaults applied)
const mediaCodecs = [
  { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2,
    parameters: { useinbandfec: 1, usedtx: 1, maxplaybackrate: 48000, stereo: 1, 'sprop-stereo': 1,
      minptime: 10, ptime: 20, maxaveragebitrate: OPUS_MAX_KBPS * 1000 } },
  { kind: 'video', mimeType: 'video/VP8', clockRate: 90000,
    parameters: { 'x-google-start-bitrate': 1000, 'x-google-min-bitrate': 100, 'x-google-max-bitrate': 3000 } },
  { kind: 'video', mimeType: 'video/VP9', clockRate: 90000,
    parameters: { 'profile-id': 2, 'x-google-start-bitrate': 1000, 'x-google-min-bitrate': 100, 'x-google-max-bitrate': 3000 } },
  { kind: 'video', mimeType: 'video/H264', clockRate: 90000,
    parameters: { 'packetization-mode': 1, 'profile-level-id': '42e01f', 'level-asymmetry-allowed': 1 } },
];
// config.ts webRtcTransport + rooms.ts createWebRtcTransport overrides
const webRtcTransport = {
  listenInfos: [
    { protocol: 'udp', ip: process.env.MEDIASOUP_LISTEN_IP || '127.0.0.1', announcedAddress: process.env.MEDIASOUP_ANNOUNCED_IP || undefined },
    { protocol: 'tcp', ip: process.env.MEDIASOUP_LISTEN_IP || '127.0.0.1', announcedAddress: process.env.MEDIASOUP_ANNOUNCED_IP || undefined },
  ],
  enableUdp: true, enableTcp: true, preferUdp: true,
  initialAvailableOutgoingBitrate: 800_000,
};
const MAX_INCOMING = 1_500_000;

const log = (...a) => console.log(new Date().toISOString(), ...a);
const worker = await mediasoup.createWorker({ logLevel: 'warn', rtcMinPort: 40000, rtcMaxPort: 49999 });
log('mediasoup', mediasoup.version, 'worker pid', worker.pid);
const rooms = new Map(); // channelId -> { router, peers: Map<socketId, peer> }
async function getRoom(channelId) {
  let room = rooms.get(channelId);
  if (!room) {
    room = { router: await worker.createRouter({ mediaCodecs }), peers: new Map() };
    rooms.set(channelId, room);
  }
  return room;
}

const server = http.createServer();
const io = new Server(server, { cors: { origin: '*' } });
const allProducers = [];
const allConsumers = [];

io.on('connection', (socket) => {
  log('connect', socket.id, 'auth', JSON.stringify(socket.handshake.auth || {}));
  let peer = null;
  const err = (operation, requestId, code, message) => socket.emit('sfu:error', { operation, requestId, code, message });

  socket.onAny((ev, payload) => log('<-', socket.id, ev, JSON.stringify(payload).slice(0, 300)));

  socket.on('sfu:get-rtp-capabilities', async ({ channelId, requestId }) => {
    const room = await getRoom(channelId);
    socket.emit('sfu:rtp-capabilities', { requestId, rtpCapabilities: room.router.rtpCapabilities });
  });

  socket.on('sfu:join', async ({ channelId, serverId, rtpCapabilities, requestId }) => {
    const room = await getRoom(channelId);
    peer = { channelId, rtpCapabilities, sendTransport: null, recvTransport: null, producers: new Map(), consumers: new Map() };
    const existingPeers = [...room.peers.entries()].map(([sid, p]) => ({
      socketId: sid, userId: sid, displayName: sid, avatarColor: '#888',
      producers: [...p.producers.entries()].map(([kind, prod]) => ({ kind, producerId: prod.id })),
    }));
    room.peers.set(socket.id, peer);
    socket.join(`voice:${channelId}`);
    socket.emit('sfu:joined', { requestId, channelId, resumed: false, resumeToken: 'harness', existingPeers, iceServers: [], iceTransportPolicy: 'all' });
  });

  socket.on('sfu:create-transport', async ({ channelId, direction, requestId }) => {
    if (!peer) return err('create-transport', requestId, 'SESSION_MISMATCH', 'no peer');
    const room = await getRoom(channelId);
    const transport = await room.router.createWebRtcTransport(webRtcTransport);
    await transport.setMaxIncomingBitrate(MAX_INCOMING).catch(() => {});
    transport.on('dtlsstatechange', (s) => log('transport', direction, 'dtls', s));
    transport.on('icestatechange', (s) => log('transport', direction, 'ice', s));
    if (direction === 'send') peer.sendTransport = transport; else peer.recvTransport = transport;
    socket.emit('sfu:transport-created', {
      requestId, direction, id: transport.id,
      iceParameters: transport.iceParameters, iceCandidates: transport.iceCandidates, dtlsParameters: transport.dtlsParameters,
    });
  });

  socket.on('sfu:connect-transport', async ({ direction, dtlsParameters, requestId }) => {
    const t = direction === 'send' ? peer?.sendTransport : peer?.recvTransport;
    if (!t) return err('connect-transport', requestId, 'SESSION_MISMATCH', 'no transport');
    try {
      await t.connect({ dtlsParameters });
      socket.emit('sfu:transport-connected', { requestId, direction });
    } catch (e) { log('connect failed', e.message); err('connect-transport', requestId, 'CONNECT_FAILED', e.message); }
  });

  socket.on('sfu:produce', async ({ channelId, kind, rtpParameters, appData, requestId }) => {
    if (!peer?.sendTransport) return;
    try {
      const producer = await peer.sendTransport.produce({ kind, rtpParameters, appData: appData ?? {} });
      const trackKind = appData?.screenAudio ? 'screen-audio' : (appData?.screen ? 'screen' : kind);
      peer.producers.set(trackKind, producer);
      allProducers.push(producer);
      producer.on('score', (s) => log('producer score', JSON.stringify(s)));
      socket.emit('sfu:produced', { requestId, producerId: producer.id, kind: trackKind });
      socket.to(`voice:${channelId}`).emit('sfu:new-producer', { socketId: socket.id, userId: socket.id, producerId: producer.id, kind: trackKind, hasSimulcast: false });
    } catch (e) { log('produce failed', e.message); err('produce', requestId, 'PRODUCE_FAILED', e.message); }
  });

  socket.on('sfu:consume', async ({ channelId, producerId, rtpCapabilities, requestId }) => {
    const room = rooms.get(channelId);
    if (!peer?.recvTransport || !room) return;
    if (!room.router.canConsume({ producerId, rtpCapabilities })) return err('consume', requestId, 'INCOMPATIBLE', 'cannot consume');
    try {
      const consumer = await peer.recvTransport.consume({ producerId, rtpCapabilities, paused: true });
      peer.consumers.set(producerId, consumer);
      allConsumers.push(consumer);
      socket.emit('sfu:consumed', { requestId, consumerId: consumer.id, producerId, kind: consumer.kind,
        rtpParameters: consumer.rtpParameters, simulcast: consumer.type === 'simulcast', spatialLayers: 1 });
    } catch (e) { log('consume failed', e.message); err('consume', requestId, 'CONSUME_FAILED', e.message); }
  });

  socket.on('sfu:resume-consumer', async ({ producerId, requestId }) => {
    const c = peer?.consumers.get(producerId);
    if (!c) return;
    await c.resume(); // like the server: no acknowledgement event
  });

  // Harness-only: report what the router saw (ground truth for the spike).
  socket.on('harness:stats', async ({ requestId }) => {
    socket.emit('harness:stats', { requestId, ...(await collectStats()) });
  });

  socket.on('sfu:leave', () => cleanup());
  socket.on('disconnect', () => cleanup());
  function cleanup() {
    if (!peer) return;
    const room = rooms.get(peer.channelId);
    peer.sendTransport?.close(); peer.recvTransport?.close();
    room?.peers.delete(socket.id);
    peer = null;
  }
});

async function collectStats() {
  const producers = [];
  for (const p of allProducers) producers.push({ id: p.id, kind: p.kind, closed: p.closed, rtpParameters: p.rtpParameters, stats: p.closed ? null : await p.getStats() });
  const consumers = [];
  for (const c of allConsumers) consumers.push({ id: c.id, kind: c.kind, closed: c.closed, paused: c.paused, stats: c.closed ? null : await c.getStats() });
  return { mediasoupVersion: mediasoup.version, producers, consumers };
}

server.listen(PORT, '127.0.0.1', () => log('sfu harness listening on', PORT));
const shutdown = async () => {
  if (STATS_OUT) fs.writeFileSync(STATS_OUT, JSON.stringify(await collectStats(), null, 2));
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
