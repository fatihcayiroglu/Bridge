// client/js/core/wellbeing/quiet-summary-mount.ts — loaded only when there is a summary to show.
import { mount, unmount } from 'svelte';
import QuietSummary from './QuietSummary.svelte';
import type { HeldSummary } from './wellbeing-store.ts';

export function mountQuietSummary(summary: HeldSummary, done: () => void): void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  let instance: ReturnType<typeof mount> | null = null;
  const close = () => {
    if (instance) void unmount(instance);
    instance = null;
    host.remove();
    done();
  };
  instance = mount(QuietSummary, { target: host, props: { summary, onClose: close } });
}
