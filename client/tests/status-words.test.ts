// Status words, what one is open to now (D10-22-15) and when they go (D10-22-16).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { setLocale } from '../js/core/i18n/index.ts';

let currentUser: Record<string, unknown> | null = null;
const updatePanel = vi.fn();
vi.mock('../js/core/state', () => ({ getCurrentUser: () => currentUser }));
vi.mock('../js/core/auth-compat.ts', () => ({ updateUserPanel: (...args: unknown[]) => updatePanel(...args) }));

import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import {
  CLEAR_AFTER, INTENTS, clearAfterLabel, endOf, intentLabel, isIntent, sendStatusWords, statusLine,
} from '../js/core/presence/status-words.ts';
import { applyOwnChange } from '../js/core/own-changes.ts';
import StatusWordsPart from '../js/core/settings/tabs/StatusWordsPart.svelte';

type Ack = { ok: boolean; status?: string; code?: string };
function socket(answer: (payload: Record<string, unknown>) => Ack | null, connected = true) {
  const sent: Array<Record<string, unknown>> = [];
  return {
    sent, connected,
    emit(_event: string, payload: Record<string, unknown>, ack: (result: Ack) => void) {
      sent.push(payload);
      const result = answer(payload);
      if (result) ack(result);
    },
  };
}

beforeAll(async () => { await setLocale('en'); });
beforeEach(() => {
  currentUser = { _id: 'u1', username: 'ada', presenceStatus: 'dnd', statusText: '', statusEmoji: '', intent: '', statusExpiresAt: null };
  updatePanel.mockClear();
});
afterEach(() => { cleanup(); BridgeRegistry.unregister('socket'); vi.useRealTimers(); });

describe('status-words', () => {
  it('names every intent and every choice of end, and nothing else', () => {
    for (const intent of INTENTS) { expect(isIntent(intent)).toBe(true); expect(intentLabel(intent)).not.toBe(''); }
    expect(isIntent('shout')).toBe(false);
    expect(intentLabel('shout')).toBe('');
    expect(new Set(CLEAR_AFTER.map(clearAfterLabel)).size).toBe(CLEAR_AFTER.length);
  });

  it('works out when status words go', () => {
    const now = new Date(2026, 11, 28, 14, 30).getTime();
    expect(endOf('never', now)).toBeNull();
    expect(endOf('30m', now)).toBe(now + 30 * 60_000);
    expect(endOf('1h', now)).toBe(now + 3_600_000);
    expect(endOf('4h', now)).toBe(now + 4 * 3_600_000);
    expect(endOf('week', now)).toBe(now + 7 * 86_400_000);
    expect(endOf('today', now)).toBe(new Date(2026, 11, 29, 0, 0).getTime());
  });

  it('joins the emoji and the words', () => {
    expect(statusLine('🎮', ' ranked ')).toBe('🎮 ranked');
    expect(statusLine('', 'x')).toBe('x');
    expect(statusLine(undefined, null)).toBe('');
  });

  it('asks the server, and a missing or broken answer is a refusal', async () => {
    expect(await sendStatusWords(null, { status: 'online', statusText: '', statusEmoji: '', intent: '', statusExpiresAt: null })).toEqual({ ok: false, code: 'OFFLINE' });
    const broken = socket(() => 'nope' as unknown as Ack);
    expect((await sendStatusWords(broken, { status: 'online', statusText: 'a', statusEmoji: '', intent: '', statusExpiresAt: null })).code).toBe('INVALID_ACK');
    vi.useFakeTimers();
    const silent = socket(() => null);
    const pending = sendStatusWords(silent, { status: 'online', statusText: 'a', statusEmoji: '', intent: '', statusExpiresAt: null });
    vi.advanceTimersByTime(5_000);
    expect(await pending).toEqual({ ok: false, code: 'ACK_TIMEOUT' });
  });

  it('takes what another device changed', () => {
    applyOwnChange({ statusText: 'x', intent: 'voice', statusExpiresAt: 99 });
    expect(currentUser).toMatchObject({ statusText: 'x', intent: 'voice', statusExpiresAt: 99 });
    applyOwnChange({ statusExpiresAt: null, intent: 3 });
    expect(currentUser).toMatchObject({ intent: 'voice', statusExpiresAt: null });
  });
});

describe('Settings > Profile: status message', () => {
  it('saves words, an intent and an end with the current presence, only once the server took them', async () => {
    const now = new Date(2026, 11, 28, 10, 0).getTime();
    const s = socket(() => ({ ok: true, status: 'dnd' }));
    BridgeRegistry.register('socket', s);
    const view = render(StatusWordsPart, { props: { now: () => now } });
    const save = view.getByRole('button', { name: 'Save status' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await fireEvent.input(view.getByLabelText('Emoji'), { target: { value: '📚' } });
    await fireEvent.input(view.getByLabelText('What are you up to?'), { target: { value: '  Studying  ' } });
    await fireEvent.change(view.getByLabelText('What are you open to now?'), { target: { value: 'quiet' } });
    await fireEvent.change(view.getByLabelText('Clear'), { target: { value: '1h' } });
    await fireEvent.click(save);
    await view.findByText('Saved');
    expect(s.sent).toEqual([{ status: 'dnd', statusText: 'Studying', statusEmoji: '📚', intent: 'quiet', statusExpiresAt: now + 3_600_000 }]);
    expect(currentUser).toMatchObject({ statusText: 'Studying', statusEmoji: '📚', intent: 'quiet', statusExpiresAt: now + 3_600_000 });
    expect(updatePanel).toHaveBeenCalled();
    expect(view.getByText(/Your current status will be cleared/)).toBeTruthy();

    // Clearing sends nothing to keep and no end.
    await fireEvent.click(view.getByRole('button', { name: 'Clear now' }));
    await view.findByText('Your status was cleared.');
    expect(s.sent.at(-1)).toEqual({ status: 'dnd', statusText: '', statusEmoji: '', intent: '', statusExpiresAt: null });
    expect(view.queryByRole('button', { name: 'Clear now' })).toBeNull();
  });

  it('keeps the end of the same words, and new words start with none', async () => {
    const end = Date.now() + 600_000;
    Object.assign(currentUser!, { statusText: 'Lunch', intent: 'chat', statusExpiresAt: end });
    const s = socket(() => ({ ok: true }));
    BridgeRegistry.register('socket', s);
    const view = render(StatusWordsPart);
    await fireEvent.change(view.getByLabelText('What are you open to now?'), { target: { value: 'chat' } });
    await fireEvent.input(view.getByLabelText('What are you up to?'), { target: { value: 'Lunch!' } });
    await fireEvent.click(view.getByRole('button', { name: 'Save status' }));
    await view.findByText('Saved');
    expect(s.sent.at(-1)).toMatchObject({ statusText: 'Lunch!', statusExpiresAt: null });
  });

  it('says a refusal or a lost connection, and keeps what was typed', async () => {
    const s = socket(() => ({ ok: false, code: 'INVALID_STATUS_END' }));
    BridgeRegistry.register('socket', s);
    const view = render(StatusWordsPart);
    await fireEvent.input(view.getByLabelText('What are you up to?'), { target: { value: 'Away' } });
    await fireEvent.click(view.getByRole('button', { name: 'Save status' }));
    expect((await view.findByRole('alert')).textContent).toBe('Your status could not be saved. Try again.');
    expect((view.getByLabelText('What are you up to?') as HTMLInputElement).value).toBe('Away');
    expect(currentUser!.statusText).toBe('');

    s.connected = false;
    await fireEvent.click(view.getByRole('button', { name: 'Save status' }));
    await waitFor(() => expect(view.getByRole('alert').textContent).toMatch(/Check your connection/));
  });

  it('follows another device unless something is being typed', async () => {
    const view = render(StatusWordsPart);
    Object.assign(currentUser!, { statusText: 'Elsewhere', intent: 'voice' });
    document.dispatchEvent(new CustomEvent('bridge:me-changed'));
    await waitFor(() => expect((view.getByLabelText('What are you up to?') as HTMLInputElement).value).toBe('Elsewhere'));
    expect((view.getByLabelText('What are you open to now?') as HTMLSelectElement).value).toBe('voice');

    await fireEvent.input(view.getByLabelText('What are you up to?'), { target: { value: 'Mine' } });
    Object.assign(currentUser!, { statusText: 'Again' });
    document.dispatchEvent(new CustomEvent('bridge:me-changed'));
    await Promise.resolve();
    expect((view.getByLabelText('What are you up to?') as HTMLInputElement).value).toBe('Mine');
  });
});
