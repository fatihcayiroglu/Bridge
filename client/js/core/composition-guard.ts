// client/js/core/composition-guard.ts — keys pressed while a word is still being composed belong to the input method.
//
// Japanese, Chinese and Korean are written by choosing among candidates: Enter takes the word, Escape gives it up, the
// arrows walk through the list. None of that may reach Bridge. Without this, Enter sent half a message, saved half a
// name or left the suggestion list, in every field that acts on it. One listener that is there first covers all of
// them; what the input method itself does with the key is not touched.

/** Safari ends the composition before it reports the key that did it, and says so only with the code 229. */
export const composing = (event: KeyboardEvent): boolean => event.isComposing || event.keyCode === 229;

window.addEventListener('keydown', (event) => { if (composing(event)) event.stopImmediatePropagation(); }, { capture: true });
