// Who listens on a port, from Linux's own tables where `ss` is missing (cluster.mjs listenerOwnedByProc).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { listenerOwnedByProc } from './cluster.mjs';

test('a fake /proc: the listening socket of the port and its owner', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
  try {
    fs.mkdirSync(path.join(root, 'net'));
    const head = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
    // 0x1F90 = 8080, listening (0A) with inode 777; 0x1F91 = 8081 only connected (01).
    fs.writeFileSync(path.join(root, 'net/tcp'), head
      + '   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 777 1 0 100 0 0 10 0\n'
      + '   1: 0100007F:1F91 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 888 1 0 20 4 30 10 -1\n');
    fs.mkdirSync(path.join(root, '42/fd'), { recursive: true });
    fs.symlinkSync('socket:[777]', path.join(root, '42/fd/5'));
    fs.symlinkSync('/dev/null', path.join(root, '42/fd/0'));
    fs.mkdirSync(path.join(root, '43/fd'), { recursive: true });
    fs.symlinkSync('socket:[999]', path.join(root, '43/fd/3'));
    assert.equal(listenerOwnedByProc(8080, 42, root), true);
    assert.equal(listenerOwnedByProc(8080, 43, root), false, 'another process');
    assert.equal(listenerOwnedByProc(8081, 42, root), false, 'connected is not listening');
    assert.equal(listenerOwnedByProc(8080, 44, root), false, 'no such process');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  assert.throws(() => listenerOwnedByProc(1, 1, '/nonexistent-proc-root'), /inspection unavailable/);
});

test('on Linux, this very process is the owner of the port it listens on', { skip: process.platform !== 'linux' }, async () => {
  const server = net.createServer();
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const { port } = server.address();
    assert.equal(listenerOwnedByProc(port, process.pid), true);
    assert.equal(listenerOwnedByProc(port, 1), false);
  } finally {
    await new Promise((ok) => server.close(ok));
  }
});
