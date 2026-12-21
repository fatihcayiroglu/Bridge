// Generates interop vectors for rust/bridge-core from the PRODUCTION JS modules
// in client/js/core/local-first/ (imported unchanged; nothing is copied).
//
// Run (Node >= 24, from any directory):
//   node --experimental-transform-types rust/interop/gen-vectors.mjs
//
// Determinism: Web Crypto's getRandomValues is replaced by a counter for the
// IVs (the AES-GCM primitive itself is the real Web Crypto one), Date.now() is
// fixed, and every key is imported from fixed bytes. The Rust tests reproduce
// the same IV sequence and clock, so whole records — ciphertext included — must
// match byte for byte.

import { createHash, webcrypto } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const localFirst = new URL('../../client/js/core/local-first/', import.meta.url);
const outDir = new URL('./vectors/', import.meta.url);
mkdirSync(outDir, { recursive: true });

// ── deterministic IVs ──────────────────────────────────────────────────────
let ivCounter = null;
const realGetRandomValues = webcrypto.getRandomValues.bind(webcrypto);
Object.defineProperty(globalThis, 'crypto', {
  configurable: true,
  value: {
    subtle: webcrypto.subtle,
    getRandomValues(array) {
      if (ivCounter === null) return realGetRandomValues(array);
      if (array.length !== 12) throw new Error('unexpected getRandomValues size ' + array.length);
      array.fill(0);
      new DataView(array.buffer, array.byteOffset).setBigUint64(4, BigInt(ivCounter));
      ivCounter += 1;
      return array;
    },
  },
});
const FIXED_NOW = 1_800_000_000_000;
Date.now = () => FIXED_NOW;

const crypto = await import(new URL('crypto.ts', localFirst));
const store = await import(new URL('store.ts', localFirst));
const outbox = await import(new URL('outbox.ts', localFirst));
const oplog = await import(new URL('operation-log.ts', localFirst));
const drafts = await import(new URL('drafts.ts', localFirst));
const history = await import(new URL('history.ts', localFirst));
const localSearch = await import(new URL('local-search.ts', localFirst));

// channel-reconcile.ts imports the browser runtimes; evaluate only its pure decision.
const reconcileSource = readFileSync(new URL('channel-reconcile.ts', localFirst), 'utf8');
const start = reconcileSource.indexOf('function snapshotServer');
const end = reconcileSource.indexOf('export interface ReconcileDeps');
if (start < 0 || end < 0) throw new Error('channel-reconcile.ts layout changed');
const staleLocalChannels = new Function(
  stripTypeScriptTypes(reconcileSource.slice(start, end), { mode: 'strip' }).replace(/^export /gm, '')
    + '\nreturn staleLocalChannels;',
)();

const manifest = { generatedBy: 'rust/interop/gen-vectors.mjs', node: process.version, fixedNow: FIXED_NOW, sources: {} };
for (const file of ['crypto.ts', 'store.ts', 'outbox.ts', 'operation-log.ts', 'channel-reconcile.ts', 'erased-accounts.ts', 'json-snapshot.ts', 'drafts.ts', 'history.ts', 'local-search.ts', '../messages/message-format.ts']) {
  manifest.sources[file] = createHash('sha256').update(readFileSync(new URL(file, localFirst))).digest('hex');
}

const hex = bytes => Buffer.from(bytes).toString('hex');
const b64 = bytes => Buffer.from(bytes).toString('base64');
const KEY_BYTES = Uint8Array.from({ length: 32 }, (_, i) => i);
const importKey = bytes => webcrypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
const key = await importKey(KEY_BYTES);
const errorOf = error => ({ name: error?.name ?? 'Error', message: String(error?.message ?? error) });
const write = (name, value) => writeFileSync(new URL(name, outDir), JSON.stringify(value, null, 1) + '\n');

// ── crypto ─────────────────────────────────────────────────────────────────
function prng(seed) {
  let x = seed >>> 0;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x & 0xff; };
}
const rand = prng(0xb1d6e);
const bigPlain = Uint8Array.from({ length: 100_003 }, rand);
const plaintexts = [
  { label: 'empty', bytes: new Uint8Array(0) },
  { label: 'ascii', bytes: new TextEncoder().encode('hello') },
  { label: 'pad-1', bytes: new TextEncoder().encode('hell') },
  { label: 'utf8', bytes: new TextEncoder().encode('ğüşİöç 😀  ') },
  { label: 'big', bytes: bigPlain },
];
const scopes = ['user:alice:draft:channel%3Ac1', 'user:%F0%9F%98%80:outbox:queue', 'x'.repeat(1002)];
const cryptoVectors = { keyHex: hex(KEY_BYTES), encrypt: [], encryptErrors: [], decrypt: [], json: [], digests: [] };
ivCounter = 1000;
for (const plain of plaintexts) {
  for (const scope of scopes) {
    const iv = ivCounter;
    const envelope = await crypto.encryptLocalBytes(key, plain.bytes, scope);
    cryptoVectors.encrypt.push({ label: plain.label, scope, ivCounter: iv, plaintextB64: b64(plain.bytes), envelope });
  }
}
for (const scope of ['', 'y'.repeat(1003)]) {
  try { await crypto.encryptLocalBytes(key, new Uint8Array(1), scope); throw new Error('expected failure'); }
  catch (error) { cryptoVectors.encryptErrors.push({ scope, error: errorOf(error) }); }
}
const sample = cryptoVectors.encrypt.find(v => v.label === 'pad-1' && v.scope === scopes[0]).envelope;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
// Flip a padding bit of the last data character: atob ignores it, so the bytes are unchanged.
const flipTrailingBit = value => { const i = value.indexOf('=') - 1; return value.slice(0, i) + ALPHABET[ALPHABET.indexOf(value[i]) ^ 1] + value.slice(i + 1); };
const decryptCases = [
  ['valid', sample, scopes[0]],
  ['wrong-scope', sample, scopes[1]],
  ['empty-scope', sample, ''],
  ['tampered-ct', { ...sample, ct: (sample.ct[0] === 'A' ? 'B' : 'A') + sample.ct.slice(1) }, scopes[0]],
  ['non-canonical-trailing-bits', { ...sample, ct: flipTrailingBit(sample.ct) }, scopes[0]],
  ['short-iv', { ...sample, iv: 'AAAAAAAAAAA=' }, scopes[0]],
  ['long-iv', { ...sample, iv: 'AAAAAAAAAAAAAAAAAAAAAA==' }, scopes[0]],
  ['iv-bad-chars', { ...sample, iv: 'AAAAAAAAAAAAAAA-' }, scopes[0]],
  ['ct-bad-length', { ...sample, ct: sample.ct + 'A' }, scopes[0]],
  ['ct-too-much-padding', { ...sample, ct: 'A===' }, scopes[0]],
  ['ct-shorter-than-tag', { ...sample, ct: 'AAAA' }, scopes[0]],
  ['ct-empty', { ...sample, ct: '' }, scopes[0]],
  ['version-2', { ...sample, v: 2 }, scopes[0]],
  ['alg-wrong', { ...sample, alg: 'AES-CBC' }, scopes[0]],
  ['array', [], scopes[0]],
  ['iv-number', { ...sample, iv: 5 }, scopes[0]],
];
for (const [label, envelope, scope] of decryptCases) {
  try {
    const plain = await crypto.decryptLocalBytes(key, envelope, scope);
    cryptoVectors.decrypt.push({ label, envelope, scope, ok: true, plaintextB64: b64(plain) });
  } catch (error) {
    cryptoVectors.decrypt.push({ label, envelope, scope, ok: false, error: errorOf(error) });
  }
}
const jsonValues = [
  { a: 'ctl \u0000\u0001\u001f "q" \\ /    \u007f 😀', n: [0, 1.5, 1e21, 1.5e-7, 123456789012345.6, 1e20, 10000000000000000000, -3, 0.1 + 0.2] },
  [null, true, false, {}, [], '', { z: 1, a: 2, m: { y: [1, { b: 0 }] } }],
  'plain string',
  42,
];
for (const value of jsonValues) {
  const iv = ivCounter;
  const envelope = await crypto.encryptLocalJson(key, value, scopes[0]);
  cryptoVectors.json.push({ ivCounter: iv, scope: scopes[0], stringified: JSON.stringify(value), envelope });
}
for (const input of ['', 'abc', 'token-ğ😀']) cryptoVectors.digests.push({ input, hex: await crypto.localDigestHex(input) });
ivCounter = null;
write('crypto.json', cryptoVectors);

// ── record ids / scopes ────────────────────────────────────────────────────
const idInputs = ['alice', 'a b', 'ü|:%&=?#/', '😀', "!'()*~-_.", 'x'.repeat(512), 'x'.repeat(513), '😀'.repeat(256), '😀'.repeat(257), '', '\u0000\t'];
const records = [];
for (const userId of idInputs) {
  for (const recordId of ['queue', 'channel:c1', '😀'.repeat(257), '']) {
    for (const namespace of ['draft', 'search-meta']) {
      const row = { userId, namespace, recordId };
      try {
        Object.assign(row, {
          id: store.localRecordId(userId, namespace, recordId),
          scope: store.localRecordScope(userId, namespace, recordId),
          userPrefix: store.localUserPrefix(userId),
          namespacePrefix: store.localNamespacePrefix(userId, namespace),
        });
      } catch (error) { row.error = errorOf(error); }
      records.push(row);
    }
  }
}
write('records.json', { records });

// ── outbox ─────────────────────────────────────────────────────────────────
const USER = 'user-1';
function entry(ackId, createdAt, extra = {}) {
  return { ackId, userId: USER, channelId: 'c1', serverId: 's1', draftKind: 'channel', messageType: 'normal',
    content: 'hello', createdAt, state: 'queued', attempts: 0, ...extra };
}
const sticker = { messageType: 'sticker', stickerPackId: 'p1', stickerId: 'st1',
  stickerSnapshot: { id: 'st1', packId: 'p1', name: 'Wave', url: 'https://cdn/s.png', width: 160, height: 160 } };
const file = { messageType: 'file', fileUrl: 'https://cdn/f', fileName: 'f.txt', fileType: 'text/plain' };

const base = entry('k1', 10);
const mutations = [
  {}, { userId: 'other' }, { ackId: '' }, { ackId: 'x'.repeat(64) }, { ackId: 'x'.repeat(65) }, { ackId: '😀'.repeat(32) },
  { ackId: '😀'.repeat(33) }, { ackId: 5 }, { channelId: '' }, { channelId: 1 }, { serverId: null }, { state: 'sending' },
  { state: 'failed' }, { state: 'applied' }, { messageType: ['normal'] }, { messageType: 'NORMAL' }, { draftKind: 'gdm' },
  { draftKind: ['dm'] }, { draftKind: 'thread' }, { content: '' }, { content: 'x'.repeat(2000) }, { content: 'x'.repeat(2001) },
  { content: '😀'.repeat(1000) }, { content: '😀'.repeat(1001) }, { content: 5 }, { createdAt: -1 }, { createdAt: 0 },
  { createdAt: 1.5 }, { createdAt: '10' }, { createdAt: null }, { attempts: -1 }, { attempts: 2.5 }, { attempts: '1' },
  { lastAttemptAt: 5 }, { lastAttemptAt: null }, { lastAttemptAt: '5' }, { lastError: '' }, { lastError: 0 },
  { replyToId: 'm1' }, { replyToId: null }, { replyPreview: { _id: 'm1' } }, { replyPreview: { _id: '' } },
  { replyPreview: null }, { replyPreview: [] }, { replyPreview: { _id: 'm1', displayName: 3 } },
  { replyPreview: { _id: 'm1', content: 'c', displayName: 'd' } }, file, { ...file, fileUrl: '' }, { ...file, fileName: 7 },
  { ...file, fileType: null }, { messageType: ['file'] }, sticker, { ...sticker, stickerId: '' },
  { ...sticker, stickerSnapshot: null }, { ...sticker, stickerSnapshot: { ...sticker.stickerSnapshot, width: '1' } },
  { ...sticker, stickerSnapshot: { ...sticker.stickerSnapshot, name: 1 } }, { extra: { deep: [1] } },
];
const validation = mutations.map(mutation => {
  const value = { ...base, ...mutation };
  return { entry: value, userId: USER, valid: outbox.validLocalOutboxEntry(value, USER) };
});
validation.push({ entry: null, userId: USER, valid: outbox.validLocalOutboxEntry(null, USER) });
validation.push({ entry: [base], userId: USER, valid: outbox.validLocalOutboxEntry([base], USER) });
{
  const { attempts: _omitted, ...withoutAttempts } = base;
  validation.push({ entry: withoutAttempts, userId: USER, valid: outbox.validLocalOutboxEntry(withoutAttempts, USER) });
}

const applyCases = [];
const applyInputs = [
  [[entry('b', 2), entry('a', 2), entry('c', 1)], []],
  [[entry('b', 2)], [['a', { kind: 'put', entry: entry('a', 2) }], ['b', { kind: 'patch', patch: { state: 'sending', attempts: 1 } }], ['zz', { kind: 'patch', patch: { state: 'failed' } }]]],
  [[entry('b', 2), entry('a_1', 3)], [['b', { kind: 'remove' }], ['a-1', { kind: 'put', entry: entry('a-1', 3) }], ['A-1', { kind: 'put', entry: entry('A-1', 3) }], ['a1', { kind: 'put', entry: entry('a1', 3) }]]],
  [[entry('x', 1, { lastError: 'e' })], [['x', { kind: 'patch', patch: { lastAttemptAt: 9, lastError: 'boom' } }]]],
];
for (const [entries, changes] of applyInputs) {
  applyCases.push({ entries, changes, result: outbox.applyOutboxChanges(entries, new Map(changes)) });
}

const sortIds = ['b', 'a', 'B', 'A', 'a-1', 'a_1', 'a1', 'é', 'e\u0301', 'e', 'z', 'Z', '10', '9', 'k-10', 'k-9', '0f8e', '0F8E', 'ı', 'i', 'İ', 'ä', 'ab', 'a b', '😀', '\uFF61', '~', '_'];
const tieEntries = [...sortIds.map(id => entry(id, 2)), entry('earlier', 1)];
const tieOrder = outbox.applyOutboxChanges(tieEntries, new Map()).map(row => row.ackId);

async function scenario(userId, steps, run) {
  const backend = new store.MemoryRecordBackend();
  const keys = { kind: 'fixed', durable: false, getOrCreate: async () => key, delete: async () => undefined };
  const s = new store.EncryptedLocalStore(userId, backend, keys);
  const out = [];
  ivCounter = 1;
  for (const step of steps) {
    const row = { ...step };
    try { row.result = await run(s, step); } catch (error) { row.error = errorOf(error); }
    row.records = (await backend.listByPrefix('')).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    out.push(row);
  }
  ivCounter = null;
  return out;
}

const legacyState = { entries: [] };
const legacy = {
  read: () => structuredClone(legacyState.entries),
  clear: () => { legacyState.entries = []; },
};
const outboxSteps = [
  { op: 'read' },
  { op: 'put', entry: entry('b-1', 100) },
  { op: 'put', entry: entry('a_1', 100, { ...file, extraField: { nested: [1, 'two'] } }) },
  { op: 'put', entry: entry('a-1', 100, sticker) },
  { op: 'put', entry: entry('A1', 50, { replyToId: 'm0', replyPreview: { _id: 'm0', displayName: 'Ayşe', content: 'ğüşiöç 😀' } }) },
  { op: 'patch', ackId: 'a_1', patch: { state: 'sending', attempts: 1, lastAttemptAt: 123 } },
  { op: 'patch', ackId: 'missing', patch: { state: 'failed' } },
  { op: 'patch', ackId: 'b-1', patch: { attempts: -1 } },
  { op: 'put', entry: entry('b-1', 100) },
  { op: 'restoreAfterRestart' },
  { op: 'restoreAfterRestart' },
  { op: 'patch', ackId: 'A1', patch: { state: 'failed', lastError: 'timeout' } },
  { op: 'remove', ackId: 'b-1' },
  { op: 'remove', ackId: 'never' },
  { op: 'put', entry: entry('bad', 1, { content: 'x'.repeat(2001) }) },
  { op: 'put', entry: entry('other-user', 1, { userId: 'someone-else' }) },
  { op: 'applyChanges', changes: [['n1', { kind: 'put', entry: entry('n1', 1.5) }], ['A1', { kind: 'remove' }], ['a-1', { kind: 'patch', patch: { state: 'sending' } }]] },
  { op: 'write', entries: [entry('w2', 7), entry('w1', 7)] },
  { op: 'write', entries: [entry('d', 1), entry('d', 2)] },
  { op: 'write', entries: Array.from({ length: 101 }, (_, i) => entry('f' + i, i)) },
  { op: 'write', entries: [] },
  { op: 'migrate', legacy: [] },
  { op: 'migrate', legacy: [entry('L2', 2), entry('L1', 1)] },
  { op: 'migrate', legacy: [entry('L1', 1), entry('L2', 2)] },
  { op: 'migrate', legacy: [entry('L3', 3)] },
  { op: 'migrate', legacy: [] },
];
const outboxScenario = await scenario(USER, outboxSteps, async (s, step) => {
  const repo = new outbox.EncryptedOutboxRepository(USER, s);
  switch (step.op) {
    case 'read': return repo.read();
    case 'put': return repo.put(step.entry);
    case 'patch': return repo.patch(step.ackId, step.patch);
    case 'remove': await repo.remove(step.ackId); return null;
    case 'restoreAfterRestart': return repo.restoreAfterRestart();
    case 'applyChanges': return repo.applyChanges(new Map(step.changes));
    case 'write': return repo.write(step.entries);
    case 'migrate': {
      legacyState.entries = structuredClone(step.legacy);
      const result = await repo.migrateLegacy(legacy);
      return { ...result, legacyAfter: legacyState.entries };
    }
    default: throw new Error('unknown step ' + step.op);
  }
});
write('outbox.json', { userId: USER, validation, apply: applyCases, tieOrder: { entries: tieEntries, expected: tieOrder }, scenario: outboxScenario });

// ── operation log ──────────────────────────────────────────────────────────
const opBase = { v: 1, opId: 'probe', userId: USER, channelId: 'c1', targetId: 'm1', kind: 'edit-message', state: 'queued',
  payload: { content: 'fixed', baseVersion: 5 }, createdAt: 10, updatedAt: 20, attempts: 0 };
const opMutations = [
  {}, { kind: 'send-message' }, { kind: ['edit-message'] }, { state: 'done' }, { state: 'applied' }, { createdAt: '10' },
  { createdAt: ' 0x0A ' }, { createdAt: null }, { createdAt: true }, { createdAt: [10] }, { createdAt: [1, 2] },
  { createdAt: '' }, { createdAt: '1e1' }, { createdAt: '10px' }, { createdAt: -1 }, { updatedAt: 9 }, { updatedAt: 'Infinity' },
  { attempts: 1.5 }, { attempts: '3' }, { attempts: null }, { attempts: 2 ** 53 }, { attempts: -1 },
  { opId: '  spaced  ' }, { opId: 12345 }, { opId: 1e21 }, { opId: '' }, { opId: '﻿bom﻿' }, { opId: '\u0085nel' },
  { opId: 'x'.repeat(128) }, { opId: 'x'.repeat(129) }, { opId: '😀'.repeat(64) }, { opId: '😀'.repeat(65) },
  { opId: null }, { opId: [1, null, 'a'] }, { opId: {} }, { userId: 'other' }, { userId: ` ${USER} ` }, { channelId: '   ' },
  { targetId: false }, { lastError: '' }, { lastError: 0 }, { lastError: 7 }, { lastError: 'e'.repeat(600) },
  { lastError: 'é'.repeat(499) + '😀' }, { lastError: { a: 1 } }, { supersededBy: 'next' }, { supersededBy: '' },
  { supersededBy: ' ' }, { supersededBy: 'x'.repeat(129) },
  { payload: null }, { payload: [] }, { payload: 'x' }, { payload: { content: '  ', baseVersion: 1 } },
  { payload: { content: 5, baseVersion: '7' } }, { payload: { content: 'x'.repeat(2001), baseVersion: 1 } },
  { payload: { content: 'ok', baseVersion: 1.5 } }, { payload: { content: 'ok', baseVersion: null } },
  { payload: { content: 'ok' } }, { payload: { content: 'ok', baseVersion: 1, extra: true } },
  { kind: 'delete-message', payload: {} }, { kind: 'delete-message', payload: { reason: null } },
  { kind: 'delete-message', payload: { reason: '  spam  ' } }, { kind: 'delete-message', payload: { reason: '   ' } },
  { kind: 'delete-message', payload: { reason: 'r'.repeat(201) } }, { kind: 'delete-message', payload: { reason: 42 } },
  { kind: 'reaction-state', payload: { emoji: '👍', desired: true } }, { kind: 'reaction-state', payload: { emoji: ' 👍 ', desired: false } },
  { kind: 'reaction-state', payload: { emoji: '👍', desired: 'true' } }, { kind: 'reaction-state', payload: { emoji: '', desired: true } },
  { kind: 'reaction-state', payload: { emoji: '👨‍👩‍👧', desired: true } }, { kind: 'reaction-state', payload: { emoji: '👨‍👩‍👧‍👦', desired: true } },
  { kind: 'reaction-state', payload: { emoji: 7, desired: true } },
];
const normalizeCases = [];
{
  const backend = new store.MemoryRecordBackend();
  const keys = { kind: 'fixed', durable: false, getOrCreate: async () => key, delete: async () => undefined };
  const s = new store.EncryptedLocalStore(USER, backend, keys);
  const log = new oplog.EncryptedOperationLog(USER, s);
  for (const mutation of opMutations) {
    const raw = { ...opBase, ...mutation };
    await s.putJson('oplog', 'probe', raw, 1);
    const row = { raw };
    try { row.result = await log.get('probe'); } catch (error) { row.error = errorOf(error); }
    normalizeCases.push(row);
  }
}

const DAY = 24 * 60 * 60 * 1000;
const op = (opId, kind, payload, extra = {}) => ({ opId, userId: USER, channelId: 'c1', targetId: 'm1', kind, payload, ...extra });
const oplogSteps = [
  { op: 'listAll' },
  { op: 'enqueue', input: op('r1', 'reaction-state', { emoji: '👍', desired: true }), now: 1000 },
  { op: 'enqueue', input: op('r2', 'reaction-state', { emoji: '👍', desired: false }), now: 1100 },
  { op: 'enqueue', input: op('r3', 'reaction-state', { emoji: '🎉', desired: true }), now: 1100 },
  { op: 'transition', opId: 'r2', state: 'sending', patch: { incrementAttempts: true }, now: 1200 },
  { op: 'enqueue', input: op('r4', 'reaction-state', { emoji: '👍', desired: true }), now: 1300 },
  { op: 'enqueue', input: op('e1', 'edit-message', { content: 'v1', baseVersion: 3 }, { createdAt: 900 }), now: 1400 },
  { op: 'enqueue', input: op('e2', 'edit-message', { content: ' v2 ', baseVersion: '3' }), now: 1500 },
  { op: 'enqueue', input: op('e2', 'edit-message', { content: ' v2 ', baseVersion: 3 }), now: 1600 },
  { op: 'enqueue', input: op('e2', 'edit-message', { content: 'other', baseVersion: 3 }), now: 1600 },
  { op: 'enqueue', input: op('  d1  ', 'delete-message', { reason: ' gone ' }, { targetId: 'm2' }), now: 1700 },
  { op: 'enqueue', input: op('bad', 'edit-message', { content: '', baseVersion: 1 }), now: 1700 },
  { op: 'enqueue', input: op('future', 'delete-message', {}, { createdAt: 5000 }), now: 1700 },
  { op: 'enqueue', input: { ...op('x', 'delete-message', {}), userId: 'mallory' }, now: 1700 },
  { op: 'transition', opId: 'r2', state: 'rejected', patch: { lastError: 'forbidden' }, now: 1800 },
  { op: 'transition', opId: 'r2', state: 'queued', patch: {}, now: 1900 },
  { op: 'transition', opId: 'r4', state: 'applied', patch: { lastError: 'ignored?' }, now: 1000 },
  { op: 'transition', opId: 'e2', state: 'sending', patch: { lastError: 'net' }, now: 2000 },
  { op: 'transition', opId: 'e2', state: 'applied', patch: {}, now: 2100 },
  { op: 'transition', opId: 'nope', state: 'applied', patch: {}, now: 2100 },
  { op: 'transition', opId: 'r3', state: 'superseded', patch: { supersededBy: 'manual' }, now: 2200 },
  { op: 'listActive' },
  { op: 'removeTerminal', opId: 'd1' },
  { op: 'removeTerminal', opId: 'r1' },
  { op: 'removeTerminal', opId: 'missing' },
  { op: 'compact', now: 1800 + 7 * DAY },
  { op: 'compact', now: 2101 + 7 * DAY },
  { op: 'get', opId: '  e1 ' },
  ...['\uFF61', '😀', 'é', 'z', 'e\u0301', 'a', 'A'].map((id, index) => ({
    op: 'enqueue', input: op(id, 'delete-message', {}, { targetId: `tie-${index}` }), now: 2101 + 7 * DAY,
  })),
  { op: 'listAll' },
];
const oplogScenario = await scenario(USER, oplogSteps, async (s, step) => {
  const log = new oplog.EncryptedOperationLog(USER, s);
  switch (step.op) {
    case 'listAll': return log.listAll();
    case 'listActive': return log.listActive();
    case 'enqueue': return log.enqueue(step.input, step.now);
    case 'transition': return log.transition(step.opId, step.state, step.patch, step.now);
    case 'removeTerminal': await log.removeTerminal(step.opId); return null;
    case 'compact': return log.compact(step.now);
    case 'get': return log.get(step.opId);
    default: throw new Error('unknown step ' + step.op);
  }
});
write('oplog.json', { userId: USER, normalize: normalizeCases, scenario: oplogScenario });

// Drafts: browser snapshots and ciphertext through writes, migration, and expiry.
const draftServer = 's:ğ /';
const channelDraft = { userId: USER, kind: 'channel', serverId: draftServer, conversationId: 'c:😀%' };
const dmDraft = { userId: USER, kind: 'dm', conversationId: 'd1' };
const gdmDraft = { userId: USER, kind: 'gdm', conversationId: 'g1' };
const legacyDraft = { v: 1, text: 'legacy text', savedAt: 9, attachmentPending: false };
const draftSteps = [
  { op: 'read', identity: channelDraft, now: 10 },
  { op: 'write', identity: channelDraft, text: 'unfinished message é 😀', attachmentPending: false, now: 11.5 },
  { op: 'write', identity: dmDraft, text: '', attachmentPending: true, now: 0 },
  { op: 'channelConversationIds', serverId: draftServer },
  { op: 'migrate', identity: channelDraft, legacy: legacyDraft, now: 12 },
  { op: 'migrate', identity: gdmDraft, legacy: null, now: 12 },
  { op: 'migrate', identity: gdmDraft, legacy: { ...legacyDraft, text: 4 }, now: 12 },
  { op: 'migrate', identity: gdmDraft, legacy: { ...legacyDraft, text: '\ufeff \u3000' }, now: 12 },
  { op: 'migrate', identity: gdmDraft, legacy: legacyDraft, now: 12 },
  { op: 'read', identity: gdmDraft, now: 9 + drafts.LOCAL_DRAFT_MAX_AGE_MS },
  { op: 'read', identity: gdmDraft, now: 10 + drafts.LOCAL_DRAFT_MAX_AGE_MS },
  { op: 'read', identity: dmDraft, now: FIXED_NOW },
  { op: 'write', identity: channelDraft, text: '\ufeff \u3000', attachmentPending: false, now: 12 },
  { op: 'seed', recordId: drafts.localDraftRecordId(channelDraft), value: { ...legacyDraft, attachmentPending: 'yes' }, now: 12 },
  { op: 'read', identity: channelDraft, now: 12 },
  { op: 'seed', recordId: `channel:${encodeURIComponent(draftServer)}:%FF`, value: legacyDraft, now: 12 },
  { op: 'channelConversationIds', serverId: draftServer },
  { op: 'deleteRecord', recordId: `channel:${encodeURIComponent(draftServer)}:%FF` },
  { op: 'read', identity: { ...channelDraft, serverId: '' }, now: 12 },
  { op: 'read', identity: { ...channelDraft, conversationId: '' }, now: 12 },
  { op: 'write', identity: dmDraft, text: 'bad time', attachmentPending: false, now: -1 },
  { op: 'clear', identity: dmDraft },
];
const draftScenario = await scenario(USER, draftSteps, async (s, step) => {
  const repo = new drafts.EncryptedDraftRepository(s);
  switch (step.op) {
    case 'read': return repo.read(step.identity, step.now);
    case 'write': return repo.write(step.identity, step.text, step.attachmentPending, step.now);
    case 'clear': await repo.clear(step.identity); return null;
    case 'channelConversationIds': return repo.channelConversationIds(step.serverId);
    case 'seed': await s.putJson('draft', step.recordId, step.value, step.now); return null;
    case 'deleteRecord': await s.delete('draft', step.recordId); return null;
    case 'migrate': {
      let legacyAfter = step.legacy;
      const result = await repo.migrateLegacy(step.identity, {
        read: () => legacyAfter,
        clear: () => { legacyAfter = null; },
      }, step.now);
      return { result, legacyAfter };
    }
    default: throw new Error('unknown draft step ' + step.op);
  }
});
write('drafts.json', { userId: USER, scenario: draftScenario });

// History: normalization, conflict decisions, ordering, tombstone and expiry.
const historyChannel = 'c:ğ /😀';
const row = (_id, createdAt, extra = {}) => ({ _id, channelId: historyChannel, content: `body-${_id}`, createdAt, ...extra });
const malformedHistory = { v: 2, channelId: historyChannel, savedAt: 100, messages: [], tombstones: [] };
const historyVectors = [
  { op: 'read', now: 10 },
  { op: 'update', message: row('missing', 1), now: 10 },
  { op: 'replace', messages: [row('z', '3'), row('a', 3), row('gone', 2), row('gone', 1), row('pending:123', 1), row('b', 2, { pending: true }), row('f', 3, { failed: true }), row('d', 3, { deletedAt: [] }), row('x', 0, { channelId: 'other' }), row('t', 'bad'), null, [], { _id: '' }, { _id: 3 }], now: 15 },
  { op: 'mergeOlder', messages: [row('t', '0b1', { content: 'replacement' }), row('older', [-1])], now: 16 },
  { op: 'append', message: row('n', 6), now: 17 },
  { op: 'update', message: { _id: 'n', content: 'partial update', reaction: { '10': 1, '2': 2, emoji: '😀' } }, now: 18 },
  { op: 'append', message: row('failed', 5, { failed: true }), now: 19 },
  { op: 'update', message: row('missing', 10), now: 19 },
  { op: 'tombstone', messageId: ' gone ', now: 20 },
  { op: 'append', message: row('gone', 2), now: 21 },
  { op: 'replace', messages: [row('gone', 2), row('reloaded', 3)], now: 22 },
  { op: 'replace', channelId: 'c2', messages: [{ _id: 'm2' }], now: 22 },
  { op: 'listAll', now: 22 },
  { op: 'read', now: 22 + history.LOCAL_HISTORY_MAX_AGE_MS },
  { op: 'listAll', now: 23 + history.LOCAL_HISTORY_MAX_AGE_MS },
  { op: 'seed', recordId: history.historyRecordId(historyChannel), value: malformedHistory, now: 24 },
  { op: 'read', now: 24 },
  { op: 'clear' },
  { op: 'seed', recordId: history.historyRecordId(historyChannel), value: { ...malformedHistory, v: 1, channelId: 'other' }, now: 24 },
  { op: 'listAll', now: 24 },
  { op: 'clear' },
  { op: 'read', channelId: ' \ufeff ', now: 24 },
  { op: 'replace', messages: [], now: -1 },
];
const historyScenario = await scenario(USER, historyVectors, async (s, step) => {
  const repo = new history.EncryptedHistoryRepository(s);
  const channelId = step.channelId ?? ` ${historyChannel} `;
  switch (step.op) {
    case 'read': return repo.read(channelId, step.now);
    case 'replace': return repo.replaceFromServer(channelId, step.messages, step.now);
    case 'mergeOlder': return repo.mergeOlder(channelId, step.messages, step.now);
    case 'append': return repo.append(channelId, step.message, step.now);
    case 'update': return repo.update(channelId, step.message, step.now);
    case 'tombstone': return repo.tombstone(channelId, step.messageId, step.now);
    case 'listAll': return repo.listAll(step.now);
    case 'clear': await repo.clearChannel(channelId); return null;
    case 'seed': await s.putJson('history', step.recordId, step.value, step.now); return null;
    default: throw new Error('unknown history step ' + step.op);
  }
});
write('history.json', { userId: USER, channelId: ` ${historyChannel} `, scenario: historyScenario });

const searchSnapshots = [
  { v: 1, channelId: 'ch-1', savedAt: 100, tombstones: [], messages: [
    { _id: 'legacy', channelId: 'ch-1', content: 'A &lt; B &amp;lt; &#x1F600; &#931; &NBSP; &unknown; &#0; &#55296; &#x110000; &#not;', contentFormat: 0, createdAt: 1 },
    { _id: 'raw', channelId: 'ch-1', content: 'C &lt; D', contentFormat: 1, createdAt: 2 },
    { _id: 'scattered', channelId: 'ch-1', content: 'release pending notes', username: 'alex', createdAt: 9, fileUrl: '/note.txt', fileType: 'text/plain' },
    { _id: 'phrase-b', channelId: 'ch-1', channelName: '#General', userId: 'u-alice', displayName: 'Alice', content: 'RELEASE NOTES HTTPS://example.test', createdAt: 5, fileUrl: '/photo.PNG?alt=1', fileType: 'application/octet-stream', serverId: 's1', threadId: 't1' },
    { _id: 'phrase-a', channelId: 'ch-1', channelName: 'general', displayName: '', username: 'Alice Alt', content: 'release notes', createdAt: '5', fileUrl: '/upload?attachment=.SVG#x' },
    { _id: 'phrase-new', channelId: 'ch-1', channelName: 'other', userId: 42, content: 'release notes', createdAt: 7, fileUrl: '/media/asset', fileType: 'IMAGE/AVIF' },
    { _id: 'unicode', channelId: 'ch-1', content: 'ΟΣ İstanbul Emoji 😀', contentFormat: 1, createdAt: 10.5 },
    { _id: 'empty', channelId: 'ch-1', content: '', contentFormat: 1, ciphertext: 'secret payload' },
    { _id: 'non-text', channelId: 'ch-1', content: { text: 'secret payload' }, contentFormat: 1 },
    { _id: 'no-link', channelId: 'ch-1', content: "release notes https://< https://\u3000https://'" },
    { _id: 'string-format', channelId: 'ch-1', content: 'String format &gt;', contentFormat: '1', displayName: false, username: 12, createdAt: 'not-number' },
  ] },
  { v: 1, channelId: 'ch-2', savedAt: 99, tombstones: [], messages: [
    { _id: 'legacy', channelId: 'ch-2', content: 'release notes release notes', createdAt: 12, fileUrl: '/upload.png.txt' },
    { _id: 'sparse', content: 'quiet hello', userId: 42, createdAt: [8] },
  ] },
];
const searchInputs = [
  ['empty-query', ''], ['blank-query', '\ufeff \u3000'], ['short-query', ' q '],
  ['ranking', 'release notes'], ['spaced-terms', 'release\u3000notes'],
  ['repeated-term', 'notes notes'], ['no-fallback-to-ciphertext', 'secret payload'],
  ['missing-term', 'release absent'], ['legacy-decoded', 'a < b'], ['decode-once', '&lt;'],
  ['raw-no-decoding', 'c < d'], ['unsupported-entities', '&#55296;'], ['unicode-surrogate-pair-query', '😀'],
  ['unicode-root-lowercase', 'İSTANBUL'], ['unicode-final-sigma', 'ΟΣ'], ['text-format-string', 'format >'],
  ['channel', 'release notes', { filters: { channelId: 'ch-1' } }],
  ['channel-miss', 'release', { filters: { channelId: 'missing' } }],
  ['author', 'release notes', { filters: { from: '  ALI ' } }],
  ['sparse-author', 'hello', { filters: { from: '42' } }],
  ['blank-author', 'release', { filters: { from: '\u3000' } }],
  ['channel-name', 'release notes', { filters: { in: '#gEn' } }],
  ['no-name-fallback', 'release', { filters: { in: 'nothing' } }],
  ['hash-only-name', 'release', { filters: { in: '#' } }],
  ['file', 'release notes', { filters: { has: 'file' } }],
  ['image', 'release notes', { filters: { has: ' IMAGE ' } }],
  ['link', 'release notes', { filters: { has: 'link' } }],
  ['unknown-attachment', 'release notes', { filters: { has: 'nope' } }],
  ['date-inclusion', 'release notes', { filters: { after: '1970-01-01T00:00:00.005Z', before: '1970-01-01T00:00:00.007Z' } }],
  ['invalid-after', 'release notes', { filters: { after: 'NaN date' } }],
  ['invalid-before', 'release notes', { filters: { before: 'NaN date' } }],
  ['empty-dates', 'release notes', { filters: { after: '', before: '' } }],
  ['first-page', 'release notes', { limit: 2 }], ['fractional-page', 'release notes', { limit: 2.8, offset: 2.2 }],
  ['low-bounds', 'release notes', { limit: -1, offset: -10 }], ['tiny-positive', 'release notes', { limit: 0.2 }],
  ['default', 'release notes', { limit: 0, offset: Number.NaN }],
  ['upper-bounds', 'release notes', { limit: 999, offset: 1 }], ['past-end', 'release notes', { offset: 1e100 }],
  ['nonfinite', 'release notes', { limit: Infinity, offset: Infinity }],
];
const searchCases = searchInputs.map(([label, query, options = {}]) => {
  const dateBounds = {};
  for (const name of ['after', 'before']) {
    const value = options.filters?.[name];
    if (value) {
      const ts = Date.parse(value);
      dateBounds[name] = Number.isFinite(ts) ? ts : null;
    }
  }
  return { label, query, options, dateBounds, expected: localSearch.searchHistorySnapshots(searchSnapshots, query, options) };
});
const contextCases = [
  ['ch-1', 'phrase-a', 2], ['ch-1', 'phrase-a', -1], ['ch-1', 'phrase-a', 1.9],
  ['ch-1', 'legacy', 99], ['ch-1', 'string-format', 99], ['ch-2', 'legacy', 2],
  ['ch-2', 'phrase-a', 2], ['unknown', 'legacy', 2], [' ch-1 ', 'legacy', 2], ['ch-1', 'phrase-a', NaN],
].map(([channelId, id, radius]) => ({ channelId, id, radius, expected: localSearch.localContextFromSnapshots(searchSnapshots, channelId, id, radius) }));
write('local-search.json', { snapshots: searchSnapshots, searchCases, contextCases });

// ── channel reconcile ──────────────────────────────────────────────────────
const snapshots = [
  { channelId: 'c-gone', messages: [{ serverId: '' }, { serverId: 's1' }] },
  { channelId: 'c-gone', messages: [{ serverId: 's1' }] },
  { channelId: 'c-live', messages: [{ serverId: 's1' }] },
  { channelId: 'c-other-server', messages: [{ serverId: 's2' }] },
  { channelId: 'c-empty', messages: [] },
  { channelId: 'c-numeric', messages: [{ serverId: 5 }] },
  { channelId: 'B-gone', messages: [{ serverId: 's1' }] },
  { channelId: '😀-gone', messages: [{ serverId: 's1' }] },
  { channelId: '｡-gone', messages: [{ serverId: 's1' }] },
];
const queue = [
  entry('q1', 1, { channelId: 'c-gone' }), entry('q2', 2, { channelId: 'c-live' }),
  entry('q3', 3, { channelId: 'c-gone', draftKind: 'dm' }), entry('q4', 4, { channelId: 'c-gone', serverId: 's2' }),
  entry('q5', 5, { channelId: 'c-x', draftKind: ['channel'] }),
];
const reconcileCases = [];
for (const [serverId, live, drafts] of [
  ['s1', ['c-live'], ['d2', 'd1', '', 'c-live', 'd1', 'Z', 'a']],
  ['s1', [], []],
  ['s2', ['c-other-server'], ['c-other-server']],
  ['', ['c-live'], ['d1']],
]) {
  reconcileCases.push({ serverId, live, snapshots, outbox: queue, drafts,
    result: staleLocalChannels(serverId, live, snapshots, queue, drafts) });
}
write('reconcile.json', { cases: reconcileCases });

write('manifest.json', manifest);
console.log('vectors written to', outDir.pathname, JSON.stringify(manifest.sources));
