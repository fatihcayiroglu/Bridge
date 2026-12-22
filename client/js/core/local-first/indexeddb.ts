// P7 A1 — browser/PWA physical adapter for the encrypted local-first store.
//
// IndexedDB stores only encrypted record envelopes and non-extractable CryptoKey
// objects where supported. Native iOS uses device-only Keychain/CryptoKit when
// WKWebView cannot clone CryptoKeys. This does not protect against same-origin
// XSS or an OS-level attacker, and is not an E2EE protocol.

import { generateLocalFirstKey } from './crypto.ts';
import { iosLocalFirstCipher } from './ios-crypto.ts';
import { isLocalAccountErased } from './erased-accounts.ts';
import {
  EncryptedLocalStore,
  MemoryKeyProvider,
  MemoryRecordBackend,
  sameEncryptedRecord,
  type EncryptedLocalRecord,
  type LocalFirstKeyProvider,
  type LocalFirstRecordBackend,
  type RecordMutationGuard,
} from './store.ts';

const RECORD_DB = 'bridge-local-first-records-v1';
const RECORD_STORE = 'records';
const KEY_DB = 'bridge-local-first-keys-v1';
const KEY_STORE = 'keys';
const DB_VERSION = 1;

interface StoredKey {
  userId: string;
  v: 1;
  key: CryptoKey;
  createdAt: number;
}

function idb(): IDBFactory | null {
  try {
    return globalThis.indexedDB ?? null;
  } catch {
    return null;
  }
}

function openDb(name: string, storeName: string): Promise<IDBDatabase> {
  const factory = idb();
  if (!factory) return Promise.reject(new Error('IndexedDB is unavailable'));

  return new Promise((resolve, reject) => {
    const request = factory.open(name, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(storeName)) {
        db.createObjectStore(storeName, { keyPath: storeName === KEY_STORE ? 'userId' : 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error(`Failed to open ${name}`));
    request.onblocked = () => reject(new Error(`${name} upgrade is blocked`));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
  });
}

function validStoredKey(value: unknown, userId: string): value is StoredKey {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<StoredKey>;
  const algorithm = row.key?.algorithm as { name?: unknown } | undefined;
  return Boolean(
    row.userId === userId
      && row.v === 1
      && row.key
      && row.key.type === 'secret'
      && row.key.extractable === false
      && algorithm?.name === 'AES-GCM'
      && row.key.usages.includes('encrypt')
      && row.key.usages.includes('decrypt'),
  );
}

export class IndexedDbKeyProvider implements LocalFirstKeyProvider {
  readonly kind = 'indexeddb-cryptokey';
  readonly durable = true;
  private dbPromise: Promise<IDBDatabase> | null = null;

  private db(): Promise<IDBDatabase> {
    this.dbPromise ??= openDb(KEY_DB, KEY_STORE);
    return this.dbPromise;
  }

  /** Read-only: the account's persisted browser key, or null. Never creates one. */
  async get(userId: string): Promise<CryptoKey | null> {
    if (!userId) throw new Error('userId is required');
    const db = await this.db();
    const tx = db.transaction(KEY_STORE, 'readonly');
    const existing = await requestResult(tx.objectStore(KEY_STORE).get(userId));
    await transactionDone(tx);
    return validStoredKey(existing, userId) ? existing.key : null;
  }

  async getOrCreate(userId: string): Promise<CryptoKey> {
    if (!userId) throw new Error('userId is required');
    // An erased account never gets a key again (see erased-accounts.ts).
    if (isLocalAccountErased(userId)) throw new Error('Local data for this account was erased');

    const existing = await this.get(userId);
    if (existing) return existing;
    const db = await this.db();

    // Generate before the read/write transaction. Awaiting WebCrypto inside an
    // otherwise idle IDB transaction can let browsers auto-close it.
    const candidate = await generateLocalFirstKey();

    // Tabs may race. A read/write transaction is serialized; re-read inside it
    // and only the first writer persists its candidate.
    const tx = db.transaction(KEY_STORE, 'readwrite');
    const store = tx.objectStore(KEY_STORE);
    const winner = await requestResult(store.get(userId));
    if (validStoredKey(winner, userId)) {
      await transactionDone(tx);
      return winner.key;
    }
    // The account may have been erased while the candidate was generated.
    if (isLocalAccountErased(userId)) {
      tx.abort();
      throw new Error('Local data for this account was erased');
    }

    store.put({ userId, v: 1, key: candidate, createdAt: Date.now() } satisfies StoredKey);
    await transactionDone(tx);
    return candidate;
  }

  async delete(userId: string): Promise<void> {
    const db = await this.db();
    const tx = db.transaction(KEY_STORE, 'readwrite');
    tx.objectStore(KEY_STORE).delete(userId);
    await transactionDone(tx);
  }

  close(): void {
    void this.dbPromise?.then(db => db.close()).catch(() => undefined);
    this.dbPromise = null;
  }
}

export class IndexedDbRecordBackend implements LocalFirstRecordBackend {
  readonly kind = 'indexeddb';
  readonly durable = true;
  private dbPromise: Promise<IDBDatabase> | null = null;

  private db(): Promise<IDBDatabase> {
    this.dbPromise ??= openDb(RECORD_DB, RECORD_STORE);
    return this.dbPromise;
  }

  async get(id: string): Promise<EncryptedLocalRecord | null> {
    const db = await this.db();
    const tx = db.transaction(RECORD_STORE, 'readonly');
    const result = await requestResult(tx.objectStore(RECORD_STORE).get(id));
    await transactionDone(tx);
    return (result as EncryptedLocalRecord | undefined) ?? null;
  }

  async put(record: EncryptedLocalRecord, isCurrent?: RecordMutationGuard): Promise<void> {
    const db = await this.db();
    // Check after the asynchronous open, immediately before the read/write
    // transaction. Logout or a newer grant must win over delayed encryption.
    if (isCurrent && !isCurrent()) return;
    const tx = db.transaction(RECORD_STORE, 'readwrite');
    tx.objectStore(RECORD_STORE).put(record);
    await transactionDone(tx);
  }

  async delete(id: string, isCurrent?: RecordMutationGuard): Promise<void> {
    const db = await this.db();
    if (isCurrent && !isCurrent()) return;
    const tx = db.transaction(RECORD_STORE, 'readwrite');
    tx.objectStore(RECORD_STORE).delete(id);
    await transactionDone(tx);
  }

  async compareAndSwap(
    id: string, expected: EncryptedLocalRecord | null, replacement: EncryptedLocalRecord | null,
    isCurrent: RecordMutationGuard,
  ): Promise<boolean> {
    const db = await this.db();
    if (!isCurrent()) return false;
    const tx = db.transaction(RECORD_STORE, 'readwrite');
    const committed = transactionDone(tx);
    const store = tx.objectStore(RECORD_STORE);
    const read = store.get(id);
    let exchanged = false;
    let requestError: unknown;
    read.onsuccess = () => {
      const current = (read.result as EncryptedLocalRecord | undefined) ?? null;
      if (!isCurrent() || !sameEncryptedRecord(current, expected)) return;
      // Keep the write in this event callback. WebKit can close an IDB
      // transaction when control leaves the callback, even for a microtask.
      try {
        if (replacement) store.put(replacement);
        else store.delete(id);
        exchanged = true;
      } catch (error) {
        requestError = error;
        tx.abort();
      }
    };
    await committed.catch(error => { throw requestError ?? error; });
    return exchanged;
  }

  async listByPrefix(prefix: string): Promise<EncryptedLocalRecord[]> {
    const db = await this.db();
    const tx = db.transaction(RECORD_STORE, 'readonly');
    const store = tx.objectStore(RECORD_STORE);
    const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
    const rows = await requestResult(store.getAll(range));
    await transactionDone(tx);
    return rows as EncryptedLocalRecord[];
  }

  async clearPrefix(prefix: string): Promise<void> {
    const db = await this.db();
    const tx = db.transaction(RECORD_STORE, 'readwrite');
    const store = tx.objectStore(RECORD_STORE);
    const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);

    await new Promise<void>((resolve, reject) => {
      const request = store.openKeyCursor(range);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB cursor failed'));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve();
          return;
        }
        store.delete(cursor.primaryKey);
        cursor.continue();
      };
    });
    await transactionDone(tx);
  }

  close(): void {
    void this.dbPromise?.then(db => db.close()).catch(() => undefined);
    this.dbPromise = null;
  }
}

export interface BrowserLocalFirstStore {
  store: EncryptedLocalStore;
  durable: boolean;
  backend: 'indexeddb' | 'memory';
  reason?: string;
}

/**
 * Browser composition root.
 *
 * If IndexedDB cannot even be opened, use an in-memory encrypted store and mark
 * it non-durable. Callers can keep the active session usable without claiming
 * that reload persistence exists.
 */
export async function createBrowserLocalFirstStore(userId: string): Promise<BrowserLocalFirstStore> {
  // An erased account opens no durable storage and no key provider again: a
  // delayed draft/outbox/history task gets a throwaway in-memory store.
  if (isLocalAccountErased(userId)) {
    const store = new EncryptedLocalStore(userId, new MemoryRecordBackend(), new MemoryKeyProvider());
    return { store, durable: false, backend: 'memory', reason: 'Local data for this account was erased' };
  }
  if (!idb()) {
    const store = new EncryptedLocalStore(userId, new MemoryRecordBackend(), new MemoryKeyProvider());
    return { store, durable: false, backend: 'memory', reason: 'IndexedDB unavailable' };
  }

  const records = new IndexedDbRecordBackend();
  const keys = new IndexedDbKeyProvider();
  try {
    const native = iosLocalFirstCipher(userId);
    if (native) {
      await records.listByPrefix('__p7_capability_probe__');
      // iOS key policy: the device-only Keychain vault is the account key
      // provider. The provider is a policy decision, never a side effect of
      // what this WebView build can persist: once the app is signed with its
      // Keychain group, WebKit can wrap and store a browser CryptoKey too, and
      // the old "browser key unless DataCloneError" rule silently picked it.
      // 1. An existing native key is always reopened.
      if (await native.hasKey()) {
        await native.ensureKey();
        keys.close();
        return { store: new EncryptedLocalStore(userId, records, null, native), durable: true, backend: 'indexeddb' };
      }
      // 2. An existing browser key keeps protecting the records it wrote
      //    (read-only lookup; no browser key is ever created here).
      if (await keys.get(userId)) {
        return { store: new EncryptedLocalStore(userId, records, keys), durable: true, backend: 'indexeddb' };
      }
      // 3. A new account key is created in the Keychain.
      await native.ensureKey();
      keys.close();
      return { store: new EncryptedLocalStore(userId, records, null, native), durable: true, backend: 'indexeddb' };
    }
    // Force both databases open before reporting durability.
    await Promise.all([
      records.listByPrefix('__p7_capability_probe__'),
      keys.getOrCreate(userId),
    ]);
    const store = new EncryptedLocalStore(userId, records, keys);
    return { store, durable: true, backend: 'indexeddb' };
  } catch (cause) {
    records.close();
    keys.close();
    const store = new EncryptedLocalStore(userId, new MemoryRecordBackend(), new MemoryKeyProvider());
    // DOMException is the normal IndexedDB failure type, but in jsdom/WebView
    // or cross-realm browser contexts it is not guaranteed to satisfy
    // `instanceof Error`. Preserve its bounded message without accepting
    // arbitrary thrown strings/objects as trusted diagnostics.
    const reason = cause instanceof Error
      ? cause.message
      : typeof DOMException !== 'undefined' && cause instanceof DOMException
        ? cause.message
        : 'IndexedDB initialization failed';
    return {
      store,
      durable: false,
      backend: 'memory',
      reason,
    };
  }
}

/**
 * The account's durable store ONLY if this device already holds its key.
 *
 * Never creates a key or falls back to memory: offline unlock
 * (offline-session.ts) must fail closed on a device that never stored this
 * account's data, instead of minting a fresh key that decrypts nothing.
 */
export async function openExistingBrowserLocalFirstStore(userId: string): Promise<EncryptedLocalStore | null> {
  if (!userId || isLocalAccountErased(userId) || !idb()) return null;
  const records = new IndexedDbRecordBackend();
  const keys = new IndexedDbKeyProvider();
  try {
    const native = iosLocalFirstCipher(userId);
    if (native && await native.hasKey()) {
      await native.ensureKey();
      keys.close();
      return new EncryptedLocalStore(userId, records, null, native);
    }
    if (await keys.get(userId)) return new EncryptedLocalStore(userId, records, keys);
  } catch {
    // An unreadable key store is a missing proof, not a reason to guess.
  }
  records.close();
  keys.close();
  return null;
}
