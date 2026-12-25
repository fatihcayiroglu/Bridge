'use strict';
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const TOOL = path.join(__dirname, 'marketplace/package.mjs');
const run = (...args) => JSON.parse(execFileSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' }));

test('a key, a package and its signature, and nothing changed afterwards passes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-package-'));
  try {
    const at = (name) => path.join(dir, name);
    const { publicKey } = run('keygen', at('key'));
    if (process.platform !== 'win32') assert.equal(fs.statSync(at('key')).mode & 0o777, 0o600);
    assert.notEqual(spawnSync(process.execPath, [TOOL, 'keygen', at('key')]).status, 0, 'an existing key is not written over');
    fs.writeFileSync(at('manifest.json'), JSON.stringify({ id: 'me.one', version: '1.0.0', content: { hooks: [] } }));
    fs.writeFileSync(at('m.wasm'), Buffer.from([0, 97, 115, 109]));
    assert.equal(run('pack', at('manifest.json'), at('one.bridge'), at('m.wasm')).id, 'me.one');
    assert.equal(JSON.parse(fs.readFileSync(at('one.bridge'), 'utf8')).content.wasm, 'AGFzbQ==');
    const signed = run('sign', at('key'), at('one.bridge'));
    fs.writeFileSync(at('signed.json'), JSON.stringify(signed));
    assert.deepEqual(run('verify', publicKey, at('signed.json')), { valid: true });
    fs.writeFileSync(at('signed.json'), JSON.stringify({ ...signed, package: signed.package.replace('1.0.0', '1.0.1') }));
    assert.equal(spawnSync(process.execPath, [TOOL, 'verify', publicKey, at('signed.json')]).status, 1);
    assert.equal(run('proof', at('key'), 'u1', 'me').publicKey, publicKey);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
