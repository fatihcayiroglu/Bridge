// Dependency advisory guard: no package version resolved in a Quality Gate lockfile
// direct or transitive, may fall inside the vulnerable range of an advisory that once turned the Quality Gate red.
//
// Source of the ranges: `npm audit --package-lock-only --json` (npm registry advisory endpoint) run on 2026-11-07
// against main c061d72f (Quality Gate 40650973382), and on 2026-12-05 against the local
// 20261204c candidate after Quality Gate 47119337986 failed. Each entry uses the
// published vulnerable range. Unrecognized range syntax fails the test.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const LOCKFILES = [
  'package-lock.json', 'server/package-lock.json', 'electron/package-lock.json',
  'e2e/package-lock.json', 'e2e/ios/package-lock.json',
];

// [package, GHSA, vulnerable range]
const ADVISORIES = [
  ['undici', 'GHSA-2m5v-pch6-74hx', '>=4.0.0 <6.29.1'], ['undici', 'GHSA-2m5v-pch6-74hx', '>=7.0.0 <7.30.1'], ['undici', 'GHSA-2m5v-pch6-74hx', '>=8.0.0 <8.12.2'],
  ['undici', 'GHSA-4qv8-2p9j-2685', '>=6.5.0 <6.29.1'], ['undici', 'GHSA-4qv8-2p9j-2685', '>=7.0.0 <7.30.1'], ['undici', 'GHSA-4qv8-2p9j-2685', '>=8.0.0 <8.12.2'],
  ['undici', 'GHSA-4w7w-5xrc-9h26', '>=7.0.0 <7.30.1'], ['undici', 'GHSA-4w7w-5xrc-9h26', '>=8.0.0 <8.12.2'],
  ['undici', 'GHSA-55wc-3pg8-jfw6', '>=7.15.0 <7.30.1'], ['undici', 'GHSA-55wc-3pg8-jfw6', '>=8.0.0 <8.12.2'],
  ['undici', 'GHSA-9fm3-97px-rjf6', '>=5.15.0 <6.29.1'], ['undici', 'GHSA-9fm3-97px-rjf6', '>=7.0.0 <7.30.1'], ['undici', 'GHSA-9fm3-97px-rjf6', '>=8.0.0 <8.12.2'],
  ['undici', 'GHSA-f72v-6w45-q472', '>=7.15.0 <7.30.1'], ['undici', 'GHSA-f72v-6w45-q472', '>=8.0.0 <8.12.2'],
  ['undici', 'GHSA-qrxm-fqhp-jwvm', '>=4.2.1 <6.29.1'], ['undici', 'GHSA-qrxm-fqhp-jwvm', '>=7.0.0 <7.30.1'], ['undici', 'GHSA-qrxm-fqhp-jwvm', '>=8.0.0 <8.12.2'],
  ['undici', 'GHSA-xjj6-f33q-929c', '>=6.23.0 <6.29.1'], ['undici', 'GHSA-xjj6-f33q-929c', '>=7.18.0 <7.30.1'], ['undici', 'GHSA-xjj6-f33q-929c', '>=8.0.0 <8.12.2'],
  ['body-parser', 'GHSA-27r3-jxmh-p828', '>=2.0.0 <2.4.0'],
  ['multer', 'GHSA-q7qp-rjg7-q26m', '>=2.0.0 <2.5.0'],
  ['qs', 'GHSA-6pq8-jhm2-2vcw', '>=6.7.0 <=6.16.0'],
  ['fast-uri', 'GHSA-333x-w4r6-6crp', '>=3.0.0 <3.1.9'], ['fast-uri', 'GHSA-w74x-v6f9-j3xg', '>=3.0.0 <3.1.9'],
  ['fast-uri', 'GHSA-wjr9-j795-jxcr', '>=3.1.3 <3.1.9'], ['fast-uri', 'GHSA-xhq7-xmqj-769h', '>=3.0.0 <3.1.9'],
  ['nodemailer', 'GHSA-85x2-q946-cp5h', '>=3.0.0 <10.1.4'], ['nodemailer', 'GHSA-8c8m-p3m8-cjg8', '>=3.0.0 <10.1.4'],
  ['nodemailer', 'GHSA-m943-m63m-w62w', '>=3.0.0 <10.1.4'],
  ['electron', 'GHSA-jr5w-w6x2-84p9', '<42.11.16'],
  ['cross-spawn', 'GHSA-w3gc-668g-rf8f', '>=7.0.0 <7.1.1'],
  ['dompurify', 'GHSA-hrxw-jjj6-2g2j', '<3.5.0'],
  ['engine.io', 'GHSA-c8pq-854x-25q2', '<6.6.13'],
  ['minimatch', 'GHSA-3924-r96c-gp9w', '>=11.0.6 <=11.0.9'],
  ['tar', 'GHSA-7c32-79xj-j3jp', '<8.0.2'],
  ['ws', 'GHSA-37g9-w4hg-h9qr', '>=8.0.0 <8.23.0'],
];

function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(v));
  if (!m) throw new Error(`unparseable version ${v}`);
  return { n: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || null };
}
function cmp(a, b) {
  for (let i = 0; i < 3; i++) if (a.n[i] !== b.n[i]) return a.n[i] - b.n[i];
  if (a.pre === b.pre) return 0;
  if (a.pre === null) return 1; // 1.0.0 > 1.0.0-rc.1
  if (b.pre === null) return -1;
  return a.pre < b.pre ? -1 : 1;
}
/** Exact support for the comparator forms the advisories use; anything else throws (never silently "safe"). */
function inRange(version, range) {
  const v = parseVersion(version);
  const parts = range.trim().split(/\s+/);
  if (!parts.length) throw new Error(`empty range`);
  return parts.every((p) => {
    const m = /^(>=|<=|>|<)(\d+\.\d+\.\d+)$/.exec(p);
    if (!m) throw new Error(`unsupported range comparator "${p}" in "${range}"`);
    const c = cmp(v, parseVersion(m[2]));
    return m[1] === '>=' ? c >= 0 : m[1] === '<=' ? c <= 0 : m[1] === '>' ? c > 0 : c < 0;
  });
}
/** Every (path, version) a lockfile resolves for a package name, including nested/transitive copies. */
function resolved(lock, name) {
  return Object.entries(lock.packages || {})
    .filter(([k, v]) => k.endsWith(`node_modules/${name}`) && v && typeof v.version === 'string' && !v.link)
    .map(([k, v]) => ({ path: k, version: v.version }));
}
function hits(lock, advisories = ADVISORIES) {
  const out = [];
  for (const [name, id, range] of advisories) {
    for (const r of resolved(lock, name)) if (inRange(r.version, range)) out.push(`${name}@${r.version} (${r.path}) in ${id} ${range}`);
  }
  return out;
}

for (const file of LOCKFILES) {
  test(`${file}: no resolved version falls in a known-vulnerable advisory range`, () => {
    const lock = JSON.parse(fs.readFileSync(path.join(REPO, file), 'utf8'));
    assert.ok(lock.lockfileVersion >= 2, `${file} must be a v2+ lockfile (packages map) so transitive copies are visible`);
    assert.deepEqual(hits(lock), []);
  });
}

test('the guarded packages are actually present (the guard is not vacuous)', () => {
  const all = LOCKFILES.map((f) => JSON.parse(fs.readFileSync(path.join(REPO, f), 'utf8')));
  for (const name of new Set(ADVISORIES.map(([name]) => name))) {
    assert.ok(all.some((l) => resolved(l, name).length > 0), `${name} resolves in no lockfile: update ADVISORIES`);
  }
});

test('negative control: a lockfile with vulnerable direct and transitive copies is caught', () => {
  const fixture = { lockfileVersion: 3, packages: {
    '': { name: 'fixture' },
    'node_modules/undici': { version: '7.30.0' },                         // just below 7.30.1
    'node_modules/electron/node_modules/undici': { version: '6.29.0' },   // transitive, 6.x line
    'node_modules/qs': { version: '6.16.0' },                             // inclusive upper bound
    'node_modules/fast-uri': { version: '3.1.8' },
    'node_modules/nodemailer': { version: '10.1.3' },
    'node_modules/electron': { version: '42.11.15' },
    'node_modules/body-parser': { version: '2.4.0' },                     // patched: must NOT be reported
  } };
  const h = hits(fixture);
  for (const needle of ['undici@7.30.0', 'undici@6.29.0 (node_modules/electron/node_modules/undici)', 'qs@6.16.0', 'fast-uri@3.1.8', 'nodemailer@10.1.3', 'electron@42.11.15']) {
    assert.ok(h.some((x) => x.startsWith(needle)), `expected a hit for ${needle}; got ${JSON.stringify(h)}`);
  }
  assert.ok(!h.some((x) => x.startsWith('body-parser')), 'patched body-parser 2.4.0 must not be reported');
});

test('negative control: the December update paths reject vulnerable copies', () => {
  const fixture = { packages: {
    'node_modules/cross-spawn': { version: '7.1.0' },
    'node_modules/dompurify': { version: '3.4.18' },
    'node_modules/engine.io': { version: '6.6.12' },
    'node_modules/tar': { version: '8.0.1' },
    'node_modules/appium/node_modules/minimatch': { version: '11.0.9' },
    'node_modules/engine.io-client/node_modules/ws': { version: '8.22.2' },
    'node_modules/appium-xcuitest-driver/node_modules/ws': { version: '8.23.0' },
  } };
  assert.deepEqual(hits(fixture).map(hit => hit.split(' ')[0]), [
    'cross-spawn@7.1.0', 'dompurify@3.4.18', 'engine.io@6.6.12', 'minimatch@11.0.9', 'tar@8.0.1', 'ws@8.22.2',
  ]);
});

test('negative control: an unsupported range syntax fails instead of passing silently', () => {
  assert.throws(() => inRange('1.2.3', '^1.2.0'), /unsupported range comparator/);
  assert.throws(() => inRange('not-a-version', '<1.0.0'), /unparseable version/);
});
