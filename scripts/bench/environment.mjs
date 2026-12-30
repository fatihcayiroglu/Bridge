// scripts/bench/environment.mjs — the hardware and software a measurement ran on (directive 43: documented hardware).
//
// Only what decides a number is recorded: CPU model and count, memory, OS, runtime, the commit. No host name, user
// name, address or path, so a result file can be shared as it is.
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

export function environment({ browser = null, database = null } = {}) {
  const cpus = os.cpus();
  let commit = null;
  try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* not a checkout */ }
  return {
    cpu: cpus[0]?.model?.replace(/\s+/g, ' ').trim() ?? 'unknown',
    cores: cpus.length,
    memoryGiB: Math.round(os.totalmem() / 2 ** 30),
    os: `${os.type()} ${os.release()}`,
    arch: os.arch(),
    node: process.version,
    ci: process.env.CI === 'true' ? (process.env.GITHUB_ACTIONS === 'true' ? 'github-actions' : 'ci') : null,
    browser, database, commit,
  };
}

/** Two environments are the same machine class when everything but the commit matches. */
export function sameEnvironment(a, b) {
  const keys = ['cpu', 'cores', 'memoryGiB', 'os', 'arch', 'node', 'ci', 'browser', 'database'];
  return keys.filter((k) => JSON.stringify(a?.[k] ?? null) !== JSON.stringify(b?.[k] ?? null));
}

/** A workload is named by what it does, and fingerprinted so two runs can be shown to have done the same. */
export function workload(name, parameters) {
  const canonical = JSON.stringify(Object.keys(parameters).sort().map((k) => [k, parameters[k]]));
  return { name, parameters, fingerprint: createHash('sha256').update(`${name}\n${canonical}`).digest('hex').slice(0, 16) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.stdout.write(`${JSON.stringify(environment(), null, 2)}\n`);
}
