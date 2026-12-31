// client/js/core/e2ee/worker-core.ts — what the encrypted-conversations worker does with each message.
//
// The worker (workers/e2ee-worker.ts) is the only place the WebAssembly module runs: it has a policy of its own that lets
// WebAssembly compile (server/app/e2eeWorkerCsp.ts); the document's policy does not. The page gives it the key
// (passkey-key.ts) and commands; the worker answers once the rows of each answer are kept in IndexedDB. Commands run
// one after another, in the order they came, so that the ratchets never move twice from the same state.

import { E2eeDevice, E2eeError, type Command, type E2eeCore, type RowStore } from './device.ts';

export type Request =
  | { id: number; type: 'open'; user: string; key: string }
  | { id: number; type: 'ask'; command: Command }
  | { id: number; type: 'close' };

export type Reply =
  | { id: number; ok: true; answer: Record<string, unknown> }
  | { id: number; ok: false; error: { kind: string; why: string } };

export interface WorkerDeps {
  loadCore(): Promise<E2eeCore>;
  store: RowStore;
}

function why(error: unknown): { kind: string; why: string } {
  if (error instanceof E2eeError) return { kind: error.kind, why: error.why };
  // A store or a module that broke says only that it did: its message could name a path or a row.
  return { kind: 'host', why: error instanceof Error && error.message === 'the store refused' ? error.message : 'the browser refused' };
}

export function createE2eeWorkerHandler(deps: WorkerDeps, reply: (message: Reply) => void): (request: Request) => Promise<void> {
  let core: Promise<E2eeCore> | null = null;
  let device: E2eeDevice | null = null;
  let queue: Promise<void> = Promise.resolve();

  const run = async (request: Request): Promise<Record<string, unknown>> => {
    switch (request.type) {
      case 'open': {
        core ??= deps.loadCore().catch((failed: unknown) => { core = null; throw failed; });
        device?.close();
        device = null;
        const opened = new E2eeDevice(await core, deps.store, request.user, request.key);
        const answer = await opened.open();
        device = opened;
        return { device: answer.device, code: answer.code };
      }
      case 'ask': {
        if (!device) throw new E2eeError({ kind: 'unavailable', why: 'no device is open' });
        const { ok: _ok, writes: _writes, ...answer } = await device.ask(request.command);
        return answer;
      }
      case 'close':
        device?.close();
        device = null;
        return {};
      default:
        throw new E2eeError({ kind: 'input', why: 'not a request' });
    }
  };

  return (request: Request) => {
    const next = queue.then(async () => {
      try {
        reply({ id: request.id, ok: true, answer: await run(request) });
      } catch (error) {
        reply({ id: request.id, ok: false, error: why(error) });
      }
    });
    queue = next;
    return next;
  };
}
