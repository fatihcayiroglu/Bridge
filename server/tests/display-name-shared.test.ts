// The names three clients are held to: the server's own judgement, written down once in fixtures/display-names.json.
// The native client reads that file in `prototypes/gpui-client/app/src/social/profile.rs`; the web client is compared directly.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { displayNameProblem } from '../lib/displayName';

const all = JSON.parse(readFileSync(join(__dirname, 'fixtures/display-names.json'), 'utf8')) as Array<[string, string | null]>;

test.each(all)('%j', (name, problem) => {
  expect(displayNameProblem(name)).toBe(problem);
});

test('the list holds good, empty and long names', () => {
  expect(new Set(all.map(([, problem]) => problem))).toEqual(new Set([null, 'empty', 'too_long']));
});
