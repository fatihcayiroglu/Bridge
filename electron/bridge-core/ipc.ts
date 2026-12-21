// Main-process transport for the Rust bridge-core-sidecar BRIDGE-IPC/2 wire.
//
// The wire format is defined in rust/bridge-core-sidecar/src/lib.rs and must
// stay byte-identical to it:
//   raw frame   = u32 length ‖ payload[length]            (big-endian)
//   hello (c→s) = raw("BRIDGE-IPC/2" ‖ client_nonce[32])
//   reply (s→c) = raw(server_nonce[32] ‖ proof[32])
//   data        = raw(u64 seq ‖ body ‖ tag[32]),  tag = HMAC(dir_key, seq ‖ body)
//   derive(l, cn, sn) = HMAC-SHA256(token, l ‖ 0x00 ‖ u32 32 ‖ cn ‖ u32 32 ‖ sn)
// Only the Electron main process may use this module. The renderer never sees
// the endpoint name or the capability token. Nothing here logs request or
// response bodies, tokens or keys.
import { Buffer } from 'node:buffer';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import { posix } from 'node:path';
import { TextDecoder } from 'node:util';

const PROTOCOL = Buffer.from('BRIDGE-IPC/2', 'ascii');
const PIPE_PREFIX = '\\\\.\\pipe\\bridge-core-';
const NONCE_BYTES = 32;
const TAG_BYTES = 32;
const SEQUENCE_BYTES = 8;
const LENGTH_BYTES = 4;
const FRAME_OVERHEAD = SEQUENCE_BYTES + TAG_BYTES;
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 16 * MAX_REQUEST_BYTES;
const MAX_SEQUENCE = (1n << 64n) - 1n;
const HANDSHAKE_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 10_000;
const NONCE_LENGTH = Buffer.from([0, 0, 0, NONCE_BYTES]);
const LABEL_TERMINATOR = Buffer.from([0]);
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const REMOTE_ERROR_KINDS = ['invalid', 'decrypt', 'corruption', 'erased', 'full', 'conflict', 'not-found', 'backend'] as const;

export type BridgeCoreRemoteErrorKind = typeof REMOTE_ERROR_KINDS[number];
export type BridgeCoreIpcErrorCode =
  | 'invalid-endpoint' | 'invalid-token' | 'invalid-options' | 'invalid-request'
  | 'closed' | 'busy' | 'timeout' | 'aborted' | 'connection' | 'authentication' | 'protocol'
  // Supervisor (sidecar.ts) launch failures. None of them is retried.
  | 'startup' | 'account-erased' | 'storage-locked' | 'restart-limit';

export class BridgeCoreIpcError extends Error {
  constructor(public readonly code: BridgeCoreIpcErrorCode, message: string) {
    super(message);
    this.name = 'BridgeCoreIpcError';
  }
}

export class BridgeCoreRemoteError extends Error {
  constructor(public readonly kind: BridgeCoreRemoteErrorKind) {
    super('Bridge core refused the request');
    this.name = 'BridgeCoreRemoteError';
  }
}

export interface BridgeCoreIpcOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface BridgeCoreConnection {
  readonly closed: boolean;
  request<T = unknown>(operation: string, args?: Readonly<Record<string, unknown>>, options?: BridgeCoreIpcOptions): Promise<T>;
  close(): void;
}

function failProtocol(): BridgeCoreIpcError {
  return new BridgeCoreIpcError('protocol', 'Invalid Bridge core IPC response');
}

function disconnected(): BridgeCoreIpcError {
  return new BridgeCoreIpcError('connection', 'Bridge core connection ended');
}

function deadline(options: BridgeCoreIpcOptions, maximumMs: number) {
  const duration = options.timeoutMs ?? maximumMs;
  if (!Number.isSafeInteger(duration) || duration <= 0) {
    throw new BridgeCoreIpcError('invalid-options', 'Bridge core timeout must be a positive integer');
  }
  const controller = new AbortController();
  const abort = () => controller.abort(new BridgeCoreIpcError('aborted', 'Bridge core operation was canceled'));
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new BridgeCoreIpcError('timeout', 'Bridge core operation exceeded its deadline'));
  }, Math.min(duration, maximumMs));
  timer.unref();
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
    },
  };
}

function checkEndpoint(endpoint: string): void {
  const unixLimit = process.platform === 'linux' ? 107 : 103;
  const valid = process.platform === 'win32'
    ? endpoint.startsWith(PIPE_PREFIX) && /^[0-9a-f]{64}$/.test(endpoint.slice(PIPE_PREFIX.length))
    : posix.isAbsolute(endpoint) && !endpoint.includes('\0') && Buffer.byteLength(endpoint) <= unixLimit;
  if (!valid) throw new BridgeCoreIpcError('invalid-endpoint', 'Invalid Bridge core IPC endpoint');
}

function waitForSocket(socket: Socket, event: 'connect' | 'readable', signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (socket.destroyed || (event === 'readable' && socket.readableEnded)) throw disconnected();
  return new Promise((resolve, reject) => {
    const finish = (error?: unknown) => {
      socket.off(event, ready);
      socket.off('close', closed);
      socket.off('end', closed);
      socket.off('error', closed);
      signal.removeEventListener('abort', aborted);
      if (error) reject(error);
      else resolve();
    };
    const ready = () => finish();
    const closed = () => finish(disconnected());
    const aborted = () => finish(signal.reason);
    socket.once(event, ready);
    socket.once('close', closed);
    socket.once('end', closed);
    socket.once('error', closed);
    signal.addEventListener('abort', aborted, { once: true });
  });
}

async function readExact(socket: Socket, length: number, signal: AbortSignal): Promise<Buffer> {
  const data = Buffer.allocUnsafe(length);
  let offset = 0;
  try {
    while (offset < length) {
      signal.throwIfAborted();
      // Read only bytes already queued, so a large frame never grows the socket high-water mark.
      const chunk: Buffer | null = socket.read(Math.min(length - offset, socket.readableLength || 1));
      if (chunk === null) {
        await waitForSocket(socket, 'readable', signal);
        continue;
      }
      offset += chunk.copy(data, offset);
      chunk.fill(0);
    }
    return data;
  } catch (error) {
    data.fill(0);
    throw error;
  }
}

async function readFrame(socket: Socket, maximum: number, signal: AbortSignal): Promise<Buffer> {
  const header = await readExact(socket, LENGTH_BYTES, signal);
  const length = header.readUInt32BE();
  if (length > maximum) throw failProtocol();
  return readExact(socket, length, signal);
}

function writeFrame(socket: Socket, frame: Buffer, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted || socket.destroyed) {
      frame.fill(0);
      reject(signal.aborted ? signal.reason : disconnected());
      return;
    }
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const written = (error?: Error | null) => {
      signal.removeEventListener('abort', abort);
      // The writable side may still be holding this buffer until its callback.
      frame.fill(0);
      if (error) reject(disconnected());
      else resolve();
    };
    try {
      socket.write(frame, written);
    } catch {
      written(disconnected());
    }
  });
}

function derive(token: Buffer, label: string, clientNonce: Buffer, serverNonce: Buffer): Buffer {
  return createHmac('sha256', token).update(label, 'ascii').update(LABEL_TERMINATOR)
    .update(NONCE_LENGTH).update(clientNonce).update(NONCE_LENGTH).update(serverNonce).digest();
}

function tag(key: Buffer, payload: Buffer): Buffer {
  return createHmac('sha256', key).update(payload).digest();
}

function encodeRequest(token: Buffer, key: Buffer, seq: bigint, id: string, operation: string, args: Readonly<Record<string, unknown>>): Buffer {
  let json: string;
  try {
    json = JSON.stringify({ v: 1, id, token: token.toString('hex'), cmd: operation, args });
  } catch {
    throw new BridgeCoreIpcError('invalid-request', 'Bridge core request cannot be serialized');
  }
  const size = Buffer.byteLength(json, 'utf8');
  if (size > MAX_REQUEST_BYTES) throw new BridgeCoreIpcError('invalid-request', 'Bridge core request is too large');
  const frame = Buffer.allocUnsafe(LENGTH_BYTES + FRAME_OVERHEAD + size);
  frame.writeUInt32BE(FRAME_OVERHEAD + size);
  frame.writeBigUInt64BE(seq, LENGTH_BYTES);
  frame.write(json, LENGTH_BYTES + SEQUENCE_BYTES, size, 'utf8');
  const tagStart = frame.length - TAG_BYTES;
  tag(key, frame.subarray(LENGTH_BYTES, tagStart)).copy(frame, tagStart);
  return frame;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function owns(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

type Reply = { ok: true; result: unknown } | { ok: false; kind: BridgeCoreRemoteErrorKind };

function decodeReply(key: Buffer, frame: Buffer, seq: bigint, id: string): Reply {
  if (frame.length < FRAME_OVERHEAD) throw failProtocol();
  const tagStart = frame.length - TAG_BYTES;
  if (!timingSafeEqual(tag(key, frame.subarray(0, tagStart)), frame.subarray(tagStart))) {
    throw new BridgeCoreIpcError('authentication', 'Bridge core IPC response authentication failed');
  }
  if (frame.readBigUInt64BE() !== seq) throw failProtocol();
  let value: unknown;
  try {
    value = JSON.parse(UTF8.decode(frame.subarray(SEQUENCE_BYTES, tagStart)));
  } catch {
    throw failProtocol();
  }
  if (!record(value) || value.v !== 1 || value.id !== id || Object.keys(value).length !== 4) throw failProtocol();
  if (value.ok === true && owns(value, 'result')) return { ok: true, result: value.result };
  if (value.ok !== false || !record(value.error) || typeof value.error.message !== 'string') throw failProtocol();
  const kind = REMOTE_ERROR_KINDS.find(candidate => candidate === (value.error as Record<string, unknown>).kind);
  if (!kind) throw failProtocol();
  return { ok: false, kind };
}

class CoreConnection implements BridgeCoreConnection {
  private sequence = 1n;
  private busy = false;
  private isClosed = false;

  get closed(): boolean {
    return this.isClosed || this.socket.destroyed;
  }

  constructor(private readonly socket: Socket, private readonly token: Buffer, private readonly c2s: Buffer, private readonly s2c: Buffer) {
    socket.once('close', () => this.close());
  }

  async request<T = unknown>(
    operation: string,
    args: Readonly<Record<string, unknown>> = {},
    options: BridgeCoreIpcOptions = {},
  ): Promise<T> {
    if (this.closed || this.socket.destroyed) throw new BridgeCoreIpcError('closed', 'Bridge core connection is closed');
    if (this.busy) throw new BridgeCoreIpcError('busy', 'A Bridge core request is already in flight');
    if (typeof operation !== 'string' || operation.length === 0 || !record(args)) {
      throw new BridgeCoreIpcError('invalid-request', 'Invalid Bridge core request');
    }
    if (this.sequence > MAX_SEQUENCE) {
      this.close();
      throw failProtocol();
    }
    const limit = deadline(options, REQUEST_TIMEOUT_MS);
    this.busy = true;
    let frame: Buffer | undefined;
    let reply: Buffer | undefined;
    try {
      limit.signal.throwIfAborted();
      const seq = this.sequence;
      const id = seq.toString();
      frame = encodeRequest(this.token, this.c2s, seq, id, operation, args);
      limit.signal.throwIfAborted();
      const outbound = frame;
      frame = undefined; // The write callback now owns zeroing the outbound bytes.
      let result: Reply;
      try {
        await writeFrame(this.socket, outbound, limit.signal);
        reply = await readFrame(this.socket, FRAME_OVERHEAD + MAX_RESPONSE_BYTES, limit.signal);
        result = decodeReply(this.s2c, reply, seq, id);
      } catch (error) {
        this.close();
        throw error;
      }
      this.sequence += 1n;
      if (!result.ok) throw new BridgeCoreRemoteError(result.kind);
      return result.result as T;
    } finally {
      limit.dispose();
      frame?.fill(0);
      reply?.fill(0);
      this.busy = false;
    }
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.socket.destroy();
    this.token.fill(0);
    this.c2s.fill(0);
    this.s2c.fill(0);
  }
}

export async function connectBridgeCore(
  endpoint: string,
  token: Uint8Array,
  options: BridgeCoreIpcOptions = {},
): Promise<BridgeCoreConnection> {
  checkEndpoint(endpoint);
  if (token.byteLength !== TAG_BYTES) throw new BridgeCoreIpcError('invalid-token', 'Bridge core token must be 32 bytes');
  const limit = deadline(options, HANDSHAKE_TIMEOUT_MS);
  const secret = Buffer.from(token);
  let socket: Socket | undefined;
  let clientNonce: Buffer | undefined;
  let reply: Buffer | undefined;
  let expectedProof: Buffer | undefined;
  try {
    limit.signal.throwIfAborted();
    try {
      socket = connect(endpoint);
    } catch {
      throw disconnected();
    }
    socket.on('error', () => { /* The active protocol operation handles connection failure. */ });
    await waitForSocket(socket, 'connect', limit.signal);

    clientNonce = randomBytes(NONCE_BYTES);
    const hello = Buffer.alloc(LENGTH_BYTES + PROTOCOL.length + NONCE_BYTES);
    hello.writeUInt32BE(hello.length - LENGTH_BYTES);
    PROTOCOL.copy(hello, LENGTH_BYTES);
    clientNonce.copy(hello, LENGTH_BYTES + PROTOCOL.length);
    await writeFrame(socket, hello, limit.signal);
    reply = await readFrame(socket, NONCE_BYTES + TAG_BYTES, limit.signal);
    if (reply.length !== NONCE_BYTES + TAG_BYTES) throw failProtocol();
    const serverNonce = reply.subarray(0, NONCE_BYTES);
    expectedProof = derive(secret, 'bridge-ipc/2 server-proof', clientNonce, serverNonce);
    if (!timingSafeEqual(expectedProof, reply.subarray(NONCE_BYTES))) {
      throw new BridgeCoreIpcError('authentication', 'Bridge core IPC server proof was rejected');
    }
    return new CoreConnection(
      socket, secret, derive(secret, 'bridge-ipc/2 c2s', clientNonce, serverNonce),
      derive(secret, 'bridge-ipc/2 s2c', clientNonce, serverNonce),
    );
  } catch (error) {
    socket?.destroy();
    secret.fill(0);
    throw error;
  } finally {
    limit.dispose();
    clientNonce?.fill(0);
    reply?.fill(0);
    expectedProof?.fill(0);
  }
}
