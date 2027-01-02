// D10-39-19 (PITR) & D10-39-20 (Safe canary deployment) — automated script contract tests.
// Exercises backup/archive-wal.sh, backup/restore-to-time.sh, and deploy-canary.sh
// in isolated temporary directories with stubbed external binaries (pg_verifybackup, pm2, nginx).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const ARCHIVE_WAL = path.join(REPO_ROOT, 'backup', 'archive-wal.sh');
const RESTORE_TIME = path.join(REPO_ROOT, 'backup', 'restore-to-time.sh');
const DEPLOY_CANARY = path.join(REPO_ROOT, 'deploy-canary.sh');

function mkTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('PITR scripts (D10-39-19)', () => {
  test('archive-wal.sh and restore-to-time.sh pass POSIX sh syntax check', () => {
    expect(spawnSync('sh', ['-n', ARCHIVE_WAL]).status).toBe(0);
    expect(spawnSync('sh', ['-n', RESTORE_TIME]).status).toBe(0);
  });

  test('archive-wal.sh archives atomically with 0600 mode, is idempotent on identical re-archive, and refuses differing overwrite', () => {
    const tmp = mkTmpDir('bridge-wal-');
    try {
      const archiveDir = path.join(tmp, 'wal');
      const segA = path.join(tmp, 'seg-a');
      const segDiff = path.join(tmp, 'seg-diff');
      fs.writeFileSync(segA, 'WAL_SEGMENT_PAYLOAD_V1');
      fs.writeFileSync(segDiff, 'WAL_SEGMENT_PAYLOAD_CORRUPTED');

      const name = '000000010000000000000001';
      const r1 = spawnSync('sh', [ARCHIVE_WAL, segA, name], {
        env: { ...process.env, WAL_ARCHIVE_DIR: archiveDir },
        encoding: 'utf8',
      });
      expect(r1.status).toBe(0);
      const archived = path.join(archiveDir, name);
      expect(fs.readFileSync(archived, 'utf8')).toBe('WAL_SEGMENT_PAYLOAD_V1');
      expect(fs.statSync(archived).mode & 0o777).toBe(0o600);
      expect(fs.existsSync(path.join(archiveDir, `.${name}.part`))).toBe(false);

      // Re-archiving identical content succeeds (crash-retry idempotency)
      const r2 = spawnSync('sh', [ARCHIVE_WAL, segA, name], {
        env: { ...process.env, WAL_ARCHIVE_DIR: archiveDir },
        encoding: 'utf8',
      });
      expect(r2.status).toBe(0);

      // Re-archiving different bytes under same WAL name must fail and preserve original
      const r3 = spawnSync('sh', [ARCHIVE_WAL, segDiff, name], {
        env: { ...process.env, WAL_ARCHIVE_DIR: archiveDir },
        encoding: 'utf8',
      });
      expect(r3.status).toBe(1);
      expect(r3.stderr).toContain('differs');
      expect(fs.readFileSync(archived, 'utf8')).toBe('WAL_SEGMENT_PAYLOAD_V1');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test.each([
    ['traversal', '../escape'],
    ['nested slash', 'sub/seg'],
    ['dotfile', '.hidden'],
    ['empty', ''],
  ])('archive-wal.sh refuses unsafe segment name (%s) with exit 64', (_label, badName) => {
    const tmp = mkTmpDir('bridge-wal-bad-');
    try {
      const seg = path.join(tmp, 'seg');
      fs.writeFileSync(seg, 'x');
      const r = spawnSync('sh', [ARCHIVE_WAL, seg, badName], {
        env: { ...process.env, WAL_ARCHIVE_DIR: path.join(tmp, 'wal') },
        encoding: 'utf8',
      });
      expect(r.status).toBe(64);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('restore-to-time.sh validates inputs and prepares an isolated recovery directory with recovery.signal', () => {
    const tmp = mkTmpDir('bridge-pitr-');
    try {
      const baseDir = path.join(tmp, 'base');
      const walDir = path.join(tmp, 'wal');
      const targetDir = path.join(tmp, 'restored');
      const binDir = path.join(tmp, 'bin');
      fs.mkdirSync(baseDir);
      fs.mkdirSync(walDir);
      fs.mkdirSync(binDir);
      fs.writeFileSync(path.join(baseDir, 'backup_manifest'), '{"version":1}');
      fs.writeFileSync(path.join(baseDir, 'PG_VERSION'), '16\n');

      // Stub pg_verifybackup so the test does not require a running postgres cluster
      const stubVerify = path.join(binDir, 'pg_verifybackup');
      fs.writeFileSync(stubVerify, '#!/bin/sh\n[ -f "$1/backup_manifest" ]\n', { mode: 0o755 });

      const env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` };

      // Missing timezone in moment -> exit 64
      const badTime = spawnSync('sh', [RESTORE_TIME, baseDir, walDir, '2026-12-24 13:05:00', targetDir], { env, encoding: 'utf8' });
      expect(badTime.status).toBe(64);

      // Relative WAL path (existing dir) -> exit 64
      const relWal = spawnSync('sh', [RESTORE_TIME, baseDir, '.', '2026-12-24 13:05:00+00', targetDir], { env, encoding: 'utf8' });
      expect(relWal.status).toBe(64);

      // Happy path -> prepares isolated target directory with postgresql.auto.conf and recovery.signal
      const ok = spawnSync('sh', [RESTORE_TIME, baseDir, walDir, '2026-12-24 13:05:00+00', targetDir], { env, encoding: 'utf8' });
      expect(ok.status).toBe(0);
      expect(fs.existsSync(path.join(targetDir, 'PG_VERSION'))).toBe(true);
      expect(fs.existsSync(path.join(targetDir, 'recovery.signal'))).toBe(true);
      const autoConf = fs.readFileSync(path.join(targetDir, 'postgresql.auto.conf'), 'utf8');
      expect(autoConf).toContain(`restore_command = 'cp ${walDir}/%f "%p"'`);
      expect(autoConf).toContain("recovery_target_time = '2026-12-24 13:05:00+00'");
      expect(autoConf).toContain("recovery_target_action = 'promote'");

      // Re-running into a non-empty target directory must fail with exit 73
      const nonEmpty = spawnSync('sh', [RESTORE_TIME, baseDir, walDir, '2026-12-24 13:05:00+00', targetDir], { env, encoding: 'utf8' });
      expect(nonEmpty.status).toBe(73);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Safe canary deployment script (D10-39-20)', () => {
  test('deploy-canary.sh passes bash syntax check', () => {
    expect(spawnSync('bash', ['-n', DEPLOY_CANARY]).status).toBe(0);
  });

  test('rollback refuses when previous slot is absent and switches nginx + state cleanly when present', () => {
    const tmp = mkTmpDir('bridge-canary-');
    try {
      const workDir = path.join(tmp, 'app');
      const infraDir = path.join(workDir, 'infra');
      const binDir = path.join(tmp, 'bin');
      fs.mkdirSync(infraDir, { recursive: true });
      fs.mkdirSync(binDir);

      const scriptCopy = path.join(workDir, 'deploy-canary.sh');
      fs.copyFileSync(DEPLOY_CANARY, scriptCopy);
      fs.writeFileSync(path.join(workDir, '.deploy-state'), 'ACTIVE_SLOT=green\n');
      const upstreamPath = path.join(infraDir, 'nginx-upstream.conf');
      fs.writeFileSync(upstreamPath, '# initial\n');

      // Stub nginx
      fs.writeFileSync(path.join(binDir, 'nginx'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      // 1. pm2 without bridge-blue -> rollback must refuse with exit 1
      const pm2Path = path.join(binDir, 'pm2');
      fs.writeFileSync(pm2Path, '#!/bin/sh\necho "bridge-green online"\n', { mode: 0o755 });
      const env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` };

      const refused = spawnSync('bash', [scriptCopy, '--rollback'], { env, encoding: 'utf8' });
      expect(refused.status).toBe(1);
      expect(fs.readFileSync(path.join(workDir, '.deploy-state'), 'utf8')).toContain('ACTIVE_SLOT=green');

      // 2. pm2 with bridge-blue online -> rollback switches traffic 100% to blue and updates .deploy-state
      fs.writeFileSync(pm2Path, '#!/bin/sh\necho "bridge-blue online"\necho "bridge-green online"\n', { mode: 0o755 });
      const rolled = spawnSync('bash', [scriptCopy, '--rollback'], { env, encoding: 'utf8' });
      expect(rolled.status).toBe(0);
      expect(fs.readFileSync(path.join(workDir, '.deploy-state'), 'utf8')).toContain('ACTIVE_SLOT=blue');
      const upstream = fs.readFileSync(upstreamPath, 'utf8');
      expect(upstream).toContain('server 127.0.0.1:3001   weight=100;   # blue');
      expect(upstream).toContain('server 127.0.0.1:3002 weight=0;  # green');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
