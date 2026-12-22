// Contract for scripts/patch-electron-universal.cjs (electron postinstall).
// Runs against electron/node_modules as `npm ci` left it.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON = path.resolve(HERE, '..');
const { patch, VERSION, UPSTREAM_SHA256, PATCHED_SHA256, FROM, TO } = require('./patch-electron-universal.cjs');
const installed = path.join(ELECTRON, 'node_modules/@electron/universal');
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const installedIndex = () => fs.readFileSync(path.join(installed, 'dist/index.js'), 'utf8');

function fixture({ version = VERSION, index }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-universal-patch-'));
  const dir = path.join(root, 'node_modules/@electron/universal');
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@electron/universal', version }));
  fs.writeFileSync(path.join(dir, 'dist/index.js'), index);
  return { root, file: path.join(dir, 'dist/index.js') };
}

test('npm ci left the reviewed, patched @electron/universal in place', () => {
  assert.equal(JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8')).version, VERSION);
  const source = installedIndex();
  assert.equal(sha256(source), PATCHED_SHA256);
  assert.ok(source.includes(TO) && !source.includes(FROM));
});

test('the plist it resolves is a patched release (GHSA-rwwr-mcmf-whxp fixed in 5.0.1)', () => {
  const { version } = JSON.parse(fs.readFileSync(path.join(ELECTRON, 'node_modules/plist/package.json'), 'utf8'));
  const [major, minor, patchLevel] = version.split('.').map(Number);
  assert.ok(major > 5 || (major === 5 && (minor > 0 || patchLevel >= 1)), `plist ${version}`);
});

test('the module links and its Info.plist merge primitives round-trip', async () => {
  const universal = await import(pathToFileURL(path.join(installed, 'dist/index.js')).href);
  assert.equal(typeof universal.makeUniversalApp, 'function');
  // Same calls as dist/index.js (parse both Info.plists, build the merged one).
  const plist = await import(pathToFileURL(createRequire(path.join(installed, 'dist/index.js')).resolve('plist')).href);
  const { ElectronAsarIntegrity, ...rest } = plist.parse(plist.build({
    CFBundleIdentifier: 'com.bridge.app',
    ElectronAsarIntegrity: { 'Resources/app.asar': { algorithm: 'SHA256', hash: 'abc' } },
  }));
  assert.deepEqual(rest, { CFBundleIdentifier: 'com.bridge.app' });
  assert.equal(ElectronAsarIntegrity['Resources/app.asar'].hash, 'abc');
});

test('patch() rewrites only the reviewed upstream file, once', (t) => {
  const upstream = installedIndex().replace(TO, FROM);
  assert.equal(sha256(upstream), UPSTREAM_SHA256);
  const { root, file } = fixture({ index: upstream });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(patch(root), 'patched');
  assert.equal(sha256(fs.readFileSync(file, 'utf8')), PATCHED_SHA256);
  assert.equal(patch(root), 'already-patched');
});

test('patch() refuses a modified file or another version, without writing', (t) => {
  const tampered = installedIndex().replace(TO, FROM) + '\n// changed\n';
  const a = fixture({ index: tampered });
  const b = fixture({ version: '3.0.7', index: installedIndex().replace(TO, FROM) });
  t.after(() => { for (const f of [a, b]) fs.rmSync(f.root, { recursive: true, force: true }); });
  assert.throws(() => patch(a.root), /not the reviewed upstream file/);
  assert.equal(fs.readFileSync(a.file, 'utf8'), tampered);
  assert.throws(() => patch(b.root), /reviewed for 3\.0\.6 only/);
});
