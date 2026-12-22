import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RoutingProxy } from './proxy.mjs';

test('a refused affinity target cannot close the replacement WebSocket tunnel', { timeout: 5_000 }, async (t) => {
  const host = '127.0.0.1';
  const unavailable = net.createServer();
  unavailable.listen(0, host);
  await once(unavailable, 'listening');
  const refusedPort = unavailable.address().port;
  await new Promise((resolve) => unavailable.close(resolve));

  const backend = http.createServer();
  backend.on('upgrade', (_req, socket) => {
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });
  backend.listen(0, host);
  await once(backend, 'listening');
  t.after(() => new Promise((resolve) => backend.close(resolve)));

  const proxy = new RoutingProxy({
    port: 0,
    nodes: [
      { name: 'A', host, port: refusedPort },
      { name: 'B', host, port: backend.address().port },
    ],
  });
  await proxy.start();
  t.after(() => proxy.stop());

  const client = net.connect({ host, port: proxy.server.address().port });
  t.after(() => client.destroy());
  client.setEncoding('utf8');
  let response = '';
  client.on('data', (chunk) => { response += chunk; });
  await once(client, 'connect');
  const closed = once(client, 'close');
  client.write('GET /socket.io/ HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nx-mn-prefer: A\r\n\r\n');
  await closed;

  assert.match(response, /^HTTP\/1\.1 101 Switching Protocols/);
  assert.equal(proxy.stats.failovers, 1);
  assert.deepEqual(proxy.stats.byNode, { B: 1 });
});
