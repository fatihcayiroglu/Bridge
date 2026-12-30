// Security boundary for the privileged media laboratory.
// Scenario names are code import specifiers. Never derive an import path from
// unvalidated CLI text: this runner may be launched with root/netns privileges.

export const DEFAULT_SCENARIOS = Object.freeze([
  'e2e', 'turn', 'impair', 'netchange', 'failover',
  'lifecycle', 'authz', 'multiuser', 'soak',
]);

// Non-default diagnostics are intentionally opt-in, but must be named here.
// Each entry must have a corresponding scripts/medialab/scenarios/<name>.mjs.
export const ALLOWED_SCENARIOS = Object.freeze([
  ...DEFAULT_SCENARIOS,
  'audio-cost', 'congestion', 'congestion-trace', 'imp04diag', 'media11', 'signaling-resume',
]);
const ALLOWED = new Set(ALLOWED_SCENARIOS);
const OPTIONS = new Set(['--scenarios', '--work', '--out']);

export function parseMediaLabOptions(args) {
  if (!Array.isArray(args) || args.some((v) => typeof v !== 'string')) {
    throw new TypeError('expected an argument list');
  }
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (!OPTIONS.has(key)) throw new Error('unknown media-lab option');
    if (Object.hasOwn(options, key)) throw new Error('duplicate media-lab option');
    if (!value || value.startsWith('--') || value.includes('\0')) {
      throw new Error('media-lab option requires a nonempty value');
    }
    options[key] = value;
  }
  const scenarioText = options['--scenarios'];
  const selected = scenarioText === undefined
    ? [...DEFAULT_SCENARIOS]
    : scenarioText.split(',').map((x) => x.trim());
  if (!selected.length || selected.some((s) => !ALLOWED.has(s))) {
    throw new Error('unknown or invalid media-lab scenario');
  }
  if (new Set(selected).size !== selected.length) {
    throw new Error('duplicate media-lab scenario');
  }
  return {
    selected,
    workDir: options['--work'],
    outDir: options['--out'],
  };
}

export function validScenarioSelection(selected) {
  return Array.isArray(selected) && selected.length > 0 &&
    selected.every((s) => typeof s === 'string' && ALLOWED.has(s)) &&
    new Set(selected).size === selected.length;
}
