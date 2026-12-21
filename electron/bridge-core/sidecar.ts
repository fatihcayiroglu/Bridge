// Electron main-process supervisor for the Rust `bridge-core-sidecar`.
//
// One supervisor owns at most one sidecar process for one signed-in account
// and one device database. The sidecar keeps the account's local-first key in
// the operating system's credential store (Secret Service on Linux, Credential
// Manager with CRED_PERSIST_LOCAL_MACHINE on Windows through win-cred-local).
// This process never sees, holds or sends the storage key: the launch line
// carries `keySource: "os"`, and the sidecar refuses any `keyHex` next to it.
//
// Transport: a Unix socket in a fresh private directory on Linux and macOS. On
// Windows, a randomly named pipe whose owner-only DACL names the user's SID,
// with remote clients rejected and first-instance creation. Both then run the
// mutually authenticated BRIDGE-IPC/2 handshake in ./ipc.ts. The launch data
// (capability token, account, database) travels on the child's stdin, never in
// argv or the environment.
//
// Failure handling is fail-closed:
// - a refused or malformed startup closes the supervisor; it is not retried
//   behind the caller's back. An erased account (`account-erased`) and a
//   device database owned by another sidecar (`storage-locked`) get their
//   own codes;
// - a crash restarts the child on the next request, at most RESTART_LIMIT
//   launches per RESTART_WINDOW_MS, after which the supervisor closes;
// - a transport failure during a request closes that connection and retires
//   the child. The request is never replayed. An idle connection the sidecar
//   closed between requests is re-established without a restart;
// - a child that cannot be stopped closes the supervisor, so a second child
//   never runs beside it.
//
// Nothing here logs launch data, request bodies, responses, tokens or keys.
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { TextDecoder } from 'node:util';
import {
  BridgeCoreIpcError, connectBridgeCore,
  type BridgeCoreConnection, type BridgeCoreIpcOptions,
} from './ipc';

export interface BridgeCoreSidecarOptions {
  /** Absolute path of the packaged sidecar, from trusted main-process configuration. */
  readonly binary: string;
  /** Fixed arguments for `binary`. The packaged sidecar takes none. */
  readonly args?: readonly string[];
  /** Absolute path of the device database, from trusted main-process storage configuration. */
  readonly database: string;
  /** The account admitted by the main process. One supervisor serves exactly one account. */
  readonly accountId: string;
  /** Parent of the private per-launch socket directory (Unix only). Defaults to `os.tmpdir()`. */
  readonly runtimeDirectory?: string;
  /** Deadline for spawn, endpoint announcement and handshake together. */
  readonly startupTimeoutMs?: number;
  /** Requests allowed to wait behind the one in flight; later ones fail with `busy`. */
  readonly maxQueuedRequests?: number;
}

export type BridgeCoreSidecarState = 'idle' | 'starting' | 'ready' | 'closed';

type CoreProcess = ChildProcessByStdio<Writable, Readable, Readable>;

interface RunningCore {
  readonly process: CoreProcess;
  readonly exited: Promise<void>;
  readonly directory: string | undefined;
  readonly diagnostics: { text: string };
  /** Capability token of this child only. Zeroed when the child is retired. */
  readonly token: Buffer;
  endpoint?: string;
  connection?: BridgeCoreConnection;
  cleanup?: Promise<void>;
}

interface Waiter {
  settle(error?: Error): void;
}

const ANNOUNCE_LIMIT = 4096;
const DIAGNOSTIC_LIMIT = 4096;
const PIPE_NAME = /^\\\\\.\\pipe\\bridge-core-[0-9a-f]{64}$/;
const SHUTDOWN_WAIT_MS = 1500;
const REFUSAL_WAIT_MS = 250;
const DEFAULT_STARTUP_MS = 12_000;
const MAX_STARTUP_MS = 30_000;
const DEFAULT_QUEUE = 32;
const MAX_QUEUE = 1024;
const MAX_ACCOUNT_CHARS = 256;
const UNIX_SOCKET_LIMIT = process.platform === 'linux' ? 107 : 103;
/** Launches allowed inside RESTART_WINDOW_MS before the supervisor closes for good. */
export const RESTART_LIMIT = 5;
export const RESTART_WINDOW_MS = 60_000;

// Fixed diagnostics of the sidecar (rust/bridge-core-sidecar/src/main.rs and
// bridge-core). They carry no secrets. They are classified here, never logged.
const ERASED_DIAGNOSTIC = 'Local account was erased on this device';
const LOCKED_DIAGNOSTIC = 'device storage is already owned';

function startupError(message = 'Bridge core sidecar failed to start'): BridgeCoreIpcError {
  return new BridgeCoreIpcError('startup', message);
}

function closedError(): BridgeCoreIpcError {
  return new BridgeCoreIpcError('closed', 'Bridge core sidecar is closed');
}

function abortedError(): BridgeCoreIpcError {
  return new BridgeCoreIpcError('aborted', 'Bridge core operation was canceled');
}

function validLaunchPath(path: unknown): path is string {
  return typeof path === 'string' && path.length > 0 && !path.includes('\0') && isAbsolute(path);
}

function alive(child: CoreProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

async function interruptible<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort = (): void => {};
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([pending, interrupted]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/** Read the one announcement line: {"socket": <the expected path>} or {"pipe": <a random pipe name>}. */
async function readEndpoint(child: CoreProcess, expectedSocket: string | undefined): Promise<string> {
  let received = Buffer.alloc(0);
  for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
    if (received.byteLength + chunk.byteLength > ANNOUNCE_LIMIT) throw startupError();
    received = Buffer.concat([received, chunk]);
    const end = received.indexOf(10);
    if (end < 0) continue;
    if (end !== received.length - 1) throw startupError();
    let announced: unknown;
    try {
      announced = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(received.subarray(0, end)));
    } catch {
      throw startupError();
    }
    if (typeof announced !== 'object' || announced === null || Array.isArray(announced)) break;
    const fields = announced as Record<string, unknown>;
    if (Object.keys(fields).length !== 1) break;
    const pipe = fields['pipe'];
    if (expectedSocket === undefined && typeof pipe === 'string' && PIPE_NAME.test(pipe)) return pipe;
    if (expectedSocket !== undefined && fields['socket'] === expectedSocket) return expectedSocket;
    break;
  }
  throw startupError('Bridge core sidecar did not announce its private endpoint');
}

/** Map a failed startup to a code, using the sidecar's fixed diagnostics. */
function classifyStartup(diagnostics: string, error: unknown): BridgeCoreIpcError {
  if (diagnostics.includes(ERASED_DIAGNOSTIC)) {
    return new BridgeCoreIpcError('account-erased', 'This account was erased on this device');
  }
  if (diagnostics.includes(LOCKED_DIAGNOSTIC)) {
    return new BridgeCoreIpcError('storage-locked', 'Another Bridge core sidecar owns this device database');
  }
  if (error instanceof BridgeCoreIpcError && error.code === 'timeout') return error;
  return startupError();
}

/** One request at a time, in arrival order. A waiting request can be canceled before dispatch. */
class Turns {
  private held = false;
  private readonly waiting: Waiter[] = [];

  get busy(): boolean {
    return this.held;
  }

  get queued(): number {
    return this.waiting.length;
  }

  acquire(signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortedError());
    if (!this.held) {
      this.held = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const index = this.waiting.indexOf(waiter);
        if (index >= 0) this.waiting.splice(index, 1);
        waiter.settle(abortedError());
      };
      const waiter: Waiter = {
        settle(error?: Error) {
          signal?.removeEventListener('abort', onAbort);
          if (error) reject(error);
          else resolve();
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(waiter);
    });
  }

  release(): void {
    const next = this.waiting.shift();
    if (next) next.settle();
    else this.held = false;
  }

  rejectAll(error: Error): void {
    for (const waiter of this.waiting.splice(0)) waiter.settle(error);
  }
}

export class BridgeCoreSidecar {
  private readonly binary: string;
  private readonly args: readonly string[];
  private readonly database: string;
  private readonly accountId: string;
  private readonly runtimeDirectory: string | undefined;
  private readonly startupTimeoutMs: number;
  private readonly maxQueuedRequests: number;
  private readonly turns = new Turns();
  private readonly stop = new AbortController();
  private active: RunningCore | undefined;
  /** Every child not yet fully stopped, including one still starting. */
  private readonly children = new Set<RunningCore>();
  private retiring: Promise<void> | undefined;
  private launches: number[] = [];
  private failure: BridgeCoreIpcError | undefined;
  private lifecycle: BridgeCoreSidecarState = 'idle';

  constructor(options: BridgeCoreSidecarOptions) {
    const {
      binary, database, accountId, args = [], runtimeDirectory,
      startupTimeoutMs = DEFAULT_STARTUP_MS, maxQueuedRequests = DEFAULT_QUEUE,
    } = options;
    if (!validLaunchPath(binary) || !validLaunchPath(database)) {
      throw new TypeError('Bridge core launch paths must be trusted absolute paths');
    }
    if (runtimeDirectory !== undefined && !validLaunchPath(runtimeDirectory)) {
      throw new TypeError('Bridge core runtime directory must be a trusted absolute path');
    }
    if (typeof accountId !== 'string' || accountId.length === 0 || accountId.length > MAX_ACCOUNT_CHARS) {
      throw new TypeError('Bridge core needs one valid account ID');
    }
    if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string' && !arg.includes('\0'))) {
      throw new TypeError('Bridge core arguments must be fixed strings');
    }
    if (!Number.isSafeInteger(startupTimeoutMs) || startupTimeoutMs <= 0 || startupTimeoutMs > MAX_STARTUP_MS) {
      throw new TypeError('Invalid Bridge core startup timeout');
    }
    if (!Number.isSafeInteger(maxQueuedRequests) || maxQueuedRequests < 0 || maxQueuedRequests > MAX_QUEUE) {
      throw new TypeError('Invalid Bridge core request queue bound');
    }
    this.binary = binary;
    this.args = [...args];
    this.database = database;
    this.accountId = accountId;
    this.runtimeDirectory = runtimeDirectory;
    this.startupTimeoutMs = startupTimeoutMs;
    this.maxQueuedRequests = maxQueuedRequests;
  }

  get state(): BridgeCoreSidecarState {
    return this.lifecycle;
  }

  /** The current child's process ID (diagnostics and tests only). */
  get pid(): number | undefined {
    return this.active?.process.pid;
  }

  /**
   * Send one request. Requests run one at a time in arrival order. Up to
   * `maxQueuedRequests` wait, and later ones fail with `busy`. Aborting a
   * waiting request removes it before anything is sent.
   */
  async request<T = unknown>(
    operation: string,
    args?: Readonly<Record<string, unknown>>,
    options: BridgeCoreIpcOptions = {},
  ): Promise<T> {
    if (this.failure) throw this.failure;
    if (options.signal?.aborted) throw abortedError();
    if (this.turns.busy && this.turns.queued >= this.maxQueuedRequests) {
      throw new BridgeCoreIpcError('busy', 'Too many Bridge core requests are waiting');
    }
    await this.turns.acquire(options.signal);
    try {
      if (this.failure) throw this.failure;
      options.signal?.throwIfAborted();
      const current = await this.ready(options.signal);
      const connection = current.connection;
      if (!connection) throw closedError();
      try {
        return await connection.request<T>(operation, args, options);
      } finally {
        // A request that closed its connection can neither be resumed nor replayed.
        if (connection.closed) await this.retire(current);
      }
    } finally {
      this.turns.release();
    }
  }

  /** Stop the child, remove its endpoint and refuse every later request. */
  async close(): Promise<void> {
    this.closeWith(closedError());
    await Promise.all([...this.children].map(child => this.retire(child).catch(() => undefined)));
    await this.retiring?.catch(() => undefined);
  }

  private closeWith(error: BridgeCoreIpcError): void {
    this.failure ??= error;
    this.lifecycle = 'closed';
    this.stop.abort(this.failure);
    this.turns.rejectAll(this.failure);
  }

  private async ready(signal: AbortSignal | undefined): Promise<RunningCore> {
    await this.retiring?.catch(() => undefined);
    if (this.failure) throw this.failure;
    const current = this.active;
    if (current && !current.cleanup) {
      if (current.connection && !current.connection.closed) return current;
      // The sidecar closed an idle connection. The child itself is still ours.
      if (alive(current.process) && current.endpoint !== undefined) {
        try {
          current.connection = await this.connect(current.endpoint, current.token, signal);
          return current;
        } catch {
          if (signal?.aborted) throw abortedError();
          if (this.failure) throw this.failure;
          // Nothing was sent. Replace the child below.
        }
      }
      await this.retire(current);
      if (this.failure) throw this.failure;
    }
    return this.launch(signal);
  }

  private connect(endpoint: string, token: Buffer, signal: AbortSignal | undefined): Promise<BridgeCoreConnection> {
    const limit = AbortSignal.any([this.stop.signal, ...(signal ? [signal] : [])]);
    return connectBridgeCore(endpoint, token, { signal: limit, timeoutMs: this.startupTimeoutMs });
  }

  private retire(owned: RunningCore): Promise<void> {
    if (owned.cleanup) return owned.cleanup;
    if (owned === this.active) {
      this.active = undefined;
      if (this.lifecycle !== 'closed') this.lifecycle = 'idle';
    }
    const cleanup = release(owned).finally(() => this.children.delete(owned)).catch((error: unknown) => {
      this.closeWith(new BridgeCoreIpcError('startup', 'Bridge core sidecar did not exit'));
      throw error;
    }).finally(() => {
      if (this.retiring === cleanup) this.retiring = undefined;
    });
    owned.cleanup = cleanup;
    this.retiring = cleanup;
    return cleanup;
  }

  private countLaunch(): void {
    const now = Date.now();
    this.launches = this.launches.filter(started => now - started < RESTART_WINDOW_MS);
    if (this.launches.length >= RESTART_LIMIT) {
      this.closeWith(new BridgeCoreIpcError('restart-limit', 'Bridge core sidecar restarted too often'));
      throw this.failure;
    }
    this.launches.push(now);
  }

  private async launch(signal: AbortSignal | undefined): Promise<RunningCore> {
    this.countLaunch();
    this.lifecycle = 'starting';
    const deadline = AbortSignal.timeout(this.startupTimeoutMs);
    const limit = AbortSignal.any([this.stop.signal, deadline, ...(signal ? [signal] : [])]);
    let directory: string | undefined;
    let owned: RunningCore | undefined;
    try {
      if (process.platform !== 'win32') {
        directory = await mkdtemp(join(this.runtimeDirectory ?? tmpdir(), 'bridge-core-'));
      }
      const runDir = directory === undefined ? undefined : join(directory, 'ipc');
      const socket = runDir === undefined ? undefined : join(runDir, 'core.sock');
      if (socket !== undefined && Buffer.byteLength(socket) > UNIX_SOCKET_LIMIT) {
        throw startupError('Bridge core runtime directory path is too long');
      }
      limit.throwIfAborted();
      const child = spawn(this.binary, [...this.args], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const exited = new Promise<void>(resolve => { child.once('close', () => resolve()); });
      const diagnostics = { text: '' };
      child.on('error', () => { /* Reported as a missing announcement. */ });
      child.stdin.on('error', () => { /* A refused launch closes stdin early. */ });
      child.stderr.on('data', (chunk: Buffer) => {
        const room = DIAGNOSTIC_LIMIT - diagnostics.text.length;
        if (room > 0) diagnostics.text += chunk.toString('utf8').slice(0, room);
        chunk.fill(0);
      });
      const started: RunningCore = { process: child, exited, directory, diagnostics, token: randomBytes(32) };
      owned = started;
      this.children.add(started);
      const launchLine = Buffer.from(JSON.stringify({
        token: started.token.toString('hex'),
        userId: this.accountId,
        db: this.database,
        keySource: 'os',
        ...(runDir === undefined ? {} : { runDir }),
      }) + '\n', 'utf8');
      child.stdin.write(launchLine, () => launchLine.fill(0));
      try {
        const announcement = readEndpoint(child, socket);
        // If the deadline wins the race, the reader still settles when the child is stopped.
        announcement.catch(() => undefined);
        started.endpoint = await interruptible(announcement, limit);
        started.connection = await this.connect(started.endpoint, started.token, limit);
      } catch (error) {
        if (signal?.aborted) throw abortedError();
        if (this.failure) throw this.failure;
        if (deadline.aborted) throw new BridgeCoreIpcError('timeout', 'Bridge core sidecar did not start in time');
        // Let a refusing child finish its diagnostic before classifying it.
        await Promise.race([exited, delay(REFUSAL_WAIT_MS, undefined, { ref: false })]);
        throw classifyStartup(diagnostics.text, error);
      }
      this.active = started;
      this.lifecycle = 'ready';
      void exited.then(() => this.retire(started)).catch(() => undefined);
      return started;
    } catch (error) {
      if (owned) await this.retire(owned).catch(() => undefined);
      else if (directory !== undefined) await rm(directory, { recursive: true, force: true });
      if (this.failure) throw this.failure;
      this.lifecycle = 'idle';
      if (error instanceof BridgeCoreIpcError && ['startup', 'account-erased', 'storage-locked'].includes(error.code)) {
        // Fail closed: a refused launch is never retried behind the caller's back.
        this.closeWith(error);
      }
      throw error;
    }
  }
}

async function release(owned: RunningCore): Promise<void> {
  try {
    owned.connection?.close();
    owned.process.stdin.end();
    const exitedWithin = (milliseconds: number): Promise<boolean> => Promise.race([
      owned.exited.then(() => true),
      delay(milliseconds, false, { ref: false }),
    ]);
    if (!(await exitedWithin(SHUTDOWN_WAIT_MS))) {
      owned.process.kill('SIGTERM');
      if (!(await exitedWithin(SHUTDOWN_WAIT_MS))) {
        owned.process.kill('SIGKILL');
        if (!(await exitedWithin(SHUTDOWN_WAIT_MS))) throw new Error('Bridge core sidecar did not exit');
      }
    }
  } finally {
    owned.token.fill(0);
    owned.diagnostics.text = '';
    if (owned.directory !== undefined) await rm(owned.directory, { recursive: true, force: true });
  }
}
