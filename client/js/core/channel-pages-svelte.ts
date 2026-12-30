// client/js/core/channel-pages-svelte.ts — notes, wiki and tasks of a channel, loaded when they are first opened.
import { lazyPanel } from './lazy-panel.ts';

export const channelPagesPanel = lazyPanel({
  rootId: 'channel-pages-root',
  load: () => import('./ChannelPagesPanel.svelte'),
  openKeys: ['openChannelPages'],
  closeKeys: ['closeChannelPages'],
});
