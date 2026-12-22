/** Locate and run a TypeScript compiler for the Activities build scripts.
 *
 * The builders used to call `spawnSync('tsc', …)`. That only works when `tsc`
 * is on PATH *and* the platform can execute it without a shell: on Windows
 * `tsc` is a `.cmd` shim, so `spawnSync` fails with `status: null` and the
 * builder throws "TypeScript compilation failed: undefined". The compiler
 * itself was installed all along (`server/node_modules/typescript`).
 *
 * Resolution order:
 *   1. `BRIDGE_TSC` (path to tsc.js) — explicit override for CI
 *   2. a `typescript` package resolvable from this file
 *   3. `node_modules/typescript` or `server/node_modules/typescript` in any
 *      ancestor directory (this repo installs TypeScript under `server/`)
 *   4. `tsc` from PATH, in a shell on Windows so the `.cmd` shim resolves
 *
 * No network and no install: this only selects a compiler that is already
 * present.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));

function compilerScript() {
  const override = process.env.BRIDGE_TSC;
  if (override) {
    if (existsSync(override)) return override;
    throw new Error(`BRIDGE_TSC points at a missing file: ${override}`);
  }
  try {
    // Resolves when the caller has node_modules (root or hoisted install).
    return createRequire(import.meta.url).resolve('typescript/lib/tsc.js');
  } catch {
    // Continue with the directory walk.
  }
  let dir = here;
  for (;;) {
    for (const candidate of ['node_modules/typescript/lib/tsc.js', 'server/node_modules/typescript/lib/tsc.js']) {
      const script = join(dir, candidate);
      if (existsSync(script)) return script;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function runTsc(args, options = {}) {
  const script = compilerScript();
  if (script) {
    // Run the compiler with the current Node binary: platform-independent and
    // no dependency on PATH or executable shims.
    return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', ...options });
  }
  return spawnSync('tsc', args, {
    encoding: 'utf8',
    shell: process.platform === 'win32',
    ...options,
  });
}
