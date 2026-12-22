'use strict';

// P7 log privacy (Debug builds): Capacitor's own native-bridge.js echoes plugin call OPTIONS and
// RESULTS to the WebView console when logging is on. Android forwards every console message to
// logcat; iOS forwards console.error to the native log and shows the rest in the Web Inspector.
// mobile/capacitor-log-redaction.ts replaces that echo with names, ids, ok/failed and the error code.
//
// The decisive tests run the REAL installed native-bridge.js (iOS and Android copies) with logging
// on, make a call carrying secret options, and return secret results:
//   - NEGATIVE CONTROL: without the redaction the secrets appear in console output;
//   - with it, they do not, while plugin, method, callback id and error code still do.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '../..');
const BRIDGES = {
  ios: path.join(ROOT, 'node_modules/@capacitor/ios/Capacitor/Capacitor/assets/native-bridge.js'),
  android: path.join(ROOT, 'node_modules/@capacitor/android/capacitor/src/main/assets/native-bridge.js'),
};
// The module as shipped in the bundle (TypeScript compiled by esbuild, as setup.js does).
const redactionModule = (() => {
  const out = esbuild.buildSync({ entryPoints: [path.join(ROOT, 'mobile/capacitor-log-redaction.ts')], bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent' });
  const m = { exports: {} };
  new Function('module', 'exports', out.outputFiles[0].text)(m, m.exports);
  return m.exports;
})();

const SECRET_OPTION = 'PLAINTEXT-sent-to-encrypt-7f3a';
const SECRET_RESULT = 'DECRYPTED-history-or-preference-91bc';
const SECRET_ERROR = 'error-message-with-user-data-55e1';

function runBridge(platform, { redact }) {
  const lines = [];
  const rec = (level) => (...args) => lines.push(`${level} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`);
  const consoleObj = { log: rec('log'), info: rec('info'), debug: rec('debug'), warn: rec('warn'), error: rec('error'), trace: rec('trace'),
    dir: rec('dir'), groupCollapsed: rec('group'), groupEnd: () => {} };
  const posted = [];
  const win = { console: consoleObj, Capacitor: { isLoggingEnabled: true, Plugins: {}, DEBUG: true }, setTimeout, clearTimeout,
    addEventListener() {}, location: { href: 'https://localhost/' } };
  if (platform === 'android') win.androidBridge = { postMessage: (s) => posted.push(JSON.parse(s)) };
  else win.webkit = { messageHandlers: { bridge: { postMessage: (d) => posted.push(d) } } };
  // Inert DOM stand-ins: native-bridge.js patches document.cookie and XMLHttpRequest at startup.
  // prompt(): iOS synchronous config probes; 'false' keeps cookie/HTTP patching off.
  class Doc { get cookie() { return ''; } set cookie(_v) {} }
  class XHR { abort() {} open() {} send() {} setRequestHeader() {} getAllResponseHeaders() { return ''; } getResponseHeader() { return null; } }
  Object.assign(win, { Document: Doc, HTMLDocument: Doc, document: Object.assign(new Doc(), { addEventListener() {} }), XMLHttpRequest: XHR,
    navigator: { userAgent: 'test' }, prompt: () => 'false', fetch: () => Promise.reject(new Error('no network')), Headers: class {}, Request: class {}, Response: class {}, URL, Promise, Error, JSON, Object, Map, Math, String, Array });
  win.globalThis = win; win.window = win;
  vm.runInNewContext(fs.readFileSync(BRIDGES[platform], 'utf8'), win);
  const cap = win.Capacitor;
  expect(cap.getPlatform()).toBe(platform);
  if (redact) expect(redactionModule.installRedactedCapacitorEcho(cap, consoleObj)).toBe(true);
  // A call with secret options, answered with a secret result; then a failing call.
  const ok = cap.nativePromise('BridgeLocalFirstCrypto', 'encrypt', { plaintext: SECRET_OPTION });
  const call1 = posted.find((p) => p.methodName === 'encrypt');
  cap.fromNative({ callbackId: call1.callbackId, pluginId: 'BridgeLocalFirstCrypto', methodName: 'encrypt', success: true, data: { value: SECRET_RESULT } });
  const bad = cap.nativePromise('BridgeNavigationStore', 'readAll', {});
  const call2 = posted.find((p) => p.methodName === 'readAll');
  cap.fromNative({ callbackId: call2.callbackId, pluginId: 'BridgeNavigationStore', methodName: 'readAll', success: false,
    error: { message: SECRET_ERROR, code: 'LOCAL_CRYPTO_INVALID', data: { detail: SECRET_ERROR } } });
  return { lines, ok, bad, call1, call2 };
}

describe('Capacitor call/result echo redaction (real native-bridge.js)', () => {
  test.each(['ios', 'android'])('%s NEGATIVE CONTROL: without the redaction the echo carries options and results', async (platform) => {
    const { lines, ok, bad } = runBridge(platform, { redact: false });
    const text = lines.join('\n');
    expect(text).toContain(SECRET_OPTION);
    expect(text).toContain(SECRET_RESULT);
    expect(text).toContain(SECRET_ERROR);
    await expect(ok).resolves.toEqual({ value: SECRET_RESULT });
    await expect(bad).rejects.toMatchObject({ code: 'LOCAL_CRYPTO_INVALID' });
  });

  test.each(['ios', 'android'])('%s: with the redaction no option, result or error message is echoed; names, ids and code remain', async (platform) => {
    const { lines, ok, bad, call1, call2 } = runBridge(platform, { redact: true });
    const text = lines.join('\n');
    for (const secret of [SECRET_OPTION, SECRET_RESULT, SECRET_ERROR]) expect(text).not.toContain(secret);
    expect(lines).toEqual(expect.arrayContaining([
      `debug [cap] native BridgeLocalFirstCrypto.encrypt (#${call1.callbackId})`,
      `debug [cap] result BridgeLocalFirstCrypto.encrypt (#${call1.callbackId}) ok`,
      `debug [cap] native BridgeNavigationStore.readAll (#${call2.callbackId})`,
      `warn [cap] result BridgeNavigationStore.readAll (#${call2.callbackId}) failed code=LOCAL_CRYPTO_INVALID`,
    ]));
    // The app still receives the real result and error unchanged.
    await expect(ok).resolves.toEqual({ value: SECRET_RESULT });
    await expect(bad).rejects.toMatchObject({ code: 'LOCAL_CRYPTO_INVALID', message: SECRET_ERROR });
  });
});

describe('describeCapacitorEcho / installRedactedCapacitorEcho', () => {
  const { describeCapacitorEcho, installRedactedCapacitorEcho } = redactionModule;
  test('malformed names, ids and codes are replaced, never echoed', () => {
    expect(describeCapacitorEcho('native', { pluginId: 'A b<script>', methodName: SECRET_OPTION + ' x', callbackId: 'id with spaces', options: { x: SECRET_OPTION } }))
      .toBe('[cap] native ?.? (#?)');
    expect(describeCapacitorEcho('result', { pluginId: 'P', methodName: 'm', callbackId: 12, success: false, error: { code: 'has space ' + SECRET_ERROR } }))
      .toBe('[cap] result P.m (#12) failed code=none');
    expect(describeCapacitorEcho('result', null)).toBe('[cap] result ?.? (#?) ok');
  });
  test('idempotent; refuses a non-object', () => {
    const out = { debug: jest.fn(), warn: jest.fn() };
    const cap = {};
    expect(installRedactedCapacitorEcho(cap, out)).toBe(true);
    const first = cap.logToNative;
    expect(installRedactedCapacitorEcho(cap, out)).toBe(true);
    expect(cap.logToNative).toBe(first);
    expect(installRedactedCapacitorEcho(undefined, out)).toBe(false);
  });
});

describe('the shipped bundle installs the redaction before any plugin is touched', () => {
  test('capacitor-bridge.js calls installRedactedCapacitorEcho(Capacitor) before reading Capacitor.Plugins', () => {
    const js = fs.readFileSync(path.join(ROOT, 'mobile/capacitor-bridge.js'), 'utf8');
    const install = js.indexOf('installRedactedCapacitorEcho(Capacitor);');
    const plugins = js.indexOf('= Capacitor.Plugins');
    expect(install).toBeGreaterThan(0);
    expect(plugins).toBeGreaterThan(install);
    expect(js.slice(0, install)).not.toMatch(/Capacitor\.Plugins|nativePromise|toNative\(/);
  });
});
