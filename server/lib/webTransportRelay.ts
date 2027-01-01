// server/lib/webTransportRelay.ts
//
// D10-05-02: WebTransport for Socket.IO, through the door beside this server (rust/bridge-webtransport).
//
// Node has no HTTP/3 server. The Rust door takes WebTransport sessions on UDP and carries the first stream of each
// to this relay on a loopback port, opened by one line: a shared secret, then the address the QUIC handshake proved,
// the page's origin, the path and the browser's name. The relay checks that line and gives the stream to Engine.IO's
// own WebTransport transport, so Socket.IO, its sign-in, its limits per address and every handler see the session as
// they see a WebSocket one.
//
// Engine.IO's own door for WebTransport (`engine.onWebTransportSession`) cannot know the client's address or page,
// so it opens sessions with no request: the limits per address would see none and the origin would go unchecked.
// The relay builds that request from what the door proved, and Engine.IO's handshake runs on it as on HTTP:
//   · the origin must be one of the origins this server already allows for its WebSocket;
//   · `allowRequest` (a draining node refuses new sessions) is asked as for any handshake;
//   · only a new session (an `open` packet with no session id) is taken: a WebSocket session is never moved onto
//     a stream the door carries, so nobody can take over a session by knowing its id.
//
// Off unless the operator sets BRIDGE_WEBTRANSPORT_RELAY_PORT and BRIDGE_WEBTRANSPORT_RELAY_SECRET (32 characters at
// least) and runs the door; WebSocket stays the default and the fallback in every browser.

import net from 'net';
import { createHash, timingSafeEqual } from 'crypto';
import { createRequire } from 'module';
import { Duplex } from 'stream';
import type { Server as SocketIOServer } from 'socket.io';
import logger from './logger';

// Engine.IO's own pieces resolved through socket.io's declared dependency graph (no separate direct package).
const fromSocketIo = createRequire(require.resolve('socket.io'));
const fromEngineIo = createRequire(fromSocketIo.resolve('engine.io'));
const engineIo = fromSocketIo('engine.io') as {
  Socket: new (...args: unknown[]) => EngineSocketLike;
  transports: { webtransport: new (...args: unknown[]) => unknown };
};
const { Socket: EngineSocket } = engineIo;
const WebTransport = engineIo.transports.webtransport;
const { createPacketDecoderStream } = fromEngineIo('engine.io-parser') as {
  createPacketDecoderStream: (maxPayload: number, binaryType: 'nodebuffer') => TransformStream<Uint8Array, { type: string; data?: unknown }>;
};

interface EngineSocketLike {
  once(event: 'close', listener: () => void): unknown;
}

interface EngineLike {
  opts: {
    maxHttpBufferSize: number;
    upgradeTimeout: number;
    allowRequest?: (req: unknown, callback: (err: string | null | undefined, success: boolean) => void) => void;
  };
  clients: Record<string, unknown>;
  clientsCount: number;
  generateId(req: unknown): string | Promise<string>;
  emit(event: 'connection', socket: unknown): boolean;
}

export const RELAY_HEADER_MAX = 4096;
export const RELAY_HEADER_WAIT_MS = 5_000;
export const RELAY_PATH_MAX = 2048;
export const RELAY_SECRET_MIN = 32;

export interface RelayHeader {
  ip: string;
  origin: string;
  path: string;
  userAgent: string;
}

function digest(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

/**
 * Reads the door's line. `null` for anything not exactly what the door writes: another version, the wrong secret, an
 * address that is not one, a page that is not allowed, a path that is not Socket.IO's.
 */
export function parseRelayHeader(line: string, secret: string, allowedOrigins: readonly string[]): RelayHeader | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const h = value as Record<string, unknown>;
  if (h.v !== 1 || typeof h.secret !== 'string' || !timingSafeEqual(digest(h.secret), digest(secret))) return null;
  const { ip, origin, path, userAgent } = h;
  if (typeof ip !== 'string' || net.isIP(ip) === 0) return null;
  if (typeof origin !== 'string' || !allowedOrigins.includes(origin)) return null;
  if (typeof path !== 'string' || !path.startsWith('/socket.io/') || path.length > RELAY_PATH_MAX) return null;
  if (/[\x00-\x1f\x7f]/.test(path)) return null;
  return { ip, origin, path, userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 512) : '' };
}

/** The request Engine.IO and Socket.IO read a session's address, page and query from, as they read an HTTP one. */
export function requestOf(header: RelayHeader): {
  method: 'GET';
  url: string;
  headers: Record<string, string>;
  connection: { remoteAddress: string; encrypted: true };
  _query: Record<string, string>;
} {
  const query = Object.fromEntries(new URL(header.path, 'https://relay.invalid').searchParams);
  return {
    method: 'GET',
    url: header.path,
    // Only what the door saw; nothing that names another address, so the limits per address count the proved one.
    headers: { origin: header.origin, 'user-agent': header.userAgent },
    connection: { remoteAddress: header.ip, encrypted: true },
    _query: { ...query, EIO: query.EIO ?? '', transport: 'webtransport' },
  };
}

/** Reads the first line of a connection, leaving the rest of its bytes for whoever reads it next. */
function readHeaderLine(socket: net.Socket): Promise<string | null> {
  return new Promise((resolve) => {
    let seen = Buffer.alloc(0);
    const finish = (line: string | null) => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('error', onEnd);
      resolve(line);
    };
    const onEnd = () => finish(null);
    const onData = (chunk: Buffer) => {
      seen = Buffer.concat([seen, chunk]);
      const end = seen.indexOf(0x0a);
      if (end === -1) {
        if (seen.length > RELAY_HEADER_MAX) finish(null);
        return;
      }
      if (end > RELAY_HEADER_MAX) return finish(null);
      socket.pause();
      const rest = seen.subarray(end + 1);
      if (rest.length > 0) socket.unshift(rest);
      finish(seen.subarray(0, end).toString('utf8'));
    };
    const timer = setTimeout(() => finish(null), RELAY_HEADER_WAIT_MS);
    socket.on('data', onData);
    socket.once('end', onEnd);
    socket.once('error', onEnd);
  });
}

function allowed(engine: EngineLike, req: unknown): Promise<boolean> {
  const ask = engine.opts.allowRequest;
  if (!ask) return Promise.resolve(true);
  return new Promise((resolve) => ask(req, (err, success) => resolve(!err && success)));
}

/**
 * Gives one relayed stream to Engine.IO, after its header was accepted. Resolves whether a session was opened; on
 * `false` the connection is closed.
 */
export async function openRelayedSession(io: SocketIOServer, socket: net.Socket, header: RelayHeader): Promise<boolean> {
  const engine = io.engine as unknown as EngineLike;
  const req = requestOf(header);
  if (req._query.EIO !== '4' || !(await allowed(engine, req))) {
    socket.destroy();
    return false;
  }
  const { readable, writable } = Duplex.toWeb(socket);
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  const stream = { readable: readable as ReadableStream<Uint8Array>, writable: writable as WritableStream<Uint8Array> };
  const session = {
    incomingBidirectionalStreams: new ReadableStream({ start: (c) => c.enqueue(stream) }),
    closed,
    close: () => socket.destroy(),
  };
  const reader = stream.readable.pipeThrough(createPacketDecoderStream(engine.opts.maxHttpBufferSize, 'nodebuffer')).getReader();
  socket.resume();
  const first = await Promise.race([
    reader.read().catch(() => ({ done: true as const, value: undefined })),
    new Promise<{ done: true; value: undefined }>((resolve) =>
      setTimeout(() => resolve({ done: true, value: undefined }), engine.opts.upgradeTimeout).unref()),
  ]);
  // A new session only: an `open` packet carrying a session id would move an existing session onto this stream.
  if (first.done || first.value?.type !== 'open' || first.value.data !== undefined) {
    await reader.cancel().catch(() => undefined);
    socket.destroy();
    return false;
  }
  const transport = new WebTransport(session, stream, reader, {});
  const id = await engine.generateId(req);
  const client = new EngineSocket(id, engine, transport, req, 4);
  engine.clients[id] = client;
  engine.clientsCount++;
  client.once('close', () => {
    delete engine.clients[id];
    engine.clientsCount--;
  });
  engine.emit('connection', client);
  return true;
}

export interface RelaySettings {
  port: number;
  secret: string;
}

/** The operator's settings, or `null` when WebTransport is off (the default) or set unsafely. */
export function readRelaySettings(env: NodeJS.ProcessEnv = process.env): RelaySettings | null {
  const raw = env.BRIDGE_WEBTRANSPORT_RELAY_PORT?.trim();
  const secret = env.BRIDGE_WEBTRANSPORT_RELAY_SECRET?.trim() ?? '';
  if (!raw) return null;
  const port = /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
  if (port < 1 || port > 65_535) {
    logger.error({ event: 'webtransport.relay.port_invalid' },
      '[WebTransport] BRIDGE_WEBTRANSPORT_RELAY_PORT must be a port number; WebTransport stays off.');
    return null;
  }
  if (secret.length < RELAY_SECRET_MIN || !/^[\x21-\x7e]+$/.test(secret)) {
    logger.error({ event: 'webtransport.relay.secret_invalid' },
      '[WebTransport] BRIDGE_WEBTRANSPORT_RELAY_SECRET must be 32 or more printable characters; WebTransport stays off.');
    return null;
  }
  return { port, secret };
}

let relay: net.Server | null = null;

/** Listens on the loopback port for the door, when the operator turned WebTransport on. */
export function startWebTransportRelay(io: SocketIOServer, allowedOrigins: readonly string[], settings = readRelaySettings()): net.Server | null {
  if (!settings || relay) return relay;
  const origins = allowedOrigins.filter((o) => o !== '*');
  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    socket.on('error', () => socket.destroy());
    void readHeaderLine(socket).then((line) => {
      const header = line === null ? null : parseRelayHeader(line, settings.secret, origins);
      if (!header) {
        logger.warn({ event: 'webtransport.relay.refused' }, '[WebTransport] a relayed session was refused');
        socket.destroy();
        return;
      }
      return openRelayedSession(io, socket, header);
    }).catch(() => socket.destroy());
  });
  server.on('error', (err: Error) => {
    logger.error({ err: err.message, event: 'webtransport.relay.error' }, '[WebTransport] relay failed; WebSocket carries on.');
  });
  // Loopback only: the door runs on the same host, and the secret travels in clear.
  server.listen(settings.port, '127.0.0.1', () => {
    logger.info({ event: 'webtransport.relay.start', port: settings.port }, '[WebTransport] relay listening on loopback');
  });
  relay = server;
  return server;
}

/** Whether this server offers WebTransport now: its relay listens for the door. */
export function webTransportOffered(): boolean {
  return relay?.listening === true;
}

/** The transports this server offers, as the client's negotiation reads them (transport-negotiation.ts). */
export function transportOffer(): { protocolVersion: 1; transports: string[] } {
  return { protocolVersion: 1, transports: webTransportOffered() ? ['websocket', 'webtransport'] : ['websocket'] };
}

export function stopWebTransportRelay(): void {
  relay?.close();
  relay = null;
}
