// client/js/core/undo/edit-history.svelte.ts — undo and redo for an editor whose fields are bound straight to its
// state (D10-20-09): the workflow, form and dashboard editors of the web. It watches what is edited as a whole, so that
// no field needs to report its change, and keeps what it was before each change.
//
// * Typing in one field is one step, not one per letter: changes closer together than `groupMs` to the one before are
//   kept as one.
// * Going back or ahead is not itself a change; a change after going back ends what could be redone.
// * The newest STEPS_KEPT steps are kept.
// * `reset` begins again from what is there now: another thing was opened, or the server's version replaced it.

import { untrack } from 'svelte';

/** How many steps back an editor keeps. */
export const STEPS_KEPT = 50;
/** Changes closer together than this are one step. */
export const GROUP_MS = 700;

export interface EditHistory {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  undo(): void;
  redo(): void;
  /** Begins again from what is there now, with nothing to undo or redo. */
  reset(): void;
}

/**
 * Undo and redo over what `read` gives, put back with `write`. Call it while a component is set up: it follows the
 * changes with an effect of that component.
 */
export function editHistory<T>(
  read: () => T,
  write: (value: T) => void,
  { groupMs = GROUP_MS, now = () => Date.now() }: { groupMs?: number; now?: () => number } = {},
): EditHistory {
  let back = $state<string[]>([]);
  let ahead = $state<string[]>([]);
  let current: string | null = null;
  let lastChange = -Infinity;
  /** What `write` put back: seen by the effect as no change. */
  let putBack: string | null = null;

  const shot = (): string => JSON.stringify($state.snapshot(read()));

  $effect(() => {
    const seen = shot();
    untrack(() => {
      if (current === null) { current = seen; return; }
      if (seen === current) return;
      if (seen === putBack) { putBack = null; current = seen; return; }
      const at = now();
      if (at - lastChange >= groupMs) back = [...back, current].slice(-STEPS_KEPT);
      lastChange = at;
      ahead = [];
      current = seen;
    });
  });

  function go(from: string[], to: string[]): [string[], string[]] | null {
    const target = from[from.length - 1];
    if (target === undefined || current === null) return null;
    const moved: [string[], string[]] = [from.slice(0, -1), [...to, current].slice(-STEPS_KEPT)];
    putBack = target;
    current = target;
    lastChange = -Infinity;
    write(JSON.parse(target) as T);
    return moved;
  }

  return {
    get canUndo() { return back.length > 0; },
    get canRedo() { return ahead.length > 0; },
    undo() {
      const moved = go(back, ahead);
      if (moved) [back, ahead] = moved;
    },
    redo() {
      const moved = go(ahead, back);
      if (moved) [ahead, back] = moved;
    },
    reset() {
      back = []; ahead = []; current = untrack(shot); putBack = null; lastChange = -Infinity;
    },
  };
}

/** Ctrl+Z (Cmd+Z) goes back, Ctrl+Shift+Z or Ctrl+Y ahead, outside a field, whose own undo is its own. */
export function undoKeys(history: EditHistory): (event: KeyboardEvent) => void {
  return (event) => {
    if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === 'z' && !event.shiftKey) { event.preventDefault(); history.undo(); }
    else if ((key === 'z' && event.shiftKey) || key === 'y') { event.preventDefault(); history.redo(); }
  };
}
