// D10-05-02: the relay gives the streams the WebTransport door carries to Socket.IO, as sessions with the address the
// door proved, and refuses everything else. The door's side is played here over real TCP, with Engine.IO's own
// WebTransport framing; the door itself is tested in rust/bridge-webtransport.

import http from 'http';
import net from 'net';
import { Duplex } from 'stream';
import type { AddressInfo } from 'net';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import {
  parseRelayHeader,
  readRelaySettings,
  requestOf,
  startWebTransportRelay,
  stopWebTransportRelay,
  transportOffer,
} from '../lib/webTransportRelay';
import { refuseHandshakesWhileDraining } from '../app/setupSocket';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const parser = require('engine.io-parser') as {
  createPacketEncoderStream: () => TransformStream<{ type: string; data?: unknown }, Uint8Array>;
  createPacketDecoderStream: (max: number, binary: 'nodebuffer') => TransformStream<Uint8Array, { type: string; data?: unknown }>;
};

jest.mock('../lib/nodeDraining', () => ({ isNodeDraining: jest.fn(() => false) }));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const draining = require('../lib/nodeDraining').isNodeDraining as jest.Mock;

const SECRET = 'relay-secret-0123456789abcdef-0123';
const PAGE = 'https://bridge.example';

let httpServer: http.Server;
let io: SocketIOServer;
let relayPort: number;
const opened: Socket[] = [];

beforeAll(async () => {
  httpServer = http.createServer();
  io = new SocketIOServer(httpServer, {
    cors: { origin: [PAGE] },
    transports: ['websocket', 'polling'],
    allowRequest: refuseHandshakesWhileDraining,
  });
  io.on('connection', (socket) => {
    opened.push(socket);
    socket.on('ping-me', (text: string, ack: (reply: string) => void) => ack(`pong:${text}`));
    socket.emit('hello', 'over webtransport');
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  relayPort = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const relay = startWebTransportRelay(io, [PAGE, '*'], { port: relayPort, secret: SECRET });
  await new Promise<void>((resolve) => (relay!.listening ? resolve() : relay!.once('listening', () => resolve())));
});

afterAll(async () => {
  stopWebTransportRelay();
  io.close();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(() => {
  opened.length = 0;
  draining.mockReturnValue(false);
});

function header(change: Record<string, unknown> = {}): string {
  return `${JSON.stringify({
    v: 1,
    secret: SECRET,
    ip: '203.0.113.9',
    origin: PAGE,
    path: '/socket.io/?EIO=4&transport=webtransport&bridgeNode=node-a',
    userAgent: 'Firefox',
    ...change,
  })}\n`;
}

interface Door {
  send(packet: { type: string; data?: unknown }): Promise<void>;
  next(): Promise<{ type: string; data?: unknown } | null>;
  closed: Promise<void>;
  end(): void;
}

/** Plays the door: the line, then Engine.IO's WebTransport packets both ways. */
async function door(line: string): Promise<Door> {
  const socket = net.connect(relayPort, '127.0.0.1');
  await new Promise<void>((resolve, reject) => socket.once('connect', resolve).once('error', reject));
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  socket.write(line);
  const { readable, writable } = Duplex.toWeb(socket);
  const encoder = parser.createPacketEncoderStream();
  void encoder.readable.pipeTo(writable as WritableStream<Uint8Array>).catch(() => undefined);
  const writer = encoder.writable.getWriter();
  const reader = (readable as ReadableStream<Uint8Array>).pipeThrough(parser.createPacketDecoderStream(1e6, 'nodebuffer')).getReader();
  return {
    send: (packet) => writer.write(packet),
    next: async () => {
      const result = await Promise.race([
        reader.read().catch(() => ({ done: true as const, value: undefined })),
        closed.then(() => ({ done: true as const, value: undefined })),
      ]);
      return result.done ? null : result.value;
    },
    closed,
    end: () => socket.destroy(),
  };
}

/** Reads until a Socket.IO event packet or the end. */
async function nextEvent(d: Door): Promise<unknown[] | null> {
  for (;;) {
    const packet = await d.next();
    if (!packet) return null;
    if (packet.type === 'ping') {
      await d.send({ type: 'pong' });
      continue;
    }
    // Socket.IO's EVENT (2) or ACK (3), an acknowledgement's number after it.
    if (packet.type === 'message' && typeof packet.data === 'string' && /^[23]/.test(packet.data)) {
      return JSON.parse(packet.data.replace(/^[23]\d*/, '')) as unknown[];
    }
  }
}

describe('relay header', () => {
  it('takes exactly what the door writes', () => {
    expect(parseRelayHeader(header().trim(), SECRET, [PAGE])).toEqual({
      ip: '203.0.113.9',
      origin: PAGE,
      path: '/socket.io/?EIO=4&transport=webtransport&bridgeNode=node-a',
      userAgent: 'Firefox',
    });
  });

  it.each([
    ['the wrong secret', { secret: 'relay-secret-0123456789abcdef-0124' }],
    ['another version', { v: 2 }],
    ['a page not allowed', { origin: 'https://evil.example' }],
    ['no address', { ip: 'somewhere' }],
    ['another path', { path: '/api/admin' }],
    ['a control character', { path: '/socket.io/?a=\r\nb' }],
  ])('refuses %s', (_name, change) => {
    expect(parseRelayHeader(header(change).trim(), SECRET, [PAGE])).toBeNull();
  });

  it('refuses what is not JSON', () => {
    expect(parseRelayHeader('GET / HTTP/1.1', SECRET, [PAGE])).toBeNull();
  });

  it('builds a request that names only the proved address', () => {
    const req = requestOf({ ip: '203.0.113.9', origin: PAGE, path: '/socket.io/?EIO=4&transport=polling&x=1', userAgent: 'Firefox' });
    expect(req.connection.remoteAddress).toBe('203.0.113.9');
    expect(req.headers).toEqual({ origin: PAGE, 'user-agent': 'Firefox' });
    expect(req._query).toEqual({ EIO: '4', transport: 'webtransport', x: '1' });
  });
});

describe('relay settings', () => {
  it('is off unless the operator sets a port', () => {
    expect(readRelaySettings({})).toBeNull();
  });

  it('refuses a short secret or a bad port', () => {
    expect(readRelaySettings({ BRIDGE_WEBTRANSPORT_RELAY_PORT: '3101', BRIDGE_WEBTRANSPORT_RELAY_SECRET: 'short' })).toBeNull();
    expect(readRelaySettings({ BRIDGE_WEBTRANSPORT_RELAY_PORT: '99999', BRIDGE_WEBTRANSPORT_RELAY_SECRET: SECRET })).toBeNull();
  });

  it('reads good settings', () => {
    expect(readRelaySettings({ BRIDGE_WEBTRANSPORT_RELAY_PORT: '3101', BRIDGE_WEBTRANSPORT_RELAY_SECRET: SECRET }))
      .toEqual({ port: 3101, secret: SECRET });
  });
});

describe('the offer', () => {
  it('names WebTransport while the relay listens', () => {
    expect(transportOffer()).toEqual({ protocolVersion: 1, transports: ['websocket', 'webtransport'] });
  });
});

describe('relayed sessions', () => {
  it('reach Socket.IO with the proved address, the page and the query, and carry events both ways', async () => {
    const d = await door(header());
    await d.send({ type: 'open' });
    const open = await d.next();
    expect(open?.type).toBe('open');
    expect(JSON.parse(String(open?.data))).toMatchObject({ upgrades: [] });
    await d.send({ type: 'message', data: '0{"token":"t"}' });
    expect(await nextEvent(d)).toEqual(['hello', 'over webtransport']);
    const socket = opened[0];
    expect(socket.handshake.address).toBe('203.0.113.9');
    expect(socket.handshake.headers.origin).toBe(PAGE);
    expect(socket.handshake.headers['x-forwarded-for']).toBeUndefined();
    expect(socket.handshake.query.bridgeNode).toBe('node-a');
    expect(socket.handshake.auth).toEqual({ token: 't' });
    expect(socket.conn.transport.name).toBe('webtransport');

    await d.send({ type: 'message', data: '21["ping-me","hi"]' });
    for (;;) {
      const packet = await d.next();
      if (packet?.type === 'message' && String(packet.data).startsWith('3')) {
        expect(packet.data).toBe('31["pong:hi"]');
        break;
      }
      expect(packet).not.toBeNull();
    }
    d.end();
    await new Promise((resolve) => socket.once('disconnect', resolve));
  });

  it.each([
    ['the wrong secret', { secret: 'relay-secret-0123456789abcdef-0124' }],
    ['a page the server does not allow', { origin: 'https://evil.example' }],
  ])('are refused with %s', async (_name, change) => {
    const d = await door(header(change));
    await d.send({ type: 'open' }).catch(() => undefined);
    await d.closed;
    expect(opened).toHaveLength(0);
  });

  it('never move an existing session onto a relayed stream', async () => {
    const first = await door(header());
    await first.send({ type: 'open' });
    const sid = JSON.parse(String((await first.next())?.data)).sid as string;
    const thief = await door(header({ ip: '198.51.100.1' }));
    await thief.send({ type: 'open', data: JSON.stringify({ sid }) }).catch(() => undefined);
    await thief.closed;
    first.end();
    await first.closed;
  });

  it('are refused while the node drains, as any new session is', async () => {
    draining.mockReturnValue(true);
    const d = await door(header());
    await d.send({ type: 'open' }).catch(() => undefined);
    await d.closed;
    expect(opened).toHaveLength(0);
  });

  it('are refused when the first bytes are not an Engine.IO handshake', async () => {
    const d = await door(header());
    await d.send({ type: 'message', data: 'hello' }).catch(() => undefined);
    await d.closed;
    expect(opened).toHaveLength(0);
  });
});

describe('without the relay', () => {
  it('offers WebSocket alone and serves GET /api/transport with cache header', async () => {
    const express = (await import('express')).default;
    const supertest = (await import('supertest')).default;
    const transportRouter = (await import('../routes/transport')).default;
    const app = express().use('/api/transport', transportRouter);
    const res = await supertest(app).get('/api/transport').expect(200);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    expect(res.body).toMatchObject({ protocolVersion: 1, transports: expect.arrayContaining(['websocket']) });

    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const fresh = require('../lib/webTransportRelay') as typeof import('../lib/webTransportRelay');
      expect(fresh.transportOffer()).toEqual({ protocolVersion: 1, transports: ['websocket'] });
    });
  });
});
