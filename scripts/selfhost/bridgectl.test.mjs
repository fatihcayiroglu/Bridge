// scripts/selfhost/bridgectl.test.mjs — upgrade, repair and uninstall of a self-hosted server (directive 44).
// docker and curl are replaced by stubs that record what they were asked, so the order of steps is checked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bridgectl.sh');

function world({ ready = 'always', env = 'JWT_SECRET=a\nREFRESH_SECRET=b\nPOSTGRES_PASSWORD=c\n', dump = 'SELECT 1;' } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'bridgectl-'));
  const bin = path.join(root, 'bin');
  const install = path.join(root, 'opt');
  const data = path.join(root, 'data');
  mkdirSync(bin); mkdirSync(install); mkdirSync(path.join(data, 'uploads'), { recursive: true });
  writeFileSync(path.join(install, 'docker-compose.yml'), 'services: {}\n');
  writeFileSync(path.join(install, '.env'), env);
  const log = path.join(root, 'calls.log');
  // docker: record the call; answer what the script asks of it.
  writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env bash
args="$*"; echo "docker \${args#*docker-compose.yml }" >> "${log}"
case "$args" in
  *"exec -T postgres pg_dump"*) printf '%s' ${JSON.stringify(dump)} ;;
  *"images -q bridge"*) echo sha-old ;;
  *"config --images"*) echo bridge-bridge ;;
esac
exit 0
`);
  // curl: ready always, never, or only after the previous image is put back.
  writeFileSync(path.join(bin, 'curl'), `#!/usr/bin/env bash
echo "curl" >> "${log}"
case "${ready}" in
  always) exit 0 ;;
  never) exit 22 ;;
  after-rollback) grep -q "docker tag sha-old" "${log}" && exit 0 || exit 22 ;;
esac
`);
  for (const f of ['docker', 'curl']) chmodSync(path.join(bin, f), 0o755);
  const run = (...args) => spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, BRIDGE_DIR: install, BRIDGE_DATA_DIR: data, BRIDGE_READY_SECONDS: '1', BRIDGE_READY_POLL_SECONDS: '0' },
  });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
  return { run, calls, install, data };
}

test('upgrade backs up the database before it pulls or builds anything', () => {
  const w = world();
  const r = w.run('upgrade');
  assert.equal(r.status, 0, r.stderr);
  const c = w.calls();
  const dump = c.findIndex((l) => l.includes('pg_dump'));
  const up = c.findIndex((l) => l.includes('up -d --build'));
  assert.ok(dump >= 0 && up > dump, c.join('\n'));
  assert.match(r.stdout, /backup: .*pre-upgrade-.*\.sql\.gz/);
  assert.match(r.stdout, /upgraded and ready/);
});

test('an empty backup stops the upgrade before anything changes', () => {
  const w = world({ dump: '' });
  const r = w.run('upgrade');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /backup is empty; nothing was changed/);
  assert.ok(!w.calls().some((l) => l.includes('up -d')));
});

test('a version that does not become ready is replaced by the previous image, and the backup is named', () => {
  const w = world({ ready: 'after-rollback' });
  const r = w.run('upgrade');
  assert.equal(r.status, 1);
  assert.ok(w.calls().includes('docker tag sha-old bridge-bridge'));
  assert.match(r.stdout, /previous version is running again/);
  assert.match(r.stdout, /restore it with: BRIDGE_RESTORE_CONFIRM=RESTORE backup\/restore\.sh .*pre-upgrade-/);
});

test('repair refuses empty secrets, otherwise recreates the containers and waits', () => {
  const broken = world({ env: 'JWT_SECRET=\nREFRESH_SECRET=b\n' });
  const bad = broken.run('repair');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /JWT_SECRET POSTGRES_PASSWORD/);
  const w = world();
  const r = w.run('repair');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(w.calls().some((l) => l.includes('up -d --force-recreate --no-build')));
  assert.ok(existsSync(path.join(w.data, 'postgres')));
});

test('uninstall keeps the data unless asked with the exact confirmation', () => {
  const w = world();
  const r = w.run('uninstall');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(w.install));
  assert.ok(existsSync(w.data));
  assert.match(r.stdout, /data stays in/);

  const v = world();
  const refused = v.run('uninstall', '--delete-data', '--confirm', 'yes');
  assert.notEqual(refused.status, 0);
  assert.ok(existsSync(v.install) && existsSync(v.data));
  assert.ok(!v.calls().some((l) => l.includes('down')));
  const done = v.run('uninstall', '--delete-data', '--confirm', 'delete all bridge data');
  assert.equal(done.status, 0, done.stderr);
  assert.ok(!existsSync(v.data));
});
