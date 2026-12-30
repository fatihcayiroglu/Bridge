// What a display name may be, told while it is typed. `server/lib/displayName.ts` decides; `tests/display-name.test.ts`
// compares the two, so that the button is never open for a name the server refuses, nor closed for one it takes.

export const DISPLAY_NAME_MAX = 32;

const ranges = (all: Array<[number, number]>, flags = 'gu'): RegExp =>
  new RegExp(`[${all.map(([a, b]) => `\\u{${a.toString(16)}}-\\u{${b.toString(16)}}`).join('')}]`, flags);

/** Turns the direction of the text round, takes no room, or controls something: none of it is part of a name. */
const UNSEEN = ranges([
  [0x202a, 0x202e], [0x2066, 0x2069], [0x200e, 0x200f], [0x061c, 0x061c],
  [0x200b, 0x200d], [0x2060, 0x2060], [0xfeff, 0xfeff], [0x180e, 0x180e],
  [0x0000, 0x001f], [0x007f, 0x009f],
]);
const LIKE_A_SPACE = ranges([[0x00a0, 0x00a0], [0x1680, 0x1680], [0x2000, 0x200a], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000]]);
const MARKS = '\\u0300-\\u036f\\u1ab0-\\u1aff\\u1dc0-\\u1dff\\u20d0-\\u20ff\\ufe20-\\ufe2f';
const PILED_MARKS = new RegExp(`([${MARKS}]{2})[${MARKS}]+`, 'g');

/** The name as it will be stored, but not cut. */
export function cleanDisplayName(raw: string): string {
  return raw.normalize('NFKC').replace(UNSEEN, '').replace(LIKE_A_SPACE, ' ').replace(/\s+/g, ' ').trim().replace(PILED_MARKS, '$1');
}

export function displayNameProblem(raw: string): 'empty' | 'too_long' | null {
  const name = cleanDisplayName(raw);
  return name === '' ? 'empty' : name.length > DISPLAY_NAME_MAX ? 'too_long' : null;
}
