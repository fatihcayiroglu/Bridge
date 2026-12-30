// scripts/backup-tools.test.js — the shipped backup/restore tools, executed.
//
// P5 found two ways the documented restore path refused every real backup:
//   SH-02  restore.sh exec'd verify-backup.sh, which git stored as 100644 →
//          "Permission denied" from a fresh checkout (and the backup image did
//          not ship either script).
//   SH-03  verify-backup.sh piped `gzip -cd | head | grep -q` under
//          `set -o pipefail`; grep -q exits at the first match, head dies of
//          SIGPIPE and the check failed for any dump larger than a pipe buffer.
// The full drill (backup.sh → empty database → restore.sh → app on restored
// data) runs against real PostgreSQL in scripts/selfhost/run.mjs; this suite
// pins the tool behaviour without a database.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..');

function writeDump(dir, name, text) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, zlib.gzipSync(Buffer.from(text)));
  const sum = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  fs.writeFileSync(`${file}.sha256`, `${sum}  ${name}\n`);
  return file;
}

function sqlDump(bytes) {
  let s = '--\n-- PostgreSQL database dump\n--\nSET statement_timeout = 0;\nCREATE TABLE t (v text);\n';
  while (s.length < bytes) s += `INSERT INTO t VALUES ('${crypto.randomBytes(24).toString('hex')}');\n`;
  return s;
}

const run = (script, args, env = {}) => spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });

test('verify-backup.sh accepts a real-sized SQL dump (SH-03: no SIGPIPE false rejection)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
  for (const size of [2_000, 1_200_000]) {
    const dump = writeDump(dir, `bridge_${size}.sql.gz`, sqlDump(size));
    const r = run(path.join(REPO, 'backup/verify-backup.sh'), [dump]);
    assert.equal(r.status, 0, `size ${size}: ${r.stderr}`);
    assert.match(r.stdout, /BACKUP_VERIFY=PASS/);
  }
});

test('verify-backup.sh still refuses opaque or tampered data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
  const opaque = writeDump(dir, 'bridge_opaque.sql.gz', crypto.randomBytes(400_000).toString('base64'));
  assert.equal(run(path.join(REPO, 'backup/verify-backup.sh'), [opaque]).status, 65);

  const tampered = writeDump(dir, 'bridge_tampered.sql.gz', sqlDump(10_000));
  fs.appendFileSync(tampered, zlib.gzipSync(Buffer.from('-- appended\n')));
  assert.notEqual(run(path.join(REPO, 'backup/verify-backup.sh'), [tampered]).status, 0, 'checksum mismatch must fail');
});

test('restore.sh runs its verifier without relying on the exec bit (SH-02) and stays gated', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
  for (const f of ['restore.sh', 'verify-backup.sh']) {
    fs.copyFileSync(path.join(REPO, 'backup', f), path.join(dir, f));
    fs.chmodSync(path.join(dir, f), 0o644); // as a copy or an archive without modes would be
  }
  const dump = writeDump(dir, 'bridge_x.sql.gz', sqlDump(300_000));
  const dry = run(path.join(dir, 'restore.sh'), [dump], { BRIDGE_RESTORE_DRY_RUN: 'true' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /RESTORE_DRY_RUN=PASS/);
  const ungated = run(path.join(dir, 'restore.sh'), [dump], { BRIDGE_RESTORE_DRY_RUN: 'false', BRIDGE_RESTORE_CONFIRM: '' });
  assert.equal(ungated.status, 77, 'restore without BRIDGE_RESTORE_CONFIRM=RESTORE must refuse');
});


test('verify-backup.sh refuses a valid checksum for the wrong dump or a multi-record sidecar', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-identity-'));
  const first = writeDump(dir, 'bridge_first.sql.gz', sqlDump(12_000));
  const second = writeDump(dir, 'bridge_second.sql.gz', sqlDump(20_000));
  const verify = path.join(REPO, 'backup/verify-backup.sh');

  // A valid sidecar for a different dump made sha256sum -c return zero,
  // even though it never inspected the requested first dump.
  fs.copyFileSync(`${second}.sha256`, `${first}.sha256`);
  const wrong = run(verify, [first]);
  assert.equal(wrong.status, 65, `wrong artifact: ${wrong.stdout} ${wrong.stderr}`);
  assert.match(wrong.stderr, /does not match the requested dump/);

  // Multiple checksum records cannot hide the requested artifact among others.
  const validFirst = crypto.createHash('sha256').update(fs.readFileSync(first)).digest('hex');
  const validSecond = crypto.createHash('sha256').update(fs.readFileSync(second)).digest('hex');
  fs.writeFileSync(`${first}.sha256`,
    `${validFirst}  bridge_first.sql.gz\n${validSecond}  bridge_second.sql.gz\n`);
  assert.equal(run(verify, [first]).status, 65, 'multi-record sidecar must refuse');

  fs.writeFileSync(`${first}.sha256`, `${validFirst}  bridge_first.sql.gz\n`);
  const valid = run(verify, [first]);
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /BACKUP_VERIFY=PASS/);
});

test('restore.sh uses one psql transaction for the entire stdin dump, without psqlrc', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-atomic-'));
  const dump = writeDump(dir, 'bridge_atomic.sql.gz', sqlDump(3_000));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const psql = path.join(bin, 'psql');
  // Stub captures command arguments without requiring a database. The
  // selfhost workflow separately runs the restore against real PostgreSQL.
  fs.writeFileSync(psql,
    '#!/bin/sh\nprintf "%s\\n" "$@" > "$BRIDGE_TEST_PSQL_ARGS"\ncat >/dev/null\n',
    { mode: 0o755 });
  const argsFile = path.join(dir, 'psql-argv.txt');
  const restored = run(path.join(REPO, 'backup/restore.sh'), [dump], {
    BRIDGE_RESTORE_DRY_RUN: 'false',
    BRIDGE_RESTORE_CONFIRM: 'RESTORE',
    POSTGRES_PASSWORD: 'test-only',
    BRIDGE_TEST_PSQL_ARGS: argsFile,
    PATH: `${bin}:${process.env.PATH}`,
  });
  assert.equal(restored.status, 0, `${restored.stdout}\n${restored.stderr}`);
  const args = fs.readFileSync(argsFile, 'utf8').trimEnd().split('\n');
  assert.ok(args.includes('-X'), 'must disable .psqlrc startup commands');
  assert.ok(args.includes('--single-transaction'), 'must roll back all statements on error');
  assert.equal(args[args.indexOf('-f') + 1], '-', 'psql must execute stdin as one -f script');
  assert.equal(args[args.indexOf('-v') + 1], 'ON_ERROR_STOP=1', 'SQL errors must stop restore');
});

function assertBackupScriptModes(root) {
  const git = (args) => spawnSync('git', args, {
    cwd: root, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' },
  });
  const checkout = git(['rev-parse', '--show-toplevel']);
  assert.ifError(checkout.error);
  let modes;
  if (checkout.status === 0) {
    assert.equal(fs.realpathSync(checkout.stdout.trim()), fs.realpathSync(root));
    const index = git(['ls-files', '-s', 'backup/']);
    assert.equal(index.status, 0, index.stderr);
    modes = index.stdout;
  } else {
    assert.match(checkout.stderr, /not a git repository/);
    assert.ok(fs.lstatSync(path.join(root, 'RELEASE_MANIFEST.sha256')).isFile(), 'extracted release must have a manifest');
  }
  for (const name of ['backup.sh', 'restore.sh', 'verify-backup.sh', 'scheduler.sh', 'archive-wal.sh', 'base-backup.sh', 'restore-to-time.sh']) {
    const file = fs.lstatSync(path.join(root, 'backup', name));
    assert.ok(file.isFile(), `${name} must be a regular file`);
    assert.equal(file.mode & 0o7777, 0o755, `${name} must be 0755 on disk`);
    if (modes !== undefined) {
      assert.match(modes, new RegExp(`^100755 \\S+ 0\\s+backup/${name.replace('.', '[.]')}$`, 'm'), `${name} must be 100755 in git`);
    }
  }
}

test('the backup image ships restore and backup scripts preserve executable modes in checkout and release', (t) => {
  const dockerfile = fs.readFileSync(path.join(REPO, 'backup/Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY restore\.sh \/usr\/local\/bin\/restore\.sh/);
  assert.match(dockerfile, /COPY verify-backup\.sh \/usr\/local\/bin\/verify-backup\.sh/);
  assertBackupScriptModes(REPO);

  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-backup-modes-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  fs.cpSync(path.join(REPO, 'backup'), path.join(fixture, 'backup'), { recursive: true });
  fs.writeFileSync(path.join(fixture, 'RELEASE_MANIFEST.sha256'), '');
  const restore = path.join(fixture, 'backup/restore.sh');
  fs.chmodSync(restore, 0o644);
  assert.throws(() => assertBackupScriptModes(fixture), /restore.sh must be 0755 on disk/);
  fs.chmodSync(restore, 0o755);
  assertBackupScriptModes(fixture);

  for (const args of [['init', '-q'], ['-c', 'core.filemode=true', 'add', 'backup/']]) {
    const command = spawnSync('git', args, { cwd: fixture, encoding: 'utf8' });
    assert.equal(command.status, 0, command.stderr);
  }
  assertBackupScriptModes(fixture);
  const chmod = spawnSync('git', ['update-index', '--chmod=-x', 'backup/restore.sh'], { cwd: fixture, encoding: 'utf8' });
  assert.equal(chmod.status, 0, chmod.stderr);
  assert.throws(() => assertBackupScriptModes(fixture), /restore.sh must be 100755 in git/);
});

test('archive-wal.sh keeps a segment once and never replaces it by another one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-wal-'));
  try {
    const wal = path.join(dir, 'archive');
    const segment = path.join(dir, 'segment');
    const run = (name) => spawnSync('sh', [path.join(REPO, 'backup/archive-wal.sh'), segment, name], { env: { ...process.env, WAL_ARCHIVE_DIR: wal }, encoding: 'utf8' });
    fs.writeFileSync(segment, 'one');
    assert.equal(run('000000010000000000000001').status, 0);
    assert.equal(run('000000010000000000000001').status, 0, 'PostgreSQL asks again after a crash');
    fs.writeFileSync(segment, 'two');
    assert.equal(run('000000010000000000000001').status, 1);
    assert.equal(fs.readFileSync(path.join(wal, '000000010000000000000001'), 'utf8'), 'one');
    for (const name of ['../outside', '.hidden', '']) assert.equal(run(name).status, 64, name);
    assert.deepEqual(fs.readdirSync(wal), ['000000010000000000000001'], 'nothing half written stays');
    assert.equal(fs.statSync(path.join(wal, '000000010000000000000001')).mode & 0o077, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('restore-to-time.sh refuses what could end up as a command or as another moment than meant', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-moment-'));
  try {
    const base = path.join(dir, 'base');
    fs.mkdirSync(base);
    fs.writeFileSync(path.join(base, 'backup_manifest'), '{}');
    const wal = path.join(dir, 'wal');
    const odd = path.join(dir, "wal'; true");
    for (const d of [wal, odd]) fs.mkdirSync(d);
    const run = (archive, moment) => spawnSync('sh', [path.join(REPO, 'backup/restore-to-time.sh'), base, archive, moment, path.join(dir, 'new')], { encoding: 'utf8' });
    for (const moment of ['', 'yesterday', "2026-12-24 13:05:00+00'", '2026-12-24 13:05:00']) assert.equal(run(wal, moment).status, 64, moment);
    assert.equal(run(odd, '2026-12-24 13:05:00+00').status, 64);
    assert.equal(fs.existsSync(path.join(dir, 'new')), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('backup.sh writes the database dump and its checksum readable by the owner only', () => {
  // A dump holds password hashes, refresh tokens and every message. It used to be created under the inherited
  // umask (0644 with the usual 022), i.e. readable by every local user and by any sidecar sharing the volume.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-perms-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'pg_dump'), `#!/bin/sh\nprintf '%s' ${JSON.stringify(sqlDump(2_000))}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'rsync'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const root = path.join(dir, 'backups');
  const r = spawnSync('bash', ['-c', `umask 022; exec bash ${JSON.stringify(path.join(REPO, 'backup/backup.sh'))}`], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, BACKUP_ROOT: root, UPLOADS_DIR: dir + '/', POSTGRES_PASSWORD: 'test-only', S3_BUCKET: '' },
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  const pg = path.join(root, 'postgres');
  const files = fs.readdirSync(pg);
  assert.equal(files.filter((f) => f.endsWith('.sql.gz')).length, 1, 'one dump written');
  for (const f of files) {
    const mode = fs.statSync(path.join(pg, f)).mode & 0o777;
    assert.equal(mode & 0o077, 0, `${f} is mode ${mode.toString(8)}; group/other must have no access`);
  }
  assert.equal(fs.statSync(pg).mode & 0o077, 0, 'the dump directory is private too');
});
