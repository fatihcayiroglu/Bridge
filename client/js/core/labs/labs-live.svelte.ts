// client/js/core/labs/labs-live.svelte.ts — labOn for components: read inside markup or $derived, it follows a change.
import { labOn } from './labs-client.ts';

let version = $state(0);
let hooked = false;

export function labOnLive(id: string): boolean {
  if (!hooked && typeof document !== 'undefined') {
    hooked = true;
    document.addEventListener('bridge:labs-changed', () => { version += 1; });
  }
  void version;
  return labOn(id);
}
