// client/tests/ai-key-settings.test.ts — one's own AI key in Settings > Privacy (D10-13-03): shown only where the
// installation allows it (or a key is kept), the key goes out once and is never shown, refusals are said plainly.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { setLocale } from '../js/core/i18n/index.ts';

const api = vi.hoisted(() => vi.fn());
const confirm = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: api }));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm }));

import AiKeySettings from '../js/core/settings/AiKeySettings.svelte';

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });
const PROVIDERS = [{ id: 'openai', defaultModel: 'gpt-4o-mini' }, { id: 'groq', defaultModel: 'llama' }];
const KEY = 'sk-test-0123456789abcdefWXYZ';

beforeAll(async () => { await setLocale('en'); });
afterEach(() => { cleanup(); api.mockReset(); confirm.mockClear(); });

describe('own AI key', () => {
  it('stays hidden where the installation does not allow keys and none is kept, or the read failed', async () => {
    api.mockResolvedValueOnce(json({ allowed: false, providers: [], key: null }));
    const off = render(AiKeySettings);
    await waitFor(() => expect(api).toHaveBeenCalled());
    expect(off.queryByTestId('ai-key-settings')).toBeNull();
    cleanup();
    api.mockRejectedValueOnce(new Error('offline'));
    const failed = render(AiKeySettings);
    await waitFor(() => expect(api).toHaveBeenCalledTimes(2));
    expect(failed.queryByTestId('ai-key-settings')).toBeNull();
  });

  it('keeps a key once, clears the field, and shows only the provider, model and last four characters', async () => {
    api.mockResolvedValueOnce(json({ allowed: true, providers: PROVIDERS, key: null }));
    const view = render(AiKeySettings);
    const input = await waitFor(() => view.getByTestId('ai-key-input') as HTMLInputElement);
    expect(input.type).toBe('password');
    expect((view.getByTestId('ai-key-model') as HTMLInputElement).placeholder).toBe('gpt-4o-mini');
    expect((view.getByTestId('ai-key-save') as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.change(view.getByTestId('ai-key-provider'), { target: { value: 'groq' } });
    await fireEvent.input(input, { target: { value: ` ${KEY} ` } });
    api.mockResolvedValueOnce(json({ allowed: true, providers: PROVIDERS, key: { provider: 'groq', model: 'llama', lastFour: 'WXYZ', createdAt: Date.UTC(2026, 11, 28) } }));
    await fireEvent.click(view.getByTestId('ai-key-save'));
    await waitFor(() => expect(view.getByTestId('ai-key-kept').textContent).toContain('Groq, llama, key ending in WXYZ'));
    const [url, init] = api.mock.calls[1]!;
    expect(url).toBe('/api/account/ai-key');
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ provider: 'groq', key: KEY });
    expect((view.getByTestId('ai-key-input') as HTMLInputElement).value).toBe('');
    expect(view.container.textContent).not.toContain(KEY);
    expect(view.getByRole('status').textContent).toContain('not shown again');
    expect(view.getByTestId('ai-key-save').textContent).toContain('Replace');
  });

  it('says why a key was refused, and forgets one after asking', async () => {
    api.mockResolvedValueOnce(json({ allowed: true, providers: PROVIDERS, key: { provider: 'openai', model: 'gpt-4o-mini', lastFour: 'abcd', createdAt: 1 } }));
    const view = render(AiKeySettings);
    await waitFor(() => view.getByTestId('ai-key-input'));
    await fireEvent.input(view.getByTestId('ai-key-input'), { target: { value: 'short-but-typed' } });
    await fireEvent.input(view.getByTestId('ai-key-model'), { target: { value: 'gpt-4o' } });
    api.mockResolvedValueOnce(json({ code: 'INVALID_KEY' }, 400));
    await fireEvent.click(view.getByTestId('ai-key-save'));
    await waitFor(() => expect(view.getByRole('alert').textContent).toContain('20 to 300 characters'));
    expect(JSON.parse((api.mock.calls[1]![1] as RequestInit).body as string).model).toBe('gpt-4o');
    for (const [code, words] of [['INVALID_MODEL', 'model name'], ['PERSONAL_KEYS_OFF', 'does not let'], ['STEP_UP_REQUIRED', 'Try again']]) {
      api.mockResolvedValueOnce(json({ code }, 400));
      await fireEvent.click(view.getByTestId('ai-key-save'));
      await waitFor(() => expect(view.getByRole('alert').textContent).toContain(words));
    }
    api.mockRejectedValueOnce(new Error('offline'));
    await fireEvent.click(view.getByTestId('ai-key-save'));
    await waitFor(() => expect(view.getByRole('alert').textContent).toContain('Try again'));

    confirm.mockResolvedValueOnce(false);
    await fireEvent.click(view.getByTestId('ai-key-forget'));
    expect(api.mock.calls.some((c) => (c[1] as RequestInit | undefined)?.method === 'DELETE')).toBe(false);
    api.mockResolvedValueOnce(json({ allowed: true, providers: PROVIDERS, key: null }));
    await fireEvent.click(view.getByTestId('ai-key-forget'));
    await waitFor(() => expect(view.queryByTestId('ai-key-kept')).toBeNull());
    expect(view.getByRole('status').textContent).toContain('forgotten');
  });

  it('shows a kept key where keys are no longer allowed, so it can still be forgotten', async () => {
    api.mockResolvedValueOnce(json({ allowed: false, providers: [], key: { provider: 'gemini', model: 'gemini-1.5-flash', lastFour: 'zz99', createdAt: 1 } }));
    const view = render(AiKeySettings);
    await waitFor(() => view.getByTestId('ai-key-kept'));
    expect(view.queryByTestId('ai-key-input')).toBeNull();
    expect(view.container.textContent).toContain('does not let');
    api.mockResolvedValueOnce(json({}, 500));
    await fireEvent.click(view.getByTestId('ai-key-forget'));
    await waitFor(() => expect(view.getByRole('alert').textContent).toContain('Try again'));
  });
});
