// The sign-in screen: the rules of whoever runs the server (D22-04-05) and the Caps Lock note (D21-01-06).
import { afterEach, beforeAll, expect, it } from 'vitest';
import { drawTerms } from '../js/core/auth-screen.ts';
import { setLocale, t } from '../js/core/i18n/index.ts';

beforeAll(async () => { await setLocale('en'); });
afterEach(() => { document.body.replaceChildren(); });

it('links the terms and the privacy notice that the server names, opened apart and without the opener, and nothing when it names none', () => {
  document.body.innerHTML = '<p id="auth-terms"></p>';
  const line = document.getElementById('auth-terms')!;
  drawTerms({ termsUrl: 'https://bridge.example/terms', privacyUrl: 'https://bridge.example/privacy' });
  const links = [...line.querySelectorAll('a')];
  expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
    [t('auth_terms'), 'https://bridge.example/terms'], [t('auth_privacy'), 'https://bridge.example/privacy'],
  ]);
  for (const a of links) expect([a.target, a.rel]).toEqual(['_blank', 'noopener noreferrer']);
  expect(line.hidden).toBe(false);
  expect(line.textContent).toContain(t('auth_terms_note'));
  drawTerms({ termsUrl: null, privacyUrl: 'https://bridge.example/privacy' });
  expect(line.querySelectorAll('a')).toHaveLength(1);
  drawTerms({ termsUrl: null, privacyUrl: null });
  expect([line.hidden, line.querySelectorAll('a').length]).toEqual([true, 0]);
});
