// Appeals against moderation on the web: one's own decisions, and the appeals of others in a server.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { t } from '../js/core/i18n/index.ts';

const calls: Array<[string, Record<string, unknown> | null]> = [];
let answer: (path: string, posted: boolean) => [number, unknown];
vi.mock('../js/core/globals.js', () => ({ getAPI: () => '' }));
vi.mock('../js/core/api-fetch.js', () => ({
  apiFetch: async (url: string, init?: RequestInit) => {
    const posted = init?.method === 'POST';
    calls.push([url, posted ? JSON.parse(String(init!.body)) as Record<string, unknown> : null]);
    const [status, body] = answer(url, posted);
    return new Response(JSON.stringify(body), { status });
  },
}));
const AppealsControl = (await import('../js/core/settings/AppealsControl.svelte')).default;

const far = Date.now() + 1e9;
const decision = (more = {}) => ({ id: 'd1', serverId: 's1', serverName: 'Garden', action: 'ban', reason: 'spam', at: 1, until: far, appeal: null, ...more });
const own = (state: string, more = {}) => ({ id: 'a1', state, statement: 'Not me.', reasonCode: null, answer: null, ...more });
const waiting = { id: 'a9', serverId: 's9', serverName: 'Forest', action: 'timeout', reason: '', statement: 'Why?', appellantName: 'Cem', decidedAt: 1 };
const posted = () => calls.filter(([, body]) => body);

afterEach(() => { cleanup(); calls.length = 0; });

describe('AppealsControl', () => {
  it('sends an appeal with a reason and then shows that it waits', async () => {
    let sent = false;
    answer = (path, post) => {
      if (post) { sent = true; return [201, {}]; }
      return path.endsWith('against-owners') ? [403, {}] : [200, { decisions: [decision({ appeal: sent ? own('submitted') : null })] }];
    };
    const ui = render(AppealsControl);
    await fireEvent.click(await ui.findByText(t('appeal_write')));
    await fireEvent.click(ui.getByText(t('appeal_send')));
    expect(ui.getByRole('alert').textContent).toBe(t('appeal_text_needed'));
    expect(posted()).toEqual([]);
    await fireEvent.input(ui.getByRole('textbox'), { target: { value: ' Not me. ' } });
    await fireEvent.click(ui.getByText(t('appeal_send')));
    await ui.findByText(t('appeal_waiting'));
    expect(posted()).toEqual([['/api/appeals', { decisionId: 'd1', statement: 'Not me.' }]]);
    expect(ui.queryByText(t('appeals_waiting'))).toBeNull();
  });

  it('keeps what was written when it is refused, and says why in words', async () => {
    answer = (_path, post) => (post ? [409, { code: 'ALREADY_APPEALED' }] : [200, { decisions: [decision()], appeals: [] }]);
    const ui = render(AppealsControl);
    await fireEvent.click(await ui.findByText(t('appeal_write')));
    await fireEvent.input(ui.getByRole('textbox'), { target: { value: 'Not me.' } });
    await fireEvent.click(ui.getByText(t('appeal_send')));
    expect((await ui.findByRole('alert')).textContent).toBe(t('appeal_already'));
    expect((ui.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Not me.');
    await fireEvent.click(ui.getByText(t('appeal_cancel')));
    expect(ui.queryByRole('textbox')).toBeNull();
  });

  it('shows how appeals ended, withdraws one, and offers none when it is too late', async () => {
    answer = (path, post) => {
      if (post) return [500, {}];
      return path.endsWith('against-owners') ? [404, {}] : [200, { decisions: [
        decision({ appeal: own('submitted') }),
        decision({ id: 'd2', action: 'kick', reason: '', appeal: own('overturned', { reasonCode: 'mistaken', answer: 'Sorry.' }) }),
        decision({ id: 'd3', action: 'other', until: 1 }),
      ] }];
    };
    const ui = render(AppealsControl);
    const ended = await ui.findByTestId('decision-d2');
    for (const words of [t('appeal_overturned'), t('appeal_mistaken'), 'Sorry.']) expect(ended.textContent).toContain(words);
    expect(ui.getByTestId('decision-d3').textContent).toContain(t('appeal_too_late'));
    expect(ui.queryByText(t('appeal_write'))).toBeNull();
    await fireEvent.click(ui.getByText(t('appeal_withdraw')));
    expect((await ui.findByRole('alert')).textContent).toBe(t('appeal_failed'));
    expect(posted()).toEqual([['/api/appeals/a1/withdraw', {}]]);
  });

  it.each([['appeal-mistaken', 'overturned', 'mistaken'], ['appeal-correct', 'upheld', 'decision_correct']])('decides with %s', async (button, outcome, reasonCode) => {
    let left = [waiting];
    answer = (_path, post) => { if (post) { left = []; return [200, { ok: true }]; } return [200, { appeals: left, forOthers: 2 }]; };
    const ui = render(AppealsControl, { serverId: 's9' });
    expect((await ui.findByTestId('appeal-open-a9')).textContent).toContain('Cem');
    expect(ui.getByText(t('appeals_for_others', undefined, { count: 2 }))).toBeTruthy();
    expect(ui.queryByText(t('decisions_about_me'))).toBeNull();
    await fireEvent.click(ui.getByText(t('appeal_review')));
    await fireEvent.input(ui.getByRole('textbox'), { target: { value: 'You are right.' } });
    await fireEvent.click(ui.getByTestId(button));
    await waitFor(() => expect(ui.queryByTestId('appeal-open-a9')).toBeNull());
    expect(posted()).toEqual([['/api/servers/s9/appeals/a9/decision', { outcome, reasonCode, answer: 'You are right.' }]]);
    expect(ui.getByRole('status').textContent).toBe(t('appeal_done'));
  });

  it('says when the list could not be read, and when nothing waits', async () => {
    answer = () => [500, {}];
    const broken = render(AppealsControl);
    expect((await broken.findByRole('alert')).textContent).toBe(t('appeal_load_failed'));
    cleanup();
    answer = () => [200, { appeals: [], forOthers: 0 }];
    const quiet = render(AppealsControl, { serverId: 's1' });
    expect(await quiet.findByText(t('appeals_waiting_none'))).toBeTruthy();
  });
});
