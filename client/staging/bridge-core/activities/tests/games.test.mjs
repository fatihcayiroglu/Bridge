import test from 'node:test';
import assert from 'node:assert/strict';
import { GameMatch, Arcade } from '../games/match.ts';
import { GAME_MODULES, SCENES, CONTROLS } from '../games/index.ts';
import { Rng, segmentHitsBox, resolveCircleBox, collideCircles } from '../games/kit.ts';
import { golfGame, golfScene, HOLES, parseCourse, reachable, COURSE_LIMITS } from '../games/golf.ts';
import { poolGame, resolveShot, rack } from '../games/pool.ts';
import { towerGame, landBlock } from '../games/tower.ts';
import { kartGame, kartScene, TRACK, trackDistance, parseKartTrack, trackProblem, segmentsSquared, TRACK_LIMITS } from '../games/kart.ts';
import { parkourGame, parkourScene, COURSE, parseParkourCourse, wirePlatform, jumpable, COURSE_LIMITS as PARKOUR_LIMITS } from '../games/parkour.ts';
import { footballGame, PITCH } from '../games/football.ts';
import { hideSeekGame } from '../games/hideseek.ts';
import { dodgeballGame } from '../games/dodgeball.ts';
import { escapeGame, INTERACTABLES } from '../games/escape.ts';
import { lastOneGame, tileAt } from '../games/lastone.ts';

const idle = { kind: 'stick', x: 0, z: 0, jump: false, action: false };
const stick = (x, z, extra = {}) => ({ kind: 'stick', x, z, jump: false, action: false, ...extra });
const run = (mod, state, seconds, dt = 0.05) => { for (let t = 0; t < seconds && !mod.result(state).finished; t += dt) mod.tick(state, dt); };

function clock(start = 1_000) { let now = start; return { now: () => now, add: ms => { now += ms; } }; }

test('registry: exactly ten distinct games, each with a scene and controls', () => {
  assert.equal(GAME_MODULES.length, 10);
  assert.equal(new Set(GAME_MODULES.map(m => m.id)).size, 10);
  for (const m of GAME_MODULES) {
    assert.equal(typeof SCENES[m.id], 'function', m.id);
    assert.ok(CONTROLS[m.id], m.id);
    assert.ok(m.minPlayers >= 2 && m.maxPlayers <= 16 && m.maxPlayers >= m.minPlayers, m.id);
  }
});

test('every game: create → view → scene renders primitives for every seat at max capacity', () => {
  for (const m of GAME_MODULES) {
    const players = Array.from({ length: m.maxPlayers }, (_, i) => `p${i}`);
    const s = m.create(players, new Rng(7));
    for (let i = 0; i < 10; i++) m.tick(s, 0.05);
    for (const p of players) {
      const scene = SCENES[m.id](m.view(s, p));
      assert.ok(scene.prims.length > 3, m.id);
      assert.ok(scene.prims.every(pr => pr.p.every(Number.isFinite) && pr.d.every(v => Number.isFinite(v) && v > 0)), m.id);
      assert.ok(scene.hud.length >= 2, m.id);
    }
  }
});

test('every game: malformed input is rejected by the strict parser', () => {
  const bad = [null, 1, 'x', [], {}, { kind: 'stick', x: 5, z: 0, jump: false, action: false }, { kind: 'stick', x: NaN, z: 0, jump: false, action: false },
    { kind: 'stick', x: 0, z: 0, jump: 'yes', action: false }, { kind: 'shot', angle: 0, power: 3 }, { kind: 'teleport', x: 1, z: 1 },
    { kind: 'stick', x: 0, z: 0, jump: false, action: false, extra: 1 }];
  for (const m of GAME_MODULES) for (const b of bad) assert.equal(m.parseInput(b), null, `${m.id} accepted ${JSON.stringify(b)}`);
});

test('kit: collision helpers', () => {
  const p = { x: 0.5, z: 0.5 };
  assert.ok(resolveCircleBox(p, 0.2, { x: 0, z: 0, w: 1, d: 1 }));
  assert.ok(p.x < 0 || p.x > 1 || p.z < 0 || p.z > 1);
  assert.equal(segmentHitsBox({ x: -1, z: 0.5 }, { x: 2, z: 0.5 }, { x: 0, z: 0, w: 1, d: 1 }), true);
  assert.equal(segmentHitsBox({ x: -1, z: 2 }, { x: 2, z: 2 }, { x: 0, z: 0, w: 1, d: 1 }), false);
  const a = { x: 0, z: 0 }, va = { x: 1, z: 0 }, b = { x: 0.9, z: 0 }, vb = { x: 0, z: 0 };
  assert.ok(collideCircles(a, va, b, vb, 0.5, 0.5, 1));
  assert.ok(Math.abs(va.x) < 1e-9 && Math.abs(vb.x - 1) < 1e-9, 'equal masses exchange velocity');
  const r1 = new Rng(42), r2 = new Rng(42);
  assert.deepEqual([r1.next(), r1.next()], [r2.next(), r2.next()]);
});

test('match host: lobby, host-only start, replay, rate limit, reconnect generation, forfeit', () => {
  const c = clock();
  // Escape Room: idling is safe, so only the presence rules decide the outcome.
  const m = new GameMatch(escapeGame, 'm1', c.now, () => 5, { disconnectMs: 2000, graceMs: 3000 });
  const ga = m.join('alice');
  const gb = m.join('bob');
  assert.throws(() => m.start('bob', gb), /host_only/);
  assert.throws(() => m.start('alice', 'forged'), /stale_membership/);
  m.start('alice', ga);
  assert.equal(m.phase, 'playing');
  assert.throws(() => m.join('carol'), /match_in_progress/);
  m.input('alice', ga, 1, stick(1, 0));
  assert.throws(() => m.input('alice', ga, 1, stick(1, 0)), /replayed_input/);
  assert.throws(() => m.input('alice', ga, 2, { kind: 'stick', x: 9, z: 0, jump: false, action: false }), /invalid_input/);
  let limited = false;
  for (let i = 3; i < 100; i++) { try { m.input('alice', ga, i, idle); } catch (e) { if (e.message === 'rate_limited') { limited = true; break; } throw e; } }
  assert.ok(limited, 'token bucket bounds input rate');
  // Reconnect: new generation, old one dead.
  const gb2 = m.join('bob');
  assert.notEqual(gb2, gb);
  assert.throws(() => m.heartbeat('bob', gb), /stale_membership/);
  m.heartbeat('bob', gb2);
  // Non-members cannot see live state.
  assert.equal(m.snapshot('mallory').view, null);
  assert.ok(m.snapshot('alice').view);
  // Bob goes silent past disconnect + grace → removed → Alice wins by forfeit.
  for (let i = 0; i < 60; i++) { c.add(100); m.heartbeat('alice', ga); }
  assert.equal(m.phase, 'finished');
  assert.deepEqual(m.result.winners, ['alice']);
  assert.equal(m.result.reason, 'forfeit');
});

test('match host: capacity, restart with new round, arcade registry', () => {
  const c = clock();
  const m = new GameMatch(poolGame, 'pool1', c.now, () => 1);
  const g = m.join('a'); m.join('b');
  assert.throws(() => m.join('c'), /match_full/);
  m.start('a', g);
  assert.throws(() => m.restart('a', g), /round_not_finished/);
  const arcade = new Arcade(GAME_MODULES, c.now, () => 3, (() => { let i = 0; return () => `x${++i}`; })(), {}, 2);
  assert.equal(arcade.games().length, 10);
  const { match } = arcade.create('mini-football', 'u1');
  assert.equal(arcade.lobbies('mini-football')[0].players, 1);
  arcade.create('tower-chaos', 'u2');
  assert.throws(() => arcade.create('escape-room', 'u3'), /arcade_full/);
  assert.throws(() => arcade.create('not-a-game', 'u3'), /unknown_game/);
  assert.equal(arcade.get(match.id), match);
});

test('mini golf: wrong turn rejected; shots roll, rebound and hole; three holes then lowest strokes wins', () => {
  const s = golfGame.create(['a', 'b'], new Rng(1));
  const [first, second] = s.order;
  assert.throws(() => golfGame.apply(s, second, { kind: 'shot', angle: 0, power: 0.5 }), /wrong_turn/);
  let guard = 0;
  while (!golfGame.result(s).finished && guard++ < 400) {
    const who = s.order[s.turn];
    const b = s.balls.get(who);
    const hole = HOLES[s.hole];
    // Bot: aim at the cup, occasionally off-line to get around walls.
    const ang = Math.atan2(hole.cup.z - b.pos.z, hole.cup.x - b.pos.x) + (guard % 3 === 0 ? 0.6 : 0);
    golfGame.apply(s, who, { kind: 'shot', angle: ang, power: 0.45 });
    assert.throws(() => golfGame.apply(s, who, { kind: 'shot', angle: 0, power: 0.5 }), /ball_in_motion/);
    while (s.moving) golfGame.tick(s, 0.05);
  }
  const r = golfGame.result(s);
  assert.equal(r.finished, true);
  assert.ok(r.winners.length >= 1);
  for (const id of [first, second]) assert.ok(r.scores[id] >= 3, 'at least one stroke per hole');
});

const drawnHole = (change = {}) => ({
  name: 'Dog Leg', w: 18, d: 14, par: 3, tee: { x: 2, z: 2 }, cup: { x: 15, z: 12 },
  walls: [{ x: 0, z: 6, w: 12, d: 1 }], slopes: [{ x: 12, z: 7, w: 6, d: 5, ax: -0.8, az: 1.2 }], ...change,
});

test('mini golf: a community course is read strictly and refused when its cup cannot be reached', () => {
  const read = parseCourse({ name: '  Harbour  ', holes: [drawnHole(), drawnHole({ name: ' Two ' })] });
  assert.equal(read.name, 'Harbour');
  assert.deepEqual(read.holes.map(h => h.name), ['Dog Leg', 'Two']);
  for (const h of HOLES) assert.ok(reachable(h), `${h.name} can be played`);
  for (const bad of [
    { name: 'x', holes: [] },
    { name: 'x', holes: Array.from({ length: COURSE_LIMITS.holes + 1 }, () => drawnHole()) },
    { name: 'x', holes: [drawnHole()], extra: true },
    { name: 'x'.repeat(COURSE_LIMITS.name + 1), holes: [drawnHole()] },
    { name: 'x', holes: [drawnHole({ walls: [{ x: 0, z: 6, w: 18, d: 1 }] })] },
    { name: 'x', holes: [drawnHole({ par: 1.5 })] },
    { name: 'x', holes: [drawnHole({ tee: { x: 0.2, z: 2 } })] },
    { name: 'x', holes: [drawnHole({ walls: [{ x: 1, z: 1, w: 2, d: 2 }] })] },
    { name: 'x', holes: [drawnHole({ slopes: [{ x: 1, z: 1, w: 2, d: 2, ax: 9, az: 0 }] })] },
    { name: 'x', holes: [{ ...drawnHole(), walls: [{ x: 0, z: 6, w: 12, d: Infinity }] }] },
  ]) assert.equal(parseCourse(bad), null, JSON.stringify(bad).slice(0, 80));
});

test('mini golf: the host chooses a course, every player sees its hole, and the next round keeps it', () => {
  const c = clock();
  const m = new GameMatch(golfGame, 'course1', c.now, () => 4);
  const ga = m.join('alice');
  const gb = m.join('bob');
  const course = { name: 'Harbour', holes: [drawnHole({ name: 'Only' })] };
  assert.throws(() => m.start('alice', ga, { course: { name: 'Harbour', holes: [] } }), /invalid_setup/);
  assert.equal(m.phase, 'lobby');
  m.start('alice', ga, { course });
  const view = m.snapshot('bob').view;
  assert.equal(view.holeName, 'Only');
  assert.equal(view.course.name, 'Harbour');
  assert.equal(view.course.count, 1);
  assert.deepEqual(view.course.shape.cup, { x: 15, z: 12 });
  assert.equal(golfScene(view).hud[0], 'Hole 1/1 — Only (par 3)');
  // A plain round carries no course.
  const plain = golfGame.view(golfGame.create(['a', 'b'], new Rng(1)), 'a');
  assert.equal(plain.course, undefined);
  // A game with no choices refuses any.
  const e = new GameMatch(escapeGame, 'nochoice', c.now, () => 4);
  const ea = e.join('alice');
  e.join('bob');
  assert.throws(() => e.start('alice', ea, { course }), /invalid_setup/);
});

test('8-ball: legal rack; cue strike collides; scratch is a foul with ball in hand; early 8 loses', () => {
  const balls = rack(new Rng(9));
  assert.equal(balls.length, 16);
  assert.equal(balls[5].n, 8, 'eight ball in the centre of the rack');
  const s = poolGame.create(['a', 'b'], new Rng(9));
  const shooter = s.players[s.turn];
  poolGame.apply(s, shooter, { kind: 'shot', angle: 0, power: 1 });
  while (s.moving) poolGame.tick(s, 0.05);
  assert.ok(s.balls.some(b => b.n !== 0 && (b.potted || Math.abs(b.pos.x - 14.9) > 0.6)), 'rack scattered');
  const t = poolGame.create(['a', 'b'], new Rng(2));
  t.breakShot = false; t.firstContact = 3; t.pottedThisShot = [0];
  const before = t.players[t.turn];
  resolveShot(t);
  assert.equal(t.ballInHand, true);
  assert.notEqual(t.players[t.turn], before);
  // The message names the player who now holds the ball, not the one who fouled.
  assert.equal(t.event, `foul by ${before}: ${t.players[t.turn]} has ball in hand`);
  assert.throws(() => poolGame.apply(t, t.players[t.turn], { kind: 'place', x: 0.1, z: 0.1 }), /illegal_placement/);
  poolGame.apply(t, t.players[t.turn], { kind: 'place', x: 5, z: 8 });
  const u = poolGame.create(['a', 'b'], new Rng(3));
  u.breakShot = false; u.groups = { a: 'solids', b: 'stripes' }; u.turn = u.players.indexOf('a');
  u.firstContact = 1; u.pottedThisShot = [8];
  resolveShot(u);
  assert.equal(u.done, true);
  assert.deepEqual(poolGame.result(u).winners, ['b']);
});

test('tower chaos: stability physics, misses and collapses cost lives, auto-drop prevents stalling', () => {
  const base = [{ x: 0, w: 4, owner: '' }];
  assert.equal(landBlock(base, { x: 1, w: 3, owner: 'a' }), 'ok');
  assert.equal(landBlock(base, { x: 5, w: 2, owner: 'a' }), 'miss');
  assert.equal(landBlock([...base, { x: 1.8, w: 3, owner: 'a' }], { x: 3.6, w: 3, owner: 'b' }), 'collapse');
  const s = towerGame.create(['a', 'b', 'c'], new Rng(4));
  const first = s.order[0];
  assert.throws(() => towerGame.apply(s, s.order[1], { kind: 'drop' }), /wrong_turn/);
  run(towerGame, s, 9.5); // nobody presses: crane auto-releases
  assert.notEqual(s.order[s.turn], first, 'turn advanced after auto-drop');
  let guard = 0;
  while (!towerGame.result(s).finished && guard++ < 5000) {
    if (!s.falling) towerGame.apply(s, s.order[s.turn], { kind: 'drop' });
    towerGame.tick(s, 0.05);
  }
  const r = towerGame.result(s);
  assert.equal(r.finished, true);
  assert.ok(r.winners.length >= 1);
});

test('kart racing: countdown holds karts, shortcuts do not count, three laps finish', () => {
  const s = kartGame.create(['a', 'b'], new Rng(5));
  const k = s.karts[0];
  const start = { ...k.pos };
  kartGame.apply(s, k.id, stick(0, -1));
  run(kartGame, s, 2.5);
  assert.deepEqual(k.pos, start, 'no movement during countdown');
  assert.ok(trackDistance(TRACK[3]).d < 1e-9);
  const bot = (kart) => {
    const t = TRACK[kart.next];
    const want = Math.atan2(t.z - kart.pos.z, t.x - kart.pos.x);
    let d = want - kart.heading; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI;
    return stick(Math.max(-1, Math.min(1, d * 2)), -1);
  };
  // Shortcut attempt: drive straight from checkpoint 1 back to the line — lap not counted.
  run(kartGame, s, 1);
  k.pos = { x: 30, z: 0 }; k.next = 2; k.lap = 0;
  k.pos = { x: 1, z: 0 };
  run(kartGame, s, 0.1);
  assert.equal(k.lap, 0, 'skipping checkpoints never counts');
  k.pos = { ...start }; k.next = 1; k.vel = { x: 0, z: 0 }; k.heading = 0;
  for (let i = 0; i < 20 * 300 && !kartGame.result(s).finished; i++) {
    for (const kk of s.karts) kartGame.apply(s, kk.id, bot(kk));
    kartGame.tick(s, 0.05);
  }
  assert.equal(kartGame.result(s).finished, true);
  assert.equal(s.finishOrder.length, 2, 'both karts completed three laps');
});

const builtTrack = (over = {}) => ({ name: 'Harbour Square', points: [
  { x: 0, z: 0 }, { x: 40, z: 0 }, { x: 40, z: 30 }, { x: 0, z: 30 },
], ...over });

test('kart tracks: the circuit every server has can be built, and a built one is read strictly', () => {
  assert.ok(parseKartTrack({ name: 'Harbour Loop', points: TRACK.map(p => ({ ...p })) }), 'the usual circuit is a track');
  const read = parseKartTrack(builtTrack({ name: '  Square  ' }));
  assert.equal(read.name, 'Square');
  assert.deepEqual(read.points, builtTrack().points);
  assert.deepEqual(JSON.parse(JSON.stringify(read)), { name: 'Square', points: builtTrack().points });
  const pts = (...p) => builtTrack({ points: p.map(([x, z]) => ({ x, z })) });
  const cases = [
    [pts([0, 0], [40, 0], [20, 30]), 'points'],
    [pts([0, 0], [5, 0], [5, 30], [0, 30]), 'short'],
    [pts([0, 0], [100, 0], [100, 30], [0, 30]), 'long'],
    [pts([0, 0], [40, 0], [40, 30], [0, 30], [-10, 6]), 'start'],
    [pts([0, 0], [40, 0], [10, 12], [0, 40], [-20, 20]), 'sharp'],
    [pts([0, 0], [40, 0], [40, 10], [10, 10], [10, 40], [-20, 40], [-20, 0]), 'close'],
    [pts([0, 0], [30, 0], [60, 30], [90, 30], [90, 0], [60, 0], [30, 30], [0, 30]), 'close'], // a figure of eight
  ];
  for (const [raw, why] of cases) {
    assert.equal(trackProblem(raw.points), why, JSON.stringify(raw.points));
    assert.equal(parseKartTrack(raw), null);
  }
  for (const bad of [
    null, [], {}, { name: 'x' }, { ...builtTrack(), extra: 1 }, builtTrack({ name: '' }), builtTrack({ name: 'a'.repeat(TRACK_LIMITS.name + 1) }),
    builtTrack({ name: 'a\u0007' }), builtTrack({ points: 'square' }), pts([0, 0], [40, 0], [40, 30], [0, NaN]),
    pts([0, 0], [40, 0], [40, 30], [0, 130]), builtTrack({ points: [{ x: 0, z: 0, y: 1 }, { x: 40, z: 0 }, { x: 40, z: 30 }, { x: 0, z: 30 }] }),
    builtTrack({ points: Array.from({ length: TRACK_LIMITS.points + 1 }, (_, i) => ({ x: i, z: 0 })) }),
  ]) assert.equal(parseKartTrack(bad), null, JSON.stringify(bad)?.slice(0, 90));
  // Stretches that cross are as near as can be; those apart are as far as their nearest ends.
  assert.equal(segmentsSquared({ x: 0, z: 0 }, { x: 10, z: 10 }, { x: 0, z: 10 }, { x: 10, z: 0 }), 0);
  assert.equal(segmentsSquared({ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 0, z: 5 }, { x: 10, z: 5 }), 25);
});

test('kart tracks: the host chooses one, the grid stands on its last stretch, everybody sees it, and three laps finish on it', () => {
  const c = clock();
  const m = new GameMatch(kartGame, 'kart1', c.now, () => 4);
  const ga = m.join('alice');
  m.join('bob');
  assert.throws(() => m.start('alice', ga, { course: builtTrack({ points: [] }) }), /invalid_setup/);
  m.start('alice', ga, { course: builtTrack() });
  const view = m.snapshot('bob').view;
  assert.deepEqual(view.course, { name: 'Harbour Square', points: builtTrack().points });
  assert.ok(kartScene(view).prims.length > builtTrack().points.length * 2);
  const plain = kartGame.view(kartGame.create(['a', 'b'], new Rng(1)), 'a');
  assert.equal(plain.course, undefined, 'the usual circuit goes with no view');
  const track = parseKartTrack(builtTrack());
  const s = kartGame.create(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], new Rng(3), { course: track });
  for (const k of s.karts) {
    assert.ok(trackDistance(k.pos, track.points).d <= TRACK_LIMITS.minSegment / 2, 'on the road');
    assert.ok(k.pos.z >= 3 - 1e-9 && k.pos.z <= 12 + 1e-9 && Math.abs(k.pos.x) <= 1.6 + 1e-9, 'on the last stretch, behind the line');
    assert.ok(Math.abs(k.heading - -Math.PI / 2) < 1e-9, 'facing the first corner');
  }
  const bot = (kart) => {
    const t = track.points[kart.next];
    const want = Math.atan2(t.z - kart.pos.z, t.x - kart.pos.x);
    let d = want - kart.heading; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI;
    return stick(Math.max(-1, Math.min(1, d * 2)), -1);
  };
  const two = kartGame.create(['a', 'b'], new Rng(7), { course: track });
  for (let i = 0; i < 20 * 300 && !kartGame.result(two).finished; i++) {
    for (const kk of two.karts) kartGame.apply(two, kk.id, bot(kk));
    kartGame.tick(two, 0.05);
  }
  assert.equal(kartGame.result(two).finished, true);
  assert.equal(two.finishOrder.length, 2, 'both karts completed three laps of the built track');
});

test('parkour: gravity, landing, jump, fall respawn at checkpoint, finish podium', () => {
  const s = parkourGame.create(['a', 'b'], new Rng(6));
  const r = s.runners[0];
  run(parkourGame, s, 0.5);
  assert.equal(r.y, 0);
  assert.equal(r.ground, 0);
  parkourGame.apply(s, r.id, stick(0, 0, { jump: true }));
  parkourGame.tick(s, 0.05);
  assert.ok(r.y > 0 && r.ground === null, 'jumped');
  parkourGame.apply(s, r.id, stick(0, -1));
  run(parkourGame, s, 4);
  assert.ok(r.falls >= 1, 'fell off and respawned');
  const fin = COURSE.findIndex(p => p.finish);
  r.input = idle; r.pos = { x: COURSE[fin].x + 2, z: COURSE[fin].z + 2 }; r.y = COURSE[fin].top + 0.5; r.vy = 0; r.ground = null;
  run(parkourGame, s, 1);
  assert.deepEqual(s.podium, [r.id]);
});

const plat = (over = {}) => ({ x: 0, z: 0, w: 4, d: 4, top: 0, move: null, kind: 'plain', ...over });
const builtCourse = (over = {}) => ({ name: 'Rooftops', platforms: [
  plat({ x: -4, z: -4, w: 8, d: 8, kind: 'checkpoint' }),
  plat({ x: 6, z: -2, top: 1 }),
  plat({ x: 12, z: -2, top: 1.5, move: { axis: 'z', amp: 2, period: 4 } }),
  plat({ x: 18, z: -4, w: 8, d: 8, top: 2, kind: 'finish' }),
], ...over });

test('parkour courses: the course every server has can be built, and a built one is read strictly', () => {
  const official = { name: 'Original', platforms: COURSE.map(wirePlatform) };
  assert.ok(parseParkourCourse(official), 'every checkpoint and the finish of the usual course can be reached');
  const read = parseParkourCourse({ ...builtCourse(), name: '  Rooftops  ' });
  assert.equal(read.name, 'Rooftops');
  assert.equal(read.platforms.length, 4);
  assert.deepEqual(read.platforms[2].move, { axis: 'z', amp: 2, period: 4 });
  assert.equal(read.platforms[3].finish, true);
  const swap = (i, p) => { const c = builtCourse(); c.platforms[i] = p; return c; };
  for (const bad of [
    null, [], {}, { name: 'x' }, { ...builtCourse(), extra: 1 }, builtCourse({ name: '' }), builtCourse({ name: 'a'.repeat(41) }),
    builtCourse({ name: 'a\u0007' }), builtCourse({ platforms: [] }), builtCourse({ platforms: [plat({ kind: 'checkpoint' })] }),
    builtCourse({ platforms: Array.from({ length: PARKOUR_LIMITS.platforms + 1 }, (_, i) => plat({ x: i * 5, kind: i ? 'plain' : 'checkpoint' })) }),
    swap(0, plat({ x: -4, z: -4, w: 8, d: 8 })),                                  // the start is not a checkpoint
    swap(0, plat({ x: -4, z: -4, w: 8, d: 8, kind: 'checkpoint', move: { axis: 'x', amp: 1, period: 3 } })), // a moving start
    swap(3, plat({ x: 18, z: -4, w: 8, d: 8, top: 2 })),                           // no finish
    swap(3, plat({ x: 40, z: -4, w: 8, d: 8, top: 2, kind: 'finish' })),           // too far to jump to
    swap(3, plat({ x: 18, z: -4, w: 8, d: 8, top: 4, kind: 'finish' })),           // too high to climb
    swap(1, { ...plat({ x: 6 }), colour: 'red' }), swap(1, { x: 6, z: 0, w: 4, d: 4, top: 0, kind: 'plain' }),
    swap(1, plat({ x: 6, w: 0.5 })), swap(1, plat({ x: 6, top: 30 })), swap(1, plat({ x: 6, kind: 'lava' })),
    swap(1, plat({ x: 6, move: { axis: 'y', amp: 1, period: 3 } })), swap(1, plat({ x: 6, move: { axis: 'x', amp: 9, period: 3 } })),
    swap(1, plat({ x: 6, move: { axis: 'x', amp: 1, period: 3, speed: 2 } })), swap(1, plat({ x: 6, top: NaN })),
  ]) assert.equal(parseParkourCourse(bad), null, JSON.stringify(bad)?.slice(0, 90));
  // A gap that a moving platform closes on its way can be jumped.
  const far = { x: 10, z: 0, w: 3, d: 3, top: 0 };
  assert.equal(jumpable({ x: 0, z: 0, w: 3, d: 3, top: 0 }, far), false);
  assert.equal(jumpable({ x: 0, z: 0, w: 3, d: 3, top: 0 }, { ...far, move: { axis: 'x', amp: 4, period: 4 } }), true);
});

test('parkour courses: the host chooses one, everybody runs and sees it, and a runner finishes on it', () => {
  const c = clock();
  const m = new GameMatch(parkourGame, 'roof1', c.now, () => 4);
  const ga = m.join('alice');
  m.join('bob');
  assert.throws(() => m.start('alice', ga, { course: builtCourse({ platforms: [] }) }), /invalid_setup/);
  m.start('alice', ga, { course: builtCourse() });
  const view = m.snapshot('bob').view;
  assert.equal(view.course.name, 'Rooftops');
  assert.equal(view.course.platforms.length, 4);
  assert.deepEqual(view.course.platforms[3], plat({ x: 18, z: -4, w: 8, d: 8, top: 2, kind: 'finish' }));
  assert.ok(parkourScene(view).prims.length > 4);
  const plain = parkourGame.view(parkourGame.create(['a', 'b'], new Rng(1)), 'a');
  assert.equal(plain.course, undefined, 'the usual course goes with no view');
  const s = parkourGame.create(['a', 'b'], new Rng(3), { course: parseParkourCourse(builtCourse()) });
  const r = s.runners[0];
  assert.ok(r.pos.x > -4 && r.pos.x < 4, 'everybody starts on the first platform');
  r.input = idle; r.pos = { x: 22, z: 0 }; r.y = 2.5; r.vy = 0; r.ground = null;
  run(parkourGame, s, 1);
  assert.deepEqual(s.podium, [r.id], 'its finish is the finish');
});

test('football: kick reach, goals score and reset kickoff, clock ends the match', () => {
  const s = footballGame.create(['a', 'b', 'c', 'd'], new Rng(8));
  run(footballGame, s, 2.1);
  const p = s.players.find(x => x.team === 0);
  p.pos = { x: PITCH.hw - 2, z: 0 }; s.ball.pos = { x: PITCH.hw - 1.2, z: 0 }; s.ball.vel = { x: 0, z: 0 };
  s.players.forEach((o, i) => { if (o !== p) o.pos = { x: -10, z: (i - 2) * 3 }; });
  footballGame.apply(s, p.id, stick(1, 0, { action: true }));
  run(footballGame, s, 1);
  assert.equal(s.score[0], 1, 'blue scored');
  assert.equal(p.goals, 1);
  assert.deepEqual(s.ball.pos, { x: 0, z: 0 }, 'kickoff reset');
  footballGame.apply(s, p.id, idle);
  run(footballGame, s, 200);
  const r = footballGame.result(s);
  assert.equal(r.finished, true);
  assert.ok(r.winners.includes(p.id));
});

test('hide & seek: seeker frozen while hiding; walls block tagging and visibility (no wallhack)', () => {
  const s = hideSeekGame.create(['a', 'b', 'c'], new Rng(10));
  const seeker = s.players.find(p => p.seeker);
  const [h1, h2] = s.players.filter(p => !p.seeker);
  hideSeekGame.apply(s, seeker.id, stick(1, 0));
  const start = { ...seeker.pos };
  run(hideSeekGame, s, 5);
  assert.deepEqual(seeker.pos, start, 'frozen while hiders hide');
  run(hideSeekGame, s, 11);
  seeker.pos = { x: 11, z: 20 }; h1.pos = { x: 14, z: 20 }; h2.pos = { x: 30, z: 38 };
  seeker.input = idle; h1.input = idle; h2.input = idle;
  const view = hideSeekGame.view(s, seeker.id);
  assert.ok(!view.players.some(p => p.id === h1.id), 'hidden hider not sent to seeker');
  seeker.input = stick(0, 0, { action: true });
  hideSeekGame.tick(s, 0.05);
  assert.equal(h1.seeker, false, 'cannot tag through a wall');
  seeker.pos = { x: 15, z: 28 }; h1.pos = { x: 15.6, z: 28.5 };
  hideSeekGame.tick(s, 0.05);
  assert.equal(h1.seeker, true, 'tagged with line of sight joins the seekers');
  seeker.input = idle; h1.input = idle;
  run(hideSeekGame, s, 200);
  assert.deepEqual(hideSeekGame.result(s).winners, [h2.id]);
});

test('dodgeball: centre line enforced, pick up and throw, a hit eliminates', () => {
  const s = dodgeballGame.create(['a', 'b'], new Rng(11));
  const blue = s.players.find(p => p.team === 0), orange = s.players.find(p => p.team === 1);
  dodgeballGame.apply(s, blue.id, stick(1, 0));
  run(dodgeballGame, s, 4);
  assert.ok(blue.pos.x <= 0, 'cannot cross the centre line');
  const ball = s.balls.find(b => b.pos.x < 0 && b.holder === null);
  blue.pos = { x: ball.pos.x - 0.6, z: ball.pos.z }; blue.vel = { x: 0, z: 0 };
  dodgeballGame.apply(s, blue.id, stick(0, 0, { action: true }));
  dodgeballGame.tick(s, 0.05);
  assert.notEqual(blue.holding, null, 'picked up');
  dodgeballGame.apply(s, blue.id, idle); dodgeballGame.tick(s, 0.05);
  orange.pos = { x: 4, z: blue.pos.z }; orange.input = idle; orange.vel = { x: 0, z: 0 };
  dodgeballGame.apply(s, blue.id, stick(1, 0, { action: true }));
  run(dodgeballGame, s, 1);
  assert.equal(orange.out, true);
  assert.deepEqual(dodgeballGame.result(s).winners, [blue.id]);
});

test('dodgeball: bracing to catch a live throw puts the thrower out', () => {
  const s = dodgeballGame.create(['a', 'b', 'c', 'd'], new Rng(14));
  const [b1, b2] = s.players.filter(p => p.team === 0);
  const [o1] = s.players.filter(p => p.team === 1);
  for (const p of s.players) { p.input = idle; p.vel = { x: 0, z: 0 }; }
  b1.pos = { x: -3, z: 0 }; o1.pos = { x: 3, z: 0 }; b2.pos = { x: -8, z: 4 };
  s.balls[0].holder = b1.id; b1.holding = 0;
  for (const [i, b] of s.balls.entries()) if (i > 0) b.pos = { x: -6, z: -5 + i * 0.1 };
  dodgeballGame.tick(s, 0.05);
  dodgeballGame.apply(s, b1.id, stick(1, 0, { action: true }));
  dodgeballGame.tick(s, 0.05);
  assert.equal(b1.holding, null, 'thrown');
  dodgeballGame.apply(s, o1.id, stick(0, 0, { action: true }));
  run(dodgeballGame, s, 0.5);
  assert.equal(b1.out, true, 'thrower out after catch');
  assert.equal(o1.out, false);
  assert.notEqual(o1.holding, null, 'catcher keeps the ball');
  // Without bracing, the same throw is a hit.
  const t = dodgeballGame.create(['a', 'b'], new Rng(15));
  const [tb] = t.players.filter(p => p.team === 0); const [to] = t.players.filter(p => p.team === 1);
  tb.pos = { x: -3, z: 0 }; to.pos = { x: 3, z: 0 }; t.balls[0].holder = tb.id; tb.holding = 0;
  dodgeballGame.apply(t, tb.id, stick(1, 0, { action: true }));
  run(dodgeballGame, t, 0.6);
  assert.equal(to.out, true);
});

test('escape room: private clues, reach + code + cooldown, levers and two plates open the exit', () => {
  const s = escapeGame.create(['a', 'b'], new Rng(12));
  const [a, b] = s.players;
  assert.throws(() => escapeGame.apply(s, 'a', { kind: 'interact', target: 'note-2', code: null }), /too_far/);
  a.pos = { ...INTERACTABLES['note-1'] };
  escapeGame.apply(s, 'a', { kind: 'interact', target: 'note-1', code: null });
  assert.equal(escapeGame.view(s, 'a').clues.length, 1);
  assert.equal(escapeGame.view(s, 'b').clues.length, 0, 'clue not leaked to teammate');
  a.pos = { x: 12.5, z: 4.5 };
  const wrong = s.code === '000' ? '111' : '000';
  escapeGame.apply(s, 'a', { kind: 'interact', target: 'keypad', code: wrong });
  assert.throws(() => escapeGame.apply(s, 'a', { kind: 'interact', target: 'keypad', code: s.code }), /keypad_cooldown/);
  run(escapeGame, s, 3.1);
  escapeGame.apply(s, 'a', { kind: 'interact', target: 'keypad', code: s.code });
  assert.equal(s.innerOpen, true);
  a.pos = { x: 13.3, z: 6 }; a.input = stick(1, 0);
  run(escapeGame, s, 1);
  assert.ok(a.pos.x > 16, 'door no longer blocks');
  a.input = idle;
  s.pattern.forEach((up, i) => { if (up) { a.pos = { ...INTERACTABLES[`lever-${i + 1}`] }; escapeGame.apply(s, 'a', { kind: 'interact', target: `lever-${i + 1}`, code: null }); } });
  a.pos = { x: 19, z: 10 };
  escapeGame.tick(s, 0.05);
  assert.equal(s.exitOpen, false, 'one plate is not enough');
  b.pos = { x: 28, z: 10 }; b.input = idle;
  escapeGame.tick(s, 0.05);
  assert.equal(s.exitOpen, true);
  b.pos = { x: 29.5, z: 6 }; b.input = stick(1, 0);
  run(escapeGame, s, 2);
  assert.deepEqual([...escapeGame.result(s).winners].sort(), ['a', 'b']);
});

test('last one standing: tiles crack then drop; standing still is fatal; survivor wins', () => {
  const s = lastOneGame.create(['a', 'b'], new Rng(13));
  const [a, b] = s.players;
  const t = tileAt(a.pos, 10);
  lastOneGame.tick(s, 0.05);
  assert.ok(s.tiles[t] > 0, 'tile cracking under a');
  run(lastOneGame, s, 0.5);
  assert.ok(s.tiles[t] > 0, 'not yet dropped');
  b.input = stick(0.7, 0.7);
  for (let i = 0; i < 40 && a.outAt === null; i++) {
    b.input = i % 10 < 5 ? stick(0.7, 0.7) : stick(-0.7, 0.7);
    lastOneGame.tick(s, 0.05);
  }
  assert.notEqual(a.outAt, null, 'standing still is fatal');
  assert.deepEqual(lastOneGame.result(s).winners, [b.id]);
});

test('last one standing: the last ones share it when they fall in the same step', () => {
  const s = lastOneGame.create(['a', 'b', 'c'], new Rng(13));
  const [a, b, c] = s.players;
  c.pos = { x: 999, z: 999 };
  run(lastOneGame, s, 5);
  assert.ok(c.outAt < a.outAt && a.outAt === b.outAt, 'nobody moved');
  assert.deepEqual(lastOneGame.result(s).winners.sort(), ['a', 'b', 'c'].filter(id => id !== c.id));
});

test('last one standing: who fell stays within the picture for as long as the round lasts', () => {
  const s = lastOneGame.create(['a', 'b', 'c'], new Rng(13));
  const [a, b, c] = s.players;
  c.pos = { x: 999, z: 999 };
  for (let t = 0; t < 60; t += 0.05) {
    a.air = b.air = 1; // Still jumping.
    lastOneGame.tick(s, 0.05);
  }
  assert.ok(!lastOneGame.result(s).finished && a.outAt === null && c.outAt !== null);
  const numbers = JSON.stringify(lastOneGame.view(s, 'a')).match(/-?[0-9][0-9.e+-]*/g).map(Number);
  assert.ok(numbers.filter(n => n !== 999).every(n => Math.abs(n) < 500), `${Math.min(...numbers)}`);
});

test('16-player shared match: all seats join, send inputs and receive views', () => {
  const c = clock();
  const m = new GameMatch(lastOneGame, 'big', c.now, () => 99);
  const players = Array.from({ length: 16 }, (_, i) => `u${i}`);
  const gens = players.map(p => m.join(p));
  m.start('u0', gens[0]);
  for (let step = 1; step <= 20; step++) {
    c.add(50);
    players.forEach((p, i) => m.input(p, gens[i], step, stick(Math.cos(i + step / 5) * 0.9, Math.sin(i + step / 5) * 0.9)));
  }
  for (const p of players) assert.equal(m.snapshot(p).view.players.length, 16);
  assert.equal(m.snapshot('u3').players.length, 16);
});
