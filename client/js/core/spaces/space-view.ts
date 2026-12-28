// client/js/core/spaces/space-view.ts — the two things a space puts on the page itself (data-perf, data-space-off),
// kept apart so that the start of the app can put them back before the first paint without loading spaces.
export const VIEW_KEY = 'bridge_space_view_v1';

export interface SpaceView { perf: string | null; off: string[] }

export function saveSpaceView(view: SpaceView): void {
  try {
    if (!view.perf && !view.off.length) globalThis.localStorage?.removeItem(VIEW_KEY);
    else globalThis.localStorage?.setItem(VIEW_KEY, JSON.stringify(view));
  } catch { /* storage off */ }
}

/** Puts back what the space left on set; a value that is not a word is ignored. */
export function applySpaceView(): void {
  let view: Partial<SpaceView> = {};
  try { view = JSON.parse(globalThis.localStorage?.getItem(VIEW_KEY) ?? 'null') ?? {}; } catch { view = {}; }
  const root = document.documentElement;
  const word = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z]{1,24}$/.test(v);
  if (word(view.perf)) root.dataset.perf = view.perf;
  const off = Array.isArray(view.off) ? view.off.filter(word) : [];
  if (off.length) root.dataset.spaceOff = off.join(' ');
}
