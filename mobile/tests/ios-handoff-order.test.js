'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Execute the actual production handoff phase with a real child to wait for,
// real evidence files/grep, and controlled delivery on the next poll turn.
// Command stubs model scheduling only; this is not native acceptance evidence.
function runHandoff(delivery) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-ios-order-'));
  try {
    const source = fs.readFileSync(path.resolve(__dirname, '../../e2e/ios/run-simulator-smoke.sh'), 'utf8');
    const start = source.indexOf('  # The UI-automated path issues exactly one URL.');
    const end = source.indexOf('  kill "$LOGGER"', start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const phase = source.slice(start, end);
    const helper = path.resolve(__dirname, '../../e2e/ios/console-evidence.sh').replace(/\\/g, '/');
    const shell = `set -uo pipefail
. "$1"
delivery=$2; OUT=.; UI_LOG=ui.log; CONSOLE=out.log; CONSOLE_ERR=err.log; UDID=fixture-only
ui_ready=1; IOS_UI_CONFIRMATION_TEST=1; ui_complete=0; ui_fail=0; early_polls=0; polls=0; resends=0
: > "$CONSOLE"; : > "$CONSOLE_ERR"
: > resends.log
printf '%s\\n' 'BRIDGE_UI_CONFIRMATION_ACCEPTED' 'Test Case testAcceptBridgeOpenConfirmation passed' 'Executed 1 test, with 0 failures' > "$UI_LOG"
( [ "$delivery" != failed-driver ] ) & UI_RUNNER=$!
if [ "$delivery" = legacy ]; then wait "$UI_RUNNER"; UI_RUNNER=; IOS_UI_CONFIRMATION_TEST=0; fi
record() {
  if [ "$2" = I08 ]; then
    if [ "$1" = PASS ]; then ui_complete=1; else ui_fail=1; fi
  fi
}
step() { :; }
limit() {
  if [ "$2" = xcrun ] && [ "$3" = simctl ] && [ "$4" = openurl ]; then printf '%s\\n' resend >> resends.log; fi
}
console_has() { ios_console_has "$1" "$CONSOLE" "$CONSOLE_ERR"; }
sleep() {
  [ "$1" = 2 ] || exit 3
  polls=$((polls + 1))
  if [ "$ui_complete" = 0 ]; then early_polls=$((early_polls + 1)); fi
  if [ "$ui_complete" = 1 ] && [ "$delivery" = after-confirmation ]; then
    printf '%s\\n' 'Deep link dispatched: navigate:channel' >> "$CONSOLE"
  fi
}
${phase}
observed=0; console_has 'Deep link dispatched: navigate:channel' && observed=1
resends=$(wc -l < resends.log)
printf '%s %s %s %s %s %s\\n' "$ui_complete" "$ui_fail" "$observed" "$early_polls" "$polls" "$resends"
`;
    const result = spawnSync('bash', ['-c', shell, 'ios-order-test', helper, delivery], {
      cwd: root, encoding: 'utf8', timeout: 5000,
    });
    if (result.error) throw result.error;
    expect(result.status).toBe(0);
    return result.stdout.trim().split(/\s+/).map(Number);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

it('observes delayed native dispatch after the real UI driver prerequisite, within the unchanged poll budget', () => {
  expect(runHandoff('after-confirmation')).toEqual([1, 0, 1, 0, 1, 0]);
});
it('does not infer dispatch from a passing UI test when dispatch never arrives', () => {
  expect(runHandoff('never')).toEqual([1, 0, 0, 0, 15, 0]);
});
it('preserves a failed UI driver and never manufactures native evidence', () => {
  expect(runHandoff('failed-driver')).toEqual([0, 1, 0, 15, 15, 0]);
});
it('preserves the separate legacy diagnostic mode without adding requests to real UI acceptance', () => {
  expect(runHandoff('legacy')).toEqual([0, 0, 0, 30, 30, 1]);
});
