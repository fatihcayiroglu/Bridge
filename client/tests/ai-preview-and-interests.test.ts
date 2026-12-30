// The AI preview a person reads before anything is sent (D10-13-05, -07), and the interests "For you" uses
// (D10-14-04..07): only well formed answers are believed, and every part and reason is said in the person's words.
import { beforeEach, describe, expect, it } from 'vitest';
import { partLabel, previewIn, serviceName, type AiPartLabel } from '../js/core/ai/ai-preview.ts';
import { INTERESTS_KEY, INTERESTS_MAX, loadInterests, parseInterests, reasonText, relevanceOf, saveInterests } from '../js/core/discover/interests.ts';
import { setLocale } from '../js/core/i18n/index.ts';
import en from '../js/core/i18n/en.ts';

const DIGEST = '0123456789abcdef0123456789abcdef';
const good = { purpose: 'summary', provider: 'groq', parts: [{ label: 'messages', text: 'hi' }], chars: 2, digest: DIGEST };

describe('the AI preview', () => {
  beforeEach(() => setLocale('en'));

  it('is believed only when the server sent a whole one', () => {
    expect(previewIn({ preview: good })).toEqual(good);
    for (const body of [null, undefined, 'text', {}, { preview: null }, { preview: 'x' },
      { preview: { ...good, digest: 'short' } }, { preview: { ...good, digest: 7 } }, { preview: { ...good, parts: 'all' } },
      { preview: { ...good, parts: [{ label: 'passwords', text: 'x' }] } }, { preview: { ...good, parts: [null] } },
      { preview: { ...good, parts: [{ label: 'messages', text: 3 }] } }]) {
      expect(previewIn(body), JSON.stringify(body)).toBeNull();
    }
  });

  it('fills what is missing with nothing rather than a guess', () => {
    const bare = previewIn({ preview: { parts: [], digest: DIGEST } })!;
    expect(bare).toEqual({ purpose: '', provider: '', parts: [], chars: 0, digest: DIGEST });
    expect(previewIn({ preview: { ...good, chars: 'many' } })!.chars).toBe(0);
  });

  it('names who gets it, and every kind of part, in the language of the person', () => {
    expect(serviceName('personal')).toBe(en.aip_personal);
    expect(serviceName('groq')).toBe('groq');
    expect(serviceName('')).toBe(en.aip_unknown);
    const labels: AiPartLabel[] = ['messages', 'question', 'text', 'pages', 'history', 'interests', 'about-you', 'communities'];
    const said = labels.map(partLabel);
    expect(said).toEqual(labels.map((l) => (en as Record<string, string>)[`aip_part_${l.replace('-', '_')}`]));
    expect(new Set(said).size).toBe(labels.length);
  });
});

describe('the interests', () => {
  beforeEach(() => { localStorage.clear(); setLocale('en'); });

  it('are read as words or short tags, each once, at most eight', () => {
    expect(parseInterests(' Jazz ,piano, jazz,,  Rock   Music ,#bad, -lead')).toEqual(['jazz', 'piano', 'rock music']);
    expect(parseInterests('x'.repeat(33))).toEqual([]);
    expect(parseInterests(Array.from({ length: 12 }, (_, i) => `t${i}`).join(','))).toHaveLength(INTERESTS_MAX);
  });

  it('are kept on this device, forgotten with an empty list, and a broken store is none', () => {
    expect(loadInterests()).toEqual([]);
    expect(saveInterests(['Jazz', 'jazz', 'Go'])).toEqual(['jazz', 'go']);
    expect(loadInterests()).toEqual(['jazz', 'go']);
    expect(saveInterests([])).toEqual([]);
    expect(localStorage.getItem(INTERESTS_KEY)).toBeNull();
    localStorage.setItem(INTERESTS_KEY, '{not json');
    expect(loadInterests()).toEqual([]);
    localStorage.setItem(INTERESTS_KEY, JSON.stringify({ jazz: true }));
    expect(loadInterests()).toEqual([]);
    localStorage.setItem(INTERESTS_KEY, JSON.stringify(['Jazz', 5, null, 'go']));
    expect(loadInterests()).toEqual(['jazz', 'go']);
  });

  it('take only well formed reasons from the server', () => {
    for (const raw of [null, 'x', {}, { score: '1', signals: [], interests: [] }, { score: 1, signals: {}, interests: [] }, { score: 1, signals: [], interests: 'a' }]) {
      expect(relevanceOf(raw), JSON.stringify(raw)).toBeUndefined();
    }
    const why = relevanceOf({ score: 3, signals: [{ name: 'size', points: 1 }, { name: 'magic', points: 9 }, null, { name: 'activity', points: 'x' }],
      interests: ['jazz', 4, 'y'.repeat(40), ...Array.from({ length: 10 }, (_, i) => `i${i}`)] })!;
    expect(why.signals).toEqual([{ name: 'size', points: 1 }]);
    expect(why.interests[1]).toHaveLength(32);
    expect(why.interests).toHaveLength(INTERESTS_MAX);
  });

  it('say why, strongest reason first, and leave out shared interests when there are none', () => {
    const text = reasonText({ score: 9, interests: ['jazz'], signals: [
      { name: 'size', points: 1 }, { name: 'sharedInterests', points: 5 }, { name: 'queryMatch', points: 3 }, { name: 'activity', points: 2 }] });
    const parts = text.split(' · ');
    expect(parts).toHaveLength(4);
    expect(parts[0]).toContain('jazz');
    expect(parts.slice(1)).toEqual([en.dfy_why_query, en.dfy_why_activity, en.dfy_why_size]);
    expect(reasonText({ score: 1, interests: [], signals: [{ name: 'sharedInterests', points: 5 }] })).toBe('');
  });
});
