/** The Rust pictures against the TypeScript ones, in the engine a browser has.
 * Build first: cargo build -p bridge-game-wasm --release --target wasm32-unknown-unknown
 * then: BRIDGE_GAME_WASM=<path to bridge_game_wasm.wasm> node --test web/scenes.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadScenes } from './scenes.mjs';
import { SCENES, nearestInteractable } from '../../../client/staging/bridge-core/activities/online/generated/games/index.mjs';

const file = process.env.BRIDGE_GAME_WASM;
assert.ok(file, 'BRIDGE_GAME_WASM must name the compiled module');
const bytes = readFileSync(file);
const cases = JSON.parse(readFileSync(new URL('../../bridge-game-core/vectors/views.json', import.meta.url), 'utf8'));
const rust = await loadScenes(bytes);

const close = (got, want, label) => assert.ok(Math.abs(got - want) <= 1e-6, `${label}: ${got} != ${want}`);

test('the module can only compute: it imports nothing', () => {
  assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(bytes)), []);
});

test('every game gives the picture TypeScript gives', () => {
  assert.deepEqual(Object.keys(rust).sort(), Object.keys(SCENES).sort());
  assert.deepEqual([...new Set(cases.map(c => c.game))].sort(), Object.keys(SCENES).sort());
  for (const { game, view } of cases) {
    const want = SCENES[game](view), got = rust[game](view);
    assert.deepEqual(got.hud, want.hud, game);
    close(got.zoom, want.zoom, `${game} zoom`);
    for (const axis of ['x', 'y', 'z']) close(got.focus[axis], want.focus[axis], `${game} focus ${axis}`);
    assert.equal(got.prims.length, want.prims.length, game);
    want.prims.forEach((prim, i) => {
      const mine = got.prims[i], label = `${game} prim ${i}`;
      assert.equal(mine.s, prim.s, label);
      for (const part of ['p', 'd', 'c']) prim[part].forEach((n, k) => close(mine[part][k], n, `${label} ${part}${k}`));
      close(mine.r, prim.r ?? 0, `${label} r`);
    });
    if (game === 'escape-room') {
      const me = view.players.find(p => p.id === view.viewer);
      assert.equal(got.reach, me ? nearestInteractable(me.x, me.z) : null);
    }
  }
});

test('names in any script survive the way in and out', () => {
  const golf = structuredClone(cases.find(c => c.game === 'mini-golf').view);
  golf.event = 'Çağrı 🎯 "\\\u0000 شات';
  assert.ok(rust['mini-golf'](golf).hud.includes(golf.event));
});

test('what is no view is refused, and the next one still works', () => {
  const { game, view } = cases[0];
  for (const bad of [null, undefined, {}, [], 'x', { viewer: 1 }]) assert.throws(() => rust[game](bad), TypeError);
  assert.throws(() => rust['eight-ball-pool'](view), TypeError, 'the view of another game');
  assert.throws(() => rust[game]({ ...view, event: 'x'.repeat(1 << 20) }), RangeError);
  assert.equal(rust[game](view).prims.length, SCENES[game](view).prims.length);
});

test('drawing for a long time does not use more and more memory', async () => {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const core = instance.exports;
  const inputs = cases.map(({ game, view }) => new TextEncoder().encode(JSON.stringify({ game, view })));
  const round = () => {
    for (const input of inputs) {
      const at = core.input(input.length); // first: this may replace memory.buffer
      new Uint8Array(core.memory.buffer, at, input.length).set(input);
      assert.equal(core.scene(), 1);
    }
  };
  for (let i = 0; i < 20; i++) round();
  const before = core.memory.buffer.byteLength;
  for (let i = 0; i < 100; i++) round();
  assert.equal(core.memory.buffer.byteLength, before);
});
