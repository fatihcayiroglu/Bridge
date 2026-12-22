// server/tests/socket-handshake-draining.test.ts
// P9 (2026-12-09): a draining node refuses new Socket.IO sessions and keeps the ones it has.
//
// Before: during the readiness drain (BRIDGE_SHUTDOWN_READINESS_DRAIN_MS, up to 60 s) /health/ready
// answered 503 but the Socket.IO server still accepted handshakes, so a client could join a node
// that closed it moments later. Real HTTP server, real Socket.IO server from createSocketServer,
// real clients over both transports.

import { createServer, Server as HttpServer } from 'http';
import { AddressInfo } from 'net';
import { Server as IOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { createSocketServer, refuseHandshakesWhileDraining } from '../app/setupSocket';
import { markNodeDraining, resetNodeDrainingForTests } from '../lib/nodeDraining';

let http: HttpServer;
let io: IOServer;
let url: string;
let accepted = 0;
const clients: ClientSocket[] = [];

beforeEach(async () => {
  resetNodeDrainingForTests();
  accepted = 0;
  http = createServer();
  io = createSocketServer(http, ['http://localhost']);
  io.on('connection', (socket) => {
    accepted += 1;
    socket.on('echo', (value: unknown, ack: (v: unknown) => void) => ack(value));
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.disconnect();
  resetNodeDrainingForTests();
  await new Promise<void>((resolve) => io.close(() => resolve()));
});

function connect(transport: 'websocket' | 'polling'): ClientSocket {
  const c = ioc(url, { transports: [transport], reconnection: false, forceNew: true, timeout: 5_000 });
  clients.push(c);
  return c;
}

function outcome(c: ClientSocket): Promise<{ connected: true } | { connected: false; error: Error }> {
  return new Promise((resolve) => {
    c.once('connect', () => resolve({ connected: true }));
    c.once('connect_error', (error) => resolve({ connected: false, error }));
  });
}

describe('Socket.IO handshakes while the node drains', () => {
  it.each(['websocket', 'polling'] as const)('accepts a %s handshake while the node is ready', async (transport) => {
    expect(await outcome(connect(transport))).toEqual({ connected: true });
    expect(accepted).toBe(1);
  });

  it.each(['websocket', 'polling'] as const)('refuses a new %s handshake once draining', async (transport) => {
    markNodeDraining();
    const result = await outcome(connect(transport));
    expect(result.connected).toBe(false);
    expect(accepted).toBe(0);
  });

  it('keeps existing sessions on both transports working after draining starts', async () => {
    const ws = connect('websocket');
    const polling = connect('polling');
    expect(await outcome(ws)).toEqual({ connected: true });
    expect(await outcome(polling)).toEqual({ connected: true });
    markNodeDraining();
    // A polling session makes new HTTP requests with its session id; they must still be served.
    await expect(ws.timeout(5_000).emitWithAck('echo', 'a')).resolves.toBe('a');
    await expect(polling.timeout(5_000).emitWithAck('echo', 'b')).resolves.toBe('b');
    await expect(polling.timeout(5_000).emitWithAck('echo', 'c')).resolves.toBe('c');
    expect(ws.connected && polling.connected).toBe(true);
    expect(await outcome(connect('websocket'))).toMatchObject({ connected: false });
    expect(accepted).toBe(2);
  });

  it('answers the Engine.IO verifier with refusal only while draining', () => {
    const calls: Array<[unknown, boolean]> = [];
    const record = (err: unknown, ok: boolean) => { calls.push([err, ok]); };
    refuseHandshakesWhileDraining({} as never, record);
    markNodeDraining();
    refuseHandshakesWhileDraining({} as never, record);
    expect(calls).toEqual([[null, true], ['node draining', false]]);
  });
});
