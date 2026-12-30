// The words under a new password belong to its assessment: a translation of what the page came with must not replace them.
import { expect, it } from 'vitest';
import { drawStrength } from '../js/core/auth-screen.ts';
import { t } from '../js/core/i18n/index.ts';

it('takes the words over from the page, so that a change of language leaves the assessment', () => {
  document.body.innerHTML = `<div id="auth-screen"><input id="r-password"><p data-strength-for="r-password">
    <span class="auth-strength-text" data-i18n="auth_strength_tip">Length helps most.</span></p></div>`;
  drawStrength();
  const words = document.querySelector<HTMLElement>('.auth-strength-text')!;
  expect(words.hasAttribute('data-i18n')).toBe(false);
  expect(words.textContent).toBe(t('auth_strength_tip'));
  document.querySelector('input')!.value = 'abc';
  drawStrength();
  expect(words.textContent).toContain(t('auth_strength_weak'));
  expect(words.parentElement!.dataset.level).toBe('weak');
});
