// Contract for the vendored @electron/universal (see README.Bridge.md).
// Runs against the copy electron/ actually installs, with the plist it resolves.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON = path.resolve(HERE, '../../electron');
const installed = fs.realpathSync(path.join(ELECTRON, 'node_modules/@electron/universal'));

function packageJsonFrom(startDir, name) {
  for (let dir = startDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name, 'package.json');
    if (fs.existsSync(candidate)) return JSON.parse(fs.readFileSync(candidate, 'utf8'));
    if (path.dirname(dir) === dir) throw new Error(`${name} not resolvable from ${startDir}`);
  }
}

test('electron installs this vendored copy (install-links: a real copy, not a symlink)', () => {
  assert.notEqual(installed, fs.realpathSync(HERE), 'a symlink would resolve its dependencies from vendor/');
  for (const file of ['dist/index.js', 'package.json']) {
    assert.equal(fs.readFileSync(path.join(installed, file), 'utf8'), fs.readFileSync(path.join(HERE, file), 'utf8'), file);
  }
});

test('the only source change is the namespace import of plist', () => {
  const source = fs.readFileSync(path.join(HERE, 'dist/index.js'), 'utf8');
  assert.match(source, /^import \* as plist from 'plist';$/m);
  assert.doesNotMatch(source, /^import plist from 'plist';$/m);
});

test('the plist it resolves is a patched release (GHSA-rwwr-mcmf-whxp fixed in 5.0.1)', () => {
  const { version } = packageJsonFrom(installed, 'plist');
  const [major, minor, patch] = version.split('.').map(Number);
  assert.ok(major > 5 || (major === 5 && (minor > 0 || patch >= 1)), `plist ${version}`);
});

test('the module links and Info.plist merge primitives round-trip', async () => {
  const universal = await import(pathToFileURL(path.join(installed, 'dist/index.js')).href);
  assert.equal(typeof universal.makeUniversalApp, 'function');

  // Same calls as dist/index.js lines 229-238, through the same resolution.
  const requireFromUniversal = createRequire(path.join(installed, 'dist/index.js'));
  const plist = await import(pathToFileURL(requireFromUniversal.resolve('plist')).href);
  const xml = plist.build({
    CFBundleIdentifier: 'com.bridge.app',
    ElectronAsarIntegrity: { 'Resources/app.asar': { algorithm: 'SHA256', hash: 'abc' } },
  });
  const { ElectronAsarIntegrity, ...rest } = plist.parse(xml);
  assert.deepEqual(rest, { CFBundleIdentifier: 'com.bridge.app' });
  assert.equal(ElectronAsarIntegrity['Resources/app.asar'].hash, 'abc');
});
