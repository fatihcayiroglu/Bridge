// client/js/core/polls-svelte.ts — PollsPanel, loaded on first open (X-P8-J; see lazy-panel.ts).
import { lazyPanel } from './lazy-panel.ts';

export const pollsPanel = lazyPanel({
  rootId: 'polls-root',
  load: () => import('./PollsPanel.svelte'),
  openKeys: ['openPolls'],
  closeKeys: ['closePolls'],
});
