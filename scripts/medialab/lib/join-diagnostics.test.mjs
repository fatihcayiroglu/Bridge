import test from 'node:test';
import assert from 'node:assert/strict';
import { joinTimeoutError, JOIN_CONSOLE_LINES } from './join-diagnostics.mjs';

const t0 = 1_796_000_000_000;

test('keeps the original reason, UI state and only console lines since the click', () => {
  const cause = new Error("locator.waitFor: Timeout 30000ms exceeded.\nCall log: ...");
  const err = joinTimeoutError(cause, {
    label: 'B', clickedAt: t0,
    console: [
      { t: t0 - 5, type: 'log', text: '[SFU] before click' },
      { t: t0 + 120, type: 'warn', text: '[SFU] Redirect: owner=mn-A' },
      { t: t0 + 900, type: 'error', text: 'SfuError:SETTLING' },
    ],
    ui: { inVoice: false, peers: 0 },
  });
  assert.equal(err.cause, cause);
  assert.match(err.message, /^voice join \(B\) did not complete: locator\.waitFor: Timeout 30000ms exceeded\.;/);
  assert.doesNotMatch(err.message, /Call log/);
  assert.doesNotMatch(err.message, /before click/);
  assert.match(err.message, /ui \{"inVoice":false,"peers":0\}/);
  assert.match(err.message, /console since click \(2\): \+120ms warn: \[SFU\] Redirect: owner=mn-A \| \+900ms error: SfuError:SETTLING$/);
});

test('bounds the console excerpt and truncates long lines', () => {
  const console = Array.from({ length: 30 }, (_, i) => ({ t: t0 + i, type: 'log', text: `line-${i}-${'x'.repeat(300)}` }));
  const err = joinTimeoutError('plain failure', { clickedAt: t0, console, ui: null });
  assert.match(err.message, /^voice join did not complete: plain failure; ui null;/);
  assert.match(err.message, new RegExp(`console since click \\(${JOIN_CONSOLE_LINES}\\)`));
  assert.match(err.message, /line-29-/);
  assert.doesNotMatch(err.message, /line-17-/);
  assert.doesNotMatch(err.message, /x{201}/);
});

test('reports an unavailable UI and an empty console explicitly', () => {
  const err = joinTimeoutError(new Error('Target closed'), {
    clickedAt: Number.NaN, console: undefined, uiError: new Error('page crashed\nstack'),
  });
  assert.match(err.message, /ui unavailable \(page crashed\)/);
  assert.match(err.message, /console since click \(0\): none$/);
  const nonError = joinTimeoutError(new Error('x'), { clickedAt: t0, uiError: 'closed' });
  assert.match(nonError.message, /ui unavailable \(closed\)/);
});

test('consoleExcerpt / formatExcerpt: shared failure excerpt for other lab checks', async () => {
  const { consoleExcerpt, formatExcerpt } = await import('./join-diagnostics.mjs');
  const lines = consoleExcerpt([
    { t: t0 - 1, type: 'log', text: 'before restore' },
    { t: t0 + 50, type: 'warn', text: '[SFU] ICE restart' },
    null,
    { t: t0 + 70, type: 'log', text: '[SFU] resume' },
  ], t0, 1);
  assert.deepEqual(lines, ['+70ms log: [SFU] resume']);
  assert.equal(formatExcerpt('B console since restore', lines), 'B console since restore (1): +70ms log: [SFU] resume');
  assert.equal(formatExcerpt('A console', consoleExcerpt(undefined, t0)), 'A console (0): none');
  assert.equal(consoleExcerpt([{ t: 5, type: 'log', text: 'x' }], Number.NaN).length, 1);
});
