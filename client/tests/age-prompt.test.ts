// client/tests/age-prompt.test.ts — the age question for accounts made before the age policy.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, unmount, flushSync, tick } from 'svelte';

const apiFetch = vi.fn();
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));

import AgePrompt from '../js/core/AgePrompt.svelte';
import { t } from '../js/core/i18n/index.ts';

function answer(status: number, body: unknown): Response & { typed: () => Promise<unknown> } {
  const res = new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }) as Response & { typed: () => Promise<unknown> };
  res.typed = async () => body;
  return res;
}

const settle = async () => { for (let i = 0; i < 4; i++) { await Promise.resolve(); await tick(); } flushSync(); };
const dialog = () => document.querySelector('[role="dialog"]');
const alertText = () => document.querySelector('.age-message')?.textContent?.trim() ?? '';

let instance: ReturnType<typeof mount> | null = null;

async function open(): Promise<void> {
  instance = mount(AgePrompt, { target: document.body, props: {} });
  await settle();
}

function submit(date: string): void {
  const input = document.querySelector<HTMLInputElement>('#age-prompt-date')!;
  input.value = date;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  document.querySelector<HTMLFormElement>('.age-form')!.requestSubmit();
}

beforeEach(() => {
  apiFetch.mockReset();
  localStorage.clear();
  localStorage.setItem('token', 'tok');
});

afterEach(() => {
  if (instance) void unmount(instance);
  instance = null;
  document.body.innerHTML = '';
});

describe('AgePrompt', () => {
  it('asks nothing of a signed-out visitor or an account that has declared', async () => {
    localStorage.clear();
    await open();
    expect(apiFetch).not.toHaveBeenCalled();
    void unmount(instance!);
    localStorage.setItem('token', 'tok');
    apiFetch.mockResolvedValueOnce(answer(200, { band: 'adult', assurance: 'self_declared', minimumAge: 13 }));
    await open();
    expect(dialog()).toBeNull();
  });

  it('asks an undeclared account, sends the date once and closes', async () => {
    apiFetch.mockResolvedValueOnce(answer(200, { band: 'undeclared', assurance: null, minimumAge: 13 }));
    await open();
    expect(dialog()).not.toBeNull();
    expect(dialog()!.getAttribute('aria-modal')).toBe('true');
    apiFetch.mockResolvedValueOnce(answer(200, { band: 'adult', assurance: 'self_declared', minimumAge: 13 }));
    submit('1990-01-01');
    await settle();
    expect(apiFetch).toHaveBeenLastCalledWith('/api/account/age', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ birthDate: '1990-01-01' }),
    }));
    expect(dialog()).toBeNull();
  });

  it('sends nothing without a date: the field is required, and a forced submit is answered in words', async () => {
    apiFetch.mockResolvedValueOnce(answer(200, { band: 'undeclared', minimumAge: 13 }));
    await open();
    expect(document.querySelector<HTMLInputElement>('#age-prompt-date')!.required).toBe(true);
    submit('');
    await settle();
    expect(apiFetch).toHaveBeenCalledTimes(1);
    document.querySelector<HTMLFormElement>('.age-form')!.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await settle();
    expect(alertText()).toBe(t('auth_birth_required'));
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it('a person under the minimum age is told so, with the age and where to delete the account', async () => {
    apiFetch.mockResolvedValueOnce(answer(200, { band: 'undeclared', minimumAge: 16 }));
    await open();
    apiFetch.mockResolvedValueOnce(answer(403, { error: 'AGE_TOO_YOUNG', minimumAge: 16 }));
    submit('2015-01-01');
    await settle();
    expect(alertText()).toContain('16');
    expect(document.querySelector<HTMLInputElement>('#age-prompt-date')!.disabled).toBe(true);
    expect(document.querySelector('button[type="submit"]')).toBeNull();
  });

  it('can be put off, and asks again at the next sign-in', async () => {
    apiFetch.mockResolvedValue(answer(200, { band: 'undeclared', minimumAge: 13 }));
    await open();
    document.querySelector<HTMLButtonElement>('.age-btn-ghost')!.click();
    flushSync();
    expect(dialog()).toBeNull();
    document.dispatchEvent(new CustomEvent('bridge:auth-success'));
    await settle();
    expect(dialog()).not.toBeNull();
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    flushSync();
    expect(dialog()).toBeNull();
  });

  it('stays closed when the age cannot be read, and answers each refusal of the date in words', async () => {
    apiFetch.mockResolvedValueOnce(answer(500, {}));
    await open();
    expect(dialog()).toBeNull();
    if (instance) void unmount(instance);
    apiFetch.mockRejectedValueOnce(new Error('offline'));
    await open();
    expect(dialog()).toBeNull();
    if (instance) void unmount(instance);
    apiFetch.mockResolvedValueOnce(answer(200, { band: 'undeclared' }));
    await open();
    apiFetch.mockResolvedValueOnce(answer(400, { error: 'BIRTH_DATE_INVALID' }));
    submit('2000-02-04');
    await settle();
    expect(alertText()).toBe(t('auth_birth_required'));
    apiFetch.mockResolvedValueOnce(answer(500, {}));
    submit('2000-02-03');
    await settle();
    expect(alertText()).toBe(t('age_prompt_failed'));
    apiFetch.mockRejectedValueOnce(new Error('offline'));
    submit('2000-02-03');
    await settle();
    expect(alertText()).toBe(t('age_prompt_failed'));
    apiFetch.mockResolvedValueOnce(answer(403, {}));
    submit('2015-02-03');
    await settle();
    expect(alertText()).toContain('13');
  });

  it('an age already declared on another device closes it too', async () => {
    apiFetch.mockResolvedValueOnce(answer(200, { band: 'undeclared', minimumAge: 13 }));
    await open();
    const declared = vi.fn();
    document.addEventListener('bridge:age-declared', declared);
    apiFetch.mockResolvedValueOnce(answer(409, { error: 'AGE_ALREADY_DECLARED' }));
    submit('1990-01-01');
    await settle();
    document.removeEventListener('bridge:age-declared', declared);
    expect(dialog()).toBeNull();
    expect(declared).toHaveBeenCalledTimes(1);
  });
});
