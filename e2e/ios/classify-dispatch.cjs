'use strict';

// Foreground, OS routing and accepted confirmation are never app dispatch.
function classifyDispatch({ dispatchObserved, systemAlertObserved, uiAutomationEnabled }) {
  if ([dispatchObserved, systemAlertObserved, uiAutomationEnabled].some(value => typeof value !== 'boolean')) {
    throw new TypeError('Dispatch evidence flags must be booleans');
  }
  if (dispatchObserved) return 'PASS';
  if (uiAutomationEnabled) return 'FAIL';
  return systemAlertObserved ? 'UNVERIFIED' : 'FAIL';
}

module.exports = { classifyDispatch };
if (require.main === module) {
  const flags = process.argv.slice(2);
  if (flags.length !== 3 || flags.some(flag => flag !== '0' && flag !== '1')) {
    throw new TypeError('Expected three 0/1 evidence flags');
  }
  console.log(classifyDispatch({ dispatchObserved: flags[0] === '1',
    systemAlertObserved: flags[1] === '1', uiAutomationEnabled: flags[2] === '1' }));
}
