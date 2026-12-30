// server/lib/redact.ts — takes out of free text what identifies a person or opens an account (directive 43).
//
// Used for what people and their clients send to the operators: feedback (routes/feedback.ts) and client error
// reports (routes/client-error.ts). What is taken out is replaced by a marker that says what kind it was, and only
// counted: nothing of it is kept anywhere.

export type RedactionKind = 'token' | 'email' | 'url_query' | 'secret' | 'card' | 'phone' | 'ip';

export interface Redacted { text: string; removed: Partial<Record<RedactionKind, number>> }

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

// In this order: a token inside a URL goes with the token, an e-mail address inside a query with the query.
const RULES: Array<{ kind: RedactionKind; pattern: RegExp; replace: (match: string, ...groups: string[]) => string | null }> = [
  { kind: 'token', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replace: () => '[token]' },
  { kind: 'token', pattern: /\b(Bearer|Token|Basic)\s+[A-Za-z0-9._~+/-]{12,}=*/gi, replace: (_m, scheme) => `${scheme} [token]` },
  { kind: 'token', pattern: /\b((?:access|refresh|session|auth|api)?_?(?:token|key|secret|password|code)=)[^\s&#"']+/gi, replace: (_m, name) => `${name}[token]` },
  { kind: 'url_query', pattern: /(\bhttps?:\/\/[^\s?#"']+)[?#][^\s"']*/g, replace: (_m, base) => `${base}?[removed]` },
  { kind: 'email', pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, replace: () => '[email]' },
  { kind: 'secret', pattern: /\b[A-Fa-f0-9]{32,}\b/g, replace: () => '[secret]' },
  { kind: 'secret', pattern: /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{40,}={0,2}(?![A-Za-z0-9+/_-])/g, replace: (m) => (/[0-9]/.test(m) && /[A-Za-z]/.test(m) ? '[secret]' : null) },
  { kind: 'card', pattern: /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, replace: (m) => {
    // A run of 13 or 14 digits without separators is far more often a time in milliseconds than a card.
    const d = m.replace(/[ -]/g, '');
    const least = d.length === m.length ? 15 : 13;
    return d.length >= least && d.length <= 19 && luhn(d) ? '[card]' : null;
  } },
  { kind: 'phone', pattern: /(?<![\w+])\+\d[\d\s().-]{7,}\d(?!\w)/g, replace: () => '[phone]' },
  { kind: 'ip', pattern: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, replace: () => '[ip]' },
  { kind: 'ip', pattern: /\b(?:[A-Fa-f0-9]{1,4}:){5,7}[A-Fa-f0-9]{1,4}\b/g, replace: () => '[ip]' },
];

/** The text without what identifies a person, cut to `max` characters afterwards, and what was taken out. */
export function redact(input: unknown, max = 2_000): Redacted {
  let text = typeof input === 'string' ? input : '';
  // Characters that could hide a pattern from the rules above, or reorder what an operator reads.
  text = text.normalize('NFKC').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '');
  const removed: Redacted['removed'] = {};
  for (const rule of RULES) {
    text = text.replace(rule.pattern, (...args) => {
      const match = args[0] as string;
      const out = rule.replace(match, ...(args.slice(1, -2) as string[]));
      if (out === null) return match;
      removed[rule.kind] = (removed[rule.kind] ?? 0) + 1;
      return out;
    });
  }
  return { text: text.length > max ? `${text.slice(0, max - 1)}…` : text, removed };
}
