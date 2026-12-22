'use strict';

// P7 log privacy, iOS route R2: rejection payloads in the native log (Debug builds).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { planIosRejectionLog, redactIosRejectionLog, RAW_ERROR, SAFE_ERROR, RELATIVE } = require('../scripts/redact-ios-rejection-log.js');

const ROOT = path.resolve(__dirname, '../..');
const PKG = path.join('node_modules', '@capacitor', 'ios', 'package.json');
const roots = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-ios-r2-'));
  roots.push(root);
  for (const rel of [PKG, RELATIVE]) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), path.join(root, rel));
  }
  const f = path.join(root, RELATIVE);
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(SAFE_ERROR, RAW_ERROR)); // shipped shape
  return root;
}
const read = (root) => fs.readFileSync(path.join(root, RELATIVE), 'utf8');
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

test('NEGATIVE CONTROL: the shipped SDK prints the rejection JSON (message and data)', () => {
  const src = read(fixture());
  expect(src).toContain(RAW_ERROR);
  expect(src).toMatch(/"message": self\.errorMessage/); // what the payload carries
});

test('redaction keeps plugin, method and code; drops the payload; idempotent', () => {
  const root = fixture();
  expect(redactIosRejectionLog(root)).toEqual({ changed: true });
  const src = read(root);
  expect(src).toContain(SAFE_ERROR);
  expect(src).not.toContain('payload.prefix(512)');
  expect(src).toMatch(/func jsonPayload\(\) -> String \{[\s\S]*return payload/); // the app still receives the payload
  expect(redactIosRejectionLog(root)).toEqual({ changed: false });
  // Symbols used by the replacement already exist in JSResultError (compile safety without swiftc).
  expect(src).toMatch(/struct JSResultError: JSResultProtocol \{\s*let call: JSCall[\s\S]*let errorCode: String\?/);
  expect(src).toMatch(/\\\(call\.pluginId\) - \\\(call\.method\)/);
});

test.each([
  ['an unreviewed SDK version', (root) => fs.writeFileSync(path.join(root, PKG), JSON.stringify({ version: '8.4.4' })), /SDK_REVIEW_REQUIRED/],
  ['an unreviewed edit elsewhere in JS.swift', (root) => fs.appendFileSync(path.join(root, RELATIVE), '\n// x\n'), /SOURCE_REVIEW_REQUIRED/],
  ['a different change to the logger line', (root) => {
    const f = path.join(root, RELATIVE);
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('payload.prefix(512)', 'payload'));
  }, /SOURCE_REVIEW_REQUIRED/],
])('fails closed for %s without writing', (_l, mutate, error) => {
  const root = fixture();
  mutate(root);
  const before = read(root);
  expect(() => planIosRejectionLog(root)).toThrow(error);
  expect(read(root)).toBe(before);
});

test('refuses a symlinked dependency root', () => {
  const target = fixture();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-ios-r2-shared-'));
  roots.push(root);
  fs.symlinkSync(path.join(target, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  expect(() => planIosRejectionLog(root)).toThrow('IOS_REJECTION_LOG_SHARED_DEPENDENCY_ROOT');
});
