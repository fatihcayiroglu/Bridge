// client/js/core/layout/panel-widths.ts — the widths of the channel panel and the member list, set by dragging their
// edge or with the keyboard (D11-09-13, D11-05-08). Kept on this device; below 769 px the panels are drawers and
// keep their own widths (css/modules/panel-widths.css).
//
// A width stays within bounds that keep names readable and leave the conversation its room, snaps to the panel's
// usual width when it comes near it, and goes back to it on a double click or the Home key's opposite, Escape.

export type Panel = 'sidebar' | 'members';

export const PANEL_WIDTHS_KEY = 'bridge_panel_widths';
export const BOUNDS: Readonly<Record<Panel, { min: number; max: number; usual: number }>> = Object.freeze({
  sidebar: { min: 180, max: 420, usual: 256 },
  members: { min: 180, max: 400, usual: 244 },
});
/** A width this close to the usual one becomes the usual one. */
export const SNAP_PX = 10;
const VARS: Record<Panel, string> = { sidebar: '--user-sidebar-width', members: '--user-members-width' };

export type Widths = Partial<Record<Panel, number>>;

function storage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

/** A width inside the panel's bounds, snapped to its usual width when near it; null for anything not a number. */
export function clampWidth(panel: Panel, value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const b = BOUNDS[panel];
  const w = Math.round(Math.min(b.max, Math.max(b.min, value)));
  return Math.abs(w - b.usual) <= SNAP_PX ? b.usual : w;
}

export function loadWidths(): Widths {
  try {
    const raw = JSON.parse(storage()?.getItem(PANEL_WIDTHS_KEY) ?? '{}') as Record<string, unknown>;
    const out: Widths = {};
    for (const panel of Object.keys(BOUNDS) as Panel[]) {
      const w = typeof raw[panel] === 'number' ? clampWidth(panel, raw[panel] as number) : null;
      if (w !== null && w !== BOUNDS[panel].usual) out[panel] = w;
    }
    return out;
  } catch { return {}; }
}

/** Puts the widths on the page; a panel at its usual width carries none, so the layouts keep theirs. */
export function applyWidths(widths: Widths, root: HTMLElement = document.documentElement): void {
  for (const panel of Object.keys(BOUNDS) as Panel[]) {
    const w = widths[panel];
    if (w === undefined) root.style.removeProperty(VARS[panel]);
    else root.style.setProperty(VARS[panel], `${w}px`);
  }
  if (Object.keys(widths).length) root.dataset.panelWidths = ''; else delete root.dataset.panelWidths;
}

/** Sets one panel's width (null: its usual width), keeps it and shows it; answers the width it now has. */
export function setWidth(panel: Panel, value: number | null, root: HTMLElement = document.documentElement): number {
  const widths = loadWidths();
  const w = value === null ? BOUNDS[panel].usual : clampWidth(panel, value) ?? BOUNDS[panel].usual;
  if (w === BOUNDS[panel].usual) delete widths[panel]; else widths[panel] = w;
  if (Object.keys(widths).length) storage()?.setItem(PANEL_WIDTHS_KEY, JSON.stringify(widths));
  else storage()?.removeItem(PANEL_WIDTHS_KEY);
  applyWidths(widths, root);
  return w;
}

export function widthOf(panel: Panel): number {
  return loadWidths()[panel] ?? BOUNDS[panel].usual;
}

/** The width after a key on a panel's edge, or null when the key does nothing there. */
export function widthForKey(panel: Panel, current: number, key: string, shift: boolean, rtl = false): number | null {
  const step = shift ? 32 : 8;
  // The channel panel grows towards the conversation (to the right), the member list towards it from the other side.
  const grows = panel === 'sidebar' ? (rtl ? 'ArrowLeft' : 'ArrowRight') : (rtl ? 'ArrowRight' : 'ArrowLeft');
  const shrinks = grows === 'ArrowRight' ? 'ArrowLeft' : 'ArrowRight';
  if (key === grows) return current + step;
  if (key === shrinks) return current - step;
  if (key === 'Home') return BOUNDS[panel].min;
  if (key === 'End') return BOUNDS[panel].max;
  if (key === 'Escape' || key === 'Enter') return BOUNDS[panel].usual;
  return null;
}

// ── Folding a panel away (D11-05-09) ────────────────────────────────────────────────────────────────────────────────
// Each panel folds by itself and stays folded on this device. The channel panel folds by an attribute on the root
// (css/modules/panel-widths.css); the member list by its own `is-collapsed` class, which MemberListPanel owns.
export const PANEL_FOLDED_KEY = 'bridge_panel_folded';

export function loadFolded(): Record<Panel, boolean> {
  try {
    const raw = JSON.parse(storage()?.getItem(PANEL_FOLDED_KEY) ?? '{}') as Record<string, unknown>;
    return { sidebar: raw.sidebar === true, members: raw.members === true };
  } catch { return { sidebar: false, members: false }; }
}

export function isFolded(panel: Panel): boolean {
  return loadFolded()[panel];
}

/** Shows the channel panel folded or open; the member list is shown by its owner. */
export function applyFolded(folded: Record<Panel, boolean>, root: HTMLElement = document.documentElement): void {
  if (folded.sidebar) root.dataset.sidebarFolded = ''; else delete root.dataset.sidebarFolded;
}

/** Keeps whether a panel is folded and shows it; answers what it now is. */
export function setFolded(panel: Panel, folded: boolean, root: HTMLElement = document.documentElement): boolean {
  const all = { ...loadFolded(), [panel]: folded };
  if (all.sidebar || all.members) storage()?.setItem(PANEL_FOLDED_KEY, JSON.stringify(all));
  else storage()?.removeItem(PANEL_FOLDED_KEY);
  applyFolded(all, root);
  return folded;
}
