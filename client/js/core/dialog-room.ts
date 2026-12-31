// client/js/core/dialog-room.ts — the dialog in front ends above what covers the foot of the window: the keyboard and the messages.
// One rule for all of them. The cover behind the dialog gets a clear lower edge (`[data-foot-room]` in modals.css), so it
// still covers the whole window, and `--bridge-visual-viewport-height` says inside it how much height is left.
const DIALOG = '[role="dialog"][aria-modal="true"]';
let messages = 0;
let held: HTMLElement | null = null;

/** Set by the shell (mobile.ts) while the engine still reports the visible part of a window that has just grown. */
let caughtUpTo: number | null = null;

/** The whole window is seen until the engine's own viewport catches up; `null` when it has. */
export function seenWhileBehind(height: number | null): void {
  caughtUpTo = height;
}

/** How far one can see down, in the window's own measure. An open keyboard takes the part below. */
export function seenDownTo(): number {
  if (caughtUpTo !== null) return Math.min(window.innerHeight, caughtUpTo);
  const view = window.visualViewport;
  return Math.min(window.innerHeight, Math.round(view ? view.offsetTop + view.height : window.innerHeight));
}

/** Boxes beside the button that opened them. They cover nothing. */
const BESIDE = '.emoji-picker';

/** What covers the window for the dialog in front, or that dialog itself when its cover lies beside it. */
export function frontCover(): HTMLElement | null {
  const open = [...document.querySelectorAll<HTMLElement>(DIALOG)].reverse();
  for (const dialog of open) {
    if (dialog.matches(BESIDE) || dialog.getBoundingClientRect().height === 0) continue;
    let cover: HTMLElement | null = null;
    for (let part: HTMLElement | null = dialog; part && part !== document.body; part = part.parentElement) {
      const tall = Math.min(window.innerHeight, seenDownTo()) * .9;
      if (part === held || (getComputedStyle(part).position === 'fixed' && part.getBoundingClientRect().height >= tall)) cover = part;
    }
    if (cover) return cover;
    if (getComputedStyle(dialog).position === 'fixed') return dialog;
  }
  return null;
}

/** `forMessages`: the height the messages need above the lowest visible line; leave it out when only the window changed. */
export function fitDialog(forMessages = messages, cover = frontCover()): void {
  messages = forMessages;
  const foot = Math.max(0, window.innerHeight - seenDownTo()) + messages;
  if (held && (held !== cover || foot === 0)) {
    held.removeAttribute('data-foot-room');
    held.style.removeProperty('--foot-room');
    held.style.removeProperty('--bridge-visual-viewport-height');
    held = null;
  }
  if (!cover || foot === 0) return;
  held = cover;
  // One that does not reach over the window is moved up instead of getting an edge.
  const loose = cover.matches(DIALOG) && !cover.hasAttribute('data-foot-room') && cover.getBoundingClientRect().height < seenDownTo() * .9;
  if (!cover.hasAttribute('data-foot-room')) cover.setAttribute('data-foot-room', loose ? 'loose' : '');
  cover.style.setProperty('--foot-room', `${foot}px`);
  cover.style.setProperty('--bridge-visual-viewport-height', `${window.innerHeight - foot}px`);
}
