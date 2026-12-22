#!/usr/bin/env node
'use strict';

// Source hygiene gate: raw U+2028 (LINE SEPARATOR) / U+2029 (PARAGRAPH SEPARATOR) characters inside
// TypeScript/JavaScript source are invisible in editors and terminate a regex or string literal, so the
// file fails to parse with a useless error ("Unterminated regular expression literal"). They only belong
// in source as the two-character escape `\u2028` / `\u2029`.
//
// `--fix` rewrites offending characters to those escapes. Without it the gate is read-only and exits 1
// when anything is found, so it can run in CI before a build.
//
// Dependency-free on purpose: it must work before `npm ci`.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCAN_DIRS = ['server', 'client/js', 'client/staging', 'electron', 'scripts'];
const EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.svelte']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', 'staging-cache']);
const LINE_SEPARATOR = '\u2028';
const PARAGRAPH_SEPARATOR = '\u2029';
const fix = process.argv.includes('--fix');

function* walk(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      yield* walk(path.join(dir, entry.name));
    } else if (entry.isFile() && EXTS.has(path.extname(entry.name))) {
      yield path.join(dir, entry.name);
    }
  }
}

const hits = [];
let fixed = 0;
for (const dir of SCAN_DIRS) {
  for (const file of walk(path.join(ROOT, dir))) {
    const src = fs.readFileSync(file, 'utf8');
    if (!src.includes(LINE_SEPARATOR) && !src.includes(PARAGRAPH_SEPARATOR)) continue;
    const lines = src.split('\n');
    lines.forEach((line, index) => {
      if (line.includes(LINE_SEPARATOR) || line.includes(PARAGRAPH_SEPARATOR)) {
        hits.push(`${path.relative(ROOT, file)}:${index + 1}`);
      }
    });
    if (fix) {
      fs.writeFileSync(file, src.split(LINE_SEPARATOR).join('\\u2028').split(PARAGRAPH_SEPARATOR).join('\\u2029'), 'utf8');
      fixed += 1;
    }
  }
}

if (!hits.length) {
  console.log('✅ source line separators: 0 raw U+2028/U+2029 characters.');
  process.exit(0);
}
if (fix) {
  console.log(`\u2705 rewrote raw separators to \\u2028/\\u2029 escapes in ${fixed} file(s):`);
  for (const hit of hits) console.log(`  - ${hit}`);
  process.exit(0);
}
console.error('\u274c raw U+2028/U+2029 characters in source (invisible; breaks parsing):');
for (const hit of hits) console.error(`  - ${hit}`);
console.error('Run `node scripts/check-source-line-separators.js --fix` to replace them with escapes.');
process.exit(1);
