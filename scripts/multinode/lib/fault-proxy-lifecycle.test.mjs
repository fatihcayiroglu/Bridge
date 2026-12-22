import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { PgFaultProxy, HttpFaultProxy } from './faultProxy.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
async function port() {
  const server = net.createServer();
  const n = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return n;
}
async function close(server) {
  if (server?.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
function get(port, method = 'GET', body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: '/bucket/object', agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('upstream aborted')));
    });
    req.setTimeout(1300, () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end(body);
  });
}
async function bounded(promise, max = 1500) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('operation hung')), max); })]); }
  finally { clearTimeout(timer); }
}

test('S3 HTTP proxy rejects occupied port while foreign listener remains alive', async () => {
  const foreign = net.createServer((s) => s.end());
  const sharedPort = await listen(foreign);
  const proxy = new HttpFaultProxy({ listenPort: sharedPort, targetPort: await port() });
  try {
    await assert.rejects(bounded(proxy.start()), /EADDRINUSE/);
    assert.equal(proxy.server, null);
    assert.equal(foreign.listening, true);
    await bounded(proxy.stop());
    assert.equal(foreign.listening, true);
  } finally { await close(foreign); }
});

test('PostgreSQL fault proxy rejects occupied port without affecting foreign listener', async () => {
  const foreign = net.createServer((s) => s.end());
  const sharedPort = await listen(foreign);
  const proxy = new PgFaultProxy({ listenPort: sharedPort, targetPort: await port() });
  try {
    await assert.rejects(bounded(proxy.start()), /EADDRINUSE/);
    assert.equal(proxy.server, null);
    await bounded(proxy.stop());
    assert.equal(foreign.listening, true);
  } finally { await close(foreign); }
});

test('S3 fault injection forwards real HTTP requests and only blocks selected methods', async () => {
  const received = [];
  const backend = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (b) => chunks.push(b));
    req.on('end', () => { received.push({ method: req.method, data: Buffer.concat(chunks).toString() }); res.writeHead(201).end('stored'); });
  });
  const backendPort = await listen(backend);
  const proxy = new HttpFaultProxy({ listenPort: await port(), targetPort: backendPort });
  try {
    await proxy.start();
    assert.deepEqual(await get(proxy.listenPort, 'PUT', 'object body'), { status: 201, body: 'stored' });
    proxy.failMethods(['PUT']);
    const bad = await get(proxy.listenPort, 'PUT', 'should not forward');
    assert.equal(bad.status, 503);
    assert.match(bad.body, /SlowDown/);
    assert.deepEqual(await get(proxy.listenPort, 'GET'), { status: 201, body: 'stored' });
    assert.deepEqual(received, [{ method: 'PUT', data: 'object body' }, { method: 'GET', data: '' }]);
    assert.deepEqual(proxy.stats, { forwarded: 2, failed: 1, byMethod: { PUT: 2, GET: 1 } });
  } finally { await bounded(proxy.stop()); await close(backend); }
});

test('S3 HTTP fault proxy shutdown terminates pending upstream HTTP requests', async () => {
  const sockets = new Set();
  const backend = http.createServer((req) => { req.resume(); /* deliberately never replies */ });
  backend.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  const backendPort = await listen(backend);
  const proxy = new HttpFaultProxy({ listenPort: await port(), targetPort: backendPort });
  let client;
  try {
    await proxy.start();
    client = http.request({ port: proxy.listenPort, host: '127.0.0.1', method: 'PUT', path: '/blocked', agent: false });
    client.on('error', () => {});
    client.end('waiting');
    await once(backend, 'request');
    const disconnected = new Promise((resolve) => client.once('close', resolve));
    await bounded(proxy.stop(), 1500);
    await bounded(disconnected, 1500);
    assert.equal(proxy.server, null);
    assert.equal(client.destroyed, true);
    assert.equal(proxy.activeUpstreams.size, 0);
  } finally { client?.destroy(); for (const s of sockets) s.destroy(); await bounded(proxy.stop()); await close(backend); }
});

test('S3 HTTP fault proxy shutdown closes keep-alive sockets without hanging', async () => {
  const backend = http.createServer((req, res) => res.end('ok'));
  const targetPort = await listen(backend);
  const proxy = new HttpFaultProxy({ listenPort: await port(), targetPort });
  const agent = new http.Agent({ keepAlive: true });
  try {
    await proxy.start();
    await new Promise((resolve, reject) => {
      const req = http.get({ port: proxy.listenPort, host: '127.0.0.1', agent }, (res) => { res.resume(); res.on('end', resolve); });
      req.on('error', reject);
    });
    await bounded(proxy.stop());
    assert.equal(proxy.server, null);
    await bounded(proxy.stop());
  } finally { agent.destroy(); await close(backend); }
});

test('partial S3 upstream response aborts downstream instead of leaving it stuck', async () => {
  const backend = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Length': '100' });
    res.flushHeaders();
    res.write('partial');
    setTimeout(() => res.destroy(), 25);
  });
  const targetPort = await listen(backend);
  const proxy = new HttpFaultProxy({ listenPort: await port(), targetPort });
  try {
    await proxy.start();
    await assert.rejects(bounded(get(proxy.listenPort)), /aborted|socket hang up|ECONNRESET/i);
  } finally { await bounded(proxy.stop()); await close(backend); }
});

test('PostgreSQL proxy closes open TCP sessions and can safely stop twice', async () => {
  const backendSockets = new Set();
  const backend = net.createServer((s) => { backendSockets.add(s); s.on('close', () => backendSockets.delete(s)); });
  const targetPort = await listen(backend);
  const proxy = new PgFaultProxy({ listenPort: await port(), targetPort });
  let client;
  try {
    await proxy.start();
    client = net.connect(proxy.listenPort, '127.0.0.1');
    await once(client, 'connect');
    await bounded(once(backend, 'connection'));
    await bounded(proxy.stop());
    assert.equal(proxy.server, null);
    assert.equal(proxy.conns.size, 0);
    await bounded(proxy.stop());
  } finally { client?.destroy(); for (const s of backendSockets) s.destroy(); await close(backend); }
});

test('fault proxies cannot be started twice and can restart after clean stop', async () => {
  const backend = http.createServer((req, res) => res.end('alive'));
  const targetPort = await listen(backend);
  const httpProxy = new HttpFaultProxy({ listenPort: await port(), targetPort });
  const pgProxy = new PgFaultProxy({ listenPort: await port(), targetPort });
  try {
    await httpProxy.start();
    await assert.rejects(httpProxy.start(), /already started/);
    await httpProxy.stop();
    await httpProxy.start();
    assert.equal((await get(httpProxy.listenPort)).body, 'alive');
    await pgProxy.start();
    await assert.rejects(pgProxy.start(), /already started/);
    await pgProxy.stop();
    await pgProxy.start();
  } finally { await bounded(httpProxy.stop()); await bounded(pgProxy.stop()); await close(backend); }
});

test('unreachable S3 backend returns 502 promptly, with no dangling request', async () => {
  const proxy = new HttpFaultProxy({ listenPort: await port(), targetPort: await port() });
  try {
    await proxy.start();
    const result = await bounded(get(proxy.listenPort), 1500);
    assert.equal(result.status, 502);
    await bounded(proxy.stop());
    assert.equal(proxy.activeUpstreams.size, 0);
  } finally { await proxy.stop(); }
});

test('PostgreSQL fault proxy forwards real framed startup bytes to the backend', async () => {
  const received = [];
  const backend = net.createServer((socket) => {
    socket.once('data', (buffer) => { received.push(buffer); socket.end(Buffer.from('accepted')); });
  });
  const targetPort = await listen(backend);
  const proxy = new PgFaultProxy({ listenPort: await port(), targetPort });
  let client;
  try {
    await proxy.start();
    client = net.connect(proxy.listenPort, '127.0.0.1');
    await once(client, 'connect');
    const reply = once(client, 'data');
    const startup = Buffer.alloc(8);
    startup.writeInt32BE(8, 0);
    startup.writeInt32BE(196608, 4);
    client.write(startup);
    assert.equal((await bounded(reply))[0].toString(), 'accepted');
    assert.equal(received.length, 1);
    assert.deepEqual(received[0], startup);
    assert.equal(proxy.stats.accepted, 1);
  } finally { client?.destroy(); await bounded(proxy.stop()); await close(backend); }
});
