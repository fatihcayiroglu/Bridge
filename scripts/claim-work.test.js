'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { claimMessage, overlap, parse, run } = require('./claim-work.js');

let folder, one, two;
const git = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=work', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const said = [];
const claim = (cwd, line, now) => { said.length = 0; return run(line.split(' '), { cwd, now, say: (text) => said.push(text) }); };
const clone = (name) => {
  git(folder, 'clone', '--quiet', 'shared.git', name);
  const at = path.join(folder, name);
  git(at, 'config', 'user.name', 'Test'); git(at, 'config', 'user.email', 'test@example.invalid'); git(at, 'config', 'commit.gpgsign', 'false');
  return at;
};
before(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-claims-'));
  git(folder, 'init', '--quiet', '--bare', 'shared.git');
  one = clone('one');
  git(one, 'checkout', '--quiet', '-B', 'work');
  fs.writeFileSync(path.join(one, 'file'), 'a');
  git(one, 'add', '.'); git(one, 'commit', '--quiet', '-m', 'start'); git(one, 'push', '--quiet', 'origin', 'work');
  two = clone('two');
});
after(() => fs.rmSync(folder, { recursive: true, force: true }));

test('a part and the whole are the same work; neighbours are not', () => {
  assert.ok(overlap('D28-01-07', 'D28-01') && overlap('D28', 'D28-01-07') && overlap('MR-13', 'MR-13'));
  assert.ok(!overlap('D28-01', 'D28-010') && !overlap('D28-01-07', 'D28-01-08'));
});

test('what one session claimed another cannot take, not even a part of it, until it is done', () => {
  fs.writeFileSync(path.join(one, 'file'), 'unfinished');
  assert.equal(claim(one, 'take D28-01-07 --by mac --what pairing'), 0);
  // The unfinished work is neither lost nor in the claim, and the copy is where the branch is.
  assert.equal(fs.readFileSync(path.join(one, 'file'), 'utf8'), 'unfinished');
  assert.equal(git(one, 'show', 'origin/work:file'), 'a');
  assert.equal(git(one, 'rev-parse', 'HEAD'), git(one, 'rev-parse', 'origin/work'));

  const before = git(two, 'ls-remote', 'origin', 'work');
  assert.equal(claim(two, 'take D28-01 --by cloud --what pairing'), 1);
  assert.match(said[0], /claimed by mac/);
  assert.equal(git(two, 'ls-remote', 'origin', 'work'), before);
  assert.equal(claim(two, 'done D28-01-07 --by cloud'), 1);
  assert.equal(claim(two, 'list'), 0);
  assert.match(said.join('\n'), /1 commits behind[\s\S]*D28-01-07 {2}mac/);

  assert.equal(claim(two, 'take D28-01-08 --by cloud --what other'), 0);
  assert.equal(claim(one, 'done D28-01-07 --by mac'), 0);
  assert.deepEqual(parse(git(one, 'show', 'origin/work:docs/requirements/CLAIMS.tsv')).map((c) => [c.by, c.ids]), [['cloud', ['D28-01-08']]]);
});

test('a claim that was forgotten ends by itself', () => {
  const later = Date.now() + 25 * 3_600_000;
  assert.equal(claim(one, 'take D28-01-08 --by mac --what other', later), 0);
});

test('work of its own is kept when the copy cannot be moved forward', () => {
  git(two, 'commit', '--quiet', '--allow-empty', '-m', 'own');
  const own = git(two, 'rev-parse', 'HEAD');
  assert.equal(claim(two, 'take D29-02 --by cloud --what themes'), 0);
  assert.match(said[0], /merge origin\/work/);
  assert.equal(git(two, 'rev-parse', 'HEAD'), own);
});

test('refuses what cannot be read by the others', () => {
  for (const line of ['take --by mac --what x', 'take pairing --by mac --what x', 'take D28 --by Some.One@mail --what x', 'take D28 --by mac', 'take D28 --by mac --what x --hours 900', 'steal D28']) {
    assert.throws(() => claim(one, line));
  }
});

test('a claim starts no CI run: its commit says [skip ci], and a commit with code after it runs the whole matrix', () => {
  assert.equal(claimMessage('take', { by: 'mac', ids: ['D28-01-09'] }), 'chore(claims): mac takes D28-01-09 [skip ci]');
  assert.equal(claimMessage('done', { by: 'cloud', ids: ['D1', 'D2'] }), 'chore(claims): cloud is done with D1 D2 [skip ci]');
});
