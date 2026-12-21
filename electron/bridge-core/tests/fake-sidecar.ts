// A stand-in for bridge-core-sidecar that follows its launch contract (one
// JSON line on stdin, one endpoint line on stdout, exit when stdin closes) and
// serves BRIDGE-IPC/2 with the independent server in ./wire.ts. It records each
// launch (never the token) so tests can check what the supervisor sent.
//
// Usage: node fake-sidecar.js <mode> <record-file>
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { accept } from './wire';

const [mode = 'ok', recordFile] = process.argv.slice(2);
if (recordFile === undefined) process.exit(64);

function record(entry: Record<string, unknown>): void {
  appendFileSync(recordFile as string, `${JSON.stringify({ pid: process.pid, mode, ...entry })}\n`);
}

function refuse(diagnostic: string): never {
  process.stderr.write(`bridge-core-sidecar: ${diagnostic}\n`);
  process.exit(2);
}

// Reads with listeners rather than `for await`, which would destroy stdin on
// return and hide the parent's later end-of-stdin from the exit handler.
function readLaunch(): Promise<Record<string, unknown>> {
  return new Promise(resolve => {
    let received = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      received = Buffer.concat([received, chunk]);
      const end = received.indexOf(10);
      if (end >= 0) {
        process.stdin.off('data', onData);
        process.stdin.off('end', onEnd);
        resolve(JSON.parse(received.subarray(0, end).toString('utf8')) as Record<string, unknown>);
      } else if (received.length > 8192) {
        refuse('invalid launch line length or terminator');
      }
    };
    const onEnd = (): void => refuse('invalid launch line length or terminator');
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
  });
}

const received: string[] = [];

async function serve(socket: Socket, token: Buffer): Promise<void> {
  socket.on('error', () => {});
  const wire = await accept(socket, token, { goodProof: mode !== 'wrong-proof' });
  for (let seq = 1n; ; seq += 1n) {
    const body = await wire.request(seq);
    received.push(body.cmd);
    const reply = (result: unknown): boolean => socket.write(wire.encode(seq, { v: 1, id: body.id, ok: true, result }));
    switch (body.cmd) {
      case 'session.status':
        reply({ userId: launchUser, pid: process.pid });
        break;
      case 'echo':
        reply(body.args);
        break;
      case 'log':
        reply([...received]);
        break;
      case 'slow':
        await delay(Number(body.args['ms']));
        reply({ slept: body.args['ms'] });
        break;
      case 'crash':
        process.exit(70);
        break;
      case 'idle-close':
        reply(null);
        await delay(20);
        socket.end();
        return;
      case 'refuse':
        socket.write(wire.encode(seq, { v: 1, id: body.id, ok: false, error: { kind: 'not-found', message: 'fixture' } }));
        break;
      default:
        socket.write(wire.encode(seq, { v: 1, id: body.id, ok: false, error: { kind: 'invalid', message: 'fixture' } }));
    }
  }
}

let launchUser = '';

async function main(): Promise<void> {
  if (mode === 'stubborn' && process.platform !== 'win32') process.on('SIGTERM', () => { /* Ignore. */ });
  const launch = await readLaunch();
  const keys = Object.keys(launch).sort();
  const token = typeof launch['token'] === 'string' ? launch['token'] : '';
  record({
    keys,
    keySource: launch['keySource'],
    userId: launch['userId'],
    db: launch['db'],
    runDir: launch['runDir'],
    tokenWellFormed: /^[0-9a-f]{64}$/.test(token),
  });
  if (launch['keySource'] !== 'os') refuse('launch line: keySource must be os when present');
  if ('keyHex' in launch) refuse('launch line: OS-keyed storage forbids keyHex');
  if (mode === 'erased') refuse('Local account was erased on this device');
  if (mode === 'locked') refuse('OS-keyed device storage is already owned or cannot be locked');
  launchUser = String(launch['userId']);
  // Like the real sidecar: the parent closing stdin ends the process.
  process.stdin.once('end', () => {
    if (!mode.startsWith('stubborn')) process.exit(0);
  });
  if (mode === 'silent' || mode === 'stubborn-silent') {
    await delay(60_000);
    return;
  }
  if (mode === 'garbage') {
    process.stdout.write('{"socket": 1}\n');
    await delay(60_000);
    return;
  }
  if (mode === 'oversized') {
    process.stdout.write('x'.repeat(5000));
    await delay(60_000);
    return;
  }
  const secret = Buffer.from(token, 'hex');
  const server = createServer(socket => { void serve(socket, secret).catch(() => socket.destroy()); });
  let endpoint: string;
  if (process.platform === 'win32') {
    endpoint = `\\\\.\\pipe\\bridge-core-${randomBytes(32).toString('hex')}`;
  } else {
    const runDir = String(launch['runDir']);
    mkdirSync(runDir, { mode: 0o700 });
    endpoint = join(runDir, 'core.sock');
  }
  await new Promise<void>(resolve => server.listen(endpoint, resolve));
  record({ endpoint });
  process.stdout.write(`${JSON.stringify(process.platform === 'win32' ? { pipe: endpoint } : { socket: endpoint })}\n`);
}

void main().catch(() => process.exit(3));
