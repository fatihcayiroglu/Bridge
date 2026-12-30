// client/js/core/layout/panel-resize.ts — the edges of the channel panel and the member list that change their widths
// (layout/panel-widths.ts). Each edge is a separator a keyboard can reach: arrows move it, Shift more, Home and End go to
// the narrowest and widest, Escape or Enter back to the usual width; a double click does that too.
import { BOUNDS, applyFolded, applyWidths, isFolded, loadFolded, loadWidths, setFolded, setWidth, widthForKey, widthOf, type Panel } from './panel-widths.ts';
import { locale, t } from '../i18n/index.ts';
import { BridgeRegistry } from '../bridge-registry.ts';

const PANELS: ReadonlyArray<{ panel: Panel; selector: string; edge: 'end' | 'start' }> = [
  { panel: 'sidebar', selector: '.channel-sidebar', edge: 'end' },
  { panel: 'members', selector: '#member-list', edge: 'start' },
];

function isRtl(): boolean { return document.documentElement.dir === 'rtl'; }

function label(panel: Panel): string {
  return panel === 'sidebar' ? t('pw_sidebar', 'Kanal panelinin genişliği') : t('pw_members', 'Üye listesinin genişliği');
}

function show(handle: HTMLElement, panel: Panel, width: number): void {
  handle.setAttribute('aria-valuenow', String(width));
  handle.setAttribute('aria-valuetext', t('pw_value', '{n} piksel', { n: width }));
}

/** Adds the edge to one panel; returns it, or null when the panel is not on the page or already has one. */
export function attachResizer(host: HTMLElement, panel: Panel, edge: 'end' | 'start'): HTMLElement | null {
  if (host.querySelector(':scope > .panel-resizer')) return null;
  const b = BOUNDS[panel];
  const handle = document.createElement('div');
  handle.className = `panel-resizer panel-resizer--${edge}`;
  handle.dataset.panel = panel;
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-orientation', 'vertical');
  handle.setAttribute('aria-label', label(panel));
  handle.setAttribute('aria-valuemin', String(b.min));
  handle.setAttribute('aria-valuemax', String(b.max));
  handle.tabIndex = 0;
  show(handle, panel, widthOf(panel));

  handle.addEventListener('keydown', (event) => {
    const next = widthForKey(panel, widthOf(panel), event.key, event.shiftKey, isRtl());
    if (next === null) return;
    event.preventDefault();
    show(handle, panel, setWidth(panel, next));
  });
  handle.addEventListener('dblclick', () => { show(handle, panel, setWidth(panel, null)); });
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = host.getBoundingClientRect().width || widthOf(panel);
    // Dragging towards the conversation widens: rightwards for the channel panel, leftwards for the member list.
    const sign = (edge === 'end') !== isRtl() ? 1 : -1;
    handle.setPointerCapture?.(event.pointerId);
    document.documentElement.classList.add('is-resizing-panel');
    const move = (e: PointerEvent) => { show(handle, panel, setWidth(panel, startWidth + sign * (e.clientX - startX))); };
    const end = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
      document.documentElement.classList.remove('is-resizing-panel');
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  });
  host.append(handle);
  return handle;
}

/** The header button that folds the channel panel says whether it is open (D11-05-09). */
function showSidebarButton(doc: Document): void {
  const button = doc.getElementById('btn-sidebar');
  if (!button) return;
  const open = !isFolded('sidebar');
  button.setAttribute('aria-expanded', String(open));
  const words = open ? t('pf_sidebar_hide', 'Kanal panelini gizle') : t('pf_sidebar_show', 'Kanal panelini göster');
  // Whoever puts the page into another language later says the same.
  const key = open ? 'pf_sidebar_hide' : 'pf_sidebar_show';
  button.dataset.tipI18n = key;
  button.dataset.i18nAriaLabel = key;
  button.setAttribute('aria-label', words);
  button.dataset.tip = words;
}

/** Folds the channel panel away, or opens it again; kept on this device. Answers whether it is now open. */
export function toggleChannelSidebar(doc: Document = document): boolean {
  const open = !setFolded('sidebar', !isFolded('sidebar'), doc.documentElement);
  showSidebarButton(doc);
  return open;
}

/** Puts the kept widths on the page and an edge on each panel that is there. */
let relabelling = false;
export function initPanelResize(doc: Document = document): void {
  applyWidths(loadWidths(), doc.documentElement);
  applyFolded(loadFolded(), doc.documentElement);
  showSidebarButton(doc);
  BridgeRegistry.register('toggleChannelSidebar', () => toggleChannelSidebar(doc));
  for (const { panel, selector, edge } of PANELS) {
    const host = doc.querySelector<HTMLElement>(selector);
    if (host) attachResizer(host, panel, edge);
  }
  if (relabelling) return;
  relabelling = true;
  // The names follow the language of the app.
  locale.subscribe(() => {
    for (const handle of doc.querySelectorAll<HTMLElement>('.panel-resizer')) {
      const panel = handle.dataset.panel as Panel;
      handle.setAttribute('aria-label', label(panel));
      show(handle, panel, widthOf(panel));
    }
    showSidebarButton(doc);
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => initPanelResize(), { once: true });
  else initPanelResize();
}
