// client/js/core/spaces/space-bar-mount.ts — loaded only once a space is on, so a person who never
// uses spaces does not download the bar.
import { mount } from 'svelte';
import SpaceBar from './SpaceBar.svelte';
import type { SpaceStore } from './space-store.ts';

export function mountSpaceBar(target: HTMLElement, store: SpaceStore): void {
  mount(SpaceBar, { target, props: { store } });
}
