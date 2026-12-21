// Reverse interop check: open records written by the Rust crate with the
// PRODUCTION JS modules (client/js/core/local-first/), unchanged.
//
//   node --experimental-transform-types rust/interop/verify-rust-output.mjs <rust-output.json>
//
// The input is produced by the cargo test `emit_rust_produced_records_for_js`
// with BRIDGE_RUST_INTEROP_OUT=<path>. Exit code 0 only if every check passes.
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';

const path = process.argv[2];
if (!path) throw new Error('usage: verify-rust-output.mjs <rust-output.json>');
const input = JSON.parse(readFileSync(path, 'utf8'));
const localFirst = new URL('../../client/js/core/local-first/', import.meta.url);
const crypto = await import(new URL('crypto.ts', localFirst));
const store = await import(new URL('store.ts', localFirst));
const outbox = await import(new URL('outbox.ts', localFirst));
const oplog = await import(new URL('operation-log.ts', localFirst));
const drafts = await import(new URL('drafts.ts', localFirst));
const history = await import(new URL('history.ts', localFirst));
const localSearch = await import(new URL('local-search.ts', localFirst));

const key = await webcrypto.subtle.importKey('raw', Buffer.from(input.keyHex, 'hex'), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
const backend = new store.MemoryRecordBackend();
for (const record of input.records) await backend.put(record);
const keys = { kind: 'fixed', durable: false, getOrCreate: async () => key, delete: async () => undefined };
const userId = input.records[0].userId;
const s = new store.EncryptedLocalStore(userId, backend, keys);

let checks = 0;
const ivs = new Set(input.records.map(r => r.envelope.iv));
assert.equal(ivs.size, input.records.length, 'Rust used a distinct IV per record');
checks += 1;

const entries = await new outbox.EncryptedOutboxRepository(userId, s).read();
assert.deepEqual(entries, input.outbox, 'JS reads the Rust outbox snapshot identically');
assert.equal(JSON.stringify(entries), JSON.stringify(input.outbox), 'outbox key order');
checks += 2;

const draft = await new drafts.EncryptedDraftRepository(s).read(
  { userId, kind: 'channel', serverId: 's:😀', conversationId: 'c:ğ' }, input.draft.savedAt,
);
assert.deepEqual(draft, input.draft, 'JS opens a Rust-written draft');
assert.equal(JSON.stringify(draft), JSON.stringify(input.draft), 'draft key order');
const historyRepo = new history.EncryptedHistoryRepository(s);
const snapshot = await historyRepo.read(input.history.channelId, input.history.savedAt);
assert.deepEqual(snapshot, input.history, 'JS opens a Rust-written history snapshot');
assert.equal(JSON.stringify(snapshot), JSON.stringify(input.history), 'history key order');
const search = localSearch.searchHistorySnapshots([snapshot], 'body');
const context = localSearch.localContextFromSnapshots([snapshot], snapshot.channelId, 'm2', 1);
assert.equal(JSON.stringify(search), JSON.stringify(input.search.result), 'JS search matches Rust search');
assert.equal(JSON.stringify(context), JSON.stringify(input.search.context), 'JS context matches Rust context');
const stalePage = await historyRepo.mergeOlder(snapshot.channelId, [{ _id: 'm1' }], snapshot.savedAt + 1);
assert.deepEqual(stalePage.messages, snapshot.messages, 'JS honors a Rust-written tombstone');
checks += 7;

const ops = await new oplog.EncryptedOperationLog(userId, s).listAll();
assert.deepEqual(ops, input.oplog, 'JS reads the Rust operation log identically');
assert.equal(JSON.stringify(ops), JSON.stringify(input.oplog), 'oplog key order');
checks += 2;

for (const record of input.records) {
  const value = await s.getJson(record.namespace, record.recordId);
  assert.notEqual(value, null);
  checks += 1;
}

const decrypted = await crypto.decryptLocalJson(key, input.json.envelope, input.json.scope);
assert.deepEqual(decrypted, input.json.value, 'JS decrypts a Rust JSON envelope');
await assert.rejects(crypto.decryptLocalJson(key, input.json.envelope, input.json.scope + 'x'), 'scope binding holds across implementations');
checks += 2;

console.log(`verify-rust-output: ${checks} checks passed (${input.records.length} Rust records, ${entries.length} outbox entries, ${ops.length} operations)`);
