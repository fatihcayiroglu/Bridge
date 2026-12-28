// client/js/core/wellbeing/wellbeing-runtime.ts — the parts of digital wellbeing (D10-23) that run with the app: a
// minute of use counted while Bridge is in front and used, a word after a long stretch, and the summary of what was
// held back once a quiet time is over. All of it on this device; nothing is sent.

import { labOn } from '../labs/labs-client.ts';
import { BridgeRegistry } from '../bridge-registry.ts';
import { t } from '../i18n/reactive.svelte.ts';
import { loadNotificationDevicePolicy, isQuietHoursActive } from '../notifications/notification-device-policy.ts';
import { addMinute, clearHeld, loadWellbeing, readHeld, summarize, syncPriority, type HeldSummary } from './wellbeing-store.ts';

/** Without a key press, a touch or a click for this long, the person is taken to be away. */
export const AWAY_AFTER_MS = 5 * 60_000;
export const TICK_MS = 60_000;

export interface WellbeingDeps {
  now: () => number;
  visible: () => boolean;
  inCall: () => boolean;
  quietNow: (at: number) => boolean;
  toast: (text: string) => void;
  showSummary: (summary: HeldSummary, done: () => void) => void;
}

/** Decides each minute; the page wires it to the clock and the person's input (initWellbeing). */
export class WellbeingClock {
  private lastActive: number;
  private stretch = 0;
  private summaryOpen = false;

  constructor(private deps: WellbeingDeps) { this.lastActive = deps.now(); }

  /** The person pressed a key, touched or clicked. */
  touched(): void { this.lastActive = this.deps.now(); }

  tick(): void {
    const now = this.deps.now();
    const prefs = loadWellbeing();
    const active = this.deps.visible() && now - this.lastActive < AWAY_AFTER_MS;
    if (active && prefs.usage) addMinute(now);
    if (!active) this.stretch = 0;
    else if (prefs.breaks) {
      this.stretch += 1;
      // A call is no moment to be told to stop; the word waits until it ends.
      if (this.stretch >= prefs.breakMinutes && !this.deps.inCall()) {
        this.stretch = 0;
        this.deps.toast(t('wb_break_toast', 'Bridge’de {minutes} dakikadır varsın. Kısa bir ara vermek ister misin?', { minutes: prefs.breakMinutes }));
      }
    }
    this.maybeSummary(now);
  }

  /** Once it is no longer quiet, says once what was held back. */
  maybeSummary(now = this.deps.now()): void {
    if (this.summaryOpen || this.deps.quietNow(now)) return;
    // D10-24-08: switched off in Labs, nothing is shown; what was held stays until it is shown or cleared.
    if (!labOn('quiet-summary')) return;
    const held = readHeld();
    if (!held.length) return;
    if (!loadWellbeing().summaries) { clearHeld(); return; }
    this.summaryOpen = true;
    this.deps.showSummary(summarize(held), () => { this.summaryOpen = false; clearHeld(); });
  }
}

function inCall(): boolean {
  if (!BridgeRegistry.has('voicePanel:getControlState')) return false;
  return Boolean(BridgeRegistry.call<{ inVoice?: boolean }>('voicePanel:getControlState')?.inVoice);
}

function quietNow(at: number): boolean {
  const device = loadNotificationDevicePolicy();
  return device.dnd || isQuietHoursActive(device, new Date(at));
}

async function showSummary(summary: HeldSummary, done: () => void): Promise<void> {
  const { mountQuietSummary } = await import('./quiet-summary-mount.ts');
  mountQuietSummary(summary, done);
}

let clock: WellbeingClock | null = null;

export function initWellbeing(): WellbeingClock {
  if (clock) return clock;
  const c = new WellbeingClock({
    now: () => Date.now(),
    visible: () => document.visibilityState === 'visible' && document.hasFocus(),
    inCall,
    quietNow,
    toast: (text) => { if (BridgeRegistry.has('toast')) BridgeRegistry.call('toast', text, 'info'); },
    showSummary: (summary, done) => { void showSummary(summary, done); },
  });
  clock = c;
  for (const event of ['keydown', 'pointerdown', 'wheel', 'touchstart']) {
    window.addEventListener(event, () => c.touched(), { passive: true, capture: true });
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') c.maybeSummary(); });
  setInterval(() => c.tick(), TICK_MS);
  void syncPriority();
  return c;
}
