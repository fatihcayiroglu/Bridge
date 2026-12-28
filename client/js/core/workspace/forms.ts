// client/js/core/workspace/forms.ts — forms of a channel (D10-20-06): the kinds of questions, a blank one, what is sent,
// and the reasons the server gives, in words.
import { t } from '../i18n/reactive.svelte.ts';

export const KINDS = ['short', 'long', 'choice', 'choices', 'scale'] as const;
export type Kind = typeof KINDS[number];
export interface Question { id: string; kind: Kind; label: string; required: boolean; options: string[] }
export type Answer = string | string[] | number;
export interface FormRow { id: string; title: string; description: string; anonymous: boolean; closed: boolean; createdAt: number; questionCount: number; responses: number; answered: boolean; runs: boolean }
export interface Form { id: string; title: string; description: string; questions: Question[]; anonymous: boolean; closed: boolean; runs: boolean; mine: { answers: Record<string, Answer> } | null }
export interface Draft { id: string | null; title: string; description: string; anonymous: boolean; questions: Array<Question & { optionsText: string }> }
export type Result =
  | { id: string; kind: 'choice' | 'choices'; label: string; counts: Record<string, number> }
  | { id: string; kind: 'scale'; label: string; counts: Record<string, number>; average: number | null }
  | { id: string; kind: 'short' | 'long'; label: string; texts: Array<{ text: string; by?: string }> };

let n = 0;
export const blankQuestion = (kind: Kind = 'short'): Draft['questions'][number] =>
  ({ id: `q${Date.now().toString(36)}${(n++).toString(36)}`, kind, label: '', required: false, options: [], optionsText: '' });
export const blankDraft = (): Draft => ({ id: null, title: '', description: '', anonymous: false, questions: [blankQuestion()] });
export const draftOf = (f: Form): Draft => ({ id: f.id, title: f.title, description: f.description, anonymous: f.anonymous,
  questions: f.questions.map((q) => ({ ...q, optionsText: q.options.join('\n') })) });
export const hasOptions = (k: Kind): boolean => k === 'choice' || k === 'choices';

/** What the server is sent: options only where there is a choice, one per line, empty lines left out. */
export function toSend(d: Draft) {
  return {
    title: d.title.trim(), description: d.description.trim(), anonymous: d.anonymous,
    questions: d.questions.map((q) => ({
      id: q.id, kind: q.kind, label: q.label.trim(), required: q.required,
      options: hasOptions(q.kind) ? q.optionsText.split('\n').map((o) => o.trim()).filter(Boolean) : [],
    })),
  };
}

/** Only answers that say something are sent, so that an empty one is not taken for an answer. */
export function answersToSend(questions: Question[], given: Record<string, Answer | undefined>): Record<string, Answer> {
  const out: Record<string, Answer> = {};
  for (const q of questions) {
    const a = given[q.id];
    if (a === undefined || a === '' || (Array.isArray(a) && !a.length)) continue;
    out[q.id] = a;
  }
  return out;
}

export function kindName(k: Kind): string {
  switch (k) {
    case 'short': return t('fm_kind_short', 'Kısa yanıt');
    case 'long': return t('fm_kind_long', 'Uzun yanıt');
    case 'choice': return t('fm_kind_choice', 'Tek seçim');
    case 'choices': return t('fm_kind_choices', 'Çoklu seçim');
    default: return t('fm_kind_scale', '1 ile 5 arası');
  }
}

export function refusalOf(status: number, code: unknown, at?: unknown, questions: Array<{ id: string; label: string }> = []): string {
  const which = typeof at === 'string' ? (questions.find((q) => q.id === at)?.label ?? (/^\d+$/.test(at) ? at : '')) : '';
  const named = (words: string): string => (which ? `${words} (${which})` : words);
  switch (code) {
    case 'FORM_TITLE_INVALID': return t('fm_err_title', 'Formun bir adı olmalı; en fazla 120 karakter.');
    case 'FORM_DESCRIPTION_INVALID': return t('fm_err_description', 'Açıklama en fazla 2.000 karakter olabilir.');
    case 'QUESTIONS_REQUIRED': return t('fm_err_no_questions', 'En az bir soru ekle.');
    case 'TOO_MANY_QUESTIONS': return t('fm_err_too_many', 'Bir formda en fazla 30 soru olabilir.');
    case 'QUESTION_LABEL_INVALID': return named(t('fm_err_label', 'Her sorunun bir metni olmalı; en fazla 200 karakter.'));
    case 'QUESTION_OPTIONS_INVALID': return named(t('fm_err_options', 'Seçimli bir soruda her satıra bir tane olmak üzere 2 ile 20 farklı seçenek olmalı.'));
    case 'QUESTION_ID_INVALID': case 'QUESTION_KIND_INVALID': return named(t('fm_err_question', 'Bu soru kaydedilemedi.'));
    case 'ANSWER_REQUIRED': return named(t('fm_err_required', 'Bu soruyu yanıtlaman gerekiyor.'));
    case 'ANSWER_TOO_LONG': return named(t('fm_err_too_long', 'Bu yanıt çok uzun.'));
    case 'ANSWER_INVALID': return named(t('fm_err_answer', 'Bu yanıt bu soruya uymuyor.'));
    case 'HAS_RESPONSES': return t('fm_err_answered', 'Birisi yanıtladığı için sorular ve isimlerin gösterilmesi artık değiştirilemez.');
    case 'FORM_CLOSED': return t('fm_err_closed', 'Bu form kapandı; yanıt artık alınmıyor.');
    case 'FULL': return t('fm_err_full', 'Bu kanalda en fazla 50 form olabilir.');
    case 'CHANNEL_ENCRYPTED': return t('fm_err_encrypted', 'Bu kanalın mesajları şifreli; sunucu okuyabileceği bir form tutmaz.');
    case 'NOT_YOURS': return t('fm_err_not_yours', 'Bunu yalnız formu yapan ya da mesajları yöneten biri yapabilir.');
    default:
      if (status === 0) return t('ui_offline_waiting');
      if (status === 422) return t('fm_err_refused', 'Bu sunucunun kuralları bu sözlere izin vermiyor.');
      if (status === 429) return t('ui_cok_hizli_islem_yapiliyor_biraz_sonra_tekrar_dene');
      if (status === 403) return t('ui_bu_kanalda_bu_islem_icin_yetkin_yok');
      if (status === 404) return t('fm_err_gone', 'Bu form artık yok.');
      return t('fm_err_failed', 'Olmadı. Yeniden dene.');
  }
}
