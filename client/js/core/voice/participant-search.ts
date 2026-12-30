// D13-03-12 — finding someone among the people in a call.
//
// A name matches when every word of the query is found in it, in any order, without regard to case or accents:
// "ayse yil" finds "Ayşe Yılmaz", and so does "YILMAZ". Turkish dotted and dotless i are one letter here, since a
// person typing a name rarely knows which of the two it has.

const FOLD: Record<string, string> = { ı: 'i', İ: 'i', ß: 'ss', ø: 'o', Ø: 'o', æ: 'ae', Æ: 'ae', œ: 'oe', Œ: 'oe', ł: 'l', Ł: 'l', đ: 'd', Đ: 'd' };

/** A name as it is compared: lower case, without accents, with every run of spaces as one. */
export function foldName(value: string): string {
  return value
    .replace(/[ıİßøØæÆœŒłŁđĐ]/g, (ch) => FOLD[ch] ?? ch)
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Whether a person's shown name matches what was typed. An empty query matches everyone. */
export function participantMatches(name: string | null | undefined, query: string | null | undefined): boolean {
  const words = foldName(query ?? '').split(' ').filter(Boolean);
  if (words.length === 0) return true;
  const folded = foldName(name ?? '');
  return words.every((word) => folded.includes(word));
}
