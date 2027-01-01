// server/lib/channelForms.ts — the rules of a form of a channel (D10-20-06), with no database code.
//
// A form has a title, a description and up to thirty questions: a short or a long answer, one or several of a list of
// choices, or a number from one to five. A question can be required. Answers are read against the questions as they are
// now, so that nothing is kept that the form does not ask.

export const FORM_TITLE_MAX = 120;
export const FORM_DESCRIPTION_MAX = 2000;
export const QUESTIONS_MAX = 30;
export const LABEL_MAX = 200;
export const OPTIONS_MAX = 20;
export const OPTION_MAX = 100;
export const SHORT_MAX = 300;
export const LONG_MAX = 4000;
export const FORMS_PER_CHANNEL = 50;
/** How many earlier versions of a form are kept (migration 148). */
export const FORM_VERSIONS_KEPT = 20;
export const QUESTION_KINDS = ['short', 'long', 'choice', 'choices', 'scale'] as const;
export type QuestionKind = typeof QUESTION_KINDS[number];

export interface Question { id: string; kind: QuestionKind; label: string; required: boolean; options: string[] }
export type Answer = string | string[] | number;
export type Answers = Record<string, Answer>;

export class FormError extends Error {
  constructor(readonly code: string, readonly at?: string) { super(code); }
}

const line = (v: unknown, max: number): string | null => {
  const text = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : '';
  return text && text.length <= max ? text : null;
};
const ID = /^[\w-]{1,40}$/;

export function normalizeTitle(v: unknown): string {
  const title = line(v, FORM_TITLE_MAX);
  if (!title) throw new FormError('FORM_TITLE_INVALID');
  return title;
}

export function normalizeDescription(v: unknown): string {
  if (v === undefined || v === null || v === '') return '';
  if (typeof v !== 'string' || v.length > FORM_DESCRIPTION_MAX || v.includes('\u0000')) throw new FormError('FORM_DESCRIPTION_INVALID');
  return v.trim();
}

/** The questions as they may be kept; the first one that cannot be is refused with its place. */
export function normalizeQuestions(v: unknown): Question[] {
  if (!Array.isArray(v) || v.length === 0) throw new FormError('QUESTIONS_REQUIRED');
  if (v.length > QUESTIONS_MAX) throw new FormError('TOO_MANY_QUESTIONS');
  const seen = new Set<string>();
  return v.map((raw, i): Question => {
    const at = String(i + 1);
    const q = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const id = typeof q.id === 'string' && ID.test(q.id) ? q.id : null;
    if (!id || seen.has(id)) throw new FormError('QUESTION_ID_INVALID', at);
    seen.add(id);
    if (!QUESTION_KINDS.includes(q.kind as QuestionKind)) throw new FormError('QUESTION_KIND_INVALID', at);
    const kind = q.kind as QuestionKind;
    const label = line(q.label, LABEL_MAX);
    if (!label) throw new FormError('QUESTION_LABEL_INVALID', at);
    let options: string[] = [];
    if (kind === 'choice' || kind === 'choices') {
      if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > OPTIONS_MAX) throw new FormError('QUESTION_OPTIONS_INVALID', at);
      options = q.options.map((o) => { const t = line(o, OPTION_MAX); if (!t) throw new FormError('QUESTION_OPTIONS_INVALID', at); return t; });
      if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) throw new FormError('QUESTION_OPTIONS_INVALID', at);
    }
    return { id, kind, label, required: q.required === true, options };
  });
}

/** An answer to each question asked, and nothing else; a required question needs one. */
export function normalizeAnswers(questions: Question[], v: unknown): Answers {
  const raw = (v && typeof v === 'object' && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
  const out: Answers = {};
  for (const q of questions) {
    const given = raw[q.id];
    const empty = given === undefined || given === null || given === '' || (Array.isArray(given) && given.length === 0);
    if (empty) {
      if (q.required) throw new FormError('ANSWER_REQUIRED', q.id);
      continue;
    }
    switch (q.kind) {
      case 'short':
      case 'long': {
        const max = q.kind === 'short' ? SHORT_MAX : LONG_MAX;
        if (typeof given !== 'string' || given.includes('\u0000')) throw new FormError('ANSWER_INVALID', q.id);
        const text = q.kind === 'short' ? given.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : given.trim();
        if (!text) { if (q.required) throw new FormError('ANSWER_REQUIRED', q.id); continue; }
        if (text.length > max) throw new FormError('ANSWER_TOO_LONG', q.id);
        out[q.id] = text;
        break;
      }
      case 'choice':
        if (typeof given !== 'string' || !q.options.includes(given)) throw new FormError('ANSWER_INVALID', q.id);
        out[q.id] = given;
        break;
      case 'choices': {
        if (!Array.isArray(given) || !given.every((g) => typeof g === 'string' && q.options.includes(g))) throw new FormError('ANSWER_INVALID', q.id);
        out[q.id] = q.options.filter((o) => (given as string[]).includes(o));
        break;
      }
      case 'scale':
        if (!Number.isSafeInteger(given) || (given as number) < 1 || (given as number) > 5) throw new FormError('ANSWER_INVALID', q.id);
        out[q.id] = given as number;
        break;
    }
  }
  return out;
}

/** Everything written in a form or an answer, for the rules of the channel to read as one text. */
export function wordsOf(parts: { title?: string; description?: string; questions?: Question[]; answers?: Answers }): string {
  const out: string[] = [];
  if (parts.title) out.push(parts.title);
  if (parts.description) out.push(parts.description);
  for (const q of parts.questions ?? []) out.push(q.label, ...q.options);
  for (const a of Object.values(parts.answers ?? {})) if (typeof a === 'string') out.push(a);
  return out.join('\n');
}

export interface ResponseRow { userId: string; name: string | null; answers: Answers; updatedAt: number }

/** What came of a form: counts for choices and numbers, the written answers, with names unless it is anonymous. */
export function summarize(questions: Question[], rows: ResponseRow[], anonymous: boolean) {
  return {
    responses: rows.length,
    questions: questions.map((q) => {
      if (q.kind === 'choice' || q.kind === 'choices') {
        const counts = Object.fromEntries(q.options.map((o) => [o, 0]));
        for (const r of rows) {
          const a = r.answers[q.id];
          for (const o of Array.isArray(a) ? a : typeof a === 'string' ? [a] : []) if (o in counts) counts[o]! += 1;
        }
        return { id: q.id, kind: q.kind, label: q.label, counts };
      }
      if (q.kind === 'scale') {
        const counts: Record<string, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
        let sum = 0; let n = 0;
        for (const r of rows) { const a = r.answers[q.id]; if (typeof a === 'number') { counts[String(a)]! += 1; sum += a; n += 1; } }
        return { id: q.id, kind: q.kind, label: q.label, counts, average: n ? Math.round((sum / n) * 10) / 10 : null };
      }
      const texts = rows.filter((r) => typeof r.answers[q.id] === 'string')
        .map((r) => ({ text: r.answers[q.id] as string, ...(anonymous ? {} : { by: r.name ?? r.userId }) }));
      // Anonymous: in the order of the words, so that the order says nothing about who answered when.
      if (anonymous) texts.sort((a, b) => a.text.localeCompare(b.text));
      return { id: q.id, kind: q.kind, label: q.label, texts };
    }),
  };
}

const cell = (v: string): string => {
  // A cell a spreadsheet would run as a formula is written as text.
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/**
 * The answers as a table: one row per person, one column per question. When the form is anonymous there is no name and
 * no time, and the rows are in the order of the answers, so that nothing in the table points to who gave which.
 */
export function toCsv(questions: Question[], rows: ResponseRow[], anonymous: boolean): string {
  const head = [...(anonymous ? [] : ['name', 'answered']), ...questions.map((q) => q.label)];
  const lines = [head.map(cell).join(',')];
  const ordered = anonymous ? [...rows].sort((a, b) => JSON.stringify(a.answers).localeCompare(JSON.stringify(b.answers))) : rows;
  for (const r of ordered) {
    const values = questions.map((q) => {
      const a = r.answers[q.id];
      return a === undefined ? '' : Array.isArray(a) ? a.join('; ') : String(a);
    });
    lines.push([...(anonymous ? [] : [r.name ?? r.userId, new Date(r.updatedAt).toISOString()]), ...values].map(cell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}
