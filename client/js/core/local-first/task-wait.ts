// The tasks of a channel (ChannelPagesPanel.svelte) without a connection (D10-11-10, D10-11-13): a task added or changed
// while the server cannot be reached waits on this device, encrypted, and is sent in order once it can. The server still
// decides each step. A change carries the version it was made from, so a task somebody changed meanwhile is never
// overwritten unseen; an added task whose answer was lost is not made twice. Like the rest of the local store it goes
// when the channel is no longer theirs to see and with the account.
import { createBrowserLocalFirstStore, openExistingBrowserLocalFirstStore } from './indexeddb.ts';
import { isLocalAccountErased } from './erased-accounts.ts';

const NAMESPACE = 'task-wait';
/** More than a person types without a connection; past it the oldest waiting step is not let go, the new one is refused. */
export const STEPS_KEPT = 50;

export type TaskStatus = 'todo' | 'doing' | 'done';
export interface TaskChange { title?: string; done?: boolean; status?: TaskStatus; assigneeId?: string | null; dueAt?: number | null }
export interface TaskLike extends TaskChange { id: string; title: string; version: number; createdBy: string | null }

export type WaitingStep =
  /** `seen`: the ids of this person's tasks of the same title when it was added, so a task made by a lost answer is known. */
  | { kind: 'add'; key: string; title: string; seen: string[] }
  | { kind: 'change'; key: string; id: string; version: number; change: TaskChange };

interface Kept { serverId: string; steps: WaitingStep[] }

let last: Promise<unknown> = Promise.resolve();
function next<T>(run: () => Promise<T>): Promise<T | null> {
  const done = last.then(run).catch(() => null);
  last = done;
  return done;
}

const STATUSES: readonly string[] = ['todo', 'doing', 'done'];
function isChange(v: unknown): v is TaskChange {
  if (!v || typeof v !== 'object') return false;
  const c = v as Record<string, unknown>;
  return (c.title === undefined || typeof c.title === 'string')
    && (c.done === undefined || typeof c.done === 'boolean')
    && (c.status === undefined || STATUSES.includes(String(c.status)))
    && (c.assigneeId === undefined || c.assigneeId === null || typeof c.assigneeId === 'string')
    && (c.dueAt === undefined || c.dueAt === null || Number.isFinite(c.dueAt));
}
function isStep(v: unknown): v is WaitingStep {
  const s = v as WaitingStep | null;
  if (!s || typeof s.key !== 'string') return false;
  if (s.kind === 'add') return typeof s.title === 'string' && Array.isArray(s.seen) && s.seen.every((id) => typeof id === 'string');
  return s.kind === 'change' && typeof s.id === 'string' && Number.isSafeInteger(s.version) && isChange(s.change);
}

async function readKept(userId: string, channelId: string): Promise<Kept | null> {
  const store = userId ? await openExistingBrowserLocalFirstStore(userId) : null;
  if (!store) return null;
  try { return await store.getJson<Kept>(NAMESPACE, channelId); } finally { store.close(); }
}

/** The steps of a channel that wait, oldest first. */
export function readWaitingTasks(userId: string, channelId: string): Promise<WaitingStep[]> {
  return next(async () => {
    const kept = await readKept(userId, channelId);
    return Array.isArray(kept?.steps) ? kept!.steps.filter(isStep) : [];
  }).then((steps) => steps ?? []);
}

/** False where it was not kept: no lasting store on this device, or too many waiting already. */
export function keepWaitingTask(userId: string, serverId: string, channelId: string, step: WaitingStep): Promise<boolean> {
  if (!isStep(step)) return Promise.resolve(false);
  return next(async () => {
    if (!userId || !channelId || isLocalAccountErased(userId)) return false;
    const { store, durable } = await createBrowserLocalFirstStore(userId);
    try {
      if (!durable) return false;
      const before = await store.getJson<Kept>(NAMESPACE, channelId);
      const steps = before?.serverId === serverId && Array.isArray(before.steps) ? before.steps.filter(isStep) : [];
      if (steps.length >= STEPS_KEPT) return false;
      await store.putJson(NAMESPACE, channelId, { serverId, steps: [...steps, step] } satisfies Kept);
      return true;
    } finally { store.close(); }
  }).then((kept) => kept === true);
}

/** A step that was settled, sent or refused, goes. */
export function dropWaitingTask(userId: string, channelId: string, key: string): Promise<unknown> {
  return next(async () => {
    const store = userId ? await openExistingBrowserLocalFirstStore(userId) : null;
    if (!store) return;
    try {
      const before = await store.getJson<Kept>(NAMESPACE, channelId);
      if (!before || !Array.isArray(before.steps)) return;
      const steps = before.steps.filter((s) => isStep(s) && s.key !== key);
      if (steps.length) await store.putJson(NAMESPACE, channelId, { serverId: before.serverId, steps } satisfies Kept);
      else await store.delete(NAMESPACE, channelId);
    } finally { store.close(); }
  });
}

/** What is kept of a channel goes: it may no longer be seen. */
export function dropChannelTasks(userId: string, channelId: string): Promise<unknown> {
  return next(async () => {
    const store = userId ? await openExistingBrowserLocalFirstStore(userId) : null;
    if (!store) return;
    try { await store.delete(NAMESPACE, channelId); } finally { store.close(); }
  });
}

/** Of the channels of a server that are gone, or no longer to be seen, nothing stays. */
export function dropTaskWaitOutside(userId: string, serverId: string, live: readonly string[]): Promise<unknown> {
  return next(async () => {
    const store = userId ? await openExistingBrowserLocalFirstStore(userId) : null;
    if (!store) return;
    try {
      for (const { recordId, value } of await store.list<Kept>(NAMESPACE)) {
        if (value?.serverId === serverId && !live.includes(recordId)) await store.delete(NAMESPACE, recordId);
      }
    } finally { store.close(); }
  });
}

/** The ids of this person's tasks with this title, as `seen` of an added step keeps them. */
export function sameTitled(tasks: readonly TaskLike[], me: string, title: string): string[] {
  const wanted = title.trim();
  return tasks.filter((t) => t.createdBy === me && t.title.trim() === wanted).map((t) => t.id);
}

/** An added task that is there already, made by an answer that never arrived. */
export function madeMeanwhile(step: Extract<WaitingStep, { kind: 'add' }>, tasks: readonly TaskLike[], me: string): boolean {
  return sameTitled(tasks, me, step.title).some((id) => !step.seen.includes(id));
}

/** A change the task already has: an answer that never arrived, or the same change made elsewhere. */
export function alreadyChanged(change: TaskChange, task: TaskLike): boolean {
  return (Object.keys(change) as (keyof TaskChange)[]).every((field) => {
    const want = change[field];
    const have = task[field];
    return field === 'title' ? String(have ?? '').trim() === String(want ?? '').trim() : (have ?? null) === (want ?? null);
  });
}

/** The tasks as they will be once the steps are sent, to show while they wait. */
export function withWaiting<T extends TaskLike>(tasks: readonly T[], steps: readonly WaitingStep[]): T[] {
  const changes = new Map<string, TaskChange>();
  for (const step of steps) if (step.kind === 'change') changes.set(step.id, { ...changes.get(step.id), ...step.change });
  return tasks.map((t) => (changes.has(t.id) ? { ...t, ...changes.get(t.id) } : t));
}
