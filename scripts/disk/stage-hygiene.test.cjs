'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const h = require('./stage-hygiene.cjs');

const temp = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const put = (root, rel, body = rel) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
};
const stage = (root, name, gates, created) => {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  h.markStage(dir, undefined, undefined, created);
  for (const [gate, code] of Object.entries(gates)) h.markStage(dir, gate, code);
  return dir;
};
const reasons = (plan) => Object.fromEntries(plan.map((s) => [path.basename(s.dir), s.reason]));
const none = () => [];

function dependencySource(root) {
  const source = path.join(root, 'source');
  put(source, 'package-lock.json', '{"lock":1}');
  put(source, 'node_modules/pkg/index.js', 'module.exports = 1;\n');
  fs.symlinkSync('pkg/index.js', path.join(source, 'node_modules', 'alias.js'), 'file');
  return source;
}

test('a dependency store is keyed by lockfile and shares file data', (t) => {
  const root = temp(t);
  const source = dependencySource(root);
  const lockfile = path.join(source, 'package-lock.json');
  const args = { storeRoot: path.join(root, 'store'), project: 'server', lockfile, source };
  const modules = h.ensureStore(args);
  assert.match(modules, /server-[0-9a-f]{16}/);
  assert.equal(h.ensureStore({ ...args, source: undefined }), modules, 'second use needs no source');
  const copy = path.join(root, 'checkout-modules');
  h.linkTree(modules, copy);
  assert.equal(fs.statSync(path.join(copy, 'pkg/index.js')).ino, fs.statSync(path.join(source, 'node_modules/pkg/index.js')).ino);
  assert.equal(fs.readlinkSync(path.join(copy, 'alias.js')), 'pkg/index.js');
});

test('a changed lockfile never reuses or installs anything', (t) => {
  const root = temp(t);
  const source = dependencySource(root);
  const other = put(root, 'other-lock.json', '{"lock":2}');
  assert.throws(() => h.ensureStore({ storeRoot: path.join(root, 'store'), project: 'server', lockfile: other, source }), /nothing was installed/);
});

test('an in-place write to a shared dependency is detected; tool caches are not', (t) => {
  const root = temp(t);
  const source = dependencySource(root);
  const args = { storeRoot: path.join(root, 'store'), project: 'e2e', lockfile: path.join(source, 'package-lock.json'), source };
  const modules = h.ensureStore(args);
  put(modules, '.vite/deps/cache.json', '{}');
  assert.equal(h.ensureStore(args), modules);
  fs.appendFileSync(path.join(modules, 'pkg/index.js'), '// patched\n');
  assert.throws(() => h.ensureStore(args), /was modified/);
});

test('gc keeps the newest two, failures, unrecorded stages and unmarked directories', (t) => {
  const root = temp(t);
  stage(root, 'bridge-p8.old-pass', { server: 0 }, 1);
  stage(root, 'bridge-p8.old-fail', { server: 0, client: 1 }, 2);
  stage(root, 'bridge-p8.old-norecord', {}, 3);
  stage(root, 'bridge-p8.new-a', { server: 0 }, 4);
  stage(root, 'bridge-p8.new-b', { server: 1 }, 5);
  fs.mkdirSync(path.join(root, 'bridge-p8.legacy-unmarked'));
  fs.mkdirSync(path.join(root, 'bridge-android'));
  assert.deepEqual(reasons(h.planGc(root, { references: none })), {
    'bridge-p8.old-pass': null,
    'bridge-p8.old-fail': 'unresolved failure',
    'bridge-p8.old-norecord': 'no gate result recorded',
    'bridge-p8.new-a': 'one of the newest 2',
    'bridge-p8.new-b': 'one of the newest 2',
  });
});

test('a resolved failure becomes collectable until it fails again', (t) => {
  const root = temp(t);
  const failed = stage(root, 'bridge-p8.fail', { server: 1 }, 1);
  assert.throws(() => h.resolveStage(failed, ''), /reason/);
  h.resolveStage(failed, 'fixed in a later green run');
  assert.equal(reasons(h.planGc(root, { keep: 0, references: none }))['bridge-p8.fail'], null);
  h.markStage(failed, 'client', 1);
  assert.equal(reasons(h.planGc(root, { keep: 0, references: none }))['bridge-p8.fail'], 'unresolved failure');
  assert.throws(() => h.markStage(failed, 'client', Number('x')), /integer/);
});

test('gc keeps stages in use or linked from a retained stage', (t) => {
  const root = temp(t);
  const parent = stage(root, 'bridge-p8.parent', { server: 0 }, 1);
  fs.mkdirSync(path.join(parent, 'candidate', 'node_modules'), { recursive: true });
  const release = stage(root, 'bridge-release-331.failed', { release: 1 }, 2);
  fs.symlinkSync(path.join(parent, 'candidate', 'node_modules'), path.join(release, 'node_modules'), 'junction');
  const busy = stage(root, 'bridge-p8.busy', { server: 0 }, 3);
  const plan = reasons(h.planGc(root, { keep: 0, references: (dir) => (dir === busy ? [42] : []) }));
  assert.equal(plan['bridge-p8.parent'], 'linked from a retained stage');
  assert.equal(plan['bridge-p8.busy'], 'in use by a process');
});

test('a process running inside a stage is found', async (t) => {
  const root = temp(t);
  if (!fs.existsSync('/proc')) {
    assert.deepEqual(h.processReferences(root), []);
    return;
  }
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: root });
  t.after(() => child.kill());
  await new Promise((resolve) => child.once('spawn', resolve));
  assert.ok(h.processReferences(root).includes(child.pid));
});

test('removal archives reports and logs, verifies them, then deletes only the stage', (t) => {
  const root = temp(t);
  const dir = stage(root, 'bridge-p8.done', { server: 0 }, 1);
  put(dir, 'jest-results.json', '{"success":true}');
  put(dir, 'coverage/coverage-summary.json', '{}');
  put(dir, 'coverage/lcov-report/index.html');
  put(dir, 'candidate/server/src.ts');
  put(dir, 'candidate/e2e/test-results/trace.png');
  put(dir, 'candidate/server/run.log');
  put(dir, 'candidate/fixtures/video-0.y4m');
  put(dir, 'candidate/server/node_modules/pkg/debug.log');
  const outside = put(root, 'shared/keep.txt');
  fs.symlinkSync(path.dirname(outside), path.join(dir, 'candidate', 'shared'), 'junction');
  assert.deepEqual(h.evidenceFiles(dir), [
    '.bridge-stage.json',
    'candidate/e2e/test-results/trace.png',
    'candidate/server/run.log',
    'coverage/coverage-summary.json',
    'jest-results.json',
  ]);
  const { archive, files } = h.removeStage(dir, path.join(root, 'archive'));
  assert.equal(files, 5);
  assert.ok(fs.existsSync(archive) && fs.existsSync(`${archive}.sha256`));
  assert.ok(!fs.existsSync(dir));
  assert.ok(fs.existsSync(outside), 'a linked directory outside the stage survives');
});

const cli = (...args) => spawnSync(process.execPath, [path.join(__dirname, 'stage-hygiene.cjs'), ...args], { encoding: 'utf8' });

test('the command line links dependencies in each mode and rejects others', (t) => {
  const root = temp(t);
  const source = dependencySource(root);
  const lockfile = path.join(source, 'package-lock.json');
  const store = path.join(root, 'store');
  const run = (destination, mode) => cli('deps', store, 'server', lockfile, source, destination, mode);
  assert.equal(run(path.join(root, 'linked'), 'symlink').status, 0);
  assert.ok(fs.lstatSync(path.join(root, 'linked')).isSymbolicLink());
  assert.equal(run(path.join(root, 'tree'), 'link-tree').status, 0);
  assert.ok(fs.statSync(path.join(root, 'tree', 'pkg', 'index.js')).nlink > 1);
  assert.equal(run('-', 'adopt').status, 0);
  assert.match(run('-', 'copy').stderr, /mode must be/);
});

test('the command line records gates, resolves failures and collects only with --apply', (t) => {
  const root = temp(t);
  const archive = path.join(root, 'archive');
  const names = ['bridge-p8.a', 'bridge-p8.b', 'bridge-p8.c'];
  const dirs = names.map((name) => stage(root, name, {}, names.indexOf(name) + 1));
  for (const dir of dirs) assert.equal(cli('mark', dir, 'server', '1').status, 0);
  assert.equal(cli('mark', dirs[0]).status, 0, 'marking without a gate keeps what is recorded');
  assert.match(cli('gc', root, '--archive', archive).stdout, /KEEP .*bridge-p8\.a \(unresolved failure\)/);
  assert.equal(cli('resolve', dirs[0], 'superseded', 'by', 'a', 'green', 'run').status, 0);
  assert.match(cli('gc', root, '--archive', archive).stdout, /WOULD_REMOVE .*bridge-p8\.a/);
  assert.ok(fs.existsSync(dirs[0]));
  assert.match(cli('gc', root, '--archive', archive, '--apply').stdout, /REMOVED .*bridge-p8\.a evidence=1/);
  assert.ok(!fs.existsSync(dirs[0]));
  assert.ok(fs.existsSync(dirs[1]) && fs.existsSync(dirs[2]));
  assert.match(cli('gc', root).stderr, /--archive/);
  assert.equal(cli('nonsense').status, 1);
});

test('evidence is never overwritten and a stage stays if archiving fails', (t) => {
  const root = temp(t);
  const dir = stage(root, 'bridge-p8.x', { server: 0 }, 1);
  const archive = path.join(root, 'archive');
  put(archive, 'bridge-p8.x.tar.gz', 'earlier evidence');
  assert.throws(() => h.removeStage(dir, archive), /already exists/);
  assert.ok(fs.existsSync(dir));
});
