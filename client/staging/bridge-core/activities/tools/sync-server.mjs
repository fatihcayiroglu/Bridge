#!/usr/bin/env node
/**
 * Copies the shared world geography and the ten games into the server, which cannot import from
 * client/staging (its TypeScript root is server/). The staged file stays the one
 * source of truth; server/tests/social-world.test.ts fails when a copy is stale.
 * The modules that the web pages load are compiled from the same files, so they are made anew too.
 * Usage (repo root): node client/staging/bridge-core/activities/tools/sync-server.mjs
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const from = resolve(here, '..');
const to = resolve(here, '../../../../../server/lib/social-world');
const GAMES = ['trig', 'kit', 'scene', 'match', 'golf', 'pool', 'tower', 'kart', 'parkour', 'football', 'hideseek', 'dodgeball', 'escape', 'lastone', 'index'];
mkdirSync(join(to, 'games'), { recursive: true });
for (const name of ['catalog.ts', 'world-map.ts', ...GAMES.map(g => `games/${g}.ts`)]) {
  const source = readFileSync(join(from, name), 'utf8').replace(/\r\n/g, '\n');
  const header = `// COPY of client/staging/bridge-core/activities/${name}: edit that file, then run tools/sync-server.mjs there.\n`;
  writeFileSync(join(to, name), header + source.replace(/from '(\.\/[a-z-]+)\.ts'/g, "from '$1'"));
}
await import('../online/build-online.mjs');
