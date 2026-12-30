#!/usr/bin/env node
'use strict';
// Disk hygiene for Linux verification stages.
//
//   deps    one shared dependency store per package-lock, hard-linked or symlinked
//           into stages instead of copied
//   mark    record a gate's exit code in a stage
//   resolve declare a stage's failure resolved, so it may be collected
//   gc      archive evidence of finished stages, then remove them
//
// gc only ever touches directories that carry the stage marker. It keeps the
// newest stages, anything with a failed or unrecorded gate, anything a process
// or another retained stage points into. Without --apply it only reports.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const MARKER = '.bridge-stage.json';
const KINDS = [/^bridge-p8\./, /^bridge-release-331\./, /^bridge-webkit-full\./, /^bridge-localfirst\./, /^bridge-e2e\./];
const KEEP_NEWEST = 2;

const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const inside = (child, parent) => child === parent || child.startsWith(parent + path.sep);

function* walk(dir, rel = '') {
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const next = rel ? path.join(rel, entry.name) : entry.name;
    yield { rel: next, entry };
    if (entry.isDirectory()) yield* walk(dir, next);
  }
}

// Same inodes, new directory entries: paths stay inside the destination.
function linkTree(source, destination) {
  fs.mkdirSync(destination);
  for (const { rel, entry } of walk(source)) {
    const from = path.join(source, rel);
    const to = path.join(destination, rel);
    if (entry.isDirectory()) fs.mkdirSync(to);
    else if (entry.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
    else fs.linkSync(from, to);
  }
}

// Detects in-place writes to shared files. Tool caches (.vite, .cache) are
// expected to appear and are not part of the dependency content.
function fingerprint(dir) {
  const lines = [];
  for (const { rel, entry } of walk(dir)) {
    if (!entry.isFile()) continue;
    if (rel.split(path.sep).some((part) => part === '.vite' || part === '.cache' || part === '.vite-temp')) continue;
    const stat = fs.statSync(path.join(dir, rel));
    lines.push(`${rel}\0${stat.size}\0${Math.floor(stat.mtimeMs)}`);
  }
  return crypto.createHash('sha256').update(lines.sort().join('\n')).digest('hex');
}

/** Return the store's node_modules for this lockfile, creating it from `source` on first use. */
function ensureStore({ storeRoot, project, lockfile, source }) {
  const key = `${project}-${sha256File(lockfile).slice(0, 16)}`;
  const store = path.join(storeRoot, key);
  const modules = path.join(store, 'node_modules');
  const record = path.join(store, 'fingerprint.sha256');
  if (fs.existsSync(record)) {
    if (fs.readFileSync(record, 'utf8').trim() !== fingerprint(modules)) {
      throw new Error(`dependency store ${store} was modified after it was created`);
    }
    return modules;
  }
  const sourceLock = source && path.join(source, 'package-lock.json');
  const sourceModules = source && path.join(source, 'node_modules');
  if (!source || !fs.existsSync(sourceModules) || sha256File(sourceLock) !== sha256File(lockfile)) {
    throw new Error(`no dependency store ${key} and no matching source; nothing was installed`);
  }
  fs.mkdirSync(storeRoot, { recursive: true });
  const staging = fs.mkdtempSync(path.join(storeRoot, `.new-${key}-`));
  linkTree(fs.realpathSync(sourceModules), path.join(staging, 'node_modules'));
  fs.writeFileSync(path.join(staging, 'fingerprint.sha256'), `${fingerprint(path.join(staging, 'node_modules'))}\n`);
  fs.copyFileSync(lockfile, path.join(staging, 'package-lock.json'));
  fs.renameSync(staging, store);
  return modules;
}

const readMarker = (stage) => JSON.parse(fs.readFileSync(path.join(stage, MARKER), 'utf8'));
const writeMarker = (stage, marker) => fs.writeFileSync(path.join(stage, MARKER), `${JSON.stringify(marker)}\n`);

function markStage(stage, gate, exitCode, now = Date.now()) {
  const marker = fs.existsSync(path.join(stage, MARKER)) ? readMarker(stage) : { created: now, gates: {} };
  if (gate !== undefined) {
    if (!Number.isInteger(exitCode)) throw new Error('exit code must be an integer');
    marker.gates[gate] = exitCode;
    // A new failure reopens a stage that had been declared resolved.
    if (exitCode !== 0) delete marker.resolved;
  }
  writeMarker(stage, marker);
  return marker;
}

function resolveStage(stage, reason) {
  if (!reason) throw new Error('a reason is required');
  writeMarker(stage, { ...readMarker(stage), resolved: reason });
}

function processReferences(directory, procRoot = '/proc') {
  if (!fs.existsSync(procRoot)) return [];
  const found = [];
  for (const pid of fs.readdirSync(procRoot).filter((name) => /^\d+$/.test(name))) {
    if (Number(pid) === process.pid) continue;
    const base = path.join(procRoot, pid);
    const targets = [];
    const read = (fn) => { try { fn(); } catch { /* the process ended or is not readable */ } };
    for (const link of ['cwd', 'exe', 'root']) read(() => targets.push(fs.readlinkSync(path.join(base, link))));
    read(() => { for (const fd of fs.readdirSync(path.join(base, 'fd'))) read(() => targets.push(fs.readlinkSync(path.join(base, 'fd', fd)))); });
    let text = '';
    read(() => { text += fs.readFileSync(path.join(base, 'cmdline'), 'utf8'); });
    read(() => { text += fs.readFileSync(path.join(base, 'maps'), 'utf8'); });
    if (targets.some((t) => inside(t, directory)) || text.includes(directory + path.sep) || text.split('\0').includes(directory)) found.push(Number(pid));
  }
  return found;
}

/** Symlinks under `from` that resolve into `into`. */
function linksInto(from, into) {
  for (const { rel, entry } of walk(from)) {
    if (!entry.isSymbolicLink()) continue;
    const link = path.join(from, rel);
    if (inside(path.resolve(path.dirname(link), fs.readlinkSync(link)), into)) return true;
  }
  return false;
}

function listStages(root) {
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && KINDS.some((kind) => kind.test(e.name)))
    .map((e) => path.join(root, e.name))
    .filter((dir) => fs.existsSync(path.join(dir, MARKER)));
}

/** Decide, per marked stage, whether it is removable and why not. */
function planGc(root, { keep = KEEP_NEWEST, references = processReferences } = {}) {
  const stages = listStages(root).map((dir) => ({ dir, marker: readMarker(dir), reason: null }));
  for (const kind of KINDS) {
    stages.filter((s) => kind.test(path.basename(s.dir)))
      .sort((a, b) => b.marker.created - a.marker.created)
      .slice(0, keep)
      .forEach((s) => { s.reason = `one of the newest ${keep}`; });
  }
  for (const s of stages) {
    if (s.reason) continue;
    const exits = Object.values(s.marker.gates);
    if (!s.marker.resolved && exits.length === 0) s.reason = 'no gate result recorded';
    else if (!s.marker.resolved && exits.some((code) => code !== 0)) s.reason = 'unresolved failure';
    else if (references(s.dir).length) s.reason = 'in use by a process';
  }
  // A retained stage may point into a candidate; repeat until nothing changes.
  for (let changed = true; changed;) {
    changed = false;
    for (const s of stages.filter((x) => !x.reason)) {
      if (stages.some((other) => other.reason && linksInto(other.dir, s.dir))) {
        s.reason = 'linked from a retained stage';
        changed = true;
      }
    }
  }
  return stages;
}

const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', '.git', '.vite', '.cache', '.svelte-kit']);
const EVIDENCE_DIRS = /(^|\/)(test-results|playwright-report|reports?|logs?|evidence|artifacts)(\/|$)/;
const EVIDENCE_FILES = /\.(log|sha256|dmp|har|trace)$|(results|summary|report|verdict|manifest)[^/]*\.(json|md|txt|xml)$/i;
const FIXTURES = /\.(y4m)$/i;

/** Files worth keeping from a stage: its top level, reports, logs and anything report-like. */
function evidenceFiles(stage) {
  const keep = [];
  const visit = (rel) => {
    for (const entry of fs.readdirSync(path.join(stage, rel), { withFileTypes: true })) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) visit(next);
      } else if (entry.isFile() && !FIXTURES.test(entry.name)) {
        const topLevel = !rel;
        const coverageRaw = /(^|\/)coverage\//.test(next) && !/coverage-summary\.json$/.test(next);
        if (topLevel || (!coverageRaw && (EVIDENCE_FILES.test(next) || EVIDENCE_DIRS.test(rel)))) keep.push(next);
      }
    }
  };
  visit('');
  return keep.sort();
}

/** Archive a stage's evidence and prove the archive matches before returning its path. */
function preserveEvidence(stage, archiveRoot) {
  const files = evidenceFiles(stage);
  fs.mkdirSync(archiveRoot, { recursive: true });
  const archive = path.join(archiveRoot, `${path.basename(stage)}.tar.gz`);
  if (fs.existsSync(archive)) throw new Error(`archive already exists: ${archive}`);
  const list = `${archive}.files`;
  fs.writeFileSync(list, files.map((f) => `${f}\0`).join(''));
  // Unpacked again and compared byte for byte. GNU tar could do that itself (--compare); the tar of macOS cannot, and it
  // takes a list that ends in NUL literally without being told.
  const back = `${archive}.check`;
  const gnu = execFileSync('tar', ['--version']).toString().includes('GNU tar');
  try {
    execFileSync('tar', ['-C', stage, '--null', ...(gnu ? ['--verbatim-files-from'] : []), '-T', list, '-czf', archive]);
    const listed = execFileSync('tar', ['-tzf', archive], { maxBuffer: 1 << 28 }).toString().split('\n').filter(Boolean);
    if (listed.length !== files.length) throw new Error(`archive holds ${listed.length} of ${files.length} files`);
    fs.mkdirSync(back);
    execFileSync('tar', ['-C', back, '-xzf', archive]);
    for (const file of files) {
      if (sha256File(path.join(back, file)) !== sha256File(path.join(stage, file))) throw new Error(`archive differs in ${file}`);
    }
  } catch (error) {
    fs.rmSync(archive, { force: true });
    throw error;
  } finally {
    fs.rmSync(back, { recursive: true, force: true });
    fs.rmSync(list, { force: true });
  }
  fs.writeFileSync(`${archive}.sha256`, `${sha256File(archive)} *${path.basename(archive)}\n`);
  return { archive, files: files.length };
}

function removeStage(stage, archiveRoot) {
  const { archive, files } = preserveEvidence(stage, archiveRoot);
  // rmSync unlinks symlinks and never follows them.
  fs.rmSync(stage, { recursive: true, force: true });
  return { archive, files };
}

function main(argv) {
  const [command, ...args] = argv;
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  if (command === 'deps') {
    const [storeRoot, project, lockfile, source, destination, mode] = args;
    const modules = ensureStore({ storeRoot, project, lockfile, source });
    if (mode === 'symlink') fs.symlinkSync(modules, destination);
    else if (mode === 'link-tree') linkTree(modules, destination);
    else if (mode !== 'adopt') throw new Error('mode must be symlink, link-tree or adopt');
    console.log(`DEPS ${project} ${mode} ${modules}`);
  } else if (command === 'mark') {
    const [stage, gate, code] = args;
    markStage(stage, gate, code === undefined ? undefined : Number(code));
  } else if (command === 'resolve') {
    resolveStage(args[0], args.slice(1).join(' '));
  } else if (command === 'gc') {
    const archiveRoot = option('--archive');
    if (!archiveRoot) throw new Error('--archive <dir> is required');
    const apply = args.includes('--apply');
    for (const s of planGc(args[0])) {
      if (s.reason) console.log(`KEEP ${s.dir} (${s.reason})`);
      else if (!apply) console.log(`WOULD_REMOVE ${s.dir}`);
      else {
        const { archive, files } = removeStage(s.dir, archiveRoot);
        console.log(`REMOVED ${s.dir} evidence=${files} archive=${archive}`);
      }
    }
  } else {
    throw new Error('usage: stage-hygiene.cjs deps|mark|resolve|gc ...');
  }
}

module.exports = { MARKER, linkTree, fingerprint, ensureStore, markStage, resolveStage, processReferences, planGc, evidenceFiles, preserveEvidence, removeStage };

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`stage-hygiene: ${error.message}`);
    process.exit(1);
  }
}
