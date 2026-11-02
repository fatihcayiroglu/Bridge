'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const helper = path.resolve(__dirname, '../../e2e/ios/console-evidence.sh').replace(/\\/g, '/');
const marker = 'Deep link dispatched: navigate:channel';
let root; let stdout; let stderr;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-ios-console-'));
  stdout = path.join(root, 'app out.log').replace(/\\/g, '/');
  stderr = path.join(root, 'app err.log').replace(/\\/g, '/');
  fs.writeFileSync(stdout, ''); fs.writeFileSync(stderr, '');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
function contains(needle = marker) {
  const result = spawnSync('bash', ['-c', 'set -uo pipefail; . "$1"; ios_console_has "$2" "$3" "$4"',
    'console-test', helper, needle, stdout, stderr], { encoding: 'utf8', timeout: 5000 });
  if (result.error) throw result.error;
  return result.status;
}
it('demonstrates a quiet pipeline can find the marker yet fail under pipefail', () => {
  fs.writeFileSync(stdout, marker + '\n' + 'x'.repeat(4 * 1024 * 1024));
  const old = spawnSync('bash', ['-c',
    'set -uo pipefail; cat "$1" "$2" | grep -Fq -- "$3"; codes=("${PIPESTATUS[@]}"); printf "%s %s\\n" "${codes[0]}" "${codes[1]}"',
    'legacy-test', stdout, stderr, marker], { encoding: 'utf8', timeout: 5000 });
  if (old.error) throw old.error;
  expect(old.status).toBe(0);
  const [producer, consumer] = old.stdout.trim().split(/\s+/).map(Number);
  expect(consumer).toBe(0); expect(producer).not.toBe(0);
  expect(contains()).toBe(0); // The same evidence is read by the production helper.
});
it('does not infer dispatch from native receipt or accepted confirmation', () => {
  fs.writeFileSync(stdout, '[BridgeURL] native openURL received\n[BridgeURL] proxy accepted=true\nBRIDGE_UI_CONFIRMATION_ACCEPTED');
  expect(contains()).toBe(1);
});
it('finds literal evidence in either file without interpreting shell or regex text', () => {
  fs.writeFileSync(stderr, marker); expect(contains()).toBe(0);
  const literal = '[literal].*$(printf unintended)';
  fs.writeFileSync(stdout, literal); expect(contains(literal)).toBe(0);
  expect(contains('unmatched')).toBe(1);
});
it('refuses missing evidence files and empty probes', () => {
  expect(contains('')).toBe(2);
  fs.unlinkSync(stderr); expect(contains()).toBe(2);
});
it('uses the helper for readiness, the existing poll and final classification', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../e2e/ios/run-simulator-smoke.sh'), 'utf8');
  expect(source).toContain('. e2e/ios/console-evidence.sh || exit 1');
  expect(source).toContain('console_has "Capacitor entegrasyonu hazır — ios"');
  expect(source.match(/console_has "Deep link dispatched: navigate:channel"/g)).toHaveLength(2);
  expect(source).not.toMatch(/console\s*\|\s*grep\s+-q/);
});
