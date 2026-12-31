// client/js/core/e2ee/rows-store.ts — where an encrypted conversation's device keeps its rows in a browser.
//
// The rows are what rust/bridge-e2ee seals with the device key: their values are ciphertext and their names are
// digests, so this database shows no more than the desktop's SQLite file does. One row per name; a change puts it
// or takes it away, and all changes of one answer go in one transaction (device.ts keeps them before it acts).

import type { RowChange, RowStore } from './device.ts';

export const ROWS_DB = 'bridge-e2ee-rows-v1';
const ROWS = 'rows';
const VERSION = 1;

interface Kept { key: string; user: string; change: RowChange }

type Range = Pick<typeof IDBKeyRange, 'bound'>;

/** The name a row has in the database: whose it is, and which row. */
export function rowKey(user: string, change: RowChange): string {
  const which = change.kind === 'entry' ? `entry:${change.of}:${change.position}` : `${change.table}:${change.id}`;
  return `${user}\u0000${which}`;
}

function done(request: IDBRequest): Promise<unknown> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB refused'));
  });
}

export class IndexedDbRowStore implements RowStore {
  private db: Promise<IDBDatabase> | null = null;
  private readonly factory: IDBFactory;
  private readonly range: Range;

  constructor(factory: IDBFactory = globalThis.indexedDB, range: Range = globalThis.IDBKeyRange) {
    if (!factory || !range) throw new Error('IndexedDB is unavailable');
    this.factory = factory;
    this.range = range;
  }

  private open(): Promise<IDBDatabase> {
    this.db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.factory.open(ROWS_DB, VERSION);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(ROWS)) request.result.createObjectStore(ROWS, { keyPath: 'key' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB did not open'));
      request.onblocked = () => reject(new Error('IndexedDB is held by another tab'));
    }).catch((failed: unknown) => {
      this.db = null;
      throw failed;
    });
    return this.db;
  }

  async load(user: string): Promise<RowChange[]> {
    const db = await this.open();
    const store = db.transaction(ROWS, 'readonly').objectStore(ROWS);
    const kept = await done(store.getAll(this.range.bound(`${user}\u0000`, `${user}\u0000\uffff`))) as Kept[];
    return kept.filter((one) => one.user === user).map((one) => one.change);
  }

  async keep(user: string, writes: RowChange[]): Promise<void> {
    if (!writes.length) return;
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(ROWS, 'readwrite');
      const store = tx.objectStore(ROWS);
      for (const change of writes) {
        const key = rowKey(user, change);
        if (change.kind === 'put' && change.sealed === null) store.delete(key);
        else store.put({ key, user, change } satisfies Kept);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB did not keep the rows'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB gave the rows up'));
    });
  }

  close(): void {
    const db = this.db;
    this.db = null;
    void db?.then((open) => open.close(), () => undefined);
  }

  /** Every row of `user`, for an account that is erased or a device that is given up. */
  async forget(user: string): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(ROWS, 'readwrite');
      tx.objectStore(ROWS).delete(this.range.bound(`${user}\u0000`, `${user}\u0000\uffff`));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB did not forget the rows'));
    });
  }
}
