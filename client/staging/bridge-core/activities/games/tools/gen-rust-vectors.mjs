#!/usr/bin/env node
/**
 * Generates golden vectors from the TypeScript game sources (the current
 * source of truth) for rust/bridge-game-core parity tests. Deterministic: run
 * twice, get identical files. Usage (repo root):
 *   node --experimental-strip-types client/staging/bridge-core/activities/games/tools/gen-rust-vectors.mjs
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Rng, resolveCircleBox, collideCircles, segmentHitsBox } from '../kit.ts';
import { atan2, cos, sin } from '../trig.ts';
import { landBlock, towerGame, towerScene, craneX } from '../tower.ts';
import { trackDistance, kartGame, kartScene, TRACK, parseKartTrack } from '../kart.ts';
import { lastOneGame, lastOneScene, parseLastOneFloor } from '../lastone.ts';
import { hideSeekGame, hideSeekScene, parseHideSeekMaze, WALLS as HIDESEEK_WALLS } from '../hideseek.ts';
import { footballGame, footballScene, parseFootballPitch } from '../football.ts';
import { dodgeballGame, dodgeScene, parseDodgeCourt } from '../dodgeball.ts';
import { escapeGame, escapeScene, nearestInteractable, INTERACTABLES } from '../escape.ts';
import { golfGame, golfScene, HOLES, parseCourse } from '../golf.ts';
import { parkourGame, parkourScene, COURSE, platformOffset, parseParkourCourse } from '../parkour.ts';
import { poolGame, poolScene, TABLE } from '../pool.ts';
import { GAME_MODULES, CONTROLS, SCENES } from '../index.ts';
import { WORLD_DISTRICTS, WORLD_PORTALS, isWalkableWorldSegment, nearbyWorldPortal, visibleWorldDistricts, worldDistrictAt } from '../../world-map.ts';
import { SocialRoomRenderer } from '../../online/social/renderer.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, '../../../../../../rust/bridge-game-core/vectors');
mkdirSync(out, { recursive: true });
const write = (name, data) => writeFileSync(join(out, name), JSON.stringify(data, null, 1) + '\n');

// 1. RNG streams.
write('rng.json', [1, 42, 0xdeadbeef, 0].map(seed => { const r = new Rng(seed); return { seed, values: Array.from({ length: 32 }, () => r.next()) }; }));

// 2. Collision primitives over a seeded sweep of cases.
const g = new Rng(2024);
const circleBox = [], circles = [], segments = [];
for (let i = 0; i < 200; i++) {
  const box = { x: g.range(-3, 3), z: g.range(-3, 3), w: g.range(0.2, 4), d: g.range(0.2, 4) };
  const pos = { x: g.range(-5, 5), z: g.range(-5, 5) }; const r = g.range(0.1, 1.5);
  const p2 = { ...pos }; const n = resolveCircleBox(p2, r, box);
  circleBox.push({ box, pos, r, out: p2, normal: n });
  const pa = { x: g.range(-1, 1), z: g.range(-1, 1) }, pb = { x: g.range(-1, 1), z: g.range(-1, 1) };
  const va = { x: g.range(-5, 5), z: g.range(-5, 5) }, vb = { x: g.range(-5, 5), z: g.range(-5, 5) };
  const ra = g.range(0.2, 1), rb = g.range(0.2, 1), e = g.range(0, 1), ma = g.range(0.5, 6), mb = g.range(0.5, 6);
  const io = { pa: { ...pa }, va: { ...va }, pb: { ...pb }, vb: { ...vb } };
  const hit = collideCircles(io.pa, io.va, io.pb, io.vb, ra, rb, e, ma, mb);
  circles.push({ pa, va, pb, vb, ra, rb, e, ma, mb, hit, out: io });
  const a = { x: g.range(-5, 5), z: g.range(-5, 5) }, b = { x: g.range(-5, 5), z: g.range(-5, 5) };
  segments.push({ a, b, box, hit: segmentHitsBox(a, b, box) });
}
write('collision.json', { circleBox, circles, segments });

// 3. Tower stability.
const towers = [];
for (let i = 0; i < 300; i++) {
  const n = 1 + g.int(6);
  const stack = [{ x: 0, w: 4, owner: '' }];
  for (let k = 0; k < n; k++) stack.push({ x: stack[stack.length - 1].x + g.range(-1.2, 1.2), w: g.range(1.4, 3.2), owner: 'a' });
  const block = { x: stack[stack.length - 1].x + g.range(-2.5, 2.5), w: g.range(1.4, 3.2), owner: 'b' };
  towers.push({ stack, block, outcome: landBlock(stack, block) });
}
write('tower.json', towers);

// 4. Kart track distance.
write('kart-track.json', Array.from({ length: 300 }, () => { const p = { x: g.range(-25, 55), z: g.range(-15, 50) }; return { p, ...trackDistance(p) }; }));

// 5. Full Last One Standing simulations with scripted, seeded inputs.
function lastOneRun(seed, n, ticks, built = null) {
  const players = Array.from({ length: n }, (_, i) => `p${i}`);
  const setup = built === null ? null : lastOneGame.parseSetup({ course: built });
  const s = setup === null ? lastOneGame.create(players, new Rng(seed)) : lastOneGame.create(players, new Rng(seed), setup);
  const start = s.players.map(p => [p.id, p.pos.x, p.pos.z, p.facing]);
  const scene = lastOneScene(lastOneGame.view(s, 'p0')).prims.length;
  const inputs = new Rng((seed ^ 0x5bd1e995) >>> 0);
  const frames = [];
  for (let t = 1; t <= ticks; t++) {
    for (const id of players) {
      const raw = { kind: 'stick', x: Math.round(inputs.range(-1, 1) * 1000) / 1000, z: Math.round(inputs.range(-1, 1) * 1000) / 1000,
        jump: inputs.next() < 0.05, action: inputs.next() < 0.05 };
      const parsed = lastOneGame.parseInput(raw);
      if (s.players.some(p => p.id === id)) lastOneGame.apply(s, id, parsed);
    }
    lastOneGame.tick(s, 0.05);
    const finished = lastOneGame.result(s).finished;
    if (t % 5 === 0 || finished) {
      frames.push({ t, time: s.time, done: s.done, tiles: [...s.tiles],
        players: s.players.map(p => ({ id: p.id, x: p.pos.x, z: p.pos.z, y: p.y, vx: p.vel.x, vz: p.vel.z, out: p.outAt })),
        event: s.event, hud: lastOneScene(lastOneGame.view(s, 'p0')).hud });
    }
    if (finished) break;
  }
  return { seed, n, ticks, frames, result: lastOneGame.result(s),
    ...(built === null ? {} : { course: built, start, view: { course: lastOneGame.view(s, 'p0').course }, scene }) };
}
write('lastone.json', [lastOneRun(7, 4, 400), lastOneRun(99, 8, 400), lastOneRun(12345, 16, 300)]);
// Last One Standing on floors a community built (D10-20-02): rounds replayed to the bit, where each runner starts, and
// what `parseLastOneFloor` takes and refuses, for the Rust door's reading of the same setups.
const square = (side, gap = () => false) => Array.from({ length: side }, (_, j) => Array.from({ length: side }, (_, i) => (gap(i, j) ? '.' : '#')).join(''));
const FLOOR_CROSS = { name: ' Crossroads ', rows: square(12, (i, j) => (i < 4 || i > 7) && (j < 4 || j > 7)) };
const FLOOR_HOLES = { name: 'Swiss', rows: square(16, (i, j) => (i * 7 + j * 3) % 5 === 0 && i > 0 && j > 0 && i < 15 && j < 15 && (i + j) % 2 === 1) };
write('lastone-built.json', [lastOneRun(5, 4, 400, FLOOR_CROSS), lastOneRun(77, 16, 300, FLOOR_HOLES), lastOneRun(8, 2, 400, { name: 'Full', rows: square(10) })]);
const lastOneFloors = [
  FLOOR_CROSS, FLOOR_HOLES, { name: 'Full', rows: square(10) }, { name: 'Wide', rows: square(20) }, { name: 'Small', rows: square(9) },
  { name: 'Big', rows: square(21) }, { name: 'Ring', rows: square(10, (i, j) => (i === 1 || i === 8 || j === 1 || j === 8) && i > 0 && j > 0 && i < 9 && j < 9) },
  { name: 'Thin', rows: square(10, (i, j) => j % 2 === 1) }, { name: 'Fifty', rows: square(10, (_, j) => j >= 5) }, { name: 'Forty-nine', rows: square(10, (i, j) => j < 5 || (j === 5 && i === 0)) },
  { name: 'Ragged', rows: [...square(10).slice(0, 9), '#########'] }, { name: 'Letters', rows: [...square(10).slice(0, 9), '#########x'] },
  { name: 'Number', rows: [...square(10).slice(0, 9), 7] }, { name: '', rows: square(10) }, { name: 'x'.repeat(40), rows: square(10) },
  { name: 'x'.repeat(41), rows: square(10) }, { name: 'Bell\u0007', rows: square(10) }, { name: 'Extra', rows: square(10), by: 'x' },
  { name: 'Text', rows: square(10).join('\n') }, 'Square', null, [], { rows: square(10) },
];
write('lastone-floors.json', lastOneFloors.map(raw => ({ raw, course: parseLastOneFloor(raw) })));

// 6. Full Hide & Seek simulations. Hiders wander on a seeded stream; seekers chase the
// nearest hider (squared distance, no hypot, so both languages pick the same target) and
// hold action, so tagging, the end conditions and the anti-wallhack view are all exercised.
function hideSeekRun(seed, n, ticks, chase = true, built = null) {
  const players = Array.from({ length: n }, (_, i) => `p${i}`);
  const setup = built === null ? null : hideSeekGame.parseSetup({ course: built });
  const s = setup === null ? hideSeekGame.create(players, new Rng(seed)) : hideSeekGame.create(players, new Rng(seed), setup);
  const start = s.players.map(p => [p.id, p.pos.x, p.pos.z]);
  const inputs = new Rng((seed ^ 0x2545f491) >>> 0);
  const q = v => Math.round(v * 1000) / 1000;
  const frames = [];
  for (let t = 1; t <= ticks; t++) {
    for (const id of players) {
      const me = s.players.find(p => p.id === id);
      let x = q(inputs.range(-1, 1)), z = q(inputs.range(-1, 1));
      const action = inputs.next() < 0.5;
      if (me.seeker && chase) {
        let best = null, bd = Infinity;
        for (const h of s.players) {
          if (h.seeker) continue;
          const dx = h.pos.x - me.pos.x, dz = h.pos.z - me.pos.z, d2 = dx * dx + dz * dz;
          if (d2 < bd) { bd = d2; best = { dx, dz }; }
        }
        if (best) { const m = Math.max(Math.abs(best.dx), Math.abs(best.dz), 1e-9); x = q(best.dx / m); z = q(best.dz / m); }
      }
      hideSeekGame.apply(s, id, hideSeekGame.parseInput({ kind: 'stick', x, z, jump: false, action }));
    }
    hideSeekGame.tick(s, 0.05);
    const finished = hideSeekGame.result(s).finished;
    if (t % 20 === 0 || finished) {
      const frame = { t, time: s.time, done: s.done, event: s.event,
        players: s.players.map(p => ({ id: p.id, seeker: p.seeker, x: p.pos.x, z: p.pos.z, vx: p.vel.x, vz: p.vel.z,
          f: p.facing, taggedAt: p.taggedAt, tags: p.tags })) };
      if (t % 100 === 0 || finished) frame.visible = Object.fromEntries(players.map(v => [v, hideSeekGame.view(s, v).players.map(p => p.id)]));
      frames.push(frame);
    }
    if (finished) break;
  }
  const view = hideSeekGame.view(s, 'p0');
  const scene = hideSeekScene(view);
  return { seed, n, ticks, chase, frames, result: hideSeekGame.result(s), view, scene: { prims: scene.prims.length, focus: scene.focus, zoom: scene.zoom, hud: scene.hud },
    ...(built === null ? {} : { course: built, start }) };
}
write('hideseek.json', [hideSeekRun(3, 3, 2800), hideSeekRun(77, 6, 2800), hideSeekRun(4242, 12, 2800), hideSeekRun(5, 4, 2800, false)]);
// Hide & Seek in mazes a community built (D10-20-02): rounds replayed to the bit, where each player starts, and what
// `parseHideSeekMaze` takes and refuses, for the Rust door's reading of the same setups.
const wall = (x, z, w, d) => ({ kind: 'wall', x, z, w, d });
const maze = (name, walls, seeker, hiders) => ({ name, pieces: [{ kind: 'seeker', ...seeker }, { kind: 'hiders', ...hiders }, ...walls] });
const MAZE_YARD = maze(' Courtyard ', [wall(8, 8, 24, 1), wall(8, 31, 24, 1), wall(8, 9, 1, 8), wall(31, 23, 1, 8), wall(14, 15, 12, 10), wall(2, 20, 4, 0.5)],
  { x: 4, z: 4 }, { x: 20, z: 36 });
const MAZE_OPEN = maze('Open field', [], { x: 20, z: 20 }, { x: 6.5, z: 33.5 });
write('hideseek-built.json', [hideSeekRun(11, 4, 2800, true, MAZE_YARD), hideSeekRun(29, 8, 2800, true, MAZE_OPEN), hideSeekRun(3, 5, 2800, false, MAZE_YARD)]);
const usualWalls = HIDESEEK_WALLS.map(w => wall(w.x, w.z, w.w, w.d));
const usual = maze('Usual', usualWalls, { x: 20, z: 10 }, { x: 20, z: 23 });
const withWalls = (walls, name = 'Usual') => maze(name, walls, { x: 20, z: 10 }, { x: 20, z: 23 });
const hideSeekMazes = [
  MAZE_YARD, MAZE_OPEN, usual,
  withWalls(Array.from({ length: 24 }, (_, i) => wall(1 + (i % 6) * 6, 30 + Math.floor(i / 6) * 2, 2, 0.5))),
  withWalls(Array.from({ length: 25 }, (_, i) => wall(1 + (i % 6) * 6, 30 + Math.floor(i / 6) * 2, 2, 0.5))),
  withWalls([wall(39, 0, 2, 2)]), withWalls([wall(0, 0, 0.4, 5)]), withWalls([wall(-1, 0, 2, 2)]),
  maze('Usual', usualWalls, { x: 0.2, z: 10 }, { x: 20, z: 23 }), maze('Usual', usualWalls, { x: 20, z: 10 }, { x: 1, z: 23 }),
  maze('Usual', usualWalls, { x: 20, z: 10 }, { x: 37.6, z: 23 }),
  withWalls([...usualWalls, wall(19, 9, 2, 2)]), withWalls([wall(20.2, 9, 1, 1)]), withWalls([wall(21.5, 23, 1, 1)]), withWalls([wall(22.46, 23, 1, 1)]),
  withWalls([wall(0, 16, 40, 1)]), withWalls([wall(0, 16, 39, 1)]), withWalls([wall(0, 16, 39.2, 1)]),
  // The same pieces in another order are the same maze; two seekers, no hiders or a piece of no kind are none.
  { name: 'Mixed', pieces: [wall(2, 20, 4, 0.5), { kind: 'hiders', x: 20, z: 23 }, wall(8, 8, 2, 1), { kind: 'seeker', x: 20, z: 10 }] },
  { name: 'Two', pieces: [{ kind: 'seeker', x: 20, z: 10 }, { kind: 'seeker', x: 21, z: 10 }, { kind: 'hiders', x: 20, z: 23 }] },
  { name: 'Alone', pieces: [{ kind: 'seeker', x: 20, z: 10 }] },
  { name: 'Odd', pieces: [{ kind: 'seeker', x: 20, z: 10 }, { kind: 'hiders', x: 20, z: 23 }, { kind: 'tree', x: 1, z: 1 }] },
  { name: 'Tall', pieces: [{ kind: 'seeker', x: 20, z: 10 }, { kind: 'hiders', x: 20, z: 23 }, { kind: 'wall', x: 1, z: 1, w: 2, d: 2, h: 3 }] },
  { name: 'Text', pieces: [{ kind: 'seeker', x: '20', z: 10 }, { kind: 'hiders', x: 20, z: 23 }] },
  { name: 'Far', pieces: [{ kind: 'seeker', x: 41, z: 10 }, { kind: 'hiders', x: 20, z: 23 }] },
  { ...usual, name: '' }, { ...usual, name: 'x'.repeat(40) }, { ...usual, name: 'x'.repeat(41) }, { ...usual, name: 'Bell\u0007' },
  { ...usual, by: 'x' }, { name: 'None', pieces: 'none' }, 'Garden', null, [], { pieces: [] },
];
write('hideseek-mazes.json', hideSeekMazes.map(raw => ({ raw, course: parseHideSeekMaze(raw) })));
// 7. Full Mini Football matches. Each player gets behind the ball (squared distances and
// max-normalised directions only, so both languages make the same choice), kicks toward the
// other goal when in reach, and on a seeded 20% of ticks moves at random instead.
function footballRun(seed, n, ticks, built = null) {
  const players = Array.from({ length: n }, (_, i) => `p${i}`);
  const setup = built === null ? null : footballGame.parseSetup({ course: built });
  const s = setup === null ? footballGame.create(players, new Rng(seed)) : footballGame.create(players, new Rng(seed), setup);
  const inputs = new Rng((seed ^ 0x68e31da4) >>> 0);
  const q = v => Math.round(v * 1000) / 1000;
  const toward = (dx, dz) => { const m = Math.max(Math.abs(dx), Math.abs(dz), 1e-9); return [q(dx / m), q(dz / m)]; };
  const reach2 = (0.6 + 0.35 + 0.45) ** 2;
  const frames = [];
  for (let t = 1; t <= ticks; t++) {
    for (const id of players) {
      const me = s.players.find(p => p.id === id);
      const attack = me.team === 0 ? 1 : -1;
      const rx = q(inputs.range(-1, 1)), rz = q(inputs.range(-1, 1));
      const wander = inputs.next() < 0.2;
      const bx = s.ball.pos.x - me.pos.x, bz = s.ball.pos.z - me.pos.z;
      let x, z, action = false;
      if (wander) { x = rx; z = rz; }
      else if (bx * bx + bz * bz <= reach2) { [x, z] = toward(attack * (s.pitch.hw + 1) - me.pos.x, -me.pos.z); action = true; }
      else [x, z] = toward(bx - attack * 0.8, bz);
      footballGame.apply(s, id, footballGame.parseInput({ kind: 'stick', x, z, jump: false, action }));
    }
    footballGame.tick(s, 0.05);
    const finished = footballGame.result(s).finished;
    if (t % 40 === 0 || finished) {
      frames.push({ t, clock: s.clock, pause: s.pause, done: s.done, event: s.event, score: [...s.score], lastTouch: s.lastTouch,
        ball: { x: s.ball.pos.x, z: s.ball.pos.z, vx: s.ball.vel.x, vz: s.ball.vel.z },
        players: s.players.map(p => ({ id: p.id, team: p.team, x: p.pos.x, z: p.pos.z, vx: p.vel.x, vz: p.vel.z, f: p.facing, cooldown: p.cooldown, goals: p.goals })),
        hud: footballScene(footballGame.view(s, 'p0')).hud });
    }
    if (finished) break;
  }
  const scene = footballScene(footballGame.view(s, 'p0'));
  return { seed, n, ticks, frames, result: footballGame.result(s), scene: { prims: scene.prims.length, focus: scene.focus, zoom: scene.zoom, hud: scene.hud },
    ...(built === null ? {} : { course: built, view: { course: footballGame.view(s, 'p0').course } }) };
}
write('football.json', [footballRun(11, 2, 5200), footballRun(23, 4, 5200), footballRun(31, 7, 5200), footballRun(8, 10, 5200)]);
// Mini Football on pitches a community built (D10-20-02): matches replayed to the bit, and what `parseFootballPitch` takes
// and refuses, for the Rust door's reading of the same setups.
const PITCH_SMALL = { name: ' Backyard ', pitch: [20, 12, 3] };
const PITCH_WIDE = { name: 'Stadium', pitch: [50, 30, 10] };
write('football-built.json', [footballRun(5, 4, 5200, PITCH_SMALL), footballRun(17, 10, 5200, PITCH_WIDE), footballRun(9, 6, 5200, { name: 'Odd', pitch: [33.5, 21.25, 7.5] })]);
const footballPitches = [
  PITCH_SMALL, PITCH_WIDE, { name: 'Usual', pitch: [30, 18, 5] }, { name: 'Short', pitch: [19.5, 18, 5] }, { name: 'Long', pitch: [50.5, 18, 5] },
  { name: 'Thin', pitch: [30, 11.9, 5] }, { name: 'Broad', pitch: [30, 31, 5] }, { name: 'Tight', pitch: [30, 18, 2.9] }, { name: 'Open', pitch: [30, 18, 10.5] },
  { name: 'Edge', pitch: [30, 12, 8] }, { name: 'Over', pitch: [30, 12, 8.5] }, { name: 'Two', pitch: [30, 18] }, { name: 'Four', pitch: [30, 18, 5, 1] },
  { name: 'Text', pitch: ['30', 18, 5] }, { name: 'Obj', pitch: { length: 30, width: 18, goal: 5 } }, { name: '', pitch: [30, 18, 5] },
  { name: 'x'.repeat(40), pitch: [30, 18, 5] }, { name: 'x'.repeat(41), pitch: [30, 18, 5] }, { name: 'Bell\u0007', pitch: [30, 18, 5] },
  { name: 'Extra', pitch: [30, 18, 5], by: 'x' }, 'Pitch', null, [], { pitch: [30, 18, 5] },
];
write('football-pitches.json', footballPitches.map(raw => ({ raw, course: parseFootballPitch(raw) })));
// 9. Full Dodgeball games. A player with a ball turns to the nearest standing opponent and
// presses action every 25th tick (a press is an edge, so it throws); without one it walks to
// the nearest free ball and presses every 4th tick (a pick-up in reach, a catch brace
// otherwise). A seeded 40% of ticks are random moves. Squared distances only. A passive run
// never presses, so it reaches the time limit.
function dodgeRun(seed, n, ticks, passive = false, built = null) {
  const players = Array.from({ length: n }, (_, i) => `p${i}`);
  const setup = built === null ? null : dodgeballGame.parseSetup({ course: built });
  const s = setup === null ? dodgeballGame.create(players, new Rng(seed)) : dodgeballGame.create(players, new Rng(seed), setup);
  const inputs = new Rng((seed ^ 0x1b873593) >>> 0);
  const q = v => Math.round(v * 1000) / 1000;
  const toward = (dx, dz) => { const m = Math.max(Math.abs(dx), Math.abs(dz), 1e-9); return [q(dx / m), q(dz / m)]; };
  const nearest = (from, items) => { let best = null, bd = Infinity; for (const it of items) { const dx = it.x - from.x, dz = it.z - from.z, d2 = dx * dx + dz * dz; if (d2 < bd) { bd = d2; best = [dx, dz]; } } return best; };
  const frames = [];
  for (let t = 1; t <= ticks; t++) {
    for (const id of players) {
      const me = s.players.find(p => p.id === id);
      const rx = q(inputs.range(-1, 1)), rz = q(inputs.range(-1, 1));
      const wander = inputs.next() < 0.4;
      let x = rx, z = rz, action = false;
      if (!wander) {
        const target = me.holding !== null
          ? nearest(me.pos, s.players.filter(p => !p.out && p.team !== me.team).map(p => p.pos))
          : nearest(me.pos, s.balls.filter(b => b.holder === null).map(b => b.pos));
        if (target) [x, z] = toward(target[0], target[1]);
        action = !passive && (me.holding !== null ? t % 25 === 0 : t % 4 === 0);
      }
      dodgeballGame.apply(s, id, dodgeballGame.parseInput({ kind: 'stick', x, z, jump: false, action }));
    }
    dodgeballGame.tick(s, 0.05);
    const finished = dodgeballGame.result(s).finished;
    if (t % (passive ? 100 : 5) === 0 || finished) {
      frames.push({ t, time: s.time, done: s.done, event: s.event,
        players: s.players.map(p => ({ id: p.id, team: p.team, x: p.pos.x, z: p.pos.z, vx: p.vel.x, vz: p.vel.z, f: p.facing,
          out: p.out, holding: p.holding, actionHeld: p.actionHeld, hits: p.hits, catching: p.catching })),
        balls: s.balls.map(b => ({ x: b.pos.x, z: b.pos.z, vx: b.vel.x, vz: b.vel.z, holder: b.holder, thrower: b.thrower, live: b.live, team: b.team })),
        hud: dodgeScene(dodgeballGame.view(s, 'p0')).hud });
    }
    if (finished) break;
  }
  const scene = dodgeScene(dodgeballGame.view(s, 'p0'));
  return { seed, n, ticks, passive, frames, result: dodgeballGame.result(s), scene: { prims: scene.prims.length, focus: scene.focus, zoom: scene.zoom, hud: scene.hud },
    ...(built === null ? {} : { course: built, view: { court: dodgeballGame.view(s, 'p0').court } }) };
}
write('dodgeball.json', [dodgeRun(5, 2, 3200), dodgeRun(17, 6, 3200), dodgeRun(29, 12, 3200), dodgeRun(41, 8, 3200), dodgeRun(53, 4, 3200, true)]);
// Dodgeball Arena on courts a community built (D10-20-02): games replayed to the bit, and what `parseDodgeCourt` takes
// and refuses, for the Rust door's reading of the same setups.
const COURT_SMALL = { name: ' Gym ', court: [16, 12, 1] };
const COURT_BIG = { name: 'Hall', court: [40, 24, 9] };
write('dodgeball-built.json', [dodgeRun(7, 4, 3200, false, COURT_SMALL), dodgeRun(19, 12, 3200, false, COURT_BIG), dodgeRun(3, 6, 3200, false, { name: 'Odd', court: [27.5, 15.25, 4] })]);
const dodgeCourts = [
  COURT_SMALL, COURT_BIG, { name: 'Usual', court: [24, 12, 5] }, { name: 'Short', court: [15.5, 12, 5] }, { name: 'Long', court: [40.5, 12, 5] },
  { name: 'Thin', court: [24, 11.9, 5] }, { name: 'Broad', court: [24, 24.5, 5] }, { name: 'None', court: [24, 12, 0] }, { name: 'Ten', court: [24, 24, 10] },
  { name: 'Half', court: [24, 12, 2.5] }, { name: 'Crowded', court: [24, 12, 6] }, { name: 'Fits', court: [24, 15.4, 7] }, { name: 'Packed', court: [24, 15.2, 7] }, { name: 'Two', court: [24, 12] },
  { name: 'Four', court: [24, 12, 5, 1] }, { name: 'Text', court: ['24', 12, 5] }, { name: 'Obj', court: { length: 24, width: 12, balls: 5 } },
  { name: '', court: [24, 12, 5] }, { name: 'x'.repeat(40), court: [24, 12, 5] }, { name: 'x'.repeat(41), court: [24, 12, 5] },
  { name: 'Bell\u0007', court: [24, 12, 5] }, { name: 'Extra', court: [24, 12, 5], by: 'x' }, 'Court', null, [], { court: [24, 12, 5] },
];
write('dodgeball-courts.json', dodgeCourts.map(raw => ({ raw, course: parseDodgeCourt(raw) })));

// 10. Escape Room. Solving it takes a plan, so this section records every input it applies
// (sticks only when they change) and Rust replays the log: the vectors pin the game, not the
// plan. p0 reads the notes and the painting and works the code and lever pattern out of its
// own private clues; p1 tries the keypad with no code, a wrong code and again during the
// cooldown, then both hold the pressure plates. Others wander and examine from afar.
function escapeRun(seed, n, ticks, solve = true) {
  const players = Array.from({ length: n }, (_, i) => `p${i}`);
  const s = escapeGame.create(players, new Rng(seed));
  const wander = new Rng((seed ^ 0x7f4a7c15) >>> 0);
  const q = v => Math.round(v * 1000) / 1000 + 0; // no -0: JSON cannot carry it
  const log = [], frames = [], last = {};
  const close = (p, at, r) => Math.hypot(p.pos.x - at.x, p.pos.z - at.z) <= r;
  const steerTo = (p, x, z) => {
    const here = p.pos.x < 15 ? 0 : 1, there = x < 15 ? 0 : 1;
    let tx = x, tz = z;
    if (here !== there) [tx, tz] = Math.abs(p.pos.z - 6) <= 0.5 ? [there === 1 ? 17.5 : 12.5, 6] : [here === 0 ? 13 : 17, 6];
    else if (x > 30 && p.pos.x < 29.5 && Math.abs(p.pos.z - 6) > 0.5) [tx, tz] = [29, 6];
    const dx = tx - p.pos.x, dz = tz - p.pos.z, m = Math.max(Math.abs(dx), Math.abs(dz));
    return m < 0.15 ? [0, 0] : [q(dx / m), q(dz / m)];
  };
  const act = (t, p, target, code) => {
    let error = null;
    try { escapeGame.apply(s, p.id, escapeGame.parseInput({ kind: 'interact', target, code })); } catch (e) { error = e.message; }
    log.push({ t, id: p.id, target, code, error });
  };
  const reading = ['note-1', 'note-2', 'note-3', 'painting'];
  let tester = 0, wrong = s.code === '000' ? '111' : '000';
  for (let t = 1; t <= ticks; t++) {
    for (const id of players) {
      const p = s.players.find(x => x.id === id);
      let stick = [0, 0];
      if (s.exitOpen && solve) stick = steerTo(p, 32, 6);
      else if (id === 'p0' && solve) {
        const view = escapeGame.view(s, id);
        if (reading.length) {
          const at = INTERACTABLES[reading[0]];
          if (close(p, at, 1.5)) act(t, p, reading.shift(), null); else stick = steerTo(p, at.x, at.z);
        } else if (!s.innerOpen) {
          const at = INTERACTABLES.keypad;
          const code = view.clues.filter(c => c.startsWith('Note')).map(c => c.at(-1)).join('');
          if (close(p, at, 1.5)) { if (t % 10 === 0) act(t, p, 'keypad', code); } else stick = steerTo(p, at.x, at.z);
        } else {
          const want = view.clues.find(c => c.startsWith('Painting')).slice('Painting: levers '.length).split(' · ').map(w => w === 'UP');
          const i = view.levers.findIndex((l, k) => l !== want[k]);
          if (i >= 0) { const at = INTERACTABLES[`lever-${i + 1}`]; if (close(p, at, 1.5)) act(t, p, `lever-${i + 1}`, null); else stick = steerTo(p, at.x, at.z); }
          else stick = steerTo(p, 28, 10);
        }
      } else if (id === 'p1' && solve) {
        const at = INTERACTABLES.keypad;
        if (tester < 3) {
          if (close(p, at, 1.5)) { act(t, p, 'keypad', tester === 0 ? null : wrong); tester++; } else stick = steerTo(p, at.x, at.z);
        } else if (s.innerOpen) stick = steerTo(p, 19, 10);
      } else {
        if (t % 20 === 1) last[`w${id}`] = [q(wander.range(-1, 1)), q(wander.range(-1, 1))];
        stick = last[`w${id}`];
        if (t % 200 === 0) act(t, p, 'painting', null);
      }
      if (!last[id] || last[id][0] !== stick[0] || last[id][1] !== stick[1]) {
        escapeGame.apply(s, id, escapeGame.parseInput({ kind: 'stick', x: stick[0], z: stick[1], jump: false, action: false }));
        log.push({ t, id, x: stick[0], z: stick[1] });
        last[id] = stick;
      }
    }
    escapeGame.tick(s, 0.05);
    const finished = escapeGame.result(s).finished;
    if (t % (solve ? 20 : 400) === 0 || finished) {
      frames.push({ t, time: s.time, cooldown: s.cooldown, innerOpen: s.innerOpen, exitOpen: s.exitOpen, levers: [...s.levers],
        attempts: s.attempts, escaped: s.escaped, done: s.done, event: s.event,
        players: s.players.map(p => ({ id: p.id, x: p.pos.x, z: p.pos.z, vx: p.vel.x, vz: p.vel.z, f: p.facing })),
        clues: Object.fromEntries(players.map(v => [v, escapeGame.view(s, v).clues])),
        plates: escapeGame.view(s, 'p0').plates, hud: escapeScene(escapeGame.view(s, 'p0')).hud });
    }
    if (finished) break;
  }
  const scene = escapeScene(escapeGame.view(s, 'p0'));
  return { seed, n, ticks, solve, code: s.code, pattern: s.pattern, log, frames, result: escapeGame.result(s),
    scene: { prims: scene.prims.length, focus: scene.focus, zoom: scene.zoom, hud: scene.hud } };
}
const near = new Rng(31337);
write('escape.json', { runs: [escapeRun(1, 2, 9000), escapeRun(9, 4, 9000), escapeRun(21, 3, 12100, false)],
  nearest: Array.from({ length: 300 }, () => { const x = near.range(-1, 31), z = near.range(-1, 13); return { x, z, id: nearestInteractable(x, z) }; }) });

// 11. Mini Golf, replayed from TypeScript's input log. The player whose turn it is aims at
// the cup with seeded noise (walls make some holes need several shots, and the stroke limit
// is reached too); out-of-turn shots and shots while a ball rolls are tried and refused; in
// one round a player leaves mid-game.
function golfRun(seed, n, ticks, leave = null, course = null) {
  const players = Array.from({ length: n }, (_, i) => `p${i}`);
  const setup = course === null ? null : golfGame.parseSetup({ course });
  if (course !== null && setup === null) throw new Error('the course of the vectors must be one that can be played');
  const s = setup === null ? golfGame.create(players, new Rng(seed)) : golfGame.create(players, new Rng(seed), setup);
  const aim = new Rng((seed ^ 0x3c6ef372) >>> 0);
  const r6 = v => Math.round(v * 1e6) / 1e6;
  const log = [], frames = [];
  const shoot = (t, id, angle, power) => {
    let error = null;
    try { golfGame.apply(s, id, golfGame.parseInput({ kind: 'shot', angle, power })); } catch (e) { error = e.message; }
    log.push({ t, id, angle, power, error });
  };
  for (let t = 1; t <= ticks; t++) {
    if (leave && t === leave.t) { golfGame.remove(s, leave.id); log.push({ t, remove: leave.id }); }
    const turn = s.order[s.turn];
    if (!s.done && !s.moving && turn && t % 3 === 0) {
      const b = s.balls.get(turn), cup = s.holes[s.hole].cup;
      const dx = cup.x - b.pos.x, dz = cup.z - b.pos.z;
      shoot(t, turn, r6(Math.atan2(dz, dx) + aim.range(-0.3, 0.3)), r6(Math.min(1, Math.max(0.05, Math.hypot(dx, dz) / 22 + aim.range(-0.05, 0.1)))));
    }
    if (!s.done && t % 97 === 0) { const other = s.order.find(id => id !== s.order[s.turn]); if (other) shoot(t, other, 0.5, 0.5); }
    if (!s.done && s.moving && t % 53 === 0) shoot(t, s.moving, 1, 0.3);
    golfGame.tick(s, 0.05);
    const finished = golfGame.result(s).finished;
    if (t % 50 === 0 || finished) {
      frames.push({ t, hole: s.hole, order: [...s.order], turn: s.turn, moving: s.moving, done: s.done, event: s.lastEvent,
        balls: [...s.balls.values()].map(b => ({ id: b.id, x: b.pos.x, z: b.pos.z, vx: b.vel.x, vz: b.vel.z, holed: b.holed, strokes: [...b.strokes] })),
        hud: golfScene(golfGame.view(s, 'p0')).hud, focus: golfScene(golfGame.view(s, 'p0')).focus });
    }
    if (finished) break;
  }
  const scene = golfScene(golfGame.view(s, 'p0'));
  return { seed, n, ticks, log, frames, result: golfGame.result(s), scene: { prims: scene.prims.length, focus: scene.focus, zoom: scene.zoom, hud: scene.hud },
    ...(course === null ? {} : { course, view: golfGame.view(s, 'p0') }) };
}
// A community's course (D10-20-02): a dog-leg between walls with a slope, and a short hole with a pull across it.
const DRAWN = {
  name: ' Harbour Nine ',
  holes: [
    { name: 'Dog Leg', w: 18, d: 14, par: 3, tee: { x: 2, z: 2 }, cup: { x: 15, z: 12 },
      walls: [{ x: 0, z: 6, w: 12, d: 1 }, { x: 13, z: 0, w: 0.5, d: 4 }], slopes: [{ x: 12, z: 7, w: 6, d: 5, ax: -0.8, az: 1.2 }] },
    { name: 'Crosswind', w: 12, d: 9, par: 2, tee: { x: 1.5, z: 4.5 }, cup: { x: 10.5, z: 4.5 },
      walls: [{ x: 5.5, z: 0, w: 1, d: 3 }], slopes: [{ x: 3, z: 0, w: 4, d: 9, ax: 0, az: 1.6 }] },
  ],
};
write('golf.json', [golfRun(2, 2, 30000), golfRun(13, 4, 30000), golfRun(27, 3, 30000, { t: 1500, id: 'p2' }), golfRun(5, 3, 30000, null, DRAWN)]);
// What `parseCourse` takes and refuses, for the Rust door's reading of the same setups.
const hole0 = DRAWN.holes[0];
const variant = (change) => ({ name: 'Test', holes: [{ ...structuredClone(hole0), ...change }] });
const courses = [
  DRAWN,
  variant({}),
  { name: 'Nine', holes: Array.from({ length: 9 }, () => structuredClone(hole0)) },
  { name: 'Ten', holes: Array.from({ length: 10 }, () => structuredClone(hole0)) },
  { name: '', holes: [structuredClone(hole0)] },
  { name: '   ', holes: [structuredClone(hole0)] },
  { name: 'x'.repeat(40), holes: [structuredClone(hole0)] },
  { name: 'x'.repeat(41), holes: [structuredClone(hole0)] },
  { name: 'Bell\u0007', holes: [structuredClone(hole0)] },
  { name: 'None', holes: [] },
  { name: 'Extra', holes: [structuredClone(hole0)], author: 'x' },
  variant({ extra: 1 }),
  variant({ w: 7.9 }), variant({ w: 40 }), variant({ d: 40.1 }),
  variant({ par: 0 }), variant({ par: 6 }), variant({ par: 7 }), variant({ par: 2.5 }), variant({ par: '3' }),
  variant({ tee: { x: 0.5, z: 2 } }), variant({ tee: { x: 2, z: 2, y: 0 } }), variant({ cup: { x: 17.5, z: 12 } }),
  variant({ cup: { x: 4, z: 3 } }), variant({ cup: { x: 2, z: 5 } }),
  // The cup walled off from the tee.
  variant({ walls: [{ x: 0, z: 6, w: 18, d: 1 }] }),
  // A wall on the tee, a wall in the cup.
  variant({ walls: [{ x: 1.5, z: 1.5, w: 1, d: 1 }] }), variant({ walls: [{ x: 14.5, z: 11.5, w: 1, d: 1 }] }),
  variant({ walls: [{ x: 0, z: 6, w: 0.2, d: 1 }] }), variant({ walls: [{ x: 17, z: 6, w: 2, d: 1 }] }),
  variant({ walls: [{ x: -1, z: 6, w: 2, d: 1 }] }), variant({ walls: [{ x: 0, z: 6, w: 2, d: 1, h: 1 }] }),
  variant({ walls: Array.from({ length: 24 }, (_, i) => ({ x: 5 + (i % 6) * 0.5, z: 9 + Math.floor(i / 6) * 0.5, w: 0.3, d: 0.3 })) }),
  variant({ walls: Array.from({ length: 25 }, (_, i) => ({ x: 5 + (i % 6) * 0.5, z: 9 + Math.floor(i / 6) * 0.5, w: 0.3, d: 0.3 })) }),
  variant({ slopes: [{ x: 1, z: 1, w: 3, d: 3, ax: 4, az: -4 }] }), variant({ slopes: [{ x: 1, z: 1, w: 3, d: 3, ax: 4.1, az: 0 }] }),
  variant({ slopes: [{ x: 1, z: 1, w: 3, d: 3, ax: 0 }] }),
  variant({ slopes: Array.from({ length: 9 }, () => ({ x: 1, z: 1, w: 1, d: 1, ax: 0, az: 0 })) }),
  'Harbour', null, [], { holes: [] },
];
write('golf-courses.json', courses.map(raw => ({ raw, course: parseCourse(raw) })));

// 12. Parkour Party, replayed from TypeScript's input log. Each runner heads for the centre
// of the platform after the one it last stood on and presses jump every 10th tick while
// grounded; a seeded 10% of ticks are random. Falls, respawns, checkpoints, moving platforms
// all happen; aim is coarse (quarter steps) to keep the log short. Nobody this simple reaches
// the finish, so one round puts a runner on the finish platform (a logged state change that
// Rust applies too) to cover the podium, the grace period and the ranking.
function parkourRun(seed, n, ticks, lift = null, built = null) {
  const players = Array.from({ length: n }, (_, i) => `p${i}`);
  const setup = built === null ? null : parkourGame.parseSetup({ course: built });
  if (built !== null && setup === null) throw new Error('the course of the vectors must be one that can be run');
  const s = setup === null ? parkourGame.create(players, new Rng(seed)) : parkourGame.create(players, new Rng(seed), setup);
  const COURSE = s.platforms;
  const noise = new Rng((seed ^ 0x6a09e667) >>> 0);
  // `+ 0` turns -0 into 0: JSON cannot carry -0, and its sign reaches atan2 (facing).
  const q = v => Math.round(v * 4) / 4 + 0;
  const log = [], frames = [], last = {}, reached = {};
  for (let t = 1; t <= ticks; t++) {
    if (lift && t === lift.t) {
      const r = s.runners.find(x => x.id === lift.id), fin = COURSE.length - 1, p = COURSE[fin];
      r.pos = { x: p.x + p.w / 2, z: p.z + p.d / 2 }; r.y = p.top; r.vy = 0; r.vel = { x: 0, z: 0 }; r.ground = fin;
      log.push([t, lift.id, 'lift']);
    }
    for (const id of players) {
      const r = s.runners.find(x => x.id === id);
      if (!r) continue;
      if (r.ground !== null) reached[id] = Math.max(reached[id] ?? 0, r.ground);
      const next = COURSE[Math.min((reached[id] ?? 0) + 1, COURSE.length - 1)];
      const o = platformOffset(next, s.time);
      const dx = next.x + o.x + next.w / 2 - r.pos.x, dz = next.z + o.z + next.d / 2 - r.pos.z;
      const m = Math.max(Math.abs(dx), Math.abs(dz), 1e-9);
      let x = q(dx / m), z = q(dz / m), jump = r.ground !== null && t % 10 === 0;
      if (noise.next() < 0.1) { x = q(noise.range(-1, 1)); z = q(noise.range(-1, 1)); jump = noise.next() < 0.5; }
      const key = `${x},${z},${jump}`;
      if (last[id] !== key) {
        parkourGame.apply(s, id, parkourGame.parseInput({ kind: 'stick', x, z, jump, action: false }));
        log.push([t, id, x, z, jump ? 1 : 0]);
        last[id] = key;
      }
    }
    parkourGame.tick(s, 0.05);
    const finished = parkourGame.result(s).finished;
    if (t % 80 === 0 || finished) {
      frames.push({ t, time: s.time, done: s.done, podium: [...s.podium], firstFinish: s.firstFinish,
        runners: s.runners.map(r => ({ id: r.id, x: r.pos.x, z: r.pos.z, y: r.y, vy: r.vy, vx: r.vel.x, vz: r.vel.z, ground: r.ground,
          checkpoint: r.checkpoint, f: r.facing, finished: r.finished, falls: r.falls, jumpHeld: r.jumpHeld })),
        ranking: Object.keys(parkourGame.result(s).scores), hud: parkourScene(parkourGame.view(s, 'p0')).hud });
    }
    if (finished) break;
  }
  const scene = parkourScene(parkourGame.view(s, 'p0'));
  return { seed, n, ticks, log, frames, result: parkourGame.result(s), scene: { prims: scene.prims.length, focus: scene.focus, zoom: scene.zoom, hud: scene.hud },
    ...(built === null ? {} : { course: built, view: parkourGame.view(s, 'p0') }) };
}
// A community's course (D10-20-02): stairs, a platform that slides across a gap, a drop and a finish up a step.
const plat = (x, z, w, d, top, kind = 'plain', move = null) => ({ x, z, w, d, top, move, kind });
const BUILT = {
  name: ' Rooftops ',
  platforms: [
    plat(-4, -4, 8, 8, 0, 'checkpoint'),
    plat(6, -2, 3, 4, 1), plat(11, -2, 3, 4, 2.2),
    plat(17, -1.5, 3, 3, 2.2, 'plain', { axis: 'x', amp: 2, period: 5 }),
    plat(26, -3, 6, 6, 1.5, 'checkpoint'),
    plat(34, -1, 3, 3, 0.5, 'plain', { axis: 'z', amp: 3, period: 3.5 }),
    plat(40, -4, 8, 8, 1.8, 'finish'),
  ],
};
write('parkour.json', [parkourRun(3, 2, 5000), parkourRun(19, 5, 2000), parkourRun(44, 9, 5000, { t: 600, id: 'p3' }), parkourRun(8, 4, 4000, { t: 900, id: 'p1' }, BUILT)]);
// What `parseParkourCourse` takes and refuses, for the Rust door's reading of the same setups.
const built = (change, at = 1) => { const c = structuredClone(BUILT); c.platforms[at] = { ...c.platforms[at], ...change }; return c; };
const parkourCourses = [
  BUILT, built({}),
  { name: 'Usual', platforms: COURSE.map(p => plat(p.x, p.z, p.w, p.d, p.top, p.finish ? 'finish' : p.checkpoint ? 'checkpoint' : 'plain', p.move ? { ...p.move } : null)) },
  { ...structuredClone(BUILT), name: '' }, { ...structuredClone(BUILT), name: 'x'.repeat(40) }, { ...structuredClone(BUILT), name: 'x'.repeat(41) },
  { ...structuredClone(BUILT), name: 'Bell\u0007' }, { ...structuredClone(BUILT), author: 'x' },
  { name: 'Short', platforms: [plat(-4, -4, 8, 8, 0, 'checkpoint')] },
  { name: 'Forty', platforms: [plat(-4, -4, 8, 8, 0, 'checkpoint'), ...Array.from({ length: 38 }, (_, i) => plat(5 + i * 5, -2, 3, 4, 0)), plat(195, -2, 3, 4, 0, 'finish')] },
  { name: 'Many', platforms: [plat(-4, -4, 8, 8, 0, 'checkpoint'), ...Array.from({ length: 39 }, (_, i) => plat(5 + i * 5, -2, 3, 4, 0)), plat(200, -2, 3, 4, 0, 'finish')] },
  built({ kind: 'plain' }, 0), built({ move: { axis: 'x', amp: 1, period: 3 } }, 0), built({ kind: 'plain' }, 6),
  built({ x: 60 }, 6), built({ top: 4 }, 6), built({ top: 3.8 }, 2), built({ top: 3.9 }, 2),
  built({ w: 0.9 }), built({ w: 24 }), built({ d: 24.1 }), built({ x: -40.1 }), built({ x: 237 }), built({ x: 238 }), built({ z: 80 }),
  built({ top: -4 }), built({ top: -4.1 }), built({ top: 24.1 }), built({ kind: 'lava' }), built({ kind: 'Plain' }),
  built({ move: { axis: 'y', amp: 1, period: 3 } }), built({ move: { axis: 'x', amp: 0.4, period: 3 } }), built({ move: { axis: 'x', amp: 6.1, period: 3 } }),
  built({ move: { axis: 'x', amp: 1, period: 1.9 } }), built({ move: { axis: 'x', amp: 1, period: 12.1 } }), built({ move: { axis: 'x', amp: 1 } }),
  built({ move: { axis: 'x', amp: 1, period: 3, phase: 1 } }), built({ move: 'x' }), built({ colour: 'red' }), built({ top: '1' }),
  'Rooftops', null, [], { platforms: [] },
];
write('parkour-courses.json', parkourCourses.map(raw => ({ raw, course: parseParkourCourse(raw) })));

// 13. 8-Ball Pool, replayed from TypeScript's input log. When the balls are still, the shooter
// (with ball in hand, after a placement attempt that may be illegal) aims at a live ball of its
// group, or any ball on an open table, the eight once its group is cleared, with seeded noise in
// angle and power. Seeded rejected inputs: the other player shooting (wrong_turn), shooting while
// balls roll (ball_in_motion), placing without ball in hand. One round ends with a player leaving.
function poolRun(seed, ticks, leaveAt = null) {
  const s = poolGame.create(['p0', 'p1'], new Rng(seed));
  const noise = new Rng((seed ^ 0x3c6ef372) >>> 0);
  const q = v => Math.round(v * 1000) / 1000 + 0; // no -0: JSON cannot carry it
  const groupOf = n => n === 0 ? 'cue' : n === 8 ? 'eight' : n < 8 ? 'solids' : 'stripes';
  const log = [], frames = [];
  const tryInput = (t, id, raw) => {
    const input = poolGame.parseInput(raw);
    if (!input) throw new Error(`generator made an invalid input ${JSON.stringify(raw)}`);
    let err = null;
    try { poolGame.apply(s, id, input); } catch (e) { err = e.message; }
    log.push(raw.kind === 'shot' ? [t, id, 'shot', raw.angle, raw.power, err] : [t, id, 'place', raw.x, raw.z, err]);
    return err;
  };
  const snap = t => {
    const r = poolGame.result(s);
    frames.push({ t, turn: s.turn, moving: s.moving, ballInHand: s.ballInHand, breakShot: s.breakShot, done: s.done,
      winner: s.winner, event: s.event, groups: { ...s.groups }, firstContact: s.firstContact, railAfterContact: s.railAfterContact,
      potted: [...s.pottedThisShot],
      balls: s.balls.map(b => [b.n, b.pos.x, b.pos.z, b.vel.x, b.vel.z, b.potted ? 1 : 0]),
      scores: s.players.map(p => r.scores[p]), hud: poolScene(poolGame.view(s, 'p0')).hud });
  };
  for (let t = 1; t <= ticks && !s.done; t++) {
    if (leaveAt !== null && t === leaveAt) { poolGame.remove(s, 'p1'); log.push([t, 'p1', 'leave', 0, 0, null]); snap(t); break; }
    const me = s.players[s.turn], other = s.players[1 - s.turn];
    if (s.moving) {
      if (noise.next() < 0.01) tryInput(t, me, { kind: 'shot', angle: q(noise.range(-3, 3)), power: 0.5 });
    } else {
      if (noise.next() < 0.1) tryInput(t, other, { kind: 'shot', angle: 0.25, power: 0.5 });
      if (!s.ballInHand && noise.next() < 0.05) tryInput(t, me, { kind: 'place', x: 5, z: 5 });
      if (s.ballInHand) {
        for (let k = 0; k < 6; k++) {
          const raw = { kind: 'place', x: q(noise.range(0, TABLE.w)), z: q(noise.range(0, TABLE.d)) };
          if (tryInput(t, me, raw) === null) break;
        }
      }
      const cue = s.balls[0], mine = s.groups[me];
      const left = mine ? s.balls.filter(b => !b.potted && groupOf(b.n) === mine) : [];
      const targets = s.balls.filter(b => !b.potted && b.n !== 0 && (mine ? (left.length ? groupOf(b.n) === mine : b.n === 8) : b.n !== 8));
      const aim = targets.length ? targets[noise.int(targets.length)] : s.balls.find(b => b.n === 8);
      const angle = q(Math.atan2(aim.pos.z - cue.pos.z, aim.pos.x - cue.pos.x) + noise.range(-0.08, 0.08));
      const power = s.breakShot ? 1 : q(noise.range(0.25, 1));
      if (tryInput(t, me, { kind: 'shot', angle, power }) !== null) throw new Error('policy shot rejected');
    }
    const wasMoving = s.moving;
    poolGame.tick(s, 0.05);
    if ((wasMoving && !s.moving) || t % 200 === 0 || s.done) snap(t);
  }
  const scene = poolScene(poolGame.view(s, 'p0'));
  return { seed, ticks, leaveAt, players: [...s.players], log, frames, result: poolGame.result(s),
    scene: { prims: scene.prims.length, focus: scene.focus, zoom: scene.zoom, hud: scene.hud } };
}
write('pool.json', [poolRun(1, 40000), poolRun(8, 40000), poolRun(21, 40000), poolRun(34, 40000, 300)]);

// 15. Tower Chaos, full game, replayed from TypeScript's input log. On its turn a player drops
// once the crane is within a seeded tolerance of the top block (tight players build, sloppy ones
// miss or topple); a seeded few stall into the 8 s auto-drop. Rejected drops are logged with
// their codes (wrong_turn, block_in_motion). One round has a player leave mid-game.
function towerRun(seed, n, ticks, leave = null, skills = [0.05, 0.25, 0.6, 1.2], tallAt = null) {
  const players = Array.from({ length: n }, (_, i) => `p${i}`);
  const s = towerGame.create(players, new Rng(seed));
  const noise = new Rng((seed ^ 0x510e527f) >>> 0);
  const skill = Object.fromEntries(players.map((p, i) => [p, skills[i % skills.length]]));
  const log = [], frames = [];
  const tryDrop = (t, id) => {
    let err = null;
    try { towerGame.apply(s, id, towerGame.parseInput({ kind: 'drop' })); } catch (e) { err = e.message; }
    log.push([t, id, 'drop', err]);
  };
  const snap = t => {
    const f = s.falling;
    frames.push({ t, time: s.time, turn: s.turn, turnTime: s.turnTime, nextWidth: s.nextWidth, event: s.event, done: s.done,
      crane: craneX(s), falling: f ? [f.x, f.w, f.y, f.vy, f.owner] : null,
      lives: s.order.map(p => s.lives[p]), placed: s.order.map(p => s.placed[p]),
      stack: s.stack.map(b => [b.x, b.w, b.owner]), hud: towerScene(towerGame.view(s, 'p0')).hud,
      ranking: Object.keys(towerGame.result(s).scores) });
  };
  let stall = null;
  for (let t = 1; t <= ticks && !s.done; t++) {
    if (leave && t === leave.t) { towerGame.remove(s, leave.id); log.push([t, leave.id, 'leave', null]); snap(t); }
    // A 29-block centred tower (logged; Rust builds the same) so the next good drop wins by height.
    if (tallAt !== null && t >= tallAt && !s.falling && s.stack.length < 30 && !log.some(l => l[2] === 'tall')) {
      s.stack = [s.stack[0], ...Array.from({ length: 29 }, () => ({ x: 0, w: 2, owner: s.order[0] }))];
      log.push([t, s.order[0], 'tall', null]);
    }
    const me = s.order[s.turn];
    if (noise.next() < 0.02) tryDrop(t, s.order[(s.turn + 1) % s.order.length]);
    if (s.falling && noise.next() < 0.05) tryDrop(t, me);
    if (!s.falling && s.lives[me] > 0) {
      if (s.turnTime === 0) stall = noise.next() < 0.1;
      const top = s.stack[s.stack.length - 1];
      if (!stall && s.turnTime > 0.3 && Math.abs(craneX(s) - top.x) < skill[me]) tryDrop(t, me);
    }
    const wasFalling = s.falling !== null;
    towerGame.tick(s, 0.05);
    if ((wasFalling && s.falling === null) || t % 40 === 0 || s.done) snap(t);
  }
  const scene = towerScene(towerGame.view(s, 'p0'));
  return { seed, n, ticks, leave, order: [...s.order], log, frames, result: towerGame.result(s),
    scene: { prims: scene.prims.length, focus: scene.focus, zoom: scene.zoom, hud: scene.hud } };
}
write('tower-game.json', [towerRun(4, 2, 20000), towerRun(15, 4, 20000), towerRun(29, 8, 20000, { t: 700, id: 'p2' }), towerRun(52, 3, 20000), towerRun(77, 2, 20000, null, [0.5], 300)]);

// 16. Mini Kart Racing, full race, replayed from TypeScript's input log. Each driver steers for
// the checkpoint after its next one once close, throttles, brakes and drifts (action) into sharp
// turns, with seeded noise; inputs are quantised to eighths and logged when they change. Rounds
// cover the countdown, barrier hits, kart collisions, three laps and the finishing order, a
// driver who idles so the 30 s grace ends the race, and a driver leaving mid-race.
function kartRun(seed, n, ticks, opts = {}, built = null) {
  const players = Array.from({ length: n }, (_, i) => `p${i}`);
  const setup = built === null ? null : kartGame.parseSetup({ course: built });
  const s = setup === null ? kartGame.create(players, new Rng(seed)) : kartGame.create(players, new Rng(seed), setup);
  const track = s.track;
  const start = s.karts.map(k => [k.id, k.pos.x, k.pos.z, k.heading]);
  const grid = s.karts.map(k => k.id);
  const noise = new Rng((seed ^ 0x9b05688c) >>> 0);
  const q = v => Math.round(Math.max(-1, Math.min(1, v)) * 8) / 8 + 0; // no -0: JSON cannot carry it
  const log = [], frames = [], last = {};
  const snap = t => {
    const v = kartGame.view(s, 'p0');
    frames.push({ t, time: s.time, done: s.done, finishOrder: [...s.finishOrder], firstFinish: s.firstFinish,
      karts: s.karts.map(k => [k.id, k.pos.x, k.pos.z, k.vel.x, k.vel.z, k.heading, k.lap, k.next, k.finished]),
      viewRanking: v.ranking, ranking: Object.keys(kartGame.result(s).scores), hud: kartScene(v).hud });
  };
  for (let t = 1; t <= ticks && !s.done; t++) {
    if (opts.leave && t === opts.leave.t) { kartGame.remove(s, opts.leave.id); log.push([t, opts.leave.id, 'leave', 0, 0, 0]); }
    for (const k of s.karts) {
      if (k.id === opts.idle) continue;
      const near = Math.hypot(track[k.next].x - k.pos.x, track[k.next].z - k.pos.z) < 9;
      const target = track[near ? (k.next + 1) % track.length : k.next];
      let diff = Math.atan2(target.z - k.pos.z, target.x - k.pos.x) - k.heading;
      while (diff > Math.PI) diff -= 2 * Math.PI;
      while (diff < -Math.PI) diff += 2 * Math.PI;
      let x = q(diff * 1.5), z = Math.abs(diff) > 1.4 ? q(0.5) : -1, action = Math.abs(diff) > 0.7;
      if (noise.next() < 0.08) { x = q(noise.range(-1, 1)); z = q(noise.range(-1, 0.3)); action = noise.next() < 0.3; }
      const key = `${x},${z},${action}`;
      if (last[k.id] !== key) {
        kartGame.apply(s, k.id, kartGame.parseInput({ kind: 'stick', x, z, jump: false, action }));
        log.push([t, k.id, 'stick', x, z, action ? 1 : 0]);
        last[k.id] = key;
      }
    }
    kartGame.tick(s, 0.05);
    const finishedBefore = frames.length ? frames[frames.length - 1].finishOrder.length : 0;
    if (t % 40 === 0 || s.done || s.finishOrder.length !== finishedBefore || (opts.leave && t === opts.leave.t)) snap(t);
  }
  const scene = kartScene(kartGame.view(s, 'p0'));
  return { seed, n, ticks, opts, grid, log, frames, result: kartGame.result(s),
    scene: { prims: scene.prims.length, focus: scene.focus, zoom: scene.zoom, hud: scene.hud, rot: scene.prims.slice(0, 24).map(p => p.r ?? 0) },
    ...(built === null ? {} : { course: built, view: kartGame.view(s, 'p0'), start }) };
}
write('kart-race.json', [kartRun(6, 2, 7000), kartRun(23, 5, 7000, { idle: 'p3' }), kartRun(41, 8, 7000, { leave: { t: 500, id: 'p5' } })]);
// Mini Kart Racing on tracks a community built (D10-20-02): a race replayed to the bit, and what `parseKartTrack` takes
// and refuses, for the Rust door's reading of the same setups.
const TRACK_BUILT = { name: ' Harbour Square ', points: [
  { x: 0, z: 0 }, { x: 44, z: -6 }, { x: 60, z: 18 }, { x: 42, z: 46 }, { x: 10, z: 50 }, { x: -12, z: 30 },
] };
const startRace = (points) => kartRun(12, 8, 1, {}, { name: 'Grid', points }).start;
write('kart-built.json', { races: [kartRun(9, 4, 7000, { leave: { t: 700, id: 'p2' } }, TRACK_BUILT), kartRun(31, 2, 7000, {}, { name: 'Usual', points: TRACK.map(p => ({ ...p })) })],
  grids: [startRace(TRACK_BUILT.points), startRace([{ x: 0, z: 0 }, { x: 30, z: 20 }, { x: 0, z: 40 }, { x: -30, z: 20 }])] });
const pts = (...p) => ({ name: 'Made', points: p.map(([x, z]) => ({ x, z })) });
const kartTracks = [
  TRACK_BUILT, { name: 'Usual', points: TRACK.map(p => ({ ...p })) }, pts([0, 0], [40, 0], [40, 30], [0, 30]),
  pts([0, 0], [40, 0], [20, 30]), pts([0, 0], [5, 0], [5, 30], [0, 30]), pts([0, 0], [8, 0], [8, 30], [0, 30]),
  pts([0, 0], [100, 0], [100, 30], [0, 30]), pts([0, 0], [80, 0], [80, 30], [0, 30]), pts([0, 0], [40, 0], [40, 30], [0, 30], [-10, 6]),
  pts([0, 0], [40, 0], [40, 30], [0, 30], [-12, 5]), pts([0, 0], [40, 0], [10, 12], [0, 40], [-20, 20]),
  pts([0, 0], [40, 0], [40, 10], [10, 10], [10, 40], [-20, 40], [-20, 0]), pts([0, 0], [30, 0], [60, 30], [90, 30], [90, 0], [60, 0], [30, 30], [0, 30]),
  pts([0, 0], [40, 0], [40, 30], [0, 30.5]), pts([-120, -120], [120, -120], [120, 120], [-120, 120]), pts([-120.5, 0], [40, 0], [40, 30], [0, 30]),
  pts(...Array.from({ length: 24 }, (_, i) => [Math.round(60 * Math.cos(i * Math.PI / 12) * 1000) / 1000, Math.round(60 * Math.sin(i * Math.PI / 12) * 1000) / 1000])),
  pts(...Array.from({ length: 25 }, (_, i) => [Math.round(60 * Math.cos(i * Math.PI / 12.5) * 1000) / 1000, Math.round(60 * Math.sin(i * Math.PI / 12.5) * 1000) / 1000])),
  { ...pts([0, 0], [40, 0], [40, 30], [0, 30]), name: '' }, { ...pts([0, 0], [40, 0], [40, 30], [0, 30]), name: 'x'.repeat(40) },
  { ...pts([0, 0], [40, 0], [40, 30], [0, 30]), name: 'x'.repeat(41) }, { ...pts([0, 0], [40, 0], [40, 30], [0, 30]), name: 'Bell\u0007' },
  { ...pts([0, 0], [40, 0], [40, 30], [0, 30]), by: 'x' }, { name: 'Odd', points: [{ x: 0, z: 0, y: 1 }, { x: 40, z: 0 }, { x: 40, z: 30 }, { x: 0, z: 30 }] },
  { name: 'Text', points: [{ x: '0', z: 0 }, { x: 40, z: 0 }, { x: 40, z: 30 }, { x: 0, z: 30 }] }, { name: 'Flat', points: 'square' },
  'Square', null, [], { points: [] },
];
write('kart-tracks.json', kartTracks.map(raw => ({ raw, course: parseKartTrack(raw) })));

// 17. The registry: every module's id, title, limits, input rate and control scheme, in order.
write('catalog.json', GAME_MODULES.map(m => ({ id: m.id, title: m.title, minPlayers: m.minPlayers, maxPlayers: m.maxPlayers,
  maxInputsPerSecond: m.maxInputsPerSecond, realtime: m.realtime, control: CONTROLS[m.id] })));

// 8. Math.hypot itself, bit for bit (as integer bit patterns, so JSON cannot round them).
const bits = v => { const b = new DataView(new ArrayBuffer(8)); b.setFloat64(0, v); return b.getBigUint64(0).toString(); };
const hy = new Rng(77);
const hypotPairs = [[0, 0], [-0, 0], [3, 4], [1e-310, 1e-310], [1e300, 1e300], [5e-324, 0], [1, 1e-17]];
for (let i = 0; i < 2000; i++) hypotPairs.push([hy.range(-40, 40), hy.range(-40, 40)]);
for (let i = 0; i < 200; i++) hypotPairs.push([hy.range(-1, 1) * 1e-6, hy.range(-1, 1)]);
write('hypot.json', hypotPairs.map(([a, b]) => [bits(a), bits(b), bits(Math.hypot(a, b))]));

// 14. Bits of ../trig.ts, which every client and the server compute alike, on ARM too (V8 itself does not);
// the platform libm differs in the last bit for a few percent of inputs, which chaotic games (pool) amplify. Seeded angles
// across the game range and a wider one, near multiples of pi/2 (reduction edge cases), and
// atan2 pairs at several scales plus every signed-zero / infinity combination.
const trigRng = new Rng(0x7419);
const angles = [0, -0, 1e-9, -1e-9, Math.PI / 6, Math.PI / 4, Math.PI / 2, Math.PI, 3 * Math.PI / 4, 2 * Math.PI, 100 * Math.PI, 2 ** 19 * Math.PI / 2 - 1];
for (let i = 0; i < 1500; i++) angles.push(trigRng.range(-4 * Math.PI, 4 * Math.PI));
for (let i = 0; i < 300; i++) angles.push(trigRng.range(-5e5, 5e5));
for (let k = 1; k <= 64; k++) { const base = k * Math.PI / 2; angles.push(base, -base, base + 1e-12, base - 1e-12); }
const trigPairs = [];
const special = [0, -0, 1, -1, 2.5, -0.3, 1e-310, 1e300, Infinity, -Infinity];
for (const y of special) for (const x of special) trigPairs.push([y, x]);
for (let i = 0; i < 1500; i++) {
  const scale = [1, 40, 1e-3, 1e-20, 1e20][i % 5];
  trigPairs.push([trigRng.range(-1, 1) * scale, trigRng.range(-1, 1) * [1, 40, 1e-3, 1e20, 1e-20][(i * 3) % 5]]);
}
write('trig.json', {
  sincos: angles.map(a => [bits(a), bits(sin(a)), bits(cos(a))]),
  atan2: trigPairs.map(([y, x]) => [bits(y), bits(x), bits(atan2(y, x))]),
});
// What the server sends for each game, and what the web client draws from it.
{
  const views = [];
  for (const m of GAME_MODULES) {
    const players = ['p0', 'p1', 'p2'].slice(0, m.maxPlayers);
    const s = m.create(players, new Rng(77));
    const inputs = [{ kind: 'stick', x: 0.6, z: -0.4, jump: true, action: true }, { kind: 'shot', angle: 0.4, power: 0.6 }, { kind: 'drop' }];
    for (let t = 1; t <= 420; t++) {
      if (t % 20 === 1) {
        for (const p of players) for (const raw of inputs) {
          const input = m.parseInput(raw);
          if (input) try { m.apply(s, p, input); } catch { /* not this player's turn */ }
        }
      }
      if (m.result(s).finished) break;
      m.tick(s, 0.05);
      if (![10, 60, 420].includes(t)) continue;
      for (const viewer of ['p0', 'spectator']) {
        const view = JSON.parse(JSON.stringify(m.view(s, viewer)));
        const { prims, focus, zoom, hud } = SCENES[m.id](view);
        views.push({ game: m.id, view, focus, zoom, hud, prims: prims.map(p => [p.s, ...p.p, ...p.d, ...p.c, p.r ?? 0]) });
      }
    }
  }
  writeFileSync(join(out, 'views.json'), `[\n${views.map(v => JSON.stringify(v)).join(',\n')}\n]\n`);
}
process.stdout.write(`vectors written to ${out}\n`);

// Social world: geography, collisions, and the scenery exactly as the web renderer draws it.
{
  const w = new Rng(4242);
  const point = () => ({ x: w.range(-18, 50), z: w.range(-18, 50) });
  const segments = Array.from({ length: 1200 }, (_, i) => {
    const from = point();
    // Mostly walking steps, some long sweeps, some along one axis.
    const reach = i % 4 === 0 ? 20 : 1.5;
    const to = { x: from.x + (i % 7 === 0 ? 0 : w.range(-reach, reach)), z: from.z + (i % 11 === 0 ? 0 : w.range(-reach, reach)) };
    return [from.x, from.z, to.x, to.z, isWalkableWorldSegment(from, to)];
  });
  const places = Array.from({ length: 400 }, (_, i) => {
    const p = i < 25 ? { x: [-16, 0, 16, 48, 49][i % 5], z: [-16, 0, 16, 48, -17][Math.floor(i / 5)] } : point();
    const radius = w.range(0, 40);
    return { ...p, radius, district: worldDistrictAt(p)?.id ?? null, visible: visibleWorldDistricts(p, radius).map(d => d.id),
      portal: WORLD_PORTALS.find(t => nearbyWorldPortal(p, t.id))?.id ?? null };
  });
  const scenery = [[0, 0], [16, 16], [44, -14], [-14, 46], [47, 47]].flatMap(([x, z]) => WORLD_DISTRICTS.map(d => {
    const boxes = [];
    SocialRoomRenderer.prototype.renderDistrict.call({ draw: (...box) => boxes.push(box.flat()) }, d, x, z);
    return { x, z, district: d.id, boxes };
  }));
  write('world.json', { segments, places, portals: WORLD_PORTALS.map(p => [p.gameId, p.position.x, p.position.z, p.activationRadius]), scenery });
}
