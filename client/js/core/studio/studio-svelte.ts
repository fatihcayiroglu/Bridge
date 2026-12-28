// client/js/core/studio/studio-svelte.ts — Bridge Studio, loaded on first open (X-P8-J; see lazy-panel.ts).
import { lazyPanel } from '../lazy-panel.ts';

export const studioPanel = lazyPanel({
  rootId: 'studio-root',
  load: () => import('./StudioPanel.svelte'),
  openKeys: ['openStudio'],
  closeKeys: ['closeStudio'],
});
