// client/js/core/spaces/space-runtime.ts — starts Bridge Spaces in the app: the active space is put
// back on start, its shortcuts work, the command palette can switch spaces, and the list is kept in
// step with the person's other devices when they have asked for that.

import { labOn, onLabsChange } from '../labs/labs-client.ts';
import { BridgeRegistry } from '../bridge-registry.ts';
import { apiFetch } from '../api-fetch.ts';
import { SpaceStore, type SyncApi } from './space-store.ts';
import { actionOfCombo, comboOfEvent, type ShortcutAction } from './space-model.ts';
import { appTarget } from './space-target.ts';

export const syncApi: SyncApi = {
  async get() {
    const res = await apiFetch<{ spaces: unknown[]; removed: unknown[]; version: number }>('/api/account/spaces');
    if (!res.ok) return null;
    return await res.typed();
  },
  async put(spaces, removed, version) {
    const res = await apiFetch<{ version: number }>('/api/account/spaces', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ spaces, removed, version }),
    });
    if (res.status === 409) return 'conflict';
    if (!res.ok) return null;
    return await res.typed();
  },
};

const REGISTRY_OF: Partial<Record<ShortcutAction, string>> = {
  commandPalette: 'openCommandPalette',
  globalSearch: 'openGlobalSearch',
  inbox: 'showInbox',
  friends: 'showFriendsPanel',
  directMessages: 'showDmPanel',
  saved: 'showSaved',
  toggleMute: 'voicePanel:toggleMute',
  toggleDeafen: 'voicePanel:toggleDeafen',
  leaveVoice: 'voicePanel:leaveVoice',
};

/** Runs what a shortcut stands for. False when that is not there right now (no voice call, say). */
export function runShortcut(store: SpaceStore, action: ShortcutAction): boolean {
  if (action === 'nextSpace') { void store.next(); return true; }
  if (action === 'leaveSpace') { store.leave(); return true; }
  const name = REGISTRY_OF[action];
  if (!name || !BridgeRegistry.has(name)) return false;
  try { BridgeRegistry.call(name); } catch { return false; }
  return true;
}

export function onSpaceKey(store: SpaceStore, e: KeyboardEvent): void {
  if (e.defaultPrevented || e.repeat || e.isComposing) return;
  if (!labOn('spaces')) return;
  // AltGr types letters on many keyboards (Turkish among them): it is never a shortcut.
  if (typeof e.getModifierState === 'function' && e.getModifierState('AltGraph')) return;
  const space = store.effective();
  if (!space) return;
  const combo = comboOfEvent(e);
  const action = combo ? actionOfCombo(space, combo) : null;
  if (!action) return;
  if (runShortcut(store, action)) { e.preventDefault(); e.stopPropagation(); }
}

let store: SpaceStore | null = null;
let barMounted = false;

async function mountBar(): Promise<void> {
  const target = document.getElementById('space-bar');
  // D10-24-08: switched off in Labs, the bar goes and no space is on; the spaces themselves stay kept.
  if (target) target.hidden = !labOn('spaces');
  if (!labOn('spaces')) { if (store?.active) store.leave(); return; }
  if (barMounted || !store?.active) return;
  if (!target) return;
  barMounted = true;
  const { mountSpaceBar } = await import('./space-bar-mount.ts');
  mountSpaceBar(target, store);
}

export function getSpaceStore(): SpaceStore | null { return store; }

export function initSpaces(): SpaceStore {
  if (store) return store;
  store = new SpaceStore(appTarget, syncApi);
  const s = store;
  BridgeRegistry.register('spaces:store', () => s);
  BridgeRegistry.register('spaces:activate', (id: unknown) => typeof id === 'string' ? s.activate(id) : Promise.resolve(false));
  BridgeRegistry.register('spaces:leave', () => s.leave());
  window.addEventListener('keydown', (e) => onSpaceKey(s, e), true);
  s.subscribe(() => { void mountBar(); });
  onLabsChange(() => { void mountBar(); });
  if (s.active) void s.apply();
  void mountBar();
  const pull = () => { if (s.syncing) void s.pull(); };
  document.addEventListener('bridge:auth-success', pull);
  document.addEventListener('bridge:socket-reconnected', pull);
  // Another device kept a newer list: read it (the server says so on the person's own room only).
  let heard: unknown = null;
  document.addEventListener('bridge:socket-ready', () => {
    const socket = BridgeRegistry.get<{ on(event: string, fn: (p: { revision?: number }) => void): void }>('socket');
    if (!socket || socket === heard || typeof socket.on !== 'function') return;
    heard = socket;
    socket.on('account:spaces', (p) => { if (s.syncing && Number(p?.revision) > s.version) void s.pull(); });
    pull();
  });
  return s;
}
