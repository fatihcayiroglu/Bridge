// BRIDGE-IPC/2 client transport against an independent fake peer.
// Runs on Linux (Unix socket) and Windows (named pipe) with `node --test`.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BridgeCoreIpcError, BridgeCoreRemoteError, connectBridgeCore, type BridgeCoreConnection } from '../ipc';
import { MAX_REQUEST, MAX_RESPONSE, accept, lengthPrefix, ok, raw, type ServerWire } from './wire';

const TOKEN = Buffer.alloc(32, 0x83);

function code(expected: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof BridgeCoreIpcError, `expected BridgeCoreIpcError, got ${String(error)}`);
    assert.equal(error.code, expected);
    return true;
  };
}

function socketOf(connection: BridgeCoreConnection): Socket {
  return (connection as unknown as { socket: Socket }).socket;
}

interface Peer {
  endpoint: string;
  connections(): number;
}

async function fakePeer(t: TestContext, handler: (socket: Socket) => Promise<void>): Promise<Peer> {
  const directory = process.platform === 'win32' ? undefined : await mkdtemp(join(tmpdir(), 'bipc-'));
  const endpoint = directory === undefined
    ? `\\\\.\\pipe\\bridge-core-${randomBytes(32).toString('hex')}`
    : join(directory, 'core.sock');
  const sockets = new Set<Socket>();
  const tasks: Array<Promise<unknown>> = [];
  let connections = 0;
  const server = createServer(socket => {
    connections += 1;
    sockets.add(socket);
    socket.on('error', () => { /* Negative controls close connections on purpose. */ });
    socket.once('close', () => sockets.delete(socket));
    tasks.push(Promise.resolve().then(() => handler(socket)).then(() => null, (error: unknown) => error));
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>((done, fail) => server.close(error => (error ? fail(error) : done())));
    try {
      for (const result of await Promise.all(tasks)) if (result) throw result;
    } finally {
      if (directory !== undefined) await rm(directory, { recursive: true, force: false });
    }
  });
  server.listen(endpoint);
  await once(server, 'listening');
  return { endpoint, connections: () => connections };
}

async function connected(t: TestContext, peer: Peer): Promise<BridgeCoreConnection> {
  const connection = await connectBridgeCore(peer.endpoint, TOKEN);
  t.after(() => connection.close());
  return connection;
}

test('framing: hello, sequence numbers, request IDs and tags follow the wire format', { timeout: 5000 }, async t => {
  let wire: ServerWire | undefined;
  const peer = await fakePeer(t, async socket => {
    const server = await accept(socket, TOKEN);
    wire = server;
    for (let seq = 1n; seq <= 3n; seq += 1n) {
      const body = await server.request(seq);
      assert.equal(body.cmd, `op.${seq}`);
      assert.deepEqual(body.args, seq === 2n ? {} : { n: Number(seq), text: 'İ 🎨' });
      socket.write(server.encode(seq, ok(String(seq), { echoed: Number(seq) })));
    }
  });
  const connection = await connected(t, peer);
  assert.deepEqual(await connection.request('op.1', { n: 1, text: 'İ 🎨' }), { echoed: 1 });
  assert.deepEqual(await connection.request('op.2'), { echoed: 2 });
  assert.deepEqual(await connection.request('op.3', { n: 3, text: 'İ 🎨' }), { echoed: 3 });
  assert.ok(wire);
  assert.equal(wire.hello.length, 44);
  assert.equal(peer.connections(), 1);
});

test('framing: the caller token is copied, never altered, and a wrong-length token is refused', { timeout: 5000 }, async t => {
  const peer = await fakePeer(t, async socket => {
    const closed = once(socket, 'close');
    await accept(socket, TOKEN);
    await closed;
  });
  const token = Buffer.from(TOKEN);
  const connection = await connectBridgeCore(peer.endpoint, token);
  connection.close();
  assert.deepEqual(token, TOKEN, 'close zeroes only the transport copy');
  await assert.rejects(connectBridgeCore(peer.endpoint, Buffer.alloc(31)), code('invalid-token'));
  await assert.rejects(connectBridgeCore('relative/core.sock', TOKEN), code('invalid-endpoint'));
  await assert.rejects(connectBridgeCore(process.platform === 'win32' ? '\\\\.\\pipe\\other' : '\\\\.\\pipe\\x', TOKEN),
    code('invalid-endpoint'));
  await assert.rejects(connectBridgeCore(peer.endpoint, TOKEN, { timeoutMs: 0 }), code('invalid-options'));
  await assert.rejects(connectBridgeCore(peer.endpoint, TOKEN, { timeoutMs: 1.5 }), code('invalid-options'));
});

test('framing: an unannounced peer that closes mid-handshake is a connection error', { timeout: 5000 }, async t => {
  const peer = await fakePeer(t, async socket => {
    socket.write(lengthPrefix(64));
    socket.end(Buffer.alloc(10));
  });
  await assert.rejects(connectBridgeCore(peer.endpoint, TOKEN), code('connection'));
});

test('framing: a wrong-size handshake reply is a protocol error', { timeout: 5000 }, async t => {
  const peer = await fakePeer(t, async socket => {
    socket.write(raw(Buffer.alloc(63)));
  });
  await assert.rejects(connectBridgeCore(peer.endpoint, TOKEN), code('protocol'));
});

test('auth: a wrong server proof fails before any command is sent', { timeout: 5000 }, async t => {
  let peerClosed: Promise<number> | undefined;
  const peer = await fakePeer(t, async socket => {
    peerClosed = new Promise(resolve => socket.once('close', () => resolve(socket.bytesRead)));
    await accept(socket, TOKEN, { goodProof: false });
  });
  await assert.rejects(connectBridgeCore(peer.endpoint, TOKEN), code('authentication'));
  assert.equal(await peerClosed, 48, 'only the length-prefixed hello arrived');
  assert.equal(peer.connections(), 1);
});

test('auth: a peer holding a different token cannot complete the handshake', { timeout: 5000 }, async t => {
  const peer = await fakePeer(t, async socket => {
    await accept(socket, Buffer.alloc(32, 0x11));
  });
  await assert.rejects(connectBridgeCore(peer.endpoint, TOKEN), code('authentication'));
});

test('timeout: a silent peer cannot hold the handshake past its deadline', { timeout: 5000 }, async t => {
  const peer = await fakePeer(t, async socket => {
    await once(socket, 'close');
  });
  const started = performance.now();
  await assert.rejects(connectBridgeCore(peer.endpoint, TOKEN, { timeoutMs: 150 }), code('timeout'));
  assert.ok(performance.now() - started < 2000);
});

test('timeout: response bytes cannot extend the fixed request deadline', { timeout: 5000 }, async t => {
  let emitted = 0;
  const peer = await fakePeer(t, async socket => {
    const wire = await accept(socket, TOKEN);
    await wire.request(1n);
    socket.write(lengthPrefix(512));
    while (!socket.destroyed) {
      socket.write(Buffer.from([0x7f]));
      emitted += 1;
      await delay(20);
    }
  });
  const connection = await connected(t, peer);
  await assert.rejects(connection.request('session.status', {}, { timeoutMs: 220 }), code('timeout'));
  assert.ok(emitted >= 3, 'the peer delivered several bytes before the deadline');
  assert.equal(connection.closed, true);
  await assert.rejects(connection.request('session.status'), code('closed'));
  assert.equal(peer.connections(), 1);
});

test('cancellation: pre-dispatch failures keep the sequence; a service error keeps the connection', { timeout: 5000 }, async t => {
  const peer = await fakePeer(t, async socket => {
    const wire = await accept(socket, TOKEN);
    await wire.request(1n);
    socket.write(wire.encode(1n, { v: 1, id: '1', ok: false, error: { kind: 'erased', message: 'fixture text' } }));
    await wire.request(2n);
    socket.write(wire.encode(2n, ok('2')));
  });
  const connection = await connected(t, peer);
  await assert.rejects(connection.request('session.status', {}, { signal: AbortSignal.abort() }), code('aborted'));
  await assert.rejects(connection.request('draft.write', { text: 'x'.repeat(MAX_REQUEST) }), code('invalid-request'));
  await assert.rejects(connection.request(''), code('invalid-request'));
  const cyclic: Record<string, unknown> = {};
  cyclic['self'] = cyclic;
  await assert.rejects(connection.request('draft.write', cyclic), code('invalid-request'));
  assert.equal(connection.closed, false);
  await assert.rejects(connection.request('draft.read'),
    (error: unknown) => error instanceof BridgeCoreRemoteError && error.kind === 'erased' && !error.message.includes('fixture'));
  assert.equal(connection.closed, false);
  assert.deepEqual(await connection.request('session.status'), { active: true });
  assert.equal(peer.connections(), 1);
});

test('cancellation: an abort after the peer received a mutation closes without replay', { timeout: 5000 }, async t => {
  let seen: (body: unknown) => void = () => {};
  const received = new Promise<unknown>(resolve => { seen = resolve; });
  let peerClosed: Promise<unknown> | undefined;
  const peer = await fakePeer(t, async socket => {
    peerClosed = once(socket, 'close');
    const wire = await accept(socket, TOKEN);
    seen(await wire.request(1n));
  });
  const connection = await connected(t, peer);
  const cancel = new AbortController();
  const rejected = assert.rejects(
    connection.request('draft.write', { text: 'synthetic draft' }, { signal: cancel.signal }), code('aborted'));
  assert.equal(((await received) as { args: { text: string } }).args.text, 'synthetic draft');
  cancel.abort();
  await rejected;
  await peerClosed;
  assert.equal(connection.closed, true);
  await assert.rejects(connection.request('draft.write', { text: 'retry' }), code('closed'));
  assert.equal(peer.connections(), 1);
});

test('backpressure: a stalled reader holds one bounded write and further requests are busy', { timeout: 5000 }, async t => {
  const peer = await fakePeer(t, async socket => {
    await accept(socket, TOKEN);
    socket.pause();
  });
  const connection = await connected(t, peer);
  const operation = connection.request('draft.write', { text: 'x'.repeat(MAX_REQUEST - 512) }, { timeoutMs: 250 });
  const rejected = assert.rejects(operation, code('timeout'));
  const socket = socketOf(connection);
  assert.equal(socket.writableNeedDrain, true);
  const queued = socket.writableLength;
  assert.ok(queued > socket.writableHighWaterMark);
  assert.ok(queued <= MAX_REQUEST + 44);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await assert.rejects(connection.request('session.status'), code('busy'));
    assert.ok(socket.writableLength <= queued);
    assert.equal(connection.closed, false);
  }
  await rejected;
  assert.equal(connection.closed, true);
  assert.equal(peer.connections(), 1);
});

test('connection: a peer that disappears mid-request closes the connection', { timeout: 5000 }, async t => {
  const peer = await fakePeer(t, async socket => {
    const wire = await accept(socket, TOKEN);
    await wire.request(1n);
    socket.write(lengthPrefix(100));
    socket.end(Buffer.alloc(10));
  });
  const connection = await connected(t, peer);
  await assert.rejects(connection.request('session.status'), code('connection'));
  assert.equal(connection.closed, true);
});

const malformed: Array<[string, string, (wire: ServerWire) => Buffer]> = [
  ['a forged frame tag', 'authentication', wire => {
    const frame = wire.encode(1n, ok('1'));
    frame[frame.length - 1] = (frame[frame.length - 1] ?? 0) ^ 0x01;
    return frame;
  }],
  ['an altered body byte under the original tag', 'authentication', wire => {
    const frame = wire.encode(1n, ok('1'));
    frame[12] = (frame[12] ?? 0) ^ 0x20;
    return frame;
  }],
  ['a mismatched sequence with a valid tag', 'protocol', wire => wire.encode(2n, ok('1'))],
  ['a mismatched authenticated request ID', 'protocol', wire => wire.encode(1n, ok('another-id'))],
  ['an authenticated but invalid UTF-8 payload', 'protocol', wire => wire.encode(1n, Buffer.concat([
    Buffer.from('{"v":1,"id":"1","ok":true,"result":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}'),
  ]))],
  ['authenticated non-JSON', 'protocol', wire => wire.encode(1n, Buffer.from('not json'))],
  ['a wrong envelope version', 'protocol', wire => wire.encode(1n, { v: 2, id: '1', ok: true, result: null })],
  ['a reply with both result and error fields', 'protocol',
    wire => wire.encode(1n, { ...ok('1'), error: { kind: 'backend', message: 'fake' } })],
  ['an unknown remote error kind', 'protocol',
    wire => wire.encode(1n, { v: 1, id: '1', ok: false, error: { kind: 'unknown', message: 'x' } })],
  ['an oversized response announced by its header alone', 'protocol', () => lengthPrefix(MAX_RESPONSE + 41)],
  ['a short authenticated-frame payload', 'protocol', () => raw(Buffer.alloc(7))],
];
for (const [scenario, expected, reply] of malformed) {
  test(`malformed: closes on ${scenario}`, { timeout: 5000 }, async t => {
    const peer = await fakePeer(t, async socket => {
      const wire = await accept(socket, TOKEN);
      await wire.request(1n);
      socket.write(reply(wire));
    });
    const connection = await connected(t, peer);
    await assert.rejects(connection.request('session.status'), code(expected));
    assert.equal(connection.closed, true);
    await assert.rejects(connection.request('session.status'), code('closed'));
    assert.equal(peer.connections(), 1);
  });
}
