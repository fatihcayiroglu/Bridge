import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const page = readFileSync(new URL('../activities/chess/index.html', import.meta.url), 'utf8');
const toAlgebraic = page.match(/^    function toAN\(.*$/m)?.[0];
const render = page.match(/^    function updateMoveHistory\(\) \{[\s\S]*?^    \}/m)?.[0];
assert.ok(toAlgebraic && render);

test('Chess history renders room coordinates and local notation as algebraic squares', () => {
  const list = { innerHTML: '', scrollTop: 0, scrollHeight: 12 };
  const moveHistory = [
    { from: [6, 4], to: [4, 4] },
    { from: [1, 3], to: [3, 3] },
    { from: 'g1', to: 'f3' },
  ];
  runInNewContext(`${toAlgebraic}\n${render}\nupdateMoveHistory();`, {
    moveHistory, document: { getElementById: () => list },
  });
  for (const move of ['e2-e4', 'd7-d5', 'g1-f3']) assert.ok(list.innerHTML.includes(move), move);
  assert.equal(list.scrollTop, list.scrollHeight);
});
