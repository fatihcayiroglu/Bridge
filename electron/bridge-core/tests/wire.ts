// Independent server side of BRIDGE-IPC/2 for tests. It is written from the
// wire description in rust/bridge-core-sidecar/src/lib.rs, not from ../ipc.ts,
// so a framing change on either side fails the tests.
import assert from 'node:assert/strict';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Socket } from 'node:net';

export const PROTOCOL = 'BRIDGE-IPC/2';
export const MAX_REQUEST = 1024 * 1024;
export const MAX_RESPONSE = 16 * MAX_REQUEST;
export const HELLO_BYTES = PROTOCOL.length + 32;

export function hmac(key: Buffer, bytes: Buffer): Buffer {
  return createHmac('sha256', key).update(bytes).digest();
}

export function lengthPrefix(length: number): Buffer {
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(length);
  return prefix;
}

export function raw(payload: Buffer): Buffer {
  return Buffer.concat([lengthPrefix(payload.length), payload]);
}

export function derive(token: Buffer, label: string, clientNonce: Buffer, serverNonce: Buffer): Buffer {
  return hmac(token, Buffer.concat([
    Buffer.from(`bridge-ipc/2 ${label}\0`, 'ascii'),
    lengthPrefix(clientNonce.length), clientNonce,
    lengthPrefix(serverNonce.length), serverNonce,
  ]));
}

export type FrameReader = (maximum: number) => Promise<Buffer>;

/** Read length-prefixed frames; rejects if the peer ends mid-frame or exceeds `maximum`. */
export function frameReader(socket: Socket): FrameReader {
  const source = socket[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let queued = Buffer.alloc(0);
  async function read(count: number): Promise<Buffer> {
    while (queued.length < count) {
      const next = await source.next();
      if (next.done) throw new Error('peer stream ended mid-frame');
      queued = Buffer.concat([queued, next.value]);
    }
    const answer = queued.subarray(0, count);
    queued = queued.subarray(count);
    return answer;
  }
  return async maximum => {
    const length = (await read(4)).readUInt32BE();
    if (length > maximum) throw new Error('client sent an oversized frame');
    return read(length);
  };
}

export interface RequestBody {
  v: number;
  id: string;
  token: string;
  cmd: string;
  args: Record<string, unknown>;
}

export interface ServerWire {
  readonly hello: Buffer;
  /** Read and verify the next request frame; returns its decoded body. */
  request(seq: bigint): Promise<RequestBody>;
  /** Encode a response frame for `seq` (value is JSON-encoded unless it is a Buffer). */
  encode(seq: bigint, value: unknown): Buffer;
}

/** Run the server half of the handshake. `goodProof: false` sends a corrupted proof. */
export async function accept(socket: Socket, token: Buffer, { goodProof = true } = {}): Promise<ServerWire> {
  const readFrame = frameReader(socket);
  const hello = await readFrame(HELLO_BYTES);
  assert.equal(hello.length, HELLO_BYTES);
  assert.equal(hello.subarray(0, PROTOCOL.length).toString('ascii'), PROTOCOL);
  const clientNonce = Buffer.from(hello.subarray(PROTOCOL.length));
  const serverNonce = randomBytes(32);
  const proof = derive(token, 'server-proof', clientNonce, serverNonce);
  if (!goodProof) proof[0] = (proof[0] ?? 0) ^ 0x01;
  socket.write(raw(Buffer.concat([serverNonce, proof])));
  const c2s = derive(token, 'c2s', clientNonce, serverNonce);
  const s2c = derive(token, 's2c', clientNonce, serverNonce);
  return {
    hello: Buffer.from(hello),
    async request(seq) {
      const frame = await readFrame(8 + MAX_REQUEST + 32);
      assert.ok(frame.length >= 40, 'request frame is shorter than seq + tag');
      const signed = frame.subarray(0, frame.length - 32);
      assert.ok(timingSafeEqual(hmac(c2s, signed), frame.subarray(frame.length - 32)), 'request tag');
      assert.equal(signed.readBigUInt64BE(), seq, 'request sequence');
      const body = JSON.parse(signed.subarray(8).toString('utf8')) as RequestBody;
      assert.deepEqual(Object.keys(body), ['v', 'id', 'token', 'cmd', 'args']);
      assert.equal(body.v, 1);
      assert.equal(body.id, String(seq));
      assert.equal(body.token, token.toString('hex'));
      return body;
    },
    encode(seq, value) {
      const sequence = Buffer.alloc(8);
      sequence.writeBigUInt64BE(seq);
      const json = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value), 'utf8');
      const signed = Buffer.concat([sequence, json]);
      return raw(Buffer.concat([signed, hmac(s2c, signed)]));
    },
  };
}

export const ok = (id: string, result: unknown = { active: true }) => ({ v: 1, id, ok: true, result });
