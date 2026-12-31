// client/workers/e2ee-worker.ts — the encrypted-conversations worker (ADR-0016, web client).
//
// Built by scripts/build.js into dist/js/e2ee-worker.js. Its response carries a policy of its own that
// lets WebAssembly compile (server/app/e2eeWorkerCsp.ts); the module it compiles comes from this server only.
import { E2eeModule } from '../js/core/e2ee/device.ts';
import { IndexedDbRowStore } from '../js/core/e2ee/rows-store.ts';
import { createE2eeWorkerHandler, type Request } from '../js/core/e2ee/worker-core.ts';

const handle = createE2eeWorkerHandler({
  async loadCore() {
    const response = await fetch(new URL('./bridge-e2ee.wasm', self.location.href), { credentials: 'same-origin', cache: 'no-cache' });
    if (!response.ok) throw new Error('the module is not on this server');
    return E2eeModule.load(await WebAssembly.compileStreaming(response));
  },
  store: new IndexedDbRowStore(),
}, (reply) => self.postMessage(reply));

self.onmessage = (event: MessageEvent<Request>) => { void handle(event.data); };
