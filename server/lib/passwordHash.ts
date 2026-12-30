// server/lib/passwordHash.ts
//
// bcrypt away from the event loop. `bcryptjs` is plain JavaScript: its "async" functions only
// cut the work into pieces of up to 100 ms and run them on the loop that also carries every
// message and call. Five people signing in at once held everything up for 2.3 s, and of thirty
// behind one address 24 were refused, because the lock of that address could not be taken in
// time. The hashes and their cost are the same; a few threads compute them.
import { createHash } from 'crypto';
import os from 'os';
import { Worker } from 'worker_threads';
import bcrypt from 'bcryptjs';
import { envSafeInt } from './envNumbers';

/** More than this many waiting is not a crowd signing in any more. */
const QUEUE_MOST = 1_000;

const THREAD = `
const { parentPort, workerData } = require('worker_threads');
const bcrypt = require(workerData.bcrypt);
parentPort.on('message', ({ job, args }) => {
  try { parentPort.postMessage({ value: bcrypt[job + 'Sync'](...args) }); }
  catch (error) { parentPort.postMessage({ error: String(error && error.message || error) }); }
});
`;

type Job = 'hash' | 'compare';
interface Task { job: Job; args: [string, string | number]; resolve: (value: unknown) => void; reject: (error: Error) => void }

export class PasswordHashBusyError extends Error {
  readonly status = 503;
  readonly expose = true;
  constructor() {
    super('Too many sign-ins are waiting. Please try again in a moment.');
    this.name = 'PasswordHashBusyError';
  }
}

/** Threads are started when they are first needed and never keep the process alive. */
export class PasswordThreads {
  private readonly idle: Worker[] = [];
  private readonly busy = new Map<Worker, Task>();
  private readonly waiting: Task[] = [];

  constructor(private readonly most: number, private readonly queueMost = QUEUE_MOST) {}

  run(job: Job, args: Task['args']): Promise<unknown> {
    if (this.waiting.length >= this.queueMost) return Promise.reject(new PasswordHashBusyError());
    return new Promise((resolve, reject) => {
      this.waiting.push({ job, args, resolve, reject });
      this.next();
    });
  }

  async close(): Promise<void> {
    const threads = [...this.idle, ...this.busy.keys()];
    await Promise.all(threads.map(thread => thread.terminate()));
  }

  private next(): void {
    if (!this.waiting.length) return;
    const thread = this.idle.pop() ?? (this.busy.size < this.most ? this.start() : undefined);
    if (!thread) return;
    const task = this.waiting.shift() as Task;
    this.busy.set(thread, task);
    thread.ref();
    thread.postMessage({ job: task.job, args: task.args });
  }

  private start(): Worker {
    const thread = new Worker(THREAD, { eval: true, workerData: { bcrypt: require.resolve('bcryptjs') } });
    thread.on('message', ({ value, error }: { value?: unknown; error?: string }) => {
      const task = this.release(thread);
      thread.unref();
      this.idle.push(thread);
      if (error === undefined) task?.resolve(value); else task?.reject(new Error(error));
      this.next();
    });
    const lost = (why: Error): void => {
      const at = this.idle.indexOf(thread);
      if (at >= 0) this.idle.splice(at, 1);
      this.release(thread)?.reject(why);
      this.next();
    };
    thread.on('error', lost);
    thread.on('exit', code => lost(new Error(`password thread ended (${code})`)));
    return thread;
  }

  private release(thread: Worker): Task | undefined {
    const task = this.busy.get(thread);
    this.busy.delete(thread);
    return task;
  }
}

// One core stays with the event loop. 0 computes on the loop, which unit tests rely on.
const THREADS = envSafeInt(
  'PASSWORD_THREADS',
  process.env.NODE_ENV === 'test' ? 0 : Math.min(4, Math.max(1, os.cpus().length - 1)),
  { min: 0, max: 64 },
);
const threads = THREADS > 0 ? new PasswordThreads(THREADS) : null;

// bcrypt reads 72 bytes and forgets the rest: of a long passphrase, or a shorter one in a script of three bytes a letter, any
// other end would have opened the account too. Longer ones are digested first; hashes made before that still open.
const BCRYPT_READS = 72;
const digested = (password: string): string => createHash('sha384').update(password).digest('base64');
const isLong = (password: string): boolean => Buffer.byteLength(password) > BCRYPT_READS;

/** Compared when there is no account or it has no password, so that the answer takes as long as for any other. */
export const NOBODYS_HASH = '$2b$12$xNLdqWz8mX5COVxkIlVzTunOz9g8pLgaPoARYif83nb3e1jVlXHOG';

export async function hash(password: string, cost: number): Promise<string> {
  if (isLong(password)) password = digested(password);
  return threads ? await threads.run('hash', [password, cost]) as string : bcrypt.hash(password, cost);
}

export async function compare(password: string, stored: string): Promise<boolean> {
  if (isLong(password) && await compareAsIs(digested(password), stored)) return true;
  return compareAsIs(password, stored);
}

async function compareAsIs(password: string, stored: string): Promise<boolean> {
  return threads ? await threads.run('compare', [password, stored]) as boolean : bcrypt.compare(password, stored);
}
