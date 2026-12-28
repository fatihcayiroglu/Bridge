// client/js/core/labs/labs-client.ts — what Bridge Labs (D10-24) says is on for this person, as the server worked it out
// (server/lib/labs). The client never decides that a feature is on: it asks, keeps the last answer on this device for the
// next start, and before any answer it takes a stable feature as on and anything else as off. An operator's switch reaches
// every connected client at once (socket labs:changed) and the next answer replaces what is kept. The request module is
// loaded when asked for, so that a component reading labOn does not start it.

import { BridgeRegistry } from '../bridge-registry.ts';

export type LabChannel = 'stable' | 'beta' | 'experimental';
export interface LabFeatureState {
  id: string; channel: LabChannel; where: string; requires: string[]; securitySensitive: boolean;
  on: boolean; reason: string; blockedBy?: string;
}
export interface LabsView { channel: LabChannel; optIns: string[]; optOuts: string[]; features: LabFeatureState[] }

const KEY = 'bridge_labs_v1';
/** The features whose code asks here, with their channel, so that a first start without an answer is right. */
const KNOWN: Record<string, LabChannel> = {
  automation: 'stable', spaces: 'stable', 'space-workflows': 'stable', 'quiet-summary': 'stable',
  'live-captions': 'stable', 'status-intent': 'stable', 'e2ee-messages': 'experimental',
};

let view: LabsView | null = read();
let requestModule: Promise<typeof import('../api-fetch.ts')> | null = null;
const requests = () => (requestModule ??= import('../api-fetch.ts'));
const listeners = new Set<() => void>();

function read(): LabsView | null {
  try {
    const raw = localStorage.getItem(KEY);
    const v = raw ? JSON.parse(raw) as LabsView : null;
    return v && Array.isArray(v.features) ? v : null;
  } catch { return null; }
}

function keep(next: LabsView | null): void {
  view = next;
  try {
    if (next) localStorage.setItem(KEY, JSON.stringify(next)); else localStorage.removeItem(KEY);
  } catch { /* a full or closed store keeps the answer for this page only */ }
  for (const fn of [...listeners]) { try { fn(); } catch { /* one listener does not stop the others */ } }
  document.dispatchEvent(new CustomEvent('bridge:labs-changed'));
}

/** Whether the feature is on for this person now. */
export function labOn(id: string): boolean {
  const state = view?.features.find((f) => f.id === id);
  if (state) return state.on;
  return KNOWN[id] === 'stable';
}

export function labsView(): LabsView | null { return view; }

export function onLabsChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Ask the server again. A failed answer keeps what is known. */
export async function refreshLabs(): Promise<LabsView | null> {
  try {
    const { apiFetch } = await requests();
    const res = await apiFetch('/api/labs');
    if (!res.ok) return view;
    const next = await res.json() as LabsView;
    if (!next || !Array.isArray(next.features)) return view;
    keep(next);
    return next;
  } catch { return view; }
}

export type ChoiceResult = { ok: true; view: LabsView } | { ok: false; code: string };

export async function saveLabsChoice(choice: { channel: LabChannel; optIns: string[]; optOuts: string[]; acknowledged?: boolean }): Promise<ChoiceResult> {
  try {
    const { apiFetch } = await requests();
    const res = await apiFetch('/api/labs/choice', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(choice),
    });
    const body = await res.json().catch(() => ({})) as LabsView & { error?: string };
    if (!res.ok) return { ok: false, code: typeof body.error === 'string' ? body.error : 'FAILED' };
    keep(body);
    return { ok: true, view: body };
  } catch { return { ok: false, code: 'OFFLINE' }; }
}

/** Forget what was kept: another person may sign in on this device. */
export function forgetLabs(): void { keep(null); }

let started = false;
export function initLabs(): void {
  if (started) return;
  started = true;
  document.addEventListener('bridge:auth-success', () => { void refreshLabs(); });
  document.addEventListener('bridge:socket-reconnected', () => { void refreshLabs(); });
  document.addEventListener('bridge:auth-logout', () => forgetLabs());
  let heard: unknown = null;
  document.addEventListener('bridge:socket-ready', () => {
    const socket = BridgeRegistry.get<{ on(event: string, fn: () => void): void }>('socket');
    if (!socket || socket === heard || typeof socket.on !== 'function') return;
    heard = socket;
    socket.on('labs:changed', () => { void refreshLabs(); });
    void refreshLabs();
  });
  void refreshLabs();
}

/** For tests. */
export function resetLabsForTests(next: LabsView | null = null): void {
  view = next; started = false; listeners.clear();
}
