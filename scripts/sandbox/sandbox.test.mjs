// scripts/sandbox/sandbox.test.mjs — the throwaway sandbox (D10-40-13): its options, the made-up data it asks the
// API for, and what it prints. The whole run (real PostgreSQL, Redis and production build) is `npm run sandbox`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { describe as describeSandbox, fill, freePort, parseArgs } from './sandbox.mjs';

test('reads its options strictly', () => {
  assert.deepEqual(parseArgs([]), { keep: false, port: null, help: false });
  assert.deepEqual(parseArgs(['--keep', '--port', '3901']), { keep: true, port: 3901, help: false });
  assert.equal(parseArgs(['-h']).help, true);
  for (const bad of [['--port'], ['--port', '80'], ['--port', 'x'], ['--down'], ['--port', '70000']]) {
    assert.throws(() => parseArgs(bad));
  }
});

test('finds a port that nothing listens on', async () => {
  const port = await freePort();
  assert.ok(port > 0);
  await new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject).listen(port, '127.0.0.1', () => s.close(resolve));
  });
});

test('makes two people, a community with both and a bot, through the API, and refuses a bot without a token', async () => {
  const calls = [];
  const api = {
    register: async (_base, prefix) => { calls.push(['register', prefix]); return { username: `${prefix}_1`, password: `pw-${prefix}`, token: `t-${prefix}` }; },
    makeServer: async (_base, owner, members) => { calls.push(['server', owner.username, members.map((m) => m.username)]); return { serverId: 's 1', channelId: 'c1' }; },
    mutate: async (_base, method, path, token, body) => { calls.push([method, path, token, body.name]); return { status: 201, body: { bot: { _id: 'b1' }, token: 'brg_bot_x' } }; },
  };
  const data = await fill('http://localhost:1', { api });
  assert.deepEqual(data, {
    people: [{ username: 'ada_1', password: 'pw-ada' }, { username: 'bo_1', password: 'pw-bo' }],
    serverId: 's 1', channelId: 'c1', bot: { id: 'b1', token: 'brg_bot_x' },
  });
  assert.deepEqual(calls, [
    ['register', 'ada'], ['register', 'bo'], ['server', 'ada_1', ['bo_1']],
    ['POST', '/api/v1/bots/s%201/bots', 't-ada', 'Sandbox bot'],
  ]);
  api.mutate = async () => ({ status: 403, body: { error: 'no' } });
  await assert.rejects(fill('http://localhost:1', { api }), /bot create 403/);
});

test('prints where it is, the made-up sign-ins, the token and what Ctrl-C does', () => {
  const data = { people: [{ username: 'ada_1', password: 'pw' }], serverId: 's1', channelId: 'c1', bot: { id: 'b', token: 'brg_bot_x' } };
  const gone = describeSandbox('http://localhost:5', data, { workDir: '/tmp/w', keep: false });
  assert.match(gone, /Bridge sandbox at http:\/\/localhost:5/);
  assert.match(gone, /http:\/\/localhost:5\/developers/);
  assert.match(gone, /ada_1\s+pw/);
  assert.match(gone, /Authorization: Bot brg_bot_x/);
  assert.match(gone, /deletes everything/);
  assert.match(describeSandbox('http://localhost:5', data, { workDir: '/tmp/w', keep: true }), /data stays in \/tmp\/w/);
});
