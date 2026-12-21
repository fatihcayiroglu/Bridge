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
import { landBlock } from '../tower.ts';
import { trackDistance } from '../kart.ts';
import { lastOneGame } from '../lastone.ts';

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
function lastOneRun(seed, n, ticks) {
  const players = Array.from({ length: n }, (_, i) => `p${i}`);
  const s = lastOneGame.create(players, new Rng(seed));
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
        players: s.players.map(p => ({ id: p.id, x: p.pos.x, z: p.pos.z, y: p.y, vx: p.vel.x, vz: p.vel.z, out: p.outAt })) });
    }
    if (finished) break;
  }
  return { seed, n, ticks, frames, result: lastOneGame.result(s) };
}
write('lastone.json', [lastOneRun(7, 4, 400), lastOneRun(99, 8, 400), lastOneRun(12345, 16, 300)]);
process.stdout.write(`vectors written to ${out}\n`);
