// The rule for a display name while it is typed is the one of the server.
import { describe, expect, it } from 'vitest';
import * as server from '../../server/lib/displayName.ts';
import { DISPLAY_NAME_MAX, cleanDisplayName, displayNameProblem } from '../js/core/display-name.ts';

const point = (...codes: number[]) => String.fromCodePoint(...codes);
const names = [
  '', '   ', 'Ada', '  Ada   Lovelace ', 'Айдын', 'محمد', '山田太郎', 'a'.repeat(32), 'a'.repeat(33), ' '.repeat(40) + 'x',
  point(0x200b), point(0x202e, 0x2066), `Ad${point(0x200d)}min`, `user${point(0x202e)}gnp.exe`, point(0xff21) + 'dmin',
  point(0x00a0, 0x3000), `a${point(0x3000)}b`, point(0x1f600).repeat(16), point(0x1f600).repeat(17), 'z' + point(0x0301).repeat(9),
  'Z' + point(0x20d0).repeat(40), point(0xfdfa), point(0xd800), 'tab\there\nnew', 'x'.repeat(31) + point(0x1f600), 'ﬁ'.repeat(17),
];

describe('display names', () => {
  it.each(names.map((name) => [JSON.stringify(name), name]))('are judged as the server does: %s', (_shown, name) => {
    expect(displayNameProblem(name)).toBe(server.displayNameProblem(name));
    if (displayNameProblem(name) === null) expect(cleanDisplayName(name)).toBe(server.sanitizeDisplayName(name));
  });

  it('every single character is treated alike', () => {
    const different: string[] = [];
    for (let code = 0; code <= 0xffff; code += 1) {
      const name = `a${String.fromCharCode(code)}b`;
      if (cleanDisplayName(name) !== server.sanitizeDisplayName(name)) different.push(code.toString(16));
    }
    expect(different).toEqual([]);
    expect(DISPLAY_NAME_MAX).toBe(server.DISPLAY_NAME_MAX);
  });
});
