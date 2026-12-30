// The rules of a form of a channel (D10-20-06): what may be asked, what is kept of an answer, what came of it, and the
// table of answers, which says nothing about who answered when the form is anonymous.
import {
  FormError, LONG_MAX, OPTIONS_MAX, QUESTIONS_MAX, SHORT_MAX, normalizeAnswers, normalizeDescription, normalizeQuestions, normalizeTitle,
  summarize, toCsv, wordsOf, type Question,
} from '../lib/channelForms';

const code = (fn: () => unknown): string | undefined => { try { fn(); return undefined; } catch (e) { return (e as FormError).code; } };
const Q: Question[] = normalizeQuestions([
  { id: 'name', kind: 'short', label: ' Your name ', required: true },
  { id: 'why', kind: 'long', label: 'Why?' },
  { id: 'day', kind: 'choice', label: 'Which day', options: ['Mon', 'Tue'], required: true },
  { id: 'food', kind: 'choices', label: 'Food', options: ['Pizza', 'Soup', 'Salad'] },
  { id: 'fun', kind: 'scale', label: 'How fun' },
]);

describe('what a form may ask', () => {
  it('keeps the questions as they may be, trimmed, with options only where there is a choice', () => {
    expect(Q[0]).toEqual({ id: 'name', kind: 'short', label: 'Your name', required: true, options: [] });
    expect(Q[1]!.required).toBe(false);
    expect(Q[3]!.options).toEqual(['Pizza', 'Soup', 'Salad']);
    expect(normalizeQuestions([{ id: 'x', kind: 'short', label: 'L', options: ['a', 'b'] }])[0]!.options).toEqual([]);
  });

  it('refuses each question that cannot be, with its place', () => {
    const one = (q: object | null) => { try { normalizeQuestions([q]); return null; } catch (e) { return [(e as FormError).code, (e as FormError).at]; } };
    expect(code(() => normalizeQuestions([]))).toBe('QUESTIONS_REQUIRED');
    expect(code(() => normalizeQuestions('x'))).toBe('QUESTIONS_REQUIRED');
    expect(code(() => normalizeQuestions(Array.from({ length: QUESTIONS_MAX + 1 }, (_, i) => ({ id: `q${i}`, kind: 'short', label: 'L' }))))).toBe('TOO_MANY_QUESTIONS');
    expect(one({ id: 'bad id!', kind: 'short', label: 'L' })).toEqual(['QUESTION_ID_INVALID', '1']);
    expect(one(null)).toEqual(['QUESTION_ID_INVALID', '1']);
    expect(code(() => normalizeQuestions([{ id: 'a', kind: 'short', label: 'L' }, { id: 'a', kind: 'short', label: 'M' }]))).toBe('QUESTION_ID_INVALID');
    expect(one({ id: 'a', kind: 'date', label: 'L' })).toEqual(['QUESTION_KIND_INVALID', '1']);
    expect(one({ id: 'a', kind: 'short', label: ' ' })).toEqual(['QUESTION_LABEL_INVALID', '1']);
    expect(one({ id: 'a', kind: 'short', label: 'x'.repeat(201) })).toEqual(['QUESTION_LABEL_INVALID', '1']);
    for (const options of [undefined, ['one'], Array.from({ length: OPTIONS_MAX + 1 }, (_, i) => `o${i}`), ['a', ' '], ['A', 'a']]) {
      expect(one({ id: 'a', kind: 'choice', label: 'L', options })).toEqual(['QUESTION_OPTIONS_INVALID', '1']);
    }
  });

  it('a title is one line; a description may be empty', () => {
    expect(normalizeTitle(' Sign-up\nsheet ')).toBe('Sign-up sheet');
    for (const bad of ['', '   ', 'x'.repeat(121), 7]) expect(code(() => normalizeTitle(bad))).toBe('FORM_TITLE_INVALID');
    expect(normalizeDescription(undefined)).toBe('');
    expect(normalizeDescription(null)).toBe('');
    expect(normalizeDescription(' Hello ')).toBe('Hello');
    for (const bad of [5, 'x'.repeat(2001), 'a\u0000b']) expect(code(() => normalizeDescription(bad))).toBe('FORM_DESCRIPTION_INVALID');
  });
});

describe('what is kept of an answer', () => {
  it('only answers to questions asked, in their own kind, and choices in the order of the form', () => {
    expect(normalizeAnswers(Q, { name: ' Ada\n', why: ' because\nI can ', day: 'Tue', food: ['Salad', 'Pizza'], fun: 4, other: 'dropped' }))
      .toEqual({ name: 'Ada', why: 'because\nI can', day: 'Tue', food: ['Pizza', 'Salad'], fun: 4 });
    expect(normalizeAnswers(Q, { name: 'Ada', day: 'Mon', why: '', food: [], fun: null })).toEqual({ name: 'Ada', day: 'Mon' });
  });

  it('a required question needs an answer; one of another kind or too long is refused, with the question', () => {
    const at = (answers: object) => { try { normalizeAnswers(Q, answers); return null; } catch (e) { return [(e as FormError).code, (e as FormError).at]; } };
    expect(at({ day: 'Mon' })).toEqual(['ANSWER_REQUIRED', 'name']);
    expect(at({ name: '   ', day: 'Mon' })).toEqual(['ANSWER_REQUIRED', 'name']);
    expect(at({ name: 'Ada' })).toEqual(['ANSWER_REQUIRED', 'day']);
    expect(at({ name: 5, day: 'Mon' })).toEqual(['ANSWER_INVALID', 'name']);
    expect(at({ name: 'x'.repeat(SHORT_MAX + 1), day: 'Mon' })).toEqual(['ANSWER_TOO_LONG', 'name']);
    expect(at({ name: 'Ada', day: 'Mon', why: 'x'.repeat(LONG_MAX + 1) })).toEqual(['ANSWER_TOO_LONG', 'why']);
    expect(at({ name: 'Ada', day: 'Wed' })).toEqual(['ANSWER_INVALID', 'day']);
    expect(at({ name: 'Ada', day: 'Mon', food: 'Pizza' })).toEqual(['ANSWER_INVALID', 'food']);
    expect(at({ name: 'Ada', day: 'Mon', food: ['Cake'] })).toEqual(['ANSWER_INVALID', 'food']);
    for (const fun of [0, 6, 2.5, '3']) expect(at({ name: 'Ada', day: 'Mon', fun })).toEqual(['ANSWER_INVALID', 'fun']);
    expect(at({ name: 'a\u0000', day: 'Mon' })).toEqual(['ANSWER_INVALID', 'name']);
    expect(normalizeAnswers([{ id: 'w', kind: 'long', label: 'W', required: false, options: [] }], '   ')).toEqual({});
    expect(normalizeAnswers([{ id: 'w', kind: 'long', label: 'W', required: false, options: [] }], { w: '  ' })).toEqual({});
  });

  it('every word of a form or an answer is read by the rules of the channel', () => {
    expect(wordsOf({ title: 'T', description: 'D', questions: Q.slice(2, 3), answers: { a: 'yes', b: 3, c: ['x'] } })).toBe('T\nD\nWhich day\nMon\nTue\nyes');
    expect(wordsOf({})).toBe('');
  });
});

describe('what came of a form', () => {
  const rows = [
    { userId: 'u1', name: 'Ada', answers: { name: 'Ada', day: 'Tue', food: ['Pizza', 'Soup'], fun: 5, why: 'zz' }, updatedAt: Date.UTC(2026, 11, 1) },
    { userId: 'u2', name: null, answers: { name: '=SUM(A1)', day: 'Tue', food: ['Pizza'], fun: 2, why: 'aa, "quoted"' }, updatedAt: Date.UTC(2026, 11, 2) },
    { userId: 'u3', name: 'Cem', answers: { name: 'Cem', day: 'Mon', fake: 'x' } as never, updatedAt: Date.UTC(2026, 11, 3) },
  ];

  it('counts choices and numbers, and lists what was written with names unless it is anonymous', () => {
    const s = summarize(Q, rows, false);
    expect(s.responses).toBe(3);
    expect(s.questions[2]).toEqual({ id: 'day', kind: 'choice', label: 'Which day', counts: { Mon: 1, Tue: 2 } });
    expect(s.questions[3]).toEqual(expect.objectContaining({ counts: { Pizza: 2, Soup: 1, Salad: 0 } }));
    expect(s.questions[4]).toEqual(expect.objectContaining({ counts: { 1: 0, 2: 1, 3: 0, 4: 0, 5: 1 }, average: 3.5 }));
    expect(s.questions[0]).toEqual(expect.objectContaining({ texts: [{ text: 'Ada', by: 'Ada' }, { text: '=SUM(A1)', by: 'u2' }, { text: 'Cem', by: 'Cem' }] }));
    const anon = summarize(Q, rows, true);
    expect(anon.questions[1]).toEqual(expect.objectContaining({ texts: [{ text: 'aa, "quoted"' }, { text: 'zz' }] }));
    expect(summarize(Q, [], true).questions[4]).toEqual(expect.objectContaining({ average: null }));
  });

  it('writes a table a spreadsheet opens safely, and an anonymous one with no names, no times and no order of answering', () => {
    const csv = toCsv(Q, rows, false).split('\r\n');
    expect(csv[0]).toBe('name,answered,Your name,Why?,Which day,Food,How fun');
    expect(csv[1]).toBe('Ada,2026-12-01T00:00:00.000Z,Ada,zz,Tue,Pizza; Soup,5');
    expect(csv[2]).toBe(`u2,2026-12-02T00:00:00.000Z,'=SUM(A1),"aa, ""quoted""",Tue,Pizza,2`);
    expect(csv[3]).toBe('Cem,2026-12-03T00:00:00.000Z,Cem,,Mon,,');
    const anon = toCsv(Q, rows, true).split('\r\n');
    expect(anon[0]).toBe('Your name,Why?,Which day,Food,How fun');
    expect(anon.join('\n')).not.toMatch(/2026|u2|answered/);
    expect(anon.slice(1, 4).sort()).toEqual(anon.slice(1, 4));
  });
});
