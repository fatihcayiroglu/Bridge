'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { shortScopes } = require('./svelte-scope.js');

test('the same component has the same short class on every machine, and no other component has it', () => {
  const one = shortScopes('/home/a/Bridge'), two = shortScopes('/Users/b/work/Bridge');
  const name = one({ filename: '/home/a/Bridge/client/js/core/DmPanel.svelte' });
  assert.match(name, /^_[0-9a-z]{4}$/);
  assert.equal(two({ filename: '/Users/b/work/Bridge/client/js/core/DmPanel.svelte' }), name);
  assert.equal(one({ filename: '/home/a/Bridge/client/js/core/DmPanel.svelte' }), name, 'a second pass over a file is no clash');
  assert.notEqual(one({ filename: '/home/a/Bridge/client/js/core/GroupDmPanel.svelte' }), name);
});

test('two components that would share a class stop the build instead of mixing their styles', () => {
  const scope = shortScopes('/r');
  // 36^4 names: among this many files some two do share one.
  assert.throws(() => { for (let i = 0; i < 20000; i += 1) scope({ filename: path.join('/r', `c${i}.svelte`) }); }, /would both be _[0-9a-z]{4}/);
});

test('the build uses it', () => {
  assert.match(require('fs').readFileSync(path.join(__dirname, 'build.js'), 'utf8'), /cssHash: shortScopes\(/);
});
