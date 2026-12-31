// P7 A1 — encrypted local-first logical store.
//
// The physical backend is deliberately replaceable. Browser/PWA currently uses
// IndexedDB; native SQLite will implement the same RecordBackend contract.
// Sensitive values cross this boundary only as AES-GCM envelopes.

import {
  decryptLocalJson,
  encryptLocalJson,
  generateLocalFirstKey,
  type LocalFirstEnvelope,
} from './crypto.ts';
import { isLocalAccountErased } from './erased-accounts.ts';

export const LOCAL_FIRST_RECORD_VERSION = 1;
const MAX_ATOMIC_WRITE_ATTEMPTS = 8;
export type RecordMutationGuard = () => boolean;

export type LocalFirstNamespace =
  | 'draft'
  | 'outbox'
  | 'history'
  | 'oplog'
  | 'search-meta'
  | 'session'
  | 'navigation'
  | 'page-draft'
  | 'page-cache'
  | 'note-cache'
  | 'task-wait';

export interface EncryptedLocalRecord {
  id: string;
  userId: string;
  namespace: LocalFirstNamespace;
  recordId: string;
  v: typeof LOCAL_FIRST_RECORD_VERSION;
  envelope: LocalFirstEnvelope;
  updatedAt: number;
}

export interface LocalFirstRecordBackend {
  readonly kind: string;
  readonly durable: boolean;
  get(id: string): Promise<EncryptedLocalRecord | null>;
  // A guard must be checked after asynchronous preparation, immediately
  // before enqueuing the mutation/transaction, with no intervening await.
  put(record: EncryptedLocalRecord, isCurrent?: RecordMutationGuard): Promise<void>;
  delete(id: string, isCurrent?: RecordMutationGuard): Promise<void>;
  compareAndSwap?(
    id: string,
    expected: EncryptedLocalRecord | null,
    replacement: EncryptedLocalRecord | null,
    isCurrent: RecordMutationGuard,
  ): Promise<boolean>;
  listByPrefix(prefix: string): Promise<EncryptedLocalRecord[]>;
  clearPrefix(prefix: string): Promise<void>;
  close?(): void;
}

export interface LocalFirstKeyProvider {
  readonly kind: string;
  readonly durable: boolean;
  getOrCreate(userId: string): Promise<CryptoKey>;
  delete(userId: string): Promise<void>;
  close?(): void;
}

/** Platform cipher for keys that remain inside a native keystore. */
export interface LocalFirstCipher {
  readonly userId: string;
  readonly kind: string;
  readonly durable: boolean;
  encryptJson(value: unknown, scope: string): Promise<LocalFirstEnvelope>;
  decryptJson<T>(envelope: LocalFirstEnvelope, scope: string): Promise<T>;
  deleteKey(): Promise<void>;
  close?(): void;
}

export class LocalFirstCorruptionError extends Error {
  readonly cause: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'LocalFirstCorruptionError';
    this.cause = cause;
  }
}

function segment(value: string, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} is required`);
  if (value.length > 512) throw new Error(`${label} is too large`);
  return encodeURIComponent(value);
}

export function localRecordId(
  userId: string,
  namespace: LocalFirstNamespace,
  recordId: string,
): string {
  return `u:${segment(userId, 'userId')}|n:${namespace}|r:${segment(recordId, 'recordId')}`;
}

export function localUserPrefix(userId: string): string {
  return `u:${segment(userId, 'userId')}|`;
}

export function localNamespacePrefix(userId: string, namespace: LocalFirstNamespace): string {
  return `${localUserPrefix(userId)}n:${namespace}|`;
}

export function localRecordScope(
  userId: string,
  namespace: LocalFirstNamespace,
  recordId: string,
): string {
  return `user:${segment(userId, 'userId')}:${namespace}:${segment(recordId, 'recordId')}`;
}

function validRecord(
  value: EncryptedLocalRecord | null,
  userId: string,
  namespace: LocalFirstNamespace,
  recordId: string,
): value is EncryptedLocalRecord {
  return Boolean(
    value
      && value.v === LOCAL_FIRST_RECORD_VERSION
      && value.userId === userId
      && value.namespace === namespace
      && value.recordId === recordId
      && value.id === localRecordId(userId, namespace, recordId)
      && Number.isFinite(value.updatedAt),
  );
}

/** A new encryption uses a fresh IV, so existing v1 envelopes can serve as generations. */
export function sameEncryptedRecord(a: EncryptedLocalRecord | null, b: EncryptedLocalRecord | null): boolean {
  if (!a || !b) return a === b;
  if (!a.envelope || !b.envelope) return false;
  return a.id === b.id && a.userId === b.userId && a.namespace === b.namespace && a.recordId === b.recordId
    && a.v === b.v && a.updatedAt === b.updatedAt && a.envelope.v === b.envelope.v
    && a.envelope.alg === b.envelope.alg && a.envelope.iv === b.envelope.iv && a.envelope.ct === b.envelope.ct;
}

export class EncryptedLocalStore {
  readonly durable: boolean;

  constructor(
    readonly userId: string,
    private readonly backend: LocalFirstRecordBackend,
    private readonly keys: LocalFirstKeyProvider | null,
    private readonly cipher?: LocalFirstCipher,
  ) {
    segment(userId, 'userId');
    if (Boolean(keys) === Boolean(cipher) || (cipher && cipher.userId !== userId)) {
      throw new Error('Exactly one account-bound local encryption provider is required');
    }
    this.durable = backend.durable && (cipher?.durable ?? keys?.durable ?? false);
  }

  get backendKind(): string {
    return this.backend.kind;
  }

  get keyProviderKind(): string {
    return this.cipher?.kind ?? this.keys!.kind;
  }

  private async encrypt(value: unknown, scope: string): Promise<LocalFirstEnvelope> {
    if (this.cipher) return this.cipher.encryptJson(value, scope);
    return encryptLocalJson(await this.keys!.getOrCreate(this.userId), value, scope);
  }

  private async decrypt<T>(envelope: LocalFirstEnvelope, scope: string): Promise<T> {
    if (this.cipher) return this.cipher.decryptJson<T>(envelope, scope);
    return decryptLocalJson<T>(await this.keys!.getOrCreate(this.userId), envelope, scope);
  }

  async putJson<T>(
    namespace: LocalFirstNamespace,
    recordId: string,
    value: T,
    updatedAt = Date.now(),
    isCurrent?: RecordMutationGuard,
  ): Promise<void> {
    if (!Number.isFinite(updatedAt) || updatedAt < 0) throw new Error('updatedAt is invalid');
    if (isCurrent && !isCurrent()) return;
    const record = await this.encodeRecord(namespace, recordId, value, updatedAt);
    // A write that was already in flight when the account was erased is
    // dropped instead of re-creating a record (see erased-accounts.ts).
    if (isLocalAccountErased(this.userId)) throw new Error('Local data for this account was erased');
    if (isCurrent && !isCurrent()) return;
    if (isCurrent) await this.backend.put(record, isCurrent);
    else await this.backend.put(record);
  }

  private async encodeRecord(
    namespace: LocalFirstNamespace, recordId: string, value: unknown, updatedAt: number,
  ): Promise<EncryptedLocalRecord> {
    return {
      id: localRecordId(this.userId, namespace, recordId),
      userId: this.userId,
      namespace,
      recordId,
      v: LOCAL_FIRST_RECORD_VERSION,
      envelope: await this.encrypt(value, localRecordScope(this.userId, namespace, recordId)),
      updatedAt,
    };
  }

  async getJson<T>(namespace: LocalFirstNamespace, recordId: string): Promise<T | null> {
    const id = localRecordId(this.userId, namespace, recordId);
    const record = await this.backend.get(id);
    return this.decodeRecord<T>(record, namespace, recordId);
  }

  private async decodeRecord<T>(
    record: EncryptedLocalRecord | null, namespace: LocalFirstNamespace, recordId: string,
  ): Promise<T | null> {
    if (!record) return null;
    if (!validRecord(record, this.userId, namespace, recordId)) {
      throw new LocalFirstCorruptionError('Local-first record metadata is invalid');
    }

    try {
      return await this.decrypt<T>(record.envelope, localRecordScope(this.userId, namespace, recordId));
    } catch (cause) {
      throw new LocalFirstCorruptionError('Local-first record authentication failed', cause);
    }
  }

  /**
   * Update one encrypted record. The transform may run again on a newer value
   * and must be synchronous and side-effect-free. Undefined leaves it intact.
   * WebCrypto only runs outside the physical transaction.
   */
  async updateJson<T>(
    namespace: LocalFirstNamespace,
    recordId: string,
    update: (current: T | null) => T | null | undefined,
  ): Promise<T | null> {
    const id = localRecordId(this.userId, namespace, recordId);
    if (!this.backend.compareAndSwap) throw new Error('Atomic local-first record updates are unavailable');
    const isCurrent = () => !isLocalAccountErased(this.userId);
    for (let attempt = 0; attempt < MAX_ATOMIC_WRITE_ATTEMPTS; attempt += 1) {
      if (!isCurrent()) throw new Error('Local data for this account was erased');
      const expected = await this.backend.get(id);
      const current = await this.decodeRecord<T>(expected, namespace, recordId);
      if (!isCurrent()) throw new Error('Local data for this account was erased');
      const next = update(current);
      if (next === undefined) return current;
      const replacement = next === null ? null : await this.encodeRecord(namespace, recordId, next, Date.now());
      if (await this.backend.compareAndSwap(id, expected, replacement, isCurrent)) return next;
    }
    throw new Error('Concurrent local-first update could not be committed');
  }

  async delete(namespace: LocalFirstNamespace, recordId: string, isCurrent?: RecordMutationGuard): Promise<void> {
    const id = localRecordId(this.userId, namespace, recordId);
    if (isCurrent) await this.backend.delete(id, isCurrent);
    else await this.backend.delete(id);
  }

  async list<T>(
    namespace: LocalFirstNamespace,
  ): Promise<Array<{ recordId: string; value: T; updatedAt: number }>> {
    const rows = await this.backend.listByPrefix(localNamespacePrefix(this.userId, namespace));
    const result: Array<{ recordId: string; value: T; updatedAt: number }> = [];

    for (const row of rows) {
      if (
        row.userId !== this.userId
        || row.namespace !== namespace
        || row.v !== LOCAL_FIRST_RECORD_VERSION
        || row.id !== localRecordId(this.userId, namespace, row.recordId)
      ) {
        throw new LocalFirstCorruptionError('Local-first namespace contains an invalid record');
      }
      try {
        result.push({
          recordId: row.recordId,
          value: await this.decrypt<T>(row.envelope, localRecordScope(this.userId, namespace, row.recordId)),
          updatedAt: row.updatedAt,
        });
      } catch (cause) {
        throw new LocalFirstCorruptionError('Local-first namespace authentication failed', cause);
      }
    }

    return result.sort((a, b) => a.updatedAt - b.updatedAt);
  }

  async clearNamespace(namespace: LocalFirstNamespace): Promise<void> {
    await this.backend.clearPrefix(localNamespacePrefix(this.userId, namespace));
  }

  /**
   * Account wipe is destructive by design. Records are deleted before the key:
   * a partial failure still leaves data decryptable for recovery instead of
   * orphaning encrypted records permanently.
   */
  async wipeAccount(): Promise<void> {
    await this.backend.clearPrefix(localUserPrefix(this.userId));
    if (this.cipher) await this.cipher.deleteKey();
    else await this.keys!.delete(this.userId);
  }

  close(): void {
    this.backend.close?.();
    this.keys?.close?.();
    this.cipher?.close?.();
  }
}

export class MemoryRecordBackend implements LocalFirstRecordBackend {
  readonly kind = 'memory';
  readonly durable = false;
  private readonly records = new Map<string, EncryptedLocalRecord>();

  async get(id: string): Promise<EncryptedLocalRecord | null> {
    return this.records.get(id) ?? null;
  }

  async put(record: EncryptedLocalRecord, isCurrent?: RecordMutationGuard): Promise<void> {
    if (isCurrent && !isCurrent()) return;
    this.records.set(record.id, structuredClone(record));
  }

  async delete(id: string, isCurrent?: RecordMutationGuard): Promise<void> {
    if (isCurrent && !isCurrent()) return;
    this.records.delete(id);
  }

  async compareAndSwap(
    id: string, expected: EncryptedLocalRecord | null, replacement: EncryptedLocalRecord | null,
    isCurrent: RecordMutationGuard,
  ): Promise<boolean> {
    if (!isCurrent() || !sameEncryptedRecord(this.records.get(id) ?? null, expected)) return false;
    if (replacement) this.records.set(id, structuredClone(replacement));
    else this.records.delete(id);
    return true;
  }

  async listByPrefix(prefix: string): Promise<EncryptedLocalRecord[]> {
    return [...this.records.entries()]
      .filter(([id]) => id.startsWith(prefix))
      .map(([, value]) => structuredClone(value));
  }

  async clearPrefix(prefix: string): Promise<void> {
    for (const id of this.records.keys()) {
      if (id.startsWith(prefix)) this.records.delete(id);
    }
  }

  /** Test-only corruption hook; never used by production composition. */
  corrupt(id: string, record: EncryptedLocalRecord): void {
    this.records.set(id, record);
  }
}

export class MemoryKeyProvider implements LocalFirstKeyProvider {
  readonly kind = 'memory';
  readonly durable = false;
  private readonly keys = new Map<string, CryptoKey>();
  private readonly pending = new Map<string, Promise<CryptoKey>>();

  async getOrCreate(userId: string): Promise<CryptoKey> {
    const existing = this.keys.get(userId);
    if (existing) return existing;

    const inFlight = this.pending.get(userId);
    if (inFlight) return inFlight;

    // Multiple drafts/outbox/history writes can start in the same microtask.
    // They MUST share one account key; generating one key per concurrent caller
    // makes earlier ciphertext permanently undecryptable after the last caller
    // wins the map assignment.
    const generation: Promise<CryptoKey> = generateLocalFirstKey()
      .then(key => {
        const winner = this.keys.get(userId);
        if (winner) return winner;
        if (this.pending.get(userId) !== generation) {
          throw new Error('Local-first key generation was invalidated');
        }
        this.keys.set(userId, key);
        return key;
      })
      .finally(() => {
        if (this.pending.get(userId) === generation) this.pending.delete(userId);
      });

    this.pending.set(userId, generation);
    return generation;
  }

  async delete(userId: string): Promise<void> {
    // Invalidate an unfinished generation so an account wipe cannot be followed
    // by a late key insertion from an older task.
    this.pending.delete(userId);
    this.keys.delete(userId);
  }
}
