import test from 'node:test';
import assert from 'node:assert/strict';
import { startDemoServer } from '../../server.mjs';
import { ArcadeRenderer, MESHES, cameraEye } from '../renderer.mjs';
import { SCENES, GAME_MODULES } from '../../generated/games/index.mjs';
import { Rng } from '../../generated/games/kit.mjs';

async function call(server, token, path, method = 'GET', body, extraHeaders = {}) {
  const res = await fetch(new URL(path, server.url), {
    method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...extraHeaders },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

/** Read the NDJSON stream until `predicate(snapshot)` or timeout. */
async function streamUntil(server, token, matchId, predicate, timeoutMs = 4000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const res = await fetch(new URL(`/api/arcade/stream?matchId=${matchId}`, server.url), { headers: { Authorization: `Bearer ${token}` }, signal: ctrl.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /ndjson/);
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = ''; let count = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); count++;
        if (msg.snapshot && predicate(msg.snapshot)) { ctrl.abort(); return { snapshot: msg.snapshot, count }; }
      }
    }
  } catch (err) { if (err.name !== 'AbortError') throw err; } finally { clearTimeout(timer); }
  throw new Error('stream_predicate_not_met');
}

test('16 authenticated browsers share one Last One Standing match over loopback HTTP', async () => {
  const server = await startDemoServer({ arcadeSeats: 16 });
  try {
    const seats = [...server.invitations, ...server.arcadeInvitations];
    assert.equal(seats.length, 16);
    assert.equal(server.invitations.length, 2, 'original two-seat contract preserved');
    const host = seats[0];
    const created = await call(server, host.token, '/api/arcade/create', 'POST', { game: 'last-one-standing' });
    assert.equal(created.status, 200);
    const matchId = created.data.snapshot.matchId;
    const gens = new Map([[host.id, created.data.generation]]);
    for (const s of seats.slice(1)) {
      const r = await call(server, s.token, '/api/arcade/join', 'POST', { matchId });
      assert.equal(r.status, 200, s.id); gens.set(s.id, r.data.generation);
    }
    const lobby = await call(server, seats[5].token, '/api/arcade/games');
    assert.equal(lobby.data.games.find(g => g.id === 'last-one-standing').lobbies[0].players, 16);
    assert.equal((await call(server, seats[1].token, '/api/arcade/start', 'POST', { matchId, generation: gens.get(seats[1].id) })).status, 403, 'only host starts');
    assert.equal((await call(server, host.token, '/api/arcade/start', 'POST', { matchId, generation: gens.get(host.id) })).status, 200);
    await Promise.all(seats.map((s, i) => call(server, s.token, '/api/arcade/input', 'POST',
      { matchId, generation: gens.get(s.id), sequence: 1, input: { kind: 'stick', x: Math.cos(i) * 0.8, z: Math.sin(i) * 0.8, jump: false, action: false } })
      .then(r => assert.equal(r.status, 200, `${s.id} ${JSON.stringify(r.data)}`))));
    const { snapshot } = await streamUntil(server, seats[9].token, matchId, s => s.phase === 'playing' && s.view.time > 0.2);
    assert.equal(snapshot.view.players.length, 16);
    assert.equal(snapshot.you, seats[9].id, 'identity from bearer, not from the body');
    const scene = SCENES['last-one-standing'](snapshot.view);
    assert.ok(scene.prims.length > 100);
  } finally { await server.close(); }
});

test('arcade authorization and anti-cheat rejections', async () => {
  const server = await startDemoServer({ arcadeSeats: 4 });
  try {
    const [alice, bob] = server.invitations;
    const [g3, g4] = server.arcadeInvitations;
    assert.equal((await call(server, null, '/api/arcade/games')).status, 401);
    assert.equal((await call(server, 'f'.repeat(64), '/api/arcade/games')).status, 401);
    assert.equal((await call(server, g3.token, '/api/room/state')).data.error, 'arcade_only');
    assert.equal((await call(server, g3.token, '/api/state')).status, 403);
    assert.equal((await call(server, alice.token, '/api/arcade/games', 'GET', undefined, { Origin: 'http://evil.example' })).status, 403);
    const c = await call(server, alice.token, '/api/arcade/create', 'POST', { game: 'eight-ball-pool' });
    const matchId = c.data.snapshot.matchId; const ga = c.data.generation;
    assert.equal((await call(server, bob.token, '/api/arcade/join', 'POST', { matchId, actor: 'alice' })).status, 400, 'identity smuggling refused');
    const gb = (await call(server, bob.token, '/api/arcade/join', 'POST', { matchId })).data.generation;
    assert.equal((await call(server, g3.token, '/api/arcade/join', 'POST', { matchId })).data.error, 'match_full');
    assert.equal((await call(server, g4.token, `/api/arcade/state?matchId=${matchId}`)).data.snapshot.view, null, 'non-member gets no live state');
    assert.equal((await call(server, g4.token, `/api/arcade/stream?matchId=${matchId}`)).status, 403);
    await call(server, alice.token, '/api/arcade/start', 'POST', { matchId, generation: ga });
    const state = (await call(server, alice.token, `/api/arcade/state?matchId=${matchId}`)).data.snapshot;
    const shooter = state.view.shooter;
    const [st, sg, other, og] = shooter === 'alice' ? [alice.token, ga, bob.token, gb] : [bob.token, gb, alice.token, ga];
    const shot = (token, generation, sequence, input) => call(server, token, '/api/arcade/input', 'POST', { matchId, generation, sequence, input });
    assert.equal((await shot(other, og, 1, { kind: 'shot', angle: 0, power: 0.8 })).data.error, 'wrong_turn');
    assert.equal((await shot(st, 'a'.repeat(32), 1, { kind: 'shot', angle: 0, power: 0.8 })).data.error, 'stale_membership');
    assert.equal((await shot(st, sg, 1, { kind: 'shot', angle: 0, power: 50 })).data.error, 'invalid_input', 'superhuman power refused');
    assert.equal((await shot(st, sg, 2, { kind: 'place', x: 3, z: 3 })).data.error, 'no_ball_in_hand');
    assert.equal((await shot(st, sg, 3, { kind: 'shot', angle: 0, power: 1 })).status, 200);
    assert.equal((await shot(st, sg, 3, { kind: 'shot', angle: 0, power: 1 })).data.error, 'replayed_input');
    const gb2 = (await call(server, bob.token, '/api/arcade/join', 'POST', { matchId })).data.generation;
    assert.notEqual(gb2, gb);
    assert.equal((await call(server, bob.token, '/api/arcade/heartbeat', 'POST', { matchId, generation: gb })).data.error, 'stale_membership');
    assert.equal((await call(server, bob.token, '/api/arcade/heartbeat', 'POST', { matchId, generation: gb2 })).status, 200);
    const { snapshot } = await streamUntil(server, alice.token, matchId, s => s.view && !s.view.moving && s.version > state.version, 10000);
    assert.ok(snapshot.view.balls.length >= 1);
    assert.equal((await call(server, bob.token, '/api/arcade/leave', 'POST', { matchId, generation: gb2 })).status, 200);
    const after = (await call(server, alice.token, `/api/arcade/state?matchId=${matchId}`)).data.snapshot;
    assert.equal(after.phase, 'finished');
    assert.deepEqual(after.result.winners, ['alice']);
    assert.equal((await call(server, alice.token, '/api/arcade/restart', 'POST', { matchId, generation: ga })).data.error, 'not_enough_players');
  } finally { await server.close(); }
});

test('arcade static assets are served from a fixed allowlist with the lab CSP', async () => {
  const server = await startDemoServer();
  try {
    for (const path of ['/arcade/', '/arcade/client.js', '/arcade/renderer.mjs', '/generated/games/index.mjs', '/generated/games/kart.mjs']) {
      const res = await fetch(new URL(path, server.url));
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
    }
    assert.equal((await fetch(new URL('/generated/games/%2e%2e%2fserver.mjs', server.url))).status, 401, 'encoded traversal is not an asset');
    assert.ok(server.invitations[0].arcadeUrl.includes('/arcade/#invite='));
  } finally { await server.close(); }
});

test('WebGL renderer contract: one draw call per primitive for every game scene', () => {
  const calls = [];
  const gl = new Proxy({}, { get: (_, k) => {
    if (k === 'getShaderParameter' || k === 'getProgramParameter') return () => true;
    if (k === 'drawArrays') return (...a) => calls.push(a);
    if (k === 'getAttribLocation') return () => 0;
    if (typeof k === 'string' && /^[A-Z_]+$/.test(k)) return 1;
    return () => ({});
  } });
  const canvas = { width: 0, height: 0, clientWidth: 640, clientHeight: 480, getContext: () => gl };
  const r = new ArcadeRenderer(canvas, null);
  for (const m of GAME_MODULES) {
    calls.length = 0;
    const players = Array.from({ length: m.minPlayers }, (_, i) => `p${i}`);
    const s = m.create(players, new Rng(3));
    const scene = SCENES[m.id](m.view(s, 'p0'));
    assert.equal(r.draw(scene), scene.prims.length, m.id);
    assert.equal(calls.length, scene.prims.length, m.id);
  }
  assert.equal(MESHES.box.length / 6, 36);
  assert.ok(cameraEye({ x: 0, y: 0, z: 0 }, 10, 0).every(Number.isFinite));
  r.dispose();
});
