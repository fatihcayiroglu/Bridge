// client/js/core/continuity/handoff-listen.ts — hears offers from the person's other devices (D10-17) and loads what
// shows them only when one comes. Also opens the panel to offer what is done here.
import { BridgeRegistry } from '../bridge-registry.ts';
import { lazyPanel } from '../lazy-panel.ts';

interface SocketLike { on(event: string, fn: (payload: unknown) => void): void; off(event: string, fn: (payload: unknown) => void): void }
type Offer = import('./handoff.ts').Offer;

let bound: SocketLike | null = null;
let shown = new Set<string>();
const isOffer = (v: unknown): v is Offer => !!v && typeof v === 'object' && typeof (v as Offer).id === 'string' && typeof (v as Offer).kind === 'string'
  && typeof (v as Offer).expiresAt === 'number';

async function onOffer(payload: unknown): Promise<void> {
  if (!isOffer(payload) || shown.has(payload.id) || payload.expiresAt <= Date.now()) return;
  shown.add(payload.id);
  const { receive } = await import('./handoff.ts');
  await receive(payload);
}

/** What waited while this device was not connected, once it is again. */
async function onConnected(): Promise<void> {
  bind();
  const { pending } = await import('./handoff.ts');
  for (const o of await pending()) await onOffer(o);
}

function bind(): void {
  const socket = BridgeRegistry.get<SocketLike>('socket');
  if (!socket || socket === bound) return;
  bound?.off('handoff:offer', onOffer);
  socket.on('handoff:offer', onOffer);
  bound = socket;
}

function onSignedOut(): void {
  bound?.off('handoff:offer', onOffer);
  bound = null;
  shown = new Set();
}

document.addEventListener('bridge:socket-ready', () => { void onConnected(); });
document.addEventListener('bridge:socket-reconnected', () => { void onConnected(); });
document.addEventListener('bridge:auth-logout', onSignedOut);

export const handoffPanel = lazyPanel({
  rootId: 'handoff-root',
  load: () => import('./HandoffPanel.svelte'),
  openKeys: ['openHandoff'],
  closeKeys: ['closeHandoff'],
});

/** For tests: what this module holds. */
export const _handoffListenForTests = { onOffer, onConnected, onSignedOut, bind };
