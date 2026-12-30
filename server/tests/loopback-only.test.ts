// server/tests/loopback-only.test.ts — see helpers/loopbackOnly.js.
import http from 'http';
import type { AddressInfo } from 'net';

const listening = (start: (server: http.Server, done: () => void) => void) => new Promise<AddressInfo>((resolve) => {
  const server = http.createServer();
  start(server, () => { const at = server.address() as AddressInfo; server.close(() => resolve(at)); });
});

// Elsewhere the helper does nothing.
const expected = process.platform === 'darwin' ? ['127.0.0.1'] : ['::', '0.0.0.0'];

it('on macOS a server on any free port of a test is on 127.0.0.1 only, where no port is given twice', async () => {
  expect(expected).toContain((await listening((s, done) => s.listen(0, done))).address);
  expect(expected).toContain((await listening((s, done) => { s.on('listening', done); s.listen(0); })).address);
  expect(expected).toContain((await listening((s, done) => s.listen(0, 128, done))).address);
  const server = http.createServer().listen(0);
  expect((server.address() as AddressInfo).port).toBeGreaterThan(0); // at once, as supertest reads it
  await new Promise((resolve) => { server.close(resolve); });
});

it('an address that a test names stays', async () => {
  expect((await listening((s, done) => s.listen(0, '0.0.0.0', done))).address).toBe('0.0.0.0');
  expect((await listening((s, done) => s.listen({ port: 0, host: '0.0.0.0' }, done))).address).toBe('0.0.0.0');
});
