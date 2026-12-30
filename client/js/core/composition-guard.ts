// client/js/core/composition-guard.ts — keys pressed while a word is still being composed belong to the input method.
//
// Japanese, Chinese and Korean are written by choosing among candidates: Enter takes the word, Escape gives it up, the
// arrows walk through the list. None of that may reach Bridge. Without this, Enter sent half a message, saved half a
// name or left the suggestion list, in every field that acts on it. One listener that is there first covers all of
// them; what the input method itself does with the key is not touched.

/**
 * A key that the input method keeps for itself has the code 229 in every browser, whatever its name is. `isComposing` says less:
 * the keyboards of Android compose every word, English and Turkish ones too, and hand Enter on with its own code 13. Taking
 * that away as well meant that no message could be sent with it. (Safari has the 229, but no `isComposing`, on the last key.)
 */
export const composing = (event: KeyboardEvent): boolean => event.keyCode === 229;

window.addEventListener('keydown', (event) => { if (composing(event)) event.stopImmediatePropagation(); }, { capture: true });
