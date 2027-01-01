// Forms of a channel on the web (D10-20-06): the list, making and changing a form, answering it and withdrawing the
// answer, and what came of it for its maker, with the reasons of the server in words.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import FormsPart from '../js/core/workspace/FormsPart.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { localeReady, setLocale } from '../js/core/i18n/index.ts';
import { answersToSend, blankDraft, draftOf, hasOptions, kindName, refusalOf, toSend, KINDS } from '../js/core/workspace/forms.ts';

const confirm = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm }));

type Reply = [number, unknown];
let replies: Record<string, Reply | ((body: any) => Reply)>;
let sent: Array<{ what: string; body: any }>;
const B = '/api/channels/c1/forms';
const QS = [
  { id: 'name', kind: 'short', label: 'Name', required: true, options: [] },
  { id: 'why', kind: 'long', label: 'Why', required: false, options: [] },
  { id: 'day', kind: 'choice', label: 'Day', required: false, options: ['Sat', 'Sun'] },
  { id: 'food', kind: 'choices', label: 'Food', required: false, options: ['Pizza', 'Soup'] },
  { id: 'fun', kind: 'scale', label: 'Fun', required: false, options: [] },
];
const ROW = { id: 'f1', title: 'Picnic', description: 'Who comes?', anonymous: false, closed: false, createdAt: 1, questionCount: 5, responses: 2, answered: false, runs: true };
const FORM = { ...ROW, questions: QS, runs: true, mine: null };
const asked = (what: string) => sent.filter((s) => s.what === what);
const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));

beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);

describe('forms in words', () => {
  it('names each kind and each reason, and says which question a reason is about', () => {
    expect(KINDS.map((k) => kindName(k))).toEqual(['Short answer', 'Long answer', 'One choice', 'Several choices', 'From 1 to 5']);
    const codes = ['FORM_TITLE_INVALID', 'FORM_DESCRIPTION_INVALID', 'QUESTIONS_REQUIRED', 'TOO_MANY_QUESTIONS', 'QUESTION_LABEL_INVALID', 'QUESTION_OPTIONS_INVALID',
      'QUESTION_ID_INVALID', 'ANSWER_REQUIRED', 'ANSWER_TOO_LONG', 'ANSWER_INVALID', 'HAS_RESPONSES', 'FORM_CLOSED', 'FULL', 'CHANNEL_ENCRYPTED', 'NOT_YOURS'];
    expect(new Set(codes.map((c) => refusalOf(400, c))).size).toBe(codes.length);
    expect(refusalOf(400, 'QUESTION_KIND_INVALID')).toBe(refusalOf(400, 'QUESTION_ID_INVALID'));
    expect(refusalOf(400, 'ANSWER_REQUIRED', 'day', QS)).toMatch(/\(Day\)$/);
    expect(refusalOf(400, 'QUESTION_LABEL_INVALID', '2')).toMatch(/\(2\)$/);
    expect(refusalOf(400, 'ANSWER_REQUIRED', 'gone', QS)).not.toMatch(/\(/);
    const statuses = [0, 422, 429, 403, 404, 500].map((s) => refusalOf(s, undefined));
    expect(new Set(statuses).size).toBe(6);
  });

  it('sends options only where there is a choice, and only answers that say something', () => {
    const d = blankDraft();
    expect(d.questions).toHaveLength(1);
    d.title = ' Picnic '; d.questions[0]!.label = ' Name ';
    d.questions.push({ ...d.questions[0]!, id: 'x', kind: 'choice', label: 'Day', optionsText: 'Sat\n\n Sun \n' });
    d.questions.push({ ...d.questions[0]!, id: 'y', kind: 'short', label: 'Note', optionsText: 'ignored' });
    expect(toSend(d)).toEqual({ title: 'Picnic', description: '', anonymous: false, questions: [
      { id: d.questions[0]!.id, kind: 'short', label: 'Name', required: false, options: [] },
      { id: 'x', kind: 'choice', label: 'Day', required: false, options: ['Sat', 'Sun'] },
      { id: 'y', kind: 'short', label: 'Note', required: false, options: [] }] });
    expect(draftOf(FORM as never).questions[2]!.optionsText).toBe('Sat\nSun');
    expect(hasOptions('choices')).toBe(true); expect(hasOptions('scale')).toBe(false);
    expect(answersToSend(QS as never, { name: 'Ada', why: '', food: [], fun: 3, other: 'x' })).toEqual({ name: 'Ada', fun: 3 });
  });
});

describe('the forms of a channel', () => {
  beforeEach(() => {
    confirm.mockClear(); confirm.mockResolvedValue(true);
    sent = [];
    replies = {
      [`GET ${B}`]: [200, { forms: [ROW], may: { write: true, moderate: false } }],
      [`GET ${B}/f1`]: [200, FORM],
    };
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      const what = `${init?.method ?? 'GET'} ${url}`;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      sent.push({ what, body });
      const reply = replies[what] ?? [500, {}];
      const [status, answer] = typeof reply === 'function' ? reply(body) : reply;
      if (status === -1) throw new Error('offline');
      return { ok: status < 300, status, json: async () => answer, blob: async () => new Blob([String(answer)]) } as Response;
    }) as never);
  });
  afterEach(() => { cleanup(); BridgeRegistry.unregister('apiFetch'); });

  it('lists the forms with what each holds, and offers its maker what only they may do', async () => {
    render(FormsPart, { channelId: 'c1', changed: 0 });
    const item = (await screen.findByText('Picnic', { selector: 'strong' })).closest('li')!;
    expect(item.textContent).toContain('5 questions · 2 answers');
    for (const name of ['Answer', 'Results', 'Edit', 'Close', 'Delete']) expect(within(item).getByRole('button', { name: new RegExp(`^${name}`) })).toBeTruthy();
    cleanup();
    replies[`GET ${B}`] = [200, { forms: [{ ...ROW, runs: false, closed: true, anonymous: true, answered: true }], may: { write: true, moderate: false } }];
    render(FormsPart, { channelId: 'c1', changed: 1 });
    const other = (await screen.findByText('Picnic', { selector: 'strong' })).closest('li')!;
    expect(other.textContent).toMatch(/Closed.*Without names.*You answered/);
    expect(within(other).queryByRole('button', { name: /^Results/ })).toBeNull();
    expect(within(other).getByRole('button', { name: /^Look/ })).toBeTruthy();
    cleanup();
    replies[`GET ${B}`] = [200, { forms: [], may: { write: false, moderate: false } }];
    render(FormsPart, { channelId: 'c1', changed: 0 });
    expect(await screen.findByText('This channel has no forms yet.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '+ New form' })).toBeNull();
  });

  it('makes a form from questions, says why one was refused, and lists it after', async () => {
    replies[`POST ${B}`] = (body) => (body.questions.length < 2 ? [400, { code: 'QUESTION_OPTIONS_INVALID', at: '1' }] : [201, { id: 'f2' }]);
    render(FormsPart, { channelId: 'c1', changed: 0 });
    await press('+ New form');
    await fireEvent.input(screen.getByLabelText('Name of the form'), { target: { value: 'Trip' } });
    await fireEvent.input(screen.getByLabelText('Description'), { target: { value: 'Where to?' } });
    await fireEvent.click(screen.getByLabelText('Do not show who answered'));
    await fireEvent.input(screen.getByLabelText('Question'), { target: { value: 'Where' } });
    await fireEvent.change(screen.getByLabelText('Kind of answer'), { target: { value: 'choice' } });
    await fireEvent.input(screen.getByLabelText('Choices (one on each line)'), { target: { value: 'Sea' } });
    await fireEvent.click(screen.getByLabelText('An answer is needed'));
    await press('Save the form');
    expect((await screen.findByRole('alert')).textContent).toMatch(/2 to 20 different choices.*\(1\)/);
    await press('+ Add a question');
    const second = screen.getAllByRole('group')[1]!;
    await fireEvent.input(within(second).getByLabelText('Question'), { target: { value: 'When' } });
    await press(/^Up 2/);
    await press(/^Down 1/);
    await press(/^Remove the question 2/);
    await press('+ Add a question');
    await fireEvent.input(within(screen.getAllByRole('group')[1]!).getByLabelText('Question'), { target: { value: 'Who' } });
    await press('Save the form');
    await waitFor(() => expect(asked(`POST ${B}`)).toHaveLength(2));
    expect(asked(`POST ${B}`)[1]!.body).toEqual(expect.objectContaining({ title: 'Trip', description: 'Where to?', anonymous: true,
      questions: [expect.objectContaining({ label: 'Where', kind: 'choice', required: true, options: ['Sea'] }), expect.objectContaining({ label: 'Who', kind: 'short' })] }));
    expect(await screen.findByText('Picnic', { selector: 'strong' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('The form is saved.');
  });

  it('answers each kind of question, changes the answer and withdraws it', async () => {
    replies[`PUT ${B}/f1/response`] = (body) => (body.answers.name ? [200, { answers: body.answers }] : [400, { code: 'ANSWER_REQUIRED', at: 'name' }]);
    replies[`DELETE ${B}/f1/response`] = [204, {}];
    render(FormsPart, { channelId: 'c1', changed: 0 });
    await press(/^Answer/);
    expect(await screen.findByText('Who comes?')).toBeTruthy();
    expect(screen.getByText(/see your answer with your name/)).toBeTruthy();
    await press('Send the answer');
    expect((await screen.findByRole('alert')).textContent).toMatch(/needs an answer\. \(Name\)/);
    await fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'Ada' } });
    await fireEvent.input(screen.getByLabelText('Why'), { target: { value: 'fun' } });
    await fireEvent.click(screen.getByLabelText('Sun'));
    await fireEvent.click(screen.getByLabelText('Pizza'));
    await fireEvent.click(screen.getByLabelText('Soup'));
    await fireEvent.click(screen.getByLabelText('Soup'));
    await fireEvent.click(screen.getByLabelText('4'));
    await press('Send the answer');
    await waitFor(() => expect(asked(`PUT ${B}/f1/response`).at(-1)!.body).toEqual({ answers: { name: 'Ada', why: 'fun', day: 'Sun', food: ['Pizza'], fun: 4 } }));
    expect(await screen.findByRole('button', { name: 'Update the answer' })).toBeTruthy();
    await press('Withdraw my answer');
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Your answer was withdrawn.'));
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('');
    await press('Back to the forms');
    expect(await screen.findByText('Picnic', { selector: 'strong' })).toBeTruthy();
  });

  it('shows an answer given before, and a closed or anonymous form says so and takes no answer', async () => {
    replies[`GET ${B}/f1`] = [200, { ...FORM, closed: true, anonymous: true, mine: { answers: { name: 'Ada', day: 'Sat', food: ['Soup'], fun: 2, why: 'x' } } }];
    render(FormsPart, { channelId: 'c1', changed: 0 });
    await press(/^Answer/);
    expect(((await screen.findByLabelText('Name')) as HTMLInputElement).value).toBe('Ada');
    expect((screen.getByLabelText('Why') as HTMLTextAreaElement).value).toBe('x');
    expect((screen.getByLabelText('Sat') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('Soup') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('2') as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText('This form does not show who answered.')).toBeTruthy();
    expect(screen.getByText('This form is closed.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Send the answer|Update the answer|Withdraw/ })).toBeNull();
  });

  it('its maker sees what came of it, downloads the table, edits, closes, reopens and deletes it', async () => {
    replies[`GET ${B}/f1/results`] = [200, { anonymous: false, responses: 2, questions: [
      { id: 'day', kind: 'choice', label: 'Day', counts: { Sat: 2, Sun: 0 } },
      { id: 'fun', kind: 'scale', label: 'Fun', counts: { 1: 0, 2: 1, 3: 0, 4: 0, 5: 1 }, average: 3.5 },
      { id: 'name', kind: 'short', label: 'Name', texts: [{ text: 'Ben', by: 'Ben B.' }] },
      { id: 'why', kind: 'long', label: 'Why', texts: [] },
    ] }];
    replies[`GET ${B}/f1/results.csv`] = [200, 'a,b'];
    replies[`PUT ${B}/f1`] = (body) => [200, { ...FORM, ...body }];
    replies[`DELETE ${B}/f1`] = [204, {}];
    const made = vi.fn(() => 'blob:x');
    Object.assign(URL, { createObjectURL: made, revokeObjectURL: vi.fn() });
    render(FormsPart, { channelId: 'c1', changed: 0 });
    await press(/^Results/);
    const day = await screen.findByRole('region', { name: 'Day' });
    expect(day.textContent).toMatch(/Sat.*2 · 100%.*Sun.*0 · 0%/);
    expect(screen.getByText('Average: 3.5')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Name' }).textContent).toContain('Ben — Ben B.');
    expect(screen.getByText('No written answers yet.')).toBeTruthy();
    await press('Download as a table (CSV)');
    await waitFor(() => expect(made).toHaveBeenCalled());
    await press('Back to the forms');

    await press(/^Edit/);
    expect(((await screen.findByLabelText('Name of the form')) as HTMLInputElement).value).toBe('Picnic');
    await fireEvent.input(screen.getByLabelText('Name of the form'), { target: { value: 'Picnic on Saturday' } });
    await press('Save the form');
    await waitFor(() => expect(asked(`PUT ${B}/f1`)[0]!.body.title).toBe('Picnic on Saturday'));
    await press(/^Close/);
    await waitFor(() => expect(asked(`PUT ${B}/f1`).at(-1)!.body).toEqual({ closed: true }));
    expect(screen.getByRole('status').textContent).toMatch(/closed/);
    confirm.mockResolvedValueOnce(false);
    await press(/^Delete/);
    expect(asked(`DELETE ${B}/f1`)).toHaveLength(0);
    await press(/^Delete/);
    await waitFor(() => expect(asked(`DELETE ${B}/f1`)).toHaveLength(1));
    expect(screen.getByRole('status').textContent).toBe('The form was deleted.');
  });

  it('shows an anonymous form with no answers yet, texts without names, and says when the table cannot be reached', async () => {
    replies[`GET ${B}/f1/results`] = [200, { anonymous: true, responses: 0, questions: [
      { id: 'day', kind: 'choice', label: 'Day', counts: { Sat: 0, Sun: 0 } },
      { id: 'name', kind: 'short', label: 'Name', texts: [{ text: 'someone' }] },
    ] }];
    replies[`GET ${B}/f1/results.csv`] = [-1, ''];
    replies[`GET ${B}`] = [200, { forms: [{ ...ROW, title: '!!!' }] }];
    render(FormsPart, { channelId: 'c1', changed: 0 });
    await press(/^Results/);
    expect((await screen.findByText(/0 answers/)).textContent).toMatch(/Without names/);
    const day = screen.getByRole('region', { name: 'Day' });
    expect(day.querySelector('meter')?.getAttribute('max')).toBe('1');
    expect(screen.getByRole('region', { name: 'Name' }).textContent).toContain('someone');
    expect(screen.getByRole('region', { name: 'Name' }).textContent).not.toContain('—');
    await press('Download as a table (CSV)');
    expect((await screen.findByRole('alert')).textContent).not.toBe('');
  });

  it('says why when the server refuses, a step fails or nothing can be reached', async () => {
    replies[`GET ${B}/f1/results`] = [403, { code: 'NOT_YOURS' }];
    replies[`PUT ${B}/f1`] = [409, { code: 'HAS_RESPONSES' }];
    replies[`DELETE ${B}/f1`] = [404, {}];
    replies[`GET ${B}/f1/results.csv`] = [500, ''];
    render(FormsPart, { channelId: 'c1', changed: 0 });
    await press(/^Results/);
    expect((await screen.findByRole('alert')).textContent).toMatch(/Only whoever made the form/);
    await press(/^Close/);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Somebody has answered/));
    await press(/^Delete/);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This form is gone.'));
    replies[`GET ${B}/f1`] = [404, {}];
    await press(/^Edit/);
    await waitFor(() => expect(sent.filter((s) => s.what === `GET ${B}/f1`)).toHaveLength(1));
    replies[`GET ${B}/f1`] = [200, FORM];
    replies[`PUT ${B}/f1/response`] = [-1, {}];
    replies[`DELETE ${B}/f1/response`] = [500, {}];
    await press(/^Answer/);
    await fireEvent.input(await screen.findByLabelText('Name'), { target: { value: 'Ada' } });
    await press('Send the answer');
    expect((await screen.findByRole('alert')).textContent).not.toBe('');
    cleanup();
    replies[`GET ${B}`] = [503, {}];
    render(FormsPart, { channelId: 'c1', changed: 0 });
    expect(await screen.findByRole('alert')).toBeTruthy();
    cleanup();
    BridgeRegistry.unregister('apiFetch');
    render(FormsPart, { channelId: 'c1', changed: 0 });
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('undoes and redoes what was changed in a form being made, and saves what is shown (D10-20-09)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      replies[`PUT ${B}/f1`] = [200, { id: 'f1' }];
      render(FormsPart, { channelId: 'c1', changed: 0 });
      await press(/^Edit/);
      await screen.findByRole('button', { name: 'Undo' });
      const undo = () => screen.getByRole('button', { name: 'Undo' }) as HTMLButtonElement;
      const redo = () => screen.getByRole('button', { name: 'Redo' }) as HTMLButtonElement;
      expect(undo().disabled && redo().disabled).toBe(true);
      const title = screen.getByLabelText('Name of the form') as HTMLInputElement;
      for (const word of ['P', 'Pi', 'Pic']) { await fireEvent.input(title, { target: { value: word } }); vi.advanceTimersByTime(100); }
      vi.advanceTimersByTime(2_000);
      await press('+ Add a question');
      expect(screen.getAllByRole('group')).toHaveLength(6);
      await waitFor(() => expect(undo().disabled).toBe(false));
      await fireEvent.click(undo());
      await waitFor(() => expect(screen.getAllByRole('group')).toHaveLength(5));
      expect((screen.getByLabelText('Name of the form') as HTMLInputElement).value).toBe('Pic');
      await fireEvent.click(undo());
      await waitFor(() => expect((screen.getByLabelText('Name of the form') as HTMLInputElement).value).toBe('Picnic'));
      expect(undo().disabled).toBe(true);
      await fireEvent.click(redo());
      await waitFor(() => expect((screen.getByLabelText('Name of the form') as HTMLInputElement).value).toBe('Pic'));
      await fireEvent.keyDown(window, { key: 'y', ctrlKey: true });
      await waitFor(() => expect(screen.getAllByRole('group')).toHaveLength(6));
      await fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
      await waitFor(() => expect(screen.getAllByRole('group')).toHaveLength(5));
      await press('Save the form');
      await waitFor(() => expect(asked(`PUT ${B}/f1`)).toHaveLength(1));
      expect(asked(`PUT ${B}/f1`)[0]!.body).toMatchObject({ title: 'Pic' });
      expect(asked(`PUT ${B}/f1`)[0]!.body.questions).toHaveLength(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists the earlier versions of a form and brings one back as a step that can be undone, kept when saved (D10-20-10)', async () => {
    const OLD = { version: 1, title: 'Lunch', description: 'Earlier', anonymous: true, questions: [QS[0]], savedAt: Date.UTC(2026, 11, 30, 9) };
    replies[`GET ${B}/f1/versions`] = [200, { versions: [{ version: 1, title: 'Lunch', questions: 1, savedAt: OLD.savedAt }] }];
    replies[`GET ${B}/f1/versions/1`] = [200, OLD];
    replies[`PUT ${B}/f1`] = [200, { id: 'f1' }];
    render(FormsPart, { channelId: 'c1', changed: 0 });
    await press(/^Edit/);
    await press('Earlier versions');
    const list = await screen.findByTestId('form-versions');
    expect(list.textContent).toContain('Version 1');
    expect(list.textContent).toContain('Lunch, 1 questions');
    await press('Edit this version');
    await waitFor(() => expect((screen.getByLabelText('Name of the form') as HTMLInputElement).value).toBe('Lunch'));
    expect(screen.getAllByRole('group')).toHaveLength(1);
    expect(screen.queryByTestId('form-versions')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('as it was in that version');
    expect(sent.filter((x) => x.what.startsWith('PUT'))).toEqual([]);
    const undo = screen.getByRole('button', { name: 'Undo' }) as HTMLButtonElement;
    await waitFor(() => expect(undo.disabled).toBe(false));
    await fireEvent.click(undo);
    await waitFor(() => expect(screen.getAllByRole('group')).toHaveLength(5));
    await fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
    await waitFor(() => expect(screen.getAllByRole('group')).toHaveLength(1));
    await press('Save the form');
    await waitFor(() => expect(asked(`PUT ${B}/f1`)).toHaveLength(1));
    expect(asked(`PUT ${B}/f1`)[0]!.body).toMatchObject({ title: 'Lunch', description: 'Earlier', anonymous: true });
    expect(asked(`PUT ${B}/f1`)[0]!.body.questions).toEqual([expect.objectContaining({ id: 'name', label: 'Name' })]);
  });

  it('says why earlier versions cannot be shown, and offers none for a form not yet made', async () => {
    replies[`GET ${B}/f1/versions`] = [403, { code: 'NOT_YOURS' }];
    render(FormsPart, { channelId: 'c1', changed: 0 });
    await press('+ New form');
    expect(screen.queryByRole('button', { name: 'Earlier versions' })).toBeNull();
    await press('Cancel');
    await press(/^Edit/);
    await press('Earlier versions');
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByTestId('form-versions')).toBeNull();
    replies[`GET ${B}/f1/versions`] = [200, { versions: [] }];
    await press('Earlier versions');
    expect((await screen.findByTestId('form-versions')).textContent).toContain('No earlier versions yet.');
  });
});
