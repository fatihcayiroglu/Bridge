'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Execute the production primary command phase. Only the native command is
// stubbed; real Bash redirection, status capture and evidence files are used.
// These command-status controls are not iOS delivery acceptance.
function runPrimary(status) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-ios-command-'));
  try {
    const source = fs.readFileSync(path.resolve(__dirname, '../../e2e/ios/run-simulator-smoke.sh'), 'utf8');
    const start = source.indexOf('  step "opening com.bridge.app://channel/p4-ios-smoke-channel"');
    const end = source.indexOf('  # The UI-automated path issues exactly one URL.', start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const phase = source.slice(start, end);
    const shell = `set -uo pipefail
OUT=.; UDID=disposable-simulator; requested_status=$1
step() { :; }
limit() {
  printf '%s\\n' "$*" >> calls.log
  for line in 1 2 3 4 5 6; do printf 'native-output-%s\\n' "$line"; done
  printf '%s\\n' native-error >&2
  return "$requested_status"
}
${phase}
`;
    const result = spawnSync('bash', ['-c', shell, 'ios-command-test', String(status)], {
      cwd: root, encoding: 'utf8', timeout: 5000,
    });
    if (result.error) throw result.error;
    expect(result.status).toBe(0);
    return { output: result.stdout, calls: fs.readFileSync(path.join(root, 'calls.log'), 'utf8').trim().split('\n'),
      metadata: fs.existsSync(path.join(root, 'primary-openurl.json'))
        ? JSON.parse(fs.readFileSync(path.join(root, 'primary-openurl.json'), 'utf8')) : null,
      retained: fs.existsSync(path.join(root, 'primary-openurl.log'))
        ? fs.readFileSync(path.join(root, 'primary-openurl.log'), 'utf8') : null };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

it.each([0, 17, 142])('retains actual primary exit status %s and all output without retry or larger timeout', status => {
  const result = runPrimary(status);
  expect(result.calls).toEqual(['120 xcrun simctl openurl disposable-simulator com.bridge.app://channel/p4-ios-smoke-channel']);
  expect(result.metadata).toEqual({ exitStatus: status, elapsedSeconds: expect.any(Number), timeoutSeconds: 120 });
  expect(result.metadata.elapsedSeconds).toBeGreaterThanOrEqual(0);
  expect(result.retained).toBe([1, 2, 3, 4, 5, 6].map(n => `native-output-${n}\n`).join('') + 'native-error\n');
  expect(result.output).toBe('native-output-5\nnative-output-6\nnative-error\n');
});
it('never manufactures application dispatch evidence from a successful command', () => {
  const result = runPrimary(0);
  expect(result.calls).toHaveLength(1);
  expect(result.output).not.toContain('Deep link dispatched: navigate:channel');
});
