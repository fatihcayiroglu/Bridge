// P7 A3 — synchronous optimistic outbox over asynchronous encrypted persistence.
//
// MessageInputPanel remains the only replay/timer owner. This runtime provides
// its immediate queue API while serializing encrypted writes behind a one-time
// legacy migration + restart normalization.

import {
  clearLegacyOutbox,
  readOutbox as readLegacyOutbox,
  type OutboxEntry,
} from '../outbox-store.ts';
import { cloneLocalFirstJson } from './json-snapshot.ts';
import { createBrowserLocalFirstStore, type BrowserLocalFirstStore } from './indexeddb.ts';
import {
  EncryptedOutboxRepository,
  LOCAL_OUTBOX_MAX_ENTRIES,
  applyOutboxChanges,
  compareOutboxEntries,
  type LegacyOutboxSource,
  type OutboxChange,
} from './outbox.ts';

interface UserOutboxRuntime {
  storage: BrowserLocalFirstStore;
  repository: EncryptedOutboxRepository;
}

interface LocalOutboxWrites {
  starting: boolean;
  pending: Map<string, OutboxChange>;
}

export class LocalFirstOutboxMigrationConflictError extends Error {
  constructor(readonly userId: string) {
    super('Encrypted and legacy outbox snapshots conflict');
    this.name = 'LocalFirstOutboxMigrationConflictError';
  }
}

export interface LocalFirstOutboxStorageStatus {
  userId: string;
  durable: boolean;
  backend: 'indexeddb' | 'memory';
  reason?: string;
  lastPersistenceError?: string;
}

const runtimes = new Map<string, Promise<UserOutboxRuntime>>();
const volatile = new Map<string, OutboxEntry[]>();
const accountWrites = new Map<string, LocalOutboxWrites>();
const chains = new Map<string, Promise<void>>();
const persistenceErrors = new Map<string, string>();

function requireUserId(userId: string): string {
  const normalized = String(userId ?? '').trim();
  if (!normalized) throw new Error('Outbox userId is required');
  return normalized;
}

function cloneEntries(entries: readonly OutboxEntry[]): OutboxEntry[] {
  return entries.map(entry => cloneLocalFirstJson(entry));
}

function recordChange(changes: Map<string, OutboxChange>, ackId: string, change: OutboxChange): void {
  const earlier = changes.get(ackId);
  if (change.kind !== 'patch' || !earlier) {
    changes.set(ackId, change);
  } else if (earlier.kind === 'patch') {
    changes.set(ackId, { kind: 'patch', patch: { ...earlier.patch, ...change.patch } });
  } else if (earlier.kind === 'put') {
    changes.set(ackId, { kind: 'put', entry: { ...earlier.entry, ...change.patch } });
  }
}

function legacySource(): LegacyOutboxSource {
  return {
    read: userId => readLegacyOutbox(userId),
    clear: userId => clearLegacyOutbox(userId),
  };
}

function notePersistenceError(userId: string, error: unknown): void {
  const message = error instanceof Error ? error.message : 'Encrypted outbox persistence failed';
  persistenceErrors.set(userId, message);
  if (typeof document !== 'undefined') {
    document.dispatchEvent(new CustomEvent('bridge:outbox-persistence-error', {
      detail: { userId, message },
    }));
  }
}

async function persistChanges(
  userId: string, repository: EncryptedOutboxRepository, writes: LocalOutboxWrites,
  runtime: Promise<UserOutboxRuntime>,
): Promise<void> {
  if (!writes.pending.size) return;
  const batch = new Map(writes.pending);
  writes.pending.clear();
  try {
    const committed = await repository.applyChanges(batch);
    if (runtimes.get(userId) !== runtime) return;
    volatile.set(userId, applyOutboxChanges(committed, writes.pending));
    persistenceErrors.delete(userId);
  } catch (error) {
    // Pending changes accepted during this write come after the failed batch.
    // Keep the optimistic state and retry those changes on the next mutation.
    const later = new Map(writes.pending);
    writes.pending.clear();
    for (const [ackId, change] of [...batch, ...later]) recordChange(writes.pending, ackId, change);
    if (runtimes.get(userId) === runtime) notePersistenceError(userId, error);
  }
}

function createRuntime(userIdInput: string): Promise<UserOutboxRuntime> {
  const userId = requireUserId(userIdInput);
  const existing = runtimes.get(userId);
  if (existing) return existing;

  const writes = accountWrites.get(userId) ?? { starting: true, pending: new Map<string, OutboxChange>() };
  accountWrites.set(userId, writes);
  // Capture the predecessor before a caller can enqueue work on this new
  // runtime. Restoring before accepted old writes finish loses their queue;
  // reading chains later could instead wait on our own initialization.
  const precedingWrites = chains.get(userId) ?? Promise.resolve();
  const operation: Promise<UserOutboxRuntime> = createBrowserLocalFirstStore(userId).then(async storage => {
    try {
      await precedingWrites.catch(() => undefined);
      const repository = new EncryptedOutboxRepository(userId, storage.store);
      const migration = await repository.migrateLegacy(legacySource());
      if (migration.status === 'conflict') {
        throw new LocalFirstOutboxMigrationConflictError(userId);
      }

      const restored = await repository.restoreAfterRestart();
      // An optimistic send or acknowledgement may arrive before IndexedDB opens.
      // Apply only those ackId changes to the verified queue, including on retry.
      writes.starting = false;
      if (runtimes.get(userId) === operation) {
        volatile.set(userId, applyOutboxChanges(restored, writes.pending));
      }
      await persistChanges(userId, repository, writes, operation);
      return { storage, repository };
    } catch (error) {
      storage.store.close();
      throw error;
    }
  });

  // Failed initialization must be retryable after the caller surfaces it.
  void operation.catch(error => {
    if (runtimes.get(userId) !== operation) return;
    runtimes.delete(userId);
    notePersistenceError(userId, error);
  });

  runtimes.set(userId, operation);
  return operation;
}

function enqueue(
  userId: string,
  runtime: Promise<UserOutboxRuntime>,
  ackId: string,
  change: OutboxChange,
): void {
  const writes = accountWrites.get(userId)!;
  recordChange(writes.pending, ackId, change);
  const starting = writes.starting;
  const previous = chains.get(userId) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const value = await runtime;
      if (starting) return; // Initialization persists the rebased startup changes.
      await persistChanges(userId, value.repository, writes, runtime);
    })
    .catch(error => {
      if (runtimes.get(userId) === runtime) notePersistenceError(userId, error);
    });

  chains.set(userId, next);
  void next.finally(() => {
    if (chains.get(userId) === next) chains.delete(userId);
  });
}

/**
 * Immediate active-session view. Legacy plaintext is read only as migration
 * input on first upgrade; no new plaintext is written here.
 */
export function readLocalFirstOutbox(userIdInput: string): OutboxEntry[] {
  const userId = requireUserId(userIdInput);
  const cached = volatile.get(userId);
  if (cached) return cloneEntries(cached);

  const legacy = cloneEntries(readLegacyOutbox(userId)).sort(compareOutboxEntries);
  volatile.set(userId, legacy);
  return cloneEntries(legacy);
}

/**
 * Complete one-time encrypted migration and restart normalization before replay.
 */
export async function hydrateLocalFirstOutbox(userIdInput: string): Promise<OutboxEntry[]> {
  const userId = requireUserId(userIdInput);
  const runtime = createRuntime(userId);
  await runtime;
  if (runtimes.get(userId) !== runtime) return [];
  return readLocalFirstOutbox(userId);
}

export function putLocalFirstOutboxEntry(entry: OutboxEntry): boolean {
  const userId = requireUserId(entry.userId);
  const runtime = createRuntime(userId);
  const entries = readLocalFirstOutbox(userId);
  const index = entries.findIndex(item => item.ackId === entry.ackId);
  if (index < 0 && entries.length >= LOCAL_OUTBOX_MAX_ENTRIES) return false;

  const next = cloneLocalFirstJson(entry);
  if (index >= 0) entries[index] = next;
  else entries.push(next);
  entries.sort(compareOutboxEntries);
  volatile.set(userId, entries);
  enqueue(userId, runtime, entry.ackId, { kind: 'put', entry: next });
  return true;
}

export function patchLocalFirstOutboxEntry(
  userIdInput: string,
  ackId: string,
  patch: Partial<Pick<OutboxEntry, 'state' | 'attempts' | 'lastAttemptAt' | 'lastError'>>,
): OutboxEntry | null {
  const userId = requireUserId(userIdInput);
  const runtime = createRuntime(userId);
  const entries = readLocalFirstOutbox(userId);
  const index = entries.findIndex(entry => entry.ackId === ackId);
  if (index < 0) return null;

  const next = { ...entries[index], ...patch };
  entries[index] = next;
  volatile.set(userId, entries);
  enqueue(userId, runtime, ackId, { kind: 'patch', patch: { ...patch } });
  return cloneLocalFirstJson(next);
}

export function removeLocalFirstOutboxEntry(userIdInput: string, ackId: string): void {
  const userId = requireUserId(userIdInput);
  const runtime = createRuntime(userId);
  const entries = readLocalFirstOutbox(userId).filter(entry => entry.ackId !== ackId);
  volatile.set(userId, entries);
  enqueue(userId, runtime, ackId, { kind: 'remove' });
}

export function localFirstOutboxForChannel(userId: string, channelId: string): OutboxEntry[] {
  return readLocalFirstOutbox(userId).filter(entry => entry.channelId === channelId);
}

export async function flushLocalFirstOutbox(userIdInput: string): Promise<void> {
  const userId = requireUserId(userIdInput);
  await (chains.get(userId) ?? Promise.resolve());
}

export async function localFirstOutboxStorageStatus(
  userIdInput: string,
): Promise<LocalFirstOutboxStorageStatus> {
  const userId = requireUserId(userIdInput);
  const runtime = await createRuntime(userId);
  return {
    userId,
    durable: runtime.storage.durable,
    backend: runtime.storage.backend,
    ...(runtime.storage.reason ? { reason: runtime.storage.reason } : {}),
    ...(persistenceErrors.get(userId)
      ? { lastPersistenceError: persistenceErrors.get(userId) }
      : {}),
  };
}

export function closeLocalFirstOutboxRuntime(userIdInput: string): void {
  const userId = String(userIdInput ?? '').trim();
  if (!userId) return;

  const runtime = runtimes.get(userId);
  const pending = chains.get(userId) ?? Promise.resolve();
  runtimes.delete(userId);
  volatile.delete(userId);
  accountWrites.delete(userId);
  persistenceErrors.delete(userId);

  void pending
    .catch(() => undefined)
    .then(() => runtime)
    .then(value => value?.storage.store.close())
    .catch(() => undefined);
}

export function resetLocalFirstOutboxRuntimeForTests(): void {
  for (const [userId, runtime] of runtimes) {
    const pending = chains.get(userId) ?? Promise.resolve();
    void pending
      .catch(() => undefined)
      .then(() => runtime)
      .then(value => value.storage.store.close())
      .catch(() => undefined);
  }
  runtimes.clear();
  volatile.clear();
  accountWrites.clear();
  chains.clear();
  persistenceErrors.clear();
}
