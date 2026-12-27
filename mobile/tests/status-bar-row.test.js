// mobile/tests/status-bar-row.test.js
//
// Measured on Android 14 (WebView 113): the StatusBar plugin lays the page under the status bar unless it is told
// otherwise. The header of a channel was never to be seen, and Android does not make such a window smaller for the
// keyboard, so the composer was behind it. On the screen itself this is journey UI02 of e2e/android.
'use strict';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
function started(platform, overlays = jest.fn().mockResolvedValue(undefined)) {
  const calls = [];
  const StatusBar = {
    setOverlaysWebView: jest.fn((o) => { calls.push(['overlay', o.overlay]); return overlays(o); }),
    setStyle: jest.fn(async (o) => { calls.push(['style', o.style]); }),
    setBackgroundColor: jest.fn(async (o) => { calls.push(['colour', o.color]); }),
  };
  global.Capacitor = { Plugins: { StatusBar }, getPlatform: () => platform };
  window.Capacitor = global.Capacitor;
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
  jest.isolateModules(() => { require('../capacitor-bridge.js'); });
  return calls;
}

test('on Android the page begins below the status bar, and only then is the bar coloured', async () => {
  const calls = started('android');
  await flush();
  expect(calls).toEqual([['overlay', false], ['style', 'Light'], ['colour', '#ffffff']]);
});

test('a device that refuses still gets its colours', async () => {
  const calls = started('android', jest.fn().mockRejectedValue(new Error('no')));
  await flush();
  expect(calls.map(([what]) => what)).toEqual(['overlay', 'style', 'colour']);
});

test('on iOS the page keeps its own safe areas', async () => {
  const calls = started('ios');
  await flush();
  expect(calls.map(([what]) => what)).toEqual(['style', 'colour']);
});
