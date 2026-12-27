import { createLogger } from './logger.ts';

// Which arrangement of the shell somebody chose. Like the theme it belongs to the device, not to the account. The script in
// index.html reads the same key before the first paint; `css/modules/layout-modes.css` says what each of them looks like.
export const LAYOUT_MODES = ['classic', 'focus', 'compact'] as const;
export type BridgeLayoutMode = typeof LAYOUT_MODES[number];
export const LAYOUT_STORAGE_KEY = 'bridge_ui_layout';

const log = createLogger('LayoutPrefs');

function stored(): BridgeLayoutMode {
  try {
    const kept = globalThis.localStorage?.getItem(LAYOUT_STORAGE_KEY);
    return isBridgeLayoutMode(kept) ? kept : 'classic';
  } catch { return 'classic'; }
}

type LayoutSubscriber = (mode: BridgeLayoutMode) => void;

let currentMode: BridgeLayoutMode = stored();
document.documentElement.dataset.layout = currentMode;
const subscribers = new Set<LayoutSubscriber>();

export function isBridgeLayoutMode(value: unknown): value is BridgeLayoutMode {
  return typeof value === 'string' && (LAYOUT_MODES as readonly string[]).includes(value);
}

export function getLayoutMode(): BridgeLayoutMode {
  return currentMode;
}

export function setLayoutMode(mode: BridgeLayoutMode): void {
  if (!isBridgeLayoutMode(mode)) throw new TypeError('Invalid Bridge layout mode');
  if (mode === currentMode) return;
  currentMode = mode;
  document.documentElement.dataset.layout = mode;
  try { globalThis.localStorage?.setItem(LAYOUT_STORAGE_KEY, mode); } catch { /* storage disabled: it holds until the page is closed */ }
  // Snapshot iteration makes unsubscribe-during-notification deterministic.
  // Isolate subscribers: one broken UI consumer must not prevent every other
  // mounted surface from observing the already-committed layout change.
  for (const subscriber of [...subscribers]) {
    try { subscriber(mode); }
    catch (err) {
      // Do not roll back `currentMode`: the mutation already committed. Keep
      // delivery progressing and surface the faulty consumer for diagnostics.
      try { log.error('subscriber failed', err); } catch { /* logger may be stubbed */ }
    }
  }
}

export function subscribeLayoutMode(cb: LayoutSubscriber): () => void {
  if (typeof cb !== 'function') throw new TypeError('Layout subscriber must be a function');
  subscribers.add(cb);
  try { cb(currentMode); }
  catch (err) {
    // Initial delivery is part of the same observable contract as later
    // updates: a broken consumer must not make subscription itself throw.
    try { log.error('subscriber failed', err); } catch { /* logger may be stubbed */ }
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    subscribers.delete(cb);
  };
}

/** Test-only: what a new start of the page finds. */
export function __resetLayoutPrefsForTests(): void {
  currentMode = stored();
  document.documentElement.dataset.layout = currentMode;
  subscribers.clear();
}
