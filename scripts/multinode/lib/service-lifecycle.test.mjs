import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { Cluster, listenerOwnedBy, portOpen } from './cluster.mjs';
import { RoutingProxy } from './proxy.mjs';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-v39-owned-'));
async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return server.address().port;
}
async function freePort() {
  const s = net.createServer();
  const port = await listen(s);
  await new Promise((resolve) => s.close(resolve));
  return port;
}
const closeServer = (server) => new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
function createMoto(root, mode = 'serve') {
  const exe = path.join(root, 'moto_server');
  fs.writeFileSync(exe, `#!${process.execPath}\nconst net = require('node:net');\nconst port = Number(process.argv[process.argv.indexOf('-p') + 1]);\n${mode === 'serve' ? `const server = net.createServer((socket) => socket.end());\nserver.listen(port, '127.0.0.1');\nprocess.on('SIGTERM', () => server.close(() => process.exit(0)));` : `setTimeout(() => process.exit(0), 40);`}\n`, { mode: 0o755 });
  return exe;
}
function createNode(root) {
  const entry = path.join(root, 'fake-node.cjs');
  fs.writeFileSync(entry, `const http=require('node:http');\nconst s=http.createServer((req,res)=>res.writeHead(200).end('ok'));\ns.listen(Number(process.env.PORT),'127.0.0.1');\nprocess.on('SIGTERM',()=>s.close(()=>process.exit(0)));\n`);
  return entry;
}

// These tests use real disposable OS processes and sockets, but no DB or S3 data.
test('socket ownership inspection distinguishes this process from a foreign pid', async () => {
  const local = net.createServer((socket) => socket.end());
  try {
    const port = await listen(local);
    assert.equal(listenerOwnedBy(port, process.pid), true);
    assert.equal(listenerOwnedBy(port, process.pid + 10000000), false);
  } finally { await closeServer(local); }
});

test('S3 rejects a pre-existing foreign listener without spawning or terminating it', async () => {
  const root = temp(); const foreign = net.createServer((s) => s.end());
  try {
    const port = await listen(foreign);
    const c = new Cluster({ workDir: root, s3Port: port });
    const prior = process.env.MN_MOTO_SERVER;
    process.env.MN_MOTO_SERVER = createMoto(root);
    try {
      await assert.rejects(c.startMoto({ timeoutMs: 300 }), /occupied/);
      assert.equal(c.s3Proc, undefined);
      assert.equal(await portOpen(port), true);
      await c.down();
      assert.equal(await portOpen(port), true);
    } finally { if (prior === undefined) delete process.env.MN_MOTO_SERVER; else process.env.MN_MOTO_SERVER = prior; }
  } finally { await closeServer(foreign); fs.rmSync(root, { recursive: true, force: true }); }
});

test('an owned moto child passes pid/port check, terminates, and releases its port', async () => {
  const root = temp(); const prior = process.env.MN_MOTO_SERVER;
  try {
    process.env.MN_MOTO_SERVER = createMoto(root);
    const c = new Cluster({ workDir: root, s3Port: await freePort() });
    try {
      await c.startMoto({ timeoutMs: 3500 });
      assert.ok(c.s3Proc.pid > 1);
      assert.equal(listenerOwnedBy(c.s3Port, c.s3Proc.pid), true);
      assert.equal(await portOpen(c.s3Port), true);
      await assert.rejects(c.startMoto({ timeoutMs: 100 }), /already tracked/);
    } finally { await c.down(); }
    assert.equal(c.s3Proc, null);
    assert.equal(await portOpen(c.s3Port), false);
  } finally { if (prior === undefined) delete process.env.MN_MOTO_SERVER; else process.env.MN_MOTO_SERVER = prior; fs.rmSync(root, { recursive: true, force: true }); }
});

test('S3 startup refuses a spawned child that exits without listening', async () => {
  const root = temp(); const prior = process.env.MN_MOTO_SERVER;
  try {
    process.env.MN_MOTO_SERVER = createMoto(root, 'exit');
    const c = new Cluster({ workDir: root, s3Port: await freePort() });
    await assert.rejects(c.startMoto({ timeoutMs: 350 }), /ownership could not be verified/);
    await c.down();
    assert.equal(c.s3Proc, null);
  } finally { if (prior === undefined) delete process.env.MN_MOTO_SERVER; else process.env.MN_MOTO_SERVER = prior; fs.rmSync(root, { recursive: true, force: true }); }
});

test('node startup rejects foreign listener, unknown names, and already-running nodes', async () => {
  const root = temp(); const port = await freePort(); const foreign = net.createServer((socket) => socket.end());
  const c = new Cluster({ workDir: root, basePort: port - 1, nodes: ['A'], nodeEntry: createNode(root) });
  try {
    await assert.rejects(c.startNode('B'), /unrecognized/);
    await new Promise((resolve, reject) => { foreign.once('error', reject); foreign.listen(port, '127.0.0.1', resolve); });
    await assert.rejects(c.startNode('A'), /occupied/);
    assert.equal(c.nodes.size, 0);
    await closeServer(foreign);
    const node = await c.startNode('A');
    assert.equal(listenerOwnedBy(port, node.proc.pid), true);
    await assert.rejects(c.startNode('A'), /already tracked/);
    await c.killNode('A');
    assert.ok(node.exited);
    assert.equal(await portOpen(port), false);
    await c.startNode('A');
  } finally {
    if (foreign.listening) await closeServer(foreign);
    await c.down();
    assert.equal(await portOpen(port), false);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('routing proxy rejects occupied port, leaves foreign listener alone', async () => {
  const foreign = net.createServer((socket) => socket.end());
  const port = await listen(foreign);
  const proxy = new RoutingProxy({ port, nodes: [] });
  try {
    await assert.rejects(proxy.start(), /EADDRINUSE/);
    assert.equal(proxy.server, null);
    assert.equal(await portOpen(port), true);
  } finally { await closeServer(foreign); }
});

test('routing proxy closes owned upgraded WebSocket sockets without hanging', async () => {
  const backendSockets = new Set();
  const backend = net.createServer((s) => {
    backendSockets.add(s); s.on('close', () => backendSockets.delete(s));
    s.on('data', () => s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'));
  });
  const backendPort = await listen(backend);
  const port = await freePort();
  const proxy = new RoutingProxy({ port, nodes: [{ name: 'A', host: '127.0.0.1', port: backendPort }] });
  let sock;
  try {
    await proxy.start();
    sock = net.connect(port, '127.0.0.1');
    const data = new Promise((resolve, reject) => { sock.once('data', resolve); sock.once('error', reject); });
    sock.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    assert.match((await data).toString(), /101 Switching Protocols/);
    await Promise.race([proxy.stop(), new Promise((_, reject) => setTimeout(() => reject(new Error('proxy shutdown hung')), 1500))]);
    assert.equal(await portOpen(port), false);
    await proxy.stop();
  } finally {
    sock?.destroy();
    await proxy.stop();
    for (const socket of backendSockets) socket.destroy();
    await closeServer(backend);
  }
});
