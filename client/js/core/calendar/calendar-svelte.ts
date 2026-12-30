// client/js/core/calendar/calendar-svelte.ts — a person's own calendar (D10-11-05), loaded on first open (lazy-panel.ts).
import { lazyPanel } from '../lazy-panel.ts';

export const myCalendarPanel = lazyPanel({
  rootId: 'my-calendar-root',
  load: () => import('./MyCalendarPanel.svelte'),
  openKeys: ['openMyCalendar'],
  closeKeys: ['closeMyCalendar'],
});
