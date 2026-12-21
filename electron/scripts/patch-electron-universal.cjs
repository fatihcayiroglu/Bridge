#!/usr/bin/env node
// postinstall: make @electron/universal 3.0.6 load the patched, ESM-only plist.
//
// plist < 5.0.1 has GHSA-rwwr-mcmf-whxp (high). Every patched plist release
// (5.0.1 through 6.0.0) exports only named bindings (parse, build, ...) and no
// default. @electron/universal 3.0.6 (latest) does `import plist from 'plist'` and
// only calls plist.parse / plist.build, so it cannot link against them. This
// script changes exactly that import to a namespace import.
//
// The package itself still comes from the registry tarball, verified by the
// lockfile integrity. Before writing, the installed dist/index.js must hash to the
// reviewed upstream file; anything else (a new version, a modified file) fails the
// install instead of being patched blindly. Remove this script once an upstream
// release no longer default-imports plist.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const VERSION = '3.0.6';
const UPSTREAM_SHA256 = '56e53746d2214e712115e39d31a5187488c20743eaa7e3b8a69141ad311bfb16';
const PATCHED_SHA256 = '805f4417d4ad00984f7b1c8db4aed037ad58bd7df2201aa23a5466a5cf7bcd85';
const FROM = "import plist from 'plist';";
const TO = "import * as plist from 'plist';";

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function patch(electronDir = path.resolve(__dirname, '..')) {
  const pkgDir = path.join(electronDir, 'node_modules', '@electron', 'universal');
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  if (pkg.version !== VERSION) {
    throw new Error(`@electron/universal ${pkg.version} installed; this patch was reviewed for ${VERSION} only`);
  }
  const file = path.join(pkgDir, 'dist', 'index.js');
  const source = fs.readFileSync(file, 'utf8');
  const hash = sha256(source);
  if (hash === PATCHED_SHA256) return 'already-patched';
  if (hash !== UPSTREAM_SHA256) {
    throw new Error(`@electron/universal dist/index.js sha256 ${hash} is not the reviewed upstream file`);
  }
  const patched = source.replace(FROM, TO);
  if (sha256(patched) !== PATCHED_SHA256) throw new Error('patched @electron/universal does not match the reviewed result');
  fs.writeFileSync(file, patched);
  return 'patched';
}

module.exports = { patch, VERSION, UPSTREAM_SHA256, PATCHED_SHA256, FROM, TO };

if (require.main === module) {
  console.log(`@electron/universal plist import: ${patch()}`);
}
