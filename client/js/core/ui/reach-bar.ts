// D10-34-16 — one-handed use of a phone.
//
// With one-handed use on (Settings > Controls), the controls that sit at the top of a phone's screen, out of reach of
// the thumb of the hand that holds it, are also put in a short column at the bottom of that hand's side: search,
// back, forward and settings. The column shows on narrow screens only (css/modules/reach-bar.css), and each of its
// buttons calls the same action as the control it stands for, so it opens nothing those controls do not.

import { BridgeRegistry } from '../bridge-registry.ts';
import { locale, t } from '../i18n/index.ts';
import { getOneHanded } from '../product-preferences.ts';

interface ReachAction { id: 'search' | 'back' | 'forward' | 'settings'; labelKey: string; call: string; icon: string }

const ACTIONS: ReachAction[] = [
  { id: 'search', labelKey: 'oh_reach_search', call: 'openCommandPalette', icon: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>' },
  { id: 'back', labelKey: 'nav_back', call: 'navigateBack', icon: '<path d="M15 5 8 12l7 7"/>' },
  { id: 'forward', labelKey: 'nav_forward', call: 'navigateForward', icon: '<path d="m9 5 7 7-7 7"/>' },
  { id: 'settings', labelKey: 'oh_reach_settings', call: 'openSettingsModal', icon: '<circle cx="12" cy="12" r="3"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M5.6 18.4l1.8-1.8M16.6 7.4l1.8-1.8"/>' },
];

let bar: HTMLElement | null = null;

function label(): void {
  if (!bar) return;
  bar.setAttribute('aria-label', t('oh_reach_aria'));
  for (const action of ACTIONS) {
    const button = bar.querySelector<HTMLButtonElement>(`[data-reach="${action.id}"]`);
    if (!button) continue;
    button.setAttribute('aria-label', t(action.labelKey));
    button.title = t(action.labelKey);
  }
}

function paintHistory(): void {
  if (!bar) return;
  const state = BridgeRegistry.get<() => { canBack: boolean; canForward: boolean }>('getNavigationHistoryState')?.();
  for (const [id, can] of [['back', state?.canBack === true], ['forward', state?.canForward === true]] as const) {
    const button = bar.querySelector<HTMLButtonElement>(`[data-reach="${id}"]`);
    if (button) { button.disabled = !can; button.setAttribute('aria-disabled', String(!can)); }
  }
}

/** Builds the column once; whether it shows is the stylesheet's (html[data-one-handed] on a narrow screen). */
export function mountReachBar(doc: Document = document): HTMLElement {
  if (bar && doc.contains(bar)) return bar;
  bar = doc.createElement('nav');
  bar.className = 'reach-bar';
  bar.id = 'reach-bar';
  bar.dataset.testid = 'reach-bar';
  for (const action of ACTIONS) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'reach-btn';
    button.dataset.reach = action.id;
    button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${action.icon}</svg>`;
    button.addEventListener('click', () => {
      if (BridgeRegistry.has(action.call)) BridgeRegistry.call(action.call);
    });
    bar.append(button);
  }
  doc.body.append(bar);
  label();
  paintHistory();
  return bar;
}

export function unmountReachBar(): void { bar?.remove(); bar = null; }

function start(): void {
  // Built only for someone who turned it on, now or later: nobody else carries four more buttons.
  if (getOneHanded() !== 'off') mountReachBar();
  document.addEventListener('bridge:one-handed-changed', (event) => {
    const mode = (event as CustomEvent<{ oneHanded: string }>).detail?.oneHanded;
    if (mode && mode !== 'off') mountReachBar();
  });
  document.addEventListener('bridge:navigation-history-changed', paintHistory);
  locale.subscribe(() => label());
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}
