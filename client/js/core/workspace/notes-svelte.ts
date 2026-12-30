// client/js/core/workspace/notes-svelte.ts — a person's own notes, loaded when they are first opened (D10-11-02).
import { lazyPanel } from '../lazy-panel.ts';

export const notesPanel = lazyPanel({
  rootId: 'notes-root',
  load: () => import('./NotesPanel.svelte'),
  openKeys: ['openNotes'],
  closeKeys: ['closeNotes'],
});
