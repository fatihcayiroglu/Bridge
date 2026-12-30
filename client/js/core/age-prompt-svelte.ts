// client/js/core/age-prompt-svelte.ts — mounts the age question for accounts made before the age policy.
import { mount } from 'svelte';
import AgePrompt from './AgePrompt.svelte';

let mounted = false;

export function mountAgePrompt(target?: HTMLElement): void {
  if (mounted) return;
  mounted = true;
  const el = target ?? document.getElementById('age-prompt-root') ?? (() => {
    const div = document.createElement('div');
    div.id = 'age-prompt-root';
    document.body.appendChild(div);
    return div;
  })();
  mount(AgePrompt, { target: el, props: {} });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => mountAgePrompt(), { once: true });
} else {
  mountAgePrompt();
}
