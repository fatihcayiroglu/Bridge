// client/js/core/password-policy.ts — the same rules as server/lib/passwordPolicy.ts; a test compares the two files.
//
// Length counts, composition does not (NIST SP 800-63B): nobody has to add a digit or a sign. What is refused is what
// attackers try first: the most used passwords, one sign or a row of the keyboard repeated, and the account's own name.
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;

export type PasswordProblem = 'PASSWORD_SHORT' | 'PASSWORD_LONG' | 'PASSWORD_COMMON' | 'PASSWORD_IS_NAME';

export const PASSWORD_PROBLEM_TEXT: Record<PasswordProblem, string> = {
  PASSWORD_SHORT: `Password must be at least ${PASSWORD_MIN} characters`,
  PASSWORD_LONG: `Password too long (max ${PASSWORD_MAX} characters)`,
  PASSWORD_COMMON: 'This password is among the first ones attackers try. Please choose another.',
  PASSWORD_IS_NAME: 'The password must not be the username',
};

// Words that head the published lists of leaked passwords; digits and signs around them change nothing (see `core`).
const COMMON = new Set((
  'password passwort motdepasse contrasena senha parola sifre qwerty qwertyui qwertyuiop qwertz azerty asdfgh asdfghjkl zxcvbn zxcvbnm '
  + 'iloveyou seniseviyorum princess sunshine football baseball basketball superman batman spiderman pokemon starwars welcome '
  + 'letmein trustno monkey dragon master shadow michael jennifer jordan charlie computer internet whatever freedom '
  + 'galatasaray fenerbahce besiktas trabzonspor istanbul administrator admin root changeme secret default test guest login access '
  + 'abc abcd abcdef abcdefgh passw qazwsx qazwsxedc hello flower killer hunter ranger summer winter spring autumn cheese'
).split(' '));
const ROWS = ['01234567890', 'abcdefghijklmnopqrstuvwxyz', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm'];

const plain = (text: string): string => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/ı/g, 'i');

/** A run along the keyboard or the alphabet, in either direction, however often it is repeated. */
function isRow(text: string): boolean {
  for (let size = 1; size <= text.length; size += 1) {
    if (text.length % size) continue;
    const part = text.slice(0, size);
    if (part.repeat(text.length / size) !== text) continue;
    if (size <= 2) return true;
    const back = [...part].reverse().join('');
    return size >= 3 && ROWS.some((row) => row.includes(part) || row.includes(back));
  }
  return false;
}

export function passwordProblem(password: string, username = ''): PasswordProblem | null {
  if (password.length < PASSWORD_MIN) return 'PASSWORD_SHORT';
  if (password.length > PASSWORD_MAX) return 'PASSWORD_LONG';
  const text = plain(password);
  if (username && text === plain(username)) return 'PASSWORD_IS_NAME';
  if (isRow(text)) return 'PASSWORD_COMMON';
  // Leetspeak and what is put around a word to satisfy a rule: `P@ssw0rd123!` is `password`. A short remainder only counts
  // when the rest is what people always add: up to four digits and signs.
  const core = text.replace(/^[\d\W_]+|[\d\W_]+$/g, '').replace(/[@4]/g, 'a').replace(/0/g, 'o').replace(/[$5]/g, 's')
    .replace(/[1!|]/g, 'i').replace(/3/g, 'e');
  const around = text.length - core.length;
  return core && around <= 4 && COMMON.has(core) ? 'PASSWORD_COMMON' : null;
}
