// The module built for wasm32-wasip1, run as a page runs it: two devices talk over a server that keeps
// what it is given in order, a tab opens again from its store, and a store that fails loses nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { E2eeDevice, E2eeError, E2eeModule, MemoryRowStore } from '../../../client/js/core/e2ee/device.ts';

const path = process.env.BRIDGE_E2EE_WASM;
const bytes = readFileSync(path);
const compiled = new WebAssembly.Module(bytes);
const ROOM = 'dm-1';
const keyOf = (n) => Buffer.alloc(32, n).toString('base64');

test('the module asks its host for randomness, the clock and nothing more', () => {
  const imports = WebAssembly.Module.imports(compiled).map((i) => `${i.module}.${i.name}`).sort();
  assert.deepEqual(imports, [
    'wasi_snapshot_preview1.clock_time_get', 'wasi_snapshot_preview1.environ_get', 'wasi_snapshot_preview1.environ_sizes_get',
    'wasi_snapshot_preview1.fd_write', 'wasi_snapshot_preview1.proc_exit', 'wasi_snapshot_preview1.random_get',
  ]);
});

class Server {
  constructor() { this.log = []; this.epoch = 0; this.invitations = new Map(); }
  async take(from) {
    const { outgoing } = await from.ask({ op: 'outgoing', conversation: ROOM });
    for (const out of outgoing) {
      assert.equal(out.epoch, this.epoch);
      this.log.push(out.bytes);
      if (out.kind === 'change') {
        this.epoch += 1;
        for (const who of out.welcomed) this.invitations.set(`${who.user}/${who.device}`, { position: this.log.length, at: 1, bytes: out.welcome });
      }
    }
  }
  async give(to) {
    let { position } = (await to.ask({ op: 'conversation', conversation: ROOM })).conversation;
    while (position < this.log.length) {
      position += 1;
      await to.ask({ op: 'receive', conversation: ROOM, position, at: position * 1000, bytes: this.log[position - 1] });
    }
  }
}

async function device(user, n, store = new MemoryRowStore()) {
  const module = await E2eeModule.load(compiled, { crypto: webcrypto });
  const d = new E2eeDevice(module, store, user, keyOf(n));
  await d.open();
  return d;
}

const said = async (d) => (await d.ask({ op: 'entries', conversation: ROOM, limit: 100 })).entries
  .map((e) => e.entry.text).filter(Boolean);

async function pair() {
  const server = new Server();
  const ada = await device('ada', 1);
  const bora = await device('bora', 2);
  await ada.ask({ op: 'begin', conversation: ROOM, people: ['ada', 'bora'] });
  const { packages } = await bora.ask({ op: 'keyPackages', count: 1 });
  await ada.ask({ op: 'plan', conversation: ROOM, add: [{ device: bora.device, keyPackage: packages[0] }] });
  await server.take(ada);
  await server.give(ada);
  await bora.ask({ op: 'join', conversation: ROOM, people: ['ada', 'bora'], invitation: server.invitations.get(`bora/${bora.device.device}`) });
  return { server, ada, bora };
}

const send = async (server, from, text) => {
  await from.ask({ op: 'send', conversation: ROOM, payload: { kind: 'text', text } });
  await server.take(from);
};

test('two devices talk, and a new tab goes on from the store', async () => {
  const { server, ada, bora } = await pair();
  await send(server, ada, 'hello');
  await server.give(bora);
  await server.give(ada);
  assert.deepEqual(await said(bora), ['hello']);

  const again = await device('bora', 2, bora.store);
  assert.deepEqual(again.device, bora.device, 'the same device');
  assert.deepEqual(await said(again), ['hello']);
  await send(server, again, 'back');
  await server.give(ada);
  assert.deepEqual(await said(ada), ['hello', 'back']);
  const kept = JSON.stringify(bora.store.rows.get('bora'));
  assert.ok(!kept.includes('hello') && !kept.includes('"back"'), 'nothing readable is kept');
});

test('a store that fails reopens the device from what it kept, and the message comes again', async () => {
  const { server, ada, bora } = await pair();
  await send(server, ada, 'once');
  bora.store.failNext = true;
  await assert.rejects(server.give(bora), /the store refused/);
  assert.deepEqual(await said(bora), [], 'not kept, so not there');
  await server.give(bora);
  assert.deepEqual(await said(bora), ['once']);
});

test('a refusal comes back as an error with its kind, and the wrong key opens nothing', async () => {
  const { bora } = await pair();
  await assert.rejects(bora.ask({ op: 'verify', conversation: ROOM, user: 'ada', code: '0' }), (e) => e instanceof E2eeError && e.kind === 'refused');
  const module = await E2eeModule.load(compiled, { crypto: webcrypto });
  const wrong = new E2eeDevice(module, bora.store, 'bora', keyOf(9));
  await assert.rejects(wrong.open(), (e) => e instanceof E2eeError && e.kind === 'store');
});

// The web client's courier with the real module, over a delivery service with the server's rules.
const { Courier } = await import('../../../client/js/core/e2ee/courier.ts');
const { DeliveryService } = await import('../../../client/tests/helpers/e2ee-world.ts');

async function person(server, user, n) {
  const d = await device(user, n);
  const seen = { lines: [], stood: [], troubles: [], failures: [], plains: [] };
  const events = {
    lines: (c, l, t) => seen.lines.push(...l), standing: (c, s) => seen.stood.push(s), trouble: (t) => seen.troubles.push(t),
    failed: (c, nonce, why) => seen.failures.push([nonce, why]), plain: (c, t, nonce) => seen.plains.push([t, nonce]),
  };
  const courier = new Courier(d, server.as(user, d.device.device), d.device, events);
  assert.equal(await courier.register(), true);
  return { d, seen, courier };
}

test('the courier carries a real encrypted conversation, and lets in a further device after its code was compared', async () => {
  const server = new DeliveryService();
  const DMID = 'ada_bora';
  server.room(DMID, ['ada', 'bora']);
  const ada = await person(server, 'ada', 1);
  const bora = await person(server, 'bora', 2);
  for (const one of [ada, bora]) one.courier.know(DMID, true);
  await ada.courier.begin(DMID);
  await bora.courier.settle(DMID);
  assert.equal(bora.seen.stood.at(-1), 'active');
  await ada.courier.send(DMID, 'sealed hello', 'n1');
  await bora.courier.settle(DMID);
  const said = (p) => p.courier.page(DMID, null).then((l) => l.filter((x) => x.entry.state === 'said').map((x) => x.entry.text));
  assert.deepEqual(await said(bora), ['sealed hello']);
  assert.ok(!JSON.stringify(server.conversations.get(DMID).log).includes('sealed hello'), 'the server keeps no readable word');

  // Bora's second device comes in only after Bora typed its code here.
  const bora2 = await person(server, 'bora', 3);
  bora2.courier.know(DMID, true);
  await bora.courier.settle(DMID);
  await bora2.courier.settle(DMID);
  assert.equal(bora2.seen.stood.at(-1), 'outside');
  const { code } = await bora2.d.ask({ op: 'deviceCode' });
  await bora.courier.admit(code);
  await bora2.courier.settle(DMID);
  assert.equal(bora2.seen.stood.at(-1), 'active');
  await ada.courier.settle(DMID);
  await ada.courier.send(DMID, 'to both of them', 'n2');
  await bora2.courier.settle(DMID);
  assert.deepEqual(await said(bora2), ['to both of them']);

  // Codes compared on both sides are the same.
  assert.equal(await ada.courier.safetyCode(DMID, 'bora'), await bora.courier.safetyCode(DMID, 'ada'));
});
