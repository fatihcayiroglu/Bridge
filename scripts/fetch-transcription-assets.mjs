#!/usr/bin/env node
// scripts/fetch-transcription-assets.mjs — P8-07 on-device transcription assets.
//
// Downloads exactly the files listed in server/transcription-assets.manifest.json (pinned Hugging Face revision
// and pinned onnxruntime-web tarball), checks size and SHA-256, and writes them atomically into the target
// directory (default server/transcription-assets, or TRANSCRIPTION_ASSETS_DIR). Idempotent: a file whose hash
// already matches is not downloaded again. Any mismatch fails the run and leaves no partial file behind.
//
// Usage: node scripts/fetch-transcription-assets.mjs [--dir <path>] [--check]
//   --check  verify what is present, download nothing (exit 1 if anything is missing or wrong)
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'server/transcription-assets.manifest.json'), 'utf8'));
const args = process.argv.slice(2);
const dirArg = args.indexOf('--dir');
const target = path.resolve(dirArg >= 0 ? args[dirArg + 1] : (process.env.TRANSCRIPTION_ASSETS_DIR || path.join(root, 'server/transcription-assets')));
const checkOnly = args.includes('--check');

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const ok = (file, buf) => buf.length === file.size && sha(buf) === file.sha256;

async function download(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

let npmCache = null;
async function fromNpm(spec) {
  const [, pkgAt, inner] = spec.split(':');
  const at = pkgAt.lastIndexOf('@');
  const name = pkgAt.slice(0, at); const version = pkgAt.slice(at + 1);
  if (!npmCache) npmCache = new Map();
  if (!npmCache.has(pkgAt)) {
    const meta = JSON.parse((await download(`https://registry.npmjs.org/${name}/${version}`)).toString('utf8'));
    const tgz = await download(meta.dist.tarball);
    const integrity = 'sha512-' + createHash('sha512').update(tgz).digest('base64');
    if (integrity !== meta.dist.integrity) throw new Error(`${pkgAt}: tarball integrity mismatch`);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-npm-'));
    fs.writeFileSync(path.join(tmp, 'p.tgz'), tgz);
    npmCache.set(pkgAt, tmp);
  }
  const tmp = npmCache.get(pkgAt);
  // Relative paths with cwd: GNU tar would read a Windows drive letter as a remote host.
  execFileSync('tar', ['-xzf', 'p.tgz', inner], { cwd: tmp });
  return fs.readFileSync(path.join(tmp, inner));
}

let failed = 0; let fetched = 0; let kept = 0;
for (const file of manifest.files) {
  const dest = path.join(target, file.path);
  if (!dest.startsWith(target + path.sep)) throw new Error(`unsafe manifest path ${file.path}`);
  if (fs.existsSync(dest) && ok(file, fs.readFileSync(dest))) { kept += 1; continue; }
  if (checkOnly) { console.error(`MISSING_OR_WRONG ${file.path}`); failed += 1; continue; }
  const buf = file.source === 'hf'
    ? await download(`https://huggingface.co/${manifest.model}/resolve/${manifest.revision}/${file.path.replace(/^models\/whisper-tiny\//, '')}`)
    : await fromNpm(file.source);
  if (!ok(file, buf)) { console.error(`HASH_MISMATCH ${file.path} size=${buf.length}`); failed += 1; continue; }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part-${process.pid}`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, dest);
  fetched += 1;
  console.log(`OK ${file.path} ${file.size}`);
}
const total = manifest.files.reduce((n, f) => n + f.size, 0);
console.log(`TRANSCRIPTION_ASSETS dir=${target} files=${manifest.files.length} fetched=${fetched} kept=${kept} failed=${failed} bytes=${total}`);
process.exit(failed ? 1 : 0);
