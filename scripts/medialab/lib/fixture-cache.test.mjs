import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cachedFixtures, defaultCacheRoot } from './fixture-cache.mjs';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const generator = path.join(root, 'gen.py');
  fs.writeFileSync(generator, 'v1');
  const calls = [];
  const generate = (_generator, dir, index) => {
    calls.push(index);
    fs.writeFileSync(path.join(dir, `tone-${index}.wav`), 'wav');
    fs.writeFileSync(path.join(dir, `video-${index}.y4m`), 'y4m');
  };
  return { generator, calls, options: { root: path.join(root, 'cache'), generator, generate } };
}

test('a fixture is generated once and shared by later runs', (t) => {
  const { calls, options } = setup(t);
  const first = cachedFixtures(1, options);
  assert.deepEqual(cachedFixtures(1, options), first);
  assert.equal(first.toneHz, 660);
  assert.deepEqual(calls, [1]);
  assert.notEqual(cachedFixtures(2, options).y4m, first.y4m);
});

test('changing the generator invalidates the cache', (t) => {
  const { generator, calls, options } = setup(t);
  const before = cachedFixtures(0, options);
  fs.writeFileSync(generator, 'v2');
  assert.notEqual(cachedFixtures(0, options).y4m, before.y4m);
  assert.deepEqual(calls, [0, 0]);
});

test('a failed or partial generation leaves nothing behind', (t) => {
  const { options } = setup(t);
  assert.throws(() => cachedFixtures(3, { ...options, generate: () => { throw new Error('boom'); } }), /boom/);
  assert.throws(() => cachedFixtures(3, { ...options, generate: () => {} }), /was not generated/);
  assert.deepEqual(fs.readdirSync(path.join(options.root, fs.readdirSync(options.root)[0])), []);
});

test('a run that loses the race uses the winner', (t) => {
  const { options } = setup(t);
  const result = cachedFixtures(4, {
    ...options,
    generate: (generator, dir, index) => {
      options.generate(generator, dir, index);
      const final = dir.replace(/\.new-.*$/, '');
      fs.mkdirSync(final);
      fs.writeFileSync(path.join(final, `video-${index}.y4m`), 'winner');
    },
  });
  assert.equal(fs.readFileSync(result.y4m, 'utf8'), 'winner');
});

test('the cache root can be overridden', (t) => {
  const previous = process.env.BRIDGE_FIXTURE_CACHE;
  t.after(() => { if (previous === undefined) delete process.env.BRIDGE_FIXTURE_CACHE; else process.env.BRIDGE_FIXTURE_CACHE = previous; });
  process.env.BRIDGE_FIXTURE_CACHE = '/somewhere';
  assert.equal(defaultCacheRoot(), '/somewhere');
  delete process.env.BRIDGE_FIXTURE_CACHE;
  assert.ok(defaultCacheRoot().endsWith('bridge-media-fixtures'));
});
