// What was typed on a page of the settings and not saved. Closing, changing the page, opening another one from a notice and
// signing out ask first; saving or ending the session from elsewhere does not.

import { t } from '../i18n/index.ts';
import { confirmProductAction } from '../product-dialog.ts';

let unsaved: (() => boolean) | null = null;
let asking: Promise<boolean> | null = null;

/** The page that is open says whether it holds something. Gives back how to stop that. */
export function watchUnsaved(holds: () => boolean): () => void {
  unsaved = holds;
  return () => { if (unsaved === holds) unsaved = null; };
}

export function hasUnsaved(): boolean { return unsaved?.() === true; }

/** True when nothing would be lost, or the person does not mind. Asked once, however often it is called meanwhile. */
export function mayDiscard(): Promise<boolean> {
  if (!hasUnsaved()) return Promise.resolve(true);
  asking ??= confirmProductAction({
    title: t('set_discard_title'),
    message: t('set_discard_message'),
    confirmLabel: t('set_discard_yes'),
    cancelLabel: t('set_discard_no'),
    tone: 'danger',
  }).finally(() => { asking = null; });
  return asking;
}

if (typeof window !== 'undefined') {
  // Its account is not the one of this browser any more, so it could not be saved.
  document.addEventListener('bridge:account-left', () => { unsaved = null; });
  window.addEventListener('beforeunload', (event) => { if (hasUnsaved()) event.preventDefault(); });
}
