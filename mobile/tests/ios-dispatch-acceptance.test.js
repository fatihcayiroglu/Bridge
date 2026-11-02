'use strict';
const { classifyDispatch } = require('../../e2e/ios/classify-dispatch.cjs');

describe('real iOS internal dispatch acceptance', () => {
  it.each([
    [true, true, true, 'PASS'], [true, true, false, 'PASS'],
    [true, false, true, 'PASS'], [true, false, false, 'PASS'],
    // Regression: #726 run41350498296 iOS18.5 accepted the real alert and
    // foregrounded the same app, but never logged actual internal dispatch.
    [false, true, true, 'FAIL'], [false, false, true, 'FAIL'],
    [false, true, false, 'UNVERIFIED'], [false, false, false, 'FAIL'],
  ])('dispatch=%s alert=%s real UI driver=%s -> %s', (dispatchObserved, systemAlertObserved, uiAutomationEnabled, expected) => {
    expect(classifyDispatch({ dispatchObserved, systemAlertObserved, uiAutomationEnabled })).toBe(expected);
  });
  it.each([undefined, 'true', 1])('refuses ambiguous evidence instead of guessing: %s', value => {
    expect(() => classifyDispatch({ dispatchObserved: value, systemAlertObserved: true, uiAutomationEnabled: true }))
      .toThrow('Dispatch evidence flags must be booleans');
  });
});
