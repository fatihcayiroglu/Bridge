// Unit controls for evidence classification. These are NOT simulator evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyNativeOpenConfirmation } from './native-open-confirmation.mjs';

function scenario(options = {}) {
  const facts = {};
  const actions = [];
  let lookups = 0, processReads = 0, pageReads = 0, accepted = false;
  return {
    facts, actions,
    deps: {
      channelId: 'private-target-id', facts,
      command: async (method, route, body) => {
        actions.push([method, route, body]);
        if (route === '/appium/settings') return null;
        if (route === '/elements') {
          if (body?.value?.includes('XCUIElementTypeButton')) {
            return options.unhittableOpen ? [] : [{ ELEMENT: 'native-open-btn' }];
          }
          lookups += 1;
          if (accepted && !options.stuckAlert) return [];
          if (options.preexisting || (lookups > 1 && !options.noAlert)) return [{ ELEMENT: 'native-alert' }];
          return [];
        }
        if (route === '/alert/text') return options.wrongApp ? 'Open in another app?' : 'Open in “Bridge”?';
        throw new Error('Unexpected native command');
      },
      native: async (name, args) => {
        actions.push([name, args]);
        if (name === 'activeAppInfo') {
          processReads += 1;
          return { bundleId: options.foreignProcess ? 'other.bundle' : 'com.bridge.app',
            pid: options.missingPid ? null : (options.coldRestart && processReads > 1) ||
              (options.lateRestart && processReads > 2) ? 200 : 100 };
        }
        if (name === 'alert' && args.action === 'getButtons') return options.wrongButtons ? ['OK', 'Cancel'] : ['Open', 'Cancel'];
        if (name === 'alert' && args.action === 'accept') {
          assert.deepEqual(args, { action: 'accept', buttonLabel: 'Open' });
          accepted = true;
          return null;
        }
        throw new Error('Unexpected native method');
      },
      nativeContext: async () => { actions.push(['native-context']); },
      webContext: async () => { actions.push(['actual-webview']); },
      js: async () => ++pageReads === 1 ? !options.alreadyActive : !options.wrongTarget,
      until: async (check, label) => {
        if (!await check()) throw new Error(`Unverified: ${label}`);
      },
      openUrl: async url => {
        assert.equal(url, 'com.bridge.app://channel/private-target-id');
        actions.push(['OS-openurl']);
        if (options.osFailure) throw new Error('OS open request failed');
      },
    },
  };
}

test('requires observed native confirmation and explicit Open before same-process actual-channel evidence', async () => {
  const run = scenario();
  await verifyNativeOpenConfirmation(run.deps);
  assert.equal(run.facts.nativeAlertObserved, true);
  assert.equal(run.facts.openButtonAccepted, true);
  assert.equal(run.facts.sameProcessResumed, true);
  assert.equal(run.facts.targetChannelActive, true);
  assert.equal(run.facts.finalProcessMatches, true);
  assert(run.actions.findIndex(a => a[0] === 'OS-openurl') <
    run.actions.findIndex(a => a[0] === 'alert' && a[1].action === 'accept'));
  const serialized = JSON.stringify(run.facts);
  assert(!serialized.includes('private-target-id'));
  assert(!serialized.includes('com.bridge.app'));
  assert(!serialized.includes('Open in'));
});

test('a channel that never opens still fails, with a record of where the link stopped', async () => {
  const run = scenario({ wrongTarget: true });
  const { js } = run.deps;
  const record = { targetListed: true, linksNotTaken: 0, intents: { intents: [{ stages: ['received'] }] } };
  run.deps.js = async (fn, ...args) => /linksNotTaken/.test(String(fn)) ? record : js(fn, ...args);
  await assert.rejects(verifyNativeOpenConfirmation(run.deps), /OS-requested channel active/);
  assert.deepEqual(run.facts.linkFailure, record);
  assert.notEqual(run.facts.targetChannelActive, true);

  // An unreadable page does not replace the reason of the failure.
  const lost = scenario({ wrongTarget: true });
  const read = lost.deps.js;
  lost.deps.js = async (fn, ...args) => {
    if (/linksNotTaken/.test(String(fn))) throw new Error('page is gone');
    return read(fn, ...args);
  };
  await assert.rejects(verifyNativeOpenConfirmation(lost.deps), /OS-requested channel active/);
  assert.deepEqual(lost.facts.linkFailure, { probeFailed: true });
});

for (const [name, options] of [
  ['a channel already active before the link', { alreadyActive: true }],
  ['an unrelated foreground app', { foreignProcess: true }],
  ['missing native process identity', { missingPid: true }],
  ['an alert that predates the OS request', { preexisting: true }],
  ['no observed system confirmation', { noAlert: true }],
  ['a confirmation naming another app', { wrongApp: true }],
  ['an unknown native confirmation action', { wrongButtons: true }],
  ['an Open button that never becomes hittable', { unhittableOpen: true }],
  ['an alert that never dismisses after Open', { stuckAlert: true }],
  ['a cold restart immediately after Open', { coldRestart: true }],
  ['a restart during WebView discovery', { lateRestart: true }],
  ['a visible but incorrect target channel', { wrongTarget: true }],
  ['a failed OS request', { osFailure: true }],
]) {
  test(`refuses ${name}`, async () => {
    const run = scenario(options);
    await assert.rejects(verifyNativeOpenConfirmation(run.deps));
    assert.notEqual(run.facts.finalProcessMatches, true);
    if (options.wrongApp || options.wrongButtons || options.preexisting || options.noAlert) {
      assert(!run.actions.some(a => a[0] === 'alert' && a[1].action === 'accept'));
    }
  });
}
