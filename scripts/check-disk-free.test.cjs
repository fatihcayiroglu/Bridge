'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { check } = require('./check-disk-free.cjs');

const GB = 1073741824;
const disks = (free) => (target) => ({ bsize: 1, bavail: free[target] * GB, blocks: 100 * GB });
const wsl = (free) => check({
  platform: 'linux',
  cwd: '/var/tmp/x',
  statfs: disks(free),
  exists: () => true,
  readdir: () => ['bridge-p8.a', 'other', 'bridge-android'],
});

test('Windows measures the drive of the working directory', () => {
  const result = check({ platform: 'win32', cwd: 'c:\\work\\repo', statfs: disks({ 'C:\\': 19 }) });
  assert.deepEqual(result, { drive: 'C:\\', freeGB: 19, totalGB: 100, heavyBuildAllowed: false });
});

test('WSL requires room on both the Windows host and the Linux disk', () => {
  assert.equal(wsl({ '/mnt/c': 36, '/': 500 }).heavyBuildAllowed, true);
  assert.equal(wsl({ '/mnt/c': 13, '/': 500 }).heavyBuildAllowed, false);
  assert.equal(wsl({ '/mnt/c': 36, '/': 5 }).heavyBuildAllowed, false);
  assert.equal(wsl({ '/mnt/c': 36, '/': 500 }).stages, 2);
});

test('plain Linux measures the working directory', () => {
  const result = check({ platform: 'linux', cwd: '/srv/x', statfs: disks({ '/srv/x': 20 }), exists: () => false });
  assert.deepEqual(result, { drive: '/srv/x', freeGB: 20, totalGB: 100, heavyBuildAllowed: true });
});

test('the command line reports without failing unless enforcement is requested', () => {
  const script = path.join(__dirname, 'check-disk-free.cjs');
  const report = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(report.status, 0);
  const parsed = JSON.parse(report.stdout);
  const enforced = spawnSync(process.execPath, [script, '--enforce'], { encoding: 'utf8' });
  assert.equal(enforced.status, parsed.heavyBuildAllowed ? 0 : 1);
});
