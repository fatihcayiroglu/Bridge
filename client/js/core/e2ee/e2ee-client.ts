// client/js/core/e2ee/e2ee-client.ts — the page's side of the encrypted-conversations worker.
//
// One worker for the page. `ask` resolves with the module's answer once the worker kept its rows, or rejects with an
// E2eeError that says which rule or operation failed. The key goes to the worker once, when the device opens.

import { E2eeError, type Command } from './device.ts';
import type { Reply, Request } from './worker-core.ts';

export const E2EE_WORKER_URL = '/js/e2ee-worker.js';

export interface WorkerLike {
  postMessage(message: Request): void;
  onmessage: ((event: MessageEvent<Reply>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  terminate(): void;
}

type Body =
  | { type: 'open'; user: string; key: string }
  | { type: 'ask'; command: Command }
  | { type: 'close' };

type Pending = { resolve: (answer: Record<string, unknown>) => void; reject: (error: Error) => void };

export class E2eeClient {
  private readonly worker: WorkerLike;
  private readonly pending = new Map<number, Pending>();
  private next = 1;

  constructor(worker: WorkerLike = new Worker(E2EE_WORKER_URL, { type: 'module', name: 'bridge-e2ee' }) as unknown as WorkerLike) {
    this.worker = worker;
    worker.onmessage = (event) => {
      const reply = event.data;
      const waiting = this.pending.get(reply.id);
      if (!waiting) return;
      this.pending.delete(reply.id);
      if (reply.ok) waiting.resolve(reply.answer);
      else waiting.reject(new E2eeError(reply.error));
    };
    worker.onerror = () => {
      const broken = new E2eeError({ kind: 'host', why: 'the worker stopped' });
      for (const waiting of this.pending.values()) waiting.reject(broken);
      this.pending.clear();
    };
  }

  private send(request: Body): Promise<Record<string, unknown>> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...request, id } as Request);
    });
  }

  open(user: string, key: string): Promise<Record<string, unknown>> { return this.send({ type: 'open', user, key }); }
  ask(command: Command): Promise<Record<string, unknown>> { return this.send({ type: 'ask', command }); }
  close(): Promise<Record<string, unknown>> { return this.send({ type: 'close' }); }

  terminate(): void {
    this.worker.terminate();
    const gone = new E2eeError({ kind: 'host', why: 'the worker was closed' });
    for (const waiting of this.pending.values()) waiting.reject(gone);
    this.pending.clear();
  }
}
