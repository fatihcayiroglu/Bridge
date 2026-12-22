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
import { hideSeekGame, hideSeekScene } from '../hideseek.ts';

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

// 6. Full Hide & Seek simulations. Hiders wander on a seeded stream; seekers chase the
// nearest hider (squared distance, no hypot, so both languages pick the same target) and
// hold action, so tagging, the end conditions and the anti-wallhack view are all exercised.
function hideSeekRun(seed, n, ticks, chase = true) {
  const players = Array.from({ length: n }, (_, i) => `p${i}`);
  const s = hideSeekGame.create(players, new Rng(seed));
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
  return { seed, n, ticks, chase, frames, result: hideSeekGame.result(s), view, scene: { prims: scene.prims.length, focus: scene.focus, zoom: scene.zoom, hud: scene.hud } };
}
write('hideseek.json', [hideSeekRun(3, 3, 2800), hideSeekRun(77, 6, 2800), hideSeekRun(4242, 12, 2800), hideSeekRun(5, 4, 2800, false)]);
process.stdout.write(`vectors written to ${out}\n`);
