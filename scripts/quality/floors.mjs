#!/usr/bin/env node
// scripts/quality/floors.mjs — no quality threshold may be lowered or removed (directive 46).
//
// docs/quality/floors.json records every coverage threshold of the server and the client, the pinned media
// server version, the audio timing limits in the voice tests and the gate scripts that must exist. The check
// fails when a threshold is lower than recorded or gone, a limit was loosened, a pin moved or a gate was deleted.
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

export function clientThresholds(source) {
  const block = /thresholds:\s*\{([^}]*)\}/.exec(source)?.[1] ?? '';
  return Object.fromEntries([...block.matchAll(/(statements|branches|functions|lines):\s*(\d+(?:\.\d+)?)/g)].map(([, k, n]) => [k, Number(n)]));
}

export function lowered(floor, actual, where) {
  const out = [];
  for (const [key, value] of Object.entries(floor)) {
    if (value !== null && typeof value === 'object') { out.push(...lowered(value, actual?.[key], `${where}.${key}`)); continue; }
    const now = actual?.[key];
    if (typeof now !== 'number') out.push(`${where}.${key}: removed (was ${value})`);
    else if (now < value) out.push(`${where}.${key}: ${now} is below the floor ${value}`);
  }
  return out;
}

export function check({ floors = JSON.parse(read('docs/quality/floors.json')), readFile = read, exists = (p) => existsSync(path.join(ROOT, p)) } = {}) {
  const out = [];
  out.push(...lowered(floors.serverCoverage, JSON.parse(readFile('server/package.json')).jest?.coverageThreshold, 'server coverage'));
  out.push(...lowered(floors.clientCoverage, clientThresholds(readFile('client/vitest.config.mts')), 'client coverage'));
  for (const [where, version] of Object.entries(floors.pinned)) {
    const [file, dotted] = where.split('#');
    const value = dotted.split('.').reduce((o, k) => o?.[k], JSON.parse(readFile(file)));
    if (value !== version) out.push(`${where}: ${value ?? 'removed'} instead of ${version}`);
  }
  for (const limit of floors.audio) {
    if (!new RegExp(limit.pattern).test(readFile(limit.file))) out.push(`${limit.file}: the limit "${limit.why}" is gone or changed`);
  }
  for (const gate of floors.gates) if (!exists(gate)) out.push(`${gate}: gate script removed`);
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const found = check();
  for (const p of found) console.error(`✗ ${p}`);
  if (found.length) process.exit(1);
  console.log('✅ quality floors: no threshold lowered, no limit loosened, no gate removed.');
}
