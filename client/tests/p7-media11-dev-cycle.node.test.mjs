// client/tests/p7-media11-dev-cycle.node.test.mjs
//
// P7 / MEDIA-11 development cycle — source-contract regression gate.
//
// These assertions are deliberately dependency-free (node:test + fs) because the
// Svelte/Vitest toolchain is not installed in this development snapshot. They do
// NOT replace the browser/component acceptance suites; they lock the defects
// that those suites must still exercise:
//
//   1. AdminPanel log level/refresh passed the DOM event as the session epoch.
//      Every such call was dropped by `_expired(event)`, so the control was dead.
//   2. DmCallPanel left a callee ringing for the full 30 s server timeout when
//      it was already busy. The server supports an immediate decline.
//   3. A caller who hung up before `dm:call:outgoing` arrived left the server-
//      side call ringing until timeout; the cancel must be replayed when the
//      canonical callId arrives.
//   4. A replacement socket cannot own a call the server already retired on the
//      old socket's disconnect. The panel must not keep a dead call on screen.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.resolve(HERE, '..');
const read = (rel) => fs.readFileSync(path.join(CLIENT, rel), 'utf8');

const admin = read('js/admin/AdminPanel.svelte');
const dmCall = read('js/core/DmCallPanel.svelte');

test('AdminPanel log check and refresh never receive the DOM event as an epoch', () => {
  assert.doesNotMatch(
    admin,
    /on(?:change|click)=\{fetchLogs\}/,
    'fetchLogs is used directly as an event handler: the Event becomes `epoch` and `_expired()` drops the request',
  );
  assert.match(
    admin,
    /function reloadLogs\s*\(/,
    'a dedicated reloadLogs() wrapper must capture the current session epoch',
  );
  assert.doesNotMatch(admin, /on(?:change|click)=\{verifyLogs\}/, 'verifyLogs takes an epoch as well');
  assert.match(admin, /onclick=\{checkLogs\}/, 'the check of the log must call checkLogs');
  assert.match(admin, /onclick=\{reloadLogs\}/, 'log refresh must call reloadLogs');
});

test('DmCallPanel declines a second incoming call instead of leaving the caller ringing', () => {
  assert.match(dmCall, /OUTBOUND\.decline,\s*callIdPayload\(call\.callId\)/);
  // The duplicate of the call already on screen must not be declined.
  assert.match(dmCall, /call\.callId\s*!==\s*_session\.callId/);
});

test('DmCallPanel replays a caller cancel when the server callId arrives late', () => {
  assert.match(dmCall, /_pendingCallerCancel/);
  assert.match(dmCall, /out\.toUserId\s*===\s*_pendingCallerCancel/);
  assert.match(dmCall, /OUTBOUND\.end,\s*callIdPayload\(out\.callId\)/);
});

test('DmCallPanel retires a live call when the socket object is replaced', () => {
  assert.match(dmCall, /const replacing\s*=\s*_bound\s*!==\s*null\s*&&\s*socket\s*!==\s*null/);
  assert.match(dmCall, /if\s*\(replacing\s*&&\s*_session\)/);
  // A ringing callee must be released on the server too, not only locally.
  assert.match(dmCall, /callStatus\s*===\s*'ringing'/);
  assert.match(dmCall, /_endLocally\(\)/);
});
