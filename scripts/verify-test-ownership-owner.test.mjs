// `verify-test-ownership.js --owner <file...>` reports the runner that actually claims each test
// file. Pinned here for the eight fixes transferred into the P7 integration line: each fix's
// production files exist, and each of its test files is claimed by the runner that executes it
// in CI. A fix is not "test-verified" by its commit alone; this keeps the mapping executable.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERIFIER = path.join(ROOT, 'scripts', 'verify-test-ownership.js');
const SERVER = 'server (jest)';
const RELEASE = 'release integrity (node:test)';

// Transfer commit → production files and test files (with the runner that must claim them).
export const TRANSFERRED_FIXES = [
  { commit: '6f22e44b', fix: 'storage: close the upload read stream before a failed uploadFile rejects',
    sources: ['server/lib/storageAdapter.ts'], tests: { 'server/tests/storage-upload-stream-lifecycle.test.ts': SERVER } },
  { commit: '00c38357', fix: 'security: refuse the media token at the WebSocket handshake',
    sources: ['server/socket/index.ts'], tests: { 'server/tests/socket-index-behavior.test.ts': SERVER } },
  { commit: '89a062be', fix: 'security: podcast draft visibility requires an unrevoked access token',
    sources: ['server/middleware/auth.ts', 'server/routes/podcast.ts'],
    tests: { 'server/tests/podcast-branches.test.ts': SERVER, 'server/tests/podcast-draft-disclosure.test.ts': SERVER,
      'server/tests/podcast-draft-token-scope.test.ts': SERVER, 'server/tests/podcast-episode-shape-branches.test.ts': SERVER } },
  { commit: '0f0a9520', fix: 'backup: database dumps owner-only (umask 077)',
    sources: ['backup/backup.sh'], tests: { 'scripts/backup-tools.test.js': RELEASE } },
  { commit: 'f519d990', fix: 'ci: RustFS S3 service pinned by verified index digest',
    sources: ['.github/workflows/quality-gate.yml'], tests: { 'scripts/product-surface-contract.test.js': RELEASE } },
  { commit: '90c90a5b', fix: 'socket: SFU signaling has its own bounded rate-limit bucket',
    sources: ['server/socket/socketRateLimit.ts'], tests: { 'server/tests/socket-sfu-signaling-budget.test.ts': SERVER } },
  { commit: '7f5efb58', fix: 'socket: SFU budget boundary, reconnect sharing and window expiry tests',
    sources: [], tests: { 'server/tests/socket-sfu-signaling-budget.test.ts': SERVER } },
  { commit: '211b7575', fix: 'socket: dead voice:signal key dropped; P2P signaling uses the general bucket',
    sources: ['scripts/e2e-server.js', 'server/socket/socketRateLimit.ts'], tests: { 'server/tests/socket-rate-limit-keys.test.ts': SERVER } },
];

const owners = (files) => {
  const r = spawnSync(process.execPath, [VERIFIER, '--owner', ...files], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  return { status: r.status, map: Object.fromEntries(r.stdout.trim().split('\n').filter(Boolean).map((l) => l.split('\t'))) };
};

test('every transferred fix: production files exist; each test file is claimed by its CI runner', () => {
  const allTests = [...new Set(TRANSFERRED_FIXES.flatMap((f) => Object.keys(f.tests)))];
  const nonTests = ['server/lib/storageAdapter.ts', 'definitely-missing.test.ts'];
  const { status, map } = owners([...allTests, ...nonTests]);
  assert.equal(status, 1, 'the non-test entries must make --owner exit 1');
  for (const f of TRANSFERRED_FIXES) {
    for (const src of f.sources) assert.ok(fs.existsSync(path.join(ROOT, src)), `${f.commit}: ${src} exists`);
    for (const [t, runner] of Object.entries(f.tests)) assert.equal(map[t], runner, `${f.commit}: ${t}`);
  }
  assert.equal(map['server/lib/storageAdapter.ts'], 'NOT-A-TEST-FILE-ON-DISK');
  assert.equal(map['definitely-missing.test.ts'], 'NOT-A-TEST-FILE-ON-DISK');
  // Release-integrity ownership is real: the files are in the command CI runs.
  const script = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts['test:release-integrity'];
  for (const f of TRANSFERRED_FIXES) for (const [t, runner] of Object.entries(f.tests)) if (runner === RELEASE) assert.ok(script.split(/\s+/).includes(t), t);
});

// Commit ancestry and patch integrity are verified by the local exact-head runs (closure register
// A8, "eight-fixes-integrity"), not here: CI checks out with fetch-depth 1, where the transfer
// commits are not present.

test('--owner without files is a usage error', () => {
  const r = spawnSync(process.execPath, [VERIFIER, '--owner'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 2);
});
