'use strict';

// P7 log privacy (Android Debug builds): Capacitor Android's native logcat lines for plugin call
// OPTIONS (Bridge.callPluginMethod) and rejection PAYLOADS (MessageHandler.sendResponseMessage)
// are rewritten in the SDK source the app compiles, keeping callback id, plugin, method and code.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { redactAndroidPluginLogs, AndroidLogRedactionError, EDITS, SDK_SRC } = require('../scripts/redact-android-plugin-logs.js');
const { applyAndroidOverlay } = require('../scripts/apply-android-overlay.js');

const ROOT = path.resolve(__dirname, '../..');
const SDK_PKG = path.join('node_modules', '@capacitor', 'android', 'package.json');
const roots = [];

/** A throwaway root with independent copies of the installed SDK files, in their shipped shape. */
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-android-log-'));
  roots.push(root);
  fs.mkdirSync(path.dirname(path.join(root, SDK_PKG)), { recursive: true });
  fs.copyFileSync(path.join(ROOT, SDK_PKG), path.join(root, SDK_PKG));
  for (const e of EDITS) {
    const dest = path.join(root, SDK_SRC, e.file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    // The installed copy may already be redacted by a local sync; reconstruct the shipped shape.
    fs.writeFileSync(dest, fs.readFileSync(path.join(ROOT, SDK_SRC, e.file), 'utf8').replace(e.safe, e.raw));
  }
  return root;
}
const read = (root, file) => fs.readFileSync(path.join(root, SDK_SRC, file), 'utf8');
const payloadLoggers = (src) => src.split('\n').filter((l) => /Logger\.\w+\(/.test(l) || /^\s+"callback: "|methodData/.test(l))
  .filter((l) => /getData\(\)|data\.toString\(\)/.test(l));
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

test('NEGATIVE CONTROL: the shipped SDK logs call options and error payloads', () => {
  const root = fixture();
  expect(read(root, 'Bridge.java')).toContain('", methodData: " +\n                        call.getData().toString()');
  expect(read(root, 'MessageHandler.java')).toContain('Logger.debug("Sending plugin error: " + data.toString());');
});

test('redacts both routes, keeps callback/plugin/method/code, and is idempotent', () => {
  const root = fixture();
  expect(redactAndroidPluginLogs(root)).toEqual({ changed: true, files: ['Bridge.java', 'MessageHandler.java'] });
  const bridge = read(root, 'Bridge.java');
  const handler = read(root, 'MessageHandler.java');
  expect(bridge).toContain('", methodData: [redacted]"');
  expect(bridge).toMatch(/"callback: " \+\s+call\.getCallbackId\(\) \+\s+", pluginId: " \+\s+plugin\.getId\(\) \+\s+", methodName: " \+\s+methodName \+/);
  expect(handler).toContain('" code=" + errorResult.getWrappedResult().optString("code", "")');
  for (const src of [bridge, handler]) expect(payloadLoggers(src)).toEqual([]);
  // Other uses of call data (state saving, not logging) are untouched.
  expect(bridge).toContain('outState.putString(BUNDLE_PLUGIN_CALL_OPTIONS_SAVED_KEY, call.getData().toString());');
  expect(redactAndroidPluginLogs(root)).toEqual({ changed: false, files: [] });
  expect(read(root, 'Bridge.java')).toBe(bridge);
});

test('the replacement uses only APIs that exist in the reviewed SDK source', () => {
  const src = (f) => fs.readFileSync(path.join(ROOT, SDK_SRC, f), 'utf8');
  expect(src('PluginCall.java')).toMatch(/public String getPluginId\(\)/);
  expect(src('PluginCall.java')).toMatch(/public String getMethodName\(\)/);
  expect(src('PluginResult.java')).toMatch(/public JSObject getWrappedResult\(\)/);
  expect(src('JSObject.java')).toMatch(/class JSObject extends JSONObject/); // optString(String, String) is org.json API
  const handler = src('MessageHandler.java');
  expect(handler).toMatch(/public void sendResponseMessage\(PluginCall call, PluginResult successResult, PluginResult errorResult\)/);
  // Balanced parentheses and quotes in each replacement line.
  for (const e of EDITS) {
    const s = e.safe.replace(/"(?:[^"\\]|\\.)*"/g, '""');
    expect((s.match(/\(/g) || []).length).toBe((s.match(/\)/g) || []).length);
    expect((e.safe.match(/"/g) || []).length % 2).toBe(0);
  }
});

test.each([
  ['an SDK version other than the reviewed one', (root) => fs.writeFileSync(path.join(root, SDK_PKG), JSON.stringify({ version: '8.4.4' })), /SDK_REVIEW_REQUIRED/],
  ['an unreviewed change elsewhere in Bridge.java', (root) => fs.appendFileSync(path.join(root, SDK_SRC, 'Bridge.java'), '\n// changed\n'), /SOURCE_REVIEW_REQUIRED: Bridge\.java/],
  ['the logger line already changed differently', (root) => {
    const f = path.join(root, SDK_SRC, 'MessageHandler.java');
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('data.toString());', 'data.toString(2));'));
  }, /SOURCE_REVIEW_REQUIRED: MessageHandler\.java/],
])('fails closed for %s, without changing either file', (_label, mutate, error) => {
  const root = fixture();
  mutate(root);
  const before = EDITS.map((e) => read(root, e.file));
  expect(() => redactAndroidPluginLogs(root)).toThrow(error);
  expect(EDITS.map((e) => read(root, e.file))).toEqual(before);
});

test('refuses a shared (symlinked) dependency root', () => {
  const target = fixture();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-android-log-shared-'));
  roots.push(root);
  fs.symlinkSync(path.join(target, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  expect(() => redactAndroidPluginLogs(root)).toThrow(AndroidLogRedactionError);
  expect(read(target, 'Bridge.java')).toContain('call.getData().toString()\n                );');
});

describe('wired into apply-android-overlay.js (the documented build path)', () => {
  const scaffold = (root) => {
    fs.cpSync(path.join(ROOT, 'mobile/android'), path.join(root, 'mobile/android'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'capacitor.config.js'), path.join(root, 'capacitor.config.js'));
    fs.mkdirSync(path.join(root, 'android/app/src/main'), { recursive: true });
    fs.writeFileSync(path.join(root, 'android/app/build.gradle'), 'template\n');
  };
  test('the overlay redacts the SDK source before the app is built', () => {
    const root = fixture();
    scaffold(root);
    applyAndroidOverlay({ root, log: () => {} });
    expect(read(root, 'Bridge.java')).toContain('", methodData: [redacted]"');
    expect(payloadLoggers(read(root, 'MessageHandler.java'))).toEqual([]);
  });
  test('an unreviewed SDK stops the overlay before any curated file is copied', () => {
    const root = fixture();
    scaffold(root);
    fs.appendFileSync(path.join(root, SDK_SRC, 'Bridge.java'), '\n// changed\n');
    expect(() => applyAndroidOverlay({ root, log: () => {} })).toThrow(/SOURCE_REVIEW_REQUIRED/);
    expect(fs.readFileSync(path.join(root, 'android/app/build.gradle'), 'utf8')).toBe('template\n');
  });
});
