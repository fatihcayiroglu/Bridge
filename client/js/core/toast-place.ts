// client/js/core/toast-place.ts — messages must not lie on what one wants to press.
// They stand above the message box and the bars at the foot, or at the foot when a dialog is open; the dialog then ends above them.
import { fitDialog, frontCover, seenDownTo } from './dialog-room.ts';

const GAP = 16;
/** What stays free while no dialog covers it. */
const KEEP_FREE = '#msg-input-wrap, .composer-context, .thread-compose-wrap, .user-panel, .mobile-nav, [role="dialog"]';

/**
 * Put the messages in their place. `any`: there are some. `stays`: one of them waits for an answer, so the
 * conversation leaves room for it instead of lying under it.
 */
export function placeToasts(box: HTMLElement, any: boolean, stays = false): void {
  const root = document.documentElement;
  const messages = document.getElementById('messages-area');
  const atEnd = !!messages && messages.scrollHeight - messages.scrollTop - messages.clientHeight < 4;
  const cover = any ? frontCover() : null;
  let hold = 0;
  let room = 0;
  if (any) {
    const seen = seenDownTo();
    const across = box.getBoundingClientRect();
    let floor = seen;
    if (!cover) for (const part of document.querySelectorAll<HTMLElement>(KEEP_FREE)) {
      const at = part.getBoundingClientRect();
      // Only what stands at the foot.
      if (at.height > 0 && at.top < seen && at.bottom > seen - across.height - GAP * 2 && at.left < across.right && at.right > across.left) floor = Math.min(floor, at.top);
    }
    // Rather over something than out of sight.
    floor = Math.max(floor, Math.min(seen, across.height + GAP));
    box.style.setProperty('--toast-foot', `${Math.round(window.innerHeight - floor)}px`);
    const top = box.getBoundingClientRect().top;
    if (cover) room = Math.max(0, Math.ceil(seen - top)) + GAP;
    else if (stays && messages) hold = Math.max(0, Math.ceil(messages.getBoundingClientRect().bottom - top));
    // Menus end above them (`max-height`), wherever they hang.
    root.style.setProperty('--toast-room', `${Math.max(0, Math.ceil(seen - top)) + GAP / 2}px`);
  } else {
    box.style.removeProperty('--toast-foot');
    root.style.removeProperty('--toast-room');
  }
  fitDialog(room, cover ?? undefined);
  if (hold) root.style.setProperty('--toast-hold', `${hold}px`);
  else root.style.removeProperty('--toast-hold');
  if (atEnd && messages) messages.scrollTop = messages.scrollHeight;
}
