// client/js/core/server-events-svelte.ts — ServerEventsPanel, loaded on first open (X-P8-J; see lazy-panel.ts).
import { lazyPanel } from './lazy-panel.ts';

export const serverEventsPanel = lazyPanel({
  rootId: 'server-events-root',
  load: () => import('./ServerEventsPanel.svelte'),
  openKeys: ['openServerEvents'],
  closeKeys: ['closeServerEvents'],
});
