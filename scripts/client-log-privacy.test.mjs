// P7 log privacy: client debug/info logging must not carry user content.
//
// In the packaged mobile apps the client logger emits debug/log/info (BRIDGE_ENV is never
// "production" there; see docs/P7_IOS_LOG_PRIVACY_AUDIT_20261107.md §3.3), and in Debug builds
// those lines reach the device log (iOS native log, Android logcat). BRIDGE_ENV defaults are
// deliberately unchanged; instead, debug/info call sites must not interpolate names, file names,
// message text or similar user content. warn/error are out of scope here (error diagnostics).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CALL = /\b(?:log|logger|_log)\.(?:debug|info|log)\(([^;]*?)\);/g;
const USER_CONTENT = [
  /\.(name|displayName|username|fileName|content|text|body|email|title|topic)\b/,
  /\b(text|content|message|body|fileName|name|title)\s*[,)}]/,
  /\$\{[^}]*\b(name|Name|content|text|title)\b/,
  // camelCase identifiers such as channelName, serverName, messageText, displayTitle.
  /\b[a-z][A-Za-z0-9]*(Name|Content|Text|Title|Email)\b/,
];
// Reviewed exceptions: exact file and argument, with the reason.
const ALLOWED = new Map([
  // The voice echo report the person asked to copy; printed only when the clipboard is refused.
  ['client/js/core/VoiceCheckPanel.svelte', 'text'],
  // Toast fallback when no toast receiver is registered (the message was meant for the screen).
  ['client/js/core/utils.ts', 'message'],
]);

export function userContentCalls(files) {
  const found = [];
  for (const [rel, src] of Object.entries(files)) {
    for (const m of src.matchAll(CALL)) {
      const arg = m[1].trim();
      if (!USER_CONTENT.some((re) => re.test(arg + ')'))) continue;
      if (ALLOWED.get(rel) === arg) continue;
      found.push(`${rel}: ${arg.slice(0, 100)}`);
    }
  }
  return found;
}

function clientSources() {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (!['node_modules', 'dist', 'coverage'].includes(e.name)) walk(p); }
      else if (/\.(ts|svelte)$/.test(e.name) && !/\.test\.ts$/.test(e.name)) out[path.relative(ROOT, p).split(path.sep).join('/')] = fs.readFileSync(p, 'utf8');
    }
  };
  walk(path.join(ROOT, 'client/js'));
  return out;
}

test('client debug/info logging carries no user content (names, file names, text)', () => {
  const files = clientSources();
  const calls = Object.values(files).reduce((n, s) => n + [...s.matchAll(CALL)].length, 0);
  assert.ok(calls >= 50, `the scan is not vacuous (${calls} calls)`);
  assert.deepEqual(userContentCalls(files), []);
  // Every allow-listed exception still exists exactly as reviewed.
  for (const [rel, arg] of ALLOWED) assert.ok([...(files[rel] || '').matchAll(CALL)].some((m) => m[1].trim() === arg), `${rel}: ${arg}`);
});

test('negative controls: the forms removed on 2026-11-07 and similar ones are caught', () => {
  for (const line of [
    'log.info(`Kanal seçildi: #${channel.name}`);',
    "log.info(`Sunucu seçildi: ${server.name?.trim() || server._id}`);",
    "log.info(`Sahne: ${kind}${channelName ? ` (#${channelName})` : ''}`);",
    "log.info(t('file_queued_named', 'x {name}', { name: (data.fileName ?? file.name).slice(0, 40) }));",
    'log.debug(`message: ${msg.content}`);',
    'log.log(user.username);',
    'log.info(text);', // allowed only in VoiceCheckPanel
  ]) assert.equal(userContentCalls({ 'client/js/core/Fixture.svelte': line }).length, 1, line);
  assert.deepEqual(userContentCalls({ 'client/js/core/Fixture.svelte': 'log.info(`Kanal seçildi (${String(channel._id).slice(0, 8)})`);' }), []);
});
