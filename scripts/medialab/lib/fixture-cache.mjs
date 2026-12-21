// One fixture set per generator version and client index, shared by every lab
// run. fixtures.py is deterministic, so regenerating them per work directory
// only multiplied identical hundreds-of-megabyte videos.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const GENERATOR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures.py');

export const defaultCacheRoot = () =>
  process.env.BRIDGE_FIXTURE_CACHE || path.join(os.homedir(), '.cache', 'bridge-media-fixtures');

function runPython(generator, dir, index) {
  const r = spawnSync('python3', [generator, dir, String(index)], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`fixtures: ${r.stderr || r.error?.message}`);
}

export function cachedFixtures(index, { root = defaultCacheRoot(), generator = GENERATOR, generate = runPython } = {}) {
  const version = crypto.createHash('sha256').update(fs.readFileSync(generator)).digest('hex').slice(0, 16);
  const dir = path.join(root, version, `client-${index}`);
  const wav = path.join(dir, `tone-${index}.wav`);
  const y4m = path.join(dir, `video-${index}.y4m`);
  if (!fs.existsSync(dir)) {
    // Generate beside the final location and rename, so a concurrent or
    // interrupted run never exposes a partial file.
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const staging = fs.mkdtempSync(`${dir}.new-`);
    try {
      generate(generator, staging, index);
      for (const file of [wav, y4m]) {
        if (!fs.existsSync(path.join(staging, path.basename(file)))) throw new Error(`fixtures: ${path.basename(file)} was not generated`);
      }
      try {
        fs.renameSync(staging, dir);
      } catch (error) {
        if (!fs.existsSync(dir)) throw error; // otherwise another run won the race
      }
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
  return { wav, y4m, toneHz: 440 + 220 * index };
}
